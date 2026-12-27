//! Device-bound storage. Only the native sync layer handles plaintext snapshots.
//! SSH passwords and private keys are never part of an IPC profile.

mod credentials;
mod crypto;
mod identities;
mod key_file;
mod keyring;
mod snapshot;

pub use credentials::Credentials;
use crypto::Crypto;
pub use identities::{ExportMode, KeyInfo, KeyPreview};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv6Addr},
    path::Path,
    sync::{Mutex, MutexGuard},
};
use uuid::Uuid;
use zeroize::Zeroizing;

const SCHEMA: &str = "
    CREATE TABLE installation (
        slot INTEGER PRIMARY KEY CHECK(slot = 1),
        key_ref BLOB NOT NULL,
        verifier BLOB NOT NULL
    );
    CREATE TABLE records (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY(kind, id)
    ) WITHOUT ROWID;
    PRAGMA user_version = 1;
";
const VERIFIER: &str = "v1/installation";
const INVALID: &str = "Недопустимый формат данных хранилища.";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Host {
    pub id: String,
    pub label: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub group: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tags: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub backspace: String,
    pub favorite: bool,
    pub key_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
    #[serde(default)]
    pub has_secret: bool,
    #[serde(default)]
    pub embedded_key: bool,
    #[serde(default)]
    pub needs_key_selection: bool,
}

/// Local edit token. Keep it separate from Host so snapshots never carry it.
#[derive(Serialize)]
pub struct VersionedHost {
    #[serde(flatten)]
    pub profile: Host,
    pub revision: Vec<u8>,
}

fn profile_id(id: &str) -> Result<String, String> {
    Uuid::parse_str(id)
        .map(|id| id.to_string())
        .map_err(|_| "Некорректный идентификатор профиля.".into())
}

fn endpoint(host: &str, port: u16) -> Result<String, String> {
    if port == 0 || host.len() > 254 || host.trim().is_empty() || host.chars().any(char::is_control)
    {
        return Err("Укажите адрес сервера и порт от 1 до 65535.".into());
    }
    let host = host.trim();
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(ip.to_string());
    }
    if let Some(ip) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        if let Ok(ip) = ip.parse::<Ipv6Addr>() {
            return Ok(ip.to_string());
        }
    }
    let dns = host.strip_suffix('.').unwrap_or(host);
    if dns.len() > 253
        || dns.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || !label
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
        })
    {
        return Err("Укажите имя хоста или IP-адрес без логина, схемы и порта.".into());
    }
    Ok(host.to_lowercase())
}

fn field(value: &str, limit: usize) -> Result<String, String> {
    if value.len() > limit || value.chars().any(char::is_control) || value.contains("-----BEGIN") {
        return Err(
            "Слишком длинное поле, управляющие символы или недопустимое содержимое.".into(),
        );
    }
    Ok(value.trim().to_owned())
}

impl Host {
    fn normalize(mut self) -> Result<Self, String> {
        self.id = if self.id.is_empty() {
            Uuid::new_v4().to_string()
        } else {
            profile_id(&self.id)?
        };
        self.host = endpoint(&self.host, self.port)?;
        self.label = field(&self.label, 512)?;
        if self.label.is_empty() {
            self.label.clone_from(&self.host);
        }
        self.group = field(&self.group, 512)?;
        self.tags = field(&self.tags, 1024)?;
        if !matches!(self.backspace.as_str(), "" | "bs" | "del") {
            return Err("Недопустимый режим Backspace.".into());
        }
        self.username = field(&self.username, 256)?;
        if self.username.is_empty() || self.username.contains(':') {
            return Err("Укажите имя пользователя без пароля.".into());
        }
        self.key_path = self
            .key_path
            .as_deref()
            .map(|s| field(s, 4096))
            .transpose()?
            .filter(|s| !s.is_empty());
        if let Some(id) = &self.key_id {
            if self.key_path.is_some() || self.embedded_key || profile_id(id)? != *id {
                return Err("Выберите либо ключ из библиотеки, либо файл на компьютере.".into());
            }
        }
        Ok(self)
    }
}

pub struct Store {
    db: Mutex<Connection>,
    crypto: Crypto,
    // Set only by the native file chooser. A path from sync is never a grant.
    selected_key: Mutex<Option<credentials::Selection>>,
}

fn db_error(err: rusqlite::Error) -> String {
    format!("Ошибка локального хранилища: {err}")
}

