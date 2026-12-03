use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::AppHandle;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::codex_service::{emit_codex_event, CodexExecRequest, CodexRunError, CodexRunOutcome};
use crate::db;
use crate::state::AppState;
use crate::zotero_models::{AiModelOption, AiModelsResponse, CodexStreamEvent, CodexUsage};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const AGY_PROVIDER_ID: &str = "antigravity_cli";
pub const DEFAULT_AGY_MODEL: &str = "gemini-4-hydrogen-medium";

pub const SETTING_AGY_PATH: &str = "agy_path";
pub const SETTING_AGY_MODEL: &str = "agy_model";
pub const SETTING_AGY_CACHED_MODELS_JSON: &str = "agy_cached_models_json";

pub const CURATED_AGY_FALLBACK_MODELS: &[(&str, &str)] = &[
    ("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"),
    ("gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"),
    ("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"),
    ("gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"),
    ("gemini-4-carbon-high", "Gemini 4 Carbon (High)"),
    ("gemini-4-neon-medium", "Gemini 4 Neon (Medium)"),
    ("gemini-4-neon-high", "Gemini 4 Neon (High)"),
];

// ============================================================
// Public DTOs & Request Types
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgyStatus {
    pub binary_path: String,
    pub binary_exists: bool,
    pub version: Option<String>,
    pub authenticated: bool,
    pub auth_summary: String,
    pub configured_model: String,
    pub models_count: usize,
    pub models_cached: bool,
}

#[derive(Debug, Clone)]
pub struct AgyExecRequest {
    pub run_id: String,
    pub session_key: String,
    pub prompt: String,
    pub binary_path: String,
    pub work_dir: PathBuf,
    pub model: String,
    pub reasoning_effort: Option<String>,
    pub resume_conversation_id: Option<String>,
    pub output_schema_path: Option<PathBuf>,
    pub sandbox: bool,
    pub timeout_secs: u64,
}

impl AgyExecRequest {
    /// Adapts a `CodexExecRequest` into an `AgyExecRequest` so existing callers can
    /// route transparently to Antigravity CLI without duplicating request builders.
    pub fn from_codex_request(
        req: &CodexExecRequest,
        agy_binary_path: String,
        agy_model: String,
    ) -> Self {
        let effort = req.reasoning_effort.trim();
        let reasoning_effort = if effort.is_empty() {
            None
        } else {
            Some(effort.to_string())
        };
        Self {
            run_id: req.run_id.clone(),
            session_key: req.session_key.clone(),
            prompt: req.prompt.clone(),
            binary_path: agy_binary_path,
            work_dir: req.work_dir.clone(),
            model: agy_model,
            reasoning_effort,
            resume_conversation_id: req.resume_thread_id.clone(),
            output_schema_path: req.output_schema_path.clone(),
            sandbox: true,
            timeout_secs: req.timeout_secs,
        }
    }
}

// ============================================================
// Binary Detection (Pure Testable Core + System Entrypoints)
// ============================================================

fn is_bare_command_name(raw: &str) -> bool {
    !raw.contains('/') && !raw.contains('\\')
}

fn find_in_path_var(path_var: Option<&OsStr>, names: &[&str]) -> Option<PathBuf> {
    let pv = path_var?;
    for dir in std::env::split_paths(pv) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Resolves the `agy` binary path in strict priority order:
/// 1. User-configured path (if non-empty and exists on disk, or resolves in `PATH` when bare);
/// 2. `%USERPROFILE%\.gemini\bin\agy.exe` (or `$HOME/.gemini/bin/agy` on Unix);
/// 3. `PATH` lookup (`agy.exe` / `agy.cmd` / `agy`);
/// 4. Preserves explicit non-empty configured path (for clear error display) or `"agy"`.
pub fn resolve_agy_binary_path_with(
    configured: Option<&str>,
    home_dir: Option<&Path>,
    path_var: Option<&OsStr>,
) -> String {
    let trimmed = configured.map(str::trim).unwrap_or("");
    let is_default_alias = trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("agy")
        || trimmed.eq_ignore_ascii_case("agy.exe");

    // 1. User-configured explicit path or custom bare command
    if !trimmed.is_empty() {
        let cfg_path = Path::new(trimmed);
        if cfg_path.is_file() {
            return trimmed.to_string();
        }
        if !is_default_alias && is_bare_command_name(trimmed) {
            if let Some(found) = find_in_path_var(path_var, &[trimmed]) {
                return found.to_string_lossy().into_owned();
            }
        }
    }

    // 2. Standard Antigravity CLI home install location: ~/.gemini/bin/agy(.exe)
    if let Some(home) = home_dir {
        let bin_dir = home.join(".gemini").join("bin");
        #[cfg(windows)]
        let home_names: &[&str] = &["agy.exe", "agy.cmd", "agy"];
        #[cfg(not(windows))]
        let home_names: &[&str] = &["agy", "agy.exe"];
        for name in home_names {
            let candidate = bin_dir.join(name);
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
    }

    // 3. PATH lookup
    #[cfg(windows)]
    let path_names: &[&str] = &["agy.exe", "agy.cmd", "agy"];
    #[cfg(not(windows))]
    let path_names: &[&str] = &["agy"];
    if let Some(found) = find_in_path_var(path_var, path_names) {
        return found.to_string_lossy().into_owned();
    }

    // 3b. macOS/Unix standard GUI-app paths (Finder/Dock launches often omit Homebrew from PATH)
    #[cfg(not(windows))]
    {
        for candidate in [
            PathBuf::from("/opt/homebrew/bin/agy"),
            PathBuf::from("/usr/local/bin/agy"),
        ] {
            if candidate.is_file() {
                return candidate.to_string_lossy().into_owned();
            }
        }
        if let Some(home) = home_dir {
            let local_bin = home.join(".local").join("bin").join("agy");
            if local_bin.is_file() {
                return local_bin.to_string_lossy().into_owned();
            }
        }
    }

    // 4. Fallback
    if !is_default_alias {
        trimmed.to_string()
    } else {
        "agy".to_string()
    }
}

pub fn detect_default_agy_path() -> String {
    resolve_agy_binary_path_with(
        None,
        dirs::home_dir().as_deref(),
        std::env::var_os("PATH").as_deref(),
    )
}

pub fn resolve_agy_binary_path(configured: &str) -> String {
    resolve_agy_binary_path_with(
        Some(configured),
        dirs::home_dir().as_deref(),
        std::env::var_os("PATH").as_deref(),
    )
}

pub fn agy_binary_exists_with(bin: &str, path_var: Option<&OsStr>) -> bool {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return false;
    }
    if Path::new(trimmed).is_file() {
        return true;
    }
    if is_bare_command_name(trimmed) {
        #[cfg(windows)]
        let names: Vec<&str> = if trimmed.to_ascii_lowercase().ends_with(".exe")
            || trimmed.to_ascii_lowercase().ends_with(".cmd")
        {
            vec![trimmed]
        } else {
            vec![trimmed, "agy.exe", "agy.cmd"]
        };
        #[cfg(not(windows))]
        let names: Vec<&str> = vec![trimmed];
        return find_in_path_var(path_var, &names).is_some();
    }
    false
}

pub fn agy_binary_exists(bin: &str) -> bool {
    agy_binary_exists_with(bin, std::env::var_os("PATH").as_deref())
}

// ============================================================
// Model Parsing, Caching & Fallback Builders
// ============================================================

fn default_agy_efforts() -> Vec<String> {
    vec![
        "low".to_string(),
        "medium".to_string(),
        "high".to_string(),
        "xhigh".to_string(),
    ]
}

pub fn curated_agy_fallback_models() -> Vec<AiModelOption> {
    CURATED_AGY_FALLBACK_MODELS
        .iter()
        .map(|&(id, label)| AiModelOption {
            id: id.to_string(),
            label: label.to_string(),
            provider: AGY_PROVIDER_ID.to_string(),
            source: "preset".to_string(),
            supported_efforts: default_agy_efforts(),
        })
        .collect()
}

/// Parses tab-separated `agy models` stdout (`<model_id>\t<display_label>`),
/// ignoring progress lines, warnings, and duplicate IDs.
pub fn parse_agy_models_output(stdout: &str) -> Vec<AiModelOption> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    for raw_line in stdout.lines() {
        let line = raw_line.trim_start_matches('\u{feff}').trim();
        if line.is_empty() {
            continue;
        }
        let upper = line.to_ascii_uppercase();
        if upper.starts_with("FETCHING ")
            || upper.starts_with("WARNING:")
            || upper.starts_with("WARN:")
            || upper.starts_with("ERROR:")
            || upper.starts_with("USAGE:")
        {
            continue;
        }

        let (raw_id, raw_label) = if let Some((id_part, label_part)) = line.split_once('\t') {
            (id_part.trim(), label_part.trim())
        } else if let Some(idx) = line.find("  ") {
            (line[..idx].trim(), line[idx..].trim())
        } else {
            let mut parts = line.split_whitespace();
            let first = parts.next().unwrap_or("");
            if parts.next().is_some() {
                // Plain prose sentence, not a model slug line
                continue;
            }
            (first, first)
        };

        if raw_id.is_empty()
            || raw_id.contains(char::is_whitespace)
            || !raw_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'))
        {
            continue;
        }

        let key = raw_id.to_ascii_lowercase();
        if !seen.insert(key) {
            continue;
        }

        let label = if raw_label.is_empty() {
            raw_id.to_string()
        } else {
            raw_label.to_string()
        };

        out.push(AiModelOption {
            id: raw_id.to_string(),
            label,
            provider: AGY_PROVIDER_ID.to_string(),
            source: "discovered".to_string(),
            supported_efforts: default_agy_efforts(),
        });
    }

    out
}

