//! Optional, bounded identification on an authenticated connection. The banner,
//! command output and file contents never leave this crate.
use crate::Connection;
use russh::ChannelMsg;
use std::time::Duration;
use tokio::{io::AsyncReadExt, time::timeout};
use zeroize::Zeroizing;

const LIMIT: usize = 8192;
const WAIT: Duration = Duration::from_secs(5);
const UNIX: &str = "cat /etc/os-release || cat /usr/lib/os-release || uname -s";
const WINDOWS: &str = r#"powershell.exe -NoLogo -NoProfile -NonInteractive -Command "(Get-CimInstance -ClassName Win32_OperatingSystem -Property ProductType).ProductType""#;

// This is only a display hint. It never participates in SSH trust decisions.
pub(super) fn server_hint(id: &[u8]) -> &'static str {
    let Ok(banner) = std::str::from_utf8(id) else {
        return "";
    };
    let text = banner.to_ascii_lowercase();
    if text.contains("openssh_for_windows")
        || text.contains("win32-openssh")
        || text.contains("bitvise_winsshd")
    {
        return "windows";
    }
    for os in ["ubuntu", "debian", "freebsd", "openbsd", "netbsd"] {
        if text
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|part| part == os)
        {
            return os;
        }
    }
    ""
}

// Never execute or source os-release. ID_LIKE indicates ancestry, not identity.
fn unix_id(output: &str) -> Option<String> {
    let id = output
        .lines()
        .find_map(|line| {
            line.trim_start_matches(['\u{feff}', ' ', '\t'])
                .strip_prefix("ID=")
        })
        .unwrap_or(output)
        .trim()
        .trim_matches(['"', '\''])
        .to_ascii_lowercase();
    match id.as_str() {
        "ubuntu" | "debian" | "fedora" | "alpine" | "arch" | "centos" | "rhel" | "rocky"
        | "almalinux" | "opensuse" | "gentoo" | "nixos" | "linux" | "darwin" | "freebsd"
        | "openbsd" | "netbsd" | "amzn" | "ol" | "raspbian" | "manjaro" | "kali" | "linuxmint"
        | "pop" | "sles" | "void" | "slackware" | "deepin" | "zorin" => Some(id),
        "opensuse-leap" | "opensuse-tumbleweed" | "opensuse-microos" => Some("opensuse".into()),
        _ => None,
    }
}

fn windows_id(output: &str) -> Option<String> {
    // Win32_OperatingSystem.ProductType distinguishes workstations, domain
    // controllers and member/standalone servers without localized captions.
    match output.trim() {
        "1" => Some("windows-desktop".into()),
        "2" | "3" => Some("windows-server".into()),
        _ => None,
    }
}

pub fn known_system_id(os: &str) -> bool {
    matches!(os, "windows" | "windows-server" | "windows-desktop")
        || unix_id(os).as_deref() == Some(os)
}

impl Connection {
    /// A short, best-effort check before opening the user's first channel.
    /// A responder that provides neither exec nor SFTP can still identify its
    /// platform in the version string of this verified transport.
    pub async fn login_system(&self, files_only: bool) -> String {
        timeout(Duration::from_millis(1500), async {
            if files_only {
                self.detect_os_sftp().await
            } else {
                self.detect_os().await
            }
        })
        .await
        .unwrap_or_else(|_| self.server_hint.to_string())
    }

