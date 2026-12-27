use crate::Profiles;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{
    ipc::{Channel, Response},
    Manager, State,
};
use termium_ssh::{Auth, Connection, ConnectionOptions, ShellInput};
use termium_storage::Host;
use tokio::sync::{mpsc::Sender, oneshot, watch, Mutex, Semaphore};
use uuid::Uuid;
use zeroize::Zeroizing;

type Cmd<T> = Result<T, String>;
#[cfg(test)]
pub(crate) mod fixture;
const WINDOW: usize = 8;

pub struct Session {
    pub connection: Option<Arc<Connection>>,
    pub system_key: Option<String>,
    local_shell: Option<PathBuf>,
    pub directory: Mutex<Option<PathBuf>>,
    stopped_transfers: std::sync::Mutex<VecDeque<String>>,
    pub edits: Mutex<crate::edits::Edits>,
    input: Mutex<Option<Sender<ShellInput>>>,
    output_window: Semaphore,
    removed: watch::Sender<bool>,
}

impl Session {
    // Closing a file tab must stop its observer even if another tab keeps
    // the same SSH transport alive.
    async fn transport_ended(&self) -> Cmd<bool> {
        let ssh = self.connection.as_ref().ok_or("Нет SSH-подключения")?;
        let mut removed = self.removed.subscribe();
        tokio::select! {
            biased;
            _ = removed.wait_for(|removed| *removed) => Ok(false),
            _ = ssh.closed() => Ok(true),
        }
    }

    // A clipboard paste into Explorer can overlap a new foreground job.
    // Remember early cancellations too, without allowing unbounded growth.
    pub fn stop_transfer(&self, token: String) -> Cmd<()> {
        if token.is_empty() || token.len() > 128 {
            return Err("Некорректный номер передачи".into());
        }
        let mut stopped = self.stopped_transfers.lock().map_err(|e| e.to_string())?;
        if !stopped.contains(&token) {
            if stopped.len() >= 32 {
                stopped.pop_front();
            }
            stopped.push_back(token);
        }
        Ok(())
    }

    pub fn transfer_stopped(&self, token: &str) -> bool {
        self.stopped_transfers
            .lock()
            .map_or(true, |jobs| jobs.iter().any(|job| job == token))
    }
}

#[derive(Default)]
pub struct Sessions {
    active: Mutex<HashMap<String, Arc<Session>>>,
    attempts: Mutex<Attempts>,
}

const CANCELLED: &str = "Подключение отменено";

#[derive(Default)]
struct Attempts {
    running: HashMap<String, Option<oneshot::Sender<()>>>,
    // IPC tasks may arrive out of order. Remember a bounded number of
    // cancellations that arrived before their corresponding login started.
    early: VecDeque<String>,
}

fn validate_attempt(id: &str) -> Cmd<()> {
    if id.is_empty() || id.len() > 128 {
        return Err("Некорректный идентификатор подключения".into());
    }
    Ok(())
}

impl Sessions {
    // At window teardown, run Edit::drop explicitly. Tauri may end the
    // process without dropping managed state. Never discard an in-flight edit.
    pub fn release_edits(&self) {
        if let Ok(sessions) = self.active.try_lock() {
            for session in sessions.values() {
                if let Ok(mut edits) = session.edits.try_lock() {
                    edits.clear();
                }
            }
        }
    }

    async fn cancel(&self, id: String) -> Cmd<()> {
        validate_attempt(&id)?;
        let mut attempts = self.attempts.lock().await;
        if let Some(slot) = attempts.running.get_mut(&id) {
            if let Some(signal) = slot.take() {
                let _ = signal.send(());
            }
        } else {
            attempts.early.push_front(id);
            attempts.early.truncate(256);
        }
        Ok(())
    }

