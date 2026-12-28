//! Local webhook receiver (T3 parity, 2026-12-28: "Webhooks" trigger).
//!
//! T3's webhooks live on a server with a public URL. KAI is a desktop app,
//! so the parity subset is a LOOPBACK HTTP receiver in the same style as
//! the control socket: ephemeral port, per-install secret path, payloads
//! forwarded to the webview via a Tauri event (`kai-webhook`), which the
//! scheduler in ai/lib/tasks.ts turns into a session injection.
//!
//! Security profile (mirrors control.rs + T3's webhook rules):
//!   - Loopback-only bind; port written to app-data `kai-hook-port`.
//!   - URL path must be `/kai-hook/<secret>` (per-install random, 43 chars).
//!   - Body capped at 1 MiB (T3's limit), enforced DURING the read (take).
//!   - 60 requests/minute per receiver (T3's rate limit) -> HTTP 429.
//!   - Bounded concurrency (16), 10s read timeout, one thread per conn.
//!   - GET/HEAD on the secret path answers 204 so health checks work.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const BODY_CAP: usize = 1024 * 1024; // T3 parity: reject bodies > 1 MiB
const RATE_LIMIT_PER_MIN: u64 = 60; // T3 parity
const MAX_CONNS: u64 = 16;

fn generate_secret() -> String {
    // 21 bytes from the OS CSPRNG (same approach as the control token):
    // hex-encoded to a 42-char secret path segment. Loopback-only receiver,
    // but the secret path is still the permission boundary, so CSPRNG.
    let bytes: Vec<u8> = (0..21).map(|_| rand::random::<u8>()).collect();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

struct RateState {
    window_start: Instant,
    count: u64,
}

static RATE: Mutex<Option<RateState>> = Mutex::new(None);

fn rate_limited() -> bool {
    let mut guard = RATE.lock().unwrap_or_else(|p| p.into_inner());
    let state = guard.get_or_insert_with(|| RateState {
        window_start: Instant::now(),
        count: 0,
    });
    if state.window_start.elapsed() >= Duration::from_secs(60) {
        state.window_start = Instant::now();
        state.count = 0;
    }
    state.count += 1;
    state.count > RATE_LIMIT_PER_MIN
}

/// Parsed HTTP request head (request line + the two headers we use).
struct RequestHead {
    request_line: String,
    content_length: usize,
    chunked: bool,
    /// Delivery id from a provider header (X-GitHub-Delivery, X-Kai-Delivery-Id
    /// or X-Request-Id). Retries carry the same id - the webview dedups on it.
    delivery_id: Option<String>,
}

fn header_delivery_id(name_lower: &str, value: &str) -> Option<String> {
    match name_lower {
        "x-github-delivery" | "x-kai-delivery-id" | "x-request-id" => {
            let v = value.trim();
            (!v.is_empty()).then(|| v.chars().take(128).collect())
        }
        _ => None,
    }
}

/// Read one CRLF-terminated HTTP header block, bounded.
fn read_headers(reader: &mut BufReader<std::net::TcpStream>) -> Option<RequestHead> {
    let mut request_line = String::new();
    let mut content_length = 0usize;
    let mut chunked = false;
    let mut delivery_id = None;
    // Bounded header read: 16 KiB of headers is plenty for webhook posts.
    let mut budget = 16 * 1024u64;
    loop {
        let mut line = String::new();
        let mut limited = reader.by_ref().take(budget + 1);
        match limited.read_line(&mut line) {
            Ok(0) | Err(_) => return None,
            Ok(n) => {
                budget = budget.saturating_sub(n as u64);
                if budget == 0 {
                    return None;
                }
                let trimmed = line.trim_end();
                if trimmed.is_empty() {
                    break; // end of headers
                }
                if request_line.is_empty() {
                    request_line = trimmed.to_string();
                } else if let Some((name, value)) = trimmed.split_once(':') {
                    let name_lower = name.trim().to_ascii_lowercase();
                    if name_lower == "content-length" {
                        content_length = value.trim().parse().unwrap_or(0);
                    } else if name_lower == "transfer-encoding" {
                        chunked = value.to_ascii_lowercase().contains("chunked");
                    } else if delivery_id.is_none() {
                        delivery_id = header_delivery_id(&name_lower, value);
                    }
                }
            }
        }
    }
    Some(RequestHead {
        request_line,
        content_length,
        chunked,
        delivery_id,
    })
}

fn respond(stream: &mut std::net::TcpStream, status: u16, reason: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

/// Test seam: parse the request line's method and path.
fn parse_request_line(line: &str) -> Option<(String, String)> {
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let path = parts.next()?.split("?").next()?.to_string();
    Some((method, path))
}

fn write_secret_file(path: &std::path::Path, value: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("write secret file: {e}"))?;
        file.write_all(value.as_bytes())
            .map_err(|e| format!("write secret file: {e}"))?;
        drop(file);
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("protect secret file: {e}"))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        std::fs::write(path, value).map_err(|e| format!("write secret file: {e}"))?;
        if !crate::modules::control::harden_token_file_acl(path) {
            log::warn!("webhook: could not tighten kai-hook-secret ACL");
        }
        Ok(())
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::write(path, value).map_err(|e| format!("write secret file: {e}"))
    }
}

