//! An edit ticket belongs to one verified SSH session and one remote path.
//! The webview never supplies a local path, program or bytes for upload.
use crate::{
    files::{display_path, remote_file, reporter, safe_join},
    session::Sessions,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime},
};
use tauri::{AppHandle, Manager, State};
use tempfile::TempDir;

use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
const CLOSED: &str = "Редактирование уже завершено";

#[derive(Default)]
pub struct Edits(HashMap<String, Edit>);

impl Edits {
    pub fn contains_path(&self, path: &str) -> bool {
        self.0.values().any(|edit| {
            edit.remote == path
                || edit
                    .remote
                    .strip_prefix(path)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
    }

    pub fn clear(&mut self) {
        self.0.clear();
    }
}

struct Edit {
    remote: String,
    path: PathBuf,
    folder: TempDir,
    original: blake3::Hash,
    checked: Option<(Stamp, Instant, blake3::Hash)>,
    pending: Option<(Stamp, Instant)>,
    binary: bool,
}

#[derive(Eq, PartialEq, Clone, Copy)]
struct Stamp(u64, Option<SystemTime>);

fn stamp(path: &Path) -> Result<Stamp> {
    let meta = path.symlink_metadata().map_err(error)?;
    if !meta.is_file() {
        return Err("Локальная копия недоступна".into());
    }
    Ok(Stamp(meta.len(), meta.modified().ok()))
}

fn digest_local(path: &Path) -> Result<blake3::Hash> {
    let before = stamp(path)?;
    let mut hash = blake3::Hasher::new();
    hash.update_reader(File::open(path).map_err(error)?)
        .map_err(error)?;
    if before.0 != hash.count() || before != stamp(path)? {
        return Err("Редактор ещё записывает файл. Повторите сохранение.".into());
    }
    Ok(hash.finalize())
}

// Snapshot a confirmed revision in a private, automatically removed file.
// A second Save in the editor cannot alter the bytes already approved.
fn snapshot(
    path: &Path,
    revision: &str,
    original: blake3::Hash,
    mut cancelled: impl FnMut() -> Result<()>,
) -> Result<(File, u64, blake3::Hash)> {
    let before = stamp(path)?;
    let mut input = File::open(path).map_err(error)?;
    let mut copy = tempfile::tempfile_in(path.parent().ok_or(CLOSED)?).map_err(error)?;
    let mut hash = blake3::Hasher::new();
    let mut buffer = vec![0; 128 * 1024];
    loop {
        cancelled()?;
        let n = input.read(&mut buffer).map_err(error)?;
        if n == 0 {
            break;
        }
        copy.write_all(&buffer[..n]).map_err(error)?;
        hash.update(&buffer[..n]);
    }
    let digest = hash.finalize();
    if before.0 != hash.count()
        || before != stamp(path)?
        || digest.to_hex().as_str() != revision
        || digest == original
    {
        return Err("Локальная версия изменилась. Подтвердите её ещё раз.".into());
    }
    copy.rewind().map_err(error)?;
    Ok((copy, hash.count(), digest))
}

fn edit_root(app: &AppHandle) -> Result<PathBuf> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(error)?
        .join("edits");
    fs::create_dir_all(&dir).map_err(error)?;
    Ok(dir)
}

fn is_binary(bytes: &[u8]) -> bool {
    !bytes.starts_with(&[0xff, 0xfe])
        && !bytes.starts_with(&[0xfe, 0xff])
        && bytes.iter().take(8192).any(|&v| v == 0)
}

impl Edit {
    fn location(root: &Path, name: &str) -> Result<(TempDir, PathBuf)> {
        let folder = tempfile::Builder::new()
            .prefix("edit-")
            .tempdir_in(root)
            .map_err(error)?;
        let mut path =
            safe_join(folder.path(), name).unwrap_or_else(|_| folder.path().join("document.txt"));
        // A server must not turn a document into a workspace, editor plugin,
        // shell shortcut or executable when the copy is revealed in Explorer.
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if matches!(
            ext.as_str(),
            "code-workspace"
                | "vsix"
                | "lnk"
                | "url"
                | "desktop"
                | "exe"
                | "com"
                | "cmd"
                | "bat"
                | "pif"
                | "scr"
                | "msi"
                | "hta"
                | "scf"
                | "cpl"
                | "dll"
        ) {
            path.set_extension(format!("{ext}.txt"));
        }
        Ok((folder, path))
    }
    fn downloaded(
        folder: TempDir,
        path: PathBuf,
        remote: String,
        original: blake3::Hash,
    ) -> Result<Self> {
        let mut prefix = Vec::new();
        File::open(&path)
            .map_err(error)?
            .take(8192)
            .read_to_end(&mut prefix)
            .map_err(error)?;
        let checked = Some((stamp(&path)?, Instant::now(), original));
        Ok(Self {
            remote,
            path,
            folder,
            original,
            checked,
            pending: None,
            binary: is_binary(&prefix),
        })
    }

