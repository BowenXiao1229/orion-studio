use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use tokio::time::{interval, timeout};

use crate::db;
use crate::omicwork_mcp::{
    handle_jsonrpc_str, is_supported_protocol_version, DEFAULT_PROTOCOL_VERSION,
};
use crate::state::AppState;

pub const SETTING_MCP_HTTP_ENABLED: &str = "omicwork_mcp_http_enabled";
pub const SETTING_MCP_HTTP_PORT: &str = "omicwork_mcp_http_port";
pub const DEFAULT_MCP_HTTP_PORT: u16 = 47891;
pub const OMICWORK_UPDATED_EVENT: &str = "omicwork:updated";

const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const MAX_HTTP_BODY_BYTES: usize = 4 * 1024 * 1024;
const IO_READ_TIMEOUT_SECS: u64 = 15;
const SSE_HEARTBEAT_SECS: u64 = 25;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkUpdatedEvent {
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub reason: String,
    pub source: String,
}

#[derive(Debug, Clone, Default)]
pub struct HttpRuntimeStatus {
    pub running: bool,
    pub port: u16,
    pub last_error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InternalNotifyPayload {
    #[serde(default)]
    project_id: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Clone)]
pub(crate) enum HttpBackend {
    Tauri(AppHandle),
    #[cfg(test)]
    Test {
        db: Arc<StdMutex<Connection>>,
        events: Arc<StdMutex<Vec<OmicWorkUpdatedEvent>>>,
    },
}

impl HttpBackend {
    fn with_db<F, R>(&self, f: F) -> Result<R>
    where
        F: FnOnce(&Connection) -> Result<R>,
    {
        match self {
            HttpBackend::Tauri(app) => {
                let state = app.state::<AppState>();
                let conn = state.lock_db()?;
                f(&conn)
            }
            #[cfg(test)]
            HttpBackend::Test { db, .. } => {
                let conn = db
                    .lock()
                    .map_err(|_| anyhow!("Test SQLite connection mutex poisoned"))?;
                f(&conn)
            }
        }
    }

    fn emit_updated(&self, event: OmicWorkUpdatedEvent) {
        match self {
            HttpBackend::Tauri(app) => {
                let _ = app.emit(OMICWORK_UPDATED_EVENT, &event);
            }
            #[cfg(test)]
            HttpBackend::Test { events, .. } => {
                if let Ok(mut guard) = events.lock() {
                    guard.push(event);
                }
            }
        }
    }
}

struct RunningServer {
    port: u16,
    shutdown_tx: watch::Sender<bool>,
    task: JoinHandle<()>,
}

pub struct McpHttpController {
    lifecycle: AsyncMutex<Option<RunningServer>>,
    status: StdMutex<HttpRuntimeStatus>,
    generation: AtomicU64,
    sse_tx: broadcast::Sender<String>,
}

impl McpHttpController {
    fn new() -> Self {
        let (sse_tx, _) = broadcast::channel(64);
        Self {
            lifecycle: AsyncMutex::new(None),
            status: StdMutex::new(HttpRuntimeStatus {
                running: false,
                port: DEFAULT_MCP_HTTP_PORT,
                last_error: None,
            }),
            generation: AtomicU64::new(0),
            sse_tx,
        }
    }

    fn set_status(&self, running: bool, port: u16, last_error: Option<String>) {
        if let Ok(mut guard) = self.status.lock() {
            guard.running = running;
            guard.port = port;
            guard.last_error = last_error;
        }
    }

    pub fn get_status(&self) -> HttpRuntimeStatus {
        self.status
            .lock()
            .map(|g| g.clone())
            .unwrap_or(HttpRuntimeStatus {
                running: false,
                port: DEFAULT_MCP_HTTP_PORT,
                last_error: None,
            })
    }

    pub fn broadcast_resources_changed(&self) {
        let note = json!({
            "jsonrpc": "2.0",
            "method": "notifications/resources/list_changed"
        })
        .to_string();
        let _ = self.sse_tx.send(note);
    }

    pub async fn start_server(&self, app: AppHandle, port: u16) -> Result<()> {
        validate_port(port)?;
        let mut guard = self.lifecycle.lock().await;
        if let Some(existing) = guard.as_ref() {
            if existing.port == port && !existing.task.is_finished() {
                self.set_status(true, port, None);
                return Ok(());
            }
        }
        if let Some(old) = guard.take() {
            stop_running_server(old).await;
        }

        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let listener = match TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(err) => {
                let msg = format!("Failed to bind local MCP HTTP server on 127.0.0.1:{port}: {err}");
                self.set_status(false, port, Some(msg.clone()));
                return Err(anyhow!(msg));
            }
        };

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let backend = HttpBackend::Tauri(app);
        let sse_tx = self.sse_tx.clone();
        let status_ref = controller();
        let my_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;

