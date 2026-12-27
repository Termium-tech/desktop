use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use std::io::{Read, Write};
use std::path::PathBuf;
use termium_ssh::{Shell, ShellInput};
use tokio::sync::mpsc;

pub fn shell_path(input: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(input);
    if !path.is_absolute() || input.chars().any(char::is_control) {
        return Err("Укажите полный путь к оболочке без аргументов.".into());
    }
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        if !matches!(path.components().next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
        {
            return Err("Выберите локальный исполняемый файл оболочки (.exe).".into());
        }
    }
    if !path.is_file() {
        return Err("Файл оболочки не найден. Укажите полный путь без аргументов.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if !path
            .metadata()
            .is_ok_and(|info| info.permissions().mode() & 0o111 != 0)
        {
            return Err("Файл оболочки не является исполняемым.".into());
        }
    }
    Ok(path)
}

fn size(cols: u32, rows: u32) -> PtySize {
    PtySize {
        rows: rows.clamp(1, 1000) as u16,
        cols: cols.clamp(2, 1000) as u16,
        ..Default::default()
    }
}

fn default_shell() -> Result<CommandBuilder, String> {
    #[cfg(windows)]
    let command = {
        let path = std::env::var_os("SystemRoot").ok_or("Не найден каталог Windows")?;
        let mut cmd = CommandBuilder::new(
            std::path::PathBuf::from(path).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"),
        );
        cmd.arg("-NoLogo");
        #[cfg(test)]
        cmd.arg("-NoProfile");
        cmd
    };
    #[cfg(not(windows))]
    let command = CommandBuilder::new(std::env::var("SHELL").unwrap_or("/bin/zsh".into()));
    Ok(command)
}

// One blocking reader and one input pump per local shell. Closing the tab drops
// the input sender, so idle child processes are also reaped.
pub fn spawn(cols: u32, rows: u32, shell: Option<PathBuf>) -> Result<Shell, String> {
    let pair = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(|e| e.to_string())?;
    let mut command = match shell {
        Some(path) => CommandBuilder::new(path),
        None => default_shell()?,
    };
    command.env("TERM", "xterm-256color");
    if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        command.cwd(home);
    }
    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let mut writer = pair.master.take_writer().map_err(|e| e.to_string())?;
    let mut child = pair
        .slave
        .spawn_command(command)
        .map_err(|e| e.to_string())?;
    drop(pair.slave);
    let (out, output) = mpsc::channel(24);
    let (input, mut commands) = mpsc::channel(64);
    // ConPTY can keep its output pipe open after the shell exits. Wake the
    // input pump so it drops the master and the reader drains the final bytes.
    // A weak sender still lets closing the tab stop a live shell.
    #[cfg(windows)]
    let mut child = {
        let killer = child.clone_killer();
        let wake = input.downgrade();
        std::thread::spawn(move || {
            let _ = child.wait();
            if let Some(tx) = wake.upgrade() {
                let _ = tx.blocking_send(ShellInput::Close);
            }
        });
        killer
    };
    std::thread::spawn(move || {
        let mut buf = [0; 16384];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 || out.blocking_send(buf[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    std::thread::spawn(move || {
        while let Some(action) = commands.blocking_recv() {
            match action {
                ShellInput::Data(bytes) => {
                    if writer
                        .write_all(&bytes)
                        .and_then(|_| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
                ShellInput::Resize(cols, rows) => {
                    let _ = pair.master.resize(size(cols, rows));
                }
                ShellInput::Close => break,
            }
        }
        let _ = child.kill();
        #[cfg(not(windows))]
        let _ = child.wait();
    });
    Ok(Shell { input, output })
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use tokio::time::{timeout, Duration};

    #[test]
    fn custom_shell_is_a_local_executable_path_without_arguments() {
        let path = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
        let path = path.to_str().unwrap();
        assert!(shell_path(path).is_ok());
        assert!(shell_path("cmd.exe").is_err());
        assert!(shell_path(&format!("{path} /C exit")).is_err());
        assert!(shell_path(r"\\server\share\shell.exe").is_err());
        assert!(shell_path(r"C:\Windows").is_err());
    }

    #[tokio::test]
    async fn powershell_exit_signals_eof_before_the_user_removes_the_tab() {
        let mut shell = spawn(100, 30, None).unwrap();
        shell
            .input
            .send(ShellInput::Data(
                b"Write-Output ('final-' + 'line'); exit\r".to_vec(),
            ))
            .await
            .unwrap();
        // Keep the input sender alive, just as a retained tab does.
        let mut output = Vec::new();
        timeout(Duration::from_secs(10), async {
            while let Some(chunk) = shell.output.recv().await {
                if chunk.windows(4).any(|s| s == b"\x1b[6n") {
                    let _ = shell
                        .input
                        .send(ShellInput::Data(b"\x1b[1;1R".to_vec()))
                        .await;
                }
                output.extend(chunk);
            }
        })
        .await
        .expect("no EOF after exiting PowerShell");
        assert!(String::from_utf8_lossy(&output).contains("final-line"));
    }

    #[tokio::test]
    async fn dropping_the_last_input_sender_closes_an_idle_local_terminal() {
        let mut shell = spawn(100, 30, None).unwrap();
        drop(shell.input);
        timeout(Duration::from_secs(8), async {
            while shell.output.recv().await.is_some() {}
        })
        .await
        .expect("an observer kept the shell alive after its tab was removed");
    }

    #[tokio::test]
    async fn powershell_round_trip() {
        let mut shell = spawn(100, 30, None).unwrap();
        shell.input.send(ShellInput::Resize(110, 30)).await.unwrap();
        shell
            .input
            .send(ShellInput::Data(
                b"Write-Output ('shell' + 'uno-test-42')\r".to_vec(),
            ))
            .await
            .unwrap();
        timeout(Duration::from_secs(15), async {
            let mut output = Vec::new();
            loop {
                let chunk = shell.output.recv().await.expect("PowerShell exited");
                if chunk.windows(4).any(|s| s == b"\x1b[6n") {
                    shell
                        .input
                        .send(ShellInput::Data(b"\x1b[1;1R".to_vec()))
                        .await
                        .unwrap();
                }
                output.extend(chunk);
                if String::from_utf8_lossy(&output).contains("shelluno-test-42") {
                    break;
                }
            }
        })
        .await
        .expect("no response from local PTY");
        shell.input.send(ShellInput::Close).await.unwrap();
        timeout(Duration::from_secs(8), async {
            while shell.output.recv().await.is_some() {}
        })
        .await
        .expect("PTY remained open after closing tab");
    }
}
