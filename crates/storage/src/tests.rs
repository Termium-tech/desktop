use super::*;
use std::sync::Barrier;

fn memory() -> Store {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(SCHEMA).unwrap();
    Store {
        db: Mutex::new(db),
        crypto: Crypto::new(crypto::device_key().unwrap()),
        selected_key: Mutex::default(),
    }
}

fn example() -> Host {
    Host {
        id: String::new(),
        label: "Тестовый сервер".into(),
        host: "EXAMPLE.org".into(),
        port: 22,
        username: "test-login".into(),
        group: "Личные".into(),
        tags: "staging, one".into(),
        backspace: "bs".into(),
        favorite: true,
        key_path: Some("~/.ssh/id_ed25519".into()),
        key_id: None,
        has_secret: false,
        embedded_key: false,
        needs_key_selection: false,
    }
}

fn password_host() -> Host {
    Host {
        key_path: None,
        ..example()
    }
}

fn password(store: &Store, host: &Host) -> Zeroizing<String> {
    store.credentials(host, true).unwrap().secret.unwrap()
}

#[test]
fn checked_edits_require_the_current_local_revision() {
    let store = memory();
    let saved = store
        .save_checked(
            password_host(),
            Some("stored-password".into()),
            false,
            false,
            None,
        )
        .unwrap();
    let listed = store.versioned_hosts().unwrap().remove(0);
    assert_eq!(saved.revision, listed.revision);
    let json = serde_json::to_value(&listed).unwrap();
    assert_eq!(json["id"], saved.profile.id);
    assert_eq!(json["revision"], serde_json::json!(saved.revision));
    assert!(!json.to_string().contains("stored-password"));
    assert!(!std::str::from_utf8(&store.export_snapshot().unwrap())
        .unwrap()
        .contains("revision"));
    assert!(store
        .save_checked(saved.profile.clone(), None, true, false, None)
        .is_err());
    assert!(store
        .save_checked(
            password_host(),
            None,
            false,
            false,
            Some(listed.revision.clone())
        )
        .is_err());
    assert!(store.delete_checked(&saved.profile.id, vec![]).is_err());
    let mut edited = listed.profile;
    edited.favorite = !edited.favorite;
    let updated = store
        .save_checked(edited, None, false, false, Some(listed.revision))
        .unwrap();
    assert_ne!(saved.revision, updated.revision);
    assert_eq!(
        password(&store, &updated.profile).as_str(),
        "stored-password"
    );
    assert!(store
        .delete_checked(&updated.profile.id, saved.revision)
        .is_err());
    store
        .delete_checked(&updated.profile.id, updated.revision.clone())
        .unwrap();
    assert!(store
        .delete_checked(&updated.profile.id, updated.revision.clone())
        .is_err());
    assert!(store
        .save_checked(updated.profile, None, false, false, Some(updated.revision))
        .is_err());
    assert!(store.hosts().unwrap().is_empty());
}

#[test]
fn favorite_never_consumes_a_key_selection_or_forgets_a_secret() {
    let store = memory();
    let profile = example();
    let path = profile.key_path.clone().unwrap();
    store.select_key(&path).unwrap();
    let saved = store
        .save_checked(
            profile,
            Some("existing passphrase".into()),
            false,
            false,
            None,
        )
        .unwrap();
    // A chooser was opened and dismissed in another workflow.
    store.select_key(&path).unwrap();
    let new = store
        .set_favorite_checked(&saved.profile.id, false, &saved.revision)
        .unwrap();
    assert!(!new.profile.favorite && new.profile.has_secret);
    assert_eq!(
        password(&store, &new.profile).as_str(),
        "existing passphrase"
    );
    assert!(store
        .set_favorite_checked(&saved.profile.id, true, &saved.revision)
        .is_err());
    assert!(store
        .set_favorite_checked("invalid", true, &new.revision)
        .is_err());
    assert!(store.credentials(&example(), false).is_ok());
}

#[test]
fn sync_or_remembered_password_invalidates_a_pending_edit_and_delete() {
    let store = memory();
    let remote = memory();
    let original = store
        .save_checked(password_host(), None, false, false, None)
        .unwrap();
    let auth = store.credentials(&original.profile, false).unwrap();
    store
        .finish_login(&original.profile, &auth, Some("local"), None, "SHA256:one")
        .unwrap();
    assert!(store
        .delete_checked(&original.profile.id, original.revision)
        .is_err());
    let pending = store.versioned_hosts().unwrap().remove(0);
    let before = store.export_snapshot().unwrap();
    remote
        .import_snapshot(&before, &remote.export_snapshot().unwrap())
        .unwrap();
    remote
        .save_with_secret(pending.profile.clone(), Some("remote".into()), false, false)
        .unwrap();
    let incoming = remote.export_snapshot().unwrap();
    store.import_snapshot(&incoming, &before).unwrap();
    assert!(store
        .save_checked(
            pending.profile.clone(),
            None,
            true,
            false,
            Some(pending.revision.clone())
        )
        .is_err());
    assert!(store
        .delete_checked(&pending.profile.id, pending.revision)
        .is_err());
    assert_eq!(store.export_snapshot().unwrap(), incoming);
    assert_eq!(password(&store, &pending.profile).as_str(), "remote");
}

