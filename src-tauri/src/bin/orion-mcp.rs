// Standalone Rust Stdio MCP Server binary for Orion Studio OmicWork.
// IMPORTANT: Must remain a console executable (NO `#![windows_subsystem = "windows"]`).
// Never write logs to stdout — stdout is reserved exclusively for JSON-RPC 2.0 responses.

use std::io::{self, BufRead, BufReader, BufWriter, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use rusqlite::Connection;
use serde_json::json;

use orion_studio_lib::omicwork_http::read_mcp_http_config;
use orion_studio_lib::omicwork_mcp::{handle_jsonrpc_str, McpMutationInfo};

const MAX_STDIO_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const INTERNAL_NOTIFY_TIMEOUT_MS: u64 = 150;

/// Reads the next JSON-RPC message from stdin, supporting both:
/// 1. Standard MCP newline-delimited JSON (`{...}\n` or `[...]\n`)
/// 2. Optional LSP-style `Content-Length: N\r\n\r\n<payload>` framing.
fn read_next_stdio_message<R: BufRead>(reader: &mut R) -> io::Result<Option<String>> {
    loop {
        let mut line = String::new();
        let bytes_read = reader.read_line(&mut line)?;
        if bytes_read == 0 {
            return Ok(None);
        }

        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            continue;
        }

        // Standard MCP stdio spec: newline-delimited JSON object or batch array
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            return Ok(Some(trimmed.to_string()));
        }

        // Graceful fallback for LSP-style `Content-Length:` header framing
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("content-length:") || lower.starts_with("content-type:") {
            let mut content_length: Option<usize> = parse_content_length_header(trimmed);
            loop {
                let mut hdr = String::new();
                let n = reader.read_line(&mut hdr)?;
                if n == 0 {
                    return Ok(None);
                }
                let hdr_trimmed = hdr.trim();
                if hdr_trimmed.is_empty() {
                    break;
                }
                if content_length.is_none() {
                    content_length = parse_content_length_header(hdr_trimmed);
                }
            }

            if let Some(len) = content_length {
                if len == 0 {
                    continue;
                }
                if len > MAX_STDIO_MESSAGE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        format!("MCP stdio message length {len} exceeds maximum limit"),
                    ));
                }
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf)?;
                let body = String::from_utf8(buf).map_err(|e| {
                    io::Error::new(io::ErrorKind::InvalidData, format!("Invalid UTF-8: {e}"))
                })?;
                let body_trimmed = body.trim_start_matches('\u{feff}').trim();
                if body_trimmed.is_empty() {
                    continue;
                }
                return Ok(Some(body_trimmed.to_string()));
            }
            continue;
        }

        // Pass unexpected non-empty lines through so dispatcher emits standard -32700 Parse error
        return Ok(Some(trimmed.to_string()));
    }
}

fn parse_content_length_header(line: &str) -> Option<usize> {
    let (name, value) = line.split_once(':')?;
    if name.trim().eq_ignore_ascii_case("content-length") {
        value.trim().parse::<usize>().ok()
    } else {
        None
    }
}

/// Fast best-effort notification to the running Orion Studio GUI's local Streamable HTTP server
/// so open desktop workbenches refresh instantaneously on stdio MCP mutations.
fn notify_running_gui(conn: &Connection, mutations: &[McpMutationInfo]) {
    if mutations.is_empty() {
        return;
    }
    let (http_enabled, port) = read_mcp_http_config(conn);
    if !http_enabled {
        return;
    }

    // Send notification for the last (most recent) mutation in a request/batch
    if let Some(mutation) = mutations.last() {
        notify_gui_http_port(port, mutation);
    }
}

fn notify_gui_http_port(port: u16, mutation: &McpMutationInfo) {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(INTERNAL_NOTIFY_TIMEOUT_MS);
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return;
    };
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_read_timeout(Some(timeout));

    let body = json!({
        "projectId": mutation.project_id,
        "sessionId": mutation.session_id,
        "reason": mutation.reason,
    })
    .to_string();

    let request = format!(
        "POST /internal/notify HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    );

    if stream.write_all(request.as_bytes()).is_ok() {
        let _ = stream.flush();
        let mut sink = [0u8; 128];
        let _ = stream.read(&mut sink);
    }
}

fn run_stdio_loop<R, W, F>(
    reader: &mut R,
    writer: &mut W,
    conn: &Connection,
    mut on_mutations: F,
) -> io::Result<()>
where
    R: BufRead,
    W: Write,
    F: FnMut(&[McpMutationInfo]),
{
    while let Some(raw_message) = read_next_stdio_message(reader)? {
        let outcome = handle_jsonrpc_str(conn, &raw_message);
        if let Some(response) = outcome.response {
            let encoded = serde_json::to_string(&response).map_err(|e| {
                io::Error::new(
                    io::ErrorKind::Other,
                    format!("Failed to serialize JSON-RPC response: {e}"),
                )
            })?;
            writer.write_all(encoded.as_bytes())?;
            writer.write_all(b"\n")?;
            writer.flush()?;
        }

        if !outcome.mutations.is_empty() {
            on_mutations(&outcome.mutations);
        }
    }
    Ok(())
}

fn main() {
    let (conn, _db_path) = match orion_studio_lib::state::open_shared_orion_db() {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("[orion-mcp] Failed to open Orion Studio SQLite database: {err}");
            std::process::exit(1);
        }
    };

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(stdout.lock());

    if let Err(err) = run_stdio_loop(&mut reader, &mut writer, &conn, |mutations| {
        notify_running_gui(&conn, mutations);
    }) {
        if err.kind() != io::ErrorKind::BrokenPipe {
            eprintln!("[orion-mcp] Fatal stdio transport error: {err}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn test_read_next_stdio_message_supports_ndjson_bom_and_content_length() {
        let content_length_payload = r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#;
        let input = format!(
            "\u{feff}{{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\"}}\n\r\nContent-Length: {}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n{}",
            content_length_payload.len(),
            content_length_payload
        );
        let mut cursor = Cursor::new(input.as_bytes());

        let m1 = read_next_stdio_message(&mut cursor).unwrap().unwrap();
        assert_eq!(m1, r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#);

        let m2 = read_next_stdio_message(&mut cursor).unwrap().unwrap();
        assert_eq!(m2, content_length_payload);

        assert!(read_next_stdio_message(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn test_run_stdio_loop_handles_initialize_notification_and_ping() {
        let conn = Connection::open_in_memory().unwrap();
        orion_studio_lib::db::init_db(&conn).unwrap();

        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":2,"method":"ping"}"#,
            "\n",
        );
        let mut reader = Cursor::new(input.as_bytes());
        let mut output = Vec::new();
        let mut mutation_count = 0usize;

        run_stdio_loop(&mut reader, &mut output, &conn, |m| {
            mutation_count += m.len();
        })
        .unwrap();

        assert_eq!(mutation_count, 0);
        let out_str = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = out_str.lines().collect();
        // Notification must not produce an output line -> exactly 2 lines
        assert_eq!(lines.len(), 2, "output was: {out_str}");
        let r1: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(r1["id"], 1);
        assert_eq!(r1["result"]["serverInfo"]["name"], "orion-studio-omicwork");
        assert_eq!(
            r1["result"]["serverInfo"]["version"],
            env!("CARGO_PKG_VERSION")
        );
        let r2: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r2["id"], 2);
        assert!(r2["result"].is_object());
    }
}