    async fn authenticate<T>(
        &self,
        id: Option<String>,
        login: impl std::future::Future<Output = Cmd<T>>,
    ) -> Cmd<T> {
        let Some(id) = id else {
            return login.await;
        };
        validate_attempt(&id)?;
        let (signal, cancelled) = oneshot::channel();
        {
            let mut attempts = self.attempts.lock().await;
            if attempts.early.contains(&id) {
                return Err(CANCELLED.into());
            }
            if attempts.running.contains_key(&id) {
                return Err("Подключение уже выполняется".into());
            }
            attempts.running.insert(id.clone(), Some(signal));
        }
        let result = tokio::select! {
            biased;
            _ = cancelled => Err(CANCELLED.to_owned()),
            result = login => result,
        };
        // A cancellation can also win while the login future returns Ready.
        // Claim completion under the same lock before any durable changes.
        match self.attempts.lock().await.running.remove(&id) {
            Some(Some(_)) => result,
            _ => Err(CANCELLED.into()),
        }
    }

    pub async fn get(&self, id: &str) -> Cmd<Arc<Session>> {
        self.active
            .lock()
            .await
            .get(id)
            .cloned()
            .ok_or("Сеанс закрыт".into())
    }

    async fn insert(
        &self,
        app: &tauri::AppHandle,
        remote: Option<(Connection, String)>,
        local_shell: Option<PathBuf>,
    ) -> String {
        let mut active = self.active.lock().await;
        Self::register(
            &mut active,
            app.path().download_dir().ok(),
            remote.map(|(connection, key)| (Arc::new(connection), key)),
            local_shell,
        )
    }

    fn register(
        active: &mut HashMap<String, Arc<Session>>,
        downloads: Option<PathBuf>,
        remote: Option<(Arc<Connection>, String)>,
        local_shell: Option<PathBuf>,
    ) -> String {
        let id = Uuid::new_v4().to_string();
        let (connection, system_key) = remote.unzip();
        active.insert(
            id.clone(),
            Arc::new(Session {
                connection,
                system_key,
                local_shell,
                directory: Mutex::new(downloads.filter(|dir| dir.is_dir())),
                stopped_transfers: Default::default(),
                edits: Mutex::default(),
                input: Mutex::new(None),
                output_window: Semaphore::new(WINDOW),
                removed: watch::Sender::new(false),
            }),
        );
        id
    }

    // Both tabs can share an authenticated SSH transport without sharing their
    // lifetime, PTY, pending edits, current directory or transfer cancellation.
    async fn companion(&self, id: &str, downloads: Option<PathBuf>) -> Cmd<String> {
        let source = self.get(id).await?;
        let ssh = source
            .connection
            .as_ref()
            .filter(|ssh| !ssh.is_closed())
            .ok_or("Подключение закрыто")?;
        // A one-channel server needs a second authenticated transport. Let
        // the normal connection flow handle verification and any prompt.
        let running_shell = source.input.try_lock().is_ok_and(|input| input.is_some());
        ssh.check_companion(running_shell).await?;
        // Never block unrelated sessions on the network, or resurrect a
        // connection whose last tab was closed while awaiting the server.
        let mut active = self.active.lock().await;
        if !active.contains_key(id) || ssh.is_closed() {
            return Err("Сеанс закрыт".into());
        }
        let remote = (
            Arc::clone(ssh),
            source.system_key.clone().ok_or("Нет SSH-подключения")?,
        );
        Ok(Self::register(&mut active, downloads, Some(remote), None))
    }

    async fn close(&self, id: &str) {
        let (session, last) = {
            let mut active = self.active.lock().await;
            let Some(session) = active.remove(id) else {
                return;
            };
            // Count only registered tabs. In-flight operations also hold Arcs.
            let last = session.connection.as_ref().is_some_and(|conn| {
                !active.values().any(|other| {
                    other
                        .connection
                        .as_ref()
                        .is_some_and(|c| Arc::ptr_eq(conn, c))
                })
            });
            (session, last)
        };
        session.removed.send_replace(true);
        session.output_window.close();
        if let Some(input) = session.input.lock().await.take() {
            let _ = input.try_send(ShellInput::Close);
        }
        if let Some(ssh) = session.connection.as_ref().filter(|_| last) {
            let _ = tokio::time::timeout(Duration::from_secs(4), ssh.disconnect()).await;
        }
    }
}

