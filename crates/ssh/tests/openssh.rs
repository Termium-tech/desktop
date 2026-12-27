//! Run with `cargo test -p termium-ssh --test openssh -- --ignored`.
//! The disposable server listens only on a random loopback port.

use std::{fs, process::Command, time::Duration};
use termium_ssh::{
    connect, connect_with_options, probe, probe_with_options, Auth, Connection, ConnectionOptions,
    ShellInput,
};
use tokio::time::{sleep, timeout};
use uuid::Uuid;
use zeroize::Zeroizing;

const HOST: &str = "127.0.0.1";
const USER: &str = "termium";
const INIT: &str = r#"
apk add --no-cache openssh
adduser -D -s /bin/sh termium
printf 'termium:%s\n' "$TEST_PASSWORD" | chpasswd
unset TEST_PASSWORD
mkdir -p /run/sshd /home/termium/.ssh
ssh-keygen -q -t ed25519 -N '' -f /tmp/host
ssh-keygen -q -t ed25519 -N test-passphrase -f /tmp/client
cp /tmp/client.pub /home/termium/.ssh/authorized_keys
chown -R termium:termium /home/termium/.ssh
chmod 700 /home/termium/.ssh
cat >/tmp/sshd_config <<EOF
HostKey /tmp/host
PermitRootLogin no
AllowUsers termium
PasswordAuthentication yes
MaxSessions ${TEST_SESSIONS:-10}
Subsystem sftp internal-sftp
EOF
exec /usr/sbin/sshd -D -e -f /tmp/sshd_config
"#;