/// Parses persisted JSON cache (`agy_cached_models_json`) written by `get_agy_status`.
/// Accepts either `Vec<AiModelOption>` or a compact `Vec<String>`.
pub fn parse_cached_agy_models_json(raw: &str) -> Vec<AiModelOption> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();

    if let Ok(opts) = serde_json::from_str::<Vec<AiModelOption>>(trimmed) {
        for mut opt in opts {
            let id = opt.id.trim().to_string();
            if id.is_empty() || !seen.insert(id.to_ascii_lowercase()) {
                continue;
            }
            opt.id = id.clone();
            if opt.label.trim().is_empty() {
                opt.label = id;
            }
            opt.provider = AGY_PROVIDER_ID.to_string();
            if opt.source.trim().is_empty() {
                opt.source = "cache".to_string();
            }
            if opt.supported_efforts.is_empty() {
                opt.supported_efforts = default_agy_efforts();
            }
            out.push(opt);
        }
        return out;
    }

    if let Ok(ids) = serde_json::from_str::<Vec<String>>(trimmed) {
        for raw_id in ids {
            let id = raw_id.trim().to_string();
            if id.is_empty() || !seen.insert(id.to_ascii_lowercase()) {
                continue;
            }
            out.push(AiModelOption {
                id: id.clone(),
                label: id,
                provider: AGY_PROVIDER_ID.to_string(),
                source: "cache".to_string(),
                supported_efforts: default_agy_efforts(),
            });
        }
    }

    out
}

pub fn serialize_cached_agy_models(models: &[AiModelOption]) -> String {
    let normalized: Vec<AiModelOption> = models
        .iter()
        .map(|m| AiModelOption {
            id: m.id.trim().to_string(),
            label: if m.label.trim().is_empty() {
                m.id.trim().to_string()
            } else {
                m.label.trim().to_string()
            },
            provider: AGY_PROVIDER_ID.to_string(),
            source: "cache".to_string(),
            supported_efforts: if m.supported_efforts.is_empty() {
                default_agy_efforts()
            } else {
                m.supported_efforts.clone()
            },
        })
        .collect();
    serde_json::to_string(&normalized).unwrap_or_else(|_| "[]".to_string())
}

/// Pure builder merging discovered/cached models, configured default model, manually saved slugs,
/// and curated fallback presets (appended only when `discovered_or_cached` is empty).
pub fn build_agy_model_list(
    discovered_or_cached: &[AiModelOption],
    configured_model: &str,
    saved_models: &[String],
) -> AiModelsResponse {
    let mut models: Vec<AiModelOption> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();

    let push_unique =
        |list: &mut Vec<AiModelOption>, seen: &mut HashSet<String>, opt: AiModelOption| {
            let key = opt.id.trim().to_ascii_lowercase();
            if !key.is_empty() && seen.insert(key) {
                list.push(opt);
            }
        };

    let has_discovered = !discovered_or_cached.is_empty();
    for m in discovered_or_cached {
        let mut cloned = m.clone();
        cloned.provider = AGY_PROVIDER_ID.to_string();
        if cloned.supported_efforts.is_empty() {
            cloned.supported_efforts = default_agy_efforts();
        }
        push_unique(&mut models, &mut seen, cloned);
    }

    if !has_discovered {
        for preset in curated_agy_fallback_models() {
            push_unique(&mut models, &mut seen, preset);
        }
    }

    // Ensure configured default & saved manual slugs are always selectable
    let cfg = configured_model.trim();
    if !cfg.is_empty() {
        let key = cfg.to_ascii_lowercase();
        if let Some(pos) = models.iter().position(|m| m.id.to_ascii_lowercase() == key) {
            let item = models.remove(pos);
            models.insert(0, item);
        } else if seen.insert(key) {
            models.insert(
                0,
                AiModelOption {
                    id: cfg.to_string(),
                    label: cfg.to_string(),
                    provider: AGY_PROVIDER_ID.to_string(),
                    source: "manual".to_string(),
                    supported_efforts: default_agy_efforts(),
                },
            );
        }
    }

    for saved in saved_models {
        let s = saved.trim();
        if !s.is_empty() {
            push_unique(
                &mut models,
                &mut seen,
                AiModelOption {
                    id: s.to_string(),
                    label: s.to_string(),
                    provider: AGY_PROVIDER_ID.to_string(),
                    source: "manual".to_string(),
                    supported_efforts: default_agy_efforts(),
                },
            );
        }
    }

    AiModelsResponse {
        provider: AGY_PROVIDER_ID.to_string(),
        models,
        discovery_ok: has_discovered,
        error: None,
    }
}

