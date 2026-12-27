use super::{
    crypto::NONCE_LEN, db_error, Connection, Host, OptionalExtension, Store, TransactionBehavior,
    VersionedHost, INVALID,
};
use std::{fs::File, io::Read};
use zeroize::Zeroizing;

const RESELECT: &str = "Выберите файл ключа на этом устройстве и сохраните профиль.";
const CHANGED: &str = "Профиль изменён или удалён. Откройте его заново.";
const MAX_KEY: usize = 256 * 1024;
const MAX_SECRET: usize = 16 * 1024;

pub(super) enum Selection {
    Picked(String),
    Import {
        path: String,
        contents: blake3::Hash,
    },
    Quick(Host),
}

enum SaveCondition {
    Unchecked,
    Create,
    Update(Vec<u8>),
}

/// Native-only data. Never derive Serialize or Debug for this type.
pub struct Credentials {
    pub secret: Option<Zeroizing<String>>,
    pub key: Option<Zeroizing<String>>,
    revision: Option<Vec<u8>>,
}

impl Host {
    pub(super) fn same_target(&self, other: &Self) -> bool {
        self.id == other.id
            && self.host == other.host
            && self.username == other.username
            && self.port == other.port
            && self.key_path == other.key_path
            && self.key_id == other.key_id
            && self.embedded_key == other.embedded_key
    }

    // Include the complete authentication target, so even a restored older
    // credential for the same UUID cannot be used after retargeting a host.
    fn context(&self, kind: &str) -> String {
        let mut context = format!(
            "v1/{kind}/{}/{}/{}/{}/{}\0{}",
            self.id,
            self.host,
            self.port,
            self.embedded_key,
            self.username,
            self.key_path.as_deref().unwrap_or("")
        );
        if let Some(id) = &self.key_id {
            context.push_str("\0identity/");
            context.push_str(id);
        }
        context
    }
}

pub(super) fn validate_secret(secret: &str) -> Result<(), String> {
    if secret.is_empty() || secret.len() > MAX_SECRET {
        return Err("Пароль или кодовая фраза должны занимать от 1 байта до 16 КиБ.".into());
    }
    Ok(())
}

pub(super) fn validate_key(encoded: &str) -> Result<(), String> {
    if encoded.len() > MAX_KEY || ssh_key::PrivateKey::from_openssh(encoded).is_err() {
        return Err("Для импорта выберите приватный ключ OpenSSH размером до 256 КиБ.".into());
    }
    Ok(())
}

pub(super) fn read_key(path: &str) -> Result<Zeroizing<String>, String> {
    let file = File::open(path).map_err(|_| "Не удалось открыть выбранный ключ SSH.")?;
    let info = file
        .metadata()
        .map_err(|_| "Не удалось проверить файл ключа.")?;
    if !info.is_file() || info.len() > MAX_KEY as u64 {
        return Err("Выберите обычный файл ключа размером до 256 КиБ.".into());
    }
    let mut encoded = Zeroizing::new(String::with_capacity(info.len() as usize));
    file.take(MAX_KEY as u64 + 1)
        .read_to_string(&mut encoded)
        .map_err(|_| "Не удалось прочитать файл ключа SSH.")?;
    validate_key(&encoded)?;
    Ok(encoded)
}

impl Store {
    /// Called only by the native file chooser, not exposed as an IPC command.
    pub fn select_key(&self, path: &str) -> Result<(), String> {
        *self.selected_key.lock().map_err(|_| INVALID)? = Some(Selection::Picked(path.to_owned()));
        Ok(())
    }

    pub(super) fn read_credential(
        &self,
        db: &Connection,
        kind: &str,
        host: &Host,
    ) -> Result<Zeroizing<String>, String> {
        let bytes = self
            .read_record(db, kind, &host.id, &host.context(kind))?
            .ok_or(INVALID)?;
        let value = std::str::from_utf8(&bytes).map_err(|_| INVALID)?;
        Ok(Zeroizing::new(value.to_owned()))
    }

    pub(super) fn write_credential(
        &self,
        db: &Connection,
        kind: &str,
        host: &Host,
        data: &str,
    ) -> Result<(), String> {
        self.put_record(db, kind, &host.id, &host.context(kind), data.as_bytes())
    }