        let task = tokio::spawn(async move {
            run_accept_loop(listener, port, backend, sse_tx, shutdown_rx).await;
            if status_ref.generation.load(Ordering::SeqCst) == my_gen {
                if let Ok(mut st) = status_ref.status.lock() {
                    st.running = false;
                }
            }
        });

        *guard = Some(RunningServer {
            port,
            shutdown_tx,
            task,
        });
        self.set_status(true, port, None);
        Ok(())
    }

    pub async fn stop_server(&self) -> Result<()> {
        let mut guard = self.lifecycle.lock().await;
        let current_port = self
            .status
            .lock()
            .map(|s| s.port)
            .unwrap_or(DEFAULT_MCP_HTTP_PORT);
        if let Some(running) = guard.take() {
            let port = running.port;
            stop_running_server(running).await;
            self.set_status(false, port, None);
        } else {
            self.set_status(false, current_port, None);
        }
        Ok(())
    }

    pub async fn restart_server(&self, app: AppHandle, port: u16) -> Result<()> {
        validate_port(port)?;
        self.stop_server().await?;
        self.start_server(app, port).await
    }
}

async fn stop_running_server(running: RunningServer) {
    let _ = running.shutdown_tx.send(true);
    let mut handle = running.task;
    if timeout(Duration::from_secs(2), &mut handle).await.is_err() {
        handle.abort();
    }
}

pub fn controller() -> Arc<McpHttpController> {
    static INSTANCE: OnceLock<Arc<McpHttpController>> = OnceLock::new();
    INSTANCE
        .get_or_init(|| Arc::new(McpHttpController::new()))
        .clone()
}

pub fn validate_port(port: u16) -> Result<u16> {
    if port < 1024 {
        return Err(anyhow!(
            "MCP HTTP port must be between 1024 and 65535 (got {port})"
        ));
    }
    Ok(port)
}

pub fn read_mcp_http_config(conn: &Connection) -> (bool, u16) {
    let enabled = db::get_setting(conn, SETTING_MCP_HTTP_ENABLED)
        .ok()
        .flatten()
        .map(|v| {
            !matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "false" | "0" | "no" | "off"
            )
        })
        .unwrap_or(true);
    let port = db::get_setting(conn, SETTING_MCP_HTTP_PORT)
        .ok()
        .flatten()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .filter(|&p| p >= 1024)
        .unwrap_or(DEFAULT_MCP_HTTP_PORT);
    (enabled, port)
}

pub fn auto_start_if_enabled(app: AppHandle) {
    let config = {
        let state = app.state::<AppState>();
        state
            .lock_db()
            .map(|conn| read_mcp_http_config(&conn))
            .unwrap_or((true, DEFAULT_MCP_HTTP_PORT))
    };

    let (enabled, port) = config;
    let ctrl = controller();
    ctrl.set_status(false, port, None);

    if enabled {
        tauri::async_runtime::spawn(async move {
            if let Err(err) = ctrl.start_server(app, port).await {
                eprintln!("[omicwork_http] Auto-start skipped: {err}");
            }
        });
    }
}

pub async fn start_server(app: AppHandle, port: u16) -> Result<()> {
    controller().start_server(app, port).await
}

pub async fn stop_server() -> Result<()> {
    controller().stop_server().await
}

pub async fn restart_server(app: AppHandle, port: u16) -> Result<()> {
    controller().restart_server(app, port).await
}

pub fn get_status() -> HttpRuntimeStatus {
    controller().get_status()
}

pub fn notify_sse_resources_changed() {
    controller().broadcast_resources_changed();
}

// ============================================================
// DNS Rebinding & Origin Validation
// ============================================================