pub fn is_agy_auth_error_text(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("not logged in")
        || lower.contains("not authenticated")
        || lower.contains("unauthenticated")
        || lower.contains("unauthorized")
        || lower.contains("sign in")
        || lower.contains("please login")
        || lower.contains("please log in")
        || lower.contains("acp --login")
        || lower.contains("oauth")
        || lower.contains("no credentials")
        || lower.contains("credential")
        || lower.contains("401")
}

/// Pure classifier for `agy models` exit code + stdout/stderr.
pub fn parse_agy_auth_probe(
    exit_code: i32,
    stdout: &str,
    stderr: &str,
) -> (bool, String, Vec<AiModelOption>) {
    let models = parse_agy_models_output(stdout);
    let combined = format!("{stdout}\n{stderr}");

    if exit_code == 0 && !models.is_empty() {
        return (
            true,
            format!("已复用本机 Google 登录（发现 {} 个可用模型）", models.len()),
            models,
        );
    }

    if is_agy_auth_error_text(&combined) {
        return (
            false,
            "未登录 Google 账号（请点击「登录 Google」或在终端运行 agy acp --login）".to_string(),
            Vec::new(),
        );
    }

    if exit_code == 0 {
        return (
            true,
            "已检测到 agy 登录态（未返回远程模型列表，已使用默认预置）".to_string(),
            Vec::new(),
        );
    }

    let detail = stderr
        .lines()
        .chain(stdout.lines())
        .map(str::trim)
        .find(|line| {
            !line.is_empty()
                && !line.to_ascii_uppercase().starts_with("FETCHING ")
                && !line.to_ascii_uppercase().starts_with("WARNING:")
        })
        .unwrap_or("agy models 检测失败");

    (false, format!("{detail} (exit={exit_code})"), Vec::new())
}

// ============================================================
// CLI Argument Builder, Image Notice & Stream-JSON Parser
// ============================================================

fn model_slug_encodes_effort(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    lower.ends_with("-low")
        || lower.ends_with("-medium")
        || lower.ends_with("-high")
        || lower.ends_with("-xhigh")
        || lower.ends_with("-max")
}

/// Appends a non-destructive notice when image files are attached, because
/// `agy.exe` currently has no native `-i <image>` CLI flag like `codex exec -i`.
pub fn append_image_attachments_notice(prompt: &str, image_paths: &[PathBuf]) -> String {
    if image_paths.is_empty() {
        return prompt.to_string();
    }
    let mut out = String::with_capacity(prompt.len() + 384);
    out.push_str(prompt);
    out.push_str("\n\n=== 附图说明（Antigravity CLI 兼容提示）===\n");
    out.push_str(
        "当前 Antigravity CLI 命令行暂不支持原生 `-i` 图片附件参数，以下框选截图已保存至本地路径：\n",
    );
    for p in image_paths {
        out.push_str(&format!("- {}\n", p.to_string_lossy()));
    }
    out.push_str(
        "若当前环境允许读取本地文件，请先查看上述图片后再作答；若无法直接查看图像，请基于引用文字与论文上下文客观回答，并明确告知用户当前未读取到图像内容，严禁编造图中数据。\n",
    );
    out
}

/// Builds headless non-interactive arguments for `agy.exe`.
///
/// NOTE: Prompts MUST be piped via UTF-8 `stdin` (without `-p ""`), because `agy.exe`
/// rejects an empty `-p=""` argument and Windows command-line arguments have a ~32KB limit.
pub fn build_agy_args(req: &AgyExecRequest) -> Vec<String> {
    let mut args = Vec::with_capacity(14);
    args.push("--output-format".to_string());
    args.push("stream-json".to_string());

    let model = req.model.trim();
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }

    if let Some(ref eff_raw) = req.reasoning_effort {
        let eff = eff_raw.trim().to_ascii_lowercase();
        if matches!(eff.as_str(), "low" | "medium" | "high" | "xhigh" | "max")
            && !model_slug_encodes_effort(model)
        {
            args.push("--effort".to_string());
            args.push(eff);
        }
    }

    if let Some(ref cid) = req.resume_conversation_id {
        let trimmed = cid.trim();
        if !trimmed.is_empty() {
            args.push("--conversation".to_string());
            args.push(trimmed.to_string());
        }
    }

    if let Some(ref schema_path) = req.output_schema_path {
        args.push("--json-schema".to_string());
        args.push(schema_path.to_string_lossy().into_owned());
    }

    if req.sandbox {
        args.push("--sandbox".to_string());
    }

    if req.timeout_secs > 0 {
        args.push("--print-timeout".to_string());
        args.push(format!("{}s", req.timeout_secs));
    }

    args
}

#[derive(Debug, Clone, Default)]
pub struct ParsedAgyLine {
    pub events: Vec<CodexStreamEvent>,
    pub conversation_id: Option<String>,
    pub text_delta: Option<String>,
    pub final_message: Option<String>,
    pub has_structured_output: bool,
    pub usage: Option<CodexUsage>,
    pub error_message: Option<String>,
}

