use std::{
    collections::{HashSet, VecDeque},
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    serve::ListenerExt,
};
use futures_util::{Sink, SinkExt, Stream, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::{
    sync::{Mutex, OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    time::Instant as TokioInstant,
};
use url::Url;

use crate::{
    input::{INPUT_TIMEOUT, InputHandle, InputSession, LEASE},
    protocol::{Command, Frame, MAX_FRAME_BYTES},
};

pub(crate) const IO_TIMEOUT: Duration = Duration::from_millis(900);
// The ACK writer can hold one request outside the queue.
pub(crate) const ACK_QUEUE: usize = 31;
const RELAY_WINDOW: usize = 16;
pub(crate) const WS_WRITE_BUFFER: usize = 4096;

pub fn secret() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|error| anyhow!("OS randomness unavailable: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn same_secret(left: &str, right: &str) -> bool {
    left.len() == right.len()
        && left
            .bytes()
            .zip(right.bytes())
            .fold(0, |diff, (a, b)| diff | (a ^ b))
            == 0
}

pub struct Settings {
    pub address: SocketAddr,
    pub public_url: Option<Url>,
    pub no_qr: bool,
    pub backend: Option<InputHandle>,
    pub daemon_token: String,
    pub dry_run: bool,
    pub key: Option<String>,
}

struct Pairing {
    reusable: bool,
    ticket: Option<String>,
    credential: Option<String>,
    attempts: u32,
    window: Instant,
}

struct Owner {
    id: String,
    last_seen: Instant,
    sequence: u32,
    session: Arc<InputSession>,
    backend: Backend,
}

struct RemoteRequest {
    command: Command,
    reply: oneshot::Sender<Result<()>>,
    session: Option<Arc<InputSession>>,
}

struct RemoteLink {
    sender: mpsc::Sender<RemoteRequest>,
    closing: watch::Sender<bool>,
    platform: String,
    dry_run: bool,
}

#[derive(Clone)]
enum Backend {
    Local(InputHandle),
    Relay(Arc<RemoteLink>),
}

impl Backend {
    fn submit(
        &self,
        command: Command,
        session: Option<&Arc<InputSession>>,
    ) -> Result<oneshot::Receiver<Result<()>>> {
        match self {
            Self::Local(input) => match session {
                Some(session) => input.submit_scoped(command, session),
                None => input.submit(command),
            },
            Self::Relay(remote) => {
                ensure!(!*remote.closing.borrow(), "computer daemon is offline");
                let (reply, result) = oneshot::channel();
                remote
                    .sender
                    .try_send(RemoteRequest {
                        command,
                        reply,
                        session: session.cloned(),
                    })
                    .context("daemon queue unavailable")?;
                Ok(result)
            }
        }
    }

    fn timeout(&self) -> Duration {
        match self {
            Self::Local(_) => INPUT_TIMEOUT,
            Self::Relay(_) => IO_TIMEOUT,
        }
    }

    async fn release(&self) -> Result<()> {
        // The unscoped release is queued behind any command already applying or on the wire.
        let result = async {
            tokio::time::timeout(self.timeout(), self.submit(Command::Release, None)?)
                .await
                .context("input release timed out; result is uncertain")?
                .context("input backend disconnected")?
        }
        .await;
        if result.is_err()
            && let Self::Relay(remote) = self
        {
            remote.closing.send_replace(true);
        }
        result
    }
}

struct App {
    pairing: Mutex<Pairing>,
    owner: Mutex<Option<Owner>>,
    owner_lifecycle: Mutex<()>,
    local: Option<InputHandle>,
    remote: Mutex<Option<Arc<RemoteLink>>>,
    daemon_token: String,
    hosts: HashSet<String>,
    dry_run: bool,
    stopping: tokio::sync::watch::Sender<bool>,
}

impl App {
    async fn backend(&self) -> Result<Backend> {
        match &self.local {
            Some(input) => Ok(Backend::Local(input.clone())),
            None => self
                .remote
                .lock()
                .await
                .as_ref()
                .filter(|remote| !*remote.closing.borrow())
                .cloned()
                .map(Backend::Relay)
                .context("computer daemon is offline"),
        }
    }

    async fn claim_owner(&self, id: &str) -> Result<(Backend, Arc<InputSession>, Instant)> {
        let _lifecycle = self.owner_lifecycle.lock().await;
        ensure!(!*self.stopping.borrow(), "server is shutting down");
        ensure!(
            self.owner.lock().await.is_none(),
            "another controller is active"
        );
        let backend = self.backend().await?;
        backend.release().await?;
        let now = Instant::now();
        let session = Arc::new(InputSession::default());
        session.renew(now);
        *self.owner.lock().await = Some(Owner {
            id: id.into(),
            last_seen: now,
            sequence: 0,
            session: session.clone(),
            backend: backend.clone(),
        });
        Ok((backend, session, now + LEASE))
    }

    async fn release_owner(&self, matches: impl FnOnce(&Owner) -> bool) -> bool {
        let _lifecycle = self.owner_lifecycle.lock().await;
        let owner = {
            let mut slot = self.owner.lock().await;
            if !slot.as_ref().is_some_and(matches) {
                return false;
            }
            let owner = slot.take().unwrap();
            owner.session.cancel();
            owner
        };
        if let Err(error) = owner.backend.release().await {
            tracing::error!(%error, "release failed; native watchdog remains active");
        }
        true
    }
}

pub async fn serve(settings: Settings) -> Result<()> {
    let interfaces =
        if_addrs::get_if_addrs().context("cannot enumerate local network interfaces")?;
    let mut hosts: HashSet<String> = ["localhost", "127.0.0.1", "[::1]", "::1"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    for interface in &interfaces {
        hosts.insert(interface.ip().to_string());
        if interface.ip().is_ipv6() {
            hosts.insert(format!("[{}]", interface.ip()));
        }
    }
    if !settings.address.ip().is_unspecified() {
        hosts.insert(settings.address.ip().to_string());
    }
    if let Some(url) = &settings.public_url {
        ensure!(
            matches!(url.scheme(), "http" | "https"),
            "public URL must use HTTP(S)"
        );
        ensure!(
            url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none()
                && url.username().is_empty()
                && url.password().is_none(),
            "public URL must contain only an origin, without credentials, path, query or fragment"
        );
        hosts.insert(
            url.host_str()
                .context("public URL needs a host")?
                .to_owned(),
        );
    }
    let reusable = settings.key.is_some();
    let ticket = match settings.key {
        Some(key) => key,
        None => secret()?,
    };
    let fragment = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("pair", &ticket)
        .finish();
    let (stopping, _) = tokio::sync::watch::channel(false);
    let state = Arc::new(App {
        pairing: Mutex::new(Pairing {
            reusable,
            ticket: Some(ticket.clone()),
            credential: None,
            attempts: 0,
            window: Instant::now(),
        }),
        owner: Mutex::new(None),
        owner_lifecycle: Mutex::new(()),
        local: settings.backend,
        remote: Mutex::new(None),
        daemon_token: settings.daemon_token,
        hosts,
        dry_run: settings.dry_run,
        stopping,
    });
    let router = Router::new()
        .route("/", get(index))
        .route("/app.js", get(app_js))
        .route("/style.css", get(css))
        .route("/api/pair", post(pair))
        .route("/health", get(health))
        .route("/ws/control", get(control_upgrade))
        .route("/ws/daemon", get(daemon_upgrade))
        .fallback(|| async { StatusCode::NOT_FOUND })
        .layer(DefaultBodyLimit::max(2048))
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind(settings.address).await?;
    let port = listener.local_addr()?.port();
    let mut urls = Vec::new();
    if let Some(url) = settings.public_url {
        urls.push(url.to_string());
    } else {
        if settings.address.ip().is_unspecified() {
            for interface in interfaces {
                if let IpAddr::V4(ip) = interface.ip()
                    && !ip.is_loopback()
                    && !urls.contains(&format!("http://{ip}:{port}/"))
                {
                    urls.push(format!("http://{ip}:{port}/"));
                }
            }
        }
        let host = if settings.address.ip().is_unspecified() {
            IpAddr::from([127, 0, 0, 1])
        } else {
            settings.address.ip()
        };
        urls.push(format!("http://{}/", SocketAddr::new(host, port)));
    }
    println!(
        "\nWeb Controller — {}",
        if state.dry_run { "DRY RUN" } else { "READY" }
    );
    if reusable {
        println!(
            "Custom key enabled: reusable pairing, no expiry. This link grants keyboard access; do not share it."
        );
    } else {
        println!("Pair once (no expiry). This link grants keyboard access; do not share it.");
    }
    for url in &urls {
        println!("PAIR_URL={url}#{fragment}");
    }
    if !settings.no_qr {
        let code = qrcode::QrCode::new(format!("{}#{fragment}", urls[0]))?;
        println!(
            "{}",
            code.render::<qrcode::render::unicode::Dense1x2>()
                .dark_color(qrcode::render::unicode::Dense1x2::Light)
                .light_color(qrcode::render::unicode::Dense1x2::Dark)
                .build()
        );
    }
    println!("HTTP/WS is unencrypted: use only on a trusted LAN, or configure HTTPS termination.");
    if state.local.is_none() {
        println!("Relay mode: waiting for an authenticated daemon.");
        if state.daemon_token.is_empty() {
            bail!("relay mode requires a daemon token");
        }
    }
    let monitor_state = state.clone();
    let monitor = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(100));
        loop {
            interval.tick().await;
            let expired = |owner: &Owner| owner.last_seen.elapsed() >= LEASE;
            let has_expired = monitor_state
                .owner
                .lock()
                .await
                .as_ref()
                .is_some_and(expired);
            if has_expired && monitor_state.release_owner(expired).await {
                tracing::warn!("controller lease expired; held keys released");
            }
        }
    });
    let shutdown_state = state.clone();
    let result = axum::serve(
        listener.tap_io(|socket| {
            if let Err(error) = socket.set_nodelay(true) {
                tracing::warn!(%error, "could not enable TCP_NODELAY on accepted connection");
            }
        }),
        router,
    )
    .with_graceful_shutdown(async move {
        if let Err(error) = crate::shutdown_signal().await {
            tracing::error!(%error, "shutdown signal handler failed");
        }
        shutdown_state.stopping.send_replace(true);
        shutdown_state.release_owner(|_| true).await;
    })
    .await;
    monitor.abort();
    result.context("HTTP server failed")
}

