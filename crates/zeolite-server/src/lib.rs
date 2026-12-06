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
                0 => {}
                _ => {
                    tracing::warn!("protocol failure: traffic before handshake completion");
                    let _ = send_packet(
                        &ws_tx,
                        &wisp_core::handshake_reject(CloseReason::InvalidInfo),
                    )
                    .await;
                    break;
                }
            }
            match handshake.handle(&pkt) {
                Ok(Some(reply)) => {
                    // Authenticate BEFORE confirming the handshake when
                    // an auth extension is configured: no stream creation
                    // for unauthenticated clients.
                    if !auth_verified && shared.auth_required() {
                        match check_auth(&shared, keyauth.as_ref(), &handshake.client_extensions())
                        {
                            AuthState::Reject(reason) => {
                                let _ =
                                    send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                                tracing::warn!(?reason, "handshake rejected: auth");
                                shared.auth_fail(&peer_ip);
                                return;
                            }
                            AuthState::NotRequired | AuthState::Ok => {
                                auth_verified = true;
                            }
                        }
                    }
                    if send_packet(&ws_tx, &reply).await.is_err() {
                        return;
                    }
                    handshake_done = true;
                    // #198: a completed handshake clears the peer's
                    // failed-auth accounting.
                    shared.auth_ok(&peer_ip);
                    tracing::info!(version = ?handshake.version(), "handshake complete");
                }
                Ok(None) => {
                    // A CONTINUE completes the handshake without any
                    // INFO exchange. A v2 client that jumps straight
                    // here skips check_auth entirely (2026-10-07
                    // audit: the bypass), so an unverified session
                    // must be refused at once instead of waiting for
                    // the first CONNECT.
                    if shared.auth_required() && !auth_verified {
                        let _ = send_packet(
                            &ws_tx,
                            &wisp_core::handshake_reject(CloseReason::AuthRequired),
                        )
                        .await;
                        tracing::warn!("handshake rejected: auth required, none offered");
                        shared.auth_fail(&peer_ip);
                        return;
                    }
                    handshake_done = true;
                    // #198: a completed handshake clears the peer's
                    // failed-auth accounting.
                    shared.auth_ok(&peer_ip);
                    tracing::info!(version = ?handshake.version(), "handshake complete");
                }
                Err(reason) => {
                    let _ = send_packet(&ws_tx, &wisp_core::handshake_reject(reason)).await;
                    tracing::warn!(?reason, "handshake rejected");
                    break;
                }
            }
            continue;
        }

        match pkt {
            Packet::Connect {
                stream_id,
                kind,
                port,
                hostname,
            } => {
                // Reap finished relays first: a dead entry must not
                // read as a duplicate CONNECT (stream-id reuse) or
                // count toward the stream limit.
                sess.reap_finished();
                if draining_since.is_some() {
                    // Duration deadline hit: a fresh connection gives
                    // the client a fresh deadline.
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "draining after max duration: CONNECT throttled, client should reconnect"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                if sess.streams.contains_key(&stream_id) {
                    tracing::warn!(stream_id, "protocol failure: duplicate CONNECT");
                    continue;
                }
                if wisp_core::validate_connect(&Packet::Connect {
                    stream_id,
                    kind,
                    port,
                    hostname: hostname.clone(),
                })
                .is_err()
                {
                    tracing::warn!(stream_id, "protocol failure: invalid CONNECT");
                    // Silence leaves the client waiting out its connect
                    // timeout. Stream 0 is reserved, nothing to close.
                    if stream_id != 0 {
                        let _ = send_packet(
                            &ws_tx,
                            &Packet::Close {
                                stream_id,
                                reason: CloseReason::InvalidInfo,
                            },
                        )
                        .await;
                    }
                    continue;
                }
                if let AuthState::Reject(reason) = auth_ok(&shared, auth_verified) {
                    let _ = send_packet(&ws_tx, &Packet::Close { stream_id, reason }).await;
                    continue;
                }
                if sess.streams.len() >= shared.cfg.max_streams_per_conn {
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "resource limit: max streams per connection"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                // #352: server-wide stream cap: one slot per relay.
                if !shared.reserve_stream_slot() {
                    let throttled = shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled,
                        "resource limit: max open streams server-wide"
                    );
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                    continue;
                }
                match kind {
                    StreamKind::Tcp => {
                        spawn_tcp_relay(&mut sess, stream_id, port, hostname, v2).await
                    }
                    StreamKind::Udp => spawn_udp_relay(&mut sess, stream_id, port, hostname).await,
                }
            }
            Packet::Data { stream_id, payload } => {
                // #181/#183: the session loop never awaits a stream
                // channel. One try-send per frame; a full or
                // over-budget stream is closed Throttled instead of
                // wedging every other stream on this WebSocket.
                let mut throttled = false;
                if let Some(entry) = sess.streams.get(&stream_id) {
                    if entry.kind == StreamKind::Udp && payload.len() > shared.cfg.max_udp_datagram
                    {
                        // Oversized datagrams are dropped, not fatal.
                        continue;
                    }
                    if !entry.budget.charge(payload.len()) {
                        throttled = true;
                    } else {
                        match entry.input.try_send(payload) {
                            Ok(()) => {}
                            Err(mpsc::error::TrySendError::Full(_)) => throttled = true,
                            Err(mpsc::error::TrySendError::Closed(_)) => {}
                        }
                    }
                }
                if throttled {
                    let throttled_streams =
                        shared.throttled_streams.fetch_add(1, Ordering::Relaxed) + 1;
                    tracing::warn!(
                        stream_id,
                        throttled_streams,
                        "stream input over budget: closing Throttled"
                    );
                    sess.close_stream(stream_id);
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Throttled,
                        },
                    )
                    .await;
                }
                // DATA for an unknown/closed stream is ignored: the
                // relay may have closed a moment ago.
            }
            Packet::Continue {
                stream_id,
                buffer_remaining,
            } => {
                if stream_id == 0 {
                    continue; // handshake window update: nothing to do
                }
                if let Some(entry) = sess.streams.get(&stream_id) {
                    if entry.kind == StreamKind::Tcp {
                        entry.window.grant(buffer_remaining);
                    }
                }
            }
            Packet::Close { stream_id, .. } => {
                if stream_id == 0 {
                    break; // whole connection
                }
                // A finished relay already sent Close; reaping here
                // stops the server from echoing a second one.
                sess.reap_finished();
                if sess.close_stream(stream_id) {
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            reason: CloseReason::Voluntary,
                        },
                    )
                    .await;
                }
            }
            Packet::Info { stream_id, .. } => {
                tracing::warn!(stream_id, "protocol failure: INFO after handshake");
                break;
            }
        }
    }

    // Teardown: cancel every relay task and drop every entry. Aborted
    // tasks close their sockets; nothing leaks.
    for (_, e) in sess.streams.drain() {
        // #183: settle the budget before dropping the entry.
        e.budget.settle();
        // #352: release the stream slot with the entry.
        shared.release_stream_slot();
        e.task.abort();
    }
}

/// #181: bound every upstream socket write. A peer that stops
/// draining its receive buffer wedged the relay task forever; the
/// write arm now gives up and the stream closes. Two seconds under
/// cfg(test) so the wedged-write regression runs fast.
fn upstream_write_timeout() -> Duration {
    if cfg!(test) {
        Duration::from_secs(2)
    } else {
        Duration::from_secs(30)
    }
}

/// Bug-scout fix: with the window starved the relay used to block
/// in Window::wait without draining its input channel. The session
/// loop then wedged on its bounded DATA send, and the CONTINUE that
/// grants the window could never be read: a full-duplex deadlock.
/// Drain the socket's input while waiting for credits instead.
/// Returns false when the socket write failed or the input channel
/// closed (the relay should end); true once a credit is available.
async fn drain_until_credited(
    w: &Window,
    budget: &StreamBudget,
    input_rx: &mut mpsc::Receiver<Vec<u8>>,
    wr: &mut tokio::net::tcp::OwnedWriteHalf,
    la: &Mutex<Instant>,
) -> bool {
    while w.get() == 0 {
        let ok = tokio::select! {
            _ = w.notified.notified() => true,
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    // #181: a wedged upstream write must not park the
                    // relay forever.
                    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(&bytes))
                        .await
                    {
                        Ok(Ok(())) => {
                            budget.discharge(bytes.len());
                            if let Ok(mut t) = la.lock() {
                                *t = Instant::now();
                            }
                            true
                        }
                        _ => false,
                    }
                }
                None => false,
            },
        };
        if !ok {
            return false;
        }
    }
    true
}

/// Drain the stream's input channel while the outbound connect is
/// pending (bug-scout fix): a naive client that does not wait for
/// CONTINUE can push more DATA than the 64-slot input channel holds,
/// and the session loop's bounded send would then wedge EVERY stream
/// on this WebSocket, Close and CONTINUE included. Early DATA is
/// buffered (capped at 128 KiB; past that the stream is closed
/// Throttled, the same signal the post-connect path gives a client
/// that ignores its window) and handed back to flush once the socket
/// exists. Returns None when the input channel closed or the cap hit
/// (the caller ends the stream; the Close is already sent or the
/// client is gone).
async fn connect_with_drain<T, F>(
    ws_tx: &WsTx,
    stream_id: u32,
    input_rx: &mut mpsc::Receiver<Vec<u8>>,
    fut: F,
) -> Option<Result<(T, std::collections::VecDeque<Vec<u8>>), ConnectFailure>>
where
    F: std::future::Future<Output = Result<T, ConnectFailure>>,
{
    tokio::pin!(fut);
    let mut buffered: std::collections::VecDeque<Vec<u8>> = Default::default();
    let mut buffered_bytes = 0usize;
    loop {
        tokio::select! {
            r = &mut fut => return Some(r.map(|v| (v, buffered))),
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    // #340: keep the charge while the bytes sit in
                    // the pre-connect buffer: it is discharged at the
                    // flush write, and every failure path (close,
                    // reap, teardown) settles the budget, so the
                    // server-wide cap counts these bytes too instead
                    // of up to 128 KiB per stream held outside it.
                    buffered_bytes += bytes.len();
                    if buffered_bytes > 128 * 1024 {
                        let _ = send_packet(
                            ws_tx,
                            &Packet::Close {
                                stream_id,
                                reason: CloseReason::Throttled,
                            },
                        )
                        .await;
                        return None;
                    }
                    buffered.push_back(bytes);
                }
                None => return None,
            },
        }
    }
}