    #[cfg(test)]
    fn create(root: &Path, remote: String, name: &str, bytes: &[u8]) -> Result<Self> {
        let (folder, path) = Self::location(root, name)?;
        fs::write(&path, bytes).map_err(error)?;
        Self::downloaded(folder, path, remote, blake3::hash(bytes))
    }

    // Follow the pathname, not the inode. Many editors save by atomic rename.
    // Wait for a stable observation before prompting for an in-place write.
    fn observe(&mut self, now: Instant) -> Result<Option<String>> {
        let current = stamp(&self.path)?;
        if let Some((last, at, digest)) = self.checked {
            if current == last
                && now.duration_since(at) < Duration::from_secs(15 + current.0 / 1_048_576)
            {
                self.pending = None;
                return Ok((digest != self.original).then(|| digest.to_hex().to_string()));
            }
        }
        if self
            .checked
            .as_ref()
            .is_none_or(|(last, _, _)| current != *last)
        {
            match self.pending {
                Some((previous, since)) if current == previous => {
                    if now.duration_since(since) < Duration::from_millis(350) {
                        return Ok(None);
                    }
                }
                _ => {
                    self.pending = Some((current, now));
                    return Ok(None);
                }
            }
        }
        let digest = digest_local(&self.path)?;
        self.checked = Some((current, now, digest));
        self.pending = None;
        Ok((digest != self.original).then(|| digest.to_hex().to_string()))
    }