#[test]
fn competing_edits_can_commit_only_once() {
    let store = memory();
    let saved = store
        .save_checked(password_host(), None, false, false, None)
        .unwrap();
    let barrier = Barrier::new(2);
    let update = |secret: &str| {
        barrier.wait();
        store
            .save_checked(
                saved.profile.clone(),
                Some(secret.into()),
                false,
                false,
                Some(saved.revision.clone()),
            )
            .is_ok()
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(|| update("first"));
        let b = scope.spawn(|| update("second"));
        let a = a.join().unwrap();
        let b = b.join().unwrap();
        assert_ne!(a, b);
        assert_eq!(
            password(&store, &saved.profile).as_str(),
            if a { "first" } else { "second" }
        );
    });
}

#[test]
fn secrets_are_native_only_and_bound_to_the_exact_target() {
    let store = memory();
    let mut profile = password_host();
    profile.has_secret = true;
    profile.embedded_key = true;
    profile.needs_key_selection = true;
    let profile = store.save_with_secret(profile, None, false, false).unwrap();
    assert!(!profile.has_secret && !profile.embedded_key && !profile.needs_key_selection);
    assert!(store.credentials(&profile, true).is_err());
    let mut saved = store
        .save_with_secret(profile, Some("  первая фраза  ".into()), false, false)
        .unwrap();
    assert!(saved.has_secret);
    let json = serde_json::to_string(&store.hosts().unwrap()).unwrap();
    assert!(!json.contains("первая"));
    saved.favorite = false;
    saved.has_secret = false;
    let saved = store.save(saved).unwrap();
    assert!(saved.has_secret);
    assert_eq!(password(&store, &saved).as_str(), "  первая фраза  ");
    for changed in [
        Host {
            id: String::new(),
            ..saved.clone()
        },
        Host {
            id: Uuid::new_v4().to_string(),
            ..saved.clone()
        },
        Host {
            host: "other.example".into(),
            ..saved.clone()
        },
        Host {
            username: "other".into(),
            ..saved.clone()
        },
        Host {
            port: 2222,
            ..saved.clone()
        },
        Host {
            key_path: Some("key".into()),
            ..saved.clone()
        },
        Host {
            embedded_key: true,
            ..saved.clone()
        },
    ] {
        assert!(store.credentials(&changed, true).is_err());
    }
    let moved = store
        .save(Host {
            host: "other.example".into(),
            ..saved
        })
        .unwrap();
    assert!(!moved.has_secret);
    let edit = store
        .save_with_secret(moved, Some("new password".into()), false, false)
        .unwrap();
    let edit = store.save_with_secret(edit, None, true, false).unwrap();
    assert!(!edit.has_secret);
    let edit = store
        .save_with_secret(edit, Some("one more".into()), false, false)
        .unwrap();
    store.delete(&edit.id).unwrap();
    let rows: i64 = store
        .db()
        .unwrap()
        .query_row("SELECT count(*) FROM records", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 0);
}

#[test]
fn pin_and_password_commit_together_only_for_the_expected_revision() {
    let store = memory();
    let saved = store.save(password_host()).unwrap();
    let login = store.credentials(&saved, false).unwrap();
    store
        .finish_login(&saved, &login, Some("one"), None, "SHA256:one")
        .unwrap();
    assert_eq!(password(&store, &saved).as_str(), "one");
    let previous = Some("SHA256:one");
    let login = store.credentials(&saved, false).unwrap();
    // Saving a stale login must also roll back a pending pin replacement.
    store.save(saved.clone()).unwrap();
    assert!(store
        .finish_login(&saved, &login, Some("stale"), previous, "SHA256:two")
        .is_err());
    assert_eq!(
        store
            .fingerprint(&saved.host, saved.port)
            .unwrap()
            .as_deref(),
        previous
    );
    let login = store.credentials(&saved, false).unwrap();
    store
        .finish_login(&saved, &login, Some("two"), previous, "SHA256:two")
        .unwrap();
    let login = store.credentials(&saved, false).unwrap();
    assert!(store
        .finish_login(&saved, &login, Some("race"), previous, "SHA256:three")
        .is_err());
    assert_eq!(
        store
            .fingerprint(&saved.host, saved.port)
            .unwrap()
            .as_deref(),
        Some("SHA256:two")
    );
    assert_eq!(password(&store, &saved).as_str(), "two");
    store.delete(&saved.id).unwrap();
    assert!(store
        .finish_login(
            &saved,
            &login,
            Some("lost"),
            Some("SHA256:two"),
            "SHA256:two"
        )
        .is_err());
    assert!(store.hosts().unwrap().is_empty());
}

#[test]
fn syncing_preserves_device_private_settings_and_trust() {
    let source = memory();
    let target = memory();
    let saved = source
        .save_with_secret(password_host(), Some("portable".into()), false, false)
        .unwrap();
    source.put_private("account", b"do not sync").unwrap();
    source
        .trust(&saved.host, saved.port, "SHA256:remote")
        .unwrap();
    let snapshot = source.export_snapshot().unwrap();
    let plain = std::str::from_utf8(&snapshot).unwrap();
    assert!(!plain.contains("do not sync"));
    assert!(!plain.contains("SHA256:remote"));
    target.put_private("account", b"local only").unwrap();
    target
        .trust(&saved.host, saved.port, "SHA256:local")
        .unwrap();
    let empty = target.export_snapshot().unwrap();
    target.import_snapshot(&snapshot, &empty).unwrap();
    assert_eq!(target.export_snapshot().unwrap(), snapshot);
    assert_eq!(password(&target, &saved).as_str(), "portable");
    assert_eq!(
        target.get_private("account").unwrap().unwrap().as_slice(),
        b"local only"
    );
    assert_eq!(
        target
            .fingerprint(&saved.host, saved.port)
            .unwrap()
            .as_deref(),
        Some("SHA256:local")
    );
    target.delete_private("account").unwrap();
    assert!(target.get_private("account").unwrap().is_none());
    assert!(target.import_snapshot(&empty, &empty).is_err());
    assert_eq!(target.export_snapshot().unwrap(), snapshot);
    target.import_snapshot(&empty, &snapshot).unwrap();
    assert!(target.hosts().unwrap().is_empty());
}

