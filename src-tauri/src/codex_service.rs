use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Result;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

use crate::ai_provider;
use crate::db;
use crate::state::AppState;
use crate::zotero_models::{
    CodexAuthDonePayload, CodexAuthEvent, CodexDonePayload, CodexErrorPayload, CodexLoginHandle,
    CodexStatus, CodexStreamEvent, CodexUsage,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

// ============================================================
// Request / Outcome / Error Types
// ============================================================

#[derive(Debug, Clone)]
pub struct CodexExecRequest {
    pub run_id: String,
    pub session_key: String,
    pub prompt: String,
    pub binary_path: String,
    pub work_dir: PathBuf,
    pub model: String,
    pub reasoning_effort: String,
    pub use_mcp: bool,
    pub enable_search: bool,
    pub ephemeral: bool,
    pub resume_thread_id: Option<String>,
    pub output_schema_path: Option<PathBuf>,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone)]
pub struct CodexRunOutcome {
    pub thread_id: Option<String>,
    pub final_text: String,
    pub usage: Option<CodexUsage>,
    pub duration_ms: u64,
    pub exit_code: i32,
}

#[derive(Debug, Clone)]
pub enum CodexRunError {
    SpawnFailed(String),
    Cancelled,
    Timeout(u64),
    TurnFailed {
        message: String,
        stderr: String,
    },
    NonZeroExit {
        exit_code: i32,
        message: String,
        stderr: String,
    },
}

impl CodexRunError {
    pub fn to_error_payload(&self, run_id: &str, session_key: &str) -> CodexErrorPayload {
        match self {
            CodexRunError::SpawnFailed(msg) => CodexErrorPayload {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                code: "SPAWN_FAILED".to_string(),
                message: msg.clone(),
                stderr: None,
                cancelled: false,
            },
            CodexRunError::Cancelled => CodexErrorPayload {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                code: "CANCELLED".to_string(),
                message: "已取消当前 Codex 任务".to_string(),
                stderr: None,
                cancelled: true,
            },
            CodexRunError::Timeout(secs) => CodexErrorPayload {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                code: "TIMEOUT".to_string(),
                message: format!("Codex 执行超时（>{secs}s）"),
                stderr: None,
                cancelled: false,
            },
            CodexRunError::TurnFailed { message, stderr } => CodexErrorPayload {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                code: "TURN_FAILED".to_string(),
                message: message.clone(),
                stderr: if stderr.trim().is_empty() {
                    None
                } else {
                    Some(stderr.clone())
                },
                cancelled: false,
            },
            CodexRunError::NonZeroExit {
                exit_code,
                message,
                stderr,
            } => CodexErrorPayload {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                code: if message.to_ascii_lowercase().contains("login")
                    || stderr.to_ascii_lowercase().contains("not logged in")
                {
                    "NOT_AUTHENTICATED".to_string()
                } else {
                    "NON_ZERO_EXIT".to_string()
                },
                message: format!("{message} (exit={exit_code})"),
                stderr: if stderr.trim().is_empty() {
                    None
                } else {
                    Some(stderr.clone())
                },
                cancelled: false,
            },
        }
    }
}

// ============================================================
// Pure CLI Argument Builder & JSONL Parser
// ============================================================

pub fn build_codex_args(req: &CodexExecRequest) -> Vec<String> {
    build_codex_args_with_images(req, &[])
}

