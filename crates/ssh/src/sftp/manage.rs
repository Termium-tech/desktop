use super::{message, regular, Connection, Error, FileEntry, SftpSession, StatusCode};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};

// Keep the SFTP channel alive while the shell reads the virtual file. Data
// stays in the transport buffers, including during seeks and repeated reads.
pub struct ExportStream {
    file: russh_sftp::client::fs::File,
    _channel: SftpSession,
    position: u64,
    length: u64,
}

impl ExportStream {
    pub async fn read_at(&mut self, offset: u64, buffer: &mut [u8]) -> Result<usize, String> {
        if offset != self.position {
            self.file
                .seek(SeekFrom::Start(offset))
                .await
                .map_err(message)?;
            self.position = offset;
        }
        let count = self.length.saturating_sub(offset).min(buffer.len() as u64) as usize;
        if count > 0 {
            self.file
                .read_exact(&mut buffer[..count])
                .await
                .map_err(message)?;
            self.position += count as u64;
        }
        Ok(count)
    }
}

fn checked(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.contains(['\0', '\r', '\n'])
        || path
            .split('/')
            .skip(1)
            .any(|p| matches!(p, "" | "." | ".."))
    {
        return Err("Недопустимый путь к объекту на сервере".into());
    }
    Ok(())
}

pub(super) async fn check_entry(
    sftp: &SftpSession,
    path: &str,
    item: &FileEntry,
) -> Result<(), String> {
    checked(path)?;
    let attrs = sftp.symlink_metadata(path).await.map_err(message)?;
    if item.directory != attrs.is_dir() || (!item.directory && !regular(&attrs)) {
        return Err("Тип объекта изменился или это ссылка. Обновите папку.".into());
    }
    if !item.directory
        && (attrs.size.is_some_and(|n| n != item.size)
            || item
                .modified
                .zip(attrs.mtime)
                .is_some_and(|(a, b)| a != u64::from(b)))
    {
        return Err("Файл изменился на сервере. Обновите папку и повторите действие.".into());
    }
    Ok(())
}

impl Connection {
    pub async fn open_export(&self, path: &str, item: &FileEntry) -> Result<ExportStream, String> {
        if item.directory {
            return Err("Выберите обычные файлы".into());
        }
        let sftp = self.sftp().await?;
        check_entry(&sftp, path, item).await?;
        let file = sftp.open(path).await.map_err(message)?;
        let attrs = file.metadata().await.map_err(message)?;
        if !regular(&attrs)
            || attrs.size != Some(item.size)
            || item
                .modified
                .zip(attrs.mtime)
                .is_some_and(|(a, b)| a != u64::from(b))
        {
            return Err("Размер или время изменения файла не совпадают".into());
        }
        Ok(ExportStream {
            file,
            _channel: sftp,
            length: item.size,
            position: 0,
        })
    }

    pub async fn make_folder(&self, path: &str) -> Result<(), String> {
        checked(path)?;
        let sftp = self.sftp().await?;
        ensure_free(&sftp, path).await?;
        sftp.create_dir(path).await.map_err(message)
    }

    pub async fn folder_address(&self, path: &str) -> Result<String, String> {
        if path.is_empty() || path.contains(['\0', '\r', '\n']) {
            return Err("Укажите папку назначения".into());
        }
        let sftp = self.sftp().await?;
        let absolute = sftp.canonicalize(path).await.map_err(message)?;
        if absolute != "/" {
            checked(&absolute)?;
        }
        if !sftp
            .metadata(absolute.as_str())
            .await
            .map_err(message)?
            .is_dir()
        {
            return Err("Выберите папку назначения".into());
        }
        Ok(absolute)
    }

    // SFTP v3 RENAME is deliberately used instead of the overwriting
    // posix-rename extension. A failed move must never become copy + delete.
    pub async fn move_entry(&self, from: &str, to: &str, item: &FileEntry) -> Result<(), String> {
        checked(to)?;
        if from == to
            || (item.directory && to.strip_prefix(from).is_some_and(|s| s.starts_with('/')))
        {
            return Err("Выберите другую папку или имя".into());
        }
        let sftp = self.sftp().await?;
        check_entry(&sftp, from, item).await?;
        ensure_free(&sftp, to).await?;
        sftp.rename(from, to).await.map_err(message)
    }

    pub async fn remove_entry(&self, path: &str, item: &FileEntry) -> Result<(), String> {
        let sftp = self.sftp().await?;
        check_entry(&sftp, path, item).await?;
        if item.directory {
            // RMDIR refuses non-empty directories, without recursive deletes.
            sftp.remove_dir(path).await.map_err(|e| {
                format!(
                    "Не удалось удалить папку. Проверьте, что она пуста и у вас есть права. {e}"
                )
            })
        } else {
            sftp.remove_file(path).await.map_err(message)
        }
    }
}

async fn ensure_free(sftp: &SftpSession, path: &str) -> Result<(), String> {
    match sftp.symlink_metadata(path).await {
        Ok(_) => Err("Объект с таким именем уже существует".into()),
        Err(Error::Status(status)) if status.status_code == StatusCode::NoSuchFile => Ok(()),
        Err(error) => Err(message(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_mutate_real_entries() {
        for bad in [
            "/",
            "",
            "./entry",
            "/./entry",
            "/../entry",
            "/tmp/..",
            "/a//b",
            "/a\nname",
            "/dir/",
        ] {
            assert!(checked(bad).is_err());
        }
        assert!(checked("/srv/Сайт 2/.private").is_ok());
    }
}
