use crate::{accepted, message, Connection, SETUP_TIMEOUT};
use russh_sftp::{
    client::{error::Error, SftpSession},
    protocol::{FileAttributes, OpenFlags, StatusCode},
};
use serde::Serialize;
use std::path::Path;
use tempfile::NamedTempFile;
use tokio::{
    fs::{self, File},
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    time::timeout,
};
use uuid::Uuid;

mod destination;
mod edit;
mod manage;
pub use destination::{copy_local, local_digest, local_info, FileInfo, Replacement};
pub use manage::ExportStream;

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub size: u64,
    pub directory: bool,
    pub modified: Option<u64>,
}

impl Connection {
    pub(super) async fn sftp(&self) -> Result<SftpSession, String> {
        timeout(SETUP_TIMEOUT, async {
            let mut channel = self.user_channel().await?;
            channel
                .request_subsystem(true, "sftp")
                .await
                .map_err(message)?;
            accepted(&mut channel, "запуск SFTP").await?;
            SftpSession::new(channel.into_stream())
                .await
                .map_err(message)
        })
        .await
        .map_err(|_| "Истекло время запуска SFTP")?
    }

    pub async fn list(&self, path: &str) -> Result<Vec<FileEntry>, String> {
        self.list_folder(path).await.map(|(_, entries)| entries)
    }

    /// Resolve the path in the SFTP namespace. A login directory may be a
    /// chroot, a symlink, or unrelated to the account's usual home directory.
    pub async fn list_folder(&self, path: &str) -> Result<(String, Vec<FileEntry>), String> {
        if path.is_empty() || path.contains(['\0', '\r', '\n']) {
            return Err("Укажите путь к папке на сервере".into());
        }
        let sftp = self.sftp().await?;
        let absolute = match sftp.canonicalize(path).await {
            Ok(name) => name,
            Err(Error::Status(status))
                if status.status_code == StatusCode::OpUnsupported && path.starts_with('/') =>
            {
                path.to_owned()
            }
            Err(err) => return Err(message(err)),
        };
        if !absolute.starts_with('/') || absolute.contains(['\0', '\n', '\r']) {
            return Err("Сервер SFTP не вернул абсолютный путь к папке".into());
        }
        let absolute = absolute.trim_end_matches('/');
        let absolute = if absolute.is_empty() { "/" } else { absolute };
        let entries = sftp.read_dir(absolute).await.map_err(message)?;
        let mut files = Vec::new();
        for entry in entries {
            let name = entry.file_name();
            if name.is_empty() || name.contains(['/', '\0']) || matches!(name.as_str(), "." | "..")
            {
                return Err("Сервер SFTP вернул недопустимое имя файла".into());
            }
            let attrs = entry.metadata();
            files.push(FileEntry {
                name,
                size: attrs.size.unwrap_or_default(),
                directory: attrs.is_dir(),
                modified: attrs.mtime.map(u64::from),
            });
        }
        files.sort_by(|a, b| b.directory.cmp(&a.directory).then(a.name.cmp(&b.name)));
        Ok((absolute.to_owned(), files))
    }

    /// Publish only once the remote read and local write have both completed.
    pub async fn download(&self, remote: &str, local: &str) -> Result<(), String> {
        self.download_with_progress(remote, local, &mut |_| Ok(()))
            .await
    }

    pub async fn download_with_progress(
        &self,
        remote: &str,
        local: &str,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        self.download_file(remote, Path::new(local), progress, None, None)
            .await
    }

    async fn download_file(
        &self,
        remote: &str,
        local: &Path,
        progress: Progress<'_>,
        hash: Option<&mut blake3::Hasher>,
        replace: Option<Replacement<'_>>,
    ) -> Result<(), String> {
        if replace.is_none() && local_info(local).await?.is_some() {
            return Err("Локальный файл с таким именем уже существует".into());
        }
        let sftp = self.sftp().await?;
        let (mut source, attrs) = open_source(&sftp, remote, hash.is_some()).await?;
        let parent = local.parent().ok_or("Укажите имя файла для сохранения")?;
        let (file, staging) = NamedTempFile::new_in(parent).map_err(message)?.into_parts();
        let mut target = File::from_std(file);
        let copied = stream(&mut source, &mut target, attrs.size, progress, hash).await?;
        watched(source.close(), copied, progress)
            .await?
            .map_err(message)?;
        watched(target.sync_all(), copied, progress)
            .await?
            .map_err(message)?;
        drop(target);
        progress(copied)?;
        destination::publish_local(staging, local, replace).await
    }

