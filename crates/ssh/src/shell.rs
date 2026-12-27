use crate::{accepted, message, Connection, SETUP_TIMEOUT};
use russh::ChannelMsg;
use tokio::{sync::mpsc, time::timeout};

pub struct Shell {
    pub input: mpsc::Sender<ShellInput>,
    pub output: mpsc::Receiver<Vec<u8>>,
}

pub enum ShellInput {
    Data(Vec<u8>),
    Resize(u32, u32),
    Close,
}

impl Connection {
    pub async fn shell(&self, cols: u32, rows: u32) -> Result<Shell, String> {
        let channel = timeout(SETUP_TIMEOUT, async {
            let mut channel = self.user_channel().await?;
            channel
                .request_pty(true, &self.term_type, cols.max(1), rows.max(1), 0, 0, &[])
                .await
                .map_err(message)?;
            accepted(&mut channel, "создание терминала").await?;
            channel.request_shell(true).await.map_err(message)?;
            accepted(&mut channel, "запуск оболочки").await?;
            Ok::<_, String>(channel)
        })
        .await
        .map_err(|_| "Истекло время запуска SSH-терминала")??;

        let (input, mut commands) = mpsc::channel(32);
        let (events, output) = mpsc::channel(32);
        tokio::spawn(async move {
            let (mut reader, writer) = channel.split();
            // Drive the two directions independently. A large paste can fill
            // the SSH window while the server is still echoing earlier input.
            let receive = async {
                while let Some(msg) = reader.wait().await {
                    match msg {
                        ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                            if events.send(data.to_vec()).await.is_err() {
                                break;
                            }
                        }
                        ChannelMsg::Eof | ChannelMsg::Close => break,
                        _ => {}
                    }
                }
            };
            let send = async {
                while let Some(cmd) = commands.recv().await {
                    let result = match cmd {
                        ShellInput::Data(bytes) => writer.data_bytes(bytes).await,
                        ShellInput::Resize(cols, rows) => {
                            writer.window_change(cols.max(1), rows.max(1), 0, 0).await
                        }
                        ShellInput::Close => break,
                    };
                    if result.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = receive => {}
                _ = send => {}
                _ = events.closed() => {}
            }
            let _ = writer.close().await;
        });
        Ok(Shell { input, output })
    }
}