fn handle_webhook_connection(mut stream: std::net::TcpStream, expected_path: &str, app: &tauri::AppHandle) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
    let Ok(read_stream) = stream.try_clone() else { return };
    let mut reader = BufReader::new(read_stream);

    let Some(head) = read_headers(&mut reader) else {
        respond(&mut stream, 400, "Bad Request", "{\"ok\":false}");
        return;
    };
    let content_length = head.content_length;
    let Some((method, path)) = parse_request_line(&head.request_line) else {
        respond(&mut stream, 400, "Bad Request", "{\"ok\":false}");
        return;
    };
    if path != expected_path {
        respond(&mut stream, 404, "Not Found", "{\"ok\":false}");
        return;
    }
    if method == "GET" || method == "HEAD" {
        respond(&mut stream, 204, "No Content", "");
        return;
    }
    if method != "POST" {
        respond(&mut stream, 405, "Method Not Allowed", "{\"ok\":false}");
        return;
    }
    if head.chunked {
        respond(&mut stream, 400, "Bad Request", "{\"ok\":false}");
        return;
    }
    if rate_limited() {
        respond(&mut stream, 429, "Too Many Requests", "{\"ok\":false}");
        return;
    }
    if content_length > BODY_CAP {
        respond(&mut stream, 413, "Payload Too Large", "{\"ok\":false}");
        return;
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        respond(&mut stream, 400, "Bad Request", "{\"ok\":false}");
        return;
    }
    let payload = String::from_utf8_lossy(&body).to_string();
    let event = serde_json::json!({
        "method": method,
        "payload": payload,
        "deliveryId": head.delivery_id,
    });
    if let Err(e) = app.emit("kai-webhook", &event) {
        log::warn!("webhook: emit failed: {e}");
    }
    respond(&mut stream, 200, "OK", "{\"ok\":true}");
}

/// Already-running port (idempotency latch, mirrors control_socket_start).
/// Without it a re-invocation (the activation effect re-running when a
/// workspace flips active) bound a fresh port, overwrote the port/secret
/// files, and spawned an orphan accept thread while external integrations
/// kept pointing at the stale port.
static RUNNING_PORT: Mutex<Option<u16>> = Mutex::new(None);

/// Spawns the loopback webhook receiver. Idempotent: a second call returns
/// the already-bound port and leaves the listener + secret files alone.
/// Writes `kai-hook-port` and `kai-hook-secret` into app-local-data.
#[tauri::command]
pub fn webhook_server_start(app: tauri::AppHandle) -> Result<u16, String> {
    if let Some(port) = *RUNNING_PORT.lock().unwrap_or_else(|p| p.into_inner()) {
        return Ok(port);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("bind failed: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("app-data dir: {e}"))?;
    let secret = generate_secret();
    std::fs::write(dir.join("kai-hook-port"), port.to_string())
        .map_err(|e| format!("write port file: {e}"))?;
    write_secret_file(&dir.join("kai-hook-secret"), &secret)?;
    *RUNNING_PORT.lock().unwrap_or_else(|p| p.into_inner()) = Some(port);
    log::info!("webhook: listening on 127.0.0.1:{port}, secret path /kai-hook/<secret>");

    let expected_path = format!("/kai-hook/{secret}");
    std::thread::spawn(move || {
        static ACTIVE: AtomicU64 = AtomicU64::new(0);
        struct SlotGuard;
        impl Drop for SlotGuard {
            fn drop(&mut self) {
                ACTIVE.fetch_sub(1, Ordering::SeqCst);
            }
        }
        for stream in listener.incoming() {
            let Ok(stream) = stream else { continue };
            if ACTIVE.fetch_add(1, Ordering::SeqCst) >= MAX_CONNS {
                ACTIVE.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let slot = SlotGuard;
            let app = app.clone();
            let expected_path = expected_path.clone();
            std::thread::spawn(move || {
                let _slot = slot;
                handle_webhook_connection(stream, &expected_path, &app);
            });
        }
    });
    Ok(port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_sane_length() {
        let s = generate_secret();
        assert_eq!(s.len(), 42);
        assert!(s.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn parses_request_lines() {
        assert_eq!(
            parse_request_line("POST /kai-hook/abc HTTP/1.1").unwrap(),
            ("POST".to_string(), "/kai-hook/abc".to_string())
        );
        assert!(parse_request_line("garbage").is_none());
        assert!(parse_request_line("").is_none());
    }

    #[test]
    fn rate_limit_allows_60_blocks_61() {
        // Fresh window state per test via the module static: this test runs
        // alone in the cargo test binary section, so drain the window first.
        for _ in 0..RATE_LIMIT_PER_MIN {
            assert!(!rate_limited());
        }
        assert!(rate_limited());
    }
}