async fn guard(
    State(state): State<Arc<App>>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let host = request
        .headers()
        .get("host")
        .and_then(|host| host.to_str().ok())
        .and_then(|host| Url::parse(&format!("http://{host}")).ok());
    if !host
        .as_ref()
        .and_then(Url::host_str)
        .is_some_and(|host| state.hosts.contains(host))
    {
        return (StatusCode::FORBIDDEN, "host not allowed").into_response();
    }
    if let Some(origin) = request.headers().get("origin") {
        let valid = origin
            .to_str()
            .ok()
            .and_then(|origin| Url::parse(origin).ok())
            .is_some_and(|origin| {
                let host = host.as_ref().expect("host checked above");
                matches!(origin.scheme(), "http" | "https")
                    && origin.host_str() == host.host_str()
                    && origin.port_or_known_default()
                        == request
                            .headers()
                            .get("host")
                            .and_then(|value| value.to_str().ok())
                            .and_then(|value| {
                                Url::parse(&format!("{}://{value}", origin.scheme())).ok()
                            })
                            .and_then(|url| url.port_or_known_default())
            });
        if !valid {
            return (StatusCode::FORBIDDEN, "origin not allowed").into_response();
        }
    }
    let mut response = next.run(request).await;
    for (name, value) in [
        ("cache-control", "no-store"),
        ("referrer-policy", "no-referrer"),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        (
            "content-security-policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        ),
    ] {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    response
}

async fn index() -> impl IntoResponse {
    axum::response::Html(include_str!("../web/index.html"))
}

async fn app_js() -> impl IntoResponse {
    (
        [("content-type", "text/javascript; charset=utf-8")],
        include_str!("../web/dist/app.js"),
    )
}

async fn css() -> impl IntoResponse {
    (
        [("content-type", "text/css; charset=utf-8")],
        include_str!("../web/dist/style.css"),
    )
}

async fn health(State(state): State<Arc<App>>) -> Json<serde_json::Value> {
    let remote = state.remote.lock().await;
    let dry_run = if state.local.is_some() {
        Some(state.dry_run)
    } else {
        remote.as_ref().map(|remote| remote.dry_run)
    };
    Json(serde_json::json!({
        "status": "ok",
        "protocol": 1,
        "mode": if state.local.is_some() { "local" } else { "relay" },
        "daemon_online": state.local.is_some() || remote.is_some(),
        "dry_run": dry_run,
    }))
}

#[derive(Deserialize)]
struct PairRequest {
    ticket: String,
}

async fn pair(
    State(state): State<Arc<App>>,
    headers: HeaderMap,
    Json(request): Json<PairRequest>,
) -> Response {
    if !headers.contains_key("origin") {
        return (StatusCode::FORBIDDEN, "origin required").into_response();
    }
    let mut pairing = state.pairing.lock().await;
    if pairing.window.elapsed() >= Duration::from_secs(60) {
        pairing.attempts = 0;
        pairing.window = Instant::now();
    }
    pairing.attempts += 1;
    if pairing.attempts > 10 {
        return (StatusCode::TOO_MANY_REQUESTS, "too many pairing attempts").into_response();
    }
    if !pairing
        .ticket
        .as_ref()
        .is_some_and(|ticket| same_secret(ticket, &request.ticket))
    {
        return (StatusCode::UNAUTHORIZED, "pairing link used or invalid").into_response();
    }
    if let Some(token) = &pairing.credential {
        return Json(serde_json::json!({ "token": token })).into_response();
    }
    match secret() {
        Ok(token) => {
            if !pairing.reusable {
                pairing.ticket = None;
            }
            pairing.credential = Some(token.clone());
            Json(serde_json::json!({ "token": token })).into_response()
        }
        Err(error) => {
            tracing::error!(%error, "could not issue pairing credential");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn socket_limits(ws: WebSocketUpgrade) -> WebSocketUpgrade {
    ws.max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .write_buffer_size(WS_WRITE_BUFFER)
        .max_write_buffer_size(64 * 1024)
}

async fn control_upgrade(
    State(state): State<Arc<App>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !headers.contains_key("origin") {
        return (StatusCode::FORBIDDEN, "origin required").into_response();
    }
    socket_limits(ws)
        .on_upgrade(move |socket| async move {
            if let Err(error) = control(socket, state).await {
                tracing::debug!(%error, "controller disconnected");
            }
        })
        .into_response()
}

#[derive(Deserialize)]
struct Hello {
    token: String,
    platform: Option<String>,
    dry_run: Option<bool>,
}

#[derive(Deserialize)]
struct Ack {
    kind: String,
    sequence: u32,
    ok: bool,
    error: Option<String>,
}

pub(crate) struct PendingAck {
    sequence: u32,
    result: oneshot::Receiver<Result<()>>,
    deadline: TokioInstant,
}

impl PendingAck {
    pub(crate) fn new(
        sequence: u32,
        result: Result<oneshot::Receiver<Result<()>>>,
        timeout: Duration,
    ) -> Self {
        let result = result.unwrap_or_else(|error| {
            let (reply, result) = oneshot::channel();
            let _ = reply.send(Err(error));
            result
        });
        Self {
            sequence,
            result,
            deadline: TokioInstant::now() + timeout,
        }
    }
}

pub(crate) async fn write_acks<S, M>(
    socket: &mut S,
    mut receiver: mpsc::Receiver<PendingAck>,
    session: &InputSession,
    text: impl Fn(String) -> M,
) -> Result<()>
where
    S: Sink<M> + Unpin,
    S::Error: std::error::Error + Send + Sync + 'static,
{
    let mut peeked: Option<PendingAck> = None;
    loop {
        let mut current = match peeked.take() {
            Some(pending) => pending,
            None => match receiver.recv().await {
                Some(pending) => pending,
                None => return Ok(()),
            },
        };
        let mut result = match tokio::time::timeout_at(current.deadline, &mut current.result).await
        {
            Ok(result) => result
                .context("input request canceled")
                .and_then(|result| result),
            Err(_) => Err(anyhow!("input ACK timed out; result is uncertain")),
        };
        tokio::time::timeout(IO_TIMEOUT, async {
            let mut batched = 0;
            loop {
                let sequence = current.sequence;
                let payload = if let Err(error) = &result {
                    session.cancel();
                    serde_json::json!({
                        "kind":"ack", "sequence":sequence, "ok":false, "error":error.to_string()
                    })
                    .to_string()
                } else {
                    format!(r#"{{"kind":"ack","sequence":{sequence},"ok":true}}"#)
                };
                socket.feed(text(payload)).await?;
                batched += 1;
                if result.is_err() || batched > ACK_QUEUE {
                    break;
                }
                let Ok(mut next) = receiver.try_recv() else {
                    break;
                };
                match next.result.try_recv() {
                    Ok(ready) => result = ready,
                    Err(oneshot::error::TryRecvError::Empty) => {
                        peeked = Some(next);
                        break;
                    }
                    Err(oneshot::error::TryRecvError::Closed) => {
                        result = Err(anyhow!("input request canceled"));
                    }
                }
                current = next;
            }
            socket.flush().await?;
            result
        })
        .await
        .context("websocket ACK send timed out")??;
    }
}

async fn send_json(socket: &mut WebSocket, value: &impl Serialize) -> Result<()> {
    tokio::time::timeout(
        IO_TIMEOUT,
        socket.send(Message::Text(serde_json::to_string(value)?.into())),
    )
    .await
    .context("websocket send timed out")??;
    Ok(())
}

async fn first_hello(socket: &mut WebSocket) -> Result<Hello> {
    let message = tokio::time::timeout(Duration::from_secs(3), socket.recv())
        .await
        .context("authentication timed out")?
        .context("connection closed before authentication")??;
    let Message::Text(text) = message else {
        bail!("expected authentication message");
    };
    ensure!(text.len() <= 256, "authentication message too large");
    serde_json::from_str(&text).context("invalid authentication message")
}

async fn control(mut socket: WebSocket, state: Arc<App>) -> Result<()> {
    let mut stopping = state.stopping.subscribe();
    let hello = first_hello(&mut socket).await?;
    let valid = state
        .pairing
        .lock()
        .await
        .credential
        .as_ref()
        .is_some_and(|credential| same_secret(credential, &hello.token));
    if !valid {
        send_json(
            &mut socket,
            &serde_json::json!({"kind":"error", "error":"unauthorized"}),
        )
        .await?;
        bail!("invalid controller credential");
    }
    let id = secret()?;
    let (backend, session, expires_at) = match state.claim_owner(&id).await {
        Ok(owner) => owner,
        Err(error) => {
            send_json(
                &mut socket,
                &serde_json::json!({"kind":"error", "error":error.to_string()}),
            )
            .await?;
            return Err(error);
        }
    };
    let (platform, dry_run, transport) = match &backend {
        Backend::Local(_) => (std::env::consts::OS, state.dry_run, "direct"),
        Backend::Relay(remote) => (remote.platform.as_str(), remote.dry_run, "relay"),
    };
    if let Err(error) = send_json(
        &mut socket,
        &serde_json::json!({
            "kind":"ready", "session":id, "protocol":1,
            "platform":platform, "dry_run":dry_run, "transport":transport,
            "lease_ms":LEASE.as_millis()
        }),
    )
    .await
    {
        state.release_owner(|owner| owner.id == id).await;
        return Err(error);
    }
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (ack_tx, ack_rx) = mpsc::channel(ACK_QUEUE);
    let result = {
        let read = async {
            let mut deadline = TokioInstant::from_std(expires_at);
            loop {
                let permit = tokio::time::timeout_at(deadline, ack_tx.reserve())
                    .await
                    .context("controller idle timeout")?
                    .context("ACK writer stopped")?;
                let message = tokio::time::timeout_at(deadline, ws_rx.next())
                    .await
                    .context("controller idle timeout")?;
                let Some(message) = message else {
                    return Ok(());
                };
                let bytes = match message? {
                    Message::Binary(bytes) => bytes,
                    Message::Close(_) => return Ok(()),
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Text(_) => bail!("expected binary control frame"),
                };
                let frame = Frame::decode(&bytes)?;
                {
                    let mut owner = state.owner.lock().await;
                    let current = owner.as_mut().context("control lease expired")?;
                    ensure!(current.id == id, "control ownership changed");
                    let now = Instant::now();
                    ensure!(
                        now.duration_since(current.last_seen) < LEASE,
                        "control lease expired"
                    );
                    ensure!(
                        current.sequence.checked_add(1) == Some(frame.sequence),
                        "non-contiguous sequence; reconnect without replay"
                    );
                    current.sequence = frame.sequence;
                    current.last_seen = now;
                    session.renew(now);
                    deadline = TokioInstant::from_std(now + LEASE);
                }
                let submitted = backend.submit(frame.command, Some(&session));
                let failed = submitted.is_err();
                permit.send(PendingAck::new(
                    frame.sequence,
                    submitted,
                    backend.timeout(),
                ));
                if failed {
                    return std::future::pending().await;
                }
            }
        };
        tokio::select! {
            biased;
            result = write_acks(&mut ws_tx, ack_rx, &session, |text| Message::Text(text.into())) => result,
            _ = stopping.wait_for(|stopping| *stopping) => Ok(()),
            result = read => result,
        }
    };
    session.cancel();
    state.release_owner(|owner| owner.id == id).await;
    let _ = tokio::time::timeout(IO_TIMEOUT, ws_tx.close()).await;
    result
}

async fn daemon_upgrade(State(state): State<Arc<App>>, ws: WebSocketUpgrade) -> Response {
    if state.local.is_some() {
        return StatusCode::NOT_FOUND.into_response();
    }
    socket_limits(ws)
        .on_upgrade(move |socket| async move {
            if let Err(error) = remote_socket(socket, state).await {
                tracing::warn!(%error, "daemon connection ended");
            }
        })
        .into_response()
}

async fn remote_socket(mut socket: WebSocket, state: Arc<App>) -> Result<()> {
    let mut stopping = state.stopping.subscribe();
    let hello = first_hello(&mut socket).await?;
    ensure!(
        same_secret(&state.daemon_token, &hello.token),
        "invalid daemon credential"
    );
    let platform = hello.platform.context("daemon platform is required")?;
    ensure!(
        matches!(platform.as_str(), "macos" | "windows" | "linux"),
        "unsupported daemon platform"
    );
    let dry_run = hello.dry_run.context("daemon dry_run flag is required")?;
    // Keep an extra queue slot for cleanup even when all controller slots are in use.
    let (sender, receiver) = mpsc::channel(ACK_QUEUE + 2);
    let (closing, mut close) = watch::channel(false);
    let link = Arc::new(RemoteLink {
        sender,
        closing,
        platform,
        dry_run,
    });
    {
        let mut remote = state.remote.lock().await;
        ensure!(remote.is_none(), "a daemon is already connected");
        send_json(&mut socket, &serde_json::json!({"kind":"ready"})).await?;
        *remote = Some(link.clone());
    }
    tracing::info!("daemon connected");
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (pending_tx, pending_rx) = mpsc::channel(RELAY_WINDOW);
    let result = tokio::select! {
        biased;
        _ = stopping.wait_for(|stopping| *stopping) => Ok(()),
        _ = close.wait_for(|closing| *closing) => Ok(()),
        result = read_remote(&mut ws_rx, pending_rx) => result,
        result = write_remote(&mut ws_tx, receiver, pending_tx) => result,
    };
    link.closing.send_replace(true);
    // Closing a SplitSink can flush buffered commands. On failure, drop the transport instead.
    drop((ws_tx, ws_rx));
    let mut remote = state.remote.lock().await;
    if remote
        .as_ref()
        .is_some_and(|current| Arc::ptr_eq(current, &link))
    {
        *remote = None;
    }
    result
}

struct RemotePending {
    sequence: u32,
    reply: oneshot::Sender<Result<()>>,
    deadline: TokioInstant,
    _slot: OwnedSemaphorePermit,
}

async fn write_remote(
    socket: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    mut receiver: mpsc::Receiver<RemoteRequest>,
    pending: mpsc::Sender<RemotePending>,
) -> Result<()> {
    let slots = Arc::new(Semaphore::new(RELAY_WINDOW));
    let mut sequence = 0_u32;
    let mut interval = tokio::time::interval(Duration::from_millis(350));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let (slot, request) = tokio::select! {
            biased;
            _ = interval.tick() => {
                // This is a transport ping, not a control lease renewal.
                tokio::time::timeout(IO_TIMEOUT, socket.send(Message::Ping(vec![].into()))).await??;
                continue;
            }
            next = async { (slots.clone().acquire_owned().await, receiver.recv().await) } => next,
        };
        let Some(mut request) = request else {
            return Ok(());
        };
        let mut slot = slot?;
        tokio::time::timeout(IO_TIMEOUT, async {
            let mut wrote = false;
            for index in 0..RELAY_WINDOW {
                let live = match &request.session {
                    Some(session) => {
                        !request.reply.is_closed() && session.is_active(Instant::now())
                    }
                    None => true, // An unscoped release is the cleanup fence.
                };
                if live {
                    sequence = sequence
                        .checked_add(1)
                        .context("daemon sequence exhausted")?;
                    let frame = Frame {
                        sequence,
                        command: request.command,
                    };
                    pending
                        .try_send(RemotePending {
                            sequence,
                            reply: request.reply,
                            deadline: TokioInstant::now() + IO_TIMEOUT,
                            _slot: slot,
                        })
                        .context("daemon ACK queue unavailable")?;
                    socket.feed(Message::Binary(frame.encode().into())).await?;
                    wrote = true;
                } else {
                    drop(slot);
                }
                if index + 1 == RELAY_WINDOW {
                    break;
                }
                let Ok(next_slot) = slots.clone().try_acquire_owned() else {
                    break;
                };
                let Ok(next) = receiver.try_recv() else { break };
                slot = next_slot;
                request = next;
            }
            if wrote {
                socket.flush().await?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("daemon send timed out")??;
    }
}

async fn read_remote(
    socket: &mut (impl Stream<Item = Result<Message, axum::Error>> + Unpin),
    mut pending: mpsc::Receiver<RemotePending>,
) -> Result<()> {
    let mut expected = VecDeque::<RemotePending>::with_capacity(RELAY_WINDOW);
    loop {
        let timeout = async {
            match expected.front() {
                Some(next) => tokio::time::sleep_until(next.deadline).await,
                None => std::future::pending().await,
            }
        };
        let incoming = tokio::select! {
            biased;
            next = pending.recv() => {
                let Some(next) = next else { bail!("daemon writer stopped") };
                expected.push_back(next);
                continue;
            }
            _ = timeout => {
                let error = "daemon ACK timed out; result is uncertain";
                let _ = expected.pop_front().unwrap().reply.send(Err(anyhow!("{error}")));
                bail!("{error}");
            }
            incoming = socket.next() => incoming,
        };
        match incoming.context("daemon disconnected")?? {
            Message::Ping(_) | Message::Pong(_) => {}
            Message::Close(_) => bail!("daemon disconnected"),
            Message::Text(text) => {
                let request = expected
                    .pop_front()
                    .context("unexpected unsolicited daemon ACK")?;
                let result = (|| {
                    let ack: Ack = serde_json::from_str(&text)?;
                    ensure!(
                        ack.kind == "ack" && ack.sequence == request.sequence,
                        "invalid daemon ACK"
                    );
                    ensure!(
                        ack.ok,
                        "{}",
                        ack.error.as_deref().unwrap_or("daemon input failed")
                    );
                    Ok::<_, anyhow::Error>(())
                })();
                let failed = result.is_err();
                let _ = request.reply.send(result);
                ensure!(!failed, "daemon command failed; closing transport");
            }
            _ => bail!("unexpected daemon reply"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        convert::Infallible,
        pin::Pin,
        task::{Context as TaskContext, Poll},
    };

    #[derive(Default)]
    struct RecordingSink {
        messages: Vec<String>,
        flushes: usize,
    }

    impl Sink<String> for RecordingSink {
        type Error = Infallible;

        fn poll_ready(
            self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            Poll::Ready(Ok(()))
        }

        fn start_send(mut self: Pin<&mut Self>, message: String) -> Result<(), Self::Error> {
            self.messages.push(message);
            Ok(())
        }

        fn poll_flush(
            mut self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.flushes += 1;
            Poll::Ready(Ok(()))
        }

        fn poll_close(
            self: Pin<&mut Self>,
            context: &mut TaskContext<'_>,
        ) -> Poll<Result<(), Self::Error>> {
            self.poll_flush(context)
        }
    }

    #[tokio::test]
    async fn ready_acks_flush_together_and_stop_at_the_first_failure() {
        let session = InputSession::default();
        let (sender, receiver) = mpsc::channel(ACK_QUEUE);
        for sequence in 1..=4 {
            let (reply, result) = oneshot::channel();
            reply
                .send(if sequence == 3 {
                    Err(anyhow!("input failed"))
                } else {
                    Ok(())
                })
                .unwrap();
            sender
                .try_send(PendingAck::new(sequence, Ok(result), INPUT_TIMEOUT))
                .unwrap();
        }
        let mut sink = RecordingSink::default();
        assert!(
            write_acks(&mut sink, receiver, &session, |text| text)
                .await
                .is_err()
        );
        assert_eq!(sink.flushes, 1);
        let acks: Vec<_> = sink
            .messages
            .iter()
            .map(|message| serde_json::from_str::<Ack>(message).unwrap())
            .collect();
        assert_eq!(
            acks.iter()
                .map(|ack| (ack.sequence, ack.ok))
                .collect::<Vec<_>>(),
            [(1, true), (2, true), (3, false)]
        );
        assert_eq!(acks[2].error.as_deref(), Some("input failed"));
        assert!(!session.is_active(Instant::now()));
    }
}
