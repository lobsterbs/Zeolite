//! zeolite-server: the standalone Zeolite server library.
//!
//! Two jobs:
//! 1. Static-host the built engine app (SW, bootstrap, rewriter wasm).
//! 2. Upgrade `GET /wisp/` to the Wisp v2.1 protocol and relay TCP and UDP.
//!
//! The wisp protocol itself comes from this workspace's `wisp-core`
//! crate: framing, packets and the server handshake state machine are
//! reused, not reimplemented. This crate only owns the sockets, the
//! destination policy, limits, lifecycle and logging.
//!
//! Security boundary: arbitrary wisp clients may only reach destinations
//! that pass `policy::DestinationPolicy` (checked before connect AND on
//! every resolved address, to beat DNS rebinding). Loopback, private,
//! link-local, unique-local and cloud-metadata destinations are closed
//! with reason 0x48 (Blocked).
//!
//! 2026-10-07 audit round: wisp auth is enforced on every handshake
//! path, the default bind is loopback, the upgrade checks Origin, and
//! auth configuration fails closed (see docs/security.md).

pub mod dns;
pub mod policy;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::{
    extract::{connect_info::ConnectInfo, RawQuery, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::get,
    Router,
};
use bytes::BytesMut;
use futures::{SinkExt, StreamExt};
use kdl::{KdlDocument, KdlNode, KdlValue};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{mpsc, Notify};
use wisp_core::extension::{motd_server, password_auth_server, ExtensionId};
use wisp_core::{encode_packet, CloseReason, Frame, Packet, ServerHandshake, StreamKind};
use wisp_extensions::{KeyAuth, PasswordAuth};

/// Sender into the single WebSocket (shared by the session loop and all
/// per-stream relay tasks). Bounded: relay tasks await when the client
/// is slow, which is exactly the backpressure we want.
type WsTx = mpsc::Sender<Message>;

/// Per-stream send window shared between the session loop (which grants
/// credits from client CONTINUE packets) and the TCP relay reader (which
/// spends one credit per DATA packet). `Notify` wakes a reader that ran
/// out of credits.
#[derive(Default)]
pub struct Window {
    credits: Mutex<u32>,
    notified: Notify,
}

impl Window {
    fn get(&self) -> u32 {
        *self.credits.lock().expect("window lock")
    }

    /// Grant credits (client CONTINUE) and wake any waiting reader.
    fn grant(&self, n: u32) {
        {
            let mut g = self.credits.lock().expect("window lock");
            // The protocol counts buffer slots, not a delta; the client
            // tells us how much room it has in total right now.
            *g = n;
        }
        self.notified.notify_one();
    }

    fn take(&self) -> bool {
        let mut g = self.credits.lock().expect("window lock");
        if *g == 0 {
            return false;
        }
        *g -= 1;
        true
    }
}

/// #183: per-stream byte budget for client-to-server DATA. The input
/// channel counts messages, not bytes, so one connection could buffer
/// ~8 GiB in 64-slot channels of 512 KiB frames. Every queued byte is
/// charged here and discharged when the relay consumes it; a stream
/// past its cap is closed Throttled. settle() hands everything back
/// when the stream ends (close, reap, teardown).
struct StreamBudget {
    /// Bytes queued but not yet consumed by this stream's relay.
    queued: AtomicU64,
    /// The server-wide queue (Shared::server_queued).
    conn: Arc<AtomicU64>,
    /// DATA frames consumed since the last CONTINUE grant (#196).
    consumed: AtomicU32,
}

impl StreamBudget {
    fn new(conn: Arc<AtomicU64>) -> Self {
        Self {
            queued: AtomicU64::new(0),
            conn,
            consumed: AtomicU32::new(0),
        }
    }

    /// Account n queued bytes; false when either cap is crossed.
    fn charge(&self, n: usize) -> bool {
        let n = n as u64;
        let q = self.queued.fetch_add(n, Ordering::Relaxed) + n;
        if q > STREAM_QUEUE_BYTES {
            self.queued.fetch_sub(n, Ordering::Relaxed);
            return false;
        }
        let c = self.conn.fetch_add(n, Ordering::Relaxed) + n;
        if c > SERVER_QUEUE_BYTES {
            self.conn.fetch_sub(n, Ordering::Relaxed);
            self.queued.fetch_sub(n, Ordering::Relaxed);
            return false;
        }
        true
    }

    /// n queued bytes reached their socket: hand them back.
    fn discharge(&self, n: usize) {
        let n = n as u64;
        // #350: clamped, never wrapping: a discharge racing a settle
        // (close_stream on one worker while a finished write_all has
        // not run discharge yet on another) used to wrap the
        // counters, after which charge() refused every DATA until
        // restart.
        sub_clamped(&self.queued, n);
        sub_clamped(&self.conn, n);
        self.consumed.fetch_add(1, Ordering::Relaxed);
    }

    /// #196: a fresh window is owed once at least half the initial
    /// buffer's worth of frames was consumed. Edge-triggered.
    fn grant_due(&self) -> bool {
        // ponytail: load-then-clear, not swap: the relay polls after
        // every frame, and a destructive swap would zero the count
        // before it ever reaches the threshold.
        let hit =
            self.consumed.load(Ordering::Relaxed) >= wisp_core::handshake::INITIAL_BUFFER_SIZE / 2;
        if hit {
            self.consumed.store(0, Ordering::Relaxed);
        }
        hit
    }

    /// Hand every still-queued byte back (stream end, abort, reap).
    fn settle(&self) {
        let left = self.queued.swap(0, Ordering::Relaxed);
        if left > 0 {
            // #350: clamped for the same discharge/settle race.
            sub_clamped(&self.conn, left);
        }
    }
}

/// #350: subtract n, clamped at zero. A plain fetch_sub wraps on the
/// discharge-after-settle race and permanently wedges the budget;
/// the clamp turns the narrow race into a transient accounting
/// wobble that the next charge/discharge corrects.
fn sub_clamped(v: &AtomicU64, n: u64) {
    let mut cur = v.load(Ordering::Relaxed);
    loop {
        if cur == 0 {
            return;
        }
        let next = cur - n.min(cur);
        match v.compare_exchange_weak(cur, next, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => return,
            Err(actual) => cur = actual,
        }
    }
}

/// Per-stream queued-byte cap and the server-wide queue cap (#183).
const STREAM_QUEUE_BYTES: u64 = 1024 * 1024;
const SERVER_QUEUE_BYTES: u64 = 128 * 1024 * 1024;

/// #352: cap on concurrently open relay streams server-wide. Every
/// stream holds exactly one socket, so the per-connection limits
/// alone (defaults: 256 conns x 256 streams = 65,536 sockets) could
/// outrun the process file-descriptor table and take accept() down
/// for every client, not only the abuser. 4096 sits under typical
/// container fd limits; the refusal reuses the Throttled close, the
/// same signal the per-connection cap sends.
const MAX_OPEN_STREAMS: usize = 4096;

/// Grace window for existing streams once max_conn_duration is hit:
/// they finish on their own; past it the connection closes Throttled
/// (the reconnect-me reason) whether streams remain or not.
const DRAIN_GRACE: Duration = Duration::from_secs(60);

/// One open wisp stream: the input channel (wisp DATA -> socket), the
/// relay task handle (aborting it tears the socket down) and shared
/// bookkeeping for the idle/idle-cap sweeps.
struct StreamEntry {
    kind: StreamKind,
    input: mpsc::Sender<Vec<u8>>,
    task: tokio::task::JoinHandle<()>,
    window: Arc<Window>,
    /// #183: queued-byte budget charged by the session loop and
    /// discharged by this stream's relay.
    budget: Arc<StreamBudget>,
    last_active: Arc<Mutex<Instant>>,
    /// UDP byte/packet counters (TCP leaves them at zero).
    udp_bytes: Arc<AtomicU64>,
    udp_packets: Arc<AtomicU64>,
}

/// Why a CONNECT failed; maps to a wisp CloseReason for the client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectFailure {
    Blocked,
    Dns,
    /// NXDOMAIN/SERVFAIL from both pinned resolvers: the domain is
    /// DNS-filtered or does not exist. Its own variant so the relay
    /// log names the class; the wire reason stays UnreachableHost.
    DnsNotFound,
    Timeout,
    Refused,
    Network,
}