fn parse_agy_usage(u: &Value) -> CodexUsage {
    CodexUsage {
        input_tokens: u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
        cached_input_tokens: u
            .get("cache_read_tokens")
            .or_else(|| u.get("cached_input_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_write_input_tokens: u
            .get("cache_write_tokens")
            .or_else(|| u.get("cache_write_input_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        output_tokens: u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
        reasoning_output_tokens: u
            .get("thinking_tokens")
            .or_else(|| u.get("reasoning_output_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
    }
}

fn extract_non_empty_str(obj: &Value, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

/// Parses a single NDJSON line emitted by `agy --output-format stream-json` into
/// Orion Studio's unified `CodexStreamEvent` / outcome fields.
pub fn parse_agy_jsonl_line(
    line: &str,
    run_id: &str,
    session_key: &str,
) -> Option<ParsedAgyLine> {
    let trimmed = line.trim_start_matches('\u{feff}').trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    let event_type = val
        .get("event")
        .or_else(|| val.get("type"))
        .and_then(Value::as_str)?
        .to_string();

    let mut out = ParsedAgyLine::default();
    if let Some(cid) = extract_non_empty_str(&val, "conversation_id") {
        out.conversation_id = Some(cid);
    }

    match event_type.as_str() {
        "init" => {
            let init_obj = val.get("init").unwrap_or(&val);
            if out.conversation_id.is_none() {
                out.conversation_id = extract_non_empty_str(init_obj, "conversation_id");
            }
            let model_hint = extract_non_empty_str(init_obj, "model");
            let status_text = match model_hint {
                Some(m) => format!("Gemini 会话已建立 ({m})"),
                None => "Gemini 会话已建立".to_string(),
            };
            out.events.push(CodexStreamEvent {
                run_id: run_id.to_string(),
                session_key: session_key.to_string(),
                kind: "session".to_string(),
                thread_id: out.conversation_id.clone(),
                text: None,
                tool_name: None,
                status: Some(status_text),
                usage: None,
                raw_type: format!("agy.{event_type}"),
            });
        }
        "step_update" => {
            let step = val.get("step_update").unwrap_or(&val);
            if out.conversation_id.is_none() {
                out.conversation_id = extract_non_empty_str(step, "conversation_id");
            }

            let step_type = step
                .get("step_type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let state = step
                .get("state")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_uppercase();

            if let Some(err) = extract_non_empty_str(step, "error") {
                out.error_message = Some(err);
            }

            if let Some(u) = step.get("usage") {
                if u.is_object() {
                    out.usage = Some(parse_agy_usage(u));
                }
            }

            match step_type.as_str() {
                "user_input" => {
                    out.events.push(CodexStreamEvent {
                        run_id: run_id.to_string(),
                        session_key: session_key.to_string(),
                        kind: "status".to_string(),
                        thread_id: None,
                        text: None,
                        tool_name: None,
                        status: Some("Gemini 正在思考...".to_string()),
                        usage: None,
                        raw_type: "agy.step_update.user_input".to_string(),
                    });
                }
                "agent_response" => {
                    if let Some(thought) = step
                        .get("thought_delta")
                        .or_else(|| step.get("thinking_delta"))
                        .or_else(|| step.get("thought"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        out.events.push(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "thinking".to_string(),
                            thread_id: None,
                            text: Some(thought.to_string()),
                            tool_name: None,
                            status: Some("Gemini 推理中...".to_string()),
                            usage: None,
                            raw_type: "agy.step_update.thought".to_string(),
                        });
                    }
                    if let Some(delta) = step
                        .get("text_delta")
                        .or_else(|| step.get("delta"))
                        .or_else(|| step.get("text"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        out.text_delta = Some(delta.to_string());
                        out.events.push(CodexStreamEvent {
                            run_id: run_id.to_string(),
                            session_key: session_key.to_string(),
                            kind: "message_delta".to_string(),
                            thread_id: None,
                            text: Some(delta.to_string()),
                            tool_name: None,
                            status: None,
                            usage: None,
                            raw_type: "agy.step_update.agent_response".to_string(),
                        });
                    }
                }
                "thought" | "thinking" | "reasoning" => {
                    let txt = step
                        .get("text_delta")
                        .or_else(|| step.get("thought_delta"))
                        .or_else(|| step.get("text"))
                        .and_then(Value::as_str)
                        .map(String::from);
                    let status = if state == "DONE" {
                        "推理完成"
                    } else {
                        "Gemini 推理中..."
                    };
                    out.events.push(CodexStreamEvent {
                        run_id: run_id.to_string(),
                        session_key: session_key.to_string(),
                        kind: "thinking".to_string(),
                        thread_id: None,
                        text: txt,
                        tool_name: None,
                        status: Some(status.to_string()),
                        usage: None,
                        raw_type: format!("agy.step_update.{step_type}"),
                    });
                }
                "finish" | "" => {}
                other => {
                    let tool_name = extract_non_empty_str(step, "tool_name")
                        .or_else(|| extract_non_empty_str(step, "tool"))
                        .or_else(|| extract_non_empty_str(step, "name"))
                        .unwrap_or_else(|| other.to_string());
                    let is_done = matches!(
                        state.as_str(),
                        "DONE" | "COMPLETED" | "ERROR" | "FAILED" | "CANCELLED"
                    );
                    out.events.push(CodexStreamEvent {
                        run_id: run_id.to_string(),
                        session_key: session_key.to_string(),
                        kind: if is_done { "tool_end" } else { "tool_start" }.to_string(),
                        thread_id: None,
                        text: extract_non_empty_str(step, "query")
                            .or_else(|| extract_non_empty_str(step, "summary")),
                        tool_name: Some(tool_name.clone()),
                        status: Some(if is_done {
                            format!("{tool_name} 完成")
                        } else {
                            format!("正在调用 {tool_name}...")
                        }),
                        usage: None,
                        raw_type: format!("agy.step_update.{other}"),
                    });
                }
            }
        }
        "result" => {
            let res = val.get("result").unwrap_or(&val);
            if out.conversation_id.is_none() {
                out.conversation_id = extract_non_empty_str(res, "conversation_id");
            }

            let status_upper = res
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_uppercase();

            if let Some(err) = extract_non_empty_str(res, "error") {
                out.error_message = Some(err);
            } else if matches!(status_upper.as_str(), "ERROR" | "FAILED") {
                out.error_message = Some("Antigravity CLI 执行失败".to_string());
            }

            // When `--json-schema` is active, `agy` may concatenate intermediate turns in
            // `result.response` while placing the exact validated JSON in `result.structured_output`.
            if let Some(structured) = res.get("structured_output").filter(|v| !v.is_null()) {
                if let Ok(json_text) = serde_json::to_string(structured) {
                    out.final_message = Some(json_text.clone());
                    out.has_structured_output = true;
                    out.events.push(CodexStreamEvent {
                        run_id: run_id.to_string(),
                        session_key: session_key.to_string(),
                        kind: "message".to_string(),
                        thread_id: out.conversation_id.clone(),
                        text: Some(json_text),
                        tool_name: None,
                        status: None,
                        usage: None,
                        raw_type: "agy.result.structured_output".to_string(),
                    });
                }
            } else if let Some(resp) = res.get("response").and_then(Value::as_str) {
                let cleaned = resp.trim_end_matches(['\r', '\n']);
                if !cleaned.is_empty() {
                    out.final_message = Some(cleaned.to_string());
                    out.events.push(CodexStreamEvent {
                        run_id: run_id.to_string(),
                        session_key: session_key.to_string(),
                        kind: "message".to_string(),
                        thread_id: out.conversation_id.clone(),
                        text: Some(cleaned.to_string()),
                        tool_name: None,
                        status: None,
                        usage: None,
                        raw_type: "agy.result".to_string(),
                    });
                }
            }

            if let Some(u) = res.get("usage").filter(|v| v.is_object()) {
                let usage = parse_agy_usage(u);
                out.usage = Some(usage.clone());
                out.events.push(CodexStreamEvent {
                    run_id: run_id.to_string(),
                    session_key: session_key.to_string(),
                    kind: "usage".to_string(),
                    thread_id: None,
                    text: None,
                    tool_name: None,
                    status: None,
                    usage: Some(usage),
                    raw_type: "agy.result.usage".to_string(),
                });
            }
        }
        "error" => {
            let msg = extract_non_empty_str(&val, "error")
                .or_else(|| extract_non_empty_str(&val, "message"))
                .unwrap_or_else(|| "Antigravity CLI 错误".to_string());
            out.error_message = Some(msg);
        }
        _ => {}
    }

    Some(out)
}

// ============================================================
// Subprocess Helpers, RAII Run Guard, Health Check & Login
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

async fn run_hidden_capture_split(
    bin: &str,
    args: &[&str],
    timeout_secs: u64,
) -> Result<(i32, String, String)> {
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    Ok((code, stdout, stderr))
}

/// Executes `agy models` (hidden) and returns parsed model options on success.
pub async fn fetch_agy_models_live(
    binary_path: &str,
    timeout_secs: u64,
) -> Result<(bool, String, Vec<AiModelOption>)> {
    let (code, stdout, stderr) =
        run_hidden_capture_split(binary_path, &["models"], timeout_secs).await?;
    Ok(parse_agy_auth_probe(code, &stdout, &stderr))
}

/// Checks `agy` binary version, availability, cached/live models, and Google auth state.
///
/// When `force_refresh` is `false` and `agy_cached_models_json` already has cached models,
/// returns immediately without blocking ~10s on a remote `agy models` call.
pub async fn get_agy_status_with_models(
    state: &AppState,
    force_refresh: bool,
) -> Result<(AgyStatus, Vec<AiModelOption>)> {
    let (configured_path, configured_model, cached_raw) = {
        let conn = state.lock_db()?;
        let p = db::get_setting(&conn, SETTING_AGY_PATH)?.unwrap_or_default();
        let m = db::get_setting(&conn, SETTING_AGY_MODEL)?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_AGY_MODEL.to_string());
        let c = db::get_setting(&conn, SETTING_AGY_CACHED_MODELS_JSON)?.unwrap_or_default();
        (p, m, c)
    };

    let binary_path = resolve_agy_binary_path(&configured_path);
    let binary_exists = agy_binary_exists(&binary_path);
    let cached_models = parse_cached_agy_models_json(&cached_raw);

    if !binary_exists {
        let fallback = curated_agy_fallback_models();
        let status = AgyStatus {
            binary_path,
            binary_exists: false,
            version: None,
            authenticated: false,
            auth_summary:
                "未找到 agy.exe，请先安装 Antigravity CLI（irm https://antigravity.google/cli/install.ps1 | iex）并在设置中配置路径"
                    .to_string(),
            configured_model,
            models_count: fallback.len(),
            models_cached: false,
        };
        return Ok((status, fallback));
    }

    let version = run_hidden_capture_split(&binary_path, &["--version"], 5)
        .await
        .ok()
        .and_then(|(_, stdout, stderr)| {
            stdout
                .lines()
                .chain(stderr.lines())
                .map(str::trim)
                .find(|l| !l.is_empty())
                .map(String::from)
        });

    if !force_refresh && !cached_models.is_empty() {
        let status = AgyStatus {
            binary_path,
            binary_exists: true,
            version,
            authenticated: true,
            auth_summary: format!(
                "已复用本机 Google 登录缓存（{} 个模型，点击刷新可实时校验）",
                cached_models.len()
            ),
            configured_model,
            models_count: cached_models.len(),
            models_cached: true,
        };
        return Ok((status, cached_models));
    }

    let (authenticated, auth_summary, live_models) =
        match fetch_agy_models_live(&binary_path, 25).await {
            Ok(tuple) => tuple,
            Err(e) => (false, format!("检测 agy 登录态失败: {e}"), Vec::new()),
        };

    if authenticated && !live_models.is_empty() {
        if let Ok(conn) = state.lock_db() {
            let serialized = serialize_cached_agy_models(&live_models);
            let _ = db::set_setting(&conn, SETTING_AGY_CACHED_MODELS_JSON, &serialized);
        }
        let status = AgyStatus {
            binary_path,
            binary_exists: true,
            version,
            authenticated: true,
            auth_summary,
            configured_model,
            models_count: live_models.len(),
            models_cached: false,
        };
        return Ok((status, live_models));
    }

    let fallback_list = if !cached_models.is_empty() {
        cached_models
    } else {
        curated_agy_fallback_models()
    };
    let status = AgyStatus {
        binary_path,
        binary_exists: true,
        version,
        authenticated,
        auth_summary,
        configured_model,
        models_count: fallback_list.len(),
        models_cached: false,
    };
    Ok((status, fallback_list))
}

pub async fn get_agy_status(state: &AppState, force_refresh: bool) -> Result<AgyStatus> {
    let (status, _) = get_agy_status_with_models(state, force_refresh).await?;
    Ok(status)
}

/// Launches a visible terminal running the official `agy acp --login` flow so the
/// user signs in via Google's official browser OAuth inside the unmodified `agy` runtime.
/// Orion Studio NEVER reads, intercepts, or proxies any OAuth tokens.
pub fn launch_agy_login(configured_path: Option<&str>) -> Result<String> {
    let binary_path = resolve_agy_binary_path(configured_path.unwrap_or(""));
    if !agy_binary_exists(&binary_path) {
        return Err(anyhow!(
            "未找到 agy 可执行文件（{}），请先安装 Antigravity CLI 或在设置中指定 agy.exe 路径",
            binary_path
        ));
    }

    #[cfg(windows)]
    {
        let escaped_ps = binary_path.replace('\'', "''");
        let ps_cmd = format!(
            "Write-Host '=== Orion Studio -> Google Antigravity 官方登录 ===' -ForegroundColor Cyan; & '{escaped_ps}' acp --login; Write-Host ''; Write-Host '登录完成后请关闭此窗口并返回 Orion Studio 点击刷新诊断。' -ForegroundColor Green"
        );
        std::process::Command::new("cmd.exe")
            .args([
                "/C",
                "start",
                "Google Antigravity Login",
                "powershell.exe",
                "-NoLogo",
                "-NoExit",
                "-Command",
                &ps_cmd,
            ])
            .spawn()
            .map_err(|e| anyhow!("无法启动官方登录终端: {e}"))?;
        Ok(
            "已在终端启动官方 `agy acp --login` 登录流程，请在浏览器完成 Google 登录并点击「刷新诊断」。"
                .to_string(),
        )
    }

    #[cfg(target_os = "macos")]
    {
        let escaped_sh = binary_path.replace('\'', "'\\''");
        let shell_line = format!(
            "echo '=== Orion Studio -> Google Antigravity Login ==='; '{}' acp --login",
            escaped_sh
        );
        let escaped_apple = shell_line.replace('\\', "\\\\").replace('"', "\\\"");
        let apple_script = format!(
            "tell application \"Terminal\"\nactivate\ndo script \"{escaped_apple}\"\nend tell"
        );
        if std::process::Command::new("osascript")
            .args(["-e", &apple_script])
            .spawn()
            .is_ok()
        {
            return Ok(
                "已在 macOS 终端启动官方 `agy acp --login` 登录流程，请在浏览器完成 Google 登录并点击「刷新诊断」。"
                    .to_string(),
            );
        }
        Ok(format!(
            "请在终端手动运行 `{binary_path} acp --login` 完成官方 Google 登录，然后返回点击「刷新诊断」。"
        ))
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        Ok(format!(
            "请在终端手动运行 `{binary_path} acp --login` 完成官方 Google 登录，然后返回点击「刷新诊断」。"
        ))
    }
}

// ============================================================
// Core Async Streaming & One-Shot Executors
// ============================================================

fn extract_agy_stderr_error(stderr_text: &str) -> Option<String> {
    for line in stderr_text.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(json_part) = trimmed.strip_prefix("AGY_ERROR:") {
            if let Ok(val) = serde_json::from_str::<Value>(json_part.trim()) {
                if let Some(msg) = extract_non_empty_str(&val, "message")
                    .or_else(|| extract_non_empty_str(&val, "error"))
                {
                    return Some(msg);
                }
            }
        }
        if !trimmed.to_ascii_lowercase().starts_with("warning:") {
            return Some(trimmed.to_string());
        }
    }
    None
}

async fn execute_agy_core(
    app: Option<&AppHandle>,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: AgyExecRequest,
    image_paths: Vec<PathBuf>,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    let started = Instant::now();
    let binary_path = resolve_agy_binary_path(&req.binary_path);
    let args = build_agy_args(&req);
    let effective_prompt = append_image_attachments_notice(&req.prompt, &image_paths);

    let mut cmd = Command::new(&binary_path);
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
            "无法启动 Antigravity CLI ({binary_path}): {e}"
        ))
    })?;

    let child_pid = child.id();

    // Register cancellation channel (shared with existing `codex_cancel`) with RAII Drop guard
    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = active_runs.lock().await;
        map.insert(req.run_id.clone(), cancel_tx);
    }
    let mut run_guard = ActiveRunGuard::new(Arc::clone(&active_runs), req.run_id.clone(), child_pid);

    // Write UTF-8 (no BOM) prompt to stdin and immediately drop stdin to send EOF
    if let Some(mut stdin) = child.stdin.take() {
        let write_res = async {
            stdin.write_all(effective_prompt.as_bytes()).await?;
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
                "向 Antigravity CLI 写入 prompt 失败: {e}"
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
        CodexRunError::SpawnFailed("无法捕获 Antigravity CLI stdout 管道".to_string())
    })?;
    let mut lines = BufReader::new(stdout).lines();

    let mut conversation_id: Option<String> = req.resume_conversation_id.clone();
    let mut streamed_text = String::new();
    let mut final_text = String::new();
    let mut has_structured_output = false;
    let mut usage: Option<CodexUsage> = None;
    let mut error_messages: Vec<String> = Vec::new();

    let effective_timeout = if req.timeout_secs == 0 {
        300
    } else {
        req.timeout_secs
    };
    let timeout_fut = tokio::time::sleep(Duration::from_secs(effective_timeout));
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
                        if let Some(parsed) = parse_agy_jsonl_line(&line, &req.run_id, &req.session_key) {
                            if let Some(cid) = parsed.conversation_id {
                                conversation_id = Some(cid);
                            }
                            if let Some(delta) = parsed.text_delta {
                                streamed_text.push_str(&delta);
                            }
                            if let Some(msg) = parsed.final_message {
                                if parsed.has_structured_output || !has_structured_output {
                                    final_text = msg;
                                    if parsed.has_structured_output {
                                        has_structured_output = true;
                                    }
                                }
                            }
                            if let Some(u) = parsed.usage {
                                usage = Some(u);
                            }
                            if let Some(err) = parsed.error_message {
                                error_messages.push(err);
                            }
                            if let Some(handle) = app {
                                for ev in parsed.events {
                                    emit_codex_event(handle, &ev);
                                }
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
            Err(CodexRunError::Timeout(effective_timeout))
        };
    }

    let status = child
        .wait()
        .await
        .map_err(|e| CodexRunError::SpawnFailed(format!("等待 Antigravity CLI 进程退出失败: {e}")))?;
    run_guard.cleanup_now().await;

    let stderr_text = match stderr_handle {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };

    let exit_code = status.code().unwrap_or(-1);
    let duration_ms = started.elapsed().as_millis() as u64;

    if final_text.is_empty() && !streamed_text.trim().is_empty() {
        final_text = streamed_text.trim_end_matches(['\r', '\n']).to_string();
    }

    let combined_errors = error_messages.join("; ");
    let auth_failed =
        is_agy_auth_error_text(&combined_errors) || is_agy_auth_error_text(&stderr_text);

    if auth_failed && final_text.is_empty() {
        return Err(CodexRunError::NonZeroExit {
            exit_code: if exit_code == 0 { 1 } else { exit_code },
            message: "Antigravity CLI 未登录 Google 账号（not logged in，请在设置中登录或运行 agy acp --login）"
                .to_string(),
            stderr: stderr_text,
        });
    }

    if !error_messages.is_empty() && final_text.is_empty() {
        return Err(CodexRunError::TurnFailed {
            message: combined_errors,
            stderr: stderr_text,
        });
    }

    if exit_code != 0 && final_text.is_empty() {
        let msg = extract_agy_stderr_error(&stderr_text)
            .unwrap_or_else(|| "Antigravity CLI 执行失败".to_string());
        return Err(CodexRunError::NonZeroExit {
            exit_code,
            message: msg,
            stderr: stderr_text,
        });
    }

    Ok(CodexRunOutcome {
        thread_id: conversation_id,
        final_text,
        usage,
        duration_ms,
        exit_code,
    })
}

pub async fn execute_agy_streaming(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: AgyExecRequest,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    execute_agy_core(Some(app), active_runs, req, Vec::new()).await
}

pub async fn execute_agy_streaming_with_images(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: AgyExecRequest,
    image_paths: Vec<PathBuf>,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    execute_agy_core(Some(app), active_runs, req, image_paths).await
}

/// Non-streaming one-shot helper (still uses `stream-json` internally for consistent
/// `structured_output` + usage extraction, without emitting UI streaming events).
pub async fn execute_agy_once(
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: AgyExecRequest,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    execute_agy_core(None, active_runs, req, Vec::new()).await
}

// ============================================================
// Unit Tests
// ============================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use uuid::Uuid;

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("orion_{prefix}_{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_resolve_agy_binary_path_priority_and_fallback() {
        let root = make_temp_dir("agy_detect");
        let custom_dir = root.join("custom");
        let home_dir = root.join("home");
        let home_bin = home_dir.join(".gemini").join("bin");
        let path_dir = root.join("path_bin");
        fs::create_dir_all(&custom_dir).unwrap();
        fs::create_dir_all(&home_bin).unwrap();
        fs::create_dir_all(&path_dir).unwrap();

        #[cfg(windows)]
        let bin_name = "agy.exe";
        #[cfg(not(windows))]
        let bin_name = "agy";

        let custom_bin = custom_dir.join(bin_name);
        let home_agy = home_bin.join(bin_name);
        let path_agy = path_dir.join(bin_name);
        fs::write(&custom_bin, b"custom").unwrap();
        fs::write(&home_agy, b"home").unwrap();
        fs::write(&path_agy, b"path").unwrap();

        let path_env = std::env::join_paths([&path_dir]).unwrap();

        // 1. User-configured path wins over ~/.gemini/bin and PATH
        let r1 = resolve_agy_binary_path_with(
            Some(custom_bin.to_str().unwrap()),
            Some(&home_dir),
            Some(path_env.as_os_str()),
        );
        assert_eq!(PathBuf::from(&r1), custom_bin);
        assert!(agy_binary_exists_with(&r1, Some(path_env.as_os_str())));

        // 2. Empty configured -> ~/.gemini/bin/agy.exe wins over PATH
        let r2 = resolve_agy_binary_path_with(
            Some(""),
            Some(&home_dir),
            Some(path_env.as_os_str()),
        );
        assert_eq!(PathBuf::from(&r2), home_agy);

        // 3. Missing ~/.gemini/bin -> falls back to PATH
        let empty_home = root.join("empty_home");
        fs::create_dir_all(&empty_home).unwrap();
        let r3 = resolve_agy_binary_path_with(
            None,
            Some(&empty_home),
            Some(path_env.as_os_str()),
        );
        assert_eq!(PathBuf::from(&r3), path_agy);

        // 4. Nothing installed -> preserves explicit invalid path or returns "agy"
        let r4 = resolve_agy_binary_path_with(None, Some(&empty_home), None);
        assert_eq!(r4, "agy");
        assert!(!agy_binary_exists_with(&r4, None));

        let missing_explicit = root.join("missing").join(bin_name);
        let r5 = resolve_agy_binary_path_with(
            Some(missing_explicit.to_str().unwrap()),
            Some(&empty_home),
            None,
        );
        assert_eq!(PathBuf::from(&r5), missing_explicit);
        assert!(!agy_binary_exists_with(&r5, None));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_parse_agy_models_output_tab_separated_and_noise_filtering() {
        let raw = "\u{feff}Fetching available models...\n\
WARNING: transient notice\n\
gemini-4-neon-high\tGemini 4 Neon (High)\n\
gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)\n\
gemini-4-hydrogen-medium\tDuplicate Should Be Ignored\n\
claude-opus-5-5-high\tClaude Opus 5.5 (High)\n\
This is not a valid model line\n\
\n";
        let models = parse_agy_models_output(raw);
        assert_eq!(models.len(), 3);
        assert_eq!(models[0].id, "gemini-4-neon-high");
        assert_eq!(models[0].label, "Gemini 4 Neon (High)");
        assert_eq!(models[0].provider, AGY_PROVIDER_ID);
        assert_eq!(models[0].source, "discovered");
        assert_eq!(models[1].id, "gemini-4-hydrogen-medium");
        assert_eq!(models[2].id, "claude-opus-5-5-high");

        // Cache roundtrip
        let serialized = serialize_cached_agy_models(&models);
        let restored = parse_cached_agy_models_json(&serialized);
        assert_eq!(restored.len(), 3);
        assert_eq!(restored[0].source, "cache");
        assert_eq!(restored[0].id, "gemini-4-neon-high");
    }

    #[test]
    fn test_build_agy_model_list_live_vs_fallback_and_manual() {
        // 1. Empty discovered -> curated fallback presets appended + configured model promoted
        let fallback_resp = build_agy_model_list(
            &[],
            "gemini-4-carbon-high",
            &["custom-gemini-exp".to_string()],
        );
        assert!(!fallback_resp.discovery_ok);
        assert_eq!(fallback_resp.provider, AGY_PROVIDER_ID);
        assert_eq!(fallback_resp.models[0].id, "gemini-4-carbon-high");
        assert!(fallback_resp
            .models
            .iter()
            .any(|m| m.id == "gemini-4-hydrogen-medium" && m.source == "preset"));
        assert!(fallback_resp
            .models
            .iter()
            .any(|m| m.id == "custom-gemini-exp" && m.source == "manual"));

        // 2. Discovered present -> NO fallback presets injected
        let live = parse_agy_models_output("gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n");
        let live_resp = build_agy_model_list(&live, "gemini-4-neon-xhigh", &[]);
        assert!(live_resp.discovery_ok);
        assert_eq!(live_resp.models.len(), 1);
        assert_eq!(live_resp.models[0].id, "gemini-4-neon-xhigh");
    }

    #[test]
    fn test_parse_agy_auth_probe_states() {
        let (ok, summary, models) = parse_agy_auth_probe(
            0,
            "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n",
            "Fetching available models...\n",
        );
        assert!(ok);
        assert_eq!(models.len(), 1);
        assert!(summary.contains("1"));

        let (ok_unauth, summary_unauth, m_unauth) =
            parse_agy_auth_probe(1, "", "Error: user is not authenticated. Run agy acp --login");
        assert!(!ok_unauth);
        assert!(m_unauth.is_empty());
        assert!(summary_unauth.contains("agy acp --login"));

        let (ok_err, summary_err, _) =
            parse_agy_auth_probe(2, "", "Fetching available models...\nnetwork unreachable\n");
        assert!(!ok_err);
        assert!(summary_err.contains("network unreachable"));
    }

    #[test]
    fn test_build_agy_args_and_image_notice() {
        let req = AgyExecRequest {
            run_id: "r1".into(),
            session_key: "zotero:KEY1".into(),
            prompt: "Summarize paper".into(),
            binary_path: r"C:\Users\demo\.gemini\bin\agy.exe".into(),
            work_dir: PathBuf::from(r"C:\Temp"),
            model: "gemini-4-hydrogen-medium".into(),
            reasoning_effort: Some("high".into()),
            resume_conversation_id: Some("conv-123".into()),
            output_schema_path: Some(PathBuf::from(r"C:\Temp\schema.json")),
            sandbox: true,
            timeout_secs: 180,
        };
        let args = build_agy_args(&req);
        assert_eq!(&args[0..4], &["--output-format", "stream-json", "--model", "gemini-4-hydrogen-medium"]);
        // Model already ends with `-medium`, so `--effort` must NOT be duplicated
        assert!(!args.contains(&"--effort".to_string()));
        // Must NOT pass `-p` when prompt is piped over stdin
        assert!(!args.contains(&"-p".to_string()));
        assert!(args.windows(2).any(|w| w == ["--conversation", "conv-123"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--json-schema", r"C:\Temp\schema.json"]));
        assert!(args.contains(&"--sandbox".to_string()));
        assert!(args.windows(2).any(|w| w == ["--print-timeout", "180s"]));

        // Un-suffixed model ID SHOULD receive `--effort`
        let mut req_plain = req.clone();
        req_plain.model = "gemini-4-pro".into();
        let args_plain = build_agy_args(&req_plain);
        assert!(args_plain.windows(2).any(|w| w == ["--effort", "high"]));

        // Image notice helper
        assert_eq!(append_image_attachments_notice("hello", &[]), "hello");
        let with_img =
            append_image_attachments_notice("Explain fig", &[PathBuf::from(r"C:\Temp\clip.png")]);
        assert!(with_img.contains(r"C:\Temp\clip.png"));
        assert!(with_img.contains("Antigravity CLI"));
    }

    #[test]
    fn test_parse_verified_live_agy_stream_json_and_structured_output() {
        let init_line = r#"{"event":"init","conversation_id":"d60c58f5-6ae2-4a38-853a-89addb4d7017","init":{"model":"gemini-4-hydrogen-low","cwd":"C:\\work"}}"#;
        let step_user = r#"{"event":"step_update","step_update":{"conversation_id":"d60c58f5-6ae2-4a38-853a-89addb4d7017","step_index":0,"state":"DONE","step_type":"user_input"}}"#;
        let step_delta = r#"{"event":"step_update","step_update":{"conversation_id":"d60c58f5-6ae2-4a38-853a-89addb4d7017","step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"OK"}}"#;
        let step_tool_start = r#"{"event":"step_update","step_update":{"conversation_id":"d60c58f5-6ae2-4a38-853a-89addb4d7017","step_index":2,"state":"ACTIVE","step_type":"tool_call","tool_name":"search_web","query":"transformer"}}"#;
        let step_tool_done = r#"{"event":"step_update","step_update":{"conversation_id":"d60c58f5-6ae2-4a38-853a-89addb4d7017","step_index":2,"state":"DONE","step_type":"tool_call","tool_name":"search_web"}}"#;
        let result_structured = r#"{"event":"result","result":{"conversation_id":"bc3522e1-f81f-4774-bd9b-3f89146fdaac","status":"SUCCESS","response":"```json\n{\"ok\": true}\n```\n{\"ok\":true}\n","duration_seconds":6.32,"num_turns":2,"structured_output":{"ok":true},"usage":{"input_tokens":20101,"output_tokens":65,"thinking_tokens":39,"cache_read_tokens":15863,"total_tokens":20166}}}"#;
        let result_error = r#"{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"Error: empty prompt. Usage: agy --print \"your prompt here\"","duration_seconds":0.001,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}}"#;

        let p_init = parse_agy_jsonl_line(init_line, "r1", "zotero:K1").unwrap();
        assert_eq!(
            p_init.conversation_id.as_deref(),
            Some("d60c58f5-6ae2-4a38-853a-89addb4d7017")
        );
        assert_eq!(p_init.events[0].kind, "session");

        let p_user = parse_agy_jsonl_line(step_user, "r1", "zotero:K1").unwrap();
        assert_eq!(p_user.events[0].kind, "status");

        let p_delta = parse_agy_jsonl_line(step_delta, "r1", "zotero:K1").unwrap();
        assert_eq!(p_delta.text_delta.as_deref(), Some("OK"));
        assert_eq!(p_delta.events[0].kind, "message_delta");

        let p_t1 = parse_agy_jsonl_line(step_tool_start, "r1", "zotero:K1").unwrap();
        assert_eq!(p_t1.events[0].kind, "tool_start");
        assert_eq!(p_t1.events[0].tool_name.as_deref(), Some("search_web"));

        let p_t2 = parse_agy_jsonl_line(step_tool_done, "r1", "zotero:K1").unwrap();
        assert_eq!(p_t2.events[0].kind, "tool_end");

        // `structured_output` MUST override messy multi-turn `response`
        let p_struct = parse_agy_jsonl_line(result_structured, "r1", "zotero:K1").unwrap();
        assert!(p_struct.has_structured_output);
        assert_eq!(p_struct.final_message.as_deref(), Some(r#"{"ok":true}"#));
        let u = p_struct.usage.unwrap();
        assert_eq!(u.input_tokens, 20101);
        assert_eq!(u.cached_input_tokens, 15863);
        assert_eq!(u.output_tokens, 65);
        assert_eq!(u.reasoning_output_tokens, 39);
        assert_eq!(p_struct.events.len(), 2);
        assert_eq!(p_struct.events[0].kind, "message");
        assert_eq!(p_struct.events[1].kind, "usage");

        let p_err = parse_agy_jsonl_line(result_error, "r1", "zotero:K1").unwrap();
        assert!(p_err
            .error_message
            .as_deref()
            .unwrap_or("")
            .contains("empty prompt"));

        // Non-JSON stdout lines are ignored safely
        assert!(parse_agy_jsonl_line("warning: --mode plan has no effect", "r1", "s1").is_none());
    }

    #[tokio::test]
    async fn test_active_run_guard_removes_entry_on_outer_drop_and_disarm() {
        let active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>> =
            Arc::new(AsyncMutex::new(HashMap::new()));

        // 1. Simulated outer timeout drop cleans up `active_runs`
        {
            let (tx, _rx) = oneshot::channel();
            active_runs.lock().await.insert("drop-run".to_string(), tx);
            let _guard = ActiveRunGuard::new(Arc::clone(&active_runs), "drop-run".into(), None);
            assert!(active_runs.lock().await.contains_key("drop-run"));
        }
        assert!(!active_runs.lock().await.contains_key("drop-run"));

        // 2. Explicit cleanup_now removes entry and disarms Drop
        {
            let (tx, _rx) = oneshot::channel();
            active_runs.lock().await.insert("clean-run".to_string(), tx);
            let mut guard =
                ActiveRunGuard::new(Arc::clone(&active_runs), "clean-run".into(), None);
            guard.cleanup_now().await;
            assert!(!active_runs.lock().await.contains_key("clean-run"));
            assert!(guard.disarmed);
        }
    }
}
