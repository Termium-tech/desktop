//! Clipboard, OS drop and file-picker transfers. The webview never supplies
//! arbitrary local paths to read. They come from an OS gesture, a picker or
//! the folder already selected by the user in this session.
use crate::{
    files::{local_target, remote_file, remote_target, safe_join},
    operations::{error, validate_entries, Folder, Location, Result},
    session::Sessions,
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, DragDropEvent, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use termium_ssh::FileEntry;
mod conflicts;
use conflicts::{Choice, Conflict, Decisions, Resolution, Style};
use uuid::Uuid;

#[derive(Default)]
pub struct Exchange {
    decisions: Decisions,
    dropped: Mutex<Option<DropGrant>>,
    clipboard: Mutex<Option<Clip>>,
}

struct DropGrant {
    ticket: String,
    time: Instant,
    paths: Vec<PathBuf>,
}

impl Exchange {
    fn grant(&self, paths: &[PathBuf]) -> Result<String> {
        let ticket = Uuid::new_v4().to_string();
        *self.dropped.lock().map_err(error)? = Some(DropGrant {
            ticket: ticket.clone(),
            time: Instant::now(),
            paths: paths.to_vec(),
        });
        Ok(ticket)
    }
    fn claim(&self, ticket: &str) -> Result<Vec<PathBuf>> {
        let mut grant = self.dropped.lock().map_err(error)?;
        if grant
            .as_ref()
            .is_some_and(|d| d.ticket == ticket && d.time.elapsed() < Duration::from_secs(60))
        {
            return Ok(grant.take().expect("checked above").paths);
        }
        Err("Сброс устарел. Перетащите файлы ещё раз.".into())
    }
    fn current(&self) -> Result<Option<Clip>> {
        let clipboard = self.clipboard.lock().map_err(error)?;
        #[cfg(windows)]
        let mut clipboard = clipboard;
        #[cfg(windows)]
        if clipboard.as_ref().is_some_and(|c| !c.mark.current()) {
            *clipboard = None;
        }
        Ok(clipboard.clone())
    }
}

// Coordinates are physical pixels. The active webview uses devicePixelRatio
// (including its zoom) to hit-test both the pane and a possible child folder.
pub fn drop_event(window: &tauri::Window, event: &DragDropEvent) {
    let (kind, position, count, ticket) = match event {
        DragDropEvent::Enter {
            position, paths, ..
        } => ("enter", Some(position), paths.len(), None),
        DragDropEvent::Over { position, .. } => ("over", Some(position), 0, None),
        DragDropEvent::Leave => ("leave", None, 0, None),
        DragDropEvent::Drop {
            position, paths, ..
        } => {
            let Ok(ticket) = window.state::<Exchange>().grant(paths) else {
                return;
            };
            ("drop", Some(position), paths.len(), Some(ticket))
        }
        _ => return,
    };
    let _ = window.emit(
        "file-drop",
        serde_json::json!({"kind":kind,"position":position,"count":count,"ticket":ticket}),
    );
}

#[derive(Clone)]
struct Clip {
    key: Uuid,
    #[cfg(windows)]
    mark: crate::explorer::ClipboardMark,
    location: Location,
    local_path: Option<PathBuf>,
    items: Vec<FileEntry>,
    cut: bool,
}

#[tauri::command]
pub fn can_paste(exchange: State<'_, Exchange>, location: Location) -> Result<bool> {
    if let Some(clip) = exchange.current()? {
        return Ok(!clip.cut
            || (clip.location.local == location.local
                && (location.local || clip.location.id == location.id)));
    }
    #[cfg(windows)]
    return Ok(crate::explorer::contains_files());
    #[cfg(not(windows))]
    Ok(false)
}

#[derive(Deserialize)]
pub struct ShellJob {
    owner: String,
    token: String,
}

#[tauri::command]
pub async fn clipboard_files(
    sessions: State<'_, Sessions>,
    exchange: State<'_, Exchange>,
    location: Location,
    items: Vec<FileEntry>,
    cut: bool,
    job: ShellJob,
    progress: Channel<Progress>,
) -> Result<()> {
    #[cfg(not(windows))]
    let _ = (job.owner, job.token, progress);
    validate_entries(&items)?;
    let folder = location.resolve(&sessions).await?;
    if !cut && items.iter().any(|e| e.directory) {
        return Err("Папки можно перемещать в пределах подключения".into());
    }
    #[cfg(windows)]
    let mark = if cut {
        crate::explorer::ClipboardMark::cut()
    } else {
        let monitor = crate::explorer::Monitor::new(
            &sessions.get(&job.owner).await?,
            job.token,
            progress,
            &items,
        );
        crate::explorer::copy(&folder, &items, monitor).await?
    };
    let local_path = match folder {
        Folder::Local(p) => Some(p),
        _ => None,
    };
    *exchange.clipboard.lock().map_err(error)? = Some(Clip {
        key: Uuid::new_v4(),
        #[cfg(windows)]
        mark,
        location,
        local_path,
        items,
        cut,
    });
    Ok(())
}

#[cfg(windows)]
#[tauri::command]
pub async fn drag_files(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    location: Location,
    items: Vec<FileEntry>,
    job: ShellJob,
    progress: Channel<Progress>,
) -> Result<bool> {
    validate_entries(&items)?;
    let folder = location.resolve(&sessions).await?;
    let monitor = crate::explorer::Monitor::new(
        &sessions.get(&job.owner).await?,
        job.token,
        progress,
        &items,
    );
    crate::explorer::start_drag(app, &folder, &items, monitor).await
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Source {
    Drop {
        ticket: String,
    },
    Pick,
    Paste,
    Download {
        items: Vec<FileEntry>,
    },
    Panels {
        location: Location,
        items: Vec<FileEntry>,
    },
    Move {
        items: Vec<FileEntry>,
        path: String,
    },
}

#[derive(Deserialize)]
pub struct Request {
    owner: String,
    token: String,
    location: Location,
    child: Option<String>,
    source: Source,
    #[serde(default)]
    style: Style,
}

#[derive(Clone, Serialize)]
pub struct Progress {
    phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    conflict: Option<Conflict>,
    name: String,
    index: usize,
    count: usize,
    done: u64,
    size: u64,
}

#[cfg(windows)]
impl Progress {
    pub(crate) fn shell(
        phase: &'static str,
        name: String,
        index: usize,
        count: usize,
        done: u64,
        size: u64,
    ) -> Self {
        Self {
            phase,
            name,
            index,
            count,
            done,
            size,
            conflict: None,
        }
    }
}

#[derive(Serialize)]
pub struct Summary {
    count: usize,
    sent: usize,
    skipped: usize,
    stopped: bool,
    moved: bool,
    errors: Vec<String>,
    #[serde(rename = "savedName")]
    saved_name: Option<String>,
}

enum Origin {
    Folder(Folder),
    External(Vec<PathBuf>),
}

struct Batch {
    origin: Origin,
    target: Folder,
    entries: Vec<FileEntry>,
    cutting: Option<Uuid>,
}

impl Batch {
    async fn external(paths: Vec<PathBuf>, target: Folder) -> Result<Self> {
        if paths.is_empty() {
            return Err("Выберите файлы".into());
        }
        let mut entries = Vec::with_capacity(paths.len());
        for path in &paths {
            if !path.is_absolute() {
                return Err("Нужен абсолютный путь из файлового менеджера".into());
            }
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or("Недопустимое имя файла")?
                .to_owned();
            let meta = tokio::fs::symlink_metadata(path).await.map_err(error)?;
            if !meta.is_file() {
                return Err(format!(
                    "{name} — выберите обычные файлы. Папки и ссылки не копируются."
                ));
            }
            entries.push(FileEntry {
                name,
                size: meta.len(),
                modified: None,
                directory: false,
            });
        }
        Ok(Self {
            origin: Origin::External(paths),
            entries,
            target,
            cutting: None,
        })
    }

    async fn prepare(
        app: &AppHandle,
        sessions: &Sessions,
        exchange: &Exchange,
        source: Source,
        location: Location,
    ) -> Result<Option<Self>> {
        let target = location.resolve(sessions).await?;
        let batch = match source {
            Source::Drop { ticket } => Self::external(exchange.claim(&ticket)?, target).await?,
            Source::Pick => {
                let Some(files) = app
                    .dialog()
                    .file()
                    .set_title(crate::localization::title("Выберите файлы для отправки"))
                    .blocking_pick_files()
                else {
                    return Ok(None);
                };
                let paths = files
                    .into_iter()
                    .map(|p| p.into_path().map_err(error))
                    .collect::<Result<Vec<_>>>()?;
                Self::external(paths, target).await?
            }
            Source::Paste => {
                if let Some(clip) = exchange.current()? {
                    let from = if let Some(dir) = clip.local_path {
                        Folder::Local(dir)
                    } else {
                        clip.location.resolve(sessions).await?
                    };
                    Self {
                        origin: Origin::Folder(from),
                        target,
                        entries: clip.items,
                        cutting: clip.cut.then_some(clip.key),
                    }
                } else {
                    #[cfg(windows)]
                    {
                        let paths = tokio::task::spawn_blocking(crate::explorer::pasted_paths)
                            .await
                            .map_err(error)??;
                        Self::external(paths, target).await?
                    }
                    #[cfg(not(windows))]
                    return Err("Скопируйте файлы в termium".into());
                }
            }
            Source::Move { items, path } => {
                validate_entries(&items)?;
                let dest = target.destination(&path).await?;
                Self {
                    origin: Origin::Folder(target),
                    target: dest,
                    entries: items,
                    cutting: Some(Uuid::nil()),
                }
            }
            Source::Panels { location, items } => {
                validate_entries(&items)?;
                if items.iter().any(|e| e.directory) {
                    return Err("Выберите обычные файлы".into());
                }
                Self {
                    origin: Origin::Folder(location.resolve(sessions).await?),
                    target,
                    entries: items,
                    cutting: None,
                }
            }
            Source::Download { items } => {
                if items.iter().any(|e| e.directory) {
                    return Err("Выберите обычные файлы".into());
                }
                validate_entries(&items)?;
                let Some(dir) = app
                    .dialog()
                    .file()
                    .set_title(crate::localization::title("Копировать в папку"))
                    .blocking_pick_folder()
                else {
                    return Ok(None);
                };
                Self {
                    origin: Origin::Folder(target),
                    target: Folder::Local(dir.into_path().map_err(error)?),
                    entries: items,
                    cutting: None,
                }
            }
        };
        Ok(Some(batch))
    }

    async fn one(
        &self,
        index: usize,
        child: Option<&str>,
        name: &str,
        replace: Option<(blake3::Hash, u64)>,
        verify: &mut (dyn FnMut(u64) -> Result<()> + Send),
        report: &mut (dyn FnMut(u64) -> Result<()> + Send),
    ) -> Result<()> {
        let item = &self.entries[index];
        if let (Origin::Folder(from), Some(_)) = (&self.origin, self.cutting) {
            let folder = match child {
                Some(part) => self.target.destination(part).await?,
                None => self.target.clone(),
            };
            report(0)?;
            if let Some((expected, _)) = replace {
                return from.move_replacing(item, &folder, expected, verify).await;
            }
            return from.change(item, Some((&folder, name))).await;
        }
        let _edits = match (&self.target, replace) {
            (Folder::Remote(peer, dir), Some(_)) => {
                let edits = peer.edits.lock().await;
                if edits.contains_path(&remote_target(dir, child, name)?) {
                    return Err("Сначала завершите редактирование локальной копии.".into());
                }
                Some(edits)
            }
            _ => None,
        };
        let replace = replace.map(|(digest, _)| termium_ssh::Replacement { digest, verify });
        let source = match &self.origin {
            Origin::External(paths) => paths[index].clone(),
            Origin::Folder(Folder::Local(dir)) => safe_join(dir, &item.name)?,
            Origin::Folder(Folder::Remote(session, dir)) => {
                let ssh = session.connection.as_ref().ok_or("Сеанс закрыт")?;
                let src = remote_file(dir, &item.name)?;
                return match &self.target {
                    Folder::Local(dir) => {
                        let path = local_target(dir, child, name)?;
                        match replace {
                            Some(hash) => ssh.download_replacing(&src, &path, hash, report).await,
                            None => ssh.download_with_progress(&src, utf8(&path)?, report).await,
                        }
                    }
                    Folder::Remote(peer, dir) => {
                        let dest = peer.connection.as_ref().ok_or("Сеанс закрыт")?;
                        let to = remote_target(dir, child, name)?;
                        match replace {
                            Some(hash) => ssh.relay_replacing(&src, dest, &to, hash, report).await,
                            None => ssh.relay(&src, dest, &to, report).await,
                        }
                    }
                };
            }
        };
        match &self.target {
            Folder::Local(dir) => {
                termium_ssh::copy_local(
                    &source,
                    &local_target(dir, child, name)?,
                    item.size,
                    replace,
                    report,
                )
                .await
            }
            Folder::Remote(peer, dir) => {
                let ssh = peer.connection.as_ref().ok_or("Сеанс закрыт")?;
                let to = remote_target(dir, child, name)?;
                match replace {
                    Some(hash) => ssh.upload_replacing(&source, &to, hash, report).await,
                    None => ssh.upload_with_progress(utf8(&source)?, &to, report).await,
                }
            }
        }
    }
}

fn utf8(p: &Path) -> Result<&str> {
    p.to_str()
        .ok_or_else(|| "Путь не поддерживает UTF-8".into())
}

#[tauri::command]
pub fn resolve_conflict(
    exchange: State<'_, Exchange>,
    ticket: String,
    choice: Choice,
) -> Result<()> {
    exchange.decisions.answer(&ticket, choice)
}

// Only use this for preflight, before creating a staging file or changing
// either endpoint. Dropping a copy future would skip its cleanup handler.
async fn preflight<T>(
    future: impl std::future::Future<Output = Result<T>>,
    cancelled: impl Fn() -> bool,
) -> Result<T> {
    tokio::pin!(future);
    loop {
        if cancelled() {
            return Err("Передача остановлена".into());
        }
        if let Ok(result) = tokio::time::timeout(Duration::from_millis(150), &mut future).await {
            return result;
        }
    }
}

#[tauri::command]
pub async fn exchange_files(
    app: AppHandle,
    sessions: State<'_, Sessions>,
    exchange: State<'_, Exchange>,
    request: Request,
    progress: Channel<Progress>,
) -> Result<Option<Summary>> {
    let Request {
        owner,
        token,
        location,
        child,
        source,
        style,
    } = request;
    let session = sessions.get(&owner).await?;
    if let Some(part) = &child {
        if part != ".." {
            remote_file("/", part)?;
        }
    }
    let cancelled = || session.transfer_stopped(&token);
    let Some(batch) = preflight(
        Batch::prepare(&app, &sessions, &exchange, source, location),
        cancelled,
    )
    .await?
    else {
        return Ok(None);
    };
    let mut size = batch
        .entries
        .iter()
        .fold(0u64, |sum, e| sum.saturating_add(e.size));
    let count = batch.entries.len();
    let mut result = Summary {
        count,
        sent: 0,
        skipped: 0,
        stopped: false,
        moved: batch.cutting.is_some(),
        errors: vec![],
        saved_name: None,
    };
    let mut done = 0u64;
    let mut remaining = vec![];
    for (index, item) in batch.entries.iter().enumerate() {
        if cancelled() {
            result.stopped = true;
            remaining.extend_from_slice(&batch.entries[index..]);
            break;
        }
        let mut last = None::<(Instant, &str)>;
        let mut report =
            |phase: &'static str, current: u64, total: u64, conflict: Option<Conflict>| {
                if cancelled() {
                    return Err("Передача остановлена".into());
                }
                if phase != "poll"
                    && (conflict.is_some()
                        || last.is_none_or(|(t, p)| p != phase || t.elapsed().as_millis() >= 90))
                {
                    progress
                        .send(Progress {
                            name: item.name.clone(),
                            index,
                            count,
                            done: current,
                            size: total,
                            phase,
                            conflict,
                        })
                        .map_err(error)?;
                    last = Some((Instant::now(), phase));
                }
                Ok(())
            };
        let attempt = async {
            report("prepare", done, size, None)?;
            let resolution = preflight(
                batch.resolve(
                    index,
                    child.as_deref(),
                    style,
                    &exchange.decisions,
                    &mut report,
                ),
                cancelled,
            )
            .await?;
            match resolution {
                Resolution::Write { name, replace } => {
                    let moving = batch.cutting.is_some();
                    let mut transfer = |bytes| {
                        if moving {
                            report("move", index as u64, count as u64, None)
                        } else {
                            report("copy", done.saturating_add(bytes), size, None)
                        }
                    };
                    let mut last_verify = None::<Instant>;
                    let mut verify = |bytes| {
                        if cancelled() {
                            return Err("Проверка отменена".into());
                        }
                        if last_verify.is_none_or(|time| time.elapsed().as_millis() >= 90) {
                            progress
                                .send(Progress {
                                    name: name.clone(),
                                    index,
                                    count,
                                    phase: "verify",
                                    done: bytes,
                                    size: replace.map_or(0, |(_, n)| n),
                                    conflict: None,
                                })
                                .map_err(error)?;
                            last_verify = Some(Instant::now());
                        }
                        Ok(())
                    };
                    transfer(0)?;
                    batch
                        .one(
                            index,
                            child.as_deref(),
                            &name,
                            replace,
                            &mut verify,
                            &mut transfer,
                        )
                        .await?;
                    Ok::<_, String>(Resolution::Write { name, replace })
                }
                other => Ok(other),
            }
        }
        .await;
        match attempt {
            Ok(Resolution::Write { name, .. }) => {
                if count == 1 {
                    result.saved_name = Some(name);
                }
                result.sent += 1;
                done = done.saturating_add(item.size);
            }
            Ok(Resolution::Skip) => {
                result.skipped += 1;
                size = size.saturating_sub(item.size);
                remaining.push(item.clone());
            }
            Ok(Resolution::Cancel) => {
                result.stopped = true;
                remaining.extend_from_slice(&batch.entries[index..]);
                break;
            }
            Err(e) => {
                remaining.push(item.clone());
                size = size.saturating_sub(item.size);
                if cancelled() {
                    result.stopped = true;
                } else {
                    result.errors.push(format!("{} — {e}", item.name));
                }
            }
        }
    }
    if let Some(key) = batch.cutting {
        let mut clipboard = exchange.clipboard.lock().map_err(error)?;
        if let Some(clip) = clipboard.as_mut().filter(|c| c.key == key) {
            if remaining.is_empty() {
                *clipboard = None;
            } else {
                clip.items = remaining;
            }
        }
    }
    Ok(Some(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn cancellation_releases_a_stalled_lookup() {
        let start = Instant::now();
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            preflight(std::future::pending::<Result<()>>(), || {
                start.elapsed() >= Duration::from_millis(100)
            }),
        )
        .await
        .unwrap();
        assert_eq!(result, Err("Передача остановлена".into()));
    }

    #[test]
    fn drop_permissions_are_single_use_short_lived_and_not_paths() {
        let state = Exchange::default();
        let paths = [PathBuf::from("a")];
        let ticket = state.grant(&paths).unwrap();
        assert!(state.claim("a").is_err());
        assert_eq!(state.claim(&ticket).unwrap(), paths);
        assert!(state.claim(&ticket).is_err());
        let ticket = state.grant(&paths).unwrap();
        state.dropped.lock().unwrap().as_mut().unwrap().time -= Duration::from_secs(65);
        assert!(state.claim(&ticket).is_err());
    }
    #[tokio::test]
    async fn dropped_files_keep_originals_and_cancel_without_partial_output() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let source = dir.path().join("важный.txt");
        std::fs::write(&source, b"untouched").unwrap();
        let target = Folder::Local(out.path().to_owned());
        assert!(Batch::external(vec![dir.path().to_owned()], target.clone())
            .await
            .is_err());
        let files = Batch::external(vec![source.clone()], target).await.unwrap();
        assert!(files
            .one(
                0,
                None,
                "важный.txt",
                None,
                &mut |_| Ok(()),
                &mut |n| if n > 0 { Err("stop".into()) } else { Ok(()) }
            )
            .await
            .is_err());
        assert_eq!(out.path().read_dir().unwrap().count(), 0);
        files
            .one(
                0,
                None,
                "важный.txt",
                None,
                &mut |_| Ok(()),
                &mut |_| Ok(()),
            )
            .await
            .unwrap();
        assert!(files
            .one(
                0,
                None,
                "важный.txt",
                None,
                &mut |_| Ok(()),
                &mut |_| Ok(())
            )
            .await
            .is_err());
        assert_eq!(
            std::fs::read(out.path().join("важный.txt")).unwrap(),
            std::fs::read(source).unwrap()
        );
    }
}