#[tauri::command]
pub async fn open_companion(
    app: tauri::AppHandle,
    sessions: State<'_, Sessions>,
    id: String,
) -> Cmd<String> {
    sessions
        .companion(&id, app.path().download_dir().ok())
        .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    current: String,
    saved: Option<String>,
    key_protected: bool,
}

#[tauri::command]
pub async fn verify_server(
    store: State<'_, Profiles>,
    host: String,
    port: u16,
    post_quantum: Option<bool>,
    key_id: Option<String>,
) -> Cmd<Verification> {
    let db = store.storage()?;
    let saved = db.fingerprint(&host, port)?;
    let key_protected = key_id
        .as_deref()
        .map(|id| db.key_protected(id))
        .transpose()?
        .unwrap_or(false);
    let current = tokio::time::timeout(
        Duration::from_secs(18),
        termium_ssh::probe_with_options(&host, port, post_quantum.unwrap_or(false)),
    )
    .await
    .map_err(|_| "Сервер не ответил за 18 секунд")??;
    Ok(Verification {
        current,
        saved,
        key_protected,
    })
}

fn check_pin(saved: Option<&str>, current: &str, remember: bool, replace: Option<&str>) -> Cmd<()> {
    match (saved, replace) {
        (None, None) if remember => Ok(()),
        (None, None) => Err("Подтвердите отпечаток ключа сервера".into()),
        (Some(old), None) if old == current => Ok(()),
        (Some(old), Some(expected)) if old == expected && old != current => Ok(()),
        _ => Err("Ключ сервера изменился. Проверьте прежний и новый отпечатки.".into()),
    }
}

#[tauri::command]
pub async fn cancel_ssh(sessions: State<'_, Sessions>, attempt_id: String) -> Cmd<()> {
    sessions.cancel(attempt_id).await
}

pub(crate) fn authentication(
    profile: &Host,
    credentials: &mut termium_storage::Credentials,
    supplied: &Zeroizing<String>,
) -> Cmd<Auth> {
    let secret = credentials.secret.as_ref().unwrap_or(supplied);
    Ok(match (&profile.key_path, credentials.key.take()) {
        (None, None) if profile.key_id.is_none() && !profile.embedded_key => {
            Auth::Password(secret.to_string())
        }
        (_, Some(encoded)) if profile.key_id.is_some() || profile.embedded_key => {
            Auth::EmbeddedKey {
                encoded,
                passphrase: (!secret.is_empty()).then(|| secret.clone()),
            }
        }
        (Some(path), None) if !profile.embedded_key && profile.key_id.is_none() => Auth::KeyFile {
            path: path.clone(),
            passphrase: (!secret.is_empty()).then(|| secret.to_string()),
        },
        _ => return Err("Не удалось получить ключ SSH для профиля.".into()),
    })
}

#[derive(Serialize)]
pub struct OpenedSession {
    id: String,
    system: String,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)] // Preserve Tauri's named IPC parameters.