impl ConnectFailure {
    pub fn reason(self) -> CloseReason {
        match self {
            Self::Blocked => CloseReason::Blocked,
            Self::Dns | Self::DnsNotFound => CloseReason::UnreachableHost,
            Self::Timeout => CloseReason::ConnectTimedOut,
            Self::Refused => CloseReason::ConnectionRefused,
            Self::Network => CloseReason::NetworkError,
        }
    }
}

/// Resolve -> validate EVERY address -> connect, under ONE overall
/// deadline. DNS gets the full budget, then every candidate address
/// shares what remains: a host whose many addresses are all
/// unroutable used to cost N x connect_timeout (bug-scout fix), so
/// the whole connect is capped at one timeout.
pub async fn connect_validated(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    match tokio::time::timeout(
        connect_timeout,
        connect_validated_steps(dest, hostname, port, connect_timeout),
    )
    .await
    {
        Ok(r) => r,
        Err(_) => Err(ConnectFailure::Timeout),
    }
}

/// The resolve -> validate -> connect steps; the caller owns the
/// overall deadline. The address that is actually connected is the
/// one that was validated, so a DNS rebinding answer that resolves
/// to private space is rejected, never connected.
async fn connect_validated_steps(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    if dest.check_hostname(hostname) == policy::Verdict::Block {
        return Err(ConnectFailure::Blocked);
    }
    let addrs =
        match tokio::time::timeout(connect_timeout, crate::dns::lookup(hostname, port)).await {
            Ok(Ok(list)) => list,
            Ok(Err(crate::dns::LookupError::NotFound)) => {
                tracing::info!(
                    hostname,
                    "dns filtered or not found: NXDOMAIN/SERVFAIL from both pinned providers"
                );
                return Err(ConnectFailure::DnsNotFound);
            }
            Ok(Err(_)) => return Err(ConnectFailure::Dns),
            Err(_) => return Err(ConnectFailure::Timeout),
        };
    let allowed: Vec<SocketAddr> = addrs
        .into_iter()
        .filter(|a| dest.check_ip(&a.ip()) == policy::Verdict::Allow)
        .collect();
    if allowed.is_empty() {
        return Err(ConnectFailure::Blocked);
    }
    race_connect(allowed, connect_timeout).await
}

/// Race the allowed candidate addresses: the first starts at once,
/// address i starts i x CONNECT_STAGGER later, first success wins.
/// A blackholed first address (multi-IP CDN hosts, dual-stack) used
/// to hold every later candidate hostage behind the full connect
/// timeout, so whether a reachable site loaded depended on resolver
/// order. Refused (a definitive no from one hop) outranks Timeout
/// when every attempt failed; the overall deadline stays with the
/// caller.
const CONNECT_STAGGER: Duration = Duration::from_millis(250);

type ConnectAttempt =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<TcpStream, ConnectFailure>> + Send>>;

async fn race_connect(
    addrs: Vec<SocketAddr>,
    connect_timeout: Duration,
) -> Result<TcpStream, ConnectFailure> {
    let mut attempts: Vec<ConnectAttempt> = addrs
        .into_iter()
        .enumerate()
        .map(|(i, addr)| {
            Box::pin(async move {
                if i > 0 {
                    tokio::time::sleep(CONNECT_STAGGER * i as u32).await;
                }
                match tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await {
                    Ok(Ok(s)) => {
                        let _ = s.set_nodelay(true);
                        Ok(s)
                    }
                    Ok(Err(_)) => Err(ConnectFailure::Refused),
                    Err(_) => Err(ConnectFailure::Timeout),
                }
            })
                as std::pin::Pin<
                    Box<dyn std::future::Future<Output = Result<TcpStream, ConnectFailure>> + Send>,
                >
        })
        .collect();
    let mut refused = false;
    while !attempts.is_empty() {
        let (res, _idx, rest) = futures::future::select_all(attempts).await;
        attempts = rest;
        match res {
            Ok(s) => return Ok(s),
            Err(ConnectFailure::Refused) => refused = true,
            Err(_) => {}
        }
    }
    Err(if refused {
        ConnectFailure::Refused
    } else {
        ConnectFailure::Timeout
    })
}

/// Same resolve-then-validate flow for UDP destinations.
pub async fn udp_dest_validated(
    dest: &policy::DestinationPolicy,
    hostname: &str,
    port: u16,
    connect_timeout: Duration,
) -> Result<SocketAddr, ConnectFailure> {
    if dest.check_hostname(hostname) == policy::Verdict::Block {
        return Err(ConnectFailure::Blocked);
    }
    let addrs =
        match tokio::time::timeout(connect_timeout, crate::dns::lookup(hostname, port)).await {
            Ok(Ok(list)) => list,
            Ok(Err(crate::dns::LookupError::NotFound)) => {
                tracing::info!(
                    hostname,
                    "dns filtered or not found: NXDOMAIN/SERVFAIL from both pinned providers"
                );
                return Err(ConnectFailure::DnsNotFound);
            }
            Ok(Err(_)) => return Err(ConnectFailure::Dns),
            Err(_) => return Err(ConnectFailure::Timeout),
        };
    for addr in addrs {
        if dest.check_ip(&addr.ip()) == policy::Verdict::Block {
            continue;
        }
        return Ok(addr);
    }
    Err(ConnectFailure::Blocked)
}