fn is_localhost_origin(origin: &str) -> bool {
    let trimmed = origin.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower == "null"
        || lower == "http://tauri.localhost"
        || lower == "https://tauri.localhost"
        || (lower.starts_with("tauri://") && !lower.chars().any(char::is_whitespace))
    {
        return true;
    }

    let rest = if let Some(r) = lower.strip_prefix("http://") {
        r
    } else if let Some(r) = lower.strip_prefix("https://") {
        r
    } else {
        return false;
    };

    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('?') || authority.contains('#') {
        return false;
    }

    if let Some(after_bracket) = authority.strip_prefix("[::1]") {
        if after_bracket.is_empty() {
            return true;
        }
        if let Some(port_str) = after_bracket.strip_prefix(':') {
            return !port_str.is_empty() && port_str.chars().all(|c| c.is_ascii_digit());
        }
        return false;
    }

    let (host, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if let Some(p) = port_opt {
        if p.is_empty() || !p.chars().all(|c| c.is_ascii_digit()) {
            return false;
        }
    }
    matches!(host, "127.0.0.1" | "localhost")
}

/// Enforces strict localhost `Host` and `Origin` checks to mitigate DNS rebinding attacks.
pub fn validate_request_security(
    host: Option<&str>,
    origin: Option<&str>,
    bound_port: u16,
) -> Result<(), &'static str> {
    let raw_host = host
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .ok_or("Missing Host header")?;
    let host_lower = raw_host.to_ascii_lowercase();

    let allowed_ipv4 = format!("127.0.0.1:{bound_port}");
    let allowed_name = format!("localhost:{bound_port}");
    let allowed_ipv6 = format!("[::1]:{bound_port}");

    if host_lower != allowed_ipv4 && host_lower != allowed_name && host_lower != allowed_ipv6 {
        return Err("Forbidden Host header (only local 127.0.0.1/localhost allowed)");
    }

    if let Some(raw_origin) = origin {
        let trimmed = raw_origin.trim();
        if !trimmed.is_empty() && !is_localhost_origin(trimmed) {
            return Err("Forbidden Origin header (cross-origin request blocked)");
        }
    }

    Ok(())
}

// ============================================================
// Minimal HTTP/1.1 Server Loop & Parser
// ============================================================