/// The TCP relay loop, after a successful connect. Extracted so the
/// tests below exercise the REAL loop (bug-scout fix: they used to
/// hand-copy it, and the copy had already drifted).
#[allow(clippy::too_many_arguments)] // ponytail: one relay loop, its inputs are its inputs
async fn tcp_relay_loop(
    mut rd: tokio::net::tcp::OwnedReadHalf,
    mut wr: tokio::net::tcp::OwnedWriteHalf,
    mut input_rx: mpsc::Receiver<Vec<u8>>,
    ws_tx: &WsTx,
    stream_id: u32,
    w: &Window,
    budget: &StreamBudget,
    client_flow: bool,
    la: &Mutex<Instant>,
) {
    let mut buf = vec![0u8; 16 * 1024];
    // #351: EOF (upstream Ok(0)) closes Voluntary; every upstream
    // error exit closes NetworkError so the client can tell a reset
    // from a normal end.
    let mut clean = true;
    loop {
        // Out of credits: stop reading the socket until the client
        // grants a new window with CONTINUE (real backpressure).
        // v1 clients never send CONTINUE grants, so their window
        // stays closed forever; relay unthrottled instead.
        if client_flow {
            // Bug-scout fix: the bare wait blocked the relay while
            // starved and the input channel was never drained;
            // drain_until_credited keeps the input side flowing
            // until the window is granted again.
            if !drain_until_credited(w, budget, &mut input_rx, &mut wr, la).await {
                break;
            }
            // #196: a grant may be owed for the frames the drain
            // consumed while the window was starved.
            if budget.grant_due() {
                let _ = send_packet(
                    ws_tx,
                    &Packet::Continue {
                        stream_id,
                        buffer_remaining: wisp_core::handshake::INITIAL_BUFFER_SIZE,
                    },
                )
                .await;
            }
        }
        tokio::select! {
            r = rd.read(&mut buf) => match r {
                Ok(0) => break,
                Err(_) => {
                    // #351: upstream read error, not EOF.
                    clean = false;
                    break;
                }
                Ok(n) => {
                    let data = Packet::Data {
                        stream_id,
                        payload: buf[..n].to_vec(),
                    };
                    if send_packet(ws_tx, &data).await.is_err() {
                        break;
                    }
                    // Spend one credit; when the window is empty the
                    // next loop iteration waits for the client's
                    // CONTINUE (real backpressure, not a fake 128).
                    if client_flow {
                        w.take();
                    }
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
            },
            m = input_rx.recv() => match m {
                Some(bytes) => {
                    // #181/#196: bound the upstream write, hand the
                    // queued bytes back, and replenish the client's
                    // send window once half the buffer is consumed.
                    match tokio::time::timeout(upstream_write_timeout(), wr.write_all(&bytes))
                        .await
                    {
                        Ok(Ok(())) => {
                            budget.discharge(bytes.len());
                            if let Ok(mut t) = la.lock() {
                                *t = Instant::now();
                            }
                            /* #556: replenish the client's send window for
                               v1 clients too. The initial CONTINUE grants
                               every client a 128-frame send window; a v1
                               client that honors it (libcurl.js) starved
                               after INITIAL_BUFFER_SIZE frames because this
                               grant was gated on client_flow, stalling any
                               upload past ~8 MiB mid-stream (the fixture got
                               7 MiB, then silence). v1 clients that ignore
                               CONTINUE discard the packet, and the #183
                               queue caps still bound memory, so granting is
                               safe for both. */
                            if budget.grant_due() {
                                let _ = send_packet(
                                    ws_tx,
                                    &Packet::Continue {
                                        stream_id,
                                        buffer_remaining:
                                            wisp_core::handshake::INITIAL_BUFFER_SIZE,
                                    },
                                )
                                .await;
                            }
                        }
                        _ => {
                            // #351: upstream write failure, not EOF.
                            clean = false;
                            break;
                        }
                    }
                }
                None => break,
            },
        }
    }
    let _ = send_packet(
        ws_tx,
        &Packet::Close {
            stream_id,
            // #351: Voluntary is EOF only.
            reason: if clean {
                CloseReason::Voluntary
            } else {
                CloseReason::NetworkError
            },
        },
    )
    .await;
    tracing::info!(stream_id, clean, "tcp relay ended");
}

async fn spawn_tcp_relay(
    sess: &mut Session,
    stream_id: u32,
    port: u16,
    hostname: String,
    client_flow: bool,
) {
    let shared = sess.shared.clone();
    let ws_tx = sess.ws_tx.clone();
    let window = Arc::new(Window::default());
    let budget = Arc::new(StreamBudget::new(shared.server_queued.clone()));
    let last_active = Arc::new(Mutex::new(Instant::now()));
    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(64);

    let w = window.clone();
    let task_budget = budget.clone();
    let la = last_active.clone();
    let cfg = shared.cfg.clone();
    let dest = shared.dest.clone();
    let host = hostname.clone();
    let task = tokio::spawn(async move {
        let mut input_rx = input_rx;
        // Connect while draining early DATA (naive clients that do
        // not wait for CONTINUE); connect_validated carries one
        // overall deadline (DNS + every candidate address).
        let (rd, wr) = match connect_with_drain(
            &ws_tx,
            stream_id,
            &mut input_rx,
            connect_validated(&dest, &host, port, cfg.connect_timeout),
        )
        .await
        {
            // Input closed or pre-connect flood: the Close is sent,
            // nothing to relay.
            None => return,
            Some(Err(f)) => {
                tracing::info!(stream_id, host, port, failure = ?f, "connect failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: f.reason(),
                    },
                )
                .await;
                return;
            }
            Some(Ok((sock, prebuffer))) => {
                // wisp v2: CONTINUE is the CONNECT ack and grants the
                // initial send window. Send it only after the outbound
                // connect succeeded: on failure the client gets Close at
                // the connect phase instead of a mid-handshake Close
                // that curl reports as bogus SSL error 35.
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Continue {
                        stream_id,
                        buffer_remaining: wisp_core::handshake::INITIAL_BUFFER_SIZE,
                    },
                )
                .await;
                tracing::info!(stream_id, host, port, "tcp stream opened");
                let (rd, mut wr) = sock.into_split();
                // Flush what arrived during the connect, in order.
                let mut flush_failed = false;
                for chunk in &prebuffer {
                    if wr.write_all(chunk).await.is_err() {
                        flush_failed = true;
                        break;
                    }
                    // #340: the pre-connect charge is discharged at
                    // the socket write, not when the drain buffered
                    // it.
                    task_budget.discharge(chunk.len());
                }
                if flush_failed {
                    let _ = send_packet(
                        &ws_tx,
                        &Packet::Close {
                            stream_id,
                            // #351: the upstream socket refused the
                            // pre-connect flush: an error, not EOF.
                            reason: CloseReason::NetworkError,
                        },
                    )
                    .await;
                    return;
                }
                (rd, wr)
            }
        };
        tcp_relay_loop(
            rd,
            wr,
            input_rx,
            &ws_tx,
            stream_id,
            &w,
            &task_budget,
            client_flow,
            &la,
        )
        .await;
    });

    sess.streams.insert(
        stream_id,
        StreamEntry {
            kind: StreamKind::Tcp,
            input: input_tx,
            task,
            window,
            budget,
            last_active,
            udp_bytes: Arc::new(AtomicU64::new(0)),
            udp_packets: Arc::new(AtomicU64::new(0)),
        },
    );
}

#[allow(clippy::too_many_arguments)]
// ponytail: a params struct buys nothing here; the task closure owned these ten values before the extraction
/// One UDP relay stream: pump datagrams between the connected socket
/// and the wisp session. Extracted from the spawn task (#209/#210) so
/// the error and budget semantics are unit-testable.
async fn udp_relay_loop(
    sock: UdpSocket,
    ws_tx: mpsc::Sender<Message>,
    mut input_rx: mpsc::Receiver<Vec<u8>>,
    stream_id: u32,
    bytes_ctr: Arc<AtomicU64>,
    pkt_ctr: Arc<AtomicU64>,
    budget: &StreamBudget,
    la: Arc<Mutex<Instant>>,
    max_dgram: usize,
    max_bytes: u64,
    max_packets: u64,
) {
    let mut buf = vec![0u8; max_dgram];
    loop {
        tokio::select! {
            r = sock.recv(&mut buf) => match r {
                // #424: a zero-length datagram is legal UDP; tokio
                // surfaces it as Ok(0), which rides the Ok(n) arm
                // below and relays as an empty DATA payload instead
                // of being silently dropped.
                // #209: a connected UDP socket reports ECONNREFUSED
                // on Linux when an ICMP port-unreachable arrives; the
                // datagram is lost, the destination is not dead.
                Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => continue,
                Err(_) => break,
                Ok(n) => {
                    // #210: enforce the budget per datagram, not
                    // only in the 5 s sweep; over-budget datagrams
                    // are dropped and the stream stays open.
                    if bytes_ctr.load(Ordering::Relaxed) > max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) > max_packets
                    {
                        continue;
                    }
                    // 1 wisp DATA payload = 1 UDP datagram, always.
                    // No CONTINUE is ever sent for UDP streams.
                    let data = Packet::Data {
                        stream_id,
                        payload: buf[..n].to_vec(),
                    };
                    if send_packet(&ws_tx, &data).await.is_err() {
                        break;
                    }
                    bytes_ctr.fetch_add(n as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
            },
            m = input_rx.recv() => match m {
                Some(dgram) => {
                    if dgram.len() > max_dgram
                        || bytes_ctr.load(Ordering::Relaxed) > max_bytes
                        || pkt_ctr.load(Ordering::Relaxed) > max_packets
                    {
                        // #183: dropped datagrams were charged when
                        // queued; hand the bytes back.
                        budget.discharge(dgram.len());
                        continue;
                    }
                    // #209: ECONNREFUSED here is datagram loss too
                    // (a pending ICMP error can surface on send).
                    match sock.send(&dgram).await {
                        Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                            continue;
                        }
                        Err(_) => break,
                        Ok(_) => {}
                    }
                    budget.discharge(dgram.len());
                    bytes_ctr.fetch_add(dgram.len() as u64, Ordering::Relaxed);
                    pkt_ctr.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut t) = la.lock() {
                        *t = Instant::now();
                    }
                }
                None => break,
            },
        }
    }
}