    pub(super) fn write_profile(&self, db: &Connection, host: &Host) -> Result<(), String> {
        let data = Zeroizing::new(serde_json::to_vec(host).map_err(|_| INVALID)?);
        self.put_record(db, "host", &host.id, &format!("v1/host/{}", host.id), &data)
    }

    pub fn save(&self, host: Host) -> Result<Host, String> {
        let embed = host.embedded_key;
        self.save_with_secret(host, None, false, embed)
    }

    pub fn save_with_secret(
        &self,
        host: Host,
        secret: Option<String>,
        forget: bool,
        embed_key: bool,
    ) -> Result<Host, String> {
        self.save_profile(host, secret, forget, embed_key, SaveCondition::Unchecked)
            .map(|saved| saved.profile)
    }

    pub fn save_checked(
        &self,
        host: Host,
        secret: Option<String>,
        forget: bool,
        embed_key: bool,
        expected: Option<Vec<u8>>,
    ) -> Result<VersionedHost, String> {
        let condition = expected.map_or(SaveCondition::Create, SaveCondition::Update);
        self.save_profile(host, secret, forget, embed_key, condition)
    }

    fn save_profile(
        &self,
        host: Host,
        secret: Option<String>,
        forget: bool,
        embed_key: bool,
        condition: SaveCondition,
    ) -> Result<VersionedHost, String> {
        let secret = secret.map(Zeroizing::new);
        if let Some(value) = &secret {
            if forget {
                return Err("Выберите сохранение или удаление пароля.".into());
            }
            validate_secret(value)?;
        }
        let new_id = host.id.is_empty();
        let mut host = host.normalize()?;
        host.embedded_key = embed_key;
        let mut selected = self.selected_key.lock().map_err(|_| INVALID)?;
        let picked = matches!(&*selected, Some(Selection::Picked(path)) if host.key_path.as_ref() == Some(path));
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let previous = self.profile(&tx, &host.id)?;
        if let Some(id) = &host.key_id {
            if embed_key {
                return Err("У ключа из библиотеки уже есть зашифрованная копия.".into());
            }
            self.identity(&tx, id)?;
        }
        match condition {
            SaveCondition::Unchecked => {}
            SaveCondition::Create if new_id && previous.is_none() => {}
            SaveCondition::Update(expected) if !new_id => {
                self.check_revision(&tx, &host.id, &expected)?;
            }
            _ => return Err(CHANGED.into()),
        }
        let matching = previous.as_ref().filter(|old| old.same_target(&host));
        let trusted_path = previous.as_ref().is_some_and(|old| {
            !old.embedded_key && !old.needs_key_selection && old.key_path == host.key_path
        });
        host.needs_key_selection =
            host.key_path.is_some() && !embed_key && !picked && !trusted_path;

        if embed_key {
            let path = host.key_path.as_deref().ok_or(RESELECT)?;
            if picked || matching.is_none() {
                if !picked && !trusted_path {
                    return Err(RESELECT.into());
                }
                let key = read_key(path)?;
                self.write_credential(&tx, "key", &host, &key)?;
            }
        } else {
            tx.execute(
                "DELETE FROM records WHERE kind = 'key' AND id = ?1",
                [&host.id],
            )
            .map_err(db_error)?;
        }
        host.has_secret = if let Some(secret) = secret {
            self.write_credential(&tx, "secret", &host, &secret)?;
            true
        } else if !forget && !picked && matching.is_some_and(|old| old.has_secret) {
            true
        } else {
            tx.execute(
                "DELETE FROM records WHERE kind = 'secret' AND id = ?1",
                [&host.id],
            )
            .map_err(db_error)?;
            false
        };
        self.promote_embedded(&tx, &mut host)?;
        self.write_profile(&tx, &host)?;
        let revision = self.revision(&tx, &host.id)?;
        tx.commit().map_err(db_error)?;
        if picked {
            selected.take();
        }
        Ok(VersionedHost {
            profile: host,
            revision,
        })
    }

    // A favorite toggle is metadata-only, even if a key picker was previously
    // opened for the same file. It must not import files or replace secrets.
    pub fn set_favorite_checked(
        &self,
        id: &str,
        favorite: bool,
        expected: &[u8],
    ) -> Result<VersionedHost, String> {
        let id = super::profile_id(id)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        self.check_revision(&tx, &id, expected)?;
        let mut profile = self.profile(&tx, &id)?.ok_or(CHANGED)?;
        profile.favorite = favorite;
        self.write_profile(&tx, &profile)?;
        let revision = self.revision(&tx, &id)?;
        tx.commit().map_err(db_error)?;
        Ok(VersionedHost { profile, revision })
    }

