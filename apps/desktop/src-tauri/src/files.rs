use crate::session::Sessions;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use termium_ssh::FileEntry;

fn error<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn pick_key(
    app: AppHandle,
    store: State<'_, crate::Profiles>,
) -> Result<Option<String>, String> {
    let path = app
        .dialog()
        .file()
        .set_title(crate::localization::title("Выберите приватный ключ"))
        .blocking_pick_file();
    path.map(|p| {
        let value = p
            .into_path()
            .map_err(error)?
            .into_os_string()
            .into_string()
            .map_err(|_| "Путь не поддерживает UTF-8".to_string())?;
        store.storage()?.select_key(&value)?;
        Ok(value)
    })
    .transpose()
}

#[derive(Serialize)]
pub struct Folder {
    path: String,
    entries: Vec<FileEntry>,
}

// Show a path which can be pasted back into the address bar or Explorer.
// Windows canonicalize() prefixes local paths with the extended path syntax.
pub(crate) fn display_path(path: &Path) -> Result<String, String> {
    let text = path.to_str().ok_or("Путь не поддерживает UTF-8")?;
    #[cfg(windows)]
    if let Some(full) = text.strip_prefix(r"\\?\") {
        if let Some(unc) = full.strip_prefix(r"UNC\") {
            return Ok(format!(r"\\{unc}"));
        }
        if full.as_bytes().get(1) == Some(&b':') {
            return Ok(full.to_string());
        }
    }
    Ok(text.to_owned())
}

// Only an explicit local address-bar submission may supply a complete path.
// Transfer names and directory entries must still pass safe_join().
pub(crate) fn typed_folder(current: Option<&Path>, text: &str) -> Result<PathBuf, String> {
    if text.trim().is_empty() || text.chars().any(char::is_control) {
        return Err("Введите путь к папке на компьютере".into());
    }
    let path = Path::new(text);
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let rest = match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::Disk(_) if path.is_absolute() => &text[2..],
                Prefix::UNC(_, _) => text,
                _ => return Err("Укажите полный путь на диске или сетевую папку".into()),
            },
            _ => text,
        };
        if rest.contains(':') || (path.has_root() && !path.is_absolute()) {
            return Err("Укажите букву диска и путь к папке".into());
        }
    }
    let next = if path.is_absolute() {
        path.to_owned()
    } else if let Ok(tail) = path.strip_prefix("~") {
        std::env::home_dir()
            .ok_or("Папка пользователя недоступна")?
            .join(tail)
    } else {
        current.ok_or("Введите абсолютный путь к папке")?.join(path)
    };
    let resolved = next.canonicalize().map_err(error)?;
    if !resolved.is_dir() {
        return Err("Выберите папку. По этому адресу находится файл.".into());
    }
    Ok(resolved)
}

fn read_folder(path: &Path) -> Result<Folder, String> {
    let mut entries = Vec::new();
    for file in path.read_dir().map_err(error)? {
        let file = file.map_err(error)?;
        let Ok(name) = file.file_name().into_string() else {
            continue;
        };
        let Ok(info) = file.metadata() else { continue };
        if !info.is_dir() && !info.is_file() {
            continue;
        }
        entries.push(FileEntry {
            name,
            directory: info.is_dir(),
            size: info.len(),
            modified: info
                .modified()
                .ok()
                .and_then(|mtime| mtime.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs()),
        });
    }
    Ok(Folder {
        path: display_path(path)?,
        entries,
    })
}

// A remote filename must never resolve to a local path, stream or device.
pub(crate) fn safe_join(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix)
            .is_some_and(|s| s.chars().count() == 1 && s.chars().all(|c| c.is_numeric()))
    });
    if name.is_empty()
        || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|'])
        || name.ends_with(['.', ' '])
        || name.chars().any(char::is_control)
        || device
    {
        return Err("Неподдерживаемое имя файла".into());
    }
    Ok(dir.join(name))
}

#[tauri::command]
pub async fn local_folder(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    id: String,
    choose: bool,
    child: Option<String>,
    path: Option<String>,
) -> Result<Option<Folder>, String> {
    let session = sessions.get(&id).await?;
    let mut current = session.directory.lock().await;
    let next = if let Some(path) = path {
        if choose || child.is_some() {
            return Err("Неоднозначный путь к папке".into());
        }
        let base = current.clone();
        tokio::task::spawn_blocking(move || typed_folder(base.as_deref(), &path))
            .await
            .map_err(error)??
    } else if choose {
        let Some(p) = app
            .dialog()
            .file()
            .set_title(crate::localization::title("Открыть локальную папку"))
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        p.into_path().map_err(error)?
    } else if let Some(dir) = current.as_ref() {
        match child.as_deref() {
            Some("..") => dir.parent().unwrap_or(dir).to_owned(),
            Some(name) => safe_join(dir, name)?,
            None => dir.clone(),
        }
    } else {
        return Ok(None);
    };
    let folder_path = next.clone();
    let folder = tokio::task::spawn_blocking(move || read_folder(&folder_path))
        .await
        .map_err(error)??;
    *current = Some(next);
    Ok(Some(folder))
}