async fn spawn_udp_relay(sess: &mut Session, stream_id: u32, port: u16, hostname: String) {
    let shared = sess.shared.clone();
    let ws_tx = sess.ws_tx.clone();
    let last_active = Arc::new(Mutex::new(Instant::now()));
    let udp_bytes = Arc::new(AtomicU64::new(0));
    let udp_packets = Arc::new(AtomicU64::new(0));
    let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(64);
    let budget = Arc::new(StreamBudget::new(shared.server_queued.clone()));

    let cfg = shared.cfg.clone();
    let dest = shared.dest.clone();
    let host = hostname.clone();
    let bytes_ctr = udp_bytes.clone();
    let pkt_ctr = udp_packets.clone();
    let task_budget = budget.clone();
    let la = last_active.clone();
    let max_dgram = cfg.max_udp_datagram;
    let max_bytes = cfg.max_udp_bytes;
    let max_packets = cfg.max_udp_packets;
    let task = tokio::spawn(async move {
        // One UDP socket per stream, connected to the validated
        // destination. Wisp v2.1 fixes the destination at CONNECT time
        // (no per-datagram destination prefix), so connect() is safe.
        // ponytail: unlike TCP this does not drain input while the
        // destination is being validated - a UDP CONNECT does no
        // outbound connect, only one policy-checked DNS lookup, so
        // the pending window is one lookup long; add a drain here if
        // a client ever manages to wedge the session on it.
        let addr = match udp_dest_validated(&dest, &host, port, cfg.connect_timeout).await {
            Ok(a) => a,
            Err(f) => {
                tracing::info!(stream_id, host, port, failure = ?f, "udp connect failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: f.reason(),
                    },
                )
                .await;
                return;
            }
        };
        let bind = if addr.is_ipv4() {
            "0.0.0.0:0"
        } else {
            "[::]:0"
        };
        let sock = match UdpSocket::bind(bind).await {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!(stream_id, %e, "udp bind failed");
                let _ = send_packet(
                    &ws_tx,
                    &Packet::Close {
                        stream_id,
                        reason: CloseReason::NetworkError,
                    },
                )
                .await;
                return;
            }
        };
        if let Err(e) = sock.connect(addr).await {
            tracing::warn!(stream_id, %e, "udp connect failed");
            let _ = send_packet(
                &ws_tx,
                &Packet::Close {
                    stream_id,
                    reason: CloseReason::NetworkError,
                },
            )
            .await;
            return;
        }
        tracing::info!(stream_id, host, port, "udp stream opened");
        udp_relay_loop(
            sock,
            ws_tx.clone(),
            input_rx,
            stream_id,
            bytes_ctr,
            pkt_ctr,
            &task_budget,
            la,
            max_dgram,
            max_bytes,
            max_packets,
        )
        .await;
        let _ = send_packet(
            &ws_tx,
            &Packet::Close {
                stream_id,
                reason: CloseReason::Voluntary,
            },
        )
        .await;
        tracing::info!(stream_id, "udp relay ended");
    });

    sess.streams.insert(
        stream_id,
        StreamEntry {
            kind: StreamKind::Udp,
            input: input_tx,
            task,
            window: Arc::new(Window::default()),
            budget,
            last_active,
            udp_bytes,
            udp_packets,
        },
    );
    // UDP streams get NO CONTINUE grant (wisp v2.1: flow control does
    // not apply to UDP).
}

pub async fn send_packet(tx: &WsTx, pkt: &Packet) -> Result<(), mpsc::error::SendError<Message>> {
    let frame = encode_packet(pkt).expect("#620: connect hostname exceeds the u8 length prefix");
    let mut out = BytesMut::with_capacity(5 + frame.payload.len());
    frame.encode_into(&mut out);
    tx.send(Message::Binary(out.to_vec())).await
}