pub fn build_codex_args_with_images(req: &CodexExecRequest, image_paths: &[PathBuf]) -> Vec<String> {
    let mut args = Vec::with_capacity(28 + image_paths.len() * 2);

    // Mandatory global flags MUST precede `exec`
    args.push("-a".to_string());
    args.push("never".to_string());
    if req.enable_search {
        args.push("--search".to_string());
    }

    let effort = match req.reasoning_effort.trim() {
        "low" | "medium" | "high" | "xhigh" | "max" | "ultra" => req.reasoning_effort.trim(),
        _ => "medium",
    };

    if let Some(ref thread_id) = req.resume_thread_id {
        // Multi-turn continuation: `codex -a never exec resume ... <thread_id> -`
        // Note: `resume` does NOT accept `-C`, `-s`, `--color`; uses current_dir + `-c sandbox_mode="read-only"`
        args.push("exec".to_string());
        args.push("resume".to_string());
        #[cfg(windows)]
        {
            args.push("-c".to_string());
            args.push(r#"windows.sandbox="unelevated""#.to_string());
        }
        args.push("-c".to_string());
        args.push(format!(r#"model_reasoning_effort="{effort}""#));
        args.push("-c".to_string());
        args.push(r#"sandbox_mode="read-only""#.to_string());

        if req.use_mcp {
            args.push("-c".to_string());
            args.push("notify=[]".to_string());
            args.push("--trust".to_string());
        } else {
            args.push("--ignore-user-config".to_string());
        }

        if !req.model.trim().is_empty() {
            args.push("-m".to_string());
            args.push(req.model.trim().to_string());
        }

        for img_path in image_paths {
            args.push("-i".to_string());
            args.push(img_path.to_string_lossy().into_owned());
        }

        args.push("--skip-git-repo-check".to_string());
        args.push("--json".to_string());
        args.push(thread_id.trim().to_string());
        args.push("-".to_string());
    } else {
        // Fresh `codex -a never exec ... --json -`
        args.push("exec".to_string());
        #[cfg(windows)]
        {
            args.push("-c".to_string());
            args.push(r#"windows.sandbox="unelevated""#.to_string());
        }
        args.push("-c".to_string());
        args.push(format!(r#"model_reasoning_effort="{effort}""#));

        if req.use_mcp {
            args.push("-c".to_string());
            args.push("notify=[]".to_string());
            args.push("--trust".to_string());
        } else {
            args.push("--ignore-user-config".to_string());
        }

        if !req.model.trim().is_empty() {
            args.push("-m".to_string());
            args.push(req.model.trim().to_string());
        }

        args.push("-C".to_string());
        args.push(req.work_dir.to_string_lossy().into_owned());
        args.push("-s".to_string());
        args.push("read-only".to_string());
        args.push("--color".to_string());
        args.push("never".to_string());
        args.push("--skip-git-repo-check".to_string());

        if req.ephemeral {
            args.push("--ephemeral".to_string());
        }

        if let Some(ref schema_path) = req.output_schema_path {
            args.push("--output-schema".to_string());
            args.push(schema_path.to_string_lossy().into_owned());
        }

        for img_path in image_paths {
            args.push("-i".to_string());
            args.push(img_path.to_string_lossy().into_owned());
        }

        args.push("--json".to_string());
        args.push("-".to_string());
    }

    args
}

#[derive(Debug, Clone)]
pub struct ParsedCodexLine {
    pub event: Option<CodexStreamEvent>,
    pub thread_id: Option<String>,
    pub final_message: Option<String>,
    pub usage: Option<CodexUsage>,
    pub error_message: Option<String>,
}

pub fn parse_codex_jsonl_line(
    line: &str,
    run_id: &str,
    session_key: &str,
) -> Option<ParsedCodexLine> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let raw_type = val.get("type")?.as_str()?.to_string();

    let mut out = ParsedCodexLine {
        event: None,
        thread_id: None,
        final_message: None,
        usage: None,
        error_message: None,
    };

    match raw_type.as_str() {
        "thread.started" => {
            if let Some(tid) = val.get("thread_id").and_then(|v| v.as_str()) {
                out.thread_id = Some(tid.to_string());
                out.event = Some(CodexStreamEvent {
                    run_id: run_id.to_string(),
                    session_key: session_key.to_string(),
                    kind: "session".to_string(),
                    thread_id: Some(tid.to_string()),
                    text: None,
                    tool_name: None,
                    status: Some("会话已建立".to_string()),
                    usage: None,
                    raw_type,
                });
            }
        }
        "turn.started" => {
            out.event = Some(CodexStreamEvent {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                kind: "status".to_string(),
                thread_id: None,
                text: None,
                tool_name: None,
                status: Some("Codex 正在思考...".to_string()),
                usage: None,
                raw_type,
            });
        }
        "item.started" | "item.updated" => {
            if let Some(item) = val.get("item") {
                let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match item_type {
                    "agent_message" => {
                        let txt = item
                            .get("delta")
                            .or_else(|| item.get("text"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        if txt.is_some() {
                            out.event = Some(CodexStreamEvent {
                                run_id: run_id.to_string(),
                                session_key: session_key.to_string(),
                                kind: "message_delta".to_string(),
                                thread_id: None,
                                text: txt,
                                tool_name: None,
                                status: None,
                                usage: None,
                                raw_type,
                            });
                        }
                    }
                    "reasoning" => {
                        let txt = item
                            .get("text")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        out.event = Some(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "thinking".to_string(),
                            thread_id: None,
                            text: txt,
                            tool_name: None,
                            status: Some("推理中...".to_string()),
                            usage: None,
                            raw_type,
                        });
                    }
                    "mcp_tool_call" | "command_execution" | "web_search" => {
                        let tool_name = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .or_else(|| item.get("command"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(item_type)
                            .to_string();
                        let query_hint = item
                            .get("query")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        out.event = Some(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "tool_start".to_string(),
                            thread_id: None,
                            text: query_hint,
                            tool_name: Some(tool_name),
                            status: Some(format!("正在调用 {item_type}...")),
                            usage: None,
                            raw_type,
                        });
                    }
                    _ => {}
                }
            }
        }
        "item.completed" => {
            if let Some(item) = val.get("item") {
                let item_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match item_type {
                    "agent_message" => {
                        if let Some(txt) = item.get("text").and_then(|v| v.as_str()) {
                            out.final_message = Some(txt.to_string());
                            out.event = Some(CodexStreamEvent {
                                run_id: run_id.to_string(),
                                session_key: session_key.to_string(),
                                kind: "message".to_string(),
                                thread_id: None,
                                text: Some(txt.to_string()),
                                tool_name: None,
                                status: None,
                                usage: None,
                                raw_type,
                            });
                        }
                    }
                    "reasoning" => {
                        let txt = item
                            .get("text")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        out.event = Some(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "thinking".to_string(),
                            thread_id: None,
                            text: txt,
                            tool_name: None,
                            status: Some("推理完成".to_string()),
                            usage: None,
                            raw_type,
                        });
                    }
                    "mcp_tool_call" | "command_execution" | "web_search" => {
                        let tool_name = item
                            .get("tool")
                            .or_else(|| item.get("name"))
                            .or_else(|| item.get("command"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(item_type)
                            .to_string();
                        out.event = Some(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "tool_end".to_string(),
                            thread_id: None,
                            text: item
                                .get("query")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            tool_name: Some(tool_name),
                            status: Some(format!("{item_type} 完成")),
                            usage: None,
                            raw_type,
                        });
                    }
                    "error" => {
                        if let Some(msg) = item.get("message").and_then(|v| v.as_str()) {
                            out.error_message = Some(msg.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        "turn.completed" => {
            if let Some(u) = val.get("usage") {
                let usage = CodexUsage {
                    input_tokens: u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                    cached_input_tokens: u
                        .get("cached_input_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    cache_write_input_tokens: u
                        .get("cache_write_input_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                    output_tokens: u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0),
                    reasoning_output_tokens: u
                        .get("reasoning_output_tokens")
                        .and_then(|v| v.as_u64())
                        .unwrap_or(0),
                };
                out.usage = Some(usage.clone());
                out.event = Some(CodexStreamEvent {
                    run_id: run_id.to_string(),
                    session_key: session_key.to_string(),
                    kind: "usage".to_string(),
                    thread_id: None,
                    text: None,
                    tool_name: None,
                    status: None,
                    usage: Some(usage),
                    raw_type,
                });
            }
        }
        "turn.failed" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(|m| m.as_str())
                .or_else(|| val.get("message").and_then(|m| m.as_str()))
                .unwrap_or("Codex turn failed")
                .to_string();
            out.error_message = Some(msg);
        }
        "error" => {
            let msg = val
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("Codex error")
                .to_string();
            out.error_message = Some(msg);
        }
        _ => {}
    }

    Some(out)
}

// ============================================================
// Subprocess Tree Kill, RAII Run Guard & Health Check
// ============================================================

struct ActiveRunGuard {
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    run_id: String,
    child_pid: Option<u32>,
    disarmed: bool,
}

impl ActiveRunGuard {
    fn new(
        active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
        run_id: String,
        child_pid: Option<u32>,
    ) -> Self {
        Self {
            active_runs,
            run_id,
            child_pid,
            disarmed: false,
        }
    }

    async fn cleanup_now(&mut self) {
        if !self.disarmed {
            self.disarmed = true;
            self.active_runs.lock().await.remove(&self.run_id);
        }
    }
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        if self.disarmed {
            return;
        }
        let run_id = std::mem::take(&mut self.run_id);
        let removed_sync = match self.active_runs.try_lock() {
            Ok(mut map) => {
                map.remove(&run_id);
                true
            }
            Err(_) => false,
        };
        if !removed_sync {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let active_runs = Arc::clone(&self.active_runs);
                handle.spawn(async move {
                    active_runs.lock().await.remove(&run_id);
                });
            }
        }
        #[cfg(windows)]
        if let Some(p) = self.child_pid {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new("taskkill");
            cmd.args(["/PID", &p.to_string(), "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = cmd.spawn();
        }
        #[cfg(not(windows))]
        if let Some(p) = self.child_pid {
            let pid_str = p.to_string();
            let _ = std::process::Command::new("pkill")
                .args(["-TERM", "-P", &pid_str])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &pid_str])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
        }
    }
}

async fn kill_process_tree(pid: Option<u32>) {
    #[cfg(windows)]
    if let Some(p) = pid {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &p.to_string(), "/T", "/F"])
            .kill_on_drop(true)
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let _ = cmd.status().await;
    }
    #[cfg(not(windows))]
    if let Some(p) = pid {
        let pid_str = p.to_string();
        let _ = Command::new("pkill")
            .args(["-TERM", "-P", &pid_str])
            .kill_on_drop(true)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        let _ = Command::new("kill")
            .args(["-TERM", &pid_str])
            .kill_on_drop(true)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
    }
}

async fn run_hidden_command_capture(bin: &str, args: &[&str], timeout_secs: u64) -> Result<(i32, String)> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = cmd.spawn()?;
    let child_pid = child.id();
    let output = match tokio::time::timeout(
        Duration::from_secs(timeout_secs),
        child.wait_with_output(),
    )
    .await
    {
        Ok(res) => res?,
        Err(elapsed) => {
            kill_process_tree(child_pid).await;
            return Err(elapsed.into());
        }
    };
    let code = output.status.code().unwrap_or(-1);
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok((code, combined.trim().to_string()))
}

/// Checks whether the configured Codex binary exists directly on disk or on `PATH`.
pub fn codex_binary_available(binary_path: &str) -> bool {
    let trimmed = binary_path.trim();
    if trimmed.is_empty() {
        return false;
    }
    let p = PathBuf::from(trimmed);
    if p.is_file() {
        return true;
    }
    // If bare command name (e.g. "codex"), search PATH
    if !trimmed.contains('\\') && !trimmed.contains('/') {
        if let Some(path_var) = std::env::var_os("PATH") {
            #[cfg(windows)]
            let candidates: Vec<String> = if trimmed.to_ascii_lowercase().ends_with(".exe")
                || trimmed.to_ascii_lowercase().ends_with(".cmd")
            {
                vec![trimmed.to_string()]
            } else {
                vec![
                    format!("{trimmed}.exe"),
                    format!("{trimmed}.cmd"),
                    trimmed.to_string(),
                ]
            };
            #[cfg(not(windows))]
            let candidates: Vec<String> = vec![trimmed.to_string()];

            for dir in std::env::split_paths(&path_var) {
                for name in &candidates {
                    if dir.join(name).is_file() {
                        return true;
                    }
                }
            }
        }
        #[cfg(not(windows))]
        {
            let mut extra_dirs = vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
            ];
            if let Some(home) = dirs::home_dir() {
                extra_dirs.push(home.join(".npm-global").join("bin"));
                extra_dirs.push(home.join(".local").join("bin"));
                extra_dirs.push(home.join(".volta").join("bin"));
                extra_dirs.push(home.join(".asdf").join("shims"));
            }
            for dir in extra_dirs {
                if dir.join(trimmed).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

/// Parses `codex login status` exit code and combined output, ignoring leading
/// `WARNING:` lines and ensuring `"Not logged in"` never evaluates as authenticated.
/// Returns `(authenticated, auth_mode, auth_summary)` where `auth_mode` is
/// `"chatgpt" | "api_key" | "none"`.
pub fn parse_codex_login_status(exit_code: i32, output: &str) -> (bool, String, String) {
    let status_line = output
        .lines()
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.to_ascii_uppercase().starts_with("WARNING:")
                && !line.to_ascii_uppercase().starts_with("WARN:")
        })
        .unwrap_or("")
        .to_string();

    let lower = status_line.to_ascii_lowercase();
    let full_lower = output.to_ascii_lowercase();
    let not_logged_in = lower.contains("not logged in") || full_lower.contains("not logged in");
    let is_authed = exit_code == 0 && !not_logged_in;

    let auth_mode = if !is_authed {
        "none".to_string()
    } else if lower.contains("api key")
        || lower.contains("api_key")
        || full_lower.contains("using an api key")
        || full_lower.contains("using api key")
    {
        "api_key".to_string()
    } else {
        "chatgpt".to_string()
    };

    let summary = if status_line.is_empty() {
        if is_authed {
            "Logged in".to_string()
        } else {
            "未登录（可在设置中一键登录 ChatGPT 或使用 API Key）".to_string()
        }
    } else {
        status_line
    };

    (is_authed, auth_mode, summary)
}

pub async fn get_codex_status(state: &AppState) -> Result<CodexStatus> {
    let settings = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?
    };
    let binary_path = settings.codex_path.clone();
    let binary_exists = codex_binary_available(&binary_path);

    if !binary_exists {
        return Ok(CodexStatus {
            binary_path,
            binary_exists: false,
            version: None,
            authenticated: false,
            auth_mode: "none".to_string(),
            auth_summary: "未找到 Codex CLI，请安装或在设置中配置路径，或切换至自定义 API 模式"
                .to_string(),
            configured_model: settings.codex_model,
            configured_effort: settings.codex_effort,
            mcp_enabled: settings.codex_use_mcp,
        });
    }

    let version = run_hidden_command_capture(&binary_path, &["--version"], 5)
        .await
        .ok()
        .map(|(_, s)| s.lines().next().unwrap_or("").trim().to_string())
        .filter(|s| !s.is_empty());

    let (authenticated, auth_mode, auth_summary) =
        match run_hidden_command_capture(&binary_path, &["login", "status"], 6).await {
            Ok((code, out)) => parse_codex_login_status(code, &out),
            Err(e) => (false, "none".to_string(), format!("检测认证状态失败: {e}")),
        };

    Ok(CodexStatus {
        binary_path,
        binary_exists: true,
        version,
        authenticated,
        auth_mode,
        auth_summary,
        configured_model: settings.codex_model,
        configured_effort: settings.codex_effort,
        mcp_enabled: settings.codex_use_mcp,
    })
}

// ============================================================
// In-App Codex Login / Device Auth / API Key / Logout Flows
// ============================================================

/// Strips ANSI CSI/OSC terminal escape sequences from CLI output lines.
pub fn strip_ansi_codes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if let Some(&next) = chars.peek() {
                if next == '[' {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                    continue;
                } else if next == ']' {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\x07' {
                            break;
                        }
                        if c == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                    continue;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn looks_like_device_user_code(token: &str) -> bool {
    let clean = token.trim_matches(|c: char| {
        matches!(c, '"' | '\'' | '`' | ',' | '.' | ';' | ':' | '(' | ')' | '[' | ']' | '!' | '?')
    });
    // Typical OpenAI device codes look like `ABCD-1234` or `WXYZ-EFGH` or `A1B2-C3D4` (4+4 or 4+5)
    let Some((left, right)) = clean.split_once('-') else {
        return false;
    };
    if right.contains('-') {
        return false;
    }
    let valid_part = |p: &str| {
        (3..=6).contains(&p.len())
            && p.chars()
                .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
    };
    if !valid_part(left) || !valid_part(right) {
        return false;
    }
    // Reject pure-digit date/year patterns like 2026-1127
    let all_digits = left.chars().all(|c| c.is_ascii_digit())
        && right.chars().all(|c| c.is_ascii_digit());
    !all_digits
}

/// Extracts `(verification_url, user_code)` from a `codex login` / `codex login --device-auth` line.
pub fn parse_codex_auth_line(raw_line: &str) -> (Option<String>, Option<String>) {
    let clean = strip_ansi_codes(raw_line);
    let mut url: Option<String> = None;
    let mut code: Option<String> = None;

    for token in clean.split_whitespace() {
        let trimmed = token.trim_matches(|c: char| {
            matches!(c, '"' | '\'' | '`' | '<' | '>' | '(' | ')' | '[' | ']' | ',' | ';')
        });
        let trimmed = trimmed.trim_end_matches('.');

        if url.is_none()
            && (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
            && trimmed.len() > 10
        {
            url = Some(trimmed.to_string());
            continue;
        }

        if code.is_none() && looks_like_device_user_code(trimmed) {
            let clean_code = trimmed
                .trim_matches(|c: char| {
                    matches!(
                        c,
                        '"' | '\'' | '`' | ',' | '.' | ';' | ':' | '(' | ')' | '[' | ']' | '!' | '?'
                    )
                })
                .to_string();
            code = Some(clean_code);
        }
    }

    // Secondary pattern: `code: XXXXXX` / `enter code XXXXXX` when hyphen-free
    if code.is_none() {
        let lower = clean.to_ascii_lowercase();
        for marker in ["one-time code:", "user code:", "enter code:", "code:"] {
            if let Some(pos) = lower.find(marker) {
                let rest = clean[pos + marker.len()..].trim();
                if let Some(first) = rest.split_whitespace().next() {
                    let cand = first.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
                    if (6..=12).contains(&cand.len())
                        && cand
                            .chars()
                            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-')
                    {
                        code = Some(cand.to_string());
                        break;
                    }
                }
            }
        }
    }

    (url, code)
}

pub fn emit_codex_auth_event(app: &AppHandle, event: &CodexAuthEvent) {
    let _ = app.emit("codex:auth-event", event);
}

pub fn emit_codex_auth_done(app: &AppHandle, payload: &CodexAuthDonePayload) {
    let _ = app.emit("codex:auth-done", payload);
}

pub async fn cancel_codex_login(state: &AppState) {
    let mut guard = state.active_codex_login.lock().await;
    if let Some((_id, tx)) = guard.take() {
        let _ = tx.send(());
    }
}

pub async fn start_codex_login(
    app: &AppHandle,
    state: &AppState,
    mode: Option<String>,
) -> Result<CodexLoginHandle> {
    let normalized_mode = match mode.as_deref().map(str::trim).unwrap_or("browser") {
        "device" | "device-auth" | "device_auth" => "device".to_string(),
        _ => "browser".to_string(),
    };

    let binary_path = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?.codex_path
    };
    if !codex_binary_available(&binary_path) {
        return Err(anyhow::anyhow!(
            "未找到 Codex CLI（{}）。请先安装 OpenAI Codex CLI 或在设置中指定路径，或切换至「自定义 OpenAI 兼容 API」模式。",
            binary_path
        ));
    }

    // Cancel any previous login flow cleanly before starting a new one
    cancel_codex_login(state).await;

    let login_id = Uuid::new_v4().to_string();
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut guard = state.active_codex_login.lock().await;
        *guard = Some((login_id.clone(), cancel_tx));
    }

    let args: Vec<&'static str> = if normalized_mode == "device" {
        vec!["login", "--device-auth"]
    } else {
        vec!["login"]
    };

    let mut cmd = Command::new(&binary_path);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let mut guard = state.active_codex_login.lock().await;
            if guard.as_ref().is_some_and(|(id, _)| id == &login_id) {
                *guard = None;
            }
            return Err(anyhow::anyhow!("无法启动 Codex 登录进程 ({binary_path}): {e}"));
        }
    };

    let child_pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_clone = app.clone();
    let login_id_clone = login_id.clone();
    let mode_clone = normalized_mode.clone();
    let active_login_arc = state.active_codex_login.clone();

    emit_codex_auth_event(
        &app_clone,
        &CodexAuthEvent {
            login_id: login_id_clone.clone(),
            stage: "starting".to_string(),
            message: if mode_clone == "device" {
                "正在启动设备码登录，请稍候获取一次性验证码...".to_string()
            } else {
                "正在启动浏览器 OAuth 登录，请在弹出的浏览器窗口中完成 ChatGPT 授权...".to_string()
            },
            verification_url: None,
            user_code: None,
            raw_line: None,
        },
    );

    tokio::spawn(async move {
        let (line_tx, mut line_rx) = mpsc::unbounded_channel::<String>();

        if let Some(out) = stdout {
            let tx = line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(out).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let _ = tx.send(line);
                }
            });
        }
        if let Some(err) = stderr {
            let tx = line_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let _ = tx.send(line);
                }
            });
        }
        drop(line_tx);

        let timeout_fut = tokio::time::sleep(Duration::from_secs(300));
        tokio::pin!(timeout_fut);

        let mut last_url: Option<String> = None;
        let mut last_code: Option<String> = None;
        let mut collected_lines: Vec<String> = Vec::new();
        let mut was_cancelled = false;
        let mut was_timed_out = false;

        loop {
            tokio::select! {
                _ = &mut cancel_rx => {
                    was_cancelled = true;
                    break;
                }
                _ = &mut timeout_fut => {
                    was_timed_out = true;
                    break;
                }
                maybe_line = line_rx.recv() => {
                    match maybe_line {
                        Some(raw) => {
                            let clean = strip_ansi_codes(&raw).trim().to_string();
                            if clean.is_empty() {
                                continue;
                            }
                            if collected_lines.len() < 40 {
                                collected_lines.push(clean.clone());
                            }
                            let (parsed_url, parsed_code) = parse_codex_auth_line(&clean);
                            if parsed_url.is_some() {
                                last_url = parsed_url;
                            }
                            if parsed_code.is_some() {
                                last_code = parsed_code;
                            }

                            let (stage, msg) = if last_code.is_some() {
                                (
                                    "device_code".to_string(),
                                    format!(
                                        "请在浏览器打开授权页面并输入一次性设备码：{}",
                                        last_code.as_deref().unwrap_or("")
                                    ),
                                )
                            } else if last_url.is_some() {
                                (
                                    "browser_opened".to_string(),
                                    "授权链接已生成，若浏览器未自动弹出可点击打开".to_string(),
                                )
                            } else if clean.to_ascii_lowercase().contains("waiting")
                                || clean.to_ascii_lowercase().contains("poll")
                            {
                                ("polling".to_string(), "正在等待浏览器授权回调...".to_string())
                            } else {
                                ("output".to_string(), clean.clone())
                            };

                            emit_codex_auth_event(
                                &app_clone,
                                &CodexAuthEvent {
                                    login_id: login_id_clone.clone(),
                                    stage,
                                    message: msg,
                                    verification_url: last_url.clone(),
                                    user_code: last_code.clone(),
                                    raw_line: Some(clean),
                                },
                            );
                        }
                        None => break,
                    }
                }
            }
        }

        let mut exit_ok = false;
        if was_cancelled || was_timed_out {
            let _ = child.kill().await;
            kill_process_tree(child_pid).await;
            let _ = child.wait().await;
        } else if let Ok(st) = child.wait().await {
            exit_ok = st.success();
        }

        {
            let mut guard = active_login_arc.lock().await;
            if guard.as_ref().is_some_and(|(id, _)| id == &login_id_clone) {
                *guard = None;
            }
        }

        let app_state = app_clone.state::<AppState>();
        let status = get_codex_status(&app_state).await.unwrap_or_else(|e| CodexStatus {
            binary_path: String::new(),
            binary_exists: false,
            version: None,
            authenticated: false,
            auth_mode: "none".to_string(),
            auth_summary: e.to_string(),
            configured_model: String::new(),
            configured_effort: "medium".to_string(),
            mcp_enabled: false,
        });
        let models = ai_provider::list_codex_models(&app_state).unwrap_or_else(|_| {
            crate::zotero_models::AiModelsResponse {
                provider: "codex_cli".to_string(),
                models: Vec::new(),
                discovery_ok: false,
                error: None,
            }
        });

        let success = !was_cancelled && !was_timed_out && (exit_ok || status.authenticated);
        let final_message = if was_cancelled {
            "已取消本次 Codex 登录流程".to_string()
        } else if was_timed_out {
            "登录超时（>300s），请重试或切换为设备码登录".to_string()
        } else if success {
            format!("登录成功（{}）", status.auth_summary)
        } else {
            let hint = collected_lines
                .iter()
                .rev()
                .find(|l| !l.is_empty())
                .cloned()
                .unwrap_or_else(|| "登录未完成或授权被拒绝".to_string());
            format!("登录未成功：{hint}")
        };

        emit_codex_auth_done(
            &app_clone,
            &CodexAuthDonePayload {
                login_id: login_id_clone,
                success,
                message: final_message,
                status,
                models,
            },
        );
    });

    Ok(CodexLoginHandle {
        login_id,
        mode: normalized_mode,
    })
}

/// Logs into Codex CLI using an OpenAI API key piped strictly via `stdin`
/// (never passed in argv, never logged, never persisted to `orion.db`).
pub async fn login_codex_with_api_key(state: &AppState, api_key: &str) -> Result<CodexStatus> {
    let trimmed = api_key.trim();
    if trimmed.is_empty() {
        return Err(anyhow::anyhow!("API Key 不能为空"));
    }

    let binary_path = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?.codex_path
    };
    if !codex_binary_available(&binary_path) {
        return Err(anyhow::anyhow!(
            "未找到 Codex CLI（{}），请先安装或配置路径",
            binary_path
        ));
    }

    cancel_codex_login(state).await;

    let mut cmd = Command::new(&binary_path);
    cmd.args(["login", "--with-api-key"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| anyhow::anyhow!("无法启动 Codex CLI 登录: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        let payload = format!("{trimmed}\n");
        let write_res = async {
            stdin.write_all(payload.as_bytes()).await?;
            stdin.flush().await?;
            Ok::<(), std::io::Error>(())
        }
        .await;
        drop(stdin);
        if let Err(e) = write_res {
            let _ = child.kill().await;
            return Err(anyhow::anyhow!("写入 API Key 至 Codex stdin 失败: {e}"));
        }
    }

    let output = tokio::time::timeout(Duration::from_secs(15), child.wait_with_output())
        .await
        .map_err(|_| anyhow::anyhow!("Codex API Key 登录超时（>15s）"))??;

    if !output.status.success() {
        let err_msg = String::from_utf8_lossy(&output.stderr);
        let out_msg = String::from_utf8_lossy(&output.stdout);
        let detail = err_msg
            .lines()
            .chain(out_msg.lines())
            .map(str::trim)
            .rev()
            .find(|l| !l.is_empty())
            .unwrap_or("API Key 登录失败");
        return Err(anyhow::anyhow!("Codex API Key 登录失败：{detail}"));
    }

    get_codex_status(state).await
}

/// Executes hidden `codex logout` and returns the refreshed `CodexStatus`.
pub async fn logout_codex(state: &AppState) -> Result<CodexStatus> {
    cancel_codex_login(state).await;

    let binary_path = {
        let conn = state.lock_db()?;
        db::load_app_settings(&conn)?.codex_path
    };
    if !codex_binary_available(&binary_path) {
        return get_codex_status(state).await;
    }

    let _ = run_hidden_command_capture(&binary_path, &["logout"], 15).await?;
    get_codex_status(state).await
}

// ============================================================
// Core Async Streaming Executor
// ============================================================

pub fn emit_codex_event(app: &AppHandle, event: &CodexStreamEvent) {
    let _ = app.emit("codex:event", event);
}

pub fn emit_codex_done(app: &AppHandle, payload: &CodexDonePayload) {
    let _ = app.emit("codex:done", payload);
}

pub fn emit_codex_error(app: &AppHandle, payload: &CodexErrorPayload) {
    let _ = app.emit("codex:error", payload);
}

pub async fn execute_codex_streaming(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: CodexExecRequest,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    execute_codex_streaming_with_images(app, active_runs, req, Vec::new()).await
}

pub async fn execute_codex_streaming_with_images(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: CodexExecRequest,
    image_paths: Vec<PathBuf>,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    let started = Instant::now();
    let args = build_codex_args_with_images(&req, &image_paths);

    let mut cmd = Command::new(&req.binary_path);
    cmd.args(&args)
        .current_dir(&req.work_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| {
        CodexRunError::SpawnFailed(format!(
            "无法启动 Codex CLI ({}): {e}",
            req.binary_path
        ))
    })?;

    let child_pid = child.id();

    // Register cancellation channel with RAII Drop guard so outer timeouts cannot leak entries
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = active_runs.lock().await;
        map.insert(req.run_id.clone(), cancel_tx);
    }
    let mut run_guard = ActiveRunGuard::new(Arc::clone(&active_runs), req.run_id.clone(), child_pid);

    // Write UTF-8 (no BOM) prompt to stdin and immediately drop stdin to send EOF
    if let Some(mut stdin) = child.stdin.take() {
        let write_res = async {
            stdin.write_all(req.prompt.as_bytes()).await?;
            stdin.flush().await?;
            Ok::<(), std::io::Error>(())
        }
        .await;
        drop(stdin);
        if let Err(e) = write_res {
            let _ = child.kill().await;
            kill_process_tree(child_pid).await;
            run_guard.cleanup_now().await;
            return Err(CodexRunError::SpawnFailed(format!(
                "向 Codex 写入 prompt 失败: {e}"
            )));
        }
    }

    // Drain stderr concurrently to prevent OS pipe buffer deadlock
    let stderr_handle = child.stderr.take().map(|mut stderr| {
        tokio::spawn(async move {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf).await;
            String::from_utf8_lossy(&buf).into_owned()
        })
    });

    let stdout = child.stdout.take().ok_or_else(|| {
        CodexRunError::SpawnFailed("无法捕获 Codex stdout 管道".to_string())
    })?;
    let mut lines = BufReader::new(stdout).lines();

    let mut thread_id: Option<String> = req.resume_thread_id.clone();
    let mut final_text = String::new();
    let mut usage: Option<CodexUsage> = None;
    let mut error_messages: Vec<String> = Vec::new();

    let timeout_fut = tokio::time::sleep(Duration::from_secs(req.timeout_secs));
    tokio::pin!(timeout_fut);

    let mut was_cancelled = false;
    let mut was_timed_out = false;

    loop {
        tokio::select! {
            _ = &mut cancel_rx => {
                was_cancelled = true;
                break;
            }
            _ = &mut timeout_fut => {
                was_timed_out = true;
                break;
            }
            next_line = lines.next_line() => {
                match next_line {
                    Ok(Some(line)) => {
                        if let Some(parsed) = parse_codex_jsonl_line(&line, &req.run_id, &req.session_key) {
                            if let Some(tid) = parsed.thread_id {
                                thread_id = Some(tid);
                            }
                            if let Some(msg) = parsed.final_message {
                                final_text = msg;
                            }
                            if let Some(u) = parsed.usage {
                                usage = Some(u);
                            }
                            if let Some(err) = parsed.error_message {
                                error_messages.push(err);
                            }
                            if let Some(ev) = parsed.event {
                                emit_codex_event(app, &ev);
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(_) => break,
                }
            }
        }
    }

    if was_cancelled || was_timed_out {
        let _ = child.kill().await;
        kill_process_tree(child_pid).await;
        let _ = child.wait().await;
        run_guard.cleanup_now().await;
        return if was_cancelled {
            Err(CodexRunError::Cancelled)
        } else {
            Err(CodexRunError::Timeout(req.timeout_secs))
        };
    }

    let status = child
        .wait()
        .await
        .map_err(|e| CodexRunError::SpawnFailed(format!("等待 Codex 进程退出失败: {e}")))?;
    run_guard.cleanup_now().await;

    let stderr_text = match stderr_handle {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };

    let exit_code = status.code().unwrap_or(-1);
    let duration_ms = started.elapsed().as_millis() as u64;

    if !error_messages.is_empty() && final_text.is_empty() {
        return Err(CodexRunError::TurnFailed {
            message: error_messages.join("; "),
            stderr: stderr_text,
        });
    }

    if exit_code != 0 && final_text.is_empty() {
        let msg = if !error_messages.is_empty() {
            error_messages.join("; ")
        } else if !stderr_text.trim().is_empty() {
            stderr_text
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("Codex 非零退出")
                .to_string()
        } else {
            "Codex 执行失败".to_string()
        };
        return Err(CodexRunError::NonZeroExit {
            exit_code,
            message: msg,
            stderr: stderr_text,
        });
    }

    Ok(CodexRunOutcome {
        thread_id,
        final_text,
        usage,
        duration_ms,
        exit_code,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_codex_args_fast_vs_mcp_vs_resume() {
        let fast = CodexExecRequest {
            run_id: "r1".into(),
            session_key: "zotero:ABC".into(),
            prompt: "hi".into(),
            binary_path: "codex.exe".into(),
            work_dir: PathBuf::from(r"C:\Temp"),
            model: "gpt-5.4".into(),
            reasoning_effort: "medium".into(),
            use_mcp: false,
            enable_search: false,
            ephemeral: false,
            resume_thread_id: None,
            output_schema_path: None,
            timeout_secs: 300,
        };
        let args_fast = build_codex_args(&fast);
        // `-a never` MUST precede `exec`
        assert_eq!(&args_fast[0..3], &["-a", "never", "exec"]);
        assert!(args_fast.contains(&"--ignore-user-config".to_string()));
        #[cfg(windows)]
        assert!(args_fast.contains(&r#"windows.sandbox="unelevated""#.to_string()));
        #[cfg(not(windows))]
        assert!(!args_fast.contains(&r#"windows.sandbox="unelevated""#.to_string()));
        assert_eq!(args_fast.last().map(|s| s.as_str()), Some("-"));

        let mut mcp = fast.clone();
        mcp.use_mcp = true;
        mcp.enable_search = true;
        mcp.ephemeral = true;
        let args_mcp = build_codex_args(&mcp);
        assert_eq!(&args_mcp[0..4], &["-a", "never", "--search", "exec"]);
        assert!(args_mcp.contains(&"notify=[]".to_string()));
        assert!(args_mcp.contains(&"--trust".to_string()));
        assert!(args_mcp.contains(&"--ephemeral".to_string()));
        assert!(!args_mcp.contains(&"--ignore-user-config".to_string()));

        let mut resume = fast.clone();
        resume.resume_thread_id = Some("01a21bae-c33e-7603-a024-3b1f6beb9525".into());
        let args_res = build_codex_args(&resume);
        assert_eq!(&args_res[0..4], &["-a", "never", "exec", "resume"]);
        assert!(args_res.contains(&r#"sandbox_mode="read-only""#.to_string()));
        assert!(!args_res.contains(&"-C".to_string()));
        assert_eq!(
            &args_res[args_res.len() - 2..],
            &["01a21bae-c33e-7603-a024-3b1f6beb9525", "-"]
        );
    }

    #[test]
    fn test_parse_verified_live_codex_jsonl_lines() {
        let l1 = r#"{"type":"thread.started","thread_id":"01a21bae-c33e-7603-a024-3b1f6beb9525"}"#;
        let l2 = r#"{"type":"turn.started"}"#;
        let l3 = r#"{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"ORION_OK"}}"#;
        let l4 = r#"{"type":"turn.completed","usage":{"input_tokens":22371,"cached_input_tokens":14080,"cache_write_input_tokens":0,"output_tokens":7,"reasoning_output_tokens":0}}"#;

        let p1 = parse_codex_jsonl_line(l1, "run1", "zotero:KEY1").unwrap();
        assert_eq!(
            p1.thread_id.as_deref(),
            Some("01a21bae-c33e-7603-a024-3b1f6beb9525")
        );
        assert_eq!(p1.event.unwrap().kind, "session");

        let p2 = parse_codex_jsonl_line(l2, "run1", "zotero:KEY1").unwrap();
        assert_eq!(p2.event.unwrap().kind, "status");

        let p3 = parse_codex_jsonl_line(l3, "run1", "zotero:KEY1").unwrap();
        assert_eq!(p3.final_message.as_deref(), Some("ORION_OK"));
        assert_eq!(p3.event.unwrap().kind, "message");

        let p4 = parse_codex_jsonl_line(l4, "run1", "zotero:KEY1").unwrap();
        let u = p4.usage.unwrap();
        assert_eq!(u.input_tokens, 22371);
        assert_eq!(u.cached_input_tokens, 14080);
        assert_eq!(u.output_tokens, 7);
        assert_eq!(p4.event.unwrap().kind, "usage");

        // Non-JSON warning lines on stdout are ignored cleanly
        assert!(parse_codex_jsonl_line("warning: something", "run1", "zotero:KEY1").is_none());
    }

    #[test]
    fn test_parse_codex_login_status_handles_not_logged_in_and_warnings() {
        let (authed, mode, summary) = parse_codex_login_status(1, "Not logged in");
        assert!(!authed);
        assert_eq!(mode, "none");
        assert_eq!(summary, "Not logged in");

        let (authed_zero, mode_zero, _) = parse_codex_login_status(0, "Not logged in");
        assert!(!authed_zero);
        assert_eq!(mode_zero, "none");

        let (authed_warn, mode_warn, summary_warn) = parse_codex_login_status(
            0,
            "WARNING: proceeding without sandbox\nLogged in using ChatGPT",
        );
        assert!(authed_warn);
        assert_eq!(mode_warn, "chatgpt");
        assert_eq!(summary_warn, "Logged in using ChatGPT");

        let (authed_key, mode_key, _) =
            parse_codex_login_status(0, "Logged in using an API key");
        assert!(authed_key);
        assert_eq!(mode_key, "api_key");

        let (authed_warn_fail, mode_fail, summary_warn_fail) =
            parse_codex_login_status(1, "WARNING: config deprecation\nNot logged in\n");
        assert!(!authed_warn_fail);
        assert_eq!(mode_fail, "none");
        assert_eq!(summary_warn_fail, "Not logged in");
    }

    #[test]
    fn test_parse_codex_auth_line_device_code_and_ansi_stripping() {
        let line1 = "\x1b[32m1. Open this link in your browser:\x1b[0m https://auth.openai.com/codex/device";
        let (url1, code1) = parse_codex_auth_line(line1);
        assert_eq!(
            url1.as_deref(),
            Some("https://auth.openai.com/codex/device")
        );
        assert_eq!(code1, None);

        let line2 = "2. Enter this one-time code: \x1b[1mABCD-9X2K\x1b[0m";
        let (url2, code2) = parse_codex_auth_line(line2);
        assert_eq!(url2, None);
        assert_eq!(code2.as_deref(), Some("ABCD-9X2K"));

        let combined = "Visit https://auth.openai.com/activate and enter WXYZ-1234 to authorize.";
        let (url3, code3) = parse_codex_auth_line(combined);
        assert_eq!(url3.as_deref(), Some("https://auth.openai.com/activate"));
        assert_eq!(code3.as_deref(), Some("WXYZ-1234"));

        // Numeric date must NOT be mistaken for a device code
        let date_line = "Timestamp 2026-1127 waiting for callback...";
        let (_, code4) = parse_codex_auth_line(date_line);
        assert_eq!(code4, None);
    }

    #[tokio::test]
    async fn test_codex_active_run_guard_removes_entry_on_drop() {
        let active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>> =
            Arc::new(AsyncMutex::new(HashMap::new()));

        {
            let (tx, _rx) = oneshot::channel();
            active_runs.lock().await.insert("codex-drop".to_string(), tx);
            let _guard = ActiveRunGuard::new(Arc::clone(&active_runs), "codex-drop".into(), None);
            assert!(active_runs.lock().await.contains_key("codex-drop"));
        }
        assert!(!active_runs.lock().await.contains_key("codex-drop"));
    }
}