#[test]
fn malformed_or_interrupted_import_cannot_leave_partial_profiles() {
    let store = memory();
    store
        .save_with_secret(password_host(), Some("safe".into()), false, false)
        .unwrap();
    let before = store.export_snapshot().unwrap();
    let original: serde_json::Value = serde_json::from_slice(&before).unwrap();
    let entry = original["hosts"][0].clone();
    for malformed in [
        serde_json::json!({"version":2, "hosts":[]}),
        serde_json::json!({"version":1, "hosts":[], "pins":[]}),
        serde_json::json!({"version":1, "hosts":[entry, entry]}),
        {
            let mut doc = original.clone();
            doc["hosts"][0]["profile"]["id"] = "".into();
            doc
        },
        {
            let mut doc = original.clone();
            doc["hosts"][0]["profile"]["port"] = 0.into();
            doc
        },
        {
            let mut doc = original.clone();
            doc["hosts"][0]["secret"] = serde_json::Value::Null;
            doc
        },
        {
            let mut doc = original.clone();
            doc["hosts"][0]["key"] = "stray key".into();
            doc
        },
    ] {
        assert!(store
            .import_snapshot(&serde_json::to_vec(&malformed).unwrap(), &before)
            .is_err());
    }
    store
        .db()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER broken BEFORE INSERT ON records WHEN NEW.kind = 'secret'
        BEGIN SELECT RAISE(FAIL, 'test'); END;",
        )
        .unwrap();
    assert!(store.import_snapshot(&before, &before).is_err());
    assert_eq!(store.export_snapshot().unwrap(), before);
}

#[test]
fn quick_key_retries_are_bound_to_the_initial_target() {
    let store = memory();
    let host = example();
    assert!(store.credentials(&host, false).is_err());
    store.select_key(host.key_path.as_deref().unwrap()).unwrap();
    assert!(store.credentials(&host, false).is_ok());
    assert!(store.credentials(&host, false).is_ok());
    let changed = Host {
        username: "someone-else".into(),
        ..host
    };
    assert!(store.credentials(&changed, false).is_err());
    assert!(store.hosts().unwrap().is_empty());
}

#[test]
fn file_references_do_not_authorize_another_device_to_read_that_path() {
    let source = memory();
    let target = memory();
    let profile = example();
    let path = profile.key_path.clone().unwrap();
    source.select_key(&path).unwrap();
    let host = source.save(profile).unwrap();
    assert!(!host.needs_key_selection);
    let bytes = source.export_snapshot().unwrap();
    target
        .import_snapshot(&bytes, &target.export_snapshot().unwrap())
        .unwrap();
    let mut imported = target.hosts().unwrap().remove(0);
    assert!(imported.needs_key_selection);
    imported.needs_key_selection = false;
    assert!(target.credentials(&imported, false).is_err());
    assert!(target
        .save_with_secret(imported.clone(), None, false, true)
        .is_err());
    assert!(target.save(imported.clone()).unwrap().needs_key_selection);
    assert_eq!(target.export_snapshot().unwrap(), bytes);
    target.select_key(&path).unwrap();
    let selected = target.save(imported).unwrap();
    assert!(target.credentials(&selected, false).is_ok());
    target.import_snapshot(&bytes, &bytes).unwrap();
    assert!(!target.hosts().unwrap()[0].needs_key_selection);
}

#[test]
fn explicit_openssh_import_works_after_the_original_file_is_gone() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.openssh");
    let key = ssh_key::PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&[24; 32]));
    let encoded = key.to_openssh(ssh_key::LineEnding::LF).unwrap();
    let file = path.to_str().unwrap();
    let profile = Host {
        key_path: Some(file.into()),
        ..example()
    };
    let source = memory();
    let target = memory();
    std::fs::write(&path, "not a key").unwrap();
    source.select_key(file).unwrap();
    assert!(source
        .save_with_secret(profile.clone(), None, false, true)
        .is_err());
    assert!(source.hosts().unwrap().is_empty());
    std::fs::write(&path, encoded.as_bytes()).unwrap();
    let saved = source.save_with_secret(profile, None, false, true).unwrap();
    assert!(saved.key_id.is_some());
    assert!(!saved.embedded_key && saved.key_path.is_none());
    drop(dir);
    let saved = source.save(saved).unwrap();
    let bytes = source.export_snapshot().unwrap();
    target
        .import_snapshot(&bytes, &target.export_snapshot().unwrap())
        .unwrap();
    let key = target.credentials(&saved, false).unwrap().key.unwrap();
    assert_eq!(key.as_str(), encoded.as_str());
    assert!(!serde_json::to_string(&target.hosts().unwrap())
        .unwrap()
        .contains("PRIVATE KEY"));
    target.delete(&saved.id).unwrap();
    assert!(target.credentials(&saved, false).is_err());
}