#[tauri::command]
pub async fn remote_folder(
    sessions: State<'_, Sessions>,
    id: String,
    path: String,
) -> Result<Folder, String> {
    let session = sessions.get(&id).await?;
    let (path, entries) = session
        .connection
        .as_ref()
        .ok_or("Нет SSH-подключения")?
        .list_folder(&path)
        .await?;
    Ok(Folder { path, entries })
}

pub(crate) fn remote_file(dir: &str, name: &str) -> Result<String, String> {
    if !dir.starts_with('/')
        || dir.contains(['\n', '\r', '\0'])
        || matches!(name, "" | "." | "..")
        || name.contains(['/', '\0'])
    {
        return Err("Недопустимый путь на сервере".into());
    }
    Ok(format!("{}/{}", dir.trim_end_matches('/'), name))
}

pub(crate) fn remote_target(dir: &str, child: Option<&str>, name: &str) -> Result<String, String> {
    match child {
        Some("..") => {
            let parent = dir
                .trim_end_matches('/')
                .rsplit_once('/')
                .map_or("", |(path, _)| path);
            remote_file(if parent.is_empty() { "/" } else { parent }, name)
        }
        Some(child) => remote_file(&remote_file(dir, child)?, name),
        None => remote_file(dir, name),
    }
}

pub(crate) fn local_target(dir: &Path, child: Option<&str>, name: &str) -> Result<PathBuf, String> {
    let path = match child {
        Some("..") => dir.parent().unwrap_or(dir).to_owned(),
        Some(child) => {
            let folder = safe_join(dir, child)?;
            if !folder.symlink_metadata().map_err(error)?.is_dir() {
                return Err("Папка назначения недоступна".into());
            }
            folder
        }
        None => dir.to_owned(),
    };
    safe_join(&path, name)
}

#[tauri::command]
pub async fn cancel_transfer(
    sessions: State<'_, Sessions>,
    id: String,
    token: String,
) -> Result<(), String> {
    let session = sessions.get(&id).await?;
    session.stop_transfer(token)
}

pub(crate) fn reporter(
    session: &crate::session::Session,
    token: String,
    progress: tauri::ipc::Channel<u64>,
) -> impl FnMut(u64) -> Result<(), String> + Send + '_ {
    let mut last = std::time::Instant::now();
    move |bytes| {
        if session.transfer_stopped(&token) {
            return Err("Передача остановлена".into());
        }
        if last.elapsed().as_millis() >= 90 {
            let _ = progress.send(bytes);
            last = std::time::Instant::now();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn destination_folder_is_a_single_visible_component() {
        let parent = tempfile::tempdir().unwrap();
        let dir = parent.path().join("current");
        let sub = dir.join("dest");
        std::fs::create_dir_all(&sub).unwrap();
        assert_eq!(
            local_target(&dir, Some("dest"), "x.txt").unwrap(),
            sub.join("x.txt")
        );
        assert_eq!(
            local_target(&dir, Some(".."), "x.txt").unwrap(),
            parent.path().join("x.txt")
        );
        assert_eq!(remote_target("/data", Some(".."), "x").unwrap(), "/x");
        assert_eq!(
            remote_target("/data", Some("out"), "x:y").unwrap(),
            "/data/out/x:y"
        );
        for bad in ["./escape", "a/b", "/absolute", "a\0b", "", "."] {
            assert!(local_target(&dir, Some(bad), "doc").is_err());
            assert!(remote_target("/data", Some(bad), "doc").is_err());
            assert!(remote_file("/data", bad).is_err());
        }
        assert!(remote_file("relative", "doc").is_err());
        assert!(local_target(&dir, Some("dest"), "../outside").is_err());
    }

    #[test]
    fn address_bar_accepts_local_folders_only_and_round_trips() {
        let temp = tempfile::tempdir().unwrap();
        let nested = temp.path().join("Новая папка с пробелами");
        std::fs::create_dir(&nested).unwrap();
        std::fs::write(nested.join("file.txt"), b"test").unwrap();
        let first = typed_folder(None, nested.to_str().unwrap()).unwrap();
        let folder = read_folder(&first).unwrap();
        assert_eq!(folder.entries.len(), 1);
        assert!(!folder.path.starts_with(r"\\?\"));
        assert_eq!(typed_folder(None, &folder.path).unwrap(), first);
        assert_eq!(
            typed_folder(Some(&first), "..").unwrap(),
            temp.path().canonicalize().unwrap()
        );
        assert_eq!(
            typed_folder(Some(temp.path()), "Новая папка с пробелами").unwrap(),
            first
        );
        for bad in ["", "  ", "missing", "file.txt", "a\nb"] {
            assert!(typed_folder(Some(&first), bad).is_err());
        }
        #[cfg(windows)]
        for bad in [
            r"\\.\pipe\bad",
            r"\\?\C:\",
            r"C:relative",
            r"\no-drive",
            "file.txt:ads",
        ] {
            assert!(typed_folder(Some(&first), bad).is_err());
        }
    }
    #[test]
    fn rejects_special_names() {
        for name in [
            "..",
            ".",
            "",
            "../id_rsa",
            "/tmp/file",
            r"C:\data",
            r"..\data",
            "con.txt",
            "a:stream",
            "COM1",
            "x\0x",
        ] {
            assert!(safe_join(Path::new("files"), name).is_err(), "{name}");
        }
        assert!(safe_join(Path::new("files"), "данные 01.txt").is_ok());
    }
}