    pub async fn upload(&self, local: &str, remote: &str) -> Result<(), String> {
        self.upload_with_progress(local, remote, &mut |_| Ok(()))
            .await
    }

    pub async fn upload_with_progress(
        &self,
        local: &str,
        remote: &str,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        if !fs::symlink_metadata(local)
            .await
            .map_err(message)?
            .is_file()
        {
            return Err("Выберите обычный файл для отправки".into());
        }
        let mut source = File::open(local).await.map_err(message)?;
        let metadata = source.metadata().await.map_err(message)?;
        if !metadata.is_file() {
            return Err("Выберите обычный файл для отправки".into());
        }
        let sftp = self.sftp().await?;
        publish(&sftp, remote, &mut source, Some(metadata.len()), progress).await
    }

    /// SFTP → SFTP. No shell, credentials on the other server, or local file.
    pub async fn relay(
        &self,
        from: &str,
        destination: &Connection,
        to: &str,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        let (source_session, target_session) = tokio::try_join!(self.sftp(), destination.sftp())?;
        let (mut source, attrs) = open_source(&source_session, from, false).await?;
        let result = publish(&target_session, to, &mut source, attrs.size, progress).await;
        let _ = source.close().await;
        result
    }
}

type Progress<'a> = &'a mut (dyn FnMut(u64) -> Result<(), String> + Send);

fn regular(attrs: &FileAttributes) -> bool {
    // Some SFTP servers omit POSIX type bits.
    attrs.permissions.unwrap_or_default() & 0o170000 == 0 || attrs.is_regular()
}

async fn open_source(
    sftp: &SftpSession,
    path: &str,
    editing: bool,
) -> Result<(russh_sftp::client::fs::File, FileAttributes), String> {
    let attrs = sftp.symlink_metadata(path).await.map_err(message)?;
    if !regular(&attrs) {
        if !editing && attrs.is_symlink() {
            if !regular(&sftp.metadata(path).await.map_err(message)?) {
                return Err("Ссылка не ведёт на обычный файл".into());
            }
        } else {
            return Err("Выберите обычный файл, а не каталог, ссылку или устройство".into());
        }
    }
    let file = sftp.open(path).await.map_err(message)?;
    let attrs = file.metadata().await.map_err(message)?;
    if !regular(&attrs) {
        return Err("Выберите обычный файл".into());
    }
    Ok((file, attrs))
}

async fn stream(
    source: &mut (impl AsyncRead + Unpin),
    target: &mut (impl AsyncWrite + Unpin),
    expected: Option<u64>,
    progress: Progress<'_>,
    mut hash: Option<&mut blake3::Hasher>,
) -> Result<u64, String> {
    let mut buffer = vec![0; 128 * 1024];
    let mut copied = 0;
    progress(0)?;
    loop {
        let count = watched(source.read(&mut buffer), copied, progress)
            .await?
            .map_err(message)?;
        if count == 0 {
            break;
        }
        if expected.is_some_and(|size| size < copied + count as u64) {
            return Err("Во время передачи изменился размер исходного файла".into());
        }
        watched(target.write_all(&buffer[..count]), copied, progress)
            .await?
            .map_err(message)?;
        if let Some(h) = hash.as_deref_mut() {
            h.update(&buffer[..count]);
        }
        copied += count as u64;
        progress(copied)?;
    }
    if expected.is_some_and(|size| size != copied) {
        return Err("Во время передачи изменился размер исходного файла".into());
    }
    watched(target.flush(), copied, progress)
        .await?
        .map_err(message)?;
    Ok(copied)
}

