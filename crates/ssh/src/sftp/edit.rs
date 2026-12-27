//! Quick edits bind the original digest to a single verified connection.
//! Hash as bytes flow through the same bounded buffers as bulk transfers.
use super::{
    message, open_source, stage, staging_path, stream, Connection, FileAttributes, Progress,
    SftpSession,
};
use std::path::Path;
use tokio::io::AsyncRead;

const CONFLICT: &str =
    "Файл на сервере изменился. Локальная версия сохранена, серверная не перезаписана.";

impl Connection {
    pub async fn download_for_edit(
        &self,
        remote: &str,
        path: &Path,
        progress: Progress<'_>,
    ) -> Result<blake3::Hash, String> {
        let mut hash = blake3::Hasher::new();
        self.download_file(remote, path, progress, Some(&mut hash), None)
            .await?;
        Ok(hash.finalize())
    }

    /// The caller supplies an immutable snapshot approved by the user. Re-read
    /// the original *after* staging to catch even same-size concurrent edits.
    pub async fn save_edit(
        &self,
        remote: &str,
        expected: blake3::Hash,
        snapshot: &mut (impl AsyncRead + Unpin),
        size: u64,
        progress: Progress<'_>,
    ) -> Result<(), String> {
        self.save_checked(remote, expected, snapshot, size, progress, None)
            .await
    }

    pub(super) async fn save_checked(
        &self,
        remote: &str,
        expected: blake3::Hash,
        snapshot: &mut (impl AsyncRead + Unpin),
        size: u64,
        progress: Progress<'_>,
        check: Option<Progress<'_>>,
    ) -> Result<(), String> {
        let sftp = self.sftp().await?;
        let temp = stage(&sftp, remote, snapshot, Some(size), progress).await?;
        let mut fallback = |_| progress(size);
        let result = replace(
            &sftp,
            &temp,
            remote,
            expected,
            match check {
                Some(meter) => meter,
                None => &mut fallback,
            },
        )
        .await;
        if result.is_err() {
            let _ = sftp.remove_file(temp).await;
        }
        result
    }
}

pub(super) async fn verify(
    sftp: &SftpSession,
    remote: &str,
    expected: blake3::Hash,
    progress: Progress<'_>,
) -> Result<FileAttributes, String> {
    let (mut file, attrs) = open_source(sftp, remote, true).await?;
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
    if hash.finalize() != expected {
        return Err(CONFLICT.into());
    }
    Ok(attrs)
}

async fn replace(
    sftp: &SftpSession,
    temp: &str,
    remote: &str,
    expected: blake3::Hash,
    progress: Progress<'_>,
) -> Result<(), String> {
    let attrs = verify(sftp, remote, expected, progress).await?;
    let staged = sftp.symlink_metadata(temp).await.map_err(message)?;
    if attrs.permissions.is_some_and(|mode| mode & 0o7000 != 0) {
        return Err("Для файлов со специальными правами быстрая замена отключена".into());
    }
    let mut preserved = FileAttributes::empty();
    if attrs.uid != staged.uid || attrs.gid != staged.gid {
        preserved.uid = attrs.uid;
        preserved.gid = attrs.gid;
    }
    preserved.permissions = attrs.permissions.map(|mode| mode & 0o777);
    if preserved.uid.is_some() || preserved.permissions.is_some() {
        sftp.set_metadata(temp, preserved)
            .await
            .map_err(|e| format!("Не удалось сохранить права файла: {e}"))?;
    }
    progress(attrs.size.unwrap_or_default())?;
    if sftp.posix_rename(temp, remote).await.map_err(message)? {
        return Ok(());
    }

    // SFTP v3 without posix-rename: never truncate the original in place.
    // Keep it recoverable until the replacement has been published.
    let backup = format!("{}.bak", staging_path(remote)?);
    sftp.rename(remote, backup.as_str())
        .await
        .map_err(message)?;
    let result = async {
        verify(sftp, &backup, expected, &mut |_| Ok(())).await?;
        sftp.rename(temp, remote).await.map_err(message)
    }
    .await;
    if let Err(error) = result {
        if sftp.rename(backup.as_str(), remote).await.is_err() {
            return Err(format!("{error}. Исходная версия на сервере: {backup}"));
        }
        return Err(error);
    }
    let _ = sftp.remove_file(backup).await;
    Ok(())
}