    /// Use an isolated exec channel, never write commands into a user's PTY.
    pub async fn detect_os(&self) -> String {
        let windows = self.server_hint == "windows";
        let result = timeout(WAIT, async {
            let mut channel = self.session.channel_open_session().await.ok()?;
            channel
                .exec(true, if windows { WINDOWS } else { UNIX })
                .await
                .ok()?;
            let mut bytes = Zeroizing::new(Vec::new());
            let mut remaining = LIMIT;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        remaining = remaining.checked_sub(data.len())?;
                        bytes.extend_from_slice(&data);
                    }
                    ChannelMsg::ExtendedData { data, .. } => {
                        remaining = remaining.checked_sub(data.len())?;
                    }
                    ChannelMsg::Failure => {
                        let _ = channel.close().await;
                        return None;
                    }
                    ChannelMsg::Close | ChannelMsg::Eof => break,
                    _ => {}
                }
            }
            let _ = channel.close().await;
            let output = std::str::from_utf8(&bytes).ok()?;
            if windows {
                windows_id(output)
            } else {
                unix_id(output)
            }
        })
        .await
        .ok()
        .flatten();
        // Some installations disable exec but allow SFTP, or print a
        // greeting instead of command output. Try the read-only subsystem.
        match result {
            Some(os) if os != "linux" => os,
            _ if windows => self.server_hint.to_owned(),
            fallback => {
                let os = self.detect_os_sftp().await;
                if os.is_empty() {
                    fallback.unwrap_or_default()
                } else {
                    os
                }
            }
        }
    }

    /// SFTP-only accounts must not need exec permission or a shell.
    pub async fn detect_os_sftp(&self) -> String {
        if self.server_hint == "windows" {
            return self.server_hint.into();
        }
        timeout(WAIT, async {
            let sftp = self.sftp().await.ok()?;
            for path in ["/etc/os-release", "/usr/lib/os-release"] {
                let Ok(file) = sftp.open(path).await else {
                    continue;
                };
                let mut bytes = Zeroizing::new(Vec::new());
                if file
                    .take(LIMIT as u64 + 1)
                    .read_to_end(&mut bytes)
                    .await
                    .is_err()
                    || bytes.len() > LIMIT
                {
                    continue;
                }
                if let Some(id) = std::str::from_utf8(&bytes).ok().and_then(unix_id) {
                    let _ = sftp.close().await;
                    return Some(id);
                }
            }
            let _ = sftp.close().await;
            None
        })
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| self.server_hint.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn os_detection_exposes_only_known_system_identifiers() {
        for (text, os) in [
            ("NAME=Example\nID=\"debian\"\nID_LIKE=linux\n", "debian"),
            (
                "PRETTY_NAME=\"Ubuntu 24.04 LTS\"\nID=ubuntu\nID_LIKE=debian\n",
                "ubuntu",
            ),
            ("Darwin\r\n", "darwin"),
            ("FreeBSD\n", "freebsd"),
            ("ID='opensuse-leap'", "opensuse"),
            ("ID=\"rocky\"\r\nID_LIKE=\"rhel fedora\"\r\n", "rocky"),
            ("ID=linuxmint\nID_LIKE=\"ubuntu debian\"", "linuxmint"),
        ] {
            assert_eq!(unix_id(text).as_deref(), Some(os));
        }
        for text in [
            "ID=user@example",
            "ID=alpine\x1b[0m",
            "ID_LIKE=ubuntu",
            "ID=unknown\nID_LIKE=debian",
            "NAME=\"Ubuntu\"",
            "ID=$(id)",
        ] {
            assert!(unix_id(text).is_none());
        }
    }

    #[test]
    fn legacy_release_with_a_byte_order_mark_or_padding() {
        assert_eq!(unix_id("\u{feff}ID=ubuntu\n").as_deref(), Some("ubuntu"));
        assert_eq!(
            unix_id("NAME=Example\r\n  ID='debian'\r\n").as_deref(),
            Some("debian")
        );
    }

    #[test]
    fn windows_edition_requires_product_type() {
        assert_eq!(server_hint(b"SSH-2.0-OpenSSH_for_Windows_9.5"), "windows");
        assert_eq!(windows_id("1\r\n").as_deref(), Some("windows-desktop"));
        assert_eq!(windows_id("2\n").as_deref(), Some("windows-server"));
        assert_eq!(windows_id("3\r\n").as_deref(), Some("windows-server"));
        assert_eq!(windows_id("Windows Server 2022"), None);
        assert_eq!(windows_id("3\r\nother text"), None);
        assert_eq!(windows_id("0"), None);
    }

    #[test]
    fn vendor_hints_are_optional() {
        assert_eq!(
            server_hint(b"SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13.8"),
            "ubuntu"
        );
        assert_eq!(
            server_hint(b"SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u3"),
            "debian"
        );
        assert_eq!(server_hint(b"SSH-2.0-OpenSSH_9.6"), "");
        assert_eq!(server_hint(b"SSH-2.0-notdebian"), "");
    }
}
