//! Optional Linux coverage: cargo test -p termium-ssh --test distributions -- --ignored
//! The only listeners are temporary OpenSSH daemons on random loopback ports.
use std::{process::Command, time::Duration};
use termium_ssh::{connect, probe, Auth};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

const INIT: &str = r#"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -qq --no-install-recommends openssh-server
mkdir -p /run/sshd
useradd -m -s /bin/sh tester
useradd -m -s /bin/sh files
printf 'tester:%s\nfiles:%s\n' "$FIXTURE_PASS" "$FIXTURE_PASS" | chpasswd
unset FIXTURE_PASS
cat >/tmp/config <<EOF
HostKey /etc/ssh/ssh_host_ed25519_key
PermitRootLogin no
AllowUsers tester files
PasswordAuthentication yes
Subsystem sftp internal-sftp
Match User files
    ForceCommand internal-sftp
EOF
exec /usr/sbin/sshd -D -e -f /tmp/config
"#;

fn docker(args: &[&str]) -> String {
    let out = Command::new("docker").args(args).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

struct Fixture(String);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = Command::new("docker").args(["rm", "-f", &self.0]).output();
    }
}

async fn check(image: &str, expected: &str) {
    let password = Uuid::new_v4().to_string();
    let server = Fixture(docker(&[
        "run",
        "-d",
        "--rm",
        "-p",
        "127.0.0.1::22",
        "-e",
        &format!("FIXTURE_PASS={password}"),
        image,
        "sh",
        "-ec",
        INIT,
    ]));
    let port = docker(&["port", &server.0, "22/tcp"])
        .strip_prefix("127.0.0.1:")
        .unwrap()
        .parse()
        .unwrap();
    let host = "127.0.0.1";
    let pin = timeout(Duration::from_secs(180), async {
        loop {
            if let Ok(value) = probe(host, port).await {
                break value;
            }
            assert_eq!(
                docker(&["inspect", "--format", "{{.State.Running}}", &server.0]),
                "true",
                "OpenSSH fixture exited"
            );
            sleep(Duration::from_secs(2)).await;
        }
    })
    .await
    .expect("OpenSSH did not start");
    let public = docker(&[
        "exec",
        &server.0,
        "ssh-keygen",
        "-lf",
        "/etc/ssh/ssh_host_ed25519_key.pub",
    ]);
    assert_eq!(public.split_whitespace().nth(1), Some(pin.as_str()));
    let auth = || Auth::Password(password.clone());
    let shell = connect(host, port, "tester", auth(), &pin).await.unwrap();
    assert_eq!(shell.login_system(false).await, expected);
    let _pty = shell.shell(80, 24).await.unwrap();
    assert_eq!(shell.detect_os().await, expected);
    let files = connect(host, port, "files", auth(), &pin).await.unwrap();
    assert_eq!(files.login_system(true).await, expected);
    assert_eq!(files.list_folder(".").await.unwrap().0, "/home/files");
    assert_eq!(files.detect_os_sftp().await, expected);
    assert_eq!(files.list_folder("/etc").await.unwrap().0, "/etc");
    // Both endpoints must work even when the file account cannot run a
    // shell, ssh, scp or a shell-side editor helper.
    let temp = tempfile::tempdir_in(env!("CARGO_MANIFEST_DIR")).unwrap();
    let original = temp.path().join("original.txt");
    std::fs::write(&original, b"start").unwrap();
    shell
        .upload(original.to_str().unwrap(), "source")
        .await
        .unwrap();
    shell
        .relay("source", &files, "inbound", &mut |_| Ok(()))
        .await
        .unwrap();
    let copy = temp.path().join("copy.txt");
    let digest = files
        .download_for_edit("inbound", &copy, &mut |_| Ok(()))
        .await
        .unwrap();
    assert_eq!(std::fs::read(&copy).unwrap(), b"start");
    let mut revision = &b"edited"[..];
    files
        .save_edit("inbound", digest, &mut revision, 6, &mut |_| Ok(()))
        .await
        .unwrap();
    files
        .relay("inbound", &shell, "return", &mut |_| Ok(()))
        .await
        .unwrap();
    let result = temp.path().join("result.txt");
    shell
        .download("return", result.to_str().unwrap())
        .await
        .unwrap();
    assert_eq!(std::fs::read(result).unwrap(), b"edited");
    shell.disconnect().await;
    files.disconnect().await;
}

#[tokio::test]
#[ignore = "uses Docker and Ubuntu package repositories"]
async fn ubuntu_ssh_and_restricted_sftp() {
    check("ubuntu:24.04", "ubuntu").await
}
#[tokio::test]
#[ignore = "uses Docker and Debian package repositories"]
async fn debian_ssh_and_restricted_sftp() {
    check("debian:bookworm-slim", "debian").await
}