pub async fn open_ssh(
    app: tauri::AppHandle,
    sessions: State<'_, Sessions>,
    store: State<'_, Profiles>,
    profile: Host,
    fingerprint: String,
    remember: bool,
    secret: String,
    use_saved: Option<bool>,
    remember_secret: Option<bool>,
    replace_fingerprint: Option<String>,
    keep_alive: Option<u32>,
    term_type: Option<String>,
    post_quantum: Option<bool>,
    attempt_id: Option<String>,
    detect_os: bool,
    files_only: bool,
) -> Cmd<OpenedSession> {
    let supplied = Zeroizing::new(secret);
    let host = &profile.host;
    let port = profile.port;
    let store = store.storage()?;
    let saved = store.fingerprint(host, port)?;
    check_pin(
        saved.as_deref(),
        &fingerprint,
        remember,
        replace_fingerprint.as_deref(),
    )?;
    let use_saved = use_saved.unwrap_or(false);
    if use_saved && !supplied.is_empty() {
        return Err("Выберите сохранённый пароль или введите новый.".into());
    }
    let persist = !use_saved && remember_secret.unwrap_or(false);
    if persist && (profile.id.is_empty() || supplied.is_empty()) {
        return Err("Для сохранения пароля выберите сохранённый профиль и введите пароль.".into());
    }
    let (connection, credentials) = sessions
        .authenticate(attempt_id, async {
            let mut credentials = store.credentials(&profile, use_saved)?;
            let auth = authentication(&profile, &mut credentials, &supplied)?;
            let connection = tokio::time::timeout(
                Duration::from_secs(40),
                termium_ssh::connect_with_options(
                    host,
                    port,
                    &profile.username,
                    auth,
                    &fingerprint,
                    ConnectionOptions {
                        keep_alive: keep_alive.unwrap_or(30),
                        term_type: term_type.as_deref().unwrap_or("xterm-256color"),
                        post_quantum: post_quantum.unwrap_or(false),
                    },
                ),
            )
            .await
            .map_err(|_| "Истекло время подключения")??;
            Ok((connection, credentials))
        })
        .await?;
    if let Err(error) = store.finish_login(
        &profile,
        &credentials,
        persist.then_some(supplied.as_str()),
        saved.as_deref(),
        &fingerprint,
    ) {
        let _ = tokio::time::timeout(Duration::from_secs(4), connection.disconnect()).await;
        return Err(error);
    }
    let system_key = crate::systems::key(host, port, &fingerprint);
    drop(credentials);
    drop(supplied);
    let system = if detect_os {
        crate::systems::at_login(store, &system_key, &connection, files_only).await
    } else {
        String::new()
    };
    let id = sessions
        .insert(&app, Some((connection, system_key)), None)
        .await;
    Ok(OpenedSession { id, system })
}

#[cfg(test)]
#[test]
fn pin_changes_require_the_exact_previous_value() {
    assert!(check_pin(None, "new", false, None).is_err());
    assert!(check_pin(None, "new", true, None).is_ok());
    assert!(check_pin(Some("old"), "old", false, None).is_ok());
    assert!(check_pin(Some("old"), "new", true, None).is_err());
    assert!(check_pin(Some("old"), "new", true, Some("other")).is_err());
    assert!(check_pin(None, "new", true, Some("old")).is_err());
    assert!(check_pin(Some("old"), "new", false, Some("old")).is_ok());
}

#[tauri::command]
pub async fn open_local(
    app: tauri::AppHandle,
    sessions: State<'_, Sessions>,
    path: Option<String>,
) -> Cmd<String> {
    let shell = path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(crate::local::shell_path)
        .transpose()?;
    Ok(sessions.insert(&app, None, shell).await)
}

#[tauri::command]
pub async fn start_terminal(
    sessions: State<'_, Sessions>,
    id: String,
    cols: u32,
    rows: u32,
    output: Channel<Response>,
) -> Cmd<()> {
    let session = sessions.get(&id).await?;
    let mut slot = session.input.lock().await;
    if slot.is_some() {
        return Err("Терминал уже открыт".into());
    }
    let mut shell = match &session.connection {
        Some(ssh) => ssh.shell(cols, rows).await?,
        None => {
            let shell = session.local_shell.clone();
            tokio::task::spawn_blocking(move || crate::local::spawn(cols, rows, shell))
                .await
                .map_err(|_| "Ошибка запуска локального терминала")??
        }
    };
    *slot = Some(shell.input);
    drop(slot);
    tauri::async_runtime::spawn(async move {
        while let Some(bytes) = shell.output.recv().await {
            if bytes.is_empty() {
                continue;
            }
            // Limit both the IPC queue and the unrendered xterm.js backlog.
            let Ok(ticket) = session.output_window.acquire().await else {
                break;
            };
            ticket.forget();
            if output.send(Response::new(bytes)).is_err() {
                break;
            }
        }
        session.input.lock().await.take();
        // A local terminal may be restarted as soon as the UI sees EOF.
        let _ = output.send(Response::new(Vec::<u8>::new()));
    });
    Ok(())
}

#[tauri::command]
pub async fn wait_for_disconnect(sessions: State<'_, Sessions>, id: String) -> Cmd<bool> {
    sessions.get(&id).await?.transport_ended().await
}