/// Limits and configuration. Values from the environment are clamped
/// to a safe minimum so a typo cannot disable a limit entirely; auth
/// values fail closed (see `auth_config`).
#[derive(Debug, Clone)]
pub struct Config {
    /// Bind address. Loopback by default: the server is an open relay
    /// to the public internet, so binding every interface is an
    /// explicit operator decision (ZL_BIND=0.0.0.0 or a config file).
    pub bind: String,
    pub port: u16,
    pub static_dir: String,
    pub max_connections: usize,
    /// Per-peer-IP connection cap; 0 = unlimited. Off by default
    /// because a reverse proxy (Render) collapses every peer into one
    /// address and the cap would then be a global one.
    pub max_connections_per_ip: usize,
    /// Number of trusted reverse-proxy hops in front of the server.
    /// 0 (default) = every per-IP bucket keys on the socket peer,
    /// which behind a proxy collapses every user into one address.
    /// N > 0 = the per-IP key is taken from X-Forwarded-For at depth
    /// N (client-supplied entries in front of it are discarded). Only
    /// ever set this behind a proxy you control: without one, clients
    /// can spoof their per-IP bucket.
    pub trusted_proxy_hops: usize,
    pub max_streams_per_conn: usize,
    pub connect_timeout: Duration,
    /// #182: a client must complete the wisp handshake within this
    /// bound or the connection is dropped (env HANDSHAKE_TIMEOUT,
    /// kdl handshake_timeout).
    pub handshake_timeout: Duration,
    pub stream_idle_timeout: Duration,
    pub max_conn_duration: Duration,
    pub max_udp_datagram: usize,
    pub max_udp_bytes: u64,
    pub max_udp_packets: u64,
    pub max_ws_message: usize,
    pub motd: Option<String>,
    /// (username, password) for wisp password auth (extension 0x02).
    pub password: Option<(String, String)>,
    /// Hex-encoded Ed25519 verifying key for wisp key auth (0x03).
    pub key_hex: Option<String>,
    /// Identity a key-auth client must send with its signature
    /// (#211). Configurable (ZL_WISP_KEY_USER / kdl `key_user`),
    /// default "user" so existing clients keep working.
    pub key_user: String,
    /// Origins allowed to open the wisp WebSocket (cross-site
    /// hijacking guard). Empty = default policy: requests without an
    /// Origin header (non-browser clients) pass, and a browser Origin
    /// must match the request's own Host (same-origin). A proxy in
    /// front of the server must list its clients' origins here.
    pub allowed_origins: Vec<String>,
    /// Content-Security-Policy frame-ancestors value applied to
    /// static responses, e.g. "https://host.example". None = no
    /// header (the engine app is designed to be embedded).
    pub frame_ancestors: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1".into(),
            port: 6002,
            static_dir: "app/dist".into(),
            max_connections: 256,
            max_connections_per_ip: 0,
            trusted_proxy_hops: 0,
            max_streams_per_conn: 256,
            connect_timeout: Duration::from_secs(10),
            handshake_timeout: Duration::from_secs(10),
            stream_idle_timeout: Duration::from_secs(300),
            max_conn_duration: Duration::from_secs(3600),
            max_udp_datagram: 4096,
            max_udp_bytes: 16 * 1024 * 1024,
            max_udp_packets: 50_000,
            max_ws_message: 512 * 1024,
            motd: None,
            password: None,
            key_hex: None,
            key_user: "user".into(),
            allowed_origins: Vec::new(),
            frame_ancestors: None,
        }
    }
}

fn env_num<T>(name: &str, default: T, min: T) -> T
where
    T: std::str::FromStr + PartialOrd + Copy,
{
    let v = std::env::var(name).ok().and_then(|s| s.parse().ok());
    match v {
        Some(n) if n >= min => n,
        _ => default,
    }
}

fn env_secs(name: &str, default: u64) -> Duration {
    Duration::from_secs(env_num(name, default, 1))
}

/// Parsed auth configuration: the wisp password pair and the
/// Ed25519 key, each optional.
type AuthConfig = (Option<(String, String)>, Option<String>);

/// Auth config, fail closed (2026-10-07 audit: a half-set
/// user/password pair or a malformed key used to filter to None,
/// silently turning a server that LOOKED configured into an open
/// one). The error must make the process refuse to start.
fn auth_config(
    user: Option<String>,
    password: Option<String>,
    key_hex: Option<String>,
) -> Result<AuthConfig, String> {
    let password = match (user, password) {
        (None, None) => None,
        (Some(u), Some(p)) => Some((u, p)),
        (Some(_), None) => {
            return Err("ZL_WISP_USER set without ZL_WISP_PASSWORD; refusing to start with auth silently disabled".into());
        }
        (None, Some(_)) => {
            return Err("ZL_WISP_PASSWORD set without ZL_WISP_USER; refusing to start with auth silently disabled".into());
        }
    };
    if let Some(k) = &key_hex {
        // Decode AND curve-validate here (#212): from_bytes used to run
        // once per session, so an invalid public point made every
        // session fail closed silently instead of stopping the server.
        if k.len() != 64 || key_from_hex(k).is_none() {
            return Err(format!(
                "ZL_WISP_ED25519_HEX must be 64 hex characters decoding to a valid Ed25519 verifying key (got {}); refusing to start",
                k.len()
            ));
        }
    }
    Ok((password, key_hex))
}

impl Config {
    /// Read the environment over the defaults. Auth variables are
    /// validated fail-closed; every other value clamps.
    pub fn from_env() -> Result<Self, String> {
        Self::overlay_env(Self::default())
    }

    /// Apply set environment variables over an existing config (file
    /// values first, env on top; CLI flags apply last in main). Only
    /// non-empty values override.
    pub fn overlay_env(mut cfg: Self) -> Result<Self, String> {
        if let Ok(v) = std::env::var("ZL_BIND") {
            if !v.is_empty() {
                cfg.bind = v;
            }
        }
        cfg.port = env_num("PORT", cfg.port, 1);
        if let Ok(v) = std::env::var("ZL_STATIC") {
            if !v.is_empty() {
                cfg.static_dir = v;
            }
        }
        cfg.max_connections = env_num("MAX_CONNECTIONS", cfg.max_connections, 1);
        cfg.max_connections_per_ip =
            env_num("MAX_CONNECTIONS_PER_IP", cfg.max_connections_per_ip, 0);
        cfg.trusted_proxy_hops = env_num("TRUSTED_PROXY_HOPS", cfg.trusted_proxy_hops, 0);
        cfg.max_streams_per_conn =
            env_num("MAX_STREAMS_PER_CONNECTION", cfg.max_streams_per_conn, 1);
        cfg.connect_timeout = env_secs("CONNECT_TIMEOUT", cfg.connect_timeout.as_secs());
        cfg.handshake_timeout = env_secs("HANDSHAKE_TIMEOUT", cfg.handshake_timeout.as_secs());
        cfg.stream_idle_timeout =
            env_secs("STREAM_IDLE_TIMEOUT", cfg.stream_idle_timeout.as_secs());
        cfg.max_conn_duration =
            env_secs("MAX_CONNECTION_DURATION", cfg.max_conn_duration.as_secs());
        cfg.max_udp_datagram = env_num("MAX_UDP_DATAGRAM_SIZE", cfg.max_udp_datagram, 64);
        cfg.max_udp_bytes = env_num("MAX_UDP_BYTES", cfg.max_udp_bytes, 1024);
        cfg.max_udp_packets = env_num("MAX_UDP_PACKETS", cfg.max_udp_packets, 1);
        cfg.max_ws_message = env_num("MAX_WS_MESSAGE", cfg.max_ws_message, 2048);
        if let Ok(v) = std::env::var("ZL_MOTD") {
            if !v.is_empty() {
                cfg.motd = Some(v);
            }
        }
        if let Ok(v) = std::env::var("ZL_ALLOWED_ORIGINS") {
            let list = v
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if !list.is_empty() {
                cfg.allowed_origins = list;
            }
        }
        if let Ok(v) = std::env::var("ZL_FRAME_ANCESTORS") {
            if !v.is_empty() {
                cfg.frame_ancestors = Some(v);
            }
        }
        let user = std::env::var("ZL_WISP_USER")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.password.as_ref().map(|(u, _)| u.clone()));
        let pass = std::env::var("ZL_WISP_PASSWORD")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.password.as_ref().map(|(_, p)| p.clone()));
        let key = std::env::var("ZL_WISP_ED25519_HEX")
            .ok()
            .filter(|s| !s.is_empty())
            .or_else(|| cfg.key_hex.clone());
        if let Ok(v) = std::env::var("ZL_WISP_KEY_USER") {
            if !v.is_empty() {
                cfg.key_user = v;
            }
        }
        let (password, key_hex) = auth_config(user, pass, key)?;
        cfg.password = password;
        cfg.key_hex = key_hex;
        Ok(cfg)
    }
}