fn docker(args: &[&str]) -> String {
    let output = Command::new("docker")
        .args(args)
        .output()
        .expect("Docker CLI required");
    assert!(
        output.status.success(),
        "Docker failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

struct Container(String);

impl Drop for Container {
    fn drop(&mut self) {
        let _ = Command::new("docker").args(["rm", "-f", &self.0]).output();
    }
}

#[test]
fn share_connection_between_tasks() {
    fn assert_sync<T: Send + Sync>() {}
    assert_sync::<Connection>();
}

async fn start_server() -> (Container, u16, String, String) {
    start_server_with_limit(10).await
}

async fn start_server_with_limit(limit: u8) -> (Container, u16, String, String) {
    let password = Uuid::new_v4().to_string();
    let server = Container(
        docker(&[
            "run",
            "--rm",
            "-d",
            "-p",
            "127.0.0.1::22",
            "-e",
            &format!("TEST_PASSWORD={password}"),
            "-e",
            &format!("TEST_SESSIONS={limit}"),
            "alpine:3.22",
            "sh",
            "-ec",
            INIT,
        ])
        .trim()
        .to_owned(),
    );
    let port = docker(&["port", &server.0, "22/tcp"])
        .trim()
        .strip_prefix("127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    let pin = timeout(Duration::from_secs(150), async {
        loop {
            if let Ok(pin) = probe(HOST, port).await {
                break pin;
            }
            sleep(Duration::from_secs(1)).await;
        }
    })
    .await
    .expect("OpenSSH did not start");
    (server, port, password, pin)
}

#[tokio::test]
#[ignore = "requires a disposable Docker OpenSSH server"]
async fn identification_works_before_the_only_channel_is_taken() {
    let (_server, port, password, pin) = start_server_with_limit(1).await;
    let login = || connect(HOST, port, USER, Auth::Password(password.clone()), &pin);
    let connection = login().await.unwrap();
    assert_eq!(connection.login_system(false).await, "alpine");
    assert!(connection.check_companion(false).await.is_err());
    let shell = connection.shell(80, 24).await.unwrap();
    // The old wait-for-PTY ordering cannot identify a bannerless server here.
    assert_eq!(connection.detect_os().await, "");
    assert!(connection.check_companion(true).await.is_err());
    // The fallback opens a separate login for SFTP, leaving the PTY alive.
    let files = login().await.unwrap();
    assert_eq!(files.login_system(true).await, "alpine");
    assert_eq!(files.list_folder(".").await.unwrap().0, "/home/termium");
    files.disconnect().await;
    assert!(!connection.is_closed());
    shell.input.send(ShellInput::Close).await.unwrap();
    connection.disconnect().await;
}

async fn edit_copy(connection: &Connection, remote: &str) -> Result<Vec<u8>, String> {
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let local = dir.path().join("document");
    let hash = connection
        .download_for_edit(remote, &local, &mut |_| Ok(()))
        .await?;
    let bytes = fs::read(local).unwrap();
    assert_eq!(blake3::hash(&bytes), hash);
    Ok(bytes)
}

async fn save_copy(
    connection: &Connection,
    remote: &str,
    original: &[u8],
    mut updated: &[u8],
) -> Result<(), String> {
    let size = updated.len() as u64;
    connection
        .save_edit(
            remote,
            blake3::hash(original),
            &mut updated,
            size,
            &mut |_| Ok(()),
        )
        .await
}

#[tokio::test]
#[ignore = "requires two disposable Docker OpenSSH servers"]
async fn relay_and_confirmed_edits() {
    let ((_server_a, port_a, pass_a, pin_a), (server_b, port_b, pass_b, pin_b)) =
        tokio::join!(start_server(), start_server());
    let first = connect(HOST, port_a, USER, Auth::Password(pass_a), &pin_a)
        .await
        .unwrap();
    let second = connect(HOST, port_b, USER, Auth::Password(pass_b), &pin_b)
        .await
        .unwrap();
    let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = temp.path().join("source");
    let payload: Vec<u8> = (0..2_500_001).map(|i| (i % 251) as u8).collect();
    let original = "/home/termium/файл 1";
    let dest = "/home/termium/.ssh/файл 1";
    fs::write(&path, &payload).unwrap();
    first
        .upload(path.to_str().unwrap(), original)
        .await
        .unwrap();
    let mut ticks = vec![];
    first
        .relay(original, &second, dest, &mut |n| {
            ticks.push(n);
            Ok(())
        })
        .await
        .unwrap();
    assert!(ticks.windows(2).all(|p| p[0] <= p[1]));
    assert_eq!(ticks.last().copied(), Some(payload.len() as u64));
    assert_eq!(edit_copy(&second, dest).await.unwrap(), payload);
    // Explorer can seek and read the virtual file out of order. Make sure
    // this is not exposing a server-side symlink or a stale file.
    let remote = first
        .list(".")
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.name == "файл 1")
        .unwrap();
    let mut reader = first.open_export(original, &remote).await.unwrap();
    let mut chunk = vec![0; 180_000];
    for pos in [0, 180_000, 42, 2_499_950, 2_500_001, 190_000] {
        let n = reader.read_at(pos as u64, &mut chunk).await.unwrap();
        assert_eq!(
            &chunk[..n],
            &payload[pos..(pos + chunk.len()).min(payload.len())]
        );
    }
    drop(reader);
    let mut stale = remote.clone();
    stale.size += 1;
    assert!(first.open_export(original, &stale).await.is_err());
    assert!(first.remove_entry(original, &stale).await.is_err());
    let work = "/home/termium/публикация";
    let renamed = "/home/termium/release";
    first.make_folder(work).await.unwrap();
    assert!(first.make_folder(work).await.is_err());
    let folder = first
        .list(".")
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.name == "публикация")
        .unwrap();
    let archived = format!("{work}/backup");
    first
        .move_entry(original, &archived, &remote)
        .await
        .unwrap();
    assert!(first.remove_entry(work, &folder).await.is_err());
    assert!(first
        .move_entry(work, &format!("{work}/cycle"), &folder)
        .await
        .is_err());
    assert!(first
        .move_entry(work, "/home/termium/.ssh", &folder)
        .await
        .is_err());
    first.move_entry(work, renamed, &folder).await.unwrap();
    assert_eq!(
        first
            .folder_address("/home/termium/.ssh/../release")
            .await
            .unwrap(),
        renamed
    );
    first
        .move_entry(&format!("{renamed}/backup"), original, &remote)
        .await
        .unwrap();
    first.remove_entry(renamed, &folder).await.unwrap();
    assert_eq!(edit_copy(&first, original).await.unwrap(), payload);
    assert!(first
        .relay(original, &second, dest, &mut |_| Ok(()))
        .await
        .is_err());
    let cancelled = first
        .relay(original, &second, "./cancelled", &mut |n| {
            if n > 100_000 {
                return Err("cancel".into());
            }
            Ok(())
        })
        .await;
    assert_eq!(cancelled, Err("cancel".into()));
    assert!(second
        .list(".")
        .await
        .unwrap()
        .iter()
        .all(|e| e.name != "cancelled" && !e.name.ends_with(".part")));
    // Same-size edits must be detected even on a server with 1s mtime granularity.
    docker(&["exec", &server_b.0, "chmod", "750", dest]);
    let v1 = b"hello";
    let v2 = b"world";
    save_copy(&second, dest, &payload, v1).await.unwrap();
    assert_eq!(
        docker(&["exec", &server_b.0, "stat", "-c", "%a", dest]).trim(),
        "750"
    );
    assert_eq!(edit_copy(&second, dest).await.unwrap(), v1);
    save_copy(&second, dest, v1, v2).await.unwrap();
    let conflict = save_copy(&second, dest, v1, b"stale").await.unwrap_err();
    assert!(conflict.contains("изменился"), "{conflict}");
    assert_eq!(edit_copy(&second, dest).await.unwrap(), v2);
    assert!(second
        .list(".ssh")
        .await
        .unwrap()
        .iter()
        .all(|e| !e.name.ends_with(".part")));
    assert_eq!(edit_copy(&first, original).await.unwrap(), payload);
    second
        .relay(dest, &first, "result", &mut |_| Ok(()))
        .await
        .unwrap();
    assert_eq!(edit_copy(&first, "result").await.unwrap(), v2);
    docker(&["exec", &server_b.0, "ln", "-s", dest, "/home/termium/link"]);
    assert!(second
        .open_export("/home/termium/link", &remote)
        .await
        .is_err());
    assert!(edit_copy(&second, "link").await.is_err());
    assert!(save_copy(&second, "link", v2, b"stale").await.is_err());
    assert_eq!(edit_copy(&second, dest).await.unwrap(), v2);
    save_copy(&second, dest, v2, b"").await.unwrap();
    assert!(edit_copy(&second, dest).await.unwrap().is_empty());
    let large = temp.path().join("large");
    docker(&[
        "exec",
        &server_b.0,
        "truncate",
        "-s",
        "68157440",
        "/home/termium/large",
    ]);
    let cancelled = second
        .download_for_edit("large", &large, &mut |n| {
            if n > 10000 {
                return Err("interrupted".to_owned());
            }
            Ok(())
        })
        .await;
    assert_eq!(cancelled, Err("interrupted".into()));
    assert!(!large.exists());
    let hash = second
        .download_for_edit("large", &large, &mut |_| Ok(()))
        .await
        .unwrap();
    let mut hasher = blake3::Hasher::new();
    hasher
        .update_reader(fs::File::open(&large).unwrap())
        .unwrap();
    assert_eq!(hasher.count(), 65 * 1024 * 1024);
    assert_eq!(hasher.finalize(), hash);
    first.disconnect().await;
    second.disconnect().await;
}