fn raw_record(store: &Store, id: &str) -> Vec<u8> {
    store
        .db()
        .unwrap()
        .query_row("SELECT body FROM records WHERE id = ?1", [id], |row| {
            row.get(0)
        })
        .unwrap()
}

#[test]
fn profile_round_trip_uses_camel_case_and_rejects_secret_fields() {
    let json = serde_json::to_value(example()).unwrap();
    assert_eq!(json["keyPath"], "~/.ssh/id_ed25519");
    for field in ["password", "privateKey", "passphrase"] {
        let mut bad = json.clone();
        bad[field] = "unexpected".into();
        assert!(serde_json::from_value::<Host>(bad).is_err());
    }
    let store = memory();
    let mut profile = store.save(serde_json::from_value(json).unwrap()).unwrap();
    assert_eq!(Uuid::parse_str(&profile.id).unwrap().get_version_num(), 4);
    assert_eq!(profile.host, "example.org");
    let body = raw_record(&store, &profile.id);
    store.save(profile.clone()).unwrap();
    assert_ne!(&body[..24], &raw_record(&store, &profile.id)[..24]);
    profile.favorite = false;
    profile.label = "  ".into();
    profile.key_path = Some(String::new());
    let edited = store.save(profile).unwrap();
    assert_eq!(edited.label, "example.org");
    assert!(edited.key_path.is_none());
    let hosts = store.hosts().unwrap();
    assert_eq!(hosts.len(), 1);
    assert_eq!(
        serde_json::to_value(&hosts[0]).unwrap(),
        serde_json::to_value(&edited).unwrap()
    );
    store.delete(&edited.id).unwrap();
    assert!(store.hosts().unwrap().is_empty());
}

#[test]
fn invalid_input_is_not_saved() {
    let store = memory();
    for address in [
        "",
        "ssh://example.org",
        "foo:abc@host",
        "host:22",
        "a..b",
        "host\nname",
        "host\r",
    ] {
        assert!(store
            .save(Host {
                host: address.into(),
                ..example()
            })
            .is_err());
    }
    for invalid in [
        Host {
            id: "unknown".into(),
            ..example()
        },
        Host {
            port: 0,
            ..example()
        },
        Host {
            username: "  ".into(),
            ..example()
        },
        Host {
            username: "user:password".into(),
            ..example()
        },
        Host {
            label: "x".repeat(513),
            ..example()
        },
        Host {
            group: "a\0b".into(),
            ..example()
        },
        Host {
            key_path: Some("-----BEGIN OPENSSH PRIVATE KEY-----".into()),
            ..example()
        },
    ] {
        assert!(store.save(invalid).is_err());
    }
    assert!(store.hosts().unwrap().is_empty());
    assert!(store.trust("host", 22, "").is_err());
    assert!(store.trust("host", 0, "SHA256:test").is_err());
}

#[test]
fn trust_is_per_endpoint_and_survives_deleting_the_profile() {
    let store = memory();
    let host = store.save(example()).unwrap();
    store.trust("EXAMPLE.ORG", 22, "SHA256:a").unwrap();
    store.trust("example.org", 22, "SHA256:a").unwrap();
    assert!(store.trust("example.org", 22, "SHA256:b").is_err());
    assert!(store.fingerprint("example.org", 2222).unwrap().is_none());
    store.delete(&host.id).unwrap();
    assert_eq!(
        store.fingerprint("example.org", 22).unwrap().as_deref(),
        Some("SHA256:a")
    );
    assert!(store.trust("example.org", 22, "SHA256:b").is_err());
    store.trust("[2001:db8::1]", 22, "SHA256:v6").unwrap();
    assert!(store
        .trust("2001:DB8:0:0:0:0:0:1", 22, "SHA256:other")
        .is_err());
}

#[test]
fn two_concurrent_first_connections_cannot_replace_each_others_pin() {
    let store = memory();
    let barrier = Barrier::new(2);
    let attempt = |value| {
        barrier.wait();
        store.trust("host", 22, value).is_ok()
    };
    std::thread::scope(|scope| {
        let a = scope.spawn(|| attempt("SHA256:a"));
        let b = scope.spawn(|| attempt("SHA256:b"));
        assert_ne!(a.join().unwrap(), b.join().unwrap());
    });
}

#[test]
fn modified_or_misplaced_records_fail_authentication() {
    let store = memory();
    let a = store.save(example()).unwrap();
    let b = store.save(example()).unwrap();
    let body = raw_record(&store, &a.id);
    store
        .db()
        .unwrap()
        .execute(
            "UPDATE records SET body = ?1 WHERE id = ?2",
            params![body, b.id],
        )
        .unwrap();
    assert!(store.hosts().is_err());
    store.trust("host", 22, "SHA256:original").unwrap();
    let id = store.pin_id("host", 22).unwrap();
    let mut modified = raw_record(&store, &id);
    modified[24] ^= 1;
    for invalid in [modified, vec![1, 2, 3], body] {
        store
            .db()
            .unwrap()
            .execute(
                "UPDATE records SET body = ?1 WHERE id = ?2",
                params![invalid, id],
            )
            .unwrap();
        assert!(store.fingerprint("host", 22).is_err());
        assert!(store.trust("host", 22, "SHA256:replacement").is_err());
    }
}