impl Config {
    /// Read the configuration from a KDL document over the defaults
    /// (layering: defaults < file < environment < flags). Fail
    /// closed like `auth_config` and clamped like `env_num`: an
    /// unknown node or a value below the safe minimum is a hard
    /// error, so a config file can never silently disable a limit
    /// or drop a setting.
    pub fn from_kdl(text: &str) -> Result<Self, String> {
        let doc = text
            .parse::<KdlDocument>()
            .map_err(|e| format!("invalid KDL: {e}"))?;
        let mut cfg = Self::default();
        let mut password = None;
        let mut key_hex = None;
        let mut key_user = None;
        for node in doc.nodes() {
            match node.name().value() {
                "bind" => cfg.bind = kdl_string(node, "bind")?,
                "port" => cfg.port = kdl_u16(node, "port", 1)?,
                "static" => cfg.static_dir = kdl_string(node, "static")?,
                "max_connections" => cfg.max_connections = kdl_usize(node, "max_connections", 1)?,
                "max_connections_per_ip" => {
                    cfg.max_connections_per_ip = kdl_usize(node, "max_connections_per_ip", 0)?
                }
                "trusted_proxy_hops" => {
                    cfg.trusted_proxy_hops = kdl_usize(node, "trusted_proxy_hops", 0)?
                }
                "max_streams_per_connection" => {
                    cfg.max_streams_per_conn = kdl_usize(node, "max_streams_per_connection", 1)?
                }
                "connect_timeout" => cfg.connect_timeout = kdl_secs(node, "connect_timeout")?,
                "handshake_timeout" => cfg.handshake_timeout = kdl_secs(node, "handshake_timeout")?,
                "stream_idle_timeout" => {
                    cfg.stream_idle_timeout = kdl_secs(node, "stream_idle_timeout")?
                }
                "max_connection_duration" => {
                    cfg.max_conn_duration = kdl_secs(node, "max_connection_duration")?
                }
                "max_udp_datagram_size" => {
                    cfg.max_udp_datagram = kdl_usize(node, "max_udp_datagram_size", 64)?
                }
                "max_udp_bytes" => cfg.max_udp_bytes = kdl_u64(node, "max_udp_bytes", 1024)?,
                "max_udp_packets" => cfg.max_udp_packets = kdl_u64(node, "max_udp_packets", 1)?,
                "max_ws_message" => cfg.max_ws_message = kdl_usize(node, "max_ws_message", 2048)?,
                "motd" => cfg.motd = kdl_opt_string(node, "motd")?,
                "allowed_origins" => cfg.allowed_origins = kdl_strings(node, "allowed_origins")?,
                "frame_ancestors" => cfg.frame_ancestors = kdl_opt_string(node, "frame_ancestors")?,
                "auth" => {
                    let user = kdl_auth_field(node, "user");
                    let pass = kdl_auth_field(node, "password");
                    let key = kdl_auth_field(node, "key_hex");
                    key_user = kdl_auth_field(node, "key_user");
                    let (pw, k) = auth_config(user, pass, key)?;
                    password = pw;
                    key_hex = k;
                }
                other => return Err(format!("unknown config node `{other}`")),
            }
        }
        cfg.password = password;
        cfg.key_hex = key_hex;
        if let Some(ku) = key_user {
            cfg.key_user = ku;
        }
        Ok(cfg)
    }
}

/// Node arguments in order (entries without names).
fn kdl_args(node: &KdlNode) -> Vec<&KdlValue> {
    let mut out = Vec::new();
    for entry in node.entries() {
        if entry.name().is_none() {
            out.push(entry.value());
        }
    }
    out
}

/// A string argument, or an error naming the node.
fn kdl_string(node: &KdlNode, name: &str) -> Result<String, String> {
    kdl_opt_string(node, name)?.ok_or_else(|| format!("`{name}` expects a string"))
}

