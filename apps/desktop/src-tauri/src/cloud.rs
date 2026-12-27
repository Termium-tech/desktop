//! Login runs in the user's browser. Only account metadata reaches the renderer.
//! Tokens, derived keys and cleartext snapshots stay in the native process.
mod api;
mod browser;
mod crypto;
#[cfg(test)]
pub(crate) mod fixture;
#[cfg(test)]
mod tests;
use crate::Profiles;
use api::{Api, Login};
use crypto::Key;
use serde::{Deserialize, Serialize};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
use termium_storage::Store;
use zeroize::Zeroizing;

const PRIVATE: &str = "cloud-v1";
const INVALID: &str = "Не удалось прочитать параметры синхронизации.";
const SIGN_IN: &str = "Сначала войдите в аккаунт.";

pub struct Cloud(Mutex<Runtime>, Arc<AtomicBool>);
impl Default for Cloud {
    fn default() -> Self {
        let runtime = Runtime::default();
        let cancel = Arc::clone(&runtime.cancel);
        Self(Mutex::new(runtime), cancel)
    }
}
#[derive(Default)]
struct Runtime {
    cancel: Arc<AtomicBool>,
    site: Option<String>,
    available: Option<bool>,
    conflict: Option<Conflict>,
}
#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conflict {
    local_count: usize,
    remote_count: usize,
    #[serde(skip)]
    local: String,
    #[serde(skip)]
    remote: String,
    #[serde(skip)]
    version: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Config {
    server: String,
    offline: bool,
    login: Option<Login>,
    sync: Option<SyncConfig>,
}
#[derive(Serialize, Deserialize)]
struct SyncConfig {
    key: Key,
    version: u64,
    digest: String,
    last_sync: u64,
    paused: bool,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Status,
    Offline {
        value: bool,
    },
    Check,
    Login {
        register: bool,
        language: Option<String>,
    },
    OpenAccount {
        language: Option<String>,
    },
    Logout,
    Enable {
        passphrase: Zeroizing<String>,
    },
    Lock,
    ChangeKey {
        passphrase: Zeroizing<String>,
    },
    Pause {
        value: bool,
    },
    Sync,
    Resolve {
        local: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    server: String,
    offline: bool,
    available: Option<bool>,
    email: Option<String>,
    site: Option<String>,
    enabled: bool,
    paused: bool,
    last_sync: Option<u64>,
    downloaded: bool,
    conflict: Option<Conflict>,
    error: Option<String>,
}

#[tauri::command]
pub async fn cloud_action(app: tauri::AppHandle, request: Request) -> Result<Status, String> {
    tokio::task::spawn_blocking(move || {
        let cloud = app.state::<Cloud>();
        let mut runtime = cloud.0.lock().map_err(|_| INVALID)?;
        runtime.run(app.state::<Profiles>().storage()?, request)
    })
    .await
    .map_err(|_| "Ошибка службы синхронизации".to_string())?
}

fn read_config(db: &Store) -> Result<Config, String> {
    let mut config: Config = match db.get_private(PRIVATE)? {
        Some(data) => serde_json::from_slice(&data).map_err(|_| INVALID)?,
        None => Config {
            server: api::MAIN.to_owned(),
            ..Default::default()
        },
    };
    // A login and its derived sync key belong to one origin. Never transfer either
    // when upgrading from a different origin. Local profiles and offline mode stay intact.
    if config.server != api::MAIN
        || config
            .login
            .as_ref()
            .is_some_and(|l| l.refresh.is_empty() || l.site != api::SITE)
        || (config.login.is_none() && config.sync.is_some())
    {
        config.server = api::MAIN.to_owned();
        config.login = None;
        config.sync = None;
        let bytes = Zeroizing::new(serde_json::to_vec(&config).map_err(|_| INVALID)?);
        db.put_private(PRIVATE, &bytes)?;
    }
    Ok(config)
}

#[tauri::command]
pub fn cancel_browser_login(cloud: tauri::State<'_, Cloud>) {
    cloud.1.store(true, Ordering::Release);
}

impl Runtime {
    fn run(&mut self, db: &Store, request: Request) -> Result<Status, String> {
        if matches!(request, Request::Login { .. }) {
            self.cancel.store(false, Ordering::Release);
        }
        let mut config = read_config(db)?;
        let readonly = matches!(
            request,
            Request::Status | Request::Check | Request::OpenAccount { .. }
        );
        let before = config
            .login
            .as_ref()
            .map(|l| (l.expires_at, l.email.clone()));
        let result = self.execute(db, &mut config, request);
        let expired = matches!(&result,Err(e) if e==api::EXPIRED);
        if expired {
            config.login = None;
            config.sync = None;
            self.conflict = None;
        }
        if !readonly
            || expired
            || before
                != config
                    .login
                    .as_ref()
                    .map(|l| (l.expires_at, l.email.clone()))
        {
            let bytes = Zeroizing::new(serde_json::to_vec(&config).map_err(|_| INVALID)?);
            db.put_private(PRIVATE, &bytes)?;
        }
        Ok(Status {
            server: config.server,
            offline: config.offline,
            available: self.available,
            site: self.site.clone(),
            email: config.login.map(|l| l.email),
            enabled: config.sync.is_some(),
            paused: config.sync.as_ref().is_some_and(|s| s.paused),
            last_sync: config.sync.map(|s| s.last_sync).filter(|time| *time > 0),
            downloaded: matches!(result, Ok(true)),
            conflict: self.conflict.clone(),
            error: result.err(),
        })
    }