#[test]
fn installations_have_independent_lookup_and_record_keys() {
    let first = memory();
    let other = memory();
    let a = first.pin_id("example.org", 22).unwrap();
    let b = other.pin_id("example.org", 22).unwrap();
    assert_ne!(a, b);
    first.trust("example.org", 22, "SHA256:test").unwrap();
    let record = raw_record(&first, &a);
    assert!(other.crypto.open(&format!("v1/pin/{a}"), &record).is_err());
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
fn unexpected_schema_is_rejected_without_overwriting_existing_data() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sheluno.sqlite3");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);")
        .unwrap();
    for version in [0, 1, 2] {
        db.pragma_update(None, "user_version", version).unwrap();
        let before = std::fs::read(&path).unwrap();
        assert!(Store::open(dir.path()).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }
}

#[cfg(any(windows, target_os = "macos"))]
#[test]
#[cfg_attr(target_os = "macos", ignore = "requires an unlocked user Keychain")]
fn os_key_reopens_database_and_key_loss_does_not_reset_it() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("sheluno.sqlite3");
    let store = Store::open(dir.path()).unwrap();
    let passphrase = "opaque-test-passphrase";
    let profile = example();
    store
        .select_key(profile.key_path.as_deref().unwrap())
        .unwrap();
    let profile = store
        .save_with_secret(profile, Some(passphrase.into()), false, false)
        .unwrap();
    store
        .put_private("account", b"private-account-token")
        .unwrap();
    let pin = "SHA256:original-fingerprint";
    store.trust(&profile.host, 22, pin).unwrap();
    drop(store);
    let bytes = std::fs::read(path).unwrap();
    for secret in [
        profile.label.as_str(),
        &profile.host,
        &profile.username,
        &profile.group,
        profile.key_path.as_deref().unwrap(),
        passphrase,
        "private-account-token",
        pin,
    ] {
        assert!(!bytes
            .windows(secret.len())
            .any(|window| window == secret.as_bytes()));
    }
    let store = Store::open(dir.path()).unwrap();
    assert_eq!(store.hosts().unwrap()[0].id, profile.id);
    assert_eq!(password(&store, &profile).as_str(), passphrase);
    assert_eq!(
        store.get_private("account").unwrap().unwrap().as_slice(),
        b"private-account-token"
    );
    assert_eq!(
        store.fingerprint(&profile.host, 22).unwrap().as_deref(),
        Some(pin)
    );
    #[cfg(target_os = "macos")]
    {
        let account: Vec<u8> = store
            .db()
            .unwrap()
            .query_row("SELECT key_ref FROM installation", [], |row| row.get(0))
            .unwrap();
        security_framework::passwords::delete_generic_password(
            "sheluno.local-storage.v1",
            std::str::from_utf8(&account).unwrap(),
        )
        .unwrap();
    }
    #[cfg(windows)]
    store
        .db()
        .unwrap()
        .execute("UPDATE installation SET key_ref = X'00'", [])
        .unwrap();
    drop(store);
    assert!(Store::open(dir.path()).is_err());
    assert!(Store::open(dir.path()).is_err());
}

#[cfg(not(any(windows, target_os = "macos")))]
#[test]
fn unsupported_platform_creates_no_files() {
    let dir = tempfile::tempdir().unwrap();
    assert!(Store::open(dir.path()).is_err());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}

#[test]
fn reusable_key_survives_sync_rename_and_host_deletion() {
    let source = memory();
    let dest = memory();
    let key_id = source.add_key("Svatix", None).unwrap();
    let identity = source.keys().unwrap().remove(0);
    assert_eq!(identity.name, "Svatix");
    assert_eq!(identity.algorithm, "ssh-ed25519");
    assert!(identity.fingerprint.starts_with("SHA256:"));
    assert!(identity.public_key.starts_with("ssh-ed25519 "));
    assert!(!identity.encrypted);
    assert!(!serde_json::to_string(&identity)
        .unwrap()
        .contains("PRIVATE KEY"));
    assert!(!String::from_utf8_lossy(&raw_record(&source, &key_id)).contains("Svatix"));
    let quick = Host {
        key_id: Some(key_id.clone()),
        ..password_host()
    };
    let first = source
        .save_with_secret(quick.clone(), Some("key-unlock".into()), false, false)
        .unwrap();
    let second = source
        .save(Host {
            host: "second.invalid".into(),
            ..quick.clone()
        })
        .unwrap();
    let private = source.credentials(&quick, false).unwrap().key.unwrap();
    for host in [&first, &second] {
        assert!(
            source
                .credentials(host, false)
                .unwrap()
                .key
                .unwrap()
                .as_str()
                == private.as_str()
        );
        assert!(host.key_path.is_none() && !host.embedded_key);
    }
    assert!(source
        .credentials(
            &Host {
                key_id: None,
                ..first.clone()
            },
            false
        )
        .is_err());
    assert!(source
        .credentials(
            &Host {
                key_path: Some("other".into()),
                ..quick.clone()
            },
            false
        )
        .is_err());
    assert!(source.delete_key(&key_id, &identity.revision).is_err());
    source
        .rename_key(&key_id, "Рабочий", &identity.revision)
        .unwrap();
    assert!(source
        .rename_key(&key_id, "Устаревший", &identity.revision)
        .is_err());
    let bytes = source.export_snapshot().unwrap();
    let snapshot: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(snapshot["version"], 2);
    assert_eq!(snapshot["keys"].as_array().unwrap().len(), 1);
    assert!(snapshot["hosts"]
        .as_array()
        .unwrap()
        .iter()
        .all(|h| h["key"].is_null() && h["profile"]["keyId"] == key_id));
    dest.import_snapshot(&bytes, &dest.export_snapshot().unwrap())
        .unwrap();
    assert_eq!(dest.keys().unwrap()[0].name, "Рабочий");
    assert_eq!(dest.export_snapshot().unwrap(), bytes);
    assert!(
        dest.credentials(&second, false)
            .unwrap()
            .key
            .unwrap()
            .as_str()
            == private.as_str()
    );
    assert_eq!(password(&dest, &first).as_str(), "key-unlock");
    let received = dest.keys().unwrap().remove(0);
    dest.delete(&first.id).unwrap();
    assert!(dest.delete_key(&key_id, &received.revision).is_err());
    dest.delete(&second.id).unwrap();
    assert_eq!(dest.keys().unwrap().len(), 1);
    let only_key = dest.export_snapshot().unwrap();
    source.import_snapshot(&only_key, &bytes).unwrap();
    assert!(source.hosts().unwrap().is_empty());
    assert_eq!(source.keys().unwrap()[0].fingerprint, identity.fingerprint);
    dest.delete_key(&key_id, &received.revision).unwrap();
    assert!(dest.keys().unwrap().is_empty());
    assert!(dest.credentials(&quick, false).is_err());
    assert!(dest.save(quick).is_err());
}

