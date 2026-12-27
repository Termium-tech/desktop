use crate::{Profiles, Sessions};
use std::collections::HashMap;
use tauri::{Manager, State};
use termium_storage::Store;

// Only use the identity verified by open_ssh. A different port or a replaced
// host key cannot inherit the previous machine's icon. Store hashes this key.
pub fn key(host: &str, port: u16, fingerprint: &str) -> String {
    format!(
        "os/v2/{port}/{}/{fingerprint}",
        host.trim().to_ascii_lowercase()
    )
}

fn cached(db: &Store, name: &str) -> Result<Option<String>, String> {
    Ok(db
        .get_private(name)?
        .and_then(|bytes| std::str::from_utf8(&bytes).ok().map(str::to_owned))
        .filter(|os| termium_ssh::known_system_id(os)))
}

pub(crate) fn known(db: &Store) -> Result<HashMap<String, String>, String> {
    let mut results = HashMap::new();
    for host in db.hosts()? {
        // A missing or unreadable cache entry in a legacy profile should
        // never hide icons belonging to the other, unrelated profiles.
        let Ok(Some(pin)) = db.fingerprint(&host.host, host.port) else {
            continue;
        };
        if let Ok(Some(os)) = cached(db, &key(&host.host, host.port, &pin)) {
            results.insert(host.id, os);
        }
    }
    Ok(results)
}

#[tauri::command]
pub async fn known_systems(app: tauri::AppHandle) -> Result<HashMap<String, String>, String> {
    // Loading many encrypted profiles must not block the window event loop.
    tokio::task::spawn_blocking(move || known(app.state::<Profiles>().storage()?))
        .await
        .map_err(|_| "Не удалось загрузить сведения о системах".to_owned())?
}

async fn detect(
    db: &Store,
    name: &str,
    files_only: bool,
    read: impl std::future::Future<Output = String>,
) -> Result<String, String> {
    if let Ok(Some(os)) = cached(db, name) {
        // SFTP can tell Windows from Unix, but only the first shell can
        // distinguish Server from a desktop installation.
        if os != "linux" && (os != "windows" || files_only) {
            return Ok(os);
        }
    }
    let os = read.await;
    // A terminal can finish a more specific check while SFTP is reading.
    if os.is_empty() || os == "windows" || os == "linux" {
        if let Ok(Some(current)) = cached(db, name) {
            return Ok(current);
        }
    }
    if !os.is_empty() {
        // A cache write failure must not suppress the live result or abort login.
        if db.put_private(name, os.as_bytes()).is_err() {
            eprintln!("termium: не удалось сохранить значок ОС на устройстве");
        }
    }
    Ok(os)
}

pub(crate) async fn at_login(
    db: &Store,
    name: &str,
    ssh: &termium_ssh::Connection,
    files_only: bool,
) -> String {
    detect(db, name, files_only, ssh.login_system(files_only))
        .await
        .unwrap_or_default()
}

// Explicit user action only. Never open an untrusted target or accept a
// changed pin here. Do not start a PTY, change the profile or log a login.
#[tauri::command]
pub async fn refresh_profile_system(
    store: State<'_, Profiles>,
    profile: termium_storage::Host,
    post_quantum: bool,
) -> Result<String, String> {
    let db = store.storage()?;
    if profile.id.is_empty() {
        return Err("Сначала сохраните профиль".into());
    }
    let pin = db
        .fingerprint(&profile.host, profile.port)?
        .ok_or("Сначала подтвердите отпечаток при обычном подключении.")?;
    let mut credentials = db.credentials(&profile, profile.has_secret)?;
    let name = key(&profile.host, profile.port, &pin);
    let os = tokio::time::timeout(std::time::Duration::from_secs(22), async {
        if !profile.has_secret && profile.key_path.is_none() && profile.key_id.is_none() {
            return termium_ssh::trusted_system_hint(
                &profile.host,
                profile.port,
                &pin,
                post_quantum,
            )
            .await;
        }
        let auth = crate::session::authentication(
            &profile,
            &mut credentials,
            &zeroize::Zeroizing::new(String::new()),
        )?;
        let connection = termium_ssh::connect_with_options(
            &profile.host,
            profile.port,
            &profile.username,
            auth,
            &pin,
            termium_ssh::ConnectionOptions {
                post_quantum,
                ..Default::default()
            },
        )
        .await?;
        let result = connection.detect_os_sftp().await;
        let _ = connection.disconnect().await;
        Ok(result)
    })
    .await
    .map_err(|_| "Время проверки ОС истекло")??;
    if os.is_empty() {
        return Err("Нет данных об ОС через SFTP. Повторите при входе по SSH.".into());
    }
    if db.fingerprint(&profile.host, profile.port)?.as_deref() != Some(&pin) {
        return Err("Отпечаток изменился во время проверки".into());
    }
    if let Ok(Some(current)) = cached(db, &name) {
        if (os == "windows" && current.starts_with("windows-")) || os == "linux" {
            return Ok(current);
        }
    }
    db.put_private(&name, os.as_bytes())?;
    Ok(os)
}

