//! Reusable OpenSSH identities. Only the public projection can cross IPC.
use super::{
    credentials::{self, Selection},
    crypto::NONCE_LEN,
    db_error, field, profile_id, Connection, Host, Store, TransactionBehavior, INVALID,
};
use serde::{Deserialize, Serialize};
use ssh_key::{HashAlg, LineEnding, PrivateKey, PublicKey};
use std::path::Path;
use uuid::Uuid;
use zeroize::Zeroizing;

const MISSING: &str = "Ключ удалён или изменился. Откройте библиотеку заново.";
const INVALID_KEY: &str = "Выберите приватный ключ в формате OpenSSH.";
const CHANGED_FILE: &str = "Файл ключа изменился. Выберите его заново.";

#[derive(Serialize)]
pub struct KeyPreview {
    pub algorithm: String,
    pub fingerprint: String,
    pub encrypted: bool,
}

impl KeyPreview {
    fn from_key(key: &PrivateKey) -> Self {
        Self {
            algorithm: key.algorithm().to_string(),
            fingerprint: key.public_key().fingerprint(HashAlg::Sha256).to_string(),
            encrypted: key.is_encrypted(),
        }
    }
}

/// Keep encrypted imports intact. There is deliberately no IPC operation
/// to decrypt an existing key into a plaintext file or a renderer string.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum ExportMode {
    Preserve,
    Protect { passphrase: Zeroizing<String> },
    Plain,
}