/// An optional string argument; a missing value is None, a present
/// non-string (or an empty string) is an error.
fn kdl_opt_string(node: &KdlNode, name: &str) -> Result<Option<String>, String> {
    match kdl_args(node).first().copied() {
        None => Ok(None),
        Some(KdlValue::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
        Some(_) => Err(format!("`{name}` expects a non-empty string")),
    }
}

/// String arguments (an empty list is valid, e.g. no origins).
fn kdl_strings(node: &KdlNode, name: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for arg in kdl_args(node) {
        match arg {
            KdlValue::String(s) if !s.is_empty() => out.push(s.clone()),
            _ => return Err(format!("`{name}` expects strings")),
        }
    }
    Ok(out)
}

/// An integer argument with a hard minimum, mirroring `env_num`:
/// config must never disable a limit entirely.
fn kdl_int(node: &KdlNode, name: &str, min: i128) -> Result<i128, String> {
    match kdl_args(node).first().copied() {
        Some(KdlValue::Integer(i)) if *i >= min => Ok(*i),
        _ => Err(format!("`{name}` expects an integer >= {min}")),
    }
}

fn kdl_usize(node: &KdlNode, name: &str, min: usize) -> Result<usize, String> {
    usize::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

fn kdl_u16(node: &KdlNode, name: &str, min: u16) -> Result<u16, String> {
    u16::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

/// The shared out-of-range message for the integer helpers.
fn out_of_range(name: &str) -> String {
    format!("`{name}` is out of range")
}

fn kdl_u64(node: &KdlNode, name: &str, min: u64) -> Result<u64, String> {
    u64::try_from(kdl_int(node, name, min as i128)?).map_err(|_| out_of_range(name))
}

/// A duration in seconds, minimum one like `env_secs`.
fn kdl_secs(node: &KdlNode, name: &str) -> Result<Duration, String> {
    Ok(Duration::from_secs(kdl_u64(node, name, 1)?))
}

/// One auth field: either a child node (`auth { user "ada" }`) or a
/// prop (`auth user="ada"`). Empty values count as unset, like the
/// environment overlay.
fn kdl_auth_field(node: &KdlNode, key: &str) -> Option<String> {
    if let Some(children) = node.children() {
        for child in children.nodes() {
            if child.name().value() == key {
                if let Some(KdlValue::String(s)) = kdl_args(child).first().copied() {
                    if !s.is_empty() {
                        return Some(s.clone());
                    }
                }
            }
        }
    }
    for entry in node.entries() {
        let Some(n) = entry.name() else { continue };
        if n.value() == key {
            if let KdlValue::String(s) = entry.value() {
                if !s.is_empty() {
                    return Some(s.clone());
                }
            }
        }
    }
    None
}

/// Shared across connections: config, connection counters (global
/// and per-IP) and the (immutable) password store.
/// #198: per-IP failed-auth accounting for the auth rate limit.
pub struct AuthPenalty {
    fails: u32,
    blocked_until: Option<Instant>,
}

/// #198: failed auth attempts before an IP is boxed.
const AUTH_FAIL_THRESHOLD: u32 = 10;

pub struct Shared {
    pub cfg: Arc<Config>,
    pub dest: policy::DestinationPolicy,
    pub active: AtomicUsize,
    /// Every Throttled close the server issued (stream cap, drain
    /// deadline), so the log and diagnostics can see how often the
    /// cap is the reason a subresource failed.
    pub throttled_streams: AtomicU64,
    pub password: Option<PasswordAuth>,
    /// Live connection count per peer IP (per-IP limit bookkeeping).
    pub per_ip: Mutex<std::collections::HashMap<std::net::IpAddr, usize>>,
    /// #183: bytes queued in stream input channels server-wide.
    pub server_queued: Arc<AtomicU64>,
    /// #352: relay streams open server-wide (each holds one socket).
    pub live_streams: AtomicUsize,
    /// #198: failed-auth accounting per peer IP.
    pub auth_penalty: Mutex<std::collections::HashMap<std::net::IpAddr, AuthPenalty>>,
}

impl Shared {
    pub fn new(cfg: Config) -> Arc<Self> {
        let password = cfg
            .password
            .as_ref()
            .map(|(u, p)| PasswordAuth::new(true, vec![(u.clone(), p.clone())]));
        Arc::new(Self {
            cfg: Arc::new(cfg),
            dest: policy::DestinationPolicy::default(),
            active: AtomicUsize::new(0),
            throttled_streams: AtomicU64::new(0),
            password,
            per_ip: Mutex::new(std::collections::HashMap::new()),
            server_queued: Arc::new(AtomicU64::new(0)),
            live_streams: AtomicUsize::new(0),
            auth_penalty: Mutex::new(std::collections::HashMap::new()),
        })
    }

    /// #352: reserve one server-wide stream slot; false at the
    /// cap. fetch_add plus rollback instead of a CAS loop: a racing
    /// release can make one reserve refuse early, which a cap is
    /// allowed to do.
    pub fn reserve_stream_slot(&self) -> bool {
        let prev = self.live_streams.fetch_add(1, Ordering::Relaxed);
        if prev >= MAX_OPEN_STREAMS {
            self.live_streams.fetch_sub(1, Ordering::Relaxed);
            return false;
        }
        true
    }

    /// #352: release one server-wide stream slot, clamped at zero: a
    /// stray release must not wrap the counter into the cap.
    pub fn release_stream_slot(&self) {
        let mut cur = self.live_streams.load(Ordering::Relaxed);
        while cur > 0 {
            match self.live_streams.compare_exchange_weak(
                cur,
                cur - 1,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => return,
                Err(actual) => cur = actual,
            }
        }
    }

    fn auth_required(&self) -> bool {
        self.password.is_some() || self.cfg.key_hex.is_some()
    }

    /// #198: true while this peer IP sits in the auth-penalty box.
    pub fn auth_refused(&self, ip: &std::net::IpAddr) -> bool {
        self.auth_penalty
            .lock()
            .map(|m| {
                m.get(ip)
                    .and_then(|p| p.blocked_until)
                    .is_some_and(|t| Instant::now() < t)
            })
            .unwrap_or(false)
    }

    /// #198: count one failed auth. At the threshold the IP is boxed
    /// for 30 s, doubling per further fail up to 10 minutes.
    pub fn auth_fail(&self, ip: &std::net::IpAddr) {
        if let Ok(mut m) = self.auth_penalty.lock() {
            let p = m.entry(*ip).or_insert(AuthPenalty {
                fails: 0,
                blocked_until: None,
            });
            p.fails += 1;
            if p.fails >= AUTH_FAIL_THRESHOLD {
                let steps = (p.fails - AUTH_FAIL_THRESHOLD).min(5);
                let block = Duration::from_secs(30) * (1u32 << steps);
                p.blocked_until = Some(Instant::now() + block.min(Duration::from_secs(600)));
            }
        }
    }

    /// #198: a completed handshake clears the peer's accounting.
    pub fn auth_ok(&self, ip: &std::net::IpAddr) {
        if let Ok(mut m) = self.auth_penalty.lock() {
            m.remove(ip);
        }
    }
}

/// Decrement the connection counters when the session ends, no matter
/// how it ends (upgrade failure, panic-free error paths, disconnect).
struct ConnGuard(Arc<Shared>, Option<std::net::IpAddr>);

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.0.active.fetch_sub(1, Ordering::SeqCst);
        if let Some(ip) = self.1 {
            if let Ok(mut m) = self.0.per_ip.lock() {
                if let Some(c) = m.get_mut(&ip) {
                    *c -= 1;
                    if *c == 0 {
                        m.remove(&ip);
                    }
                }
            }
        }
    }
}
/// #189: connection-limit reservation as one atomic step. The old
/// check-then-increment let a burst of concurrent upgrades each pass
/// the soft check and then all increment, overshooting both caps.
/// CAS the global counter, account the per-IP entry (always, so the
/// bookkeeping stays honest), and hand the global slot back on a
/// per-IP refusal.
fn reserve_slot(sh: &Arc<Shared>, ip: &std::net::IpAddr) -> bool {
    let mut cur = sh.active.load(Ordering::SeqCst);
    loop {
        if cur >= sh.cfg.max_connections {
            return false;
        }
        match sh
            .active
            .compare_exchange(cur, cur + 1, Ordering::SeqCst, Ordering::SeqCst)
        {
            Ok(_) => break,
            Err(c) => cur = c,
        }
    }
    let mut ok = true;
    if let Ok(mut m) = sh.per_ip.lock() {
        let n = m.entry(*ip).or_insert(0);
        *n += 1;
        if sh.cfg.max_connections_per_ip > 0 && *n > sh.cfg.max_connections_per_ip {
            *n -= 1;
            ok = false;
        }
    }
    if !ok {
        sh.active.fetch_sub(1, Ordering::SeqCst);
        return false;
    }
    true
}

/// Client IP from X-Forwarded-For when the deployment sits behind
/// trusted reverse-proxy hops (TRUSTED_PROXY_HOPS > 0). Proxies
/// append left to right, so with N trusted hops the client is the
/// (len - N)th entry; entries in front of it were client-supplied
/// and are discarded. None = fall back to the socket peer. Used for
/// per-IP connection accounting only; the auth penalty box is keyed
/// on the socket peer, which no XFF entry can choose (#343).
fn trusted_forwarded_ip(headers: &HeaderMap, hops: usize) -> Option<std::net::IpAddr> {
    // #343: never feed this into the auth penalty paths; a spoofed
    // entry at the trusted depth would let a client pick its own
    // penalty bucket or box another IP.
    let xff = headers.get("x-forwarded-for")?.to_str().ok()?;
    let parts: Vec<&str> = xff.split(',').map(str::trim).collect();
    if hops == 0 || parts.len() < hops {
        return None;
    }
    parts[parts.len() - hops].parse().ok()
}

/// Percent-decode a URL path just enough to catch encoded dotfiles
/// (%2E, %2e) and traversal (%2E%2E).
fn percent_decode(path: &str) -> String {
    let b = path.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// True when a static path must never be served: dotfiles (.git, .env),
/// Cargo manifests/lockfiles and build output directories.
pub fn sensitive_path(path: &str) -> bool {
    percent_decode(path).split('/').any(|seg| {
        seg.starts_with('.')
            || seg == "Cargo.toml"
            || seg == "Cargo.lock"
            || seg == "target"
            || seg == ".git"
    })
}

async fn deny_sensitive(req: Request, next: Next) -> Response {
    let path = req.uri().path();
    if sensitive_path(path) {
        tracing::debug!(path, "static request refused");
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(req).await
}

/// #533: engine routes are served by the engine's service worker, and
/// the server normally never sees them. Chromium never asks the
/// worker for some contexts - measured with CDP
/// (Network.responseReceived.fromServiceWorker false on the frame
/// document request): a sandboxed frame (an iframe whose sandbox
/// attribute omits allow-same-origin, so the frame origin is opaque)
/// loads its document navigation browser-direct, so an
/// engine-routed sandboxed frame hit the static fallback and
/// rendered a silent blank page. The route tokens are worker-state
/// MACs and deliberately unreadable here, so the server cannot
/// proxy the document; it answers the fixed engine-route shapes
/// with this honest notice instead. Rotated zl:config prefixes are
/// worker-side and keep the plain 404 (a documented residual).
const ENGINE_BYPASS_NOTICE: &str = "<!doctype html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><title>Zeolite engine route</title></head>\n<body style=\"font: 14px/1.5 system-ui, sans-serif; color: #222; margin: 3rem auto; max-width: 34rem;\">\n<h1>Zeolite engine route</h1>\n<p>This address is a route of the Zeolite browsing engine and loads\nthrough the engine itself. The browser reached it without the\nengine (for example from a frame whose sandbox attribute removes\nsame-origin access, or after the engine was removed), so the\ndocument cannot be shown here.</p>\n<p>Open the address in a page controlled by the engine, or give the\nembedding frame same-origin access.</p>\n</body></html>\n";

async fn engine_bypass_notice() -> Response {
    (
        StatusCode::NOT_FOUND,
        [("cache-control", "no-store")],
        Html(ENGINE_BYPASS_NOTICE),
    )
        .into_response()
}

/// Minimal base64url (no padding) decoder, stdlib only: the navset
/// route's u param is a b64u-encoded clean tail and this crate has no
/// base64 dependency.
fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut nbits = 0u32;
    for b in s.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        } as u32;
        buf = (buf << 6) | v;
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            out.push((buf >> nbits) as u8);
        }
    }
    if nbits >= 6 {
        return None; // dangling partial byte: not valid b64u
    }
    Some(out)
}