#[tokio::test]
#[ignore = "requires Docker and network access to Alpine packages"]
async fn pinned_ssh_pty_and_sftp() {
    let (server, port, password, pin) = start_server().await;
    let host_key = docker(&["exec", &server.0, "ssh-keygen", "-lf", "/tmp/host.pub"]);
    assert_eq!(host_key.split_whitespace().nth(1), Some(pin.as_str()));
    assert!(pin.starts_with("SHA256:"));
    assert_eq!(probe_with_options(HOST, port, true).await.unwrap(), pin);
    assert!(
        termium_ssh::trusted_system_hint(HOST, port, "invalid", false)
            .await
            .is_err()
    );
    assert!(termium_ssh::trusted_system_hint(HOST, port, &pin, false)
        .await
        .is_ok());

    let refused = connect(
        HOST,
        port,
        USER,
        Auth::Password(password.clone()),
        "SHA256:incorrect",
    )
    .await;
    assert!(matches!(refused, Err(e) if e.contains(&pin)));
    assert!(
        connect(HOST, port, USER, Auth::Password("wrong".into()), &pin)
            .await
            .is_err()
    );
    let connection = connect_with_options(
        HOST,
        port,
        USER,
        Auth::Password(password.clone()),
        &pin,
        ConnectionOptions {
            keep_alive: 2,
            term_type: "screen-256color",
            post_quantum: true,
        },
    )
    .await
    .unwrap();
    let mut shell = connection.shell(80, 24).await.unwrap();
    assert_eq!(connection.detect_os().await, "alpine");
    assert_eq!(connection.detect_os_sftp().await, "alpine");
    shell.input.send(ShellInput::Resize(119, 43)).await.unwrap();
    shell
        .input
        .send(ShellInput::Data(
            br#"stty size; printf 'hello-%s-%s\n' termium "$TERM"
"#
            .to_vec(),
        ))
        .await
        .unwrap();
    timeout(Duration::from_secs(10), async {
        let mut bytes = vec![];
        loop {
            bytes.extend(
                shell
                    .output
                    .recv()
                    .await
                    .expect("shell closed unexpectedly"),
            );
            let text = String::from_utf8_lossy(&bytes);
            if text.contains("43 119") && text.contains("hello-termium-screen-256color") {
                break;
            }
        }
    })
    .await
    .expect("the shell did not acknowledge resize and input");

    let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let local = temp.path().join("source.bin");
    let returned = temp.path().join("result.bin");
    let remote = "./тест файла.bin";
    let payload: Vec<u8> = (0..2_500_001).map(|i| (i % 251) as u8).collect();
    fs::write(&local, &payload).unwrap();
    let source = local.to_str().unwrap();
    let target = returned.to_str().unwrap();
    connection.upload(source, remote).await.unwrap();
    let (path, entries) = connection.list_folder(".").await.unwrap();
    assert_eq!(path, "/home/termium");
    let (nested, _) = connection
        .list_folder("/home/termium/../termium/.ssh/")
        .await
        .unwrap();
    assert_eq!(nested, "/home/termium/.ssh");
    assert_eq!(connection.list_folder("/").await.unwrap().0, "/");
    assert!(connection
        .list_folder("/home/termium/missing-dir")
        .await
        .is_err());
    assert!(entries.iter().any(|e| e.name == ".ssh" && e.directory));
    assert!(entries.iter().any(|e| e.name == "тест файла.bin"
        && !e.directory
        && e.size == payload.len() as u64
        && e.modified.is_some()));
    fs::write(&local, b"do not replace").unwrap();
    assert!(connection.upload(source, remote).await.is_err());
    assert!(connection.download(remote, source).await.is_err());
    assert_eq!(fs::read(&local).unwrap(), b"do not replace");
    connection.download(remote, target).await.unwrap();
    assert_eq!(fs::read(&returned).unwrap(), payload);
    // Race two writers against the same absent destination. Only one may
    // publish a completed file, including when both preflight checks pass.
    let (a, b) = tokio::join!(
        connection.upload(source, "./race"),
        connection.upload(target, "./race")
    );
    assert_ne!(a.is_ok(), b.is_ok());
    let race = temp.path().join("race.bin");
    let (c, d) = tokio::join!(
        connection.download("./race", race.to_str().unwrap()),
        connection.download("./race", race.to_str().unwrap())
    );
    assert_ne!(c.is_ok(), d.is_ok());
    let winner = if a.is_ok() { &local } else { &returned };
    assert_eq!(fs::read(&race).unwrap(), fs::read(winner).unwrap());
    assert!(!connection
        .list(".")
        .await
        .unwrap()
        .iter()
        .any(|e| e.name.ends_with(".part")));
    shell.input.send(ShellInput::Close).await.unwrap();
    timeout(Duration::from_secs(5), async {
        while shell.output.recv().await.is_some() {}
    })
    .await
    .unwrap();
    connection.disconnect().await;

    let key = temp.path().join("client.key");
    fs::write(&key, docker(&["exec", &server.0, "cat", "/tmp/client"])).unwrap();
    let key_auth = |passphrase: &str| Auth::KeyFile {
        path: key.to_str().unwrap().to_owned(),
        passphrase: Some(passphrase.into()),
    };
    assert!(connect(HOST, port, USER, key_auth("incorrect"), &pin)
        .await
        .is_err());
    let by_key = connect(HOST, port, USER, key_auth("test-passphrase"), &pin)
        .await
        .unwrap();
    assert!(!by_key.list(".").await.unwrap().is_empty());
    by_key.disconnect().await;

    let auth = Auth::EmbeddedKey {
        encoded: Zeroizing::new(fs::read_to_string(&key).unwrap()),
        passphrase: Some(Zeroizing::new("test-passphrase".into())),
    };
    let embedded = connect(HOST, port, USER, auth, &pin).await.unwrap();
    assert!(!embedded.list(".").await.unwrap().is_empty());
    embedded.disconnect().await;

    // Rotate the disposable daemon's actual host key. Neither an earlier
    // probe nor a previously successful password may bypass pin verification.
    docker(&[
        "exec",
        &server.0,
        "sh",
        "-ec",
        r#"
        ssh-keygen -q -t ed25519 -N '' -f /tmp/replacement
        sed -i 's|^HostKey .*|HostKey /tmp/replacement|' /tmp/sshd_config
        # Simulate the Windows OpenSSH identification and a member server's
        # ProductType response over the real SSH transport. No PowerShell or
        # client-supplied text is executed by this fixture.
        cat >/tmp/product-type <<'EOF'
case "$SSH_ORIGINAL_COMMAND" in
    'powershell.exe -NoLogo -NoProfile -NonInteractive -Command "(Get-CimInstance -ClassName Win32_OperatingSystem -Property ProductType).ProductType"') printf '3\r\n' ;;
    *) exit 1 ;;
esac
EOF
        printf 'VersionAddendum OpenSSH_for_Windows_9.5\nForceCommand /bin/sh /tmp/product-type\n' >> /tmp/sshd_config
        kill -HUP 1
    "#,
    ]);
    let new_pin = timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(actual) = probe(HOST, port).await {
                if actual != pin {
                    break actual;
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("sshd did not rotate its host key");
    let stale = connect(HOST, port, USER, Auth::Password(password.clone()), &pin).await;
    assert!(matches!(stale, Err(error) if error.contains(&new_pin)));
    let renewed = connect(HOST, port, USER, Auth::Password(password), &new_pin)
        .await
        .unwrap();
    assert_eq!(renewed.detect_os_sftp().await, "windows");
    assert_eq!(renewed.detect_os().await, "windows-server");
    renewed.disconnect().await;
}

#[tokio::test]
#[ignore = "requires two disposable Docker OpenSSH servers"]
async fn confirmed_overwrites_and_cancel_across_local_and_sftp() {
    let ((_a, port_a, pass_a, pin_a), (_b, port_b, pass_b, pin_b)) =
        tokio::join!(start_server(), start_server());
    let first = connect(HOST, port_a, USER, Auth::Password(pass_a), &pin_a)
        .await
        .unwrap();
    let second = connect(HOST, port_b, USER, Auth::Password(pass_b), &pin_b)
        .await
        .unwrap();
    let dir = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let path = dir.path().join("notes.txt");
    let file = "/home/termium/notes.txt";
    let moved = "/home/termium/old.txt";
    let old = b"old value";
    let new = vec![b'a'; 534_587];
    fs::write(&path, old).unwrap();
    assert!(first.remote_info(file).await.unwrap().is_none());
    first.upload(path.to_str().unwrap(), file).await.unwrap();
    let info = first.remote_info(file).await.unwrap().unwrap();
    assert!(info.regular);
    assert_eq!(info.size, old.len() as u64);
    let digest = first.remote_digest(file, &mut |_| Ok(())).await.unwrap();
    assert_eq!(
        digest,
        termium_ssh::local_digest(&path, &mut |_| Ok(()))
            .await
            .unwrap()
    );
    fs::write(&path, &new).unwrap();
    assert!(first
        .upload_replacing(
            &path,
            file,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(())
            },
            &mut |n| if n > 0 { Err("stop".into()) } else { Ok(()) }
        )
        .await
        .is_err());
    assert_eq!(edit_copy(&first, file).await.unwrap(), old);
    first
        .upload_replacing(
            &path,
            file,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(()),
            },
            &mut |_| Ok(()),
        )
        .await
        .unwrap();
    assert_eq!(edit_copy(&first, file).await.unwrap(), new);

    fs::write(&path, old).unwrap();
    second.upload(path.to_str().unwrap(), file).await.unwrap();
    assert!(first
        .relay_replacing(
            file,
            &second,
            file,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(())
            },
            &mut |n| if n > 50_000 {
                Err("stop".into())
            } else {
                Ok(())
            }
        )
        .await
        .is_err());
    assert_eq!(edit_copy(&second, file).await.unwrap(), old);
    first
        .relay_replacing(
            file,
            &second,
            file,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(()),
            },
            &mut |_| Ok(()),
        )
        .await
        .unwrap();
    assert_eq!(edit_copy(&second, file).await.unwrap(), new);
    assert!(first
        .relay_replacing(
            file,
            &second,
            file,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(())
            },
            &mut |_| Ok(())
        )
        .await
        .is_err());
    assert_eq!(edit_copy(&second, file).await.unwrap(), new);
    assert!(second
        .download_replacing(
            file,
            &path,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(())
            },
            &mut |n| if n > 0 { Err("stop".into()) } else { Ok(()) }
        )
        .await
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), old);
    second.upload(path.to_str().unwrap(), moved).await.unwrap();
    second
        .download_replacing(
            file,
            &path,
            termium_ssh::Replacement {
                digest,
                verify: &mut |_| Ok(()),
            },
            &mut |_| Ok(()),
        )
        .await
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), new);
    let item = second
        .list(".")
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.name == "notes.txt")
        .unwrap();
    second
        .move_replacing(file, moved, &item, digest, &mut |_| Ok(()))
        .await
        .unwrap();
    assert!(second.remote_info(file).await.unwrap().is_none());
    assert_eq!(edit_copy(&second, moved).await.unwrap(), new);
    for conn in [&first, &second] {
        assert!(!conn
            .list(".")
            .await
            .unwrap()
            .iter()
            .any(|e| e.name.ends_with(".part")));
    }
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    first.disconnect().await;
    second.disconnect().await;
}