    // The random nonce of the encrypted profile changes on each edit or sync.
    fn revision(&self, db: &Connection, id: &str) -> Result<Vec<u8>, String> {
        db.query_row(
            "SELECT substr(body, 1, ?2) FROM records WHERE kind = 'host' AND id = ?1",
            rusqlite::params![id, NONCE_LEN],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| CHANGED.into())
    }

    pub(super) fn check_revision(
        &self,
        db: &Connection,
        id: &str,
        expected: &[u8],
    ) -> Result<(), String> {
        if expected.len() != NONCE_LEN || self.revision(db, id)? != expected {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    /// Validate the full target against the saved profile before releasing
    /// anything to the native SSH client. Quick connections have no vault ID.
    pub fn credentials(&self, host: &Host, use_saved: bool) -> Result<Credentials, String> {
        if host.id.is_empty() {
            if use_saved || host.embedded_key {
                return Err(CHANGED.into());
            }
            if let Some(id) = &host.key_id {
                if host.key_path.is_some() || host.needs_key_selection {
                    return Err(CHANGED.into());
                }
                return Ok(Credentials {
                    secret: None,
                    key: Some(self.identity(&*self.db()?, id)?.encoded),
                    revision: None,
                });
            }
            if let Some(path) = &host.key_path {
                let mut selected = self.selected_key.lock().map_err(|_| INVALID)?;
                // A quick connection may try an encrypted key before asking
                // for its passphrase. Allow a retry for this exact target.
                match &*selected {
                    Some(Selection::Picked(value)) if value == path => {
                        *selected = Some(Selection::Quick(host.clone()));
                    }
                    Some(Selection::Quick(target)) if target.same_target(host) => {}
                    _ => return Err(RESELECT.into()),
                }
            }
            return Ok(Credentials {
                secret: None,
                key: None,
                revision: None,
            });
        }
        let mut db = self.db()?;
        let tx = db.transaction().map_err(db_error)?;
        let saved = self
            .profile(&tx, &host.id)?
            .filter(|saved| saved.same_target(host))
            .ok_or(CHANGED)?;
        if saved.needs_key_selection {
            return Err(RESELECT.into());
        }
        if use_saved && !saved.has_secret {
            return Err("Для профиля нет сохранённого пароля или кодовой фразы.".into());
        }
        let credentials = Credentials {
            secret: use_saved
                .then(|| self.read_credential(&tx, "secret", &saved))
                .transpose()?,
            key: match &saved.key_id {
                Some(id) => Some(self.identity(&tx, id)?.encoded),
                None if saved.embedded_key => Some(self.read_credential(&tx, "key", &saved)?),
                None => None,
            },
            revision: Some(self.revision(&tx, &saved.id)?),
        };
        tx.commit().map_err(db_error)?;
        Ok(credentials)
    }

    /// Only call after successful authentication. A concurrent edit, deletion
    /// or sync must not save the supplied password into a different profile.
    pub fn finish_login(
        &self,
        host: &Host,
        credentials: &Credentials,
        secret: Option<&str>,
        expected_pin: Option<&str>,
        fingerprint: &str,
    ) -> Result<(), String> {
        let id = self.pin_id(&host.host, host.port)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let pin = self.read_record(&tx, "pin", &id, &format!("v1/pin/{id}"))?;
        if pin.as_ref().map(|value| value.as_slice()) != expected_pin.map(str::as_bytes) {
            return Err(
                "Доверенный ключ изменился во время подключения. Проверьте отпечаток.".into(),
            );
        }
        if expected_pin != Some(fingerprint) {
            self.write_pin(&tx, &id, fingerprint)?;
        }
        if let Some(secret) = secret {
            validate_secret(secret)?;
            let mut saved = self
                .profile(&tx, &host.id)?
                .filter(|saved| saved.same_target(host))
                .ok_or(CHANGED)?;
            self.check_revision(
                &tx,
                &saved.id,
                credentials.revision.as_deref().ok_or(CHANGED)?,
            )?;
            saved.has_secret = true;
            self.write_credential(&tx, "secret", &saved, secret)?;
            self.write_profile(&tx, &saved)?;
        }
        tx.commit().map_err(db_error)
    }
}