    fn clean(&self) -> bool {
        digest_local(&self.path).is_ok_and(|digest| digest == self.original)
    }
}

impl Drop for Edit {
    fn drop(&mut self) {
        // Preserve unconfirmed edits, including an editor saving concurrently
        // with a tab close, or a temporarily unreadable document.
        self.folder.disable_cleanup(true);
        // Only remove this exact document. Never remove backups or files
        // created by Save As inside the working directory.
        if self.clean() {
            let _ = fs::remove_file(&self.path);
            let _ = fs::remove_dir(self.folder.path());
        }
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Editor {
    System,
    Code,
    Folder,
}

fn launch(mut command: Command) -> Result<()> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command.spawn().map_err(error)?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(windows)]
fn windows_root() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
}

pub(crate) fn reveal(dir: &Path) -> Result<()> {
    #[cfg(windows)]
    let mut cmd = Command::new(windows_root().join("explorer.exe"));
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = Command::new("/usr/bin/xdg-open");
    cmd.arg(display_path(dir)?);
    launch(cmd)
}

// Never pass an untrusted file to a shell, or invoke its file association.
// Open documents in a known text editor. Reveal binary files for the user.
fn open_document(path: &Path, editor: Editor, binary: bool) -> Result<bool> {
    if binary || matches!(editor, Editor::Folder) {
        reveal(path.parent().ok_or("Папка недоступна")?)?;
        return Ok(false);
    }
    let code = matches!(editor, Editor::Code);
    #[cfg(windows)]
    let mut cmd = if code {
        let code_path = [
            ("LOCALAPPDATA", r"Programs\Microsoft VS Code\Code.exe"),
            ("ProgramFiles", r"Microsoft VS Code\Code.exe"),
            ("ProgramFiles(x86)", r"Microsoft VS Code\Code.exe"),
        ]
        .into_iter()
        .filter_map(|(var, file)| std::env::var_os(var).map(|p| PathBuf::from(p).join(file)))
        .find(|p| p.is_file())
        .ok_or("VS Code не найден. Выберите другой редактор в настройках SFTP.")?;
        Command::new(code_path)
    } else {
        Command::new(windows_root().join("System32").join("notepad.exe"))
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut cmd = Command::new("/usr/bin/open");
        if code {
            cmd.args(["-a", "Visual Studio Code"]);
        } else {
            cmd.arg("-e");
        }
        cmd
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = Command::new(if code {
        "/usr/bin/code"
    } else {
        "/usr/bin/gedit"
    });
    cmd.arg(display_path(path)?);
    launch(cmd)?;
    Ok(true)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    edit_id: String,
    local_path: String,
    opened: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    edit_id: String,
    revision: Option<String>,
    size: Option<u64>,
    error: Option<String>,
}

#[derive(Deserialize)]
pub struct OpenRequest {
    dir: String,
    name: String,
    editor: Editor,
    token: String,
}

#[tauri::command]
pub async fn open_edit(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    id: String,
    request: OpenRequest,
    progress: tauri::ipc::Channel<u64>,
) -> Result<Opened> {
    let OpenRequest {
        dir,
        name,
        editor,
        token,
    } = request;
    let session = sessions.get(&id).await?;
    let ssh = session.connection.as_ref().ok_or("Нет SSH-подключения")?;
    let remote = remote_file(&dir, &name)?;
    let mut edits = session.edits.lock().await;
    let existing = edits
        .0
        .iter()
        .find(|(_, edit)| edit.remote == remote)
        .map(|(key, _)| key.clone());
    let reuse = existing.is_some();
    let edit_id = if let Some(key) = existing {
        key
    } else {
        let root = edit_root(&app)?;
        let (folder, path) = Edit::location(&root, &name)?;
        let mut report = reporter(&session, token, progress);
        let hash = ssh.download_for_edit(&remote, &path, &mut report).await?;
        let edit = Edit::downloaded(folder, path, remote, hash)?;
        let key = Uuid::new_v4().to_string();
        edits.0.insert(key.clone(), edit);
        key
    };
    let edit = edits.0.get(&edit_id).ok_or(CLOSED)?;
    stamp(&edit.path)?;
    let opened = match open_document(&edit.path, editor, edit.binary) {
        Ok(opened) => opened,
        Err(error) => {
            if !reuse {
                edits.0.remove(&edit_id);
            }
            return Err(error);
        }
    };
    Ok(Opened {
        edit_id,
        local_path: display_path(&edit.path)?,
        opened,
    })
}

#[tauri::command]
pub async fn check_edits(sessions: State<'_, Sessions>, id: String) -> Result<Vec<Status>> {
    let session = sessions.get(&id).await?;
    tokio::task::spawn_blocking(move || {
        let mut edits = session.edits.blocking_lock();
        let now = Instant::now();
        edits
            .0
            .iter_mut()
            .map(|(key, edit)| {
                let result = edit.observe(now);
                Status {
                    edit_id: key.clone(),
                    size: edit.checked.map(|(stamp, _, _)| stamp.0),
                    revision: result.as_ref().ok().cloned().flatten(),
                    error: result.err(),
                }
            })
            .collect()
    })
    .await
    .map_err(error)
}

#[tauri::command]
pub async fn save_edit(
    sessions: State<'_, Sessions>,
    id: String,
    edit_id: String,
    revision: String,
    token: String,
    progress: tauri::ipc::Channel<u64>,
) -> Result<()> {
    let session = sessions.get(&id).await?;
    let ssh = session.connection.as_ref().ok_or("Нет SSH-подключения")?;
    let mut edits = session.edits.lock().await;
    let edit = edits.0.get_mut(&edit_id).ok_or(CLOSED)?;
    let path = edit.path.clone();
    let original = edit.original;
    let guard = session.clone();
    let cancel_token = token.clone();
    let (file, size, hash) = tokio::task::spawn_blocking(move || {
        snapshot(&path, &revision, original, || {
            if guard.transfer_stopped(&cancel_token) {
                return Err("Сохранение отменено".into());
            }
            Ok(())
        })
    })
    .await
    .map_err(error)??;
    let mut file = tokio::fs::File::from_std(file);
    let mut report = reporter(&session, token, progress);
    ssh.save_edit(&edit.remote, original, &mut file, size, &mut report)
        .await?;
    edit.original = hash;
    Ok(())
}

#[tauri::command]
pub async fn reveal_edit(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    id: Option<String>,
    edit_id: Option<String>,
) -> Result<()> {
    if let (Some(id), Some(edit_id)) = (id, edit_id) {
        let session = sessions.get(&id).await?;
        let edits = session.edits.lock().await;
        return reveal(edits.0.get(&edit_id).ok_or(CLOSED)?.folder.path());
    }
    reveal(&edit_root(&app)?)
}

#[tauri::command]
pub async fn finish_edit(
    sessions: State<'_, Sessions>,
    id: String,
    edit_id: String,
) -> Result<bool> {
    let session = sessions.get(&id).await?;
    let edit = session
        .edits
        .lock()
        .await
        .0
        .remove(&edit_id)
        .ok_or(CLOSED)?;
    tokio::task::spawn_blocking(move || {
        let path = edit.path.clone();
        drop(edit);
        path.exists()
    })
    .await
    .map_err(error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watches_editor_replace_and_binds_an_exact_version() {
        let root = tempfile::tempdir().unwrap();
        let mut copy = Edit::create(root.path(), "/etc/n.conf".into(), "n.conf", b"v1").unwrap();
        let first = Instant::now();
        assert_eq!(copy.observe(first).unwrap(), None);
        let temp = copy.folder.path().join("temporary");
        fs::write(&temp, b"new version").unwrap();
        fs::rename(&temp, &copy.path).unwrap();
        assert_eq!(copy.observe(first + Duration::from_secs(1)).unwrap(), None);
        let revision = copy
            .observe(first + Duration::from_secs(2))
            .unwrap()
            .unwrap();
        let (mut approved, _, _) =
            snapshot(&copy.path, &revision, copy.original, || Ok(())).unwrap();
        fs::write(&copy.path, b"newer again").unwrap();
        let mut saved = Vec::new();
        approved.read_to_end(&mut saved).unwrap();
        assert_eq!(saved, b"new version");
        drop(approved);
        assert!(snapshot(&copy.path, &revision, copy.original, || Ok(())).is_err());
        let tick = first + Duration::from_secs(20);
        copy.observe(tick).unwrap();
        let newer = copy
            .observe(tick + Duration::from_secs(1))
            .unwrap()
            .unwrap();
        assert_ne!(newer, revision);
        copy.original = snapshot(&copy.path, &newer, copy.original, || Ok(()))
            .unwrap()
            .2;
        assert!(copy
            .observe(tick + Duration::from_secs(2))
            .unwrap()
            .is_none());
        let path = copy.path.clone();
        drop(copy);
        assert!(!path.exists());
    }

    #[test]
    fn keep_files_created_by_save_as() {
        let root = tempfile::tempdir().unwrap();
        let original = Edit::create(root.path(), "/a".into(), "data.txt", b"old").unwrap();
        let path = original.path.clone();
        let extra = original.folder.path().join("renamed.txt");
        fs::write(&extra, b"new").unwrap();
        drop(original);
        assert!(!path.exists());
        assert_eq!(fs::read(extra).unwrap(), b"new");
    }

    #[test]
    fn keep_unsent_copies_and_isolate_names_across_hosts() {
        let root = tempfile::tempdir().unwrap();
        let one = Edit::create(root.path(), "/a".into(), "data.sh", b"first").unwrap();
        let two = Edit::create(root.path(), "/a".into(), "data.sh", b"second").unwrap();
        assert_ne!(one.folder.path(), two.folder.path());
        let path = one.path.clone();
        fs::write(&path, "edited").unwrap();
        drop(one);
        assert_eq!(fs::read(path).unwrap(), b"edited");
        assert_eq!(fs::read(&two.path).unwrap(), b"second");
    }

    #[test]
    fn local_edit_paths_cannot_escape_or_launch_shortcuts() {
        let root = tempfile::tempdir().unwrap();
        for name in [
            "../other",
            "x:secret",
            "a.lnk",
            "x.url",
            "task.code-workspace",
            "NUL",
            "a.exe",
        ] {
            let item = Edit::create(root.path(), "/doc".into(), name, b"abc").unwrap();
            assert_eq!(item.path.parent(), Some(item.folder.path()));
            assert_eq!(item.path.extension().unwrap(), "txt");
        }
        assert!(is_binary(b"\x7fELF\0"));
        assert!(!is_binary(b"\xff\xfea\0"));
        assert!(!is_binary(b"text"));
    }
}
