use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};
use url::Url;

use crate::{
    input::{INPUT_TIMEOUT, InputHandle, InputSession},
    protocol::{Command, Frame, MAX_FRAME_BYTES},
    server::{ACK_QUEUE, PendingAck, WS_WRITE_BUFFER, write_acks},
};

pub async fn run(server: Url, token: String, input: InputHandle, dry_run: bool) -> Result<()> {
    ensure!(
        matches!(server.scheme(), "http" | "https" | "ws" | "wss"),
        "server URL must use HTTP(S) or WS(S)"
    );
    ensure!(
        server.username().is_empty()
            && server.password().is_none()
            && server.query().is_none()
            && server.fragment().is_none()
            && server.path() == "/",
        "server URL must contain only an origin"
    );
    let mut endpoint = server.clone();
    endpoint
        .set_scheme(match server.scheme() {
            "https" | "wss" => "wss",
            _ => "ws",
        })
        .map_err(|_| anyhow::anyhow!("invalid server URL"))?;
    endpoint.set_path("/ws/daemon");
    if endpoint.scheme() == "ws" {
        tracing::warn!("daemon transport is unencrypted; use only on a trusted LAN");
    }
    let mut delay = Duration::from_millis(500);
    loop {
        tracing::info!(server = %server, "connecting daemon");
        let session = Arc::new(InputSession::default());
        let connection = connect(&endpoint, &token, &input, dry_run, &session);
        let (disconnected, shutdown) = tokio::select! {
            result = connection => (result.err(), None),
            result = crate::shutdown_signal() => (None, Some(result)),
        };
        session.cancel();
        if let Some(error) = disconnected {
            tracing::warn!(%error, "daemon disconnected; no input will be replayed");
        }
        let released = input.execute(Command::Release).await;
        if let Some(result) = shutdown {
            result.context("shutdown signal handler failed")?;
            return released;
        }
        if let Err(error) = released {
            tracing::error!(%error, "daemon disconnect cleanup failed");
        }
        tokio::select! {
            _ = tokio::time::sleep(delay) => {},
            result = crate::shutdown_signal() => {
                result.context("shutdown signal handler failed")?;
                return Ok(());
            }
        }
        delay = (delay * 2).min(Duration::from_secs(5));
    }
}

async fn connect(
    endpoint: &Url,
    token: &str,
    input: &InputHandle,
    dry_run: bool,
    session: &Arc<InputSession>,
) -> Result<()> {
    let config = WebSocketConfig::default()
        .write_buffer_size(WS_WRITE_BUFFER)
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let (mut socket, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async_with_config(endpoint.as_str(), Some(config), true),
    )
    .await
    .context("daemon connection timed out")??;
    socket
        .send(Message::Text(
            serde_json::json!({
                "token":token, "platform":std::env::consts::OS, "dry_run":dry_run
            })
            .to_string()
            .into(),
        ))
        .await?;
    let response = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .context("daemon authentication timed out")?
        .context("server closed during authentication")??;
    let Message::Text(response) = response else {
        bail!("server rejected daemon authentication");
    };
    let ready: serde_json::Value = serde_json::from_str(&response)?;
    ensure!(
        ready["kind"] == "ready",
        "server rejected daemon authentication"
    );
    tracing::info!("daemon authenticated");
    input.execute(Command::Release).await?;
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (ack_tx, ack_rx) = mpsc::channel(ACK_QUEUE);
    let read = async {
        let mut last_sequence = 0_u32;
        loop {
            let permit = ack_tx.reserve().await.context("ACK writer stopped")?;
            let message = tokio::time::timeout(Duration::from_secs(3), ws_rx.next())
                .await
                .context("server transport timeout")?
                .context("server disconnected")??;
            let bytes = match message {
                Message::Binary(bytes) => bytes,
                Message::Ping(_) | Message::Pong(_) => continue,
                Message::Close(_) => return Ok(()),
                _ => bail!("unexpected server message"),
            };
            let frame = Frame::decode(&bytes)?;
            ensure!(
                last_sequence.checked_add(1) == Some(frame.sequence),
                "invalid server sequence"
            );
            last_sequence = frame.sequence;
            let submitted = input.submit_scoped(frame.command, session);
            let failed = submitted.is_err();
            permit.send(PendingAck::new(frame.sequence, submitted, INPUT_TIMEOUT));
            if failed {
                return std::future::pending().await;
            }
        }
    };
    tokio::select! {
        biased;
        result = write_acks(&mut ws_tx, ack_rx, session, |text| Message::Text(text.into())) => result,
        result = read => result,
    }
}