/// Stored-handle nav mint fallback (Zeolite #731): the engine SW answers
/// /zlsw/navset itself (302 to the clean tail + nav-store record), so this
/// route only fires when the worker is not controlling the navigation. It
/// decodes the b64u clean tail u and 302s to it, nothing more; the SW
/// MAC-verifies the h token when the clean tail is served, so a forged h
/// fails closed there. The tail must be a same-origin ASCII path (no
/// scheme, no protocol-relative "//", no header bytes).
async fn zl_navset(RawQuery(q): RawQuery) -> Response {
    let q = q.unwrap_or_default();
    let mut h = "";
    let mut u = "";
    for part in q.split('&') {
        if let Some(v) = part.strip_prefix("h=") {
            h = v;
        } else if let Some(v) = part.strip_prefix("u=") {
            u = v;
        }
    }
    let h_ok = !h.is_empty()
        && h.len() <= 4096
        && h.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    let tail = b64url_decode(u)
        .and_then(|b| String::from_utf8(b).ok())
        .filter(|t| {
            t.starts_with('/')
                && !t.starts_with("//")
                && t.len() <= 8192
                && t.is_ascii()
                && !t.bytes().any(|b| b == b'\r' || b == b'\n')
        });
    let (Some(tail), true) = (tail, h_ok) else {
        return (StatusCode::NOT_FOUND, "bad navset").into_response();
    };
    axum::response::Response::builder()
        .status(StatusCode::FOUND)
        .header(axum::http::header::LOCATION, tail)
        .body(axum::body::Body::empty())
        .expect("navset response build")
}

pub fn build_app(shared: Arc<Shared>) -> Router {
    // Name the active resolver at startup: the pinned-DNS choice
    // (src/dns.rs) must be visible in every embedder's logs.
    tracing::info!("wisp upstream DNS: {}", crate::dns::mode_description());
    let static_dir = shared.cfg.static_dir.clone();
    let frame_ancestors = shared.cfg.frame_ancestors.clone();
    Router::new()
        .route("/wisp/", get(wisp_handler))
        /* #533: fixed engine-route shapes that bypass the service
        worker (a sandboxed frame, measured on Chromium) answer the
        honest notice page. Explicit routes win over the static
        fallback; controlled traffic never reaches the server. */
        .route("/j/*rest", get(engine_bypass_notice))
        .route("/__zl_nav__/*rest", get(engine_bypass_notice))
        .route("/__zl_prel__/*rest", get(engine_bypass_notice))
        .route("/__zl_navh__/*rest", get(engine_bypass_notice))
        // #731: navset fallback for navigations the SW does not control;
        // the SW itself answers /zlsw/navset when controlling.
        .route("/zlsw/navset", get(zl_navset))
        .fallback_service(
            tower_http::services::ServeDir::new(static_dir).append_index_html_on_directories(true),
        )
        .layer(middleware::from_fn(deny_sensitive))
        // Static responses carry nosniff so a mis-served file can
        // never be reinterpreted as a scriptable content type. The
        // frame-ancestors CSP is opt-in (ZL_FRAME_ANCESTORS): the
        // engine app is designed to be embedded by host applications,
        // so a restrictive default would break every host that
        // embeds it.
        .layer(middleware::from_fn(move |req: Request, next: Next| {
            // The async block moves its captures, so frame_ancestors is
            // cloned per call: a moved capture would make this closure
            // FnOnce, and the middleware must be FnMut (one call per
            // request).
            let frame_ancestors = frame_ancestors.clone();
            async move {
                let path = req.uri().path().to_owned();
                let mut resp = next.run(req).await;
                resp.headers_mut().insert(
                    "x-content-type-options",
                    axum::http::HeaderValue::from_static("nosniff"),
                );
                if path == "/sw.js" {
                    /* docs/integration-guide.md: the engine worker must
                    be eligible for root scope and revalidated rather
                    than pinned stale by intermediary/browser caches. */
                    resp.headers_mut().insert(
                        "service-worker-allowed",
                        axum::http::HeaderValue::from_static("/"),
                    );
                    resp.headers_mut().insert(
                        "cache-control",
                        axum::http::HeaderValue::from_static("no-cache"),
                    );
                }
                if let Some(fa) = &frame_ancestors {
                    if let Ok(v) =
                        axum::http::HeaderValue::from_str(&format!("frame-ancestors {fa}"))
                    {
                        resp.headers_mut().insert("content-security-policy", v);
                    }
                }
                resp
            }
        }))
        .with_state(shared)
}

