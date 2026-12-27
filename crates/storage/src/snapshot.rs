use super::{
    credentials::{validate_key, validate_secret},
    db_error,
    identities::Identity,
    Connection, Host, Store, TransactionBehavior, INVALID,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use zeroize::Zeroizing;

const LIMIT: usize = 1024 * 1024 - 128;
const TOO_LARGE: &str = "Хранилище превышает лимит синхронизации в 1 МиБ.";

// An explicit allowlist keeps installation keys, account tokens, local path
// approvals and trusted server fingerprints out of the portable format.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: u8,
    hosts: Vec<Entry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    keys: Vec<Identity>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    profile: Host,
    secret: Option<Zeroizing<String>>,
    key: Option<Zeroizing<String>>,
}

impl Snapshot {
    fn parse(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() > LIMIT {
            return Err(TOO_LARGE.into());
        }
        let snapshot: Self = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
        if snapshot.version != (if snapshot.keys.is_empty() { 1 } else { 2 }) {
            return Err("Версия данных синхронизации не поддерживается.".into());
        }
        let mut keys = HashSet::new();
        for key in &snapshot.keys {
            key.validate()?;
            if !keys.insert(&key.id) {
                return Err(INVALID.into());
            }
        }
        let mut ids = HashSet::new();
        for entry in &snapshot.hosts {
            let host = &entry.profile;
            if host.id.is_empty()
                || !ids.insert(&host.id)
                || host.clone().normalize()? != *host
                || host.needs_key_selection
                || host.has_secret != entry.secret.is_some()
                || host.embedded_key != entry.key.is_some()
                || (host.embedded_key && host.key_path.is_none())
                || host.key_id.as_ref().is_some_and(|id| !keys.contains(id))
            {
                return Err(INVALID.into());
            }
            if let Some(secret) = &entry.secret {
                validate_secret(secret)?;
            }
            if let Some(key) = &entry.key {
                validate_key(key)?;
            }
        }
        Ok(snapshot)
    }
}

impl Store {
    fn snapshot(&self, db: &Connection) -> Result<Zeroizing<Vec<u8>>, String> {
        let mut hosts = Vec::new();
        let mut size = 0;
        let keys = self.map_identities(db, |key, _| {
            size += key.encoded.len() + key.name.len();
            if size > LIMIT {
                return Err(TOO_LARGE.into());
            }
            Ok(key)
        })?;
        // read_profiles orders by UUID, independent of system locale and UI order.
        for mut profile in self.read_profiles(db)? {
            profile.needs_key_selection = false;
            let secret = profile
                .has_secret
                .then(|| self.read_credential(db, "secret", &profile))
                .transpose()?;
            let key = profile
                .embedded_key
                .then(|| self.read_credential(db, "key", &profile))
                .transpose()?;
            size += secret.as_ref().map_or(0, |s| s.len()) + key.as_ref().map_or(0, |k| k.len());
            if size > LIMIT {
                return Err(TOO_LARGE.into());
            }
            hosts.push(Entry {
                profile,
                secret,
                key,
            });
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(size));
        // Keep v1 bytes and sync digests stable when the library is empty.
        let version = if keys.is_empty() { 1 } else { 2 };
        serde_json::to_writer(
            &mut *bytes,
            &Snapshot {
                version,
                hosts,
                keys,
            },
        )
        .map_err(|_| INVALID)?;
        if bytes.len() > LIMIT {
            return Err(TOO_LARGE.into());
        }
        Ok(bytes)
    }

    /// Sensitive plaintext for the native encryption layer, never for IPC.
    pub fn export_snapshot(&self) -> Result<Zeroizing<Vec<u8>>, String> {
        let mut db = self.db()?;
        let tx = db.transaction().map_err(db_error)?;
        let bytes = self.snapshot(&tx)?;
        tx.commit().map_err(db_error)?;
        Ok(bytes)
    }

    pub fn import_snapshot(&self, bytes: &[u8], expected_current: &[u8]) -> Result<(), String> {
        let incoming = Snapshot::parse(bytes)?;
        let mut db = self.db()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if self.snapshot(&tx)?.as_slice() != expected_current {
            return Err(
                "Во время синхронизации хосты или ключи изменились. Повторите синхронизацию."
                    .into(),
            );
        }
        let approved: HashMap<_, _> = self
            .read_profiles(&tx)?
            .into_iter()
            .filter(|host| {
                host.key_path.is_some() && !host.embedded_key && !host.needs_key_selection
            })
            .map(|host| (host.id.clone(), host))
            .collect();
        tx.execute(
            "DELETE FROM records WHERE kind IN ('host','secret','key','identity')",
            [],
        )
        .map_err(db_error)?;
        for key in incoming.keys {
            self.write_identity(&tx, &key)?;
        }
        for Entry {
            mut profile,
            secret,
            key,
        } in incoming.hosts
        {
            profile.needs_key_selection = profile.key_path.is_some()
                && key.is_none()
                && !approved
                    .get(&profile.id)
                    .is_some_and(|local| local.same_target(&profile));
            if let Some(secret) = secret {
                self.write_credential(&tx, "secret", &profile, &secret)?;
            }
            if let Some(key) = key {
                self.write_credential(&tx, "key", &profile, &key)?;
            }
            self.promote_embedded(&tx, &mut profile)?;
            self.write_profile(&tx, &profile)?;
        }
        tx.commit().map_err(db_error)
    }
}
