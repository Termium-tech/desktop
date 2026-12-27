//! Pinned SSH connections with independent terminal and SFTP channels.

mod sftp;
mod shell;
mod system;

pub use sftp::{
    copy_local, local_digest, local_info, ExportStream, FileEntry, FileInfo, Replacement,
};
pub use shell::{Shell, ShellInput};
pub use system::known_system_id;

use russh::{
    client,
    keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKeyOrCertificate},
    Channel, ChannelMsg, Disconnect,
};
use std::{
    io::Read,
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{sync::watch, time::timeout};
use zeroize::{Zeroize, Zeroizing};

const SETUP_TIMEOUT: Duration = Duration::from_secs(20);

pub enum Auth {
    Password(String),
    KeyFile {
        path: String,
        passphrase: Option<String>,
    },
    EmbeddedKey {
        encoded: Zeroizing<String>,
        passphrase: Option<Zeroizing<String>>,
    },
}

impl Zeroize for Auth {
    fn zeroize(&mut self) {
        match self {
            Self::Password(password) => password.zeroize(),
            Self::KeyFile { passphrase, .. } => passphrase.zeroize(),
            Self::EmbeddedKey {
                encoded,
                passphrase,
            } => {
                encoded.zeroize();
                passphrase.zeroize();
            }
        }
    }
}

struct Verifier {
    expected: Option<String>,
    observed: Arc<OnceLock<String>>,
    server_hint: Arc<OnceLock<&'static str>>,
    // russh owns this handler for the lifetime of the transport, including
    // abrupt EOF and protocol errors. Dropping it wakes every file tab.
    _lifetime: watch::Sender<()>,
}

impl client::Handler for Verifier {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_key
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string();
        let matches = self.expected.as_ref().is_none_or(|pin| pin == &fingerprint);
        Ok(self.observed.set(fingerprint).is_ok() && matches)
    }

    async fn kex_done(
        &mut self,
        _: Option<&[u8]>,
        _: &russh::Names,
        session: &mut client::Session,
    ) -> Result<(), Self::Error> {
        self.server_hint
            .get_or_init(|| system::server_hint(session.remote_sshid()));
        Ok(())
    }
}

pub struct Connection {
    session: client::Handle<Verifier>,
    term_type: String,
    server_hint: &'static str,
    lifetime: watch::Receiver<()>,
}

pub struct ConnectionOptions<'a> {
    pub keep_alive: u32,
    pub term_type: &'a str,
    pub post_quantum: bool,
}

impl Default for ConnectionOptions<'_> {
    fn default() -> Self {
        Self {
            keep_alive: 30,
            term_type: "xterm-256color",
            post_quantum: false,
        }
    }
}

struct Handshake {
    session: client::Handle<Verifier>,
    fingerprint: String,
    server_hint: &'static str,
    lifetime: watch::Receiver<()>,
}

async fn handshake(
    host: &str,
    port: u16,
    expected: Option<&str>,
    keep_alive: u32,
    post_quantum: bool,
) -> Result<Handshake, String> {
    if host.trim().is_empty() || port == 0 {
        return Err("Проверьте адрес и порт SSH-сервера".into());
    }
    let mut config = client::Config::default();
    if post_quantum {
        // The default already prefers hybrid KEX. This preset requires it.
        config.preferred = russh::Preferred::POST_QUANTUM;
    }
    config.nodelay = true;
    config.keepalive_interval = (keep_alive != 0).then(|| Duration::from_secs(keep_alive.into()));
    config.keepalive_max = 3;
    let observed = Arc::new(OnceLock::new());
    let server_hint = Arc::new(OnceLock::new());
    let (guard, lifetime) = watch::channel(());
    let verifier = Verifier {
        expected: expected.map(str::to_owned),
        observed: observed.clone(),
        server_hint: server_hint.clone(),
        _lifetime: guard,
    };
    let session = timeout(
        SETUP_TIMEOUT,
        client::connect(Arc::new(config), (host, port), verifier),
    )
    .await
    .map_err(|_| "Истекло время установки SSH-соединения")?;
    // A rejected key may surface as an ordinary disconnect in the transport.
    if let (Some(pin), Some(actual)) = (expected, observed.get()) {
        if pin != actual {
            return Err(format!(
                "Ключ SSH-сервера изменился. Получен отпечаток {actual}"
            ));
        }
    }
    let session = session.map_err(|e| match e {
        russh::Error::NoCommonAlgo {
            kind: russh::AlgorithmKind::Kex,
            ..
        } if post_quantum => {
            "Сервер не поддерживает обязательный гибридный обмен ключами ML-KEM-768 и X25519."
                .into()
        }
        _ => format!("Не удалось установить SSH-соединение: {e}"),
    })?;
    let fingerprint = observed
        .get()
        .ok_or("Сервер не предоставил ключ SSH")?
        .clone();
    Ok(Handshake {
        session,
        fingerprint,
        server_hint: server_hint.get().copied().unwrap_or_default(),
        lifetime,
    })
}