#[test]
fn imports_need_a_local_grant_and_never_serialize_paths_or_private_text_to_the_renderer() {
    let db = memory();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("not-for-cloud.key");
    let path = file.to_str().unwrap();
    let key = ssh_key::PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&[34; 32]));
    let encoded = key.to_openssh(ssh_key::LineEnding::LF).unwrap();
    std::fs::write(path, encoded.as_str()).unwrap();
    assert!(db.add_key("Key", Some(path)).is_err());
    db.select_key(path).unwrap();
    assert!(db.add_key(" ", Some(path)).is_err());
    let id = db.add_key("Svatix", Some(path)).unwrap();
    db.select_key(path).unwrap();
    assert!(db.add_key("Duplicate", Some(path)).is_err());
    assert!(db.add_key("svatix", None).is_err());
    drop(dir);
    let quick = Host {
        key_id: Some(id),
        ..password_host()
    };
    assert!(db.credentials(&quick, false).unwrap().key.unwrap().as_str() == encoded.as_str());
    let ipc = serde_json::to_string(&db.keys().unwrap()).unwrap();
    assert!(!ipc.contains("PRIVATE KEY") && !ipc.contains("not-for-cloud.key"));
    assert!(!String::from_utf8_lossy(&db.export_snapshot().unwrap()).contains("not-for-cloud.key"));
}

#[test]
fn corrupt_or_dangling_key_references_do_not_replace_the_vault() {
    let db = memory();
    let id = db.add_key("Linked", None).unwrap();
    let host = db
        .save(Host {
            key_id: Some(id.clone()),
            ..password_host()
        })
        .unwrap();
    let before = db.export_snapshot().unwrap();
    for invalid in 0..5 {
        let mut data: serde_json::Value = serde_json::from_slice(&before).unwrap();
        match invalid {
            0 => data["hosts"][0]["profile"]["keyId"] = Uuid::new_v4().to_string().into(),
            1 => data["keys"][0]["encoded"] = "bad input".into(),
            2 => data["hosts"][0]["profile"]["keyPath"] = "untrusted".into(),
            3 => {
                let duplicate = data["keys"][0].clone();
                data["keys"].as_array_mut().unwrap().push(duplicate);
            }
            _ => data["version"] = 1.into(),
        }
        assert!(db
            .import_snapshot(&serde_json::to_vec(&data).unwrap(), &before)
            .is_err());
        assert_eq!(db.export_snapshot().unwrap(), before);
    }
    let fresh = db.add_key("New", None).unwrap();
    assert!(db.import_snapshot(&before, &before).is_err());
    let changed = db
        .save(Host {
            key_id: Some(fresh),
            ..host.clone()
        })
        .unwrap();
    assert!(db.credentials(&host, false).is_err());
    assert!(db.credentials(&changed, false).is_ok());
}

#[test]
fn old_embedded_copies_migrate_once_without_reading_local_paths_or_losing_secrets() {
    let db = memory();
    let key = ssh_key::PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&[22; 32]));
    let encoded = key.to_openssh(ssh_key::LineEnding::LF).unwrap();
    let legacy = Host {
        embedded_key: true,
        has_secret: true,
        ..example()
    }
    .normalize()
    .unwrap();
    let second = Host {
        id: Uuid::new_v4().to_string(),
        host: "second.invalid".into(),
        ..legacy.clone()
    };
    {
        let tx = db.db().unwrap();
        for host in [&legacy, &second] {
            db.write_profile(&tx, host).unwrap();
            db.write_credential(&tx, "key", host, &encoded).unwrap();
            db.write_credential(&tx, "secret", host, "fixture-passphrase")
                .unwrap();
        }
    }
    let v1 = db.export_snapshot().unwrap();
    let restored = memory();
    restored
        .import_snapshot(&v1, &restored.export_snapshot().unwrap())
        .unwrap();
    db.upgrade_embedded().unwrap();
    db.upgrade_embedded().unwrap();
    assert_eq!(
        db.export_snapshot().unwrap(),
        restored.export_snapshot().unwrap()
    );
    assert_eq!(db.keys().unwrap().len(), 1);
    for host in db.hosts().unwrap() {
        assert!(host.key_id.is_some() && host.key_path.is_none() && !host.embedded_key);
        assert!(db.credentials(&host, true).unwrap().key.unwrap().as_str() == encoded.as_str());
        assert_eq!(password(&db, &host).as_str(), "fixture-passphrase");
    }
}