impl Store {
    pub fn open(dir: &Path) -> Result<Self, String> {
        if !cfg!(any(windows, target_os = "macos")) {
            return Err("Защищённое хранилище доступно только на Windows и macOS.".into());
        }
        std::fs::create_dir_all(dir).map_err(|_| "Не удалось создать каталог хранилища.")?;
        let mut db = Connection::open(dir.join("sheluno.sqlite3")).map_err(db_error)?;
        db.execute_batch("PRAGMA trusted_schema = OFF;")
            .map_err(db_error)?;
        // Serialize first-run initialization across concurrent instances. Never
        // generate a replacement key for an existing, inaccessible database.
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let version: u32 = tx
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(db_error)?;
        let crypto = match version {
            0 => {
                let count: u32 = tx
                    .query_row("SELECT count(*) FROM sqlite_schema", [], |row| row.get(0))
                    .map_err(db_error)?;
                if count != 0 {
                    return Err(INVALID.into());
                }
                tx.execute_batch(SCHEMA).map_err(db_error)?;
                let key = crypto::device_key()?;
                let reference = keyring::save(&key)?;
                let crypto = Crypto::new(key);
                let verifier = crypto.seal(VERIFIER, b"sheluno")?;
                tx.execute(
                    "INSERT INTO installation(slot, key_ref, verifier) VALUES (1, ?1, ?2)",
                    params![reference, verifier],
                )
                .map_err(db_error)?;
                crypto
            }
            1 => {
                let (reference, verifier): (Vec<u8>, Vec<u8>) = tx
                    .query_row(
                        "SELECT key_ref, verifier FROM installation WHERE slot = 1",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .map_err(db_error)?;
                let crypto = Crypto::new(keyring::load(&reference)?);
                if crypto.open(VERIFIER, &verifier)?.as_slice() != b"sheluno" {
                    return Err(INVALID.into());
                }
                crypto
            }
            _ => return Err("Версия хранилища не поддерживается.".into()),
        };
        tx.commit().map_err(db_error)?;
        let store = Self {
            db: Mutex::new(db),
            crypto,
            selected_key: Mutex::default(),
        };
        store.upgrade_embedded()?;
        Ok(store)
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>, String> {
        self.db
            .lock()
            .map_err(|_| "Локальное хранилище недоступно.".into())
    }

    fn map_profiles<T>(
        &self,
        db: &Connection,
        map: impl Fn(Host, &[u8]) -> T,
    ) -> Result<Vec<T>, String> {
        let mut stmt = db
            .prepare("SELECT id, body FROM records WHERE kind = 'host' ORDER BY id")
            .map_err(db_error)?;
        let mut rows = stmt.query([]).map_err(db_error)?;
        let mut hosts = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let id: String = row.get(0).map_err(db_error)?;
            let body: Vec<u8> = row.get(1).map_err(db_error)?;
            let plaintext = self.crypto.open(&format!("v1/host/{id}"), &body)?;
            let host: Host = serde_json::from_slice(&plaintext).map_err(|_| INVALID)?;
            if host.id != id {
                return Err(INVALID.into());
            }
            hosts.push(map(host, &body[..crypto::NONCE_LEN]));
        }
        Ok(hosts)
    }

    fn read_profiles(&self, db: &Connection) -> Result<Vec<Host>, String> {
        self.map_profiles(db, |profile, _| profile)
    }

    /// Read each profile and its revision from the same SQLite row.
    pub fn versioned_hosts(&self) -> Result<Vec<VersionedHost>, String> {
        let mut hosts = self.map_profiles(&*self.db()?, |profile, revision| VersionedHost {
            profile,
            revision: revision.to_vec(),
        })?;
        hosts.sort_by(|a, b| {
            a.profile
                .label
                .cmp(&b.profile.label)
                .then(a.profile.id.cmp(&b.profile.id))
        });
        Ok(hosts)
    }

    pub fn hosts(&self) -> Result<Vec<Host>, String> {
        let mut hosts = self.read_profiles(&*self.db()?)?;
        hosts.sort_by(|a, b| a.label.cmp(&b.label).then(a.id.cmp(&b.id)));
        Ok(hosts)
    }

    fn profile(&self, db: &Connection, id: &str) -> Result<Option<Host>, String> {
        let bytes = self.read_record(db, "host", id, &format!("v1/host/{id}"))?;
        bytes
            .map(|bytes| {
                let profile: Host = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
                if profile.id != id {
                    return Err(INVALID.into());
                }
                Ok(profile)
            })
            .transpose()
    }

    fn read_record(
        &self,
        db: &Connection,
        kind: &str,
        id: &str,
        context: &str,
    ) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let body: Option<Vec<u8>> = db
            .query_row(
                "SELECT body FROM records WHERE kind = ?1 AND id = ?2",
                params![kind, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?;
        body.map(|data| self.crypto.open(context, &data))
            .transpose()
    }

    fn put_record(
        &self,
        db: &Connection,
        kind: &str,
        id: &str,
        context: &str,
        data: &[u8],
    ) -> Result<(), String> {
        let body = self.crypto.seal(context, data)?;
        db.execute(
            "INSERT INTO records(kind, id, body) VALUES (?1, ?2, ?3)
                 ON CONFLICT(kind, id) DO UPDATE SET body=excluded.body",
            params![kind, id, body],
        )
        .map_err(db_error)?;
        Ok(())
    }

    /// Application settings scoped to this installation, excluded from snapshots.
    pub fn put_private(&self, name: &str, bytes: &[u8]) -> Result<(), String> {
        let id = self.crypto.private_id(name);
        self.put_record(
            &*self.db()?,
            "private",
            &id,
            &format!("v1/private/{id}"),
            bytes,
        )
    }

    pub fn get_private(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, String> {
        let id = self.crypto.private_id(name);
        self.read_record(&*self.db()?, "private", &id, &format!("v1/private/{id}"))
    }

    pub fn delete_private(&self, name: &str) -> Result<(), String> {
        self.db()?
            .execute(
                "DELETE FROM records WHERE kind = 'private' AND id = ?1",
                [self.crypto.private_id(name)],
            )
            .map_err(db_error)?;
        Ok(())
    }

    /// Pins belong to the endpoint, not to an individual connection profile.
    pub fn delete(&self, id: &str) -> Result<(), String> {
        Self::delete_profile(&*self.db()?, &profile_id(id)?)
    }

    pub fn delete_checked(&self, id: &str, expected: Vec<u8>) -> Result<(), String> {
        let id = profile_id(id)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        self.check_revision(&tx, &id, &expected)?;
        Self::delete_profile(&tx, &id)?;
        tx.commit().map_err(db_error)
    }

    fn delete_profile(db: &Connection, id: &str) -> Result<(), String> {
        db.execute(
            "DELETE FROM records WHERE kind IN ('host','secret','key') AND id = ?1",
            [id],
        )
        .map_err(db_error)?;
        Ok(())
    }

    fn pin_id(&self, host: &str, port: u16) -> Result<String, String> {
        Ok(self.crypto.pin_id(&endpoint(host, port)?, port))
    }

    pub fn fingerprint(&self, host: &str, port: u16) -> Result<Option<String>, String> {
        let id = self.pin_id(host, port)?;
        self.read_record(&*self.db()?, "pin", &id, &format!("v1/pin/{id}"))?
            .map(|bytes| {
                std::str::from_utf8(&bytes)
                    .map(str::to_owned)
                    .map_err(|_| INVALID.into())
            })
            .transpose()
    }

    pub fn trust(&self, host: &str, port: u16, fingerprint: &str) -> Result<(), String> {
        let id = self.pin_id(host, port)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let context = format!("v1/pin/{id}");
        let saved = self.read_record(&tx, "pin", &id, &context)?;
        if saved.is_some_and(|pin| pin.as_slice() != fingerprint.as_bytes()) {
            return Err("Ключ сервера изменился. Проверьте отпечаток.".into());
        }
        self.write_pin(&tx, &id, fingerprint)?;
        tx.commit().map_err(db_error)
    }

    fn write_pin(&self, db: &Connection, id: &str, fingerprint: &str) -> Result<(), String> {
        if fingerprint.is_empty()
            || fingerprint.len() > 512
            || fingerprint.trim() != fingerprint
            || fingerprint.chars().any(char::is_control)
        {
            return Err("Некорректный отпечаток ключа сервера.".into());
        }
        self.put_record(
            db,
            "pin",
            id,
            &format!("v1/pin/{id}"),
            fingerprint.as_bytes(),
        )
    }
}

#[cfg(test)]
mod tests;