fn protect(key: &PrivateKey, phrase: &str) -> Result<Zeroizing<String>, String> {
    credentials::validate_secret(phrase)?;
    if phrase.trim().is_empty() || phrase.contains(['\0', '\n', '\r']) {
        return Err(
            "Введите кодовую фразу без переноса строки. Одних пробелов недостаточно.".into(),
        );
    }
    if key.is_encrypted() {
        return Err("Ключ уже защищён кодовой фразой.".into());
    }
    let encoded = key
        .encrypt(&mut getrandom::SysRng, phrase.as_bytes())
        .and_then(|protected| protected.to_openssh(LineEnding::LF))
        .map_err(|_| "Не удалось защитить ключ кодовой фразой.")?;
    credentials::validate_key(&encoded)?;
    Ok(encoded)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Identity {
    pub id: String,
    pub name: String,
    pub encoded: Zeroizing<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyInfo {
    pub id: String,
    pub name: String,
    pub algorithm: String,
    pub fingerprint: String,
    pub public_key: String,
    pub encrypted: bool,
    pub revision: Vec<u8>,
}

fn label(name: &str) -> Result<String, String> {
    let name = field(name, 256)?;
    if name.is_empty() || name.chars().count() > 80 {
        return Err("Введите название ключа от 1 до 80 символов.".into());
    }
    Ok(name)
}

impl Identity {
    pub(super) fn validate(&self) -> Result<(), String> {
        if profile_id(&self.id)? != self.id || label(&self.name)? != self.name {
            return Err(INVALID.into());
        }
        credentials::validate_key(&self.encoded)
    }

    fn info(&self, revision: &[u8]) -> Result<KeyInfo, String> {
        let private = PrivateKey::from_openssh(self.encoded.as_str()).map_err(|_| INVALID_KEY)?;
        // Strip arbitrary comments in the input file, including local usernames.
        let public = PublicKey::from(private.public_key().key_data().clone());
        Ok(KeyInfo {
            id: self.id.clone(),
            name: self.name.clone(),
            algorithm: public.algorithm().to_string(),
            fingerprint: public.fingerprint(HashAlg::Sha256).to_string(),
            public_key: public.to_openssh().map_err(|_| INVALID_KEY)?,
            encrypted: private.is_encrypted(),
            revision: revision.to_vec(),
        })
    }
}

impl Store {
    fn decode_identity(&self, id: &str, body: &[u8]) -> Result<Identity, String> {
        let plain = self.crypto.open(&format!("v1/identity/{id}"), body)?;
        let identity: Identity = serde_json::from_slice(&plain).map_err(|_| INVALID)?;
        if identity.id != id {
            return Err(INVALID.into());
        }
        Ok(identity)
    }

    pub(super) fn identity(&self, db: &Connection, id: &str) -> Result<Identity, String> {
        let bytes = self
            .read_record(db, "identity", id, &format!("v1/identity/{id}"))?
            .ok_or(MISSING)?;
        let key: Identity = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        if key.id != id {
            return Err(INVALID.into());
        }
        Ok(key)
    }

    pub(super) fn write_identity(&self, db: &Connection, key: &Identity) -> Result<(), String> {
        let bytes = Zeroizing::new(serde_json::to_vec(key).map_err(|_| INVALID)?);
        self.put_record(
            db,
            "identity",
            &key.id,
            &format!("v1/identity/{}", key.id),
            &bytes,
        )
    }

    pub(super) fn map_identities<T>(
        &self,
        db: &Connection,
        mut f: impl FnMut(Identity, &[u8]) -> Result<T, String>,
    ) -> Result<Vec<T>, String> {
        let mut stmt = db
            .prepare("SELECT id, body FROM records WHERE kind='identity' ORDER BY id")
            .map_err(db_error)?;
        let mut rows = stmt.query([]).map_err(db_error)?;
        let mut items = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let id: String = row.get(0).map_err(db_error)?;
            let body: Vec<u8> = row.get(1).map_err(db_error)?;
            let key = self.decode_identity(&id, &body)?;
            items.push(f(key, &body[..NONCE_LEN])?);
        }
        Ok(items)
    }

    pub fn keys(&self) -> Result<Vec<KeyInfo>, String> {
        let mut items = self.map_identities(&*self.db()?, |key, revision| key.info(revision))?;
        items.sort_by_cached_key(|item| item.name.to_lowercase());
        Ok(items)
    }

    /// The caller can only import a file the user explicitly picked in the
    /// native dialog. A path supplied by a profile or remote vault is no grant.
    pub fn add_key(&self, name: &str, file: Option<&str>) -> Result<String, String> {
        self.add_key_with_passphrase(name, file, None, None)
    }

    pub fn preview_picked_key(&self, path: &str) -> Result<KeyPreview, String> {
        let mut selected = self.selected_key.lock().map_err(|_| INVALID)?;
        if !matches!(&*selected, Some(Selection::Picked(value)) if value == path) {
            return Err("Сначала выберите файл ключа на этом компьютере.".into());
        }
        let encoded = credentials::read_key(path)?;
        let key = PrivateKey::from_openssh(encoded.as_str()).map_err(|_| INVALID_KEY)?;
        // A replaced file can have the very same public key, but a different
        // passphrase. Bind the reviewed selection to the exact file contents.
        *selected = Some(Selection::Import {
            path: path.to_owned(),
            contents: blake3::hash(encoded.as_bytes()),
        });
        Ok(KeyPreview::from_key(&key))
    }

    pub fn add_key_with_passphrase(
        &self,
        name: &str,
        file: Option<&str>,
        reviewed: Option<&str>,
        phrase: Option<&str>,
    ) -> Result<String, String> {
        let name = label(name)?;
        let mut selected = self.selected_key.lock().map_err(|_| INVALID)?;
        let encoded = if let Some(path) = file {
            let digest = match &*selected {
                Some(Selection::Picked(value)) if value == path && reviewed.is_none() => None,
                Some(Selection::Import {
                    path: value,
                    contents,
                }) if value == path && reviewed.is_some() => Some(*contents),
                _ => return Err("Сначала выберите файл ключа на этом компьютере.".into()),
            };
            let encoded = credentials::read_key(path)?;
            if digest.is_some_and(|value| value != blake3::hash(encoded.as_bytes())) {
                return Err(CHANGED_FILE.into());
            }
            let key = PrivateKey::from_openssh(encoded.as_str()).map_err(|_| INVALID_KEY)?;
            if reviewed
                .is_some_and(|fingerprint| fingerprint != KeyPreview::from_key(&key).fingerprint)
            {
                return Err(CHANGED_FILE.into());
            }
            if let Some(phrase) = phrase {
                protect(&key, phrase)?
            } else {
                encoded
            }
        } else {
            let mut seed = Zeroizing::new([0u8; 32]);
            getrandom::fill(&mut *seed).map_err(|_| "Не удалось получить случайные данные ОС.")?;
            let key = PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&seed));
            if let Some(phrase) = phrase {
                protect(&key, phrase)?
            } else {
                key.to_openssh(LineEnding::LF)
                    .map_err(|_| "Не удалось создать ключ Ed25519.")?
            }
        };
        let key = Identity {
            id: Uuid::new_v4().to_string(),
            name,
            encoded,
        };
        let fingerprint = key.info(&[])?.fingerprint;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        self.map_identities(&tx, |other, _| {
            if other.info(&[])?.fingerprint == fingerprint {
                return Err(format!(
                    "Этот ключ уже есть в библиотеке под именем «{}».",
                    other.name
                ));
            }
            if other.name.to_lowercase() == key.name.to_lowercase() {
                return Err("Ключ с таким названием уже есть.".into());
            }
            Ok(())
        })?;
        self.write_identity(&tx, &key)?;
        tx.commit().map_err(db_error)?;
        if file.is_some() {
            selected.take();
        }
        Ok(key.id)
    }

    fn checked_identity(
        &self,
        db: &Connection,
        id: &str,
        expected: &[u8],
    ) -> Result<Identity, String> {
        use rusqlite::OptionalExtension;
        let body: Vec<u8> = db
            .query_row(
                "SELECT body FROM records WHERE kind='identity' AND id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .ok_or(MISSING)?;
        if body.get(..NONCE_LEN) != Some(expected) {
            return Err(MISSING.into());
        }
        self.decode_identity(id, &body)
    }

    pub fn key_protected(&self, id: &str) -> Result<bool, String> {
        let key = self.identity(&*self.db()?, id)?;
        Ok(PrivateKey::from_openssh(key.encoded.as_str())
            .map_err(|_| INVALID_KEY)?
            .is_encrypted())
    }

    pub fn change_key_passphrase(
        &self,
        id: &str,
        expected: &[u8],
        current: Option<&str>,
        next: &str,
    ) -> Result<(), String> {
        // Expensive OpenSSH work must not hold the database lock. Recheck
        // the key revision under the write transaction before committing.
        let mut identity = self.checked_identity(&*self.db()?, id, expected)?;
        let mut key =
            PrivateKey::from_openssh(identity.encoded.as_str()).map_err(|_| INVALID_KEY)?;
        if key.is_encrypted() {
            let current = current.ok_or("Введите текущую кодовую фразу.")?;
            credentials::validate_secret(current)?;
            key = key
                .decrypt(current.as_bytes())
                .map_err(|_| "Проверьте текущую кодовую фразу. Не удалось открыть ключ.")?;
            if current == next {
                return Err("Новая кодовая фраза совпадает с текущей.".into());
            }
        } else if current.is_some() {
            return Err(MISSING.into());
        }
        identity.encoded = protect(&key, next)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        self.checked_identity(&tx, id, expected)?;
        self.write_identity(&tx, &identity)?;
        // Invalidate pending edits/logins on every linked profile. Never
        // implicitly store a new passphrase alongside the key it protects.
        for mut host in self
            .read_profiles(&tx)?
            .into_iter()
            .filter(|h| h.key_id.as_deref() == Some(id))
        {
            tx.execute(
                "DELETE FROM records WHERE kind='secret' AND id=?1",
                [&host.id],
            )
            .map_err(db_error)?;
            host.has_secret = false;
            self.write_profile(&tx, &host)?;
        }
        tx.commit().map_err(db_error)
    }

    pub fn key_export_name(&self, id: &str, expected: &[u8]) -> Result<String, String> {
        let key = self.checked_identity(&*self.db()?, id, expected)?;
        let name: String = key
            .name
            .chars()
            .take(48)
            .map(|c| {
                if c.is_alphanumeric() || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        Ok(format!("termium-{name}"))
    }

    /// Only the native save dialog supplies the destination. Never return
    /// the material through IPC or silently remove OpenSSH protection.
    pub fn export_private_key(
        &self,
        id: &str,
        expected: &[u8],
        mode: ExportMode,
        destination: &Path,
    ) -> Result<(), String> {
        let key = self.checked_identity(&*self.db()?, id, expected)?;
        let private = PrivateKey::from_openssh(key.encoded.as_str()).map_err(|_| INVALID_KEY)?;
        let contents = match (private.is_encrypted(), mode) {
            (true, ExportMode::Preserve) | (false, ExportMode::Plain) => key.encoded,
            (false, ExportMode::Protect { passphrase }) => protect(&private, &passphrase)?,
            _ => {
                return Err(
                    "Режим защиты файла не соответствует ключу. Откройте экспорт заново.".into(),
                )
            }
        };
        super::key_file::write_new(destination, contents.as_bytes())
    }

    pub fn rename_key(&self, id: &str, name: &str, expected: &[u8]) -> Result<(), String> {
        let name = label(name)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let mut key = self.checked_identity(&tx, id, expected)?;
        self.map_identities(&tx, |other, _| {
            if other.id != id && other.name.to_lowercase() == name.to_lowercase() {
                return Err("Ключ с таким названием уже есть.".into());
            }
            Ok(())
        })?;
        key.name = name;
        self.write_identity(&tx, &key)?;
        tx.commit().map_err(db_error)
    }

    pub fn delete_key(&self, id: &str, expected: &[u8]) -> Result<(), String> {
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        self.checked_identity(&tx, id, expected)?;
        if self
            .read_profiles(&tx)?
            .iter()
            .any(|h| h.key_id.as_deref() == Some(id))
        {
            return Err("Сначала замените ключ в привязанных хостах.".into());
        }
        tx.execute("DELETE FROM records WHERE kind='identity' AND id=?1", [id])
            .map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    // Only copies deliberately embedded in an old profile are promoted.
    // Plain filesystem paths remain device-local and are never opened here.
    pub(super) fn promote_embedded(&self, db: &Connection, host: &mut Host) -> Result<(), String> {
        if !host.embedded_key {
            return Ok(());
        }
        let encoded = self.read_credential(db, "key", host)?;
        let secret = host
            .has_secret
            .then(|| self.read_credential(db, "secret", host))
            .transpose()?;
        let existing = self.map_identities(db, |other, _| {
            Ok((other.id, other.name, other.encoded == encoded))
        })?;
        let id = if let Some((id, _, _)) = existing.iter().find(|(_, _, same)| *same) {
            id.clone()
        } else {
            let base = host
                .key_path
                .as_deref()
                .and_then(|path| path.rsplit(['/', '\\']).next())
                .and_then(|value| label(value).ok())
                .unwrap_or_else(|| "OpenSSH".into());
            let mut name = base.clone();
            for index in 2.. {
                if !existing
                    .iter()
                    .any(|(_, n, _)| n.to_lowercase() == name.to_lowercase())
                {
                    break;
                }
                name = format!("{} · {index}", base.chars().take(64).collect::<String>());
            }
            // Stable across two devices migrating the same legacy snapshot.
            let id = if existing.iter().any(|(i, _, _)| i == &host.id) {
                Uuid::new_v4().to_string()
            } else {
                host.id.clone()
            };
            self.write_identity(
                db,
                &Identity {
                    id: id.clone(),
                    name,
                    encoded,
                },
            )?;
            id
        };
        host.key_id = Some(id);
        host.key_path = None;
        host.embedded_key = false;
        host.needs_key_selection = false;
        if let Some(value) = secret {
            self.write_credential(db, "secret", host, &value)?;
        }
        db.execute("DELETE FROM records WHERE kind='key' AND id=?1", [&host.id])
            .map_err(db_error)?;
        Ok(())
    }

    pub(super) fn upgrade_embedded(&self) -> Result<(), String> {
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let has_keys: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM records WHERE kind='key')",
                [],
                |r| r.get(0),
            )
            .map_err(db_error)?;
        if has_keys {
            for mut host in self
                .read_profiles(&tx)?
                .into_iter()
                .filter(|h| h.embedded_key)
            {
                self.promote_embedded(&tx, &mut host)?;
                self.write_profile(&tx, &host)?;
            }
        }
        tx.commit().map_err(db_error)
    }
}