async fn run_accept_loop(
    listener: TcpListener,
    bound_port: u16,
    backend: HttpBackend,
    sse_tx: broadcast::Sender<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _peer)) => {
                        let backend_clone = backend.clone();
                        let sse_tx_clone = sse_tx.clone();
                        let shutdown_clone = shutdown_rx.clone();
                        tokio::spawn(async move {
                            let _ = handle_connection(
                                stream,
                                bound_port,
                                backend_clone,
                                sse_tx_clone,
                                shutdown_clone,
                            )
                            .await;
                        });
                    }
                    Err(err) => {
                        eprintln!("[omicwork_http] accept error: {err}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }
    }
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

enum ParseError {
    BadRequest(&'static str),
    PayloadTooLarge,
    Closed,
}

async fn read_http_request(
    reader: &mut BufReader<&mut TcpStream>,
) -> std::result::Result<ParsedHttpRequest, ParseError> {
    let mut request_line = String::new();
    let n = timeout(
        Duration::from_secs(IO_READ_TIMEOUT_SECS),
        reader.read_line(&mut request_line),
    )
    .await
    .map_err(|_| ParseError::BadRequest("Request header timeout"))?
    .map_err(|_| ParseError::Closed)?;

    if n == 0 {
        return Err(ParseError::Closed);
    }
    if request_line.len() > 8192 {
        return Err(ParseError::BadRequest("Request line too long"));
    }

    let trimmed_line = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed_line.split_whitespace();
    let method = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing HTTP method"))?
        .to_ascii_uppercase();
    let target = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing request target"))?;
    let _version = parts
        .next()
        .ok_or(ParseError::BadRequest("Missing HTTP version"))?;

    let path = target.split('?').next().unwrap_or(target).to_string();

    let mut headers: HashMap<String, String> = HashMap::new();
    let mut total_header_bytes = request_line.len();

    loop {
        let mut line = String::new();
        let read_len = timeout(
            Duration::from_secs(IO_READ_TIMEOUT_SECS),
            reader.read_line(&mut line),
        )
        .await
        .map_err(|_| ParseError::BadRequest("Header timeout"))?
        .map_err(|_| ParseError::Closed)?;

        if read_len == 0 {
            return Err(ParseError::Closed);
        }
        total_header_bytes += read_len;
        if total_header_bytes > MAX_HTTP_HEADER_BYTES {
            return Err(ParseError::BadRequest("Headers too large"));
        }

        let clean = line.trim_end_matches(['\r', '\n']);
        if clean.is_empty() {
            break;
        }
        let Some((name, value)) = clean.split_once(':') else {
            return Err(ParseError::BadRequest("Malformed header line"));
        };
        let key = name.trim().to_ascii_lowercase();
        let val = value.trim().to_string();
        if key == "host" && headers.contains_key("host") {
            return Err(ParseError::BadRequest("Duplicate Host header"));
        }
        headers.insert(key, val);
    }

    if headers
        .get("expect")
        .map(|v| v.eq_ignore_ascii_case("100-continue"))
        .unwrap_or(false)
    {
        let _ = reader
            .get_mut()
            .write_all(b"HTTP/1.1 100 Continue\r\n\r\n")
            .await;
        let _ = reader.get_mut().flush().await;
    }

    let is_chunked = headers
        .get("transfer-encoding")
        .map(|v| v.to_ascii_lowercase().contains("chunked"))
        .unwrap_or(false);

    let body = if is_chunked {
        read_chunked_body(reader).await?
    } else if let Some(cl_raw) = headers.get("content-length") {
        let content_length: usize = cl_raw
            .trim()
            .parse()
            .map_err(|_| ParseError::BadRequest("Invalid Content-Length"))?;
        if content_length > MAX_HTTP_BODY_BYTES {
            return Err(ParseError::PayloadTooLarge);
        }
        let mut buf = vec![0u8; content_length];
        if content_length > 0 {
            timeout(
                Duration::from_secs(IO_READ_TIMEOUT_SECS),
                reader.read_exact(&mut buf),
            )
            .await
            .map_err(|_| ParseError::BadRequest("Request body timeout"))?
            .map_err(|_| ParseError::BadRequest("Incomplete request body"))?;
        }
        buf
    } else {
        Vec::new()
    };

    Ok(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

async fn read_chunked_body(
    reader: &mut BufReader<&mut TcpStream>,
) -> std::result::Result<Vec<u8>, ParseError> {
    let mut out = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = timeout(
            Duration::from_secs(IO_READ_TIMEOUT_SECS),
            reader.read_line(&mut size_line),
        )
        .await
        .map_err(|_| ParseError::BadRequest("Chunk header timeout"))?
        .map_err(|_| ParseError::BadRequest("Incomplete chunk header"))?;
        if n == 0 {
            return Err(ParseError::BadRequest("Unexpected EOF in chunked body"));
        }
        let hex_part = size_line
            .trim_end_matches(['\r', '\n'])
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = usize::from_str_radix(hex_part, 16)
            .map_err(|_| ParseError::BadRequest("Invalid chunk size"))?;

        if chunk_len == 0 {
            // Drain optional trailing headers until blank line
            loop {
                let mut trailer = String::new();
                let m = timeout(
                    Duration::from_secs(IO_READ_TIMEOUT_SECS),
                    reader.read_line(&mut trailer),
                )
                .await
                .map_err(|_| ParseError::BadRequest("Chunk trailer timeout"))?
                .map_err(|_| ParseError::BadRequest("Incomplete chunk trailer"))?;
                if m == 0 || trailer.trim_end_matches(['\r', '\n']).is_empty() {
                    break;
                }
            }
            break;
        }

        if out.len().saturating_add(chunk_len) > MAX_HTTP_BODY_BYTES {
            return Err(ParseError::PayloadTooLarge);
        }

        let start = out.len();
        out.resize(start + chunk_len, 0);
        timeout(
            Duration::from_secs(IO_READ_TIMEOUT_SECS),
            reader.read_exact(&mut out[start..]),
        )
        .await
        .map_err(|_| ParseError::BadRequest("Chunk body timeout"))?
        .map_err(|_| ParseError::BadRequest("Incomplete chunk data"))?;

        // Consume trailing CRLF after chunk payload
        let mut crlf = String::new();
        let _ = timeout(
            Duration::from_secs(IO_READ_TIMEOUT_SECS),
            reader.read_line(&mut crlf),
        )
        .await
        .map_err(|_| ParseError::BadRequest("Chunk delimiter timeout"))?
        .map_err(|_| ParseError::BadRequest("Incomplete chunk delimiter"))?;
    }
    Ok(out)
}

fn sanitize_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|c| *c != '\r' && *c != '\n')
        .collect::<String>()
}

async fn write_http_response(
    stream: &mut TcpStream,
    status_line: &str,
    content_type: Option<&str>,
    extra_headers: &[(&str, String)],
    body: &[u8],
) -> Result<()> {
    let mut head = format!("HTTP/1.1 {status_line}\r\n");
    if let Some(ct) = content_type {
        head.push_str(&format!("Content-Type: {ct}\r\n"));
    }
    head.push_str(&format!("Content-Length: {}\r\n", body.len()));
    head.push_str("Connection: close\r\n");
    for (k, v) in extra_headers {
        head.push_str(&format!("{k}: {}\r\n", sanitize_header_value(v)));
    }
    head.push_str("\r\n");

    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;
    Ok(())
}

async fn write_json_response(
    stream: &mut TcpStream,
    status_line: &str,
    extra_headers: &[(&str, String)],
    value: &Value,
) -> Result<()> {
    let bytes = serde_json::to_vec(value).context("serialize JSON response")?;
    write_http_response(
        stream,
        status_line,
        Some("application/json; charset=utf-8"),
        extra_headers,
        &bytes,
    )
    .await
}

async fn handle_connection(
    mut stream: TcpStream,
    bound_port: u16,
    backend: HttpBackend,
    sse_tx: broadcast::Sender<String>,
    mut shutdown_rx: watch::Receiver<bool>,
) -> Result<()> {
    let req = {
        let mut reader = BufReader::new(&mut stream);
        match read_http_request(&mut reader).await {
            Ok(req) => req,
            Err(ParseError::Closed) => return Ok(()),
            Err(ParseError::PayloadTooLarge) => {
                let _ = write_json_response(
                    &mut stream,
                    "413 Payload Too Large",
                    &[],
                    &json!({ "error": "Request body exceeds 4 MiB limit" }),
                )
                .await;
                return Ok(());
            }
            Err(ParseError::BadRequest(msg)) => {
                let _ = write_json_response(
                    &mut stream,
                    "400 Bad Request",
                    &[],
                    &json!({ "error": msg }),
                )
                .await;
                return Ok(());
            }
        }
    };

    let host_header = req.headers.get("host").map(String::as_str);
    let origin_header = req.headers.get("origin").map(String::as_str);

    if let Err(reason) = validate_request_security(host_header, origin_header, bound_port) {
        let _ = write_json_response(
            &mut stream,
            "403 Forbidden",
            &[],
            &json!({ "error": reason }),
        )
        .await;
        return Ok(());
    }

    let cors_origin = origin_header
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(sanitize_header_value);

    let mut base_cors_headers: Vec<(&str, String)> = Vec::new();
    if let Some(ref origin) = cors_origin {
        base_cors_headers.push(("Access-Control-Allow-Origin", origin.clone()));
        base_cors_headers.push(("Vary", "Origin".to_string()));
    }

    match (req.method.as_str(), req.path.as_str()) {
        ("OPTIONS", "/mcp") | ("OPTIONS", "/health") => {
            let allow_origin = cors_origin.unwrap_or_else(|| "http://localhost".to_string());
            let headers = vec![
                ("Access-Control-Allow-Origin", allow_origin),
                (
                    "Access-Control-Allow-Methods",
                    "GET, POST, DELETE, OPTIONS".to_string(),
                ),
                (
                    "Access-Control-Allow-Headers",
                    "Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id".to_string(),
                ),
                (
                    "Access-Control-Expose-Headers",
                    "MCP-Protocol-Version, Mcp-Session-Id".to_string(),
                ),
                ("Access-Control-Max-Age", "600".to_string()),
                ("Vary", "Origin".to_string()),
            ];
            write_http_response(&mut stream, "204 No Content", None, &headers, &[]).await?;
        }

        ("GET", "/health") => {
            let body = json!({
                "ok": true,
                "app": "Orion Studio",
                "version": env!("CARGO_PKG_VERSION"),
                "port": bound_port,
            });
            write_json_response(&mut stream, "200 OK", &base_cors_headers, &body).await?;
        }

        ("POST", "/mcp") => {
            let body_str = match String::from_utf8(req.body) {
                Ok(s) => s,
                Err(_) => {
                    let err_json = json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32700, "message": "Request body must be valid UTF-8 JSON" }
                    });
                    write_json_response(
                        &mut stream,
                        "400 Bad Request",
                        &base_cors_headers,
                        &err_json,
                    )
                    .await?;
                    return Ok(());
                }
            };

            let outcome = match backend.with_db(|conn| Ok(handle_jsonrpc_str(conn, &body_str))) {
                Ok(o) => o,
                Err(err) => {
                    let err_json = json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32603, "message": format!("Internal DB error: {err}") }
                    });
                    write_json_response(
                        &mut stream,
                        "500 Internal Server Error",
                        &base_cors_headers,
                        &err_json,
                    )
                    .await?;
                    return Ok(());
                }
            };

            if !outcome.mutations.is_empty() {
                for m in &outcome.mutations {
                    backend.emit_updated(OmicWorkUpdatedEvent {
                        project_id: m.project_id.clone(),
                        session_id: m.session_id.clone(),
                        reason: m.reason.clone(),
                        source: "mcp_http".to_string(),
                    });
                }
                let note = json!({
                    "jsonrpc": "2.0",
                    "method": "notifications/resources/list_changed"
                })
                .to_string();
                let _ = sse_tx.send(note);
            }

            let req_proto = req
                .headers
                .get("mcp-protocol-version")
                .map(|s| s.trim())
                .filter(|s| is_supported_protocol_version(s));
            let resp_proto = outcome
                .protocol_version
                .as_deref()
                .or(req_proto)
                .unwrap_or(DEFAULT_PROTOCOL_VERSION)
                .to_string();

            let mut resp_headers = base_cors_headers;
            resp_headers.push(("MCP-Protocol-Version", resp_proto));

            if let Some(resp_val) = outcome.response {
                write_json_response(&mut stream, "200 OK", &resp_headers, &resp_val).await?;
            } else {
                write_http_response(&mut stream, "202 Accepted", None, &resp_headers, &[]).await?;
            }
        }

        ("GET", "/mcp") => {
            let sse_proto = req
                .headers
                .get("mcp-protocol-version")
                .map(|s| s.trim())
                .filter(|s| is_supported_protocol_version(s))
                .unwrap_or(DEFAULT_PROTOCOL_VERSION);
            let mut head = format!(
                "HTTP/1.1 200 OK\r\n\
                 Content-Type: text/event-stream; charset=utf-8\r\n\
                 Cache-Control: no-cache\r\n\
                 Connection: keep-alive\r\n\
                 MCP-Protocol-Version: {sse_proto}\r\n"
            );
            for (k, v) in &base_cors_headers {
                head.push_str(&format!("{k}: {}\r\n", sanitize_header_value(v)));
            }
            head.push_str("\r\n: orion-studio-omicwork mcp stream connected\n\n");
            stream.write_all(head.as_bytes()).await?;
            stream.flush().await?;

            let mut sse_rx = sse_tx.subscribe();
            let mut heartbeat = interval(Duration::from_secs(SSE_HEARTBEAT_SECS));
            // Skip immediate first tick
            heartbeat.tick().await;

            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = heartbeat.tick() => {
                        if stream.write_all(b": heartbeat\n\n").await.is_err() {
                            break;
                        }
                        if stream.flush().await.is_err() {
                            break;
                        }
                    }
                    msg = sse_rx.recv() => {
                        match msg {
                            Ok(payload) => {
                                let frame = format!("event: message\ndata: {payload}\n\n");
                                if stream.write_all(frame.as_bytes()).await.is_err() {
                                    break;
                                }
                                if stream.flush().await.is_err() {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        }

        ("DELETE", "/mcp") => {
            let mut resp_headers = base_cors_headers;
            resp_headers.push((
                "MCP-Protocol-Version",
                DEFAULT_PROTOCOL_VERSION.to_string(),
            ));
            write_json_response(&mut stream, "200 OK", &resp_headers, &json!({ "ok": true }))
                .await?;
        }

        ("POST", "/internal/notify") => {
            let parsed: InternalNotifyPayload =
                serde_json::from_slice(&req.body).unwrap_or(InternalNotifyPayload {
                    project_id: None,
                    session_id: None,
                    reason: None,
                });
            backend.emit_updated(OmicWorkUpdatedEvent {
                project_id: parsed.project_id,
                session_id: parsed.session_id,
                reason: parsed.reason.unwrap_or_else(|| "mcp_stdio".to_string()),
                source: "mcp_stdio".to_string(),
            });
            let note = json!({
                "jsonrpc": "2.0",
                "method": "notifications/resources/list_changed"
            })
            .to_string();
            let _ = sse_tx.send(note);

            write_json_response(
                &mut stream,
                "200 OK",
                &base_cors_headers,
                &json!({ "ok": true }),
            )
            .await?;
        }

        (_, "/mcp") | (_, "/health") | (_, "/internal/notify") => {
            write_json_response(
                &mut stream,
                "405 Method Not Allowed",
                &base_cors_headers,
                &json!({ "error": "Method not allowed" }),
            )
            .await?;
        }

        _ => {
            write_json_response(
                &mut stream,
                "404 Not Found",
                &base_cors_headers,
                &json!({ "error": "Not found" }),
            )
            .await?;
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_test_server() -> (
        u16,
        Arc<StdMutex<Vec<OmicWorkUpdatedEvent>>>,
        watch::Sender<bool>,
        JoinHandle<()>,
    ) {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::init_db(&conn).unwrap();
        let db = Arc::new(StdMutex::new(conn));
        let events = Arc::new(StdMutex::new(Vec::new()));

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (sse_tx, _) = broadcast::channel(32);

        let backend = HttpBackend::Test {
            db,
            events: events.clone(),
        };
        let handle = tokio::spawn(async move {
            run_accept_loop(listener, port, backend, sse_tx, shutdown_rx).await;
        });

        (port, events, shutdown_tx, handle)
    }

    async fn send_raw_http(port: u16, raw_request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(raw_request.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();
        let mut resp = Vec::new();
        stream.read_to_end(&mut resp).await.unwrap();
        String::from_utf8(resp).unwrap()
    }

    #[test]
    fn test_validate_request_security_blocks_dns_rebinding_and_bad_origin() {
        assert!(validate_request_security(Some("127.0.0.1:47891"), None, 47891).is_ok());
        assert!(validate_request_security(Some("localhost:47891"), None, 47891).is_ok());
        assert!(validate_request_security(Some("[::1]:47891"), None, 47891).is_ok());
        assert!(validate_request_security(
            Some("127.0.0.1:47891"),
            Some("http://localhost:1420"),
            47891
        )
        .is_ok());
        assert!(validate_request_security(
            Some("127.0.0.1:47891"),
            Some("tauri://localhost"),
            47891
        )
        .is_ok());
        assert!(validate_request_security(Some("127.0.0.1:47891"), Some("null"), 47891).is_ok());

        // Reject missing or wrong Host
        assert!(validate_request_security(None, None, 47891).is_err());
        assert!(validate_request_security(Some("attacker.example:47891"), None, 47891).is_err());
        assert!(validate_request_security(Some("localhost.evil.com:47891"), None, 47891).is_err());
        assert!(validate_request_security(Some("127.0.0.1:9999"), None, 47891).is_err());

        // Reject cross-origin or spoofed userinfo Origin
        assert!(validate_request_security(
            Some("127.0.0.1:47891"),
            Some("https://evil.example"),
            47891
        )
        .is_err());
        assert!(validate_request_security(
            Some("127.0.0.1:47891"),
            Some("http://localhost@evil.example"),
            47891
        )
        .is_err());
        assert!(validate_request_security(
            Some("127.0.0.1:47891"),
            Some("http://localhost.evil.example"),
            47891
        )
        .is_err());
    }

    #[tokio::test]
    async fn test_http_endpoints_security_mcp_notify_and_sse() {
        let (port, events, shutdown_tx, handle) = spawn_test_server().await;

        // 1. GET /health
        let health = send_raw_http(
            port,
            &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        )
        .await;
        assert!(health.starts_with("HTTP/1.1 200 OK\r\n"), "{health}");
        assert!(health.contains("\"ok\":true"), "{health}");
        assert!(health.contains("\"app\":\"Orion Studio\""), "{health}");
        assert!(
            health.contains(&format!("\"version\":\"{}\"", env!("CARGO_PKG_VERSION"))),
            "{health}"
        );

        // 2. DNS-rebinding Host rejection -> 403
        let bad_host = send_raw_http(
            port,
            &format!("GET /health HTTP/1.1\r\nHost: evil.com:{port}\r\n\r\n"),
        )
        .await;
        assert!(bad_host.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{bad_host}");

        // 3. Cross-origin Origin rejection -> 403
        let bad_origin = send_raw_http(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: https://evil.com\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        )
        .await;
        assert!(
            bad_origin.starts_with("HTTP/1.1 403 Forbidden\r\n"),
            "{bad_origin}"
        );

        // 4. OPTIONS /mcp -> 204
        let opt = send_raw_http(
            port,
            &format!(
                "OPTIONS /mcp HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: http://localhost:1420\r\n\r\n"
            ),
        )
        .await;
        assert!(opt.starts_with("HTTP/1.1 204 No Content\r\n"), "{opt}");
        assert!(
            opt.contains("Access-Control-Allow-Origin: http://localhost:1420"),
            "{opt}"
        );

        // 5. POST /mcp initialize
        let init_body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-06-18" }
        })
        .to_string();
        let init_resp = send_raw_http(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{init_body}",
                init_body.len()
            ),
        )
        .await;
        assert!(init_resp.starts_with("HTTP/1.1 200 OK\r\n"), "{init_resp}");
        assert!(
            init_resp.contains("MCP-Protocol-Version: 2025-06-18"),
            "{init_resp}"
        );
        assert!(init_resp.contains("orion-studio-omicwork"), "{init_resp}");

        // 6. POST /mcp notification -> 202 Accepted
        let notif_body = json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        })
        .to_string();
        let notif_resp = send_raw_http(
            port,
            &format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{notif_body}",
                notif_body.len()
            ),
        )
        .await;
        assert!(
            notif_resp.starts_with("HTTP/1.1 202 Accepted\r\n"),
            "{notif_resp}"
        );

        // 7. Connect SSE client on GET /mcp, then POST /internal/notify and verify event delivery
        let mut sse_stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        sse_stream
            .write_all(
                format!("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/event-stream\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut sse_reader = BufReader::new(sse_stream);
        let mut sse_headers = String::new();
        loop {
            let mut line = String::new();
            sse_reader.read_line(&mut line).await.unwrap();
            if line == "\r\n" || line == "\n" || line.is_empty() {
                break;
            }
            sse_headers.push_str(&line);
        }
        assert!(sse_headers.contains("text/event-stream"), "{sse_headers}");
        let mut comment_line = String::new();
        sse_reader.read_line(&mut comment_line).await.unwrap();
        let mut blank_line = String::new();
        sse_reader.read_line(&mut blank_line).await.unwrap();

        let notify_body = json!({
            "projectId": "proj-1",
            "sessionId": "sess-1",
            "reason": "propose_decision"
        })
        .to_string();
        let notify_resp = send_raw_http(
            port,
            &format!(
                "POST /internal/notify HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{notify_body}",
                notify_body.len()
            ),
        )
        .await;
        assert!(
            notify_resp.starts_with("HTTP/1.1 200 OK\r\n"),
            "{notify_resp}"
        );

        let mut evt_line = String::new();
        let mut data_line = String::new();
        timeout(Duration::from_secs(2), sse_reader.read_line(&mut evt_line))
            .await
            .unwrap()
            .unwrap();
        timeout(Duration::from_secs(2), sse_reader.read_line(&mut data_line))
            .await
            .unwrap()
            .unwrap();
        assert!(evt_line.contains("event: message"), "{evt_line}");
        assert!(
            data_line.contains("notifications/resources/list_changed"),
            "{data_line}"
        );

        let captured = events.lock().unwrap().clone();
        assert!(captured.iter().any(|e| {
            e.source == "mcp_stdio"
                && e.session_id.as_deref() == Some("sess-1")
                && e.reason == "propose_decision"
        }));

        // 8. POST /mcp tools/call with Transfer-Encoding: chunked + verify mcp_http event emitted
        let tool_body = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "omicwork_status",
                "arguments": {
                    "conversationId": "conv-http-chunked",
                    "goalTitle": "Chunked HTTP Test"
                }
            }
        })
        .to_string();
        let chunked_req = format!(
            "POST /mcp HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{tool_body}\r\n0\r\n\r\n",
            tool_body.len()
        );
        let chunked_resp = send_raw_http(port, &chunked_req).await;
        assert!(
            chunked_resp.starts_with("HTTP/1.1 200 OK\r\n"),
            "{chunked_resp}"
        );
        assert!(chunked_resp.contains("conv-http-chunked"), "{chunked_resp}");

        let captured_after_http = events.lock().unwrap().clone();
        assert!(captured_after_http.iter().any(|e| {
            e.source == "mcp_http"
                && e.session_id.as_deref() == Some("conv-http-chunked")
                && e.reason == "status"
        }));

        // 9. DELETE /mcp -> 200 OK
        let del = send_raw_http(
            port,
            &format!("DELETE /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"),
        )
        .await;
        assert!(del.starts_with("HTTP/1.1 200 OK\r\n"), "{del}");

        let _ = shutdown_tx.send(true);
        let _ = timeout(Duration::from_secs(2), handle).await;
    }
}