/// Graceful shutdown: SIGINT or SIGTERM stops accepting; the process
/// exits after the in-flight request drains (wisp sockets close with
/// the process; relay tasks are tokio tasks, cancelled at exit).
pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::Digest;

    #[test]
    fn b64url_roundtrip_and_rejects() {
        assert_eq!(
            b64url_decode("L2Rpci9sYW5kaW5nLmh0bWw").unwrap(),
            b"/dir/landing.html"
        );
        assert_eq!(b64url_decode("").unwrap(), b"");
        assert!(b64url_decode("a").is_none()); // dangling partial byte
        assert!(b64url_decode("a b").is_none());
        assert!(b64url_decode("a===").is_none());
    }

    #[test]
    fn sensitive_paths_refused() {
        assert!(sensitive_path("/.git/config"));
        assert!(sensitive_path("/.env"));
        assert!(sensitive_path("/%2Eenv"));
        assert!(sensitive_path("/assets/Cargo.toml"));
        assert!(sensitive_path("/Cargo.lock"));
        assert!(sensitive_path("/target/debug/x"));
        assert!(!sensitive_path("/"));
        assert!(!sensitive_path("/index.html"));
        assert!(!sensitive_path("/sw.js"));
        assert!(!sensitive_path("/zlsw/app.js"));
    }

    #[test]
    fn percent_decode_catches_encoded_dotfiles() {
        assert_eq!(percent_decode("/%2Eenv"), "/.env");
        assert_eq!(percent_decode("/a%2Fb"), "/a/b");
        assert_eq!(percent_decode("/plain"), "/plain");
    }

    /// #211: the key-auth identity follows cfg.key_user, and a client
    /// sending any other username is refused even with a valid key.
    #[test]
    fn keyauth_identity_is_configurable() {
        use ed25519_dalek::{Signature, Signer, SigningKey};
        let sk = SigningKey::generate(&mut rand::rngs::OsRng);
        let vk = ed25519_dalek::VerifyingKey::from(&sk);
        let cfg = Config {
            key_user: "ada".into(),
            key_hex: Some(vk.as_bytes().iter().map(|b| format!("{b:02x}")).collect()),
            ..Default::default()
        };
        let sh = Shared::new(cfg);
        let ka = KeyAuth::new(true, vec![(sh.cfg.key_user.clone(), vk)]);
        let mut chal = ka.info_metadata();
        let challenge = chal.split_off(2); // [required][algorithms][challenge]
        let sig: Signature = sk.sign(&challenge);
        let mut h = sha2::Sha256::new();
        sha2::Digest::update(&mut h, vk.as_bytes());
        let key_hash = sha2::Digest::finalize(h);
        let payload_for = |user: &str| {
            let mut p = Vec::new();
            p.push(user.len() as u8);
            p.extend_from_slice(user.as_bytes());
            p.push(0b0000_0001); // ED25519
            p.extend_from_slice(&key_hash);
            p.extend_from_slice(&sig.to_bytes());
            p
        };
        assert!(matches!(
            check_auth(
                &sh,
                Some(&ka),
                &[(ExtensionId::KeyAuth, payload_for("ada"))]
            ),
            AuthState::Ok
        ));
        // The old hard-coded identity no longer satisfies the policy.
        assert!(matches!(
            check_auth(
                &sh,
                Some(&ka),
                &[(ExtensionId::KeyAuth, payload_for("user"))]
            ),
            AuthState::Reject(CloseReason::AuthBadSignature)
        ));
    }

    #[test]
    fn hex_decode_basics() {
        assert_eq!(hex_decode("00ff").unwrap(), vec![0u8, 255u8]);
        assert_eq!(hex_decode("0f").unwrap(), vec![15u8]);
        assert!(hex_decode("f").is_none()); // odd length
        assert!(hex_decode("zz").is_none());
        // Non-ASCII input must parse to None, never panic (#212): the
        // old str-sliced version panicked on a split UTF-8 sequence.
        assert!(hex_decode("££").is_none());
        assert!(hex_decode("🦀").is_none());
    }

    #[test]
    fn keyauth_flow_end_to_end() {
        use ed25519_dalek::{Signature, Signer, SigningKey};
        let sk = SigningKey::generate(&mut rand::rngs::OsRng);
        let vk = ed25519_dalek::VerifyingKey::from(&sk);
        // Verifying key as hex, exactly as ZL_WISP_ED25519_HEX expects.
        let cfg = Config {
            key_hex: Some(vk.as_bytes().iter().map(|b| format!("{:02x}", b)).collect()),
            ..Default::default()
        };
        let sh = Shared::new(cfg);
        // Missing key-auth extension: AuthRequired.
        match check_auth(&sh, None, &[]) {
            AuthState::Reject(CloseReason::AuthRequired) => {}
            other => panic!("expected AuthRequired, got {other:?}"),
        }
        // Build the same KeyAuth the session would (fresh challenge).
        let ka = KeyAuth::new(true, vec![("user".into(), vk)]);
        // Client signs the challenge from the INFO metadata.
        let mut chal = ka.info_metadata();
        let challenge = chal.split_off(2); // [required][algorithms][challenge]
        let sig: Signature = sk.sign(&challenge);
        let mut payload = Vec::new();
        payload.push(4); // "user".len()
        payload.extend_from_slice(b"user");
        payload.push(0b0000_0001); // ED25519
        let mut h = sha2::Sha256::new();
        sha2::Digest::update(&mut h, vk.as_bytes());
        payload.extend_from_slice(&sha2::Digest::finalize(h));
        payload.extend_from_slice(&sig.to_bytes());
        assert!(matches!(
            check_auth(&sh, Some(&ka), &[(ExtensionId::KeyAuth, payload.clone())]),
            AuthState::Ok
        ));
        // Tampered signature: AuthBadSignature.
        let mut bad = payload;
        let last = bad.len() - 1;
        bad[last] ^= 0xFF;
        match check_auth(&sh, Some(&ka), &[(ExtensionId::KeyAuth, bad)]) {
            AuthState::Reject(CloseReason::AuthBadSignature) => {}
            other => panic!("expected AuthBadSignature, got {other:?}"),
        }
    }

    #[test]
    fn connect_failure_reasons() {
        assert_eq!(ConnectFailure::Blocked.reason(), CloseReason::Blocked);
        assert_eq!(ConnectFailure::Dns.reason(), CloseReason::UnreachableHost);
        assert_eq!(
            ConnectFailure::DnsNotFound.reason(),
            CloseReason::UnreachableHost
        );
        assert_eq!(
            ConnectFailure::Timeout.reason(),
            CloseReason::ConnectTimedOut
        );
        assert_eq!(
            ConnectFailure::Refused.reason(),
            CloseReason::ConnectionRefused
        );
        assert_eq!(ConnectFailure::Network.reason(), CloseReason::NetworkError);
    }

    #[tokio::test]
    async fn connect_races_past_a_dead_first_address() {
        use socket2::{Domain, Socket, Type};
        // A backlog-1 listener whose accept queue is already full from
        // one pending connection: the kernel drops the next SYN, so a
        // fresh connect hangs exactly like a blackholed address
        // (multi-IP CDN hosts, dual-stack). Hostname multi.example.org
        // "resolves" through the test-only DNS override to
        // [dead, good]; the race must reach the good one.
        let dead = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
        dead.bind(
            &"127.0.0.1:0"
                .parse::<std::net::SocketAddr>()
                .unwrap()
                .into(),
        )
        .unwrap();
        dead.listen(1).unwrap();
        let dead_addr = dead.local_addr().unwrap().as_socket().unwrap();
        let _fills_queue = std::net::TcpStream::connect(dead_addr).unwrap();
        let good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good_port = good.local_addr().unwrap().port();
        let accept_one = tokio::spawn(async move {
            let _ = good.accept().await;
        });
        crate::dns::set_test_lookup(Some(vec![(
            "deadfirst.example.org",
            vec![dead_addr, SocketAddr::new([127, 0, 0, 1].into(), good_port)],
        )]));
        // The private-IP policy is a session-level concern, not the
        // race's; this test owns the address list.
        let dest = policy::DestinationPolicy {
            block_local_names: false,
            block_private_ips: false,
        };
        let t0 = Instant::now();
        let res = connect_validated(
            &dest,
            "deadfirst.example.org",
            good_port,
            Duration::from_secs(3),
        )
        .await;
        let elapsed = t0.elapsed();
        crate::dns::remove_test_lookup("deadfirst.example.org");
        accept_one.abort();
        assert!(
            res.is_ok(),
            "race must reach the good address, took {elapsed:?}"
        );
        // The win can only come from the staggered second attempt
        // (~250ms); the sequential behavior was a full 3s Timeout.
        assert!(
            elapsed < Duration::from_millis(1500),
            "dead first address starved the good one: {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn connect_race_good_first_is_immediate() {
        use socket2::{Domain, Socket, Type};
        // Control: same shapes, good address first. No stagger cost
        // at all - proves the race does not pay the 250ms when the
        // first hop answers.
        let dead = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
        dead.bind(
            &"127.0.0.1:0"
                .parse::<std::net::SocketAddr>()
                .unwrap()
                .into(),
        )
        .unwrap();
        dead.listen(1).unwrap();
        let dead_addr = dead.local_addr().unwrap().as_socket().unwrap();
        let _fills_queue = std::net::TcpStream::connect(dead_addr).unwrap();
        let good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good_port = good.local_addr().unwrap().port();
        let accept_one = tokio::spawn(async move {
            let _ = good.accept().await;
        });
        crate::dns::set_test_lookup(Some(vec![(
            "goodfirst.example.org",
            vec![SocketAddr::new([127, 0, 0, 1].into(), good_port), dead_addr],
        )]));
        let dest = policy::DestinationPolicy {
            block_local_names: false,
            block_private_ips: false,
        };
        let t0 = Instant::now();
        let res = connect_validated(
            &dest,
            "goodfirst.example.org",
            good_port,
            Duration::from_secs(3),
        )
        .await;
        let elapsed = t0.elapsed();
        crate::dns::remove_test_lookup("goodfirst.example.org");
        accept_one.abort();
        assert!(res.is_ok(), "good first address must win: {elapsed:?}");
        assert!(
            elapsed < Duration::from_millis(500),
            "good-first race should be near-immediate: {elapsed:?}"
        );
    }

    #[test]
    fn window_grant_take() {
        let w = Window::default();
        assert_eq!(w.get(), 0);
        assert!(!w.take());
        w.grant(2);
        assert!(w.take());
        assert!(w.take());
        assert!(!w.take());
        w.grant(5);
        assert_eq!(w.get(), 5);
    }

    #[test]
    fn auth_verdicts() {
        let mut cfg = Config::default();
        assert!(!auth_required_for(&cfg));
        cfg.password = Some(("ada".into(), "hunter2".into()));
        assert!(auth_required_for(&cfg));
        let sh = Shared::new(cfg);
        // No password extension declared: required.
        match check_auth(&sh, None, &[]) {
            AuthState::Reject(CloseReason::AuthRequired) => {}
            other => panic!("expected AuthRequired, got {other:?}"),
        }
        // Wrong credentials: bad credentials.
        let bad = wisp_core::extension::password_auth_client("ada", "wrong").unwrap();
        match check_auth(&sh, None, &[(ExtensionId::PasswordAuth, bad)]) {
            AuthState::Reject(CloseReason::AuthBadCredentials) => {}
            other => panic!("expected AuthBadCredentials, got {other:?}"),
        }
        // Right credentials: ok.
        let good = wisp_core::extension::password_auth_client("ada", "hunter2").unwrap();
        assert!(matches!(
            check_auth(&sh, None, &[(ExtensionId::PasswordAuth, good)]),
            AuthState::Ok
        ));
    }

    fn auth_required_for(cfg: &Config) -> bool {
        cfg.password.is_some() || cfg.key_hex.is_some()
    }

    #[test]
    fn config_clamps_bad_values() {
        // from_env reads real env vars; keep this test independent of
        // the environment by exercising the helpers instead.
        assert_eq!(env_num("ZL_TEST_NOPE", 5usize, 2), 5);
        assert_eq!(env_num::<usize>("ZL_TEST_X", 5, 2), 5);
        assert_eq!(env_secs("ZL_TEST_NOPE", 7).as_secs(), 7);
    }

    #[tokio::test]
    async fn tcp_relay_roundtrip_with_window() {
        // Local echo server. The REAL relay loop runs (tcp_relay_loop,
        // bug-scout fix: this test used to hand-copy the loop, and the
        // copy had already drifted); the destination policy is a
        // session-level concern, not the relay's.
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        let echo = tokio::spawn(async move {
            if let Ok((mut s, _)) = lst.accept().await {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            }
        });
        let sock = TcpStream::connect(addr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let window = Arc::new(Window::default());
        window.grant(8);
        let last_active = Arc::new(Mutex::new(Instant::now()));
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(8);
        let stream_id = 7u32;
        let w = window.clone();
        let la = last_active.clone();
        let relay = tokio::spawn(async move {
            let (rd, wr) = sock.into_split();
            tcp_relay_loop(
                rd,
                wr,
                input_rx,
                &ws_tx,
                stream_id,
                &w,
                &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
                true,
                &la,
            )
            .await;
        });

        // Outbound data through the input channel.
        input_tx.send(b"hello".to_vec()).await.unwrap();
        // The echo comes back as a wisp DATA packet on the ws channel.
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for echo")
            .expect("ws channel closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Data {
                stream_id: sid,
                payload,
            } => {
                assert_eq!(sid, 7);
                assert_eq!(payload, b"hello");
            }
            other => panic!("expected DATA, got {other:?}"),
        }
        // Window was spent.
        assert_eq!(window.get(), 7);
        relay.abort();
        echo.abort();
    }

    #[tokio::test]
    async fn tcp_relay_starved_window_keeps_draining_input() {
        // Bug-scout regression: while the window was starved the relay
        // blocked without draining its input channel. The session
        // loop then wedged on its bounded DATA send, and the CONTINUE
        // that grants the window could never be read: a full-duplex
        // deadlock. Input must keep flowing while the window is
        // closed, and the socket read must resume once granted.
        // Runs the REAL relay loop (tcp_relay_loop).
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        let echo = tokio::spawn(async move {
            if let Ok((mut s, _)) = lst.accept().await {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            }
        });
        let sock = TcpStream::connect(addr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let window = Arc::new(Window::default());
        // Deliberately starved: no initial grant.
        let la = Arc::new(Mutex::new(Instant::now()));
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(8);
        let stream_id = 9u32;
        let w = window.clone();
        let relay = tokio::spawn(async move {
            let (rd, wr) = sock.into_split();
            tcp_relay_loop(
                rd,
                wr,
                input_rx,
                &ws_tx,
                stream_id,
                &w,
                &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
                true,
                &la,
            )
            .await;
        });

        // More than the input channel's own capacity: with the old
        // code every send past the eighth wedged forever (nothing
        // drained while starved).
        for i in 0..10u8 {
            tokio::time::timeout(Duration::from_secs(5), input_tx.send(vec![i; 64]))
                .await
                .expect("input send wedged: starved relay not draining")
                .unwrap();
        }
        // Grant the window: the drained bytes come back as wisp DATA.
        window.grant(1000);
        let mut got = 0usize;
        while got < 10 * 64 {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
                .await
                .expect("timeout waiting for echo after grant")
                .expect("ws channel closed");
            let bin = match msg {
                Message::Binary(b) => b,
                other => panic!("expected binary, got {other:?}"),
            };
            let mut buf = BytesMut::from(&bin[..]);
            let frame = Frame::decode(&mut buf).unwrap().unwrap();
            match frame.parse_packet().unwrap() {
                Packet::Data {
                    stream_id: sid,
                    payload,
                } => {
                    assert_eq!(sid, 9);
                    got += payload.len();
                }
                other => panic!("expected DATA, got {other:?}"),
            }
        }
        assert_eq!(got, 640);
        relay.abort();
        echo.abort();
    }

    #[tokio::test]
    async fn failed_connect_closes_without_continue_and_is_reaped() {
        // Bug-scout regressions: (1) CONTINUE used to be granted
        // before the outbound connect, so a failed connect surfaced
        // as a mid-handshake Close (curl's bogus "SSL error 35") - a
        // failed connect must Close at the connect phase with NO
        // CONTINUE. (2) The finished relay's dead entry used to stay
        // in the session map until the idle sweep, counting toward
        // max_streams_per_conn.
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let mut sess = Session {
            shared: Shared::new(Config::default()),
            ws_tx,
            streams: std::collections::HashMap::new(),
            next_sweep: Instant::now(),
        };
        // Loopback is blocked by the default destination policy
        // (instant, no DNS); under the compat suite's test escape
        // hatch the connect is refused instead - both are honest
        // connect failures, both must Close without CONTINUE.
        spawn_tcp_relay(&mut sess, 7, 61999, "127.0.0.1".into(), true).await;
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout waiting for Close")
            .expect("ws channel closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 7);
                assert!(
                    matches!(
                        reason,
                        CloseReason::Blocked | CloseReason::ConnectionRefused
                    ),
                    "unexpected close reason {reason:?}"
                );
            }
            Packet::Continue { .. } => panic!("CONTINUE granted for a failed connect"),
            other => panic!("expected Close, got {other:?}"),
        }
        // The entry stays until the relay task finishes, then the
        // reap (Connect arm / sweep) must drop it: a dead stream must
        // not count toward max_streams_per_conn.
        let mut finished = false;
        for _ in 0..200 {
            finished = sess
                .streams
                .get(&7)
                .map(|e| e.task.is_finished())
                .unwrap_or(false);
            if finished {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(finished, "relay task must finish after a failed connect");
        sess.reap_finished();
        assert!(
            sess.streams.is_empty(),
            "finished relay entry must be reaped"
        );
    }

    /// #189: reserve_slot is check-and-increment in one step.
    #[test]
    fn reserve_slot_caps_global_and_per_ip() {
        let cfg = Config {
            max_connections: 2,
            ..Default::default()
        };
        let sh = Shared::new(cfg);
        let a: std::net::IpAddr = "1.2.3.4".parse().unwrap();
        assert!(reserve_slot(&sh, &a));
        assert!(reserve_slot(&sh, &a));
        assert!(!reserve_slot(&sh, &a), "global cap overshot");
        assert_eq!(sh.active.load(Ordering::SeqCst), 2);

        let cfg = Config {
            max_connections: 10,
            max_connections_per_ip: 1,
            ..Default::default()
        };
        let sh = Shared::new(cfg);
        let a: std::net::IpAddr = "1.2.3.4".parse().unwrap();
        let b: std::net::IpAddr = "5.6.7.8".parse().unwrap();
        assert!(reserve_slot(&sh, &a));
        assert!(!reserve_slot(&sh, &a), "per-IP cap overshot");
        assert!(reserve_slot(&sh, &b));
        assert_eq!(sh.active.load(Ordering::SeqCst), 2);
    }

    /// #198: the auth penalty boxes an IP at the threshold and clears
    /// on success.
    #[test]
    fn auth_penalty_threshold_and_clear() {
        let sh = Shared::new(Config::default());
        let ip: std::net::IpAddr = "1.2.3.4".parse().unwrap();
        for _ in 0..AUTH_FAIL_THRESHOLD - 1 {
            sh.auth_fail(&ip);
        }
        assert!(!sh.auth_refused(&ip), "below threshold: not boxed");
        sh.auth_fail(&ip);
        assert!(sh.auth_refused(&ip), "at threshold: boxed");
        sh.auth_ok(&ip);
        assert!(!sh.auth_refused(&ip), "success clears the box");
    }

    /// #183: the stream budget charges, discharges and settles.
    #[test]
    fn stream_budget_charge_discharge_settle() {
        let conn = Arc::new(AtomicU64::new(0));
        let b = StreamBudget::new(conn.clone());
        assert!(b.charge(2048));
        assert_eq!(b.queued.load(Ordering::Relaxed), 2048);
        assert_eq!(conn.load(Ordering::Relaxed), 2048);
        b.discharge(1024);
        assert_eq!(b.queued.load(Ordering::Relaxed), 1024);
        assert_eq!(conn.load(Ordering::Relaxed), 1024);
        b.settle();
        assert_eq!(b.queued.load(Ordering::Relaxed), 0);
        assert_eq!(conn.load(Ordering::Relaxed), 0);
        assert!(b.charge(STREAM_QUEUE_BYTES as usize));
        assert!(!b.charge(1), "per-stream cap must refuse");
        assert_eq!(b.queued.load(Ordering::Relaxed), STREAM_QUEUE_BYTES);
        b.settle();
        assert_eq!(conn.load(Ordering::Relaxed), 0);
    }

    /// #350: a discharge racing a settle used to wrap the counters
    /// and permanently wedge charge(); sub_clamped keeps the budget
    /// usable after the race.
    #[test]
    fn budget_never_wraps_on_double_discharge() {
        let conn = Arc::new(AtomicU64::new(0));
        let b = StreamBudget::new(conn.clone());
        assert!(b.charge(100));
        b.settle();
        // The stray discharge after settle is the race window.
        b.discharge(100);
        assert_eq!(b.queued.load(Ordering::Relaxed), 0);
        assert_eq!(conn.load(Ordering::Relaxed), 0);
        assert!(b.charge(64), "budget must still be usable after the race");
        b.settle();
        assert_eq!(conn.load(Ordering::Relaxed), 0);
    }

    /// #352: the server-wide stream-slot cap reserves, refuses at
    /// MAX_OPEN_STREAMS and releases without wrapping.
    #[test]
    fn stream_slot_cap_reserves_and_releases() {
        let sh = Shared::new(Config::default());
        for _ in 0..MAX_OPEN_STREAMS {
            assert!(sh.reserve_stream_slot());
        }
        assert!(
            !sh.reserve_stream_slot(),
            "server-wide stream cap must refuse"
        );
        sh.release_stream_slot();
        assert!(sh.reserve_stream_slot());
        // Clamp: releases beyond the live count must not wrap.
        for _ in 0..3 {
            sh.release_stream_slot();
        }
        assert_eq!(sh.live_streams.load(Ordering::SeqCst), MAX_OPEN_STREAMS - 3);
    }

    /// #196: a window grant is owed once half the initial buffer was
    /// consumed; grant_due is edge-triggered.
    #[test]
    fn grant_due_at_half_window() {
        let b = StreamBudget::new(Arc::new(AtomicU64::new(0)));
        assert!(!b.grant_due());
        for _ in 0..(wisp_core::handshake::INITIAL_BUFFER_SIZE / 2 - 1) {
            b.discharge(1);
        }
        assert!(!b.grant_due());
        b.discharge(1);
        assert!(b.grant_due());
        assert!(!b.grant_due());
    }

    /// #196: the server replenishes the client's send window during a
    /// sustained upload; CONTINUE is no longer once-per-stream.
    #[tokio::test]
    async fn tcp_relay_replenishes_client_window() {
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        let echo = tokio::spawn(async move {
            if let Ok((mut s, _)) = lst.accept().await {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            }
        });
        let sock = TcpStream::connect(addr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
        let window = Arc::new(Window::default());
        window.grant(wisp_core::handshake::INITIAL_BUFFER_SIZE);
        let la = Arc::new(Mutex::new(Instant::now()));
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(1024);
        let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
        let stream_id = 5u32;
        let w = window.clone();
        let b = budget.clone();
        let relay = tokio::spawn(async move {
            let (rd, wr) = sock.into_split();
            tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, true, &la).await;
        });
        for i in 0..200u8 {
            input_tx.send(vec![i; 64]).await.unwrap();
        }
        let mut continues = 0usize;
        let mut frames = 0usize;
        while frames < 200 && continues < 2 {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
                .await
                .expect("timeout waiting for relay output")
                .expect("ws channel closed");
            let bin = match msg {
                Message::Binary(b) => b,
                other => panic!("expected binary, got {other:?}"),
            };
            let mut buf = BytesMut::from(&bin[..]);
            let frame = Frame::decode(&mut buf).unwrap().unwrap();
            match frame.parse_packet().unwrap() {
                Packet::Continue {
                    stream_id,
                    buffer_remaining,
                } => {
                    assert_eq!(stream_id, 5);
                    assert_eq!(buffer_remaining, wisp_core::handshake::INITIAL_BUFFER_SIZE);
                    continues += 1;
                }
                Packet::Data { stream_id, payload } => {
                    assert_eq!(stream_id, 5);
                    frames += payload.len() / 64;
                }
                other => panic!("unexpected packet {other:?}"),
            }
        }
        assert!(
            continues >= 2,
            "sustained upload never earned a window replenish ({continues} grants)"
        );
        relay.abort();
        echo.abort();
    }

    /// #556: the SAME replenishment must reach v1 clients. A v1 client
    /// that honors the initial 128-frame CONTINUE (libcurl.js) starved
    /// after INITIAL_BUFFER_SIZE DATA frames: the grant below used to be
    /// gated on client_flow, so uploads past ~8 MiB stalled mid-stream
    /// with the window empty and the transfer paused forever.
    #[tokio::test]
    async fn tcp_relay_replenishes_client_window_v1() {
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        let echo = tokio::spawn(async move {
            if let Ok((mut s, _)) = lst.accept().await {
                let (mut r, mut w) = s.split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            }
        });
        let sock = TcpStream::connect(addr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(256);
        let window = Arc::new(Window::default());
        let la = Arc::new(Mutex::new(Instant::now()));
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(1024);
        let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
        let stream_id = 6u32;
        let w = window.clone();
        let b = budget.clone();
        let relay = tokio::spawn(async move {
            let (rd, wr) = sock.into_split();
            tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, false, &la).await;
        });
        for i in 0..200u8 {
            input_tx.send(vec![i; 64]).await.unwrap();
        }
        let mut continues = 0usize;
        let mut frames = 0usize;
        while frames < 200 && continues < 2 {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
                .await
                .expect("timeout waiting for relay output")
                .expect("ws channel closed");
            let bin = match msg {
                Message::Binary(b) => b,
                other => panic!("expected binary, got {other:?}"),
            };
            let mut buf = BytesMut::from(&bin[..]);
            let frame = Frame::decode(&mut buf).unwrap().unwrap();
            match frame.parse_packet().unwrap() {
                Packet::Continue {
                    stream_id,
                    buffer_remaining,
                } => {
                    assert_eq!(stream_id, 6);
                    assert_eq!(buffer_remaining, wisp_core::handshake::INITIAL_BUFFER_SIZE);
                    continues += 1;
                }
                Packet::Data { stream_id, payload } => {
                    assert_eq!(stream_id, 6);
                    frames += payload.len() / 64;
                }
                other => panic!("unexpected packet {other:?}"),
            }
        }
        assert!(
            continues >= 2,
            "v1 sustained upload never earned a window replenish ({continues} grants)"
        );
        relay.abort();
        echo.abort();
    }

    /// #181: an upstream that stops draining its receive buffer gets
    /// its relay write bounded instead of wedging the task forever.
    #[tokio::test]
    async fn wedged_upstream_write_times_out_and_closes() {
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        let sink = tokio::spawn(async move {
            if let Ok((s, _)) = lst.accept().await {
                // Hold the socket open and never read.
                tokio::time::sleep(Duration::from_secs(60)).await;
                drop(s);
            }
        });
        let sock = TcpStream::connect(addr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(64);
        let window = Arc::new(Window::default());
        let la = Arc::new(Mutex::new(Instant::now()));
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(1024);
        let budget = Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0))));
        let stream_id = 3u32;
        let w = window.clone();
        let b = budget.clone();
        let relay = tokio::spawn(async move {
            let (rd, wr) = sock.into_split();
            tcp_relay_loop(rd, wr, input_rx, &ws_tx, stream_id, &w, &b, false, &la).await;
        });
        // 8 MiB against a peer that never reads: the kernel buffers
        // fill and one write stalls into the bounded timeout.
        for _ in 0..128u32 {
            let _ = input_tx.try_send(vec![0u8; 64 * 1024]);
        }
        let mut closed = false;
        for _ in 0..40 {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
                .await
                .expect("timeout waiting for Close")
                .expect("ws channel closed without Close");
            let bin = match msg {
                Message::Binary(b) => b,
                other => panic!("expected binary, got {other:?}"),
            };
            let mut buf = BytesMut::from(&bin[..]);
            let frame = Frame::decode(&mut buf).unwrap().unwrap();
            if let Packet::Close { stream_id, .. } = frame.parse_packet().unwrap() {
                assert_eq!(stream_id, 3);
                closed = true;
                break;
            }
        }
        assert!(closed, "wedged upstream write never closed the stream");
        relay.abort();
        sink.abort();
    }

    /// #182: the handshake timeout is a first-class duration.
    #[test]
    fn handshake_timeout_default_and_kdl() {
        assert_eq!(Config::default().handshake_timeout, Duration::from_secs(10));
        let cfg = Config::from_kdl("handshake_timeout 25").unwrap();
        assert_eq!(cfg.handshake_timeout, Duration::from_secs(25));
    }

    #[tokio::test]
    async fn udp_relay_datagram_boundaries() {
        // Local UDP echo.
        let echo = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let eaddr = echo.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            loop {
                let (n, from) = match echo.recv_from(&mut buf).await {
                    Ok(x) => x,
                    Err(_) => break,
                };
                if echo.send_to(&buf[..n], from).await.is_err() {
                    break;
                }
            }
        });
        let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        sock.connect(eaddr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(8);
        let stream_id = 3u32;
        let bytes_ctr = Arc::new(AtomicU64::new(0));
        let pkt_ctr = Arc::new(AtomicU64::new(0));
        let la = Arc::new(Mutex::new(Instant::now()));
        let bc = bytes_ctr.clone();
        let pc = pkt_ctr.clone();
        let relay = tokio::spawn(async move {
            // The real loop, not a copy: the #209/#210 semantics live
            // in udp_relay_loop and must stay under test.
            udp_relay_loop(
                sock,
                ws_tx,
                input_rx,
                stream_id,
                bc,
                pc,
                &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
                la,
                4096,
                16 * 1024 * 1024,
                50_000,
            )
            .await
        });

        // Three datagrams in, three out; boundaries preserved and the
        // zero-length one included (#424: the socket arm relays it
        // as an empty DATA frame instead of dropping it).
        input_tx.send(Vec::new()).await.unwrap();
        input_tx.send(vec![1, 2, 3]).await.unwrap();
        input_tx.send(vec![4]).await.unwrap();
        let mut got: Vec<Vec<u8>> = Vec::new();
        for _ in 0..3 {
            let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
                .await
                .expect("timeout")
                .expect("closed");
            let bin = match msg {
                Message::Binary(b) => b,
                other => panic!("expected binary, got {other:?}"),
            };
            let mut buf = BytesMut::from(&bin[..]);
            let frame = Frame::decode(&mut buf).unwrap().unwrap();
            match frame.parse_packet().unwrap() {
                Packet::Data { payload, .. } => got.push(payload),
                other => panic!("expected DATA, got {other:?}"),
            }
        }
        assert_eq!(got, vec![Vec::new(), vec![1, 2, 3], vec![4]]);
        // The counter is bidirectional: 3 client->upstream datagrams
        // (one of them zero-length) plus the 3 echoed back (#424:
        // the empty echo now counts too).
        assert_eq!(pkt_ctr.load(Ordering::Relaxed), 6);
        relay.abort();
        echo_task.abort();
    }

    /// #209: an ICMP port-unreachable (ECONNREFUSED on the connected
    /// socket) is datagram loss, not stream death.
    #[tokio::test]
    async fn udp_relay_survives_econnrefused() {
        // A loopback port that is closed right now.
        let probe = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let closed = probe.local_addr().unwrap();
        drop(probe);
        let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        sock.connect(closed).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(8);
        let relay = tokio::spawn(async move {
            udp_relay_loop(
                sock,
                ws_tx,
                input_rx,
                7,
                Arc::new(AtomicU64::new(0)),
                Arc::new(AtomicU64::new(0)),
                &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
                Arc::new(Mutex::new(Instant::now())),
                4096,
                16 * 1024 * 1024,
                50_000,
            )
            .await
        });
        // Nobody listens on that port, so the ICMP error lands on the
        // next recv; the relay must drop it and stay alive.
        input_tx.send(vec![1, 2, 3]).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            !relay.is_finished(),
            "ECONNREFUSED must be datagram loss, not stream death (#209)"
        );
        assert!(ws_rx.try_recv().is_err(), "nothing was echoed");
        relay.abort();
    }

    /// #210: the budget is enforced in the recv arm, not only in the
    /// 5 s sweep. A double echo over the packet budget yields exactly
    /// one forwarded DATA; the second reply is dropped, stream alive.
    #[tokio::test]
    async fn udp_relay_enforces_budget_in_recv_arm() {
        // Echoes every datagram twice.
        let echo = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let eaddr = echo.local_addr().unwrap();
        let echo_task = tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            loop {
                let (n, from) = match echo.recv_from(&mut buf).await {
                    Ok(x) => x,
                    Err(_) => break,
                };
                if echo.send_to(&buf[..n], from).await.is_err() {
                    break;
                }
                if echo.send_to(&buf[..n], from).await.is_err() {
                    break;
                }
            }
        });
        let sock = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        sock.connect(eaddr).await.unwrap();
        let (ws_tx, mut ws_rx) = mpsc::channel::<Message>(16);
        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>(8);
        let relay = tokio::spawn(async move {
            udp_relay_loop(
                sock,
                ws_tx,
                input_rx,
                9,
                Arc::new(AtomicU64::new(0)),
                Arc::new(AtomicU64::new(0)),
                &Arc::new(StreamBudget::new(Arc::new(AtomicU64::new(0)))),
                Arc::new(Mutex::new(Instant::now())),
                4096,
                16 * 1024 * 1024,
                1, // one relayed datagram, then over budget
            )
            .await
        });
        input_tx.send(vec![7]).await.unwrap();
        let msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.recv())
            .await
            .expect("timeout")
            .expect("closed");
        let bin = match msg {
            Message::Binary(b) => b,
            other => panic!("expected binary, got {other:?}"),
        };
        let mut buf = BytesMut::from(&bin[..]);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        match frame.parse_packet().unwrap() {
            Packet::Data { payload, .. } => assert_eq!(payload, vec![7]),
            other => panic!("expected DATA, got {other:?}"),
        }
        // The doubled reply: the first rides within the budget, the
        // second is over it and must be dropped in the recv arm.
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            ws_rx.try_recv().is_err(),
            "over-budget datagram must be dropped, not relayed (#210)"
        );
        assert!(!relay.is_finished(), "a drop is not stream death");
        relay.abort();
        echo_task.abort();
    }
    // ---- Socket-level auth and exposure tests (2026-10-07 audit).
    // The CONTINUE-first bypass could not be caught by check_auth
    // unit tests: only a real socket drives the handshake loop. ----

    /// #533: an engine-route document the browser loads without the
    /// service worker (a sandboxed frame, measured on Chromium with
    /// CDP fromServiceWorker=false) must land on the honest notice
    /// page, not a silent bare 404. A plain static miss keeps its
    /// bare 404.
    #[tokio::test]
    async fn engine_route_bypass_serves_notice() {
        let addr = serve_app(Config::default()).await;
        async fn get_path(addr: SocketAddr, path: &str) -> String {
            let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
            let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
            s.write_all(req.as_bytes()).await.unwrap();
            let mut buf = Vec::new();
            s.read_to_end(&mut buf).await.unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        }
        for path in [
            "/j/sometoken",
            "/__zl_nav__/eHl6",
            "/__zl_navh__/tok/p",
            "/__zl_prel__/tail",
        ] {
            let text = get_path(addr, path).await;
            let head = text.lines().next().unwrap_or_default().to_string();
            assert!(head.contains("404"), "{path}: {head}");
            assert!(
                text.contains("Zeolite engine route"),
                "{path}: notice body missing"
            );
        }
        let text = get_path(addr, "/definitely-not-a-file").await;
        let head = text.lines().next().unwrap_or_default().to_string();
        assert!(head.contains("404"), "{head}");
        assert!(
            !text.contains("Zeolite engine route"),
            "a static miss must keep its bare 404"
        );
    }

    /// Bind the real axum app on an ephemeral port, with ConnectInfo.
    async fn serve_app(cfg: Config) -> SocketAddr {
        let shared = Shared::new(cfg);
        let app = build_app(shared);
        let lst = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = lst.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(lst, app.into_make_service_with_connect_info::<SocketAddr>())
                .await
                .unwrap();
        });
        addr
    }

    /// Raw HTTP request bytes for a /wisp/ WebSocket upgrade.
    fn upgrade_request(addr: &SocketAddr, origin: Option<&str>, protocol: bool) -> Vec<u8> {
        let mut req = format!(
            "GET /wisp/ HTTP/1.1\r\nHost: {}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n",
            addr
        );
        if protocol {
            req.push_str("Sec-WebSocket-Protocol: wisp\r\n");
        }
        if let Some(o) = origin {
            req.push_str(&format!("Origin: {o}\r\n"));
        }
        req.push_str("\r\n");
        req.into_bytes()
    }

    /// Open a TCP connection, send the upgrade request, return the
    /// response head plus the live stream.
    async fn http_upgrade(
        addr: &SocketAddr,
        origin: Option<&str>,
        protocol: bool,
    ) -> (String, tokio::net::TcpStream) {
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        s.write_all(&upgrade_request(addr, origin, protocol))
            .await
            .unwrap();
        // Read the head one byte at a time: the server's opening wisp
        // packet follows the 101 immediately, and a chunked read
        // swallows it into the head buffer (the auth tests then wait
        // for a packet this helper ate).
        let mut buf = Vec::new();
        let mut one = [0u8; 1];
        while s.read_exact(&mut one).await.is_ok() {
            buf.push(one[0]);
            if buf.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        (String::from_utf8_lossy(&buf).into_owned(), s)
    }

    /// Send one masked binary WebSocket frame (client frames MUST be
    /// masked per RFC 6455). Short payloads only.
    async fn ws_send(s: &mut tokio::net::TcpStream, payload: &[u8]) {
        assert!(
            payload.len() <= 125,
            "test helper handles short frames only"
        );
        let mask = [0x37u8, 0xfa, 0x21, 0x3d];
        let mut frame = vec![0x82u8, 0x80 | payload.len() as u8];
        frame.extend_from_slice(&mask);
        frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        s.write_all(&frame).await.unwrap();
    }

    /// Read one binary WebSocket frame's payload; None on a close
    /// frame, an unexpected opcode, or EOF.
    async fn ws_recv(s: &mut tokio::net::TcpStream) -> Option<Vec<u8>> {
        let mut hdr = [0u8; 2];
        s.read_exact(&mut hdr).await.ok()?;
        let opcode = hdr[0] & 0x0f;
        let len = hdr[1] & 0x7f;
        if opcode != 0x02 {
            return None;
        }
        let plen = match len {
            126 => {
                let mut ext = [0u8; 2];
                s.read_exact(&mut ext).await.ok()?;
                u16::from_be_bytes(ext) as usize
            }
            127 => {
                let mut ext = [0u8; 8];
                s.read_exact(&mut ext).await.ok()?;
                usize::try_from(u64::from_be_bytes(ext)).ok()?
            }
            n => n as usize,
        };
        let mut payload = vec![0u8; plen];
        s.read_exact(&mut payload).await.ok()?;
        Some(payload)
    }

    fn encode_pkt(pkt: &Packet) -> Vec<u8> {
        let frame =
            encode_packet(pkt).expect("#620: connect hostname exceeds the u8 length prefix");
        let mut buf = BytesMut::new();
        frame.encode_into(&mut buf);
        buf.to_vec()
    }

    fn decode_pkt(payload: &[u8]) -> Packet {
        let mut buf = BytesMut::from(payload);
        let frame = Frame::decode(&mut buf).unwrap().unwrap();
        frame.parse_packet().unwrap()
    }

    /// Receive one wisp packet with a timeout, decoded.
    async fn recv_pkt(s: &mut tokio::net::TcpStream) -> Packet {
        let payload = tokio::time::timeout(Duration::from_secs(5), ws_recv(s))
            .await
            .expect("timeout waiting for a wisp packet")
            .expect("socket closed waiting for a wisp packet");
        decode_pkt(&payload)
    }

    fn auth_cfg() -> Config {
        Config {
            password: Some(("ada".into(), "hunter2".into())),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn auth_continue_first_bypass_is_closed() {
        // The reported bypass: a v2 client that sends CONTINUE as its
        // first packet completes the handshake without any INFO
        // exchange, so check_auth never ran and the CONNECT gate
        // passed the unverified session.
        let addr = serve_app(auth_cfg()).await;
        let (head, mut sock) = http_upgrade(&addr, None, true).await;
        assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Continue {
                stream_id: 0,
                buffer_remaining: 16,
            }),
        )
        .await;
        match recv_pkt(&mut sock).await {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 0);
                assert_eq!(reason, CloseReason::AuthRequired);
            }
            other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn auth_info_without_extension_rejected() {
        // The legitimate-looking dodge: a v2 INFO exchange that never
        // offers the configured auth extension.
        let addr = serve_app(auth_cfg()).await;
        let (head, mut sock) = http_upgrade(&addr, None, true).await;
        assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Info {
                stream_id: 0,
                major: 2,
                minor: 1,
                extensions: vec![],
            }),
        )
        .await;
        match recv_pkt(&mut sock).await {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 0);
                assert_eq!(reason, CloseReason::AuthRequired);
            }
            other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn auth_v1_rejected_when_configured() {
        // v1 carries no extensions, so a v1 client can never
        // authenticate; the rejection follows the opening packet.
        let addr = serve_app(auth_cfg()).await;
        let (head, mut sock) = http_upgrade(&addr, None, false).await;
        assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
        match recv_pkt(&mut sock).await {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 0);
                assert_eq!(reason, CloseReason::AuthRequired);
            }
            other => panic!("expected CLOSE(0, AuthRequired), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn auth_valid_password_session_opens_streams() {
        // The fix must not break the real flow: INFO with the password
        // extension, then CONTINUE, then a CONNECT that the
        // destination policy answers (loopback is blocked here).
        let addr = serve_app(auth_cfg()).await;
        let (head, mut sock) = http_upgrade(&addr, None, true).await;
        assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
        let payload = wisp_core::extension::password_auth_client("ada", "hunter2").unwrap();
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Info {
                stream_id: 0,
                major: 2,
                minor: 1,
                extensions: vec![(ExtensionId::PasswordAuth as u8, payload)],
            }),
        )
        .await;
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Continue {
                stream_id: 0,
                buffer_remaining: 16,
            }),
        )
        .await;
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Connect {
                stream_id: 1,
                kind: StreamKind::Tcp,
                port: 61999,
                hostname: "127.0.0.1".into(),
            }),
        )
        .await;
        match recv_pkt(&mut sock).await {
            Packet::Close { stream_id, reason } => {
                assert_eq!(stream_id, 1);
                assert!(
                    matches!(
                        reason,
                        CloseReason::Blocked | CloseReason::ConnectionRefused
                    ),
                    "unexpected close reason {reason:?}"
                );
            }
            other => panic!("expected CLOSE(1, Blocked|Refused), got {other:?}"),
        }
    }

    /// Open a v2 session on an auth-free server and finish the handshake.
    async fn open_v2(addr: &SocketAddr) -> tokio::net::TcpStream {
        let (head, mut sock) = http_upgrade(addr, None, true).await;
        assert!(head.starts_with("HTTP/1.1 101"), "upgrade failed: {head}");
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Info { .. }));
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Info {
                stream_id: 0,
                major: 2,
                minor: 1,
                extensions: vec![],
            }),
        )
        .await;
        assert!(matches!(recv_pkt(&mut sock).await, Packet::Continue { .. }));
        sock
    }

    #[tokio::test]
    async fn invalid_connect_is_answered_with_a_close() {
        let addr = serve_app(Config::default()).await;
        let mut sock = open_v2(&addr).await;
        ws_send(
            &mut sock,
            &encode_pkt(&Packet::Connect {
                stream_id: 7,
                kind: StreamKind::Tcp,
                port: 0,
                hostname: "example.com".into(),
            }),
        )
        .await;
        match tokio::time::timeout(Duration::from_secs(2), ws_recv(&mut sock)).await {
            Ok(Some(p)) => match decode_pkt(&p) {
                Packet::Close { stream_id, reason } => {
                    assert_eq!(stream_id, 7);
                    assert_eq!(reason, CloseReason::InvalidInfo);
                }
                other => panic!("expected CLOSE(7, InvalidInfo), got {other:?}"),
            },
            other => panic!("the client heard nothing about a refused CONNECT: {other:?}"),
        }
    }

    #[tokio::test]
    async fn cross_site_wisp_origin_refused() {
        let addr = serve_app(Config::default()).await;
        // A browser origin from another site: refused.
        let (head, _s) = http_upgrade(&addr, Some("https://evil.example"), true).await;
        assert!(
            head.starts_with("HTTP/1.1 403"),
            "expected 403, got: {head}"
        );
        // Same-origin: allowed.
        let origin = format!("http://{addr}");
        let (head, _s) = http_upgrade(&addr, Some(&origin), true).await;
        assert!(
            head.starts_with("HTTP/1.1 101"),
            "same-origin refused: {head}"
        );
        // No Origin header (non-browser client): allowed.
        let (head, _s) = http_upgrade(&addr, None, true).await;
        assert!(
            head.starts_with("HTTP/1.1 101"),
            "origin-less refused: {head}"
        );
        // Explicitly allowlisted cross-origin: allowed, others refused.
        let addr2 = serve_app(Config {
            allowed_origins: vec!["https://partner.example".into()],
            ..Default::default()
        })
        .await;
        let (head, _s) = http_upgrade(&addr2, Some("https://partner.example"), true).await;
        assert!(
            head.starts_with("HTTP/1.1 101"),
            "allowlisted origin refused: {head}"
        );
        let (head, _s) = http_upgrade(&addr2, Some("https://evil.example"), true).await;
        assert!(
            head.starts_with("HTTP/1.1 403"),
            "expected 403, got: {head}"
        );
    }

    #[tokio::test]
    async fn static_responses_carry_security_headers() {
        let addr = serve_app(Config {
            frame_ancestors: Some("https://host.example".into()),
            ..Default::default()
        })
        .await;
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req =
            format!("GET /no-such-file HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = match s.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
        }
        let head = String::from_utf8_lossy(&buf).into_owned().to_lowercase();
        assert!(
            head.contains("x-content-type-options: nosniff"),
            "nosniff missing: {head}"
        );
        assert!(
            head.contains("content-security-policy: frame-ancestors https://host.example"),
            "frame-ancestors missing: {head}"
        );
    }

    #[tokio::test]
    async fn worker_static_response_has_scope_and_revalidation_headers() {
        let addr = serve_app(Config::default()).await;
        let mut s = tokio::net::TcpStream::connect(addr).await.unwrap();
        let req = format!("HEAD /sw.js HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        s.write_all(req.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = match s.read(&mut chunk).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            buf.extend_from_slice(&chunk[..n]);
        }
        let head = String::from_utf8_lossy(&buf).into_owned().to_lowercase();
        assert!(
            head.contains("service-worker-allowed: /"),
            "worker root-scope header missing: {head}"
        );
        assert!(
            head.contains("cache-control: no-cache"),
            "worker revalidation policy missing: {head}"
        );
        assert!(
            head.contains("x-content-type-options: nosniff"),
            "worker nosniff missing: {head}"
        );
    }

    #[test]
    fn auth_config_fails_closed() {
        // Half-set credentials are a hard error, never a silent None.
        assert!(auth_config(Some("ada".into()), None, None).is_err());
        assert!(auth_config(None, Some("hunter2".into()), None).is_err());
        // A malformed key is a hard error, whatever its length.
        assert!(auth_config(None, None, Some("zz".into())).is_err());
        assert!(auth_config(None, None, Some("g".repeat(64))).is_err());
        // 64 valid hex chars that are not a curve point are a hard
        // error too: from_bytes must run at startup (#212).
        let mut bad = [0xffu8; 32];
        while ed25519_dalek::VerifyingKey::from_bytes(&bad).is_ok() {
            bad[0] = bad[0].wrapping_add(1);
        }
        let bad_hex: String = bad.iter().map(|b| format!("{b:02x}")).collect();
        assert!(auth_config(None, None, Some(bad_hex)).is_err());
        // Valid shapes.
        let (pw, key) = auth_config(
            Some("ada".into()),
            Some("hunter2".into()),
            Some("00".repeat(32)),
        )
        .unwrap();
        assert_eq!(pw.unwrap().0, "ada");
        assert_eq!(key.unwrap().len(), 64);
        let (pw, key) = auth_config(None, None, None).unwrap();
        assert!(pw.is_none() && key.is_none());
    }

    #[test]
    fn kdl_config_parses_every_field() {
        let text = format!(
            "bind \"10.0.0.1\"\n\
             port 6003\n\
             static \"/srv\"\n\
             max_connections 5\n\
             max_connections_per_ip 2\n\
             max_streams_per_connection 3\n\
             connect_timeout 7\n\
             stream_idle_timeout 60\n\
             max_connection_duration 120\n\
             max_udp_datagram_size 128\n\
             max_udp_bytes 4096\n\
             max_udp_packets 9\n\
             max_ws_message 2048\n\
             motd \"hi\"\n\
             allowed_origins \"https://a.example\" \"https://b.example\"\n\
             frame_ancestors \"https://host.example\"\n\
             auth user=\"ada\" password=\"pw\" key_hex=\"{key}\" key_user=\"ada\"\n",
            key = "00".repeat(32)
        );
        let cfg = Config::from_kdl(&text).unwrap();
        assert_eq!(cfg.bind, "10.0.0.1");
        assert_eq!(cfg.port, 6003);
        assert_eq!(cfg.static_dir, "/srv");
        assert_eq!(cfg.max_connections, 5);
        assert_eq!(cfg.max_connections_per_ip, 2);
        assert_eq!(cfg.max_streams_per_conn, 3);
        assert_eq!(cfg.connect_timeout, Duration::from_secs(7));
        assert_eq!(cfg.stream_idle_timeout, Duration::from_secs(60));
        assert_eq!(cfg.max_conn_duration, Duration::from_secs(120));
        assert_eq!(cfg.max_udp_datagram, 128);
        assert_eq!(cfg.max_udp_bytes, 4096);
        assert_eq!(cfg.max_udp_packets, 9);
        assert_eq!(cfg.max_ws_message, 2048);
        assert_eq!(cfg.motd.as_deref(), Some("hi"));
        assert_eq!(
            cfg.allowed_origins,
            vec!["https://a.example", "https://b.example"]
        );
        assert_eq!(cfg.frame_ancestors.as_deref(), Some("https://host.example"));
        assert_eq!(cfg.password.unwrap().0, "ada");
        assert_eq!(cfg.key_hex, Some("00".repeat(32)));
        assert_eq!(cfg.key_user, "ada");
    }

    #[test]
    fn kdl_config_rejects_unknown_nodes_and_bad_values() {
        // Unknown nodes are hard errors: a typo must not silently
        // leave a setting at its default.
        assert!(Config::from_kdl("nonsense \"x\"").is_err());
        // Below-minimum and malformed values fail like env_num.
        assert!(Config::from_kdl("max_connections 0").is_err());
        assert!(Config::from_kdl("port \"sixty\"").is_err());
        assert!(Config::from_kdl("port 0").is_err());
        assert!(Config::from_kdl("connect_timeout 0").is_err());
        assert!(Config::from_kdl("bind 5").is_err());
    }

    #[test]
    fn kdl_config_auth_fails_closed() {
        // Half-set credentials in the file are a hard error,
        // exactly like the environment overlay.
        assert!(Config::from_kdl("auth user=\"ada\"").is_err());
        assert!(Config::from_kdl("auth password=\"pw\"").is_err());
        // A malformed key fails whatever its length.
        assert!(Config::from_kdl(&format!("auth key_hex=\"{}\"", "z".repeat(64))).is_err());
        // Both field shapes parse; good credentials land.
        let cfg = Config::from_kdl("auth user=\"ada\" password=\"pw\"").unwrap();
        assert_eq!(cfg.password.unwrap().0, "ada");
        let cfg = Config::from_kdl("auth {\n  user \"ada\"\n  password \"pw\"\n}").unwrap();
        assert_eq!(cfg.password.unwrap().0, "ada");
    }
}