// Keep checking for cancellation while a peer or a network drive is stalled.
// Dropping the in-flight I/O here still lets the caller close and remove its staging file.
async fn watched<T>(
    operation: impl std::future::Future<Output = T>,
    bytes: u64,
    progress: Progress<'_>,
) -> Result<T, String> {
    let task = timeout(std::time::Duration::from_secs(60), operation);
    tokio::pin!(task);
    loop {
        tokio::select! {
            result = &mut task => return result.map_err(|_| "Нет ответа при передаче файла в течение минуты.".into()),
            _ = tokio::time::sleep(std::time::Duration::from_millis(150)) => progress(bytes)?,
        }
    }
}

// Standard SFTP v3 RENAME refuses an existing destination. The OpenSSH
// posix-rename extension is reserved for explicitly confirmed replacements.
async fn publish(
    sftp: &SftpSession,
    remote: &str,
    source: &mut (impl AsyncRead + Unpin),
    size: Option<u64>,
    progress: Progress<'_>,
) -> Result<(), String> {
    match sftp.symlink_metadata(remote).await {
        Ok(_) => return Err("На сервере уже есть файл с таким именем".into()),
        Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => {}
        Err(error) => return Err(message(error)),
    }
    let staging = stage(sftp, remote, source, size, progress).await?;
    if let Err(error) = sftp.rename(staging.as_str(), remote).await {
        let _ = sftp.remove_file(staging).await;
        return Err(message(error));
    }
    Ok(())
}

async fn stage(
    sftp: &SftpSession,
    remote: &str,
    source: &mut (impl AsyncRead + Unpin),
    size: Option<u64>,
    progress: Progress<'_>,
) -> Result<String, String> {
    let staging = staging_path(remote)?;
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(0o600);
    let flags = OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE;
    let mut target = sftp
        .open_with_flags_and_attributes(staging.as_str(), flags, attrs)
        .await
        .map_err(message)?;
    let result = async {
        let copied = stream(source, &mut target, size, progress, None).await?;
        watched(target.sync_all(), copied, progress)
            .await?
            .map_err(message)?;
        Ok::<u64, String>(copied)
    }
    .await;
    let closed = target.close().await.map_err(message);
    if let Err(err) = result.and_then(|bytes| closed.and_then(|_| progress(bytes))) {
        let _ = sftp.remove_file(staging).await;
        return Err(err);
    }
    Ok(staging)
}

fn staging_path(remote: &str) -> Result<String, String> {
    let (parent, name) = remote.split_at(remote.rfind('/').map_or(0, |i| i + 1));
    if matches!(name, "" | "." | "..") || remote.contains('\0') {
        return Err("Недопустимый путь назначения на сервере".into());
    }
    Ok(format!("{parent}.termium-{}.part", Uuid::new_v4()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_interrupts_a_stalled_read() {
        let (mut input, _pending_writer) = tokio::io::duplex(16);
        let mut output = tokio::io::sink();
        let start = std::time::Instant::now();
        let mut ticks = 0;
        let result = timeout(
            std::time::Duration::from_secs(2),
            stream(
                &mut input,
                &mut output,
                None,
                &mut |bytes| {
                    assert_eq!(bytes, 0);
                    ticks += 1;
                    if start.elapsed() >= std::time::Duration::from_millis(100) {
                        return Err("stop".into());
                    }
                    Ok(())
                },
                None,
            ),
        )
        .await
        .unwrap();
        assert!(ticks >= 2);
        assert_eq!(result, Err("stop".into()));
    }

    #[test]
    fn stage_next_to_remote_destination() {
        for parent in ["", "/", "./", "../user/", "/home/тест/"] {
            let remote = format!("{parent}rc.txt");
            let path = staging_path(&remote).unwrap();
            assert!(path.starts_with(&format!("{parent}.termium-")));
            assert!(path.ends_with(".part"));
            assert_ne!(path, staging_path(&remote).unwrap());
        }
        for path in ["", "..", "a/", "a/.", "a/..", "a\0b"] {
            assert!(staging_path(path).is_err());
        }
    }
}