fn read_export(path: &std::path::Path) -> ssh_key::PrivateKey {
    let encoded = Zeroizing::new(std::fs::read(path).unwrap());
    ssh_key::PrivateKey::from_openssh(encoded.as_slice()).unwrap()
}

#[test]
fn export_is_explicit_private_and_never_replaces_files() {
    let db = memory();
    let dir = tempfile::tempdir().unwrap();
    let id = db.add_key("Svatix/../export.pub", None).unwrap();
    let key = db.keys().unwrap().remove(0);
    assert!(!db.key_protected(&id).unwrap());
    let filename = db.key_export_name(&id, &key.revision).unwrap();
    assert!(filename.starts_with("termium-") && !filename.contains(['/', '\\', '.']));
    let file = dir.path().join("новый ключ");
    for bad in ["id_ed25519.PUB", "authorized_keys"] {
        let path = dir.path().join(bad);
        assert!(db
            .export_private_key(&id, &key.revision, ExportMode::Plain, &path)
            .is_err());
        assert!(!path.exists());
    }
    assert!(db
        .export_private_key(&id, &[], ExportMode::Plain, &file)
        .is_err());
    assert!(db
        .export_private_key(&id, &key.revision, ExportMode::Preserve, &file)
        .is_err());
    assert!(!file.exists());
    db.export_private_key(&id, &key.revision, ExportMode::Plain, &file)
        .unwrap();
    let copy = read_export(&file);
    assert!(!copy.is_encrypted());
    assert_eq!(copy.public_key().to_openssh().unwrap(), key.public_key);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o077,
            0
        );
    }
    std::fs::write(&file, b"another file").unwrap();
    assert!(db
        .export_private_key(&id, &key.revision, ExportMode::Plain, &file)
        .is_err());
    assert_eq!(std::fs::read(&file).unwrap(), b"another file");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    db.rename_key(&id, "Latest", &key.revision).unwrap();
    assert!(db
        .export_private_key(
            &id,
            &key.revision,
            ExportMode::Plain,
            &dir.path().join("stale")
        )
        .is_err());
}

#[test]
fn protecting_an_export_preserves_the_original_and_pins_the_reviewed_file() {
    let db = memory();
    let dir = tempfile::tempdir().unwrap();
    let id = db.add_key("Origin", None).unwrap();
    let before = db.export_snapshot().unwrap();
    let info = db.keys().unwrap().remove(0);
    let path = dir.path().join("protected");
    let phrase = "  archive phrase  ";
    db.export_private_key(
        &id,
        &info.revision,
        ExportMode::Protect {
            passphrase: Zeroizing::new(phrase.to_owned()),
        },
        &path,
    )
    .unwrap();
    assert!(before.as_slice() == db.export_snapshot().unwrap().as_slice());
    let copy = read_export(&path);
    assert!(copy.is_encrypted());
    let unprotected = copy.decrypt(phrase).unwrap();
    assert_eq!(
        unprotected.public_key().to_openssh().unwrap(),
        info.public_key
    );
    let target = memory();
    let file = path.to_str().unwrap();
    assert!(target.preview_picked_key(file).is_err());
    target.select_key(file).unwrap();
    let preview = target.preview_picked_key(file).unwrap();
    assert!(preview.encrypted);
    assert_eq!(preview.fingerprint, info.fingerprint);
    assert!(!serde_json::to_string(&preview)
        .unwrap()
        .contains("PRIVATE KEY"));
    std::fs::write(
        file,
        unprotected
            .to_openssh(ssh_key::LineEnding::LF)
            .unwrap()
            .as_bytes(),
    )
    .unwrap();
    let add = |pw: Option<&str>| {
        target.add_key_with_passphrase("Imported", Some(file), Some(&preview.fingerprint), pw)
    };
    assert!(add(None).is_err());
    assert!(target.keys().unwrap().is_empty());
    target.select_key(file).unwrap();
    let fresh = target.preview_picked_key(file).unwrap();
    assert!(!fresh.encrypted);
    let imported = add(Some("local phrase")).unwrap();
    assert!(target.key_protected(&imported).unwrap());
    assert!(!read_export(&path).is_encrypted());
    assert_eq!(target.keys().unwrap()[0].fingerprint, info.fingerprint);
}

