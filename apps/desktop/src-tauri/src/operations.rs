//! Explicit per-entry operations. No recursive deletes or overwriting rename.
use crate::{
    files::{display_path, remote_file, safe_join, typed_folder},
    session::{Session, Sessions},
};
use serde::Deserialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::State;
use termium_ssh::FileEntry;

pub type Result<T> = std::result::Result<T, String>;
pub fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Clone, Deserialize)]
pub struct Location {
    pub id: String,
    pub dir: String,
    pub local: bool,
}

#[derive(Clone)]
pub enum Folder {
    Local(PathBuf),
    Remote(Arc<Session>, String),
}

impl Location {
    pub async fn resolve(&self, sessions: &Sessions) -> Result<Folder> {
        let session = sessions.get(&self.id).await?;
        if self.local {
            let path = session
                .directory
                .lock()
                .await
                .clone()
                .ok_or("Выберите локальную папку")?;
            if self.dir != display_path(&path)? {
                return Err("Локальная папка изменилась. Обновите список файлов.".into());
            }
            Ok(Folder::Local(path))
        } else {
            remote_file(&self.dir, "check")?;
            if session.connection.is_none() {
                return Err("Нет SSH-подключения".into());
            }
            Ok(Folder::Remote(session, self.dir.clone()))
        }
    }
}

fn name_ok(name: &str) -> Result<()> {
    if name.trim().is_empty()
        || matches!(name, "." | "..")
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err("Введите имя без пути, точек «.» или «..» и управляющих символов".into());
    }
    Ok(())
}

pub fn validate_entries(items: &[FileEntry]) -> Result<()> {
    if items.is_empty() {
        return Err("Ничего не выбрано".into());
    }
    let mut names = std::collections::HashSet::new();
    for item in items {
        name_ok(&item.name)?;
        if !names.insert(&item.name) {
            return Err("Повторяющееся имя в выделении".into());
        }
    }
    Ok(())
}

fn checked_local(dir: &Path, item: &FileEntry) -> Result<PathBuf> {
    let path = safe_join(dir, &item.name)?;
    let meta = path.symlink_metadata().map_err(error)?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|v| v.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|v| v.as_secs());
    if !meta.is_dir() && !meta.is_file()
        || meta.is_dir() != item.directory
        || !item.directory
            && (meta.len() != item.size || item.modified.zip(modified).is_some_and(|(a, b)| a != b))
    {
        return Err("Объект изменился. Обновите список файлов.".into());
    }
    Ok(path)
}