/// Only report hints from a previously verified host key. This is used
/// when a saved profile has no reusable credentials.
pub async fn trusted_system_hint(
    host: &str,
    port: u16,
    pin: &str,
    post_quantum: bool,
) -> Result<String, String> {
    let Handshake {
        session,
        server_hint,
        ..
    } = handshake(host, port, Some(pin), 0, post_quantum).await?;
    let _ = session.disconnect(Disconnect::ByApplication, "", "").await;
    Ok(server_hint.to_owned())
}

/// Complete key exchange without sending a username or authentication data.
pub async fn probe(host: &str, port: u16) -> Result<String, String> {
    probe_with_options(host, port, false).await
}

pub async fn probe_with_options(
    host: &str,
    port: u16,
    post_quantum: bool,
) -> Result<String, String> {
    let Handshake {
        session,
        fingerprint,
        ..
    } = handshake(host, port, None, 0, post_quantum).await?;
    let _ = session.disconnect(Disconnect::ByApplication, "", "").await;
    Ok(fingerprint)
}

fn read_key(
    path: String,
    passphrase: Option<Zeroizing<String>>,
) -> Result<keys::PrivateKey, String> {
    const LIMIT: u64 = 1024 * 1024;
    let file =
        std::fs::File::open(path).map_err(|e| format!("Не удалось открыть ключ SSH: {e}"))?;
    if !file.metadata().map_err(message)?.is_file() {
        return Err("Выберите обычный файл с ключом SSH".into());
    }
    let mut encoded = Zeroizing::new(String::new());
    let size = file
        .take(LIMIT + 1)
        .read_to_string(&mut encoded)
        .map_err(message)?;
    if size as u64 > LIMIT {
        return Err("Размер файла ключа SSH превышает 1 МиБ".into());
    }
    decode_key(&encoded, passphrase.as_ref().map(|p| p.as_str()))
}

fn decode_key(encoded: &str, passphrase: Option<&str>) -> Result<keys::PrivateKey, String> {
    keys::decode_secret_key(encoded, passphrase)
        .map_err(|_| "Не удалось прочитать ключ SSH. Проверьте формат и парольную фразу".into())
}

pub async fn connect(
    host: &str,
    port: u16,
    username: &str,
    auth: Auth,
    expected_fingerprint: &str,
) -> Result<Connection, String> {
    connect_with_options(
        host,
        port,
        username,
        auth,
        expected_fingerprint,
        ConnectionOptions::default(),
    )
    .await
}

