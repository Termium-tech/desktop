//! Run with cargo test -p termium restored_identity_two_servers -- --ignored.
//! Two disposable SSH servers only listen on the local loopback interface.
use super::*;
use std::process::Command;
use termium_storage::Store;
use tokio::time::{sleep, timeout};

const INIT: &str = r#"
apk add --no-cache openssh
adduser -D -s /bin/sh tester
passwd -d tester
mkdir -p /run/sshd /home/tester/.ssh
printf '%s\n' "$TEST_PUBLIC_KEY" > /home/tester/.ssh/authorized_keys
chown -R tester:tester /home/tester/.ssh
chmod 700 /home/tester/.ssh
ssh-keygen -q -t ed25519 -N '' -f /tmp/host
cat >/tmp/config <<EOF
HostKey /tmp/host
PermitRootLogin no
AllowUsers tester
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
Subsystem sftp internal-sftp
EOF
exec /usr/sbin/sshd -D -e -f /tmp/config
"#;
struct Fixture(String);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = Command::new("docker").args(["rm", "-f", &self.0]).output();
    }
}

fn docker(args: &[&str]) -> String {
    let output = Command::new("docker").args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn start(public: &str) -> (Fixture, u16) {
    let container = Fixture(docker(&[
        "run",
        "--rm",
        "-d",
        "-p",
        "127.0.0.1::22",
        "-e",
        &format!("TEST_PUBLIC_KEY={public}"),
        "alpine:3.22",
        "sh",
        "-ec",
        INIT,
    ]));
    let port = docker(&["port", &container.0, "22/tcp"])
        .strip_prefix("127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    (container, port)
}

async fn pin(server: &Fixture, port: u16) -> String {
    let value = timeout(Duration::from_secs(120), async {
        loop {
            if let Ok(pin) = termium_ssh::probe("127.0.0.1", port).await {
                break pin;
            }
            assert_eq!(
                docker(&["inspect", "--format", "{{.State.Running}}", &server.0]),
                "true"
            );
            sleep(Duration::from_secs(1)).await;
        }
    })
    .await
    .unwrap();
    let actual = docker(&["exec", &server.0, "ssh-keygen", "-lf", "/tmp/host.pub"]);
    assert_eq!(actual.split_whitespace().nth(1), Some(value.as_str()));
    value
}

#[tokio::test]
#[ignore = "uses disposable Docker OpenSSH servers, no real account"]
async fn restored_identity_two_servers_and_independent_tabs() {
    check_tabs(KeyOrigin::Plain).await;
}

#[tokio::test]
#[ignore = "uses disposable Docker OpenSSH servers, no real account"]
async fn restored_identity_two_servers_imported_with_passphrase() {
    check_tabs(KeyOrigin::Imported).await;
}

#[tokio::test]
#[ignore = "uses disposable Docker OpenSSH servers, no real account"]
async fn restored_identity_two_servers_after_export_and_passphrase_change() {
    check_tabs(KeyOrigin::Reprotected).await;
}

enum KeyOrigin {
    Plain,
    Imported,
    Reprotected,
}

async fn check_tabs(origin: KeyOrigin) {
    let dir_a = tempfile::tempdir().unwrap();
    let dir_b = tempfile::tempdir().unwrap();
    let first = Store::open(dir_a.path()).unwrap();
    let second = Store::open(dir_b.path()).unwrap();
    const PHRASE: &str = "test key fixture";
    let protected = !matches!(origin, KeyOrigin::Plain);
    let key_id = if matches!(origin, KeyOrigin::Reprotected) {
        let export_dir = tempfile::tempdir().unwrap();
        let source = Store::open(export_dir.path()).unwrap();
        let path = export_dir.path().join("exported");
        let original = source
            .add_key_with_passphrase("Test", None, None, Some("original phrase"))
            .unwrap();
        let info = source.keys().unwrap().remove(0);
        source
            .export_private_key(
                &original,
                &info.revision,
                termium_storage::ExportMode::Preserve,
                &path,
            )
            .unwrap();
        let file = path.to_str().unwrap();
        first.select_key(file).unwrap();
        let preview = first.preview_picked_key(file).unwrap();
        let id = first
            .add_key_with_passphrase("Svatix", Some(file), Some(&preview.fingerprint), None)
            .unwrap();
        std::fs::remove_file(path).unwrap();
        let imported = first.keys().unwrap().remove(0);
        first
            .change_key_passphrase(&id, &imported.revision, Some("original phrase"), PHRASE)
            .unwrap();
        assert_eq!(first.keys().unwrap()[0].public_key, info.public_key);
        id
    } else if protected {
        let file = dir_a.path().join("id_ed25519");
        let path = file.to_str().unwrap();
        let mut seed = Zeroizing::new([0u8; 32]);
        getrandom::fill(seed.as_mut()).unwrap();
        let key = ssh_key::PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&seed));
        let encrypted = key
            .encrypt_with(
                ssh_key::Cipher::Aes256Ctr,
                ssh_key::Kdf::Bcrypt {
                    salt: Uuid::new_v4().as_bytes().to_vec(),
                    rounds: 32,
                },
                154,
                PHRASE,
            )
            .unwrap();
        std::fs::write(
            &file,
            encrypted
                .to_openssh(ssh_key::LineEnding::LF)
                .unwrap()
                .as_bytes(),
        )
        .unwrap();
        first.select_key(path).unwrap();
        let id = first.add_key("Svatix", Some(path)).unwrap();
        std::fs::remove_file(file).unwrap();
        id
    } else {
        first.add_key("Svatix", None).unwrap()
    };
    let public = first.keys().unwrap().remove(0).public_key;
    let servers = [start(&public), start(&public)];
    for (i, (_, port)) in servers.iter().enumerate() {
        let mut profile: Host = serde_json::from_value(serde_json::json!({
            "id": "", "label": format!("Fixture {i}"), "host": "127.0.0.1",
            "port": port, "username": "tester", "group": "", "favorite": false, "keyPath": null
        }))
        .unwrap();
        if i == 0 {
            // Profile created before library keys/automatic detection existed.
            profile = first.save(profile).unwrap();
        }
        profile.key_id = Some(key_id.clone());
        first
            .save_with_secret(
                profile,
                (protected && i == 0).then(|| PHRASE.to_owned()),
                false,
                false,
            )
            .unwrap();
    }
    std::thread::scope(|s| {
        s.spawn(|| crate::cloud::fixture::round_trip(&first, &second, false))
            .join()
            .unwrap()
    });
    assert_eq!(second.keys().unwrap().len(), 1);
    assert_eq!(second.keys().unwrap()[0].encrypted, protected);
    let sessions = Sessions::default();
    for (i, ((server, port), profile)) in servers.iter().zip(second.hosts().unwrap()).enumerate() {
        assert_eq!(*port, profile.port);
        let pin = pin(server, *port).await;
        assert!(second.fingerprint(&profile.host, *port).unwrap().is_none());
        let mut creds = second.credentials(&profile, profile.has_secret).unwrap();
        let supplied = Zeroizing::new(if protected && i == 1 {
            PHRASE.to_owned()
        } else {
            String::new()
        });
        let auth = authentication(&profile, &mut creds, &supplied).unwrap();
        let ssh = termium_ssh::connect(&profile.host, *port, &profile.username, auth, &pin)
            .await
            .unwrap();
        second
            .finish_login(&profile, &creds, None, None, &pin)
            .unwrap();
        let key = crate::systems::key(&profile.host, *port, &pin);
        let system = crate::systems::at_login(&second, &key, &ssh, i == 1).await;
        assert_eq!(system, "alpine");
        assert_eq!(
            crate::systems::known(&second).unwrap()[&profile.id],
            "alpine"
        );
        let primary = {
            let mut active = sessions.active.lock().await;
            Sessions::register(&mut active, None, Some((Arc::new(ssh), key)), None)
        };
        let origin = sessions.get(&primary).await.unwrap();
        let transport = origin.connection.as_ref().unwrap();
        let started = if i == 0 {
            let pty = transport.shell(80, 24).await.unwrap();
            *origin.input.lock().await = Some(pty.input.clone());
            Some(pty)
        } else {
            assert_eq!(transport.list_folder(".").await.unwrap().0, "/home/tester");
            None
        };
        let companion = sessions.companion(&primary, None).await.unwrap();
        assert_ne!(primary, companion);
        let (shell_id, files_id) = if i == 0 {
            (&primary, &companion)
        } else {
            (&companion, &primary)
        };
        let shell = sessions.get(shell_id).await.unwrap();
        let files = sessions.get(files_id).await.unwrap();
        let remote = files.connection.as_ref().unwrap();
        assert!(Arc::ptr_eq(shell.connection.as_ref().unwrap(), remote));
        let mut pty = match started {
            Some(pty) => pty,
            None => remote.shell(80, 24).await.unwrap(),
        };
        *shell.input.lock().await = Some(pty.input.clone());
        assert_eq!(remote.list_folder(".").await.unwrap().0, "/home/tester");
        sessions.close(&primary).await;
        assert!(sessions.get(&primary).await.is_err());
        assert!(sessions.companion(&primary, None).await.is_err());
        assert!(!remote.is_closed());
        if i == 0 {
            assert_eq!(remote.list_folder("/etc").await.unwrap().0, "/etc");
        } else {
            send(
                &sessions,
                shell_id,
                ShellInput::Data(b"printf 'termium-%s\\n' alive\r".to_vec()),
            )
            .await
            .unwrap();
            timeout(Duration::from_secs(5), async {
                let mut output = Vec::new();
                while let Some(bytes) = pty.output.recv().await {
                    output.extend(bytes);
                    if String::from_utf8_lossy(&output).contains("termium-alive") {
                        return;
                    }
                }
                panic!("terminal channel closed with SFTP");
            })
            .await
            .unwrap();
        }
        sessions.close(&companion).await;
        assert!(sessions.active.lock().await.is_empty());
        timeout(Duration::from_secs(4), async {
            while !remote.is_closed() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
    drop(second);
    let reopened = Store::open(dir_b.path()).unwrap();
    assert_eq!(crate::systems::known(&reopened).unwrap().len(), 2);
}

#[tokio::test]
#[ignore = "uses a disposable Docker OpenSSH server on localhost"]
async fn file_tab_observes_transport_loss_but_not_shell_exit() {
    let (server, files) = disposable_sftp().await;
    let sessions = Sessions::default();
    sessions
        .active
        .lock()
        .await
        .insert("files".into(), files.clone());
    let ssh = files.connection.as_ref().unwrap();
    let other_id = sessions.companion("files", None).await.unwrap();
    let other = sessions.get(&other_id).await.unwrap();
    let observer = tokio::spawn(async move { other.transport_ended().await });
    let mut terminal = ssh.shell(80, 24).await.unwrap();
    terminal
        .input
        .send(ShellInput::Data(b"exit\r".to_vec()))
        .await
        .unwrap();
    timeout(Duration::from_secs(5), async {
        while terminal.output.recv().await.is_some() {}
    })
    .await
    .expect("expected shell EOF");
    assert_eq!(ssh.list_folder(".").await.unwrap().0, "/home/tester");
    assert!(!observer.is_finished());
    sessions.close(&other_id).await;
    assert!(!timeout(Duration::from_secs(1), observer)
        .await
        .unwrap()
        .unwrap()
        .unwrap());
    assert!(!ssh.is_closed());
    let watch = files.clone();
    let lost = tokio::spawn(async move { watch.transport_ended().await });
    tokio::task::yield_now().await;
    assert!(!lost.is_finished());
    drop(server);
    assert!(timeout(Duration::from_secs(10), lost)
        .await
        .unwrap()
        .unwrap()
        .unwrap());
    // A renderer subscribing just after an abrupt disconnect also sees EOF.
    assert!(timeout(Duration::from_secs(1), files.transport_ended())
        .await
        .unwrap()
        .unwrap());
    sessions.close("files").await;
}

pub(crate) async fn disposable_sftp() -> (impl Drop, Arc<Session>) {
    let mut seed = [0; 32];
    getrandom::fill(&mut seed).unwrap();
    let key = ssh_key::PrivateKey::from(ssh_key::private::Ed25519Keypair::from_seed(&seed));
    let (server, port) = start(&key.public_key().to_openssh().unwrap());
    let fingerprint = pin(&server, port).await;
    let auth = Auth::EmbeddedKey {
        encoded: key.to_openssh(ssh_key::LineEnding::LF).unwrap(),
        passphrase: None,
    };
    let ssh = termium_ssh::connect("127.0.0.1", port, "tester", auth, &fingerprint)
        .await
        .unwrap();
    let mut active = HashMap::new();
    let id = Sessions::register(
        &mut active,
        None,
        Some((Arc::new(ssh), "test".into())),
        None,
    );
    (server, active.remove(&id).unwrap())
}