#[cfg(windows)]
fn rename_new(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS},
    };
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (a, b) = (wide(from), wide(to));
    // Both paths are validated and NUL terminated. Flags 0 refuses a
    // replacement and cannot silently turn a failed move into copy/delete.
    unsafe { MoveFileExW(PCWSTR(a.as_ptr()), PCWSTR(b.as_ptr()), MOVE_FILE_FLAGS(0)) }
        .map_err(error)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn rename_new(from: &Path, to: &Path) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let a = std::ffi::CString::new(from.as_os_str().as_bytes()).map_err(error)?;
    let b = std::ffi::CString::new(to.as_os_str().as_bytes()).map_err(error)?;
    // Both calls atomically reject an existing destination.
    #[cfg(target_os = "macos")]
    let rc = unsafe { libc::renamex_np(a.as_ptr(), b.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let rc = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            a.as_ptr(),
            libc::AT_FDCWD,
            b.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if rc != 0 {
        return Err(error(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn rename_new(_: &Path, _: &Path) -> Result<()> {
    Err("Платформа не поддерживает безопасное перемещение".into())
}

impl Folder {
    pub async fn destination(&self, input: &str) -> Result<Self> {
        if input.trim().is_empty() {
            return Err("Введите папку назначения".into());
        }
        match self {
            Self::Local(dir) => {
                let (base, target) = (dir.clone(), input.to_owned());
                let path = tokio::task::spawn_blocking(move || typed_folder(Some(&base), &target))
                    .await
                    .map_err(error)??;
                Ok(Self::Local(path))
            }
            Self::Remote(session, dir) => {
                let path = match input {
                    "~" => ".".to_owned(),
                    v if v.starts_with("~/") => format!(".{}", &v[1..]),
                    v if v.starts_with('/') => v.to_owned(),
                    v => format!("{}/{}", dir.trim_end_matches('/'), v),
                };
                let absolute = session
                    .connection
                    .as_ref()
                    .ok_or("Сеанс закрыт")?
                    .folder_address(&path)
                    .await?;
                Ok(Self::Remote(session.clone(), absolute))
            }
        }
    }

    async fn create(&self, name: &str) -> Result<()> {
        name_ok(name)?;
        match self {
            Self::Local(dir) => tokio::fs::create_dir(safe_join(dir, name)?)
                .await
                .map_err(error),
            Self::Remote(session, dir) => {
                session
                    .connection
                    .as_ref()
                    .ok_or("Сеанс закрыт")?
                    .make_folder(&remote_file(dir, name)?)
                    .await
            }
        }
    }

    pub async fn move_replacing(
        &self,
        item: &FileEntry,
        target: &Self,
        expected: blake3::Hash,
        progress: &mut (dyn FnMut(u64) -> Result<()> + Send),
    ) -> Result<()> {
        if item.directory {
            return Err("Папки заменять нельзя".into());
        }
        match (self, target) {
            (Self::Local(dir), Self::Local(folder)) => {
                let to = safe_join(folder, &item.name)?;
                if termium_ssh::local_digest(&to, progress).await? != expected {
                    return Err("Файл назначения изменился. Замена отменена.".into());
                }
                let from = checked_local(dir, item)?;
                if from == to || !to.symlink_metadata().map_err(error)?.is_file() {
                    return Err("Такое перемещение невозможно".into());
                }
                progress(item.size)?;
                tokio::fs::rename(from, to).await.map_err(error)
            }
            (Self::Remote(session, dir), Self::Remote(peer, path))
                if Arc::ptr_eq(session, peer) =>
            {
                let from = remote_file(dir, &item.name)?;
                let to = remote_file(path, &item.name)?;
                let edits = session.edits.lock().await;
                if edits.contains_path(&from) || edits.contains_path(&to) {
                    return Err("Сначала завершите редактирование локальной копии.".into());
                }
                session
                    .connection
                    .as_ref()
                    .ok_or("Сеанс закрыт")?
                    .move_replacing(&from, &to, item, expected, progress)
                    .await
            }
            _ => Err("Перемещение доступно в пределах одного подключения.".into()),
        }
    }

    pub async fn change(&self, item: &FileEntry, target: Option<(&Self, &str)>) -> Result<()> {
        name_ok(&item.name)?;
        if let Some((_, name)) = target {
            name_ok(name)?;
        }
        let mismatch =
            "Перемещение доступно в пределах одного подключения. Используйте копирование.";
        match self {
            Self::Local(dir) => {
                let to = match target {
                    None => None,
                    Some((Self::Local(path), name)) => Some(safe_join(path, name)?),
                    _ => return Err(mismatch.into()),
                };
                let (dir, item) = (dir.clone(), item.clone());
                tokio::task::spawn_blocking(move || {
                    let from = checked_local(&dir, &item)?;
                    if let Some(path) = to {
                        if item.directory && path.starts_with(&from) {
                            return Err("Папку нельзя переместить в себя".into());
                        }
                        rename_new(&from, &path)
                    } else if item.directory {
                        fs::remove_dir(from).map_err(error)
                    } else {
                        fs::remove_file(from).map_err(error)
                    }
                })
                .await
                .map_err(error)?
            }
            Self::Remote(session, dir) => {
                let ssh = session.connection.as_ref().ok_or("Сеанс закрыт")?;
                let from = remote_file(dir, &item.name)?;
                let edits = session.edits.lock().await;
                if edits.contains_path(&from) {
                    return Err("Сначала завершите редактирование локальной копии.".into());
                }
                match target {
                    Some((Self::Remote(peer, path), name)) if Arc::ptr_eq(peer, session) => {
                        ssh.move_entry(&from, &remote_file(path, name)?, item).await
                    }
                    None => ssh.remove_entry(&from, item).await,
                    _ => Err(mismatch.into()),
                }
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Create { name: String },
    Rename { item: FileEntry, name: String },
    Delete { items: Vec<FileEntry> },
    Reveal,
}

#[tauri::command]
pub async fn file_action(
    sessions: State<'_, Sessions>,
    location: Location,
    action: Action,
) -> Result<()> {
    let from = location.resolve(&sessions).await?;
    let items = match action {
        Action::Create { name } => return from.create(&name).await,
        Action::Rename { item, name } => return from.change(&item, Some((&from, &name))).await,
        Action::Delete { items } => items,
        Action::Reveal => {
            return match from {
                Folder::Local(dir) => crate::edits::reveal(&dir),
                _ => Err("Выберите локальную папку".into()),
            }
        }
    };
    validate_entries(&items)?;
    let mut errors = Vec::new();
    for item in &items {
        if let Err(e) = from.change(item, None).await {
            errors.push(format!("{} — {e}", item.name));
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn entry(name: &str, directory: bool) -> FileEntry {
        FileEntry {
            name: name.into(),
            directory,
            size: 4,
            modified: None,
        }
    }

    #[tokio::test]
    async fn move_and_rename_folders_never_overwrite_and_delete_only_empty() {
        let dir = tempfile::tempdir().unwrap();
        let base = Folder::Local(dir.path().canonicalize().unwrap());
        for bad in ["..", "../escape", "a/b", "a\nb", "", "  ", "NUL"] {
            assert!(base.create(bad).await.is_err());
        }
        base.create("Сайт").await.unwrap();
        base.create("out").await.unwrap();
        let source = entry("Сайт", true);
        fs::write(dir.path().join("Сайт/test.txt"), b"data").unwrap();
        assert!(base.change(&source, None).await.is_err());
        assert!(base.change(&source, Some((&base, "out"))).await.is_err());
        base.change(&source, Some((&base, "site"))).await.unwrap();
        let out = base.destination("out").await.unwrap();
        base.change(&entry("site", true), Some((&out, "site")))
            .await
            .unwrap();
        let sub = out.destination("site").await.unwrap();
        let item = entry("test.txt", false);
        fs::write(dir.path().join("out/test.txt"), b"keep").unwrap();
        assert!(sub.change(&item, Some((&out, "test.txt"))).await.is_err());
        assert_eq!(fs::read(dir.path().join("out/test.txt")).unwrap(), b"keep");
        sub.change(&item, Some((&out, "new.txt"))).await.unwrap();
        assert_eq!(fs::read(dir.path().join("out/new.txt")).unwrap(), b"data");
        out.change(&entry("site", true), None).await.unwrap();
        assert!(!dir.path().join("out/site").exists());
        assert!(out.change(&entry("../outside", false), None).await.is_err());
        fs::write(dir.path().join("out/new.txt"), b"changed").unwrap();
        assert!(out.change(&entry("new.txt", false), None).await.is_err());
        assert!(dir.path().join("out/new.txt").exists());
    }
}