#[tauri::command]
pub async fn shell_disconnected(sessions: State<'_, Sessions>, id: String) -> Cmd<bool> {
    // Exiting the remote shell can leave SSH alive for SFTP. A user-closed
    // tab is already absent from the map and must not trigger reconnection.
    Ok(sessions.get(&id).await.is_ok_and(|session| {
        session
            .connection
            .as_deref()
            .is_some_and(Connection::is_closed)
    }))
}

#[tauri::command]
pub async fn terminal_ack(sessions: State<'_, Sessions>, id: String) -> Cmd<()> {
    let session = sessions.get(&id).await?;
    if session.output_window.available_permits() < WINDOW {
        session.output_window.add_permits(1);
    }
    Ok(())
}

async fn send(sessions: &Sessions, id: &str, action: ShellInput) -> Cmd<()> {
    let session = sessions.get(id).await?;
    let input = session
        .input
        .lock()
        .await
        .clone()
        .ok_or("Терминал закрыт")?;
    input
        .send(action)
        .await
        .map_err(|_| "Сеанс завершён".into())
}

#[tauri::command]
pub async fn terminal_input(sessions: State<'_, Sessions>, id: String, data: String) -> Cmd<()> {
    send(&sessions, &id, ShellInput::Data(data.into_bytes())).await
}

// Keep WebView2 clipboard permission prompts out of the terminal. The
// renderer still checks the active tab and confirms multiline text.
#[cfg(windows)]
#[tauri::command]
pub async fn terminal_clipboard(
    window: tauri::WebviewWindow,
    sessions: State<'_, Sessions>,
    id: String,
) -> Cmd<String> {
    let session = sessions.get(&id).await?;
    if window.label() != "main" || session.input.lock().await.is_none() {
        return Err("Терминал закрыт".into());
    }
    let handle = window.hwnd().map_err(|e| e.to_string())?.0 as usize;
    tokio::task::spawn_blocking(move || crate::explorer::pasted_text(handle))
        .await
        .map_err(|_| "Не удалось прочитать буфер обмена".to_string())?
}

#[tauri::command]
pub async fn terminal_resize(
    sessions: State<'_, Sessions>,
    id: String,
    cols: u32,
    rows: u32,
) -> Cmd<()> {
    send(&sessions, &id, ShellInput::Resize(cols, rows)).await
}

#[tauri::command]
pub async fn close_session(sessions: State<'_, Sessions>, id: String) -> Cmd<()> {
    sessions.close(&id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_drops_pending_login_and_blocks_late_commit() {
        let sessions = Sessions::default();
        let id = String::from("first");
        let (started, ready) = oneshot::channel();
        let (late, response) = oneshot::channel();
        let login = sessions.authenticate(Some(id.clone()), async {
            started.send(()).unwrap();
            response.await.map_err(|_| "closed".to_owned())
        });
        let cancel = async {
            ready.await.unwrap();
            assert!(sessions
                .authenticate(Some(id.clone()), async { Ok(()) })
                .await
                .is_err());
            sessions.cancel(id).await.unwrap();
        };
        let (result, _) = tokio::join!(login, cancel);
        assert_eq!(result, Err(CANCELLED.to_owned()));
        assert!(late.send(()).is_err());
        assert!(sessions.attempts.lock().await.running.is_empty());
    }

    #[tokio::test]
    async fn cancellation_wins_before_or_during_success_but_not_for_other_tabs() {
        let sessions = Sessions::default();
        sessions.cancel("early".into()).await.unwrap();
        let early = sessions
            .authenticate::<()>(Some("early".into()), async { panic!("should not start") })
            .await;
        assert_eq!(early, Err(CANCELLED.to_owned()));
        let race = sessions
            .authenticate(Some("race".into()), async {
                sessions.cancel("race".into()).await.unwrap();
                Ok(())
            })
            .await;
        assert_eq!(race, Err(CANCELLED.to_owned()));
        assert!(sessions
            .authenticate(Some("other".into()), async { Ok(()) })
            .await
            .is_ok());
        assert!(sessions.authenticate(None, async { Ok(()) }).await.is_ok());
    }
}