pub async fn connect_with_options(
    host: &str,
    port: u16,
    username: &str,
    auth: Auth,
    expected_fingerprint: &str,
    options: ConnectionOptions<'_>,
) -> Result<Connection, String> {
    // Protect pending credentials even if the handshake fails or times out.
    let mut auth = Zeroizing::new(auth);
    if username.is_empty() || expected_fingerprint.is_empty() {
        return Err("Укажите пользователя и подтвердите ключ SSH-сервера".into());
    }
    let ConnectionOptions {
        keep_alive,
        term_type,
        post_quantum,
    } = options;
    if !matches!(
        term_type,
        "xterm-256color" | "xterm" | "vt100" | "linux" | "screen-256color"
    ) {
        return Err("Неподдерживаемый тип терминала".into());
    }
    let Handshake {
        mut session,
        server_hint,
        lifetime,
        ..
    } = handshake(
        host,
        port,
        Some(expected_fingerprint),
        keep_alive,
        post_quantum,
    )
    .await?;
    let result = timeout(SETUP_TIMEOUT, async {
        let task = match &mut *auth {
            Auth::Password(password) => {
                return session
                    .authenticate_password(username, std::mem::take(password))
                    .await
                    .map_err(message);
            }
            Auth::KeyFile { path, passphrase } => {
                let path = std::mem::take(path);
                let passphrase = passphrase.take().map(Zeroizing::new);
                tokio::task::spawn_blocking(move || read_key(path, passphrase))
            }
            Auth::EmbeddedKey {
                encoded,
                passphrase,
            } => {
                let encoded = std::mem::take(encoded);
                let passphrase = passphrase.take();
                tokio::task::spawn_blocking(move || {
                    decode_key(&encoded, passphrase.as_ref().map(|p| p.as_str()))
                })
            }
        };
        let key = task.await.map_err(message)??;
        let hash = if key.algorithm().is_rsa() {
            Some(
                session
                    .best_supported_rsa_hash()
                    .await
                    .map_err(message)?
                    .flatten()
                    .unwrap_or(HashAlg::Sha256),
            )
        } else {
            None
        };
        let private_key = PrivateKeyWithHashAlg::new(Arc::new(key), hash);
        session
            .authenticate_publickey(username, private_key)
            .await
            .map_err(message)
    })
    .await
    .map_err(|_| "Истекло время аутентификации SSH")??;
    if !result.success() {
        return Err(
            "Сервер отклонил вход по SSH. Проверьте имя пользователя, пароль или ключ".into(),
        );
    }
    Ok(Connection {
        session,
        term_type: term_type.to_owned(),
        server_hint,
        lifetime,
    })
}

impl Connection {
    pub fn is_closed(&self) -> bool {
        self.session.is_closed()
    }

    /// Also completes if the transport ended before the observer subscribed.
    pub async fn closed(&self) {
        let _ = self.lifetime.clone().changed().await;
    }

    /// SSH does not advertise MaxSessions. Check capacity only when opening
    /// a second tab. These temporary channels run no commands or subsystems.
    /// A file browser opens SFTP per operation, so if no PTY is running we
    /// must account for both channels even while the file browser is idle.
    pub async fn check_companion(&self, running_shell: bool) -> Result<(), String> {
        let open = || async {
            timeout(Duration::from_secs(3), self.session.channel_open_session())
                .await
                .map_err(|_| "Сервер не ответил при открытии канала")?
                .map_err(message)
        };
        let (first, extra) = tokio::join!(open(), async {
            if running_shell {
                Ok(None)
            } else {
                open().await.map(Some)
            }
        });
        if let Ok(channel) = &first {
            let _ = channel.close().await;
        }
        if let Ok(Some(channel)) = &extra {
            let _ = channel.close().await;
        }
        first?;
        extra?;
        Ok(())
    }

    pub async fn disconnect(&self) {
        let _ = self
            .session
            .disconnect(Disconnect::ByApplication, "", "")
            .await;
    }
}

fn message(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Connection {
    // A just-closed SFTP/exec channel can still occupy the sole MaxSessions
    // slot until sshd processes EOF. Retry the channel open only, never auth
    // or an operation that might already have run on the server.
    async fn user_channel(&self) -> Result<Channel<client::Msg>, String> {
        use russh::ChannelOpenFailure::{ConnectFailed, ResourceShortage};
        for delay in [35, 100, 250] {
            match self.session.channel_open_session().await {
                Err(russh::Error::ChannelOpenFailure(ConnectFailed | ResourceShortage)) => {
                    tokio::time::sleep(Duration::from_millis(delay)).await
                }
                result => return result.map_err(message),
            }
        }
        self.session.channel_open_session().await.map_err(message)
    }
}

// russh queues requests immediately. Wait for the remote acknowledgement
// before exposing a shell or starting the binary SFTP protocol.
async fn accepted(channel: &mut Channel<client::Msg>, operation: &str) -> Result<(), String> {
    loop {
        match channel.wait().await {
            Some(ChannelMsg::Success) => return Ok(()),
            Some(ChannelMsg::WindowAdjusted { .. }) => continue,
            _ => {
                let _ = channel.close().await;
                return Err(format!("Сервер отклонил запрос на {operation}"));
            }
        }
    }
}