pub async fn wisp_handler(
    State(sh): State<Arc<Shared>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    ws: WebSocketUpgrade,
    headers: HeaderMap,
) -> Response {
    // Cross-site WebSocket hijacking guard (2026-10-07 audit: any
    // website used to be able to open /wisp/ from a visitor's browser
    // and use their machine as a relay). Browsers always send Origin
    // on an upgrade; non-browser clients do not and pass. With an
    // allowlist configured (ZL_ALLOWED_ORIGINS) the Origin must be
    // listed; otherwise it must match the request's own Host header
    // (same-origin). A proxy in front of the server must list its
    // clients' origins.
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        let host = headers
            .get("host")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        let origin_host = origin
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        let allowed = sh
            .cfg
            .allowed_origins
            .iter()
            .any(|a| a.eq_ignore_ascii_case(origin))
            || (sh.cfg.allowed_origins.is_empty() && origin_host.eq_ignore_ascii_case(host));
        if !allowed {
            tracing::warn!(origin, "wisp upgrade refused: origin not allowed");
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    // v2 clients request the "wisp" WebSocket subprotocol; absence means v1.
    // axum 0.7 has no accessor for the requested subprotocols, so the header
    // is read directly from the upgrade request.
    let v2 = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ps| ps.split(',').any(|p| p.trim().eq_ignore_ascii_case("wisp")));
    // Soft limit checks here; the exact count is taken when the upgrade
    // actually starts, so failed upgrades never leak a slot.
    if sh.active.load(Ordering::SeqCst) >= sh.cfg.max_connections {
        tracing::warn!("connection limit hit; refusing upgrade");
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    let ip = if sh.cfg.trusted_proxy_hops > 0 {
        trusted_forwarded_ip(&headers, sh.cfg.trusted_proxy_hops).unwrap_or_else(|| peer.ip())
    } else {
        peer.ip()
    };
    // #343: the auth penalty box keys on the socket peer, which the
    // client cannot choose; the forwarded value stays on per-IP
    // connection accounting only.
    let peer_ip = peer.ip();
    if sh.cfg.max_connections_per_ip > 0 {
        let n = sh
            .per_ip
            .lock()
            .map(|m| *m.get(&ip).unwrap_or(&0))
            .unwrap_or(0);
        if n >= sh.cfg.max_connections_per_ip {
            tracing::warn!(%ip, "per-IP connection limit hit; refusing upgrade");
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
    }
    tracing::info!(v2, "wisp connection opened");
    let max = sh.cfg.max_ws_message;
    // Echo the client-offered wisp subprotocol on v1 handshakes
    // (#64): epoxy-tls opens wisp v1 connections with a random UUID
    // WebSocket subprotocol (ws_protocol()), and zeolite-server only
    // ever selected "wisp", so a v1 client offering anything else got
    // no Sec-WebSocket-Protocol back. Browsers tolerate the missing
    // echo, but strict WebSocket clients (the ws package, which the
    // epoxy CI gate uses) abort the handshake with "Server sent no
    // subprotocol" and epoxy's string transport can never open a
    // session against this server. RFC 6455 lets the server select
    // any one offered protocol; epoxy's own demo wisp server does the
    // same echo. axum echoes the first listed protocol the client
    // offered, so the client's own string round-trips. v2 detection
    // and the "wisp" selection are unchanged.
    let echo = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
        .and_then(|ps| {
            ps.split(',')
                .map(str::trim)
                .find(|p| !p.is_empty() && !p.eq_ignore_ascii_case("wisp"))
        });
    let upgrade = if v2 {
        ws.protocols(["wisp"])
    } else if let Some(protocol) = echo {
        ws.protocols([protocol.to_owned()])
    } else {
        ws
    };
    upgrade
        .max_message_size(max)
        .on_upgrade(move |socket| async move {
            // #189: reserve the slot atomically; a refused upgrade
            // never holds one. ConnGuard balances both counters.
            if !reserve_slot(&sh, &ip) {
                tracing::warn!(%ip, "connection limit hit at upgrade; refusing");
                return;
            }
            let _guard = ConnGuard(sh.clone(), Some(ip));
            wisp_session(socket, v2, sh, peer_ip).await;
            tracing::info!("wisp connection closed");
        })
}

/// Post-handshake authentication verdict.
#[derive(Debug)]
enum AuthState {
    NotRequired,
    Ok,
    Reject(CloseReason),
}

/// Check the client's declared extension payloads against the
/// configured authenticators. Called with the client's payloads
/// for the extensions both sides listed. The KeyAuth instance must be
/// the SAME one whose challenge went out in the server INFO, otherwise
/// the client's signature verifies against the wrong challenge.
fn check_auth(
    shared: &Shared,
    keyauth: Option<&KeyAuth>,
    common: &[(ExtensionId, Vec<u8>)],
) -> AuthState {
    let mut need_password = shared.password.is_some();
    // The server decides what auth it requires; a client that never
    // offers the extension must not dodge it.
    let mut need_key = shared.cfg.key_hex.is_some();
    for (id, meta) in common {
        match id {
            ExtensionId::PasswordAuth => {
                need_password = false;
                if let Some(pw) = &shared.password {
                    if !pw.verify_payload(meta) {
                        return AuthState::Reject(CloseReason::AuthBadCredentials);
                    }
                }
            }
            ExtensionId::KeyAuth => {
                if let Some(ka) = keyauth {
                    need_key = false;
                    if !ka.verify_payload(meta) {
                        return AuthState::Reject(CloseReason::AuthBadSignature);
                    }
                }
                // No server-side key: the extension proves nothing;
                // keep requiring auth.
            }
            _ => {}
        }
    }
    if need_password || need_key {
        return AuthState::Reject(CloseReason::AuthRequired);
    }
    AuthState::Ok
}

/// Decode a 64-char hex Ed25519 verifying key.
fn key_from_hex(hex: &str) -> Option<ed25519_dalek::VerifyingKey> {
    let bytes = hex_decode(hex)?;
    let arr: [u8; 32] = bytes.try_into().ok()?;
    ed25519_dalek::VerifyingKey::from_bytes(&arr).ok()
}

fn hex_decode(hex: &str) -> Option<Vec<u8>> {
    let b = hex.as_bytes();
    if !b.len().is_multiple_of(2) {
        return None;
    }
    // Byte-sliced chunks, never str slicing: `&hex[i..i + 2]` panicked
    // on a non-ASCII value that split a UTF-8 sequence (#212). A
    // chunk that is not valid UTF-8, or not hex, is simply None.
    b.chunks(2)
        .map(|c| u8::from_str_radix(std::str::from_utf8(c).ok()?, 16).ok())
        .collect()
}

/// Post-handshake verdict for opening streams. Any unverified session
/// is rejected whenever auth is configured: v1 sessions can never
/// authenticate (no extensions), and a v2 session that dodged the
/// INFO exchange must not slip through (2026-10-07 audit: this gate
/// used to pass unverified v2 sessions unless the confusingly named
/// ZL_AUTH_REQUIRED_V1 flag was set, which was the bypass).
fn auth_ok(shared: &Shared, verified: bool) -> AuthState {
    if !shared.auth_required() {
        return AuthState::NotRequired;
    }
    if !verified {
        return AuthState::Reject(CloseReason::AuthRequired);
    }
    AuthState::Ok
}

struct Session {
    shared: Arc<Shared>,
    ws_tx: WsTx,
    streams: std::collections::HashMap<u32, StreamEntry>,
    next_sweep: Instant,
}

impl Session {
    /// Reap streams whose relay task finished on its own (remote EOF,
    /// socket error, failed connect): the task already sent Close, but
    /// its dead entry kept counting toward max_streams_per_conn until
    /// the idle sweep aged it out (up to stream_idle_timeout), so a
    /// client that does not echo Close could lock the connection out
    /// with Throttled. Also stops the duplicate-Close wart: a client
    /// Close for a finished stream no longer finds an entry to echo.
    fn reap_finished(&mut self) {
        // #183: a finished relay never discharges the rest of its
        // queue; settle here so the server-wide count stays honest.
        let shared = self.shared.clone();
        self.streams.retain(|_, e| {
            if e.task.is_finished() {
                e.budget.settle();
                // #352: the finished relay releases its slot.
                shared.release_stream_slot();
                false
            } else {
                true
            }
        });
    }

    /// Fully close one stream: cancel its relay task, drop the input
    /// channel and remove the entry. No dead entries, no orphaned tasks.
    fn close_stream(&mut self, stream_id: u32) -> bool {
        match self.streams.remove(&stream_id) {
            Some(e) => {
                // #183: hand the queued bytes back with the task.
                e.budget.settle();
                // #352: the removed entry releases its slot.
                self.shared.release_stream_slot();
                e.task.abort();
                tracing::info!(stream_id, kind = ?e.kind, "stream closed");
                true
            }
            None => false,
        }
    }

    /// Idle/idle-cap sweep: close streams whose relay reports no
    /// activity within the configured window and UDP streams that
    /// exceeded their byte/packet budget.
    fn sweep(&mut self) {
        self.reap_finished();
        let idle = self.shared.cfg.stream_idle_timeout;
        let mut kill: Vec<u32> = Vec::new();
        for (id, e) in &self.streams {
            let idle_for = e.last_active.lock().map(|t| t.elapsed()).unwrap_or(idle);
            if idle_for > idle {
                tracing::info!(stream_id = *id, "stream idle timeout");
                kill.push(*id);
                continue;
            }
            if e.kind == StreamKind::Udp {
                let bytes = e.udp_bytes.load(Ordering::Relaxed);
                let packets = e.udp_packets.load(Ordering::Relaxed);
                if bytes > self.shared.cfg.max_udp_bytes
                    || packets > self.shared.cfg.max_udp_packets
                {
                    tracing::warn!(stream_id = *id, bytes, packets, "udp budget exceeded");
                    kill.push(*id);
                }
            }
        }
        for id in kill {
            self.close_stream(id);
        }
    }
}

async fn wisp_session(
    socket: WebSocket,
    v2: bool,
    shared: Arc<Shared>,
    // #343: socket peer, not the forwarded IP: auth accounting must
    // key on an address the client cannot choose.
    peer_ip: std::net::IpAddr,
) {
    // #198: a boxed IP does not even start handshake work.
    if shared.auth_refused(&peer_ip) {
        tracing::warn!(%peer_ip, "wisp session refused: auth penalty active");
        return;
    }
    let (mut ws_sink, mut ws_stream) = socket.split();
    let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(128);

    // Pump relay output into the WebSocket. Bounded: if the client
    // stops reading, relay tasks park here instead of buffering.
    tokio::spawn(async move {
        while let Some(msg) = ws_rx.recv().await {
            if ws_sink.send(msg).await.is_err() {
                break;
            }
        }
    });

    // Server extension list for INFO: UDP support is always declared;
    // MOTD/password/key auth only when configured. The KeyAuth instance
    // is created once per connection so its challenge (in the INFO
    // metadata) matches the challenge the client's signature is checked
    // against.
    let keyauth: Option<KeyAuth> = shared
        .cfg
        .key_hex
        .as_deref()
        .and_then(key_from_hex)
        .map(|vk| KeyAuth::new(true, vec![(shared.cfg.key_user.clone(), vk)]));
    let mut server_exts: Vec<(ExtensionId, Vec<u8>)> = vec![(ExtensionId::Udp, Vec::new())];
    if let Some(m) = &shared.cfg.motd {
        server_exts.push((ExtensionId::Motd, motd_server(m)));
    }
    if shared.password.is_some() {
        server_exts.push((ExtensionId::PasswordAuth, password_auth_server(true)));
    }
    if let Some(ka) = &keyauth {
        server_exts.push((ExtensionId::KeyAuth, ka.info_metadata()));
    }

    let mut handshake = ServerHandshake::new(server_exts);
    let mut sess = Session {
        shared: shared.clone(),
        ws_tx: ws_tx.clone(),
        streams: std::collections::HashMap::new(),
        next_sweep: Instant::now() + Duration::from_secs(5),
    };
    let deadline = Instant::now() + shared.cfg.max_conn_duration;
    // #182: the handshake gets its own bound; a client that opens the
    // WebSocket but never completes it must not hold a slot for the
    // whole connection duration.
    let handshake_deadline = Instant::now() + shared.cfg.handshake_timeout;
    let mut draining_since: Option<Instant> = None;
    let mut handshake_done = false;
    let mut auth_verified = false;

    for pkt in handshake.opening_packets(v2) {
        if send_packet(&ws_tx, &pkt).await.is_err() {
            return;
        }
    }
    if !v2 {
        // v1 has no INFO exchange; consider the handshake done and
        // honour the (default-off) v1 auth switch.
        handshake_done = true;
        match auth_ok(&shared, false) {
            AuthState::Reject(reason) => {
                let _ = send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                tracing::warn!(?reason, "v1 connection rejected: auth required");
                shared.auth_fail(&peer_ip);
                return;
            }
            AuthState::NotRequired | AuthState::Ok => {}
        }
    }

    loop {
        if draining_since.is_none() && Instant::now() > deadline {
            tracing::info!(
                "max connection duration reached: refusing new streams, draining existing ones"
            );
            draining_since = Some(Instant::now());
        }
        if let Some(since) = draining_since {
            /* Existing streams get a grace window to finish; when
            they have (or the window is up) the connection closes
            with Throttled, the reason a client reconnects on -
            instead of hard-killing every live stream on the spot. */
            if sess.streams.is_empty() || Instant::now() > since + DRAIN_GRACE {
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id: 0,
                        reason: CloseReason::Throttled,
                    },
                )
                .await;
                tracing::info!(
                    streams = sess.streams.len(),
                    "connection closed after drain"
                );
                break;
            }
        }
        // Periodic lifecycle sweep interleaved with socket reads.
        let msg = tokio::select! {
            m = ws_stream.next() => match m {
                Some(Ok(m)) => m,
                Some(Err(_)) | None => break,
            },
            // #182: drop the connection when the handshake stalls.
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(handshake_deadline)),
                if !handshake_done =>
            {
                tracing::warn!("handshake timeout: dropping connection");
                break;
            }
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(sess.next_sweep)) => {
                sess.sweep();
                sess.next_sweep = Instant::now() + Duration::from_secs(5);
                continue;
            }
        };
        let data = match msg {
            Message::Binary(b) => b,
            Message::Close(_) => break,
            _ => continue, // text/ping/pong: not part of the wisp protocol
        };
        let mut buf = BytesMut::from(&data[..]);
        let frame = match Frame::decode(&mut buf) {
            Ok(Some(f)) => f,
            _ => {
                tracing::warn!("protocol failure: invalid frame, dropping connection");
                break;
            }
        };
        // Wire layout is version-dependent: v1 CONNECT carries the
        // hostname without a length prefix. Parsing a v1 client with
        // the v2 parser misreads the first hostname byte as the
        // length prefix and drops the connection, so pick once here.
        let parsed = if v2 {
            frame.parse_packet()
        } else {
            frame.parse_packet_v1()
        };
        let pkt = match parsed {
            Ok(p) => p,
            Err(e) => {
                if !handshake_done {
                    let _ = send_packet(
                        &ws_tx,
                        &wisp_core::handshake_reject(CloseReason::InvalidInfo),
                    )
                    .await;
                }
                tracing::warn!(%e, "protocol failure: malformed packet");
                break;
            }
        };

        if !handshake_done {
            match pkt.stream_id() {
