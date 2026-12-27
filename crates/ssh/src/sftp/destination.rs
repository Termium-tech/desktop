//! A replacement is bound to the digest the user approved. Until the
//! final rename the old file stays intact and the temporary file is private.
use super::{
    edit, fs, manage, message, open_source, regular, stream, Connection, Error, File, FileEntry,
    NamedTempFile, Path, Progress, StatusCode,
};
use blake3::Hash;

/// Digest of the specific version approved by the operator. Checking the
/// destination is a separate (potentially large) read after copying.
pub struct Replacement<'a> {
    pub digest: Hash,
    pub verify: Progress<'a>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileInfo {
    pub regular: bool,
    pub size: u64,
    modified: Option<std::time::SystemTime>,
}

pub async fn local_info(path: &Path) -> Result<Option<FileInfo>, String> {
    match fs::symlink_metadata(path).await {
        Ok(meta) => Ok(Some(FileInfo {
            regular: meta.is_file(),
            size: meta.len(),
            modified: meta.modified().ok(),
        })),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(message(e)),
    }
}

async fn local_source(path: &Path) -> Result<(File, u64), String> {
    if !local_info(path).await?.is_some_and(|info| info.regular) {
        return Err("Выберите обычный файл, а не каталог или ссылку".into());
    }
    let file = File::open(path).await.map_err(message)?;
    let meta = file.metadata().await.map_err(message)?;
    if !meta.is_file() {
        return Err("Выберите обычный файл".into());
    }
    Ok((file, meta.len()))
}

pub async fn local_digest(path: &Path, progress: Progress<'_>) -> Result<Hash, String> {
    let (mut file, size) = local_source(path).await?;
    let mut hash = blake3::Hasher::new();
    stream(
        &mut file,
        &mut tokio::io::sink(),
        Some(size),
        progress,
        Some(&mut hash),
    )
    .await?;
    Ok(hash.finalize())
}

pub async fn copy_local(
    from: &Path,
    to: &Path,
    size: u64,
    replace: Option<Replacement<'_>>,
    progress: Progress<'_>,
) -> Result<(), String> {
    let (mut input, actual) = local_source(from).await?;
    if actual != size {
        return Err("Исходный файл изменился. Обновите список файлов.".into());
    }
    if replace.is_none() && local_info(to).await?.is_some() {
        return Err("Файл с таким именем уже существует".into());
    }
    let (staged, path) = NamedTempFile::new_in(to.parent().ok_or("Выберите папку")?)
        .map_err(message)?
        .into_parts();
    let mut output = File::from_std(staged);
    stream(&mut input, &mut output, Some(size), progress, None).await?;
    super::watched(output.sync_all(), size, progress)
        .await?
        .map_err(message)?;
    drop(output);
    progress(size)?;
    publish_local(path, to, replace).await
}

pub(super) async fn publish_local(
    staging: tempfile::TempPath,
    path: &Path,
    replace: Option<Replacement<'_>>,
) -> Result<(), String> {
    if let Some(Replacement {
        digest,
        verify: progress,
    }) = replace
    {
        if local_digest(path, progress).await? != digest {
            return Err("Файл назначения изменился. Замена отменена.".into());
        }
        let meta = fs::symlink_metadata(path).await.map_err(message)?;
        if !meta.is_file() || meta.permissions().readonly() {
            return Err("Файл назначения недоступен для замены".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if meta.mode() & 0o7000 != 0
                || meta.uid() != fs::metadata(&staging).await.map_err(message)?.uid()
            {
                return Err("Не удалось сохранить права владельца файла".into());
            }
            fs::set_permissions(
                &staging,
                std::fs::Permissions::from_mode(meta.mode() & 0o777),
            )
            .await
            .map_err(message)?;
        }
        progress(meta.len())?;
        staging.persist(path).map_err(message)?;
    } else {
        staging.persist_noclobber(path).map_err(message)?;
    }
    Ok(())
}

impl Connection {
    pub async fn remote_info(&self, path: &str) -> Result<Option<FileInfo>, String> {
        let sftp = self.sftp().await?;
        match sftp.symlink_metadata(path).await {
            Ok(attrs) => Ok(Some(FileInfo {
                regular: regular(&attrs),
                size: attrs.size.unwrap_or_default(),
                modified: attrs
                    .mtime
                    .map(|s| std::time::UNIX_EPOCH + std::time::Duration::from_secs(u64::from(s))),
            })),
            Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(None),
            Err(e) => Err(message(e)),
        }
    }

    pub async fn remote_digest(&self, path: &str, progress: Progress<'_>) -> Result<Hash, String> {
        let sftp = self.sftp().await?;
        let (mut file, attrs) = open_source(&sftp, path, true).await?;
        let mut hash = blake3::Hasher::new();
        stream(
            &mut file,
            &mut tokio::io::sink(),
            attrs.size,
            progress,
            Some(&mut hash),
        )
        .await?;
        file.close().await.map_err(message)?;
        Ok(hash.finalize())
    }

    pub async fn download_replacing(
        &self,
        remote: &str,
        local: &Path,
        expected: Replacement<'_>,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        self.download_file(remote, local, progress, None, Some(expected))
            .await
    }

    pub async fn upload_replacing(
        &self,
        local: &Path,
        remote: &str,
        expected: Replacement<'_>,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        let (mut input, size) = local_source(local).await?;
        self.save_checked(
            remote,
            expected.digest,
            &mut input,
            size,
            progress,
            Some(expected.verify),
        )
        .await
    }

    pub async fn relay_replacing(
        &self,
        from: &str,
        destination: &Connection,
        to: &str,
        expected: Replacement<'_>,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        let sftp = self.sftp().await?;
        let (mut file, attrs) = open_source(&sftp, from, false).await?;
        let size = attrs
            .size
            .ok_or("Не удалось получить размер исходного файла")?;
        let result = destination
            .save_checked(
                to,
                expected.digest,
                &mut file,
                size,
                progress,
                Some(expected.verify),
            )
            .await;
        let _ = file.close().await;
        result
    }

    pub async fn move_replacing(
        &self,
        from: &str,
        to: &str,
        item: &FileEntry,
        expected: Hash,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        if from == to || item.directory {
            return Err("Такое перемещение невозможно".into());
        }
        let sftp = self.sftp().await?;
        edit::verify(&sftp, to, expected, progress).await?;
        manage::check_entry(&sftp, from, item).await?;
        progress(item.size)?;
        if !sftp.posix_rename(from, to).await.map_err(message)? {
            return Err(
                "Сервер не поддерживает замену при перемещении. Сохраните оба файла.".into(),
            );
        }
        Ok(())
    }
}