    fn execute(
        &mut self,
        db: &Store,
        config: &mut Config,
        request: Request,
    ) -> Result<bool, String> {
        match request {
            Request::Status => return Ok(false),
            Request::Offline { value } => {
                config.offline = value;
                self.available = None;
                self.site = None;
                if value {
                    return Ok(false);
                }
            }
            Request::Logout => {
                let login = config.login.take();
                config.sync = None;
                self.conflict = None;
                if !config.offline {
                    if let Some(user) = login {
                        let outcome = Api::new()?.logout(&user);
                        if matches!(&outcome,Err(e) if e!=api::EXPIRED) {
                            self.available = None;
                            return Err("Выполнен выход на этом устройстве. Сервер не подтвердил отзыв сессии.".into());
                        }
                    }
                }
                return Ok(false);
            }
            Request::Pause { value } => {
                config
                    .sync
                    .as_mut()
                    .ok_or("Синхронизация не настроена.")?
                    .paused = value;
                return Ok(false);
            }
            Request::Lock => {
                config.sync = None;
                self.conflict = None;
                return Ok(false);
            }
            _ => {}
        }
        if config.offline {
            return Err("Включён автономный режим.".into());
        }
        let api = Api::new()?;
        let check = api.check();
        self.available = Some(check.is_ok());
        self.site = check.as_ref().ok().map(|i| i.site.clone());
        let site = check?.site;
        if let Request::Login { register, language } = request {
            if config.login.is_some() {
                return Err("Вы уже вошли.".into());
            }
            config.login = Some(browser::login(
                &api,
                &site,
                register,
                language.as_deref(),
                &self.cancel,
                browser::open,
            )?);
            config.sync = None;
            self.conflict = None;
            return Ok(false);
        }
        let checking = matches!(request, Request::Check | Request::Offline { .. });
        if let Some(login) = config.login.as_mut() {
            api.prepare(login, &site, checking)?;
        }
        if checking {
            return Ok(false);
        }
        let login = config.login.as_ref().ok_or(SIGN_IN)?;
        if let Request::OpenAccount { language } = request {
            let hint = browser::language_hint(language.as_deref());
            browser::open(&format!("{site}/account{hint}"))?;
            return Ok(false);
        }
        if let Request::Enable { passphrase } = request {
            if config.sync.is_some() {
                return Err("Синхронизация уже включена.".into());
            }
            let mut sync = SyncConfig {
                key: crypto::derive(&passphrase, &login.account_id)?,
                version: 0,
                digest: String::new(),
                last_sync: 0,
                paused: false,
            };
            let downloaded = self.synchronize(db, &api, login, &mut sync, None, None)?;
            config.sync = Some(sync);
            return Ok(downloaded);
        }
        let sync = config
            .sync
            .as_mut()
            .ok_or("Сначала настройте синхронизацию.")?;
        let choice = if let Request::Resolve { local } = request {
            Some(local)
        } else {
            None
        };
        let rotate = if let Request::ChangeKey { passphrase } = request {
            Some(crypto::derive(&passphrase, &login.account_id)?)
        } else {
            None
        };
        self.synchronize(db, &api, login, sync, choice, rotate)
    }