#[test]
fn changes_only_the_passphrase_and_invalidates_all_linked_login_revisions() {
    let db = memory();
    let id = db.add_key("Linked", None).unwrap();
    let original = db.keys().unwrap().remove(0);
    let profile = Host {
        key_id: Some(id.clone()),
        ..password_host()
    };
    let first = db.save(profile.clone()).unwrap();
    let second = db
        .save(Host {
            host: "peer.example".into(),
            ..profile
        })
        .unwrap();
    let other = db
        .save_with_secret(
            password_host(),
            Some("standalone-password".to_owned()),
            false,
            false,
        )
        .unwrap();
    let in_flight = db.credentials(&first, false).unwrap();
    for invalid in ["", "  ", "abc\nsecond", "bad\0value"] {
        assert!(db
            .change_key_passphrase(&id, &original.revision, None, invalid)
            .is_err());
    }
    let old = "test old passphrase";
    let new = "следующая фраза 🔑";
    db.change_key_passphrase(&id, &original.revision, None, old)
        .unwrap();
    assert!(db
        .finish_login(&first, &in_flight, Some("race"), None, "test-pin")
        .is_err());
    assert!(db.fingerprint(&first.host, first.port).unwrap().is_none());
    let protected = db.keys().unwrap().remove(0);
    assert!(protected.encrypted && db.key_protected(&id).unwrap());
    assert_ne!(original.revision, protected.revision);
    assert_eq!(original.fingerprint, protected.fingerprint);
    assert_eq!(original.public_key, protected.public_key);
    assert!(db
        .change_key_passphrase(&id, &original.revision, None, "stale")
        .is_err());
    let stored = db
        .save_with_secret(first, Some(old.to_owned()), false, false)
        .unwrap();
    let pending = db.credentials(&second, false).unwrap();
    let baseline = db.export_snapshot().unwrap();
    assert!(db
        .change_key_passphrase(&id, &protected.revision, None, new)
        .is_err());
    assert!(db
        .change_key_passphrase(&id, &protected.revision, Some("incorrect"), new)
        .is_err());
    assert!(db.export_snapshot().unwrap().as_slice() == baseline.as_slice());
    assert_eq!(password(&db, &stored).as_str(), old);
    db.change_key_passphrase(&id, &protected.revision, Some(old), new)
        .unwrap();
    let updated = db.keys().unwrap().remove(0);
    assert_eq!(updated.fingerprint, original.fingerprint);
    assert_eq!(updated.id, original.id);
    assert!(db.credentials(&stored, true).is_err());
    assert!(db
        .finish_login(&second, &pending, Some(old), None, "test-pin")
        .is_err());
    assert_eq!(password(&db, &other).as_str(), "standalone-password");
    let after = db.export_snapshot().unwrap();
    for secret in [old, new] {
        assert!(!std::str::from_utf8(&after).unwrap().contains(secret));
    }
    let device = memory();
    device
        .import_snapshot(&after, &device.export_snapshot().unwrap())
        .unwrap();
    let linked: Vec<_> = device
        .hosts()
        .unwrap()
        .into_iter()
        .filter(|h| h.key_id.as_deref() == Some(&id))
        .collect();
    assert_eq!(linked.len(), 2);
    assert!(linked.iter().all(|h| !h.has_secret));
    let material = device.credentials(&linked[0], false).unwrap().key.unwrap();
    let loaded = ssh_key::PrivateKey::from_openssh(material.as_str()).unwrap();
    assert!(loaded.decrypt(old).is_err());
    assert_eq!(
        loaded
            .decrypt(new)
            .unwrap()
            .public_key()
            .to_openssh()
            .unwrap(),
        original.public_key
    );
}

#[test]
#[ignore = "requires the local OpenSSH ssh-keygen utility"]
fn protected_key_export_works_with_openssh_tools() {
    let db = memory();
    const FIXTURE: &str = "only-for-this-ephemeral-key";
    let id = db
        .add_key_with_passphrase("Sample", None, None, Some(FIXTURE))
        .unwrap();
    let info = db.keys().unwrap().remove(0);
    assert!(info.encrypted);
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("id_ed25519");
    assert!(db
        .export_private_key(&id, &info.revision, ExportMode::Plain, &file)
        .is_err());
    assert!(!file.exists());
    db.export_private_key(&id, &info.revision, ExportMode::Preserve, &file)
        .unwrap();
    assert!(read_export(&file).is_encrypted());
    #[cfg(windows)]
    {
        let script = r#"
            $ErrorActionPreference = 'Stop'
            $acl = [System.IO.File]::GetAccessControl($env:TERMIUM_FIXTURE_FILE)
            $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
            $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            if (!$acl.AreAccessRulesProtected) { exit 11 }
            if ($rules.Count -ne 1) { exit 12 }
            if ($rules[0].IdentityReference.Value -ne $sid.Value) { exit 13 }
            if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { exit 14 }
        "#;
        let result = std::process::Command::new("powershell.exe")
            .args(["-NonInteractive", "-NoProfile", "-Command", script])
            .env("TERMIUM_FIXTURE_FILE", &file)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "owner ACL check failed {:?} {}",
            result.status.code(),
            String::from_utf8_lossy(&result.stderr)
        );
    }
    let public = std::process::Command::new("ssh-keygen")
        .args(["-y", "-P", FIXTURE, "-f"])
        .arg(&file)
        .output()
        .unwrap();
    assert!(
        public.status.success(),
        "ssh-keygen rejected the exported private key"
    );
    assert_eq!(
        std::str::from_utf8(&public.stdout).unwrap().trim(),
        info.public_key
    );
    let restored = memory();
    let path = file.to_str().unwrap();
    restored.select_key(path).unwrap();
    let preview = restored.preview_picked_key(path).unwrap();
    assert!(preview.encrypted);
    let new = restored
        .add_key_with_passphrase("Restored", Some(path), Some(&preview.fingerprint), None)
        .unwrap();
    assert!(restored.key_protected(&new).unwrap());
    let check = restored.keys().unwrap().remove(0);
    let again = dir.path().join("again");
    restored
        .export_private_key(&new, &check.revision, ExportMode::Preserve, &again)
        .unwrap();
    assert!(std::fs::read(again).unwrap() == std::fs::read(file).unwrap());
}