#[tauri::command]
pub async fn identify_system(
    store: State<'_, Profiles>,
    sessions: State<'_, Sessions>,
    id: String,
    files_only: bool,
) -> Result<String, String> {
    let session = sessions.get(&id).await?;
    let (Some(ssh), Some(name)) = (&session.connection, &session.system_key) else {
        return Ok(String::new());
    };
    detect(store.storage()?, name, files_only, async {
        if files_only {
            ssh.detect_os_sftp().await
        } else {
            ssh.detect_os().await
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use termium_storage::Host;

    #[tokio::test]
    async fn cache_follows_verified_identity_not_name_or_account() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path()).unwrap();
        let profile:Host=serde_json::from_str(r#"{"id":"","host":"example.invalid","username":"demo","label":"A","group":"","favorite":false,"keyPath":null,"port":22}"#).unwrap();
        let profile = db.save_with_secret(profile, None, false, false).unwrap();
        let name = key("example.invalid", 22, "pin");
        assert_eq!(
            detect(&db, &name, false, async { "ubuntu".into() })
                .await
                .unwrap(),
            "ubuntu"
        );
        assert!(known(&db).unwrap().is_empty());
        db.trust("example.invalid", 22, "pin").unwrap();
        assert_eq!(known(&db).unwrap().get(&profile.id).unwrap(), "ubuntu");
        assert_eq!(
            detect(&db, &name, true, async {
                panic!("unnecessary second read")
            })
            .await
            .unwrap(),
            "ubuntu"
        );
        assert!(cached(&db, &key("example.invalid", 22, "other"))
            .unwrap()
            .is_none());
        assert!(cached(&db, &key("example.invalid", 2222, "pin"))
            .unwrap()
            .is_none());
        assert!(cached(&db, &key("another.invalid", 22, "pin"))
            .unwrap()
            .is_none());
        drop(db);
        let reopened = Store::open(dir.path()).unwrap();
        assert_eq!(
            known(&reopened).unwrap().get(&profile.id).unwrap(),
            "ubuntu"
        );
    }

    #[tokio::test]
    async fn partial_or_missing_results_can_be_refined() {
        let dir = tempfile::tempdir().unwrap();
        let db = Store::open(dir.path()).unwrap();
        let name = key("example.invalid", 22, "pin");
        for legacy in ["", "unknown", "server", "linux"] {
            db.put_private(&name, legacy.as_bytes()).unwrap();
            assert_eq!(
                detect(&db, &name, true, async { "ubuntu".into() })
                    .await
                    .unwrap(),
                "ubuntu"
            );
        }
        db.delete_private(&name).unwrap();
        for (files, os) in [(true, ""), (true, "windows"), (false, "windows-server")] {
            assert_eq!(
                detect(&db, &name, files, async { os.into() })
                    .await
                    .unwrap(),
                os
            );
        }
        assert_eq!(
            detect(&db, &name, false, async { panic!("should be cached") })
                .await
                .unwrap(),
            "windows-server"
        );
    }
}