    fn synchronize(
        &mut self,
        db: &Store,
        api: &Api,
        login: &Login,
        sync: &mut SyncConfig,
        choice: Option<bool>,
        rotate: Option<Key>,
    ) -> Result<bool, String> {
        let owner = &login.account_id;
        let local = db.export_snapshot()?;
        let hash = digest(&local);
        let vault = api.get(login)?;
        let mut version = vault.version;
        if version < sync.version {
            return Err(
                "На сервере обнаружена более старая версия. Синхронизация остановлена.".into(),
            );
        }
        let remote = if version == 0 {
            None
        } else {
            Some(crypto::decrypt(
                &sync.key,
                owner,
                version,
                &vault.ciphertext,
            )?)
        };
        let remote_hash = remote
            .as_ref()
            .map(|bytes| digest(bytes))
            .unwrap_or_default();
        let same = remote_hash == hash;
        // A confirmation applies only to the exact pair the user reviewed.
        // A refresh may even have removed the conflict by the time they click.
        if choice.is_some()
            && !self
                .conflict
                .as_ref()
                .is_some_and(|c| c.local == hash && c.remote == remote_hash && c.version == version)
        {
            return Err("Копии изменились после сравнения. Нажмите «Синхронизировать» и проверьте результат ещё раз.".into());
        }
        let local_changed = sync.digest != hash;
        let remote_changed = remote_hash != sync.digest;
        let mut download = false;
        let mut upload = remote.is_none();
        if version > 0 && sync.version == version && remote_changed {
            return Err("Данные на сервере изменились без смены версии.".into());
        }
        if let Some(key) = rotate {
            if !same || version != sync.version {
                return Err("Перед сменой пароля синхронизируйте изменения.".into());
            }
            version = api.put(
                login,
                version,
                crypto::encrypt(&key, owner, next(version)?, &local)?,
            )?;
            sync.key = key;
        } else if let Some(incoming) = remote.as_ref().filter(|_| !same) {
            if remote_changed && local_changed && !(sync.version == 0 && count(&local)? == 0) {
                let conflict = Conflict {
                    local_count: count(&local)?,
                    remote_count: count(incoming)?,
                    local: hash.clone(),
                    remote: remote_hash.clone(),
                    version,
                };
                if self.conflict.as_ref() != Some(&conflict) || choice.is_none() {
                    self.conflict = Some(conflict);
                    return Ok(false);
                }
                upload = choice == Some(true);
                download = !upload;
            } else {
                download = remote_changed;
                upload = !download;
            }
        }
        if upload {
            let payload = crypto::encrypt(&sync.key, owner, next(version)?, &local)?;
            version = api.put(login, version, payload)?;
        } else if download {
            db.import_snapshot(remote.as_ref().ok_or(INVALID)?, &local)?;
        }
        self.conflict = None;
        sync.version = version;
        sync.digest = if download { remote_hash } else { hash };
        sync.last_sync = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        Ok(download)
    }
}
fn digest(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}
fn next(version: u64) -> Result<u64, String> {
    version.checked_add(1).ok_or_else(|| INVALID.into())
}
fn count(bytes: &[u8]) -> Result<usize, String> {
    #[derive(Deserialize)]
    struct Summary {
        hosts: Vec<serde::de::IgnoredAny>,
        #[serde(default)]
        keys: Vec<serde::de::IgnoredAny>,
    }
    serde_json::from_slice::<Summary>(bytes)
        .map(|s| s.hosts.len() + s.keys.len())
        .map_err(|_| INVALID.into())
}
