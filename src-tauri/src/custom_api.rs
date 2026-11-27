use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use tokio::sync::{oneshot, Mutex as AsyncMutex};

use crate::codex_service::{
    emit_codex_event, CodexRunError, CodexRunOutcome,
};
use crate::zotero_models::{
    AiModelOption, AiModelsResponse, CodexStreamEvent, CodexUsage, CustomApiTestResponse,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String, // "system" | "user" | "assistant"
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct CustomApiChatRequest {
    pub run_id: String,
    pub session_key: String,
    pub base_url: String,
    pub api_key: Option<String>,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub temperature: Option<f32>,
    pub json_mode: bool,
    pub timeout_secs: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedSseChunk {
    pub content_delta: Option<String>,
    pub reasoning_delta: Option<String>,
    pub usage: Option<CodexUsage>,
    pub done: bool,
    pub error_message: Option<String>,
}

/// Normalizes any user-entered OpenAI-compatible base URL:
/// - Validates `http://` or `https://` scheme.
/// - Strips trailing slashes and common endpoint suffixes (`/chat/completions`, `/completions`, `/models`).
/// - Appends `/v1` automatically when only a bare origin (`https://host[:port]`) is given,
///   while preserving explicit versioned or custom subpaths (e.g. `/v1`, `/api/paas/v4`, `/v1beta/openai`).
pub fn normalize_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("未配置自定义 API Base URL"));
    }

    let scheme_end = if trimmed.starts_with("https://") {
        8
    } else if trimmed.starts_with("http://") {
        7
    } else {
        return Err(anyhow!(
            "API Base URL 必须以 http:// 或 https:// 开头（例如 https://api.openai.com/v1）"
        ));
    };

    // Drop query/fragment if pasted accidentally
    let without_query = trimmed
        .split(['?', '#'])
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches('/');

    let after_scheme = &without_query[scheme_end..];
    if after_scheme.is_empty() || after_scheme.starts_with('/') {
        return Err(anyhow!("API Base URL 缺少有效主机名"));
    }

    let mut clean = without_query.to_string();
    loop {
        let lower = clean.to_ascii_lowercase();
        let mut stripped = false;
        for suffix in ["/chat/completions", "/completions", "/models"] {
            if lower.ends_with(suffix) {
                let new_len = clean.len() - suffix.len();
                clean.truncate(new_len);
                clean = clean.trim_end_matches('/').to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }

    // If bare origin with no path component, default to `/v1`
    let path_part = &clean[scheme_end..];
    if !path_part.contains('/') {
        clean.push_str("/v1");
    }

    Ok(clean)
}

fn build_http_client(timeout_secs: u64) -> Result<Client> {
    Client::builder()
        .user_agent(format!("OrionStudio/{}", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .context("创建 HTTP 客户端失败")
}

/// Parses OpenAI `GET /models` JSON and common relay shapes (`{data:[{id}]}`, `{models:[...]}`, `[...]`).
pub fn parse_models_response_json(raw: &str) -> Result<Vec<AiModelOption>> {
    let val: Value = serde_json::from_str(raw).context("模型列表响应不是有效的 JSON")?;

    let items: Vec<&Value> = if let Some(arr) = val.get("data").and_then(Value::as_array) {
        arr.iter().collect()
    } else if let Some(arr) = val.get("models").and_then(Value::as_array) {
        arr.iter().collect()
    } else if let Some(arr) = val.as_array() {
        arr.iter().collect()
    } else {
        return Err(anyhow!("响应中未包含 `data` 或 `models` 数组"));
    };

    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<AiModelOption> = Vec::new();

    for item in items {
        let (id, label) = if let Some(s) = item.as_str() {
            let t = s.trim();
            (t.to_string(), t.to_string())
        } else {
            let raw_id = item
                .get("id")
                .or_else(|| item.get("name"))
                .or_else(|| item.get("model"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let clean_id = raw_id.strip_prefix("models/").unwrap_or(raw_id).to_string();
            let disp = item
                .get("display_name")
                .or_else(|| item.get("displayName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&clean_id)
                .to_string();
            (clean_id, disp)
        };

        if id.is_empty() {
            continue;
        }
        if seen.insert(id.to_ascii_lowercase()) {
            out.push(AiModelOption {
                id,
                label,
                provider: "custom_api".to_string(),
                source: "discovered".to_string(),
                supported_efforts: Vec::new(),
            });
        }
    }

    out.sort_by(|a, b| a.id.to_ascii_lowercase().cmp(&b.id.to_ascii_lowercase()));
    Ok(out)
}

fn build_manual_fallback_models(
    configured_model: &str,
    saved_models: &[String],
) -> Vec<AiModelOption> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();

    let mut push = |raw: &str| {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_ascii_lowercase()) {
            out.push(AiModelOption {
                id: trimmed.to_string(),
                label: trimmed.to_string(),
                provider: "custom_api".to_string(),
                source: "manual".to_string(),
                supported_efforts: Vec::new(),
            });
        }
    };

    push(configured_model);
    for m in saved_models {
        push(m);
    }
    out
}

fn merge_discovered_and_manual_models(
    discovered: Vec<AiModelOption>,
    configured_model: &str,
    saved_models: &[String],
) -> Vec<AiModelOption> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut merged: Vec<AiModelOption> = Vec::new();

    // Put manually saved / configured models first if not discovered, or preserve discovered metadata
    for m in discovered {
        if seen.insert(m.id.to_ascii_lowercase()) {
            merged.push(m);
        }
    }
    for m in build_manual_fallback_models(configured_model, saved_models) {
        if seen.insert(m.id.to_ascii_lowercase()) {
            merged.insert(0, m);
        }
    }
    // Promote configured_model to index 0 if present
    let cfg = configured_model.trim();
    if !cfg.is_empty() {
        if let Some(pos) = merged
            .iter()
            .position(|m| m.id.eq_ignore_ascii_case(cfg))
        {
            let item = merged.remove(pos);
            merged.insert(0, item);
        }
    }
    merged
}

/// Discovers models from `GET {base_url}/models` (12s timeout, optional Bearer auth).
/// On any failure or empty model list, returns `discovery_ok: false` with saved manual models
/// and a clear Chinese prompt guiding manual model ID entry.
pub async fn discover_custom_api_models(
    raw_base_url: &str,
    api_key: Option<&str>,
    configured_model: &str,
    saved_models: &[String],
) -> AiModelsResponse {
    let manual_only = build_manual_fallback_models(configured_model, saved_models);

    let normalized = match normalize_base_url(raw_base_url) {
        Ok(url) => url,
        Err(e) => {
            return AiModelsResponse {
                provider: "custom_api".to_string(),
                models: manual_only,
                discovery_ok: false,
                error: Some(format!(
                    "{e}。请先填写有效的 API Base URL，或手动添加模型名称。"
                )),
            };
        }
    };

    let client = match build_http_client(12) {
        Ok(c) => c,
        Err(e) => {
            return AiModelsResponse {
                provider: "custom_api".to_string(),
                models: manual_only,
                discovery_ok: false,
                error: Some(format!("初始化请求失败（{e}），请手动输入模型名称使用。")),
            };
        }
    };

    let models_url = format!("{normalized}/models");
    let mut req = client.get(&models_url);
    if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(key);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return AiModelsResponse {
                provider: "custom_api".to_string(),
                models: manual_only,
                discovery_ok: false,
                error: Some(format!(
                    "自动拉取模型列表失败（{e}）。部分中转站不支持 /models 接口，请手动输入模型名称（如 gpt-4o / deepseek-chat / qwen-max）并保存。"
                )),
            };
        }
    };

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        let snippet: String = body.trim().chars().take(140).collect();
        return AiModelsResponse {
            provider: "custom_api".to_string(),
            models: manual_only,
            discovery_ok: false,
            error: Some(format!(
                "GET /models 返回 HTTP {}（{}）。请检查 Base URL / API Key，或直接手动输入模型名称。",
                status.as_u16(),
                if snippet.is_empty() {
                    status.canonical_reason().unwrap_or("请求被拒绝")
                } else {
                    &snippet
                }
            )),
        };
    }

    match parse_models_response_json(&body) {
        Ok(discovered) if !discovered.is_empty() => AiModelsResponse {
            provider: "custom_api".to_string(),
            models: merge_discovered_and_manual_models(discovered, configured_model, saved_models),
            discovery_ok: true,
            error: None,
        },
        Ok(_) => AiModelsResponse {
            provider: "custom_api".to_string(),
            models: manual_only,
            discovery_ok: false,
            error: Some(
                "服务端 /models 接口返回了空模型列表，请手动输入模型名称（例如 gpt-4o / deepseek-chat）并保存。".to_string(),
            ),
        },
        Err(e) => AiModelsResponse {
            provider: "custom_api".to_string(),
            models: manual_only,
            discovery_ok: false,
            error: Some(format!(
                "解析 /models 响应失败（{e}），请确认端点兼容性或手动输入模型名称。"
            )),
        },
    }
}

/// Probes `GET /models` AND (when a model name is provided) performs a lightweight
/// `POST /chat/completions` health check, reporting latency and discovered models.
pub async fn test_custom_api_connection(
    raw_base_url: &str,
    api_key: Option<&str>,
    model: Option<&str>,
    saved_models: &[String],
) -> CustomApiTestResponse {
    let started = Instant::now();
    let normalized = match normalize_base_url(raw_base_url) {
        Ok(u) => u,
        Err(e) => {
            return CustomApiTestResponse {
                ok: false,
                discovery_ok: false,
                models: build_manual_fallback_models(model.unwrap_or(""), saved_models),
                latency_ms: started.elapsed().as_millis() as u64,
                message: e.to_string(),
            };
        }
    };

    let effective_model = model.map(str::trim).unwrap_or("");
    let discovery = discover_custom_api_models(&normalized, api_key, effective_model, saved_models).await;

    let probe_model = if !effective_model.is_empty() {
        effective_model.to_string()
    } else if let Some(first) = discovery.models.first() {
        first.id.clone()
    } else {
        String::new()
    };

    if probe_model.is_empty() {
        let latency_ms = started.elapsed().as_millis() as u64;
        return CustomApiTestResponse {
            ok: discovery.discovery_ok,
            discovery_ok: discovery.discovery_ok,
            models: discovery.models,
            latency_ms,
            message: discovery.error.unwrap_or_else(|| {
                "已连接 /models，但尚未指定模型名称，请先选择或手动输入模型 ID。".to_string()
            }),
        };
    }

    let client = match build_http_client(20) {
        Ok(c) => c,
        Err(e) => {
            return CustomApiTestResponse {
                ok: false,
                discovery_ok: discovery.discovery_ok,
                models: discovery.models,
                latency_ms: started.elapsed().as_millis() as u64,
                message: e.to_string(),
            };
        }
    };

    let chat_url = format!("{normalized}/chat/completions");
    let make_body = |use_max_tokens: bool| {
        if use_max_tokens {
            json!({
                "model": probe_model,
                "messages": [{"role": "user", "content": "Reply with OK only."}],
                "max_tokens": 16,
                "stream": false
            })
        } else {
            json!({
                "model": probe_model,
                "messages": [{"role": "user", "content": "Reply with OK only."}],
                "stream": false
            })
        }
    };

    let send_probe = |use_max_tokens: bool| {
        let mut req = client.post(&chat_url).json(&make_body(use_max_tokens));
        if let Some(key) = api_key.map(str::trim).filter(|s| !s.is_empty()) {
            req = req.bearer_auth(key);
        }
        req.send()
    };

    let mut resp = match send_probe(true).await {
        Ok(r) => r,
        Err(e) => {
            return CustomApiTestResponse {
                ok: false,
                discovery_ok: discovery.discovery_ok,
                models: discovery.models,
                latency_ms: started.elapsed().as_millis() as u64,
                message: format!("对话接口连接失败（{chat_url}）：{e}"),
            };
        }
    };

    if resp.status().as_u16() == 400 {
        let err_body = resp.text().await.unwrap_or_default();
        if err_body.to_ascii_lowercase().contains("max_tokens")
            || err_body.to_ascii_lowercase().contains("max_completion_tokens")
        {
            match send_probe(false).await {
                Ok(r2) => resp = r2,
                Err(e) => {
                    return CustomApiTestResponse {
                        ok: false,
                        discovery_ok: discovery.discovery_ok,
                        models: discovery.models,
                        latency_ms: started.elapsed().as_millis() as u64,
                        message: format!("对话接口重试失败：{e}"),
                    };
                }
            }
        } else {
            let snippet: String = err_body.trim().chars().take(200).collect();
            return CustomApiTestResponse {
                ok: false,
                discovery_ok: discovery.discovery_ok,
                models: discovery.models,
                latency_ms: started.elapsed().as_millis() as u64,
                message: format!("模型 `{probe_model}` 测试失败 (HTTP 400)：{snippet}"),
            };
        }
    }

    let status = resp.status();
    let body_text = resp.text().await.unwrap_or_default();
    let latency_ms = started.elapsed().as_millis() as u64;

    if !status.is_success() {
        let snippet: String = body_text.trim().chars().take(200).collect();
        return CustomApiTestResponse {
            ok: false,
            discovery_ok: discovery.discovery_ok,
            models: discovery.models,
            latency_ms,
            message: format!(
                "对话接口返回 HTTP {}（模型 `{probe_model}`）：{}",
                status.as_u16(),
                if snippet.is_empty() {
                    status.canonical_reason().unwrap_or("请求失败")
                } else {
                    &snippet
                }
            ),
        };
    }

    let extra = if discovery.discovery_ok {
        format!("已发现 {} 个可用模型", discovery.models.len())
    } else {
        "自动拉取 /models 未成功，但手动指定的模型对话正常".to_string()
    };

    CustomApiTestResponse {
        ok: true,
        discovery_ok: discovery.discovery_ok,
        models: discovery.models,
        latency_ms,
        message: format!("连接成功！模型 `{probe_model}` 响应正常（{latency_ms} ms，{extra}）"),
    }
}

fn parse_openai_usage(u: &Value) -> CodexUsage {
    let input_tokens = u
        .get("prompt_tokens")
        .or_else(|| u.get("input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = u
        .get("completion_tokens")
        .or_else(|| u.get("output_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let cached_input_tokens = u
        .pointer("/prompt_tokens_details/cached_tokens")
        .or_else(|| u.get("prompt_cache_hit_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let reasoning_output_tokens = u
        .pointer("/completion_tokens_details/reasoning_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    CodexUsage {
        input_tokens,
        cached_input_tokens,
        cache_write_input_tokens: 0,
        output_tokens,
        reasoning_output_tokens,
    }
}

/// Parses a single SSE line from OpenAI-compatible `/chat/completions` streaming output.
pub fn parse_sse_data_line(line: &str) -> Option<ParsedSseChunk> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return None;
    }

    let payload = if let Some(rest) = trimmed.strip_prefix("data:") {
        rest.trim()
    } else {
        return None;
    };

    if payload.is_empty() {
        return None;
    }
    if payload == "[DONE]" {
        return Some(ParsedSseChunk {
            done: true,
            ..Default::default()
        });
    }

    let val: Value = serde_json::from_str(payload).ok()?;

    if let Some(err_msg) = val
        .pointer("/error/message")
        .and_then(Value::as_str)
        .or_else(|| val.get("error").and_then(Value::as_str))
    {
        return Some(ParsedSseChunk {
            error_message: Some(err_msg.to_string()),
            ..Default::default()
        });
    }

    let mut chunk = ParsedSseChunk::default();

    if let Some(choice) = val.pointer("/choices/0") {
        let delta = choice.get("delta").unwrap_or(&Value::Null);
        if let Some(content) = delta.get("content").and_then(Value::as_str) {
            if !content.is_empty() {
                chunk.content_delta = Some(content.to_string());
            }
        }
        if let Some(reasoning) = delta
            .get("reasoning_content")
            .or_else(|| delta.get("reasoning"))
            .and_then(Value::as_str)
        {
            if !reasoning.is_empty() {
                chunk.reasoning_delta = Some(reasoning.to_string());
            }
        }
    }

    if let Some(u) = val.get("usage").filter(|v| v.is_object()) {
        chunk.usage = Some(parse_openai_usage(u));
    }

    if chunk.content_delta.is_none()
        && chunk.reasoning_delta.is_none()
        && chunk.usage.is_none()
    {
        return None;
    }
    Some(chunk)
}

/// Parses a non-streaming OpenAI JSON response body (fallback if server ignores `stream: true`).
pub fn parse_non_streaming_chat_json(raw: &str) -> Result<(String, Option<String>, Option<CodexUsage>)> {
    let val: Value = serde_json::from_str(raw).context("无法解析模型 JSON 响应")?;
    if let Some(err_msg) = val.pointer("/error/message").and_then(Value::as_str) {
        return Err(anyhow!("{err_msg}"));
    }

    let content = val
        .pointer("/choices/0/message/content")
        .and_then(|c| {
            if let Some(s) = c.as_str() {
                Some(s.to_string())
            } else if let Some(arr) = c.as_array() {
                let parts: Vec<&str> = arr
                    .iter()
                    .filter_map(|p| p.get("text").and_then(Value::as_str))
                    .collect();
                Some(parts.join(""))
            } else {
                None
            }
        })
        .unwrap_or_default();

    let reasoning = val
        .pointer("/choices/0/message/reasoning_content")
        .or_else(|| val.pointer("/choices/0/message/reasoning"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(String::from);

    let usage = val
        .get("usage")
        .filter(|v| v.is_object())
        .map(parse_openai_usage);

    Ok((content, reasoning, usage))
}

pub fn build_chat_payload_with_images(
    req: &CustomApiChatRequest,
    include_stream_options: bool,
    last_user_image_data_urls: &[String],
) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("model".to_string(), json!(req.model.trim()));

    if last_user_image_data_urls.is_empty() {
        obj.insert("messages".to_string(), json!(req.messages));
    } else {
        let last_user_idx = req.messages.iter().rposition(|m| m.role == "user");
        let serialized_msgs: Vec<Value> = req
            .messages
            .iter()
            .enumerate()
            .map(|(idx, msg)| {
                if Some(idx) == last_user_idx {
                    let mut parts: Vec<Value> = Vec::with_capacity(1 + last_user_image_data_urls.len());
                    parts.push(json!({
                        "type": "text",
                        "text": msg.content,
                    }));
                    for url in last_user_image_data_urls {
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": {
                                "url": url,
                                "detail": "high"
                            }
                        }));
                    }
                    json!({
                        "role": msg.role,
                        "content": parts,
                    })
                } else {
                    json!(msg)
                }
            })
            .collect();
        obj.insert("messages".to_string(), Value::Array(serialized_msgs));
    }

    obj.insert("stream".to_string(), json!(true));
    if include_stream_options {
        obj.insert("stream_options".to_string(), json!({"include_usage": true}));
    }
    if let Some(temp) = req.temperature {
        obj.insert("temperature".to_string(), json!(temp));
    }
    if req.json_mode {
        obj.insert(
            "response_format".to_string(),
            json!({"type": "json_object"}),
        );
    }
    Value::Object(obj)
}

/// Executes a streaming OpenAI-compatible `/chat/completions` call, emitting the exact same
/// `codex:event` streaming protocol and honoring `active_runs` cancellation (`codex_cancel`).
pub async fn execute_custom_api_streaming(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: CustomApiChatRequest,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    execute_custom_api_streaming_with_images(app, active_runs, req, Vec::new()).await
}

pub async fn execute_custom_api_streaming_with_images(
    app: &AppHandle,
    active_runs: Arc<AsyncMutex<HashMap<String, oneshot::Sender<()>>>>,
    req: CustomApiChatRequest,
    last_user_image_data_urls: Vec<String>,
) -> std::result::Result<CodexRunOutcome, CodexRunError> {
    let started = Instant::now();

    let normalized = normalize_base_url(&req.base_url)
        .map_err(|e| CodexRunError::SpawnFailed(e.to_string()))?;
    if req.model.trim().is_empty() {
        return Err(CodexRunError::SpawnFailed(
            "未配置自定义 API 模型名称，请在「设置 → AI 提供商」选择或手动输入模型 ID".to_string(),
        ));
    }

    let client = build_http_client(req.timeout_secs.max(30))
        .map_err(|e| CodexRunError::SpawnFailed(e.to_string()))?;

    let (cancel_tx, mut cancel_rx) = oneshot::channel::<()>();
    {
        let mut map = active_runs.lock().await;
        map.insert(req.run_id.clone(), cancel_tx);
    }

    emit_codex_event(
        app,
        &CodexStreamEvent {
            run_id: req.run_id.clone(),
            session_key: req.session_key.clone(),
            kind: "status".to_string(),
            thread_id: None,
            text: None,
            tool_name: None,
            status: Some(format!("正在连接自定义 API ({})...", req.model.trim())),
            usage: None,
            raw_type: "custom_api.started".to_string(),
        },
    );

    let chat_url = format!("{normalized}/chat/completions");
    let send_req = |include_stream_opts: bool| {
        let payload = build_chat_payload_with_images(&req, include_stream_opts, &last_user_image_data_urls);
        let mut builder = client
            .post(&chat_url)
            .header("Accept", "text/event-stream, application/json")
            .json(&payload);
        if let Some(key) = req.api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            builder = builder.bearer_auth(key);
        }
        builder.send()
    };

    let timeout_fut = tokio::time::sleep(Duration::from_secs(req.timeout_secs));
    tokio::pin!(timeout_fut);

    let mut response = tokio::select! {
        _ = &mut cancel_rx => {
            active_runs.lock().await.remove(&req.run_id);
            return Err(CodexRunError::Cancelled);
        }
        _ = &mut timeout_fut => {
            active_runs.lock().await.remove(&req.run_id);
            return Err(CodexRunError::Timeout(req.timeout_secs));
        }
        res = send_req(true) => {
            match res {
                Ok(r) => r,
                Err(e) => {
                    active_runs.lock().await.remove(&req.run_id);
                    return Err(CodexRunError::SpawnFailed(format!("自定义 API 请求失败: {e}")));
                }
            }
        }
    };

    // Some relays/local engines reject `stream_options` with HTTP 400; retry cleanly once without it.
    if response.status().as_u16() == 400 {
        let err_text = response.text().await.unwrap_or_default();
        let lower = err_text.to_ascii_lowercase();
        if !last_user_image_data_urls.is_empty()
            && (lower.contains("image_url")
                || lower.contains("vision")
                || lower.contains("multimodal")
                || lower.contains("does not support image")
                || lower.contains("content must be a string"))
        {
            active_runs.lock().await.remove(&req.run_id);
            return Err(CodexRunError::TurnFailed {
                message: format!(
                    "模型 `{}` 不支持图像输入，请切换至支持视觉的多模态模型（如 gpt-4o / claude / gemini / qwen-vl）后重试。",
                    req.model.trim()
                ),
                stderr: err_text,
            });
        }
        if lower.contains("stream_options") || lower.contains("response_format") {
            let mut retry_req = req.clone();
            if lower.contains("response_format") {
                retry_req.json_mode = false;
            }
            let payload =
                build_chat_payload_with_images(&retry_req, false, &last_user_image_data_urls);
            let mut builder = client
                .post(&chat_url)
                .header("Accept", "text/event-stream, application/json")
                .json(&payload);
            if let Some(key) = retry_req.api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                builder = builder.bearer_auth(key);
            }
            response = match builder.send().await {
                Ok(r) => r,
                Err(e) => {
                    active_runs.lock().await.remove(&req.run_id);
                    return Err(CodexRunError::SpawnFailed(format!("自定义 API 重试失败: {e}")));
                }
            };
        } else {
            active_runs.lock().await.remove(&req.run_id);
            let snippet: String = err_text.trim().chars().take(300).collect();
            return Err(CodexRunError::TurnFailed {
                message: format!("自定义 API 返回 HTTP 400: {snippet}"),
                stderr: err_text,
            });
        }
    }

    let status = response.status();
    if !status.is_success() {
        let err_text = response.text().await.unwrap_or_default();
        active_runs.lock().await.remove(&req.run_id);
        let snippet: String = err_text.trim().chars().take(300).collect();
        let code_u16 = status.as_u16();
        let msg = if code_u16 == 401 || code_u16 == 403 {
            format!("自定义 API 鉴权失败 (HTTP {code_u16})，请检查 API Key: {snippet}")
        } else {
            format!("自定义 API 请求失败 (HTTP {code_u16}): {snippet}")
        };
        return Err(CodexRunError::TurnFailed {
            message: msg,
            stderr: err_text,
        });
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    // Graceful fallback if the endpoint returned a non-streaming JSON response
    if content_type.contains("application/json") && !content_type.contains("text/event-stream") {
        let body = tokio::select! {
            _ = &mut cancel_rx => {
                active_runs.lock().await.remove(&req.run_id);
                return Err(CodexRunError::Cancelled);
            }
            _ = &mut timeout_fut => {
                active_runs.lock().await.remove(&req.run_id);
                return Err(CodexRunError::Timeout(req.timeout_secs));
            }
            res = response.text() => {
                match res {
                    Ok(t) => t,
                    Err(e) => {
                        active_runs.lock().await.remove(&req.run_id);
                        return Err(CodexRunError::TurnFailed {
                            message: format!("读取自定义 API 响应失败: {e}"),
                            stderr: String::new(),
                        });
                    }
                }
            }
        };
        active_runs.lock().await.remove(&req.run_id);

        let (final_text, reasoning, usage) =
            parse_non_streaming_chat_json(&body).map_err(|e| CodexRunError::TurnFailed {
                message: e.to_string(),
                stderr: body.chars().take(400).collect(),
            })?;

        if let Some(r) = reasoning {
            emit_codex_event(
                app,
                &CodexStreamEvent {
                    run_id: req.run_id.clone(),
                    session_key: req.session_key.clone(),
                    kind: "thinking".to_string(),
                    thread_id: None,
                    text: Some(r),
                    tool_name: None,
                    status: Some("推理完成".to_string()),
                    usage: None,
                    raw_type: "custom_api.reasoning".to_string(),
                },
            );
        }
        emit_codex_event(
            app,
            &CodexStreamEvent {
                run_id: req.run_id.clone(),
                session_key: req.session_key.clone(),
                kind: "message".to_string(),
                thread_id: None,
                text: Some(final_text.clone()),
                tool_name: None,
                status: None,
                usage: None,
                raw_type: "custom_api.message".to_string(),
            },
        );
        if let Some(ref u) = usage {
            emit_codex_event(
                app,
                &CodexStreamEvent {
                    run_id: req.run_id.clone(),
                    session_key: req.session_key.clone(),
                    kind: "usage".to_string(),
                    thread_id: None,
                    text: None,
                    tool_name: None,
                    status: None,
                    usage: Some(u.clone()),
                    raw_type: "custom_api.usage".to_string(),
                },
            );
        }

        return Ok(CodexRunOutcome {
            thread_id: None,
            final_text,
            usage,
            duration_ms: started.elapsed().as_millis() as u64,
            exit_code: 0,
        });
    }

    // Streaming SSE consumption
    let mut final_text = String::new();
    let mut usage: Option<CodexUsage> = None;
    let mut line_buf = String::new();
    let mut raw_fallback_buf = String::new();
    let mut saw_sse_line = false;
    let mut stream_err: Option<String> = None;

    loop {
        let next_chunk = tokio::select! {
            _ = &mut cancel_rx => {
                active_runs.lock().await.remove(&req.run_id);
                return Err(CodexRunError::Cancelled);
            }
            _ = &mut timeout_fut => {
                active_runs.lock().await.remove(&req.run_id);
                return Err(CodexRunError::Timeout(req.timeout_secs));
            }
            chunk = response.chunk() => chunk,
        };

        match next_chunk {
            Ok(Some(bytes)) => {
                let text_piece = String::from_utf8_lossy(&bytes);
                if !saw_sse_line && raw_fallback_buf.len() < 131_072 {
                    raw_fallback_buf.push_str(&text_piece);
                }
                line_buf.push_str(&text_piece);

                let mut should_stop = false;
                while let Some(nl_pos) = line_buf.find('\n') {
                    let line = line_buf[..nl_pos].trim_end_matches('\r').to_string();
                    line_buf.drain(..=nl_pos);

                    if line.trim_start().starts_with("data:") {
                        saw_sse_line = true;
                    }
                    if let Some(parsed) = parse_sse_data_line(&line) {
                        if let Some(err) = parsed.error_message {
                            stream_err = Some(err);
                            should_stop = true;
                            break;
                        }
                        if let Some(r_delta) = parsed.reasoning_delta {
                            emit_codex_event(
                                app,
                                &CodexStreamEvent {
                                    run_id: req.run_id.clone(),
                                    session_key: req.session_key.clone(),
                                    kind: "thinking".to_string(),
                                    thread_id: None,
                                    text: Some(r_delta),
                                    tool_name: None,
                                    status: Some("推理中...".to_string()),
                                    usage: None,
                                    raw_type: "custom_api.reasoning_delta".to_string(),
                                },
                            );
                        }
                        if let Some(c_delta) = parsed.content_delta {
                            final_text.push_str(&c_delta);
                            emit_codex_event(
                                app,
                                &CodexStreamEvent {
                                    run_id: req.run_id.clone(),
                                    session_key: req.session_key.clone(),
                                    kind: "message_delta".to_string(),
                                    thread_id: None,
                                    text: Some(c_delta),
                                    tool_name: None,
                                    status: None,
                                    usage: None,
                                    raw_type: "custom_api.content_delta".to_string(),
                                },
                            );
                        }
                        if let Some(u) = parsed.usage {
                            usage = Some(u.clone());
                            emit_codex_event(
                                app,
                                &CodexStreamEvent {
                                    run_id: req.run_id.clone(),
                                    session_key: req.session_key.clone(),
                                    kind: "usage".to_string(),
                                    thread_id: None,
                                    text: None,
                                    tool_name: None,
                                    status: None,
                                    usage: Some(u),
                                    raw_type: "custom_api.usage".to_string(),
                                },
                            );
                        }
                        if parsed.done {
                            should_stop = true;
                            break;
                        }
                    }
                }
                if should_stop {
                    break;
                }
            }
            Ok(None) => break,
            Err(e) => {
                active_runs.lock().await.remove(&req.run_id);
                return Err(CodexRunError::TurnFailed {
                    message: format!("自定义 API 流式传输中断: {e}"),
                    stderr: String::new(),
                });
            }
        }
    }

    // Flush any remaining buffered final SSE line without trailing newline
    if !line_buf.trim().is_empty() {
        if let Some(parsed) = parse_sse_data_line(&line_buf) {
            if let Some(err) = parsed.error_message {
                stream_err = Some(err);
            }
            if let Some(c_delta) = parsed.content_delta {
                final_text.push_str(&c_delta);
            }
            if let Some(u) = parsed.usage {
                usage = Some(u);
            }
        }
    }

    active_runs.lock().await.remove(&req.run_id);

    if let Some(err) = stream_err {
        if final_text.is_empty() {
            return Err(CodexRunError::TurnFailed {
                message: err,
                stderr: String::new(),
            });
        }
    }

    // If server returned non-SSE JSON despite generic content-type, try parsing it gracefully
    if !saw_sse_line && final_text.is_empty() && !raw_fallback_buf.trim().is_empty() {
        if let Ok((txt, _r, u)) = parse_non_streaming_chat_json(&raw_fallback_buf) {
            final_text = txt;
            if usage.is_none() {
                usage = u;
            }
        }
    }

    if !final_text.is_empty() {
        emit_codex_event(
            app,
            &CodexStreamEvent {
                run_id: req.run_id.clone(),
                session_key: req.session_key.clone(),
                kind: "message".to_string(),
                thread_id: None,
                text: Some(final_text.clone()),
                tool_name: None,
                status: None,
                usage: None,
                raw_type: "custom_api.message".to_string(),
            },
        );
    }

    Ok(CodexRunOutcome {
        thread_id: None,
        final_text,
        usage,
        duration_ms: started.elapsed().as_millis() as u64,
        exit_code: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_normalize_base_url_variants() {
        assert_eq!(
            normalize_base_url("https://api.openai.com").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.openai.com/").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.openai.com/v1/").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.openai.com/v1/chat/completions").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_base_url("https://api.deepseek.com/v1/models").unwrap(),
            "https://api.deepseek.com/v1"
        );
        assert_eq!(
            normalize_base_url("http://localhost:11434").unwrap(),
            "http://localhost:11434/v1"
        );
        assert_eq!(
            normalize_base_url("https://open.bigmodel.cn/api/paas/v4/chat/completions").unwrap(),
            "https://open.bigmodel.cn/api/paas/v4"
        );
        assert_eq!(
            normalize_base_url("https://generativelanguage.googleapis.com/v1beta/openai/").unwrap(),
            "https://generativelanguage.googleapis.com/v1beta/openai"
        );
        assert!(normalize_base_url("").is_err());
        assert!(normalize_base_url("api.openai.com/v1").is_err());
    }

    #[test]
    fn test_parse_models_response_shapes_and_fallback() {
        // Standard OpenAI `{data:[{id}]}`
        let openai_json = r#"{"object":"list","data":[{"id":"gpt-4o"},{"id":"deepseek-chat"},{"id":"gpt-4o"}]}"#;
        let models = parse_models_response_json(openai_json).unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "deepseek-chat");
        assert_eq!(models[1].id, "gpt-4o");
        assert_eq!(models[0].source, "discovered");

        // Gemini / Ollama relay `{models:[...]}`
        let relay_json = r#"{"models":[{"name":"models/gemini-2.5-pro","displayName":"Gemini 2.5 Pro"},"qwen2.5:14b"]}"#;
        let relay_models = parse_models_response_json(relay_json).unwrap();
        assert_eq!(relay_models.len(), 2);
        assert!(relay_models.iter().any(|m| m.id == "gemini-2.5-pro" && m.label == "Gemini 2.5 Pro"));
        assert!(relay_models.iter().any(|m| m.id == "qwen2.5:14b"));

        // Manual fallback preservation when discovery fails
        let merged = merge_discovered_and_manual_models(
            models,
            "my-manual-model",
            &["saved-relay-model".to_string()],
        );
        assert_eq!(merged[0].id, "my-manual-model");
        assert!(merged.iter().any(|m| m.id == "saved-relay-model" && m.source == "manual"));
    }

    #[tokio::test]
    async fn test_discover_custom_api_models_invalid_url_falls_back_to_manual() {
        let resp = discover_custom_api_models(
            "",
            None,
            "deepseek-reasoner",
            &["gpt-4o-mini".to_string()],
        )
        .await;
        assert_eq!(resp.provider, "custom_api");
        assert!(!resp.discovery_ok);
        assert!(resp.error.is_some());
        assert_eq!(resp.models.len(), 2);
        assert_eq!(resp.models[0].id, "deepseek-reasoner");
        assert_eq!(resp.models[0].source, "manual");
    }

    #[test]
    fn test_parse_sse_data_line_deltas_reasoning_usage_and_done() {
        assert!(parse_sse_data_line("").is_none());
        assert!(parse_sse_data_line(": keep-alive").is_none());

        let c_line = r#"data: {"choices":[{"delta":{"content":"你好，"}}]}"#;
        let c = parse_sse_data_line(c_line).unwrap();
        assert_eq!(c.content_delta.as_deref(), Some("你好，"));
        assert!(!c.done);

        let r_line = r#"data: {"choices":[{"delta":{"reasoning_content":"先分析方法学"}}]}"#;
        let r = parse_sse_data_line(r_line).unwrap();
        assert_eq!(r.reasoning_delta.as_deref(), Some("先分析方法学"));

        let u_line = r#"data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":12}}}"#;
        let u = parse_sse_data_line(u_line).unwrap().usage.unwrap();
        assert_eq!(u.input_tokens, 120);
        assert_eq!(u.output_tokens, 45);
        assert_eq!(u.cached_input_tokens, 30);
        assert_eq!(u.reasoning_output_tokens, 12);

        let done = parse_sse_data_line("data: [DONE]").unwrap();
        assert!(done.done);
    }

    #[test]
    fn test_build_chat_payload_with_images_multimodal_vs_text() {
        let req = CustomApiChatRequest {
            run_id: "r1".into(),
            session_key: "zotero:P1".into(),
            base_url: "https://api.openai.com/v1".into(),
            api_key: None,
            model: "gpt-4o".into(),
            messages: vec![
                ChatMessage {
                    role: "system".into(),
                    content: "sys".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "解释图1".into(),
                },
            ],
            temperature: None,
            json_mode: false,
            timeout_secs: 60,
        };

        let text_payload = build_chat_payload_with_images(&req, false, &[]);
        assert_eq!(text_payload["messages"][1]["content"], "解释图1");

        let img_payload = build_chat_payload_with_images(
            &req,
            false,
            &["data:image/png;base64,AAA".to_string()],
        );
        let parts = img_payload["messages"][1]["content"].as_array().unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[0]["text"], "解释图1");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(parts[1]["image_url"]["url"], "data:image/png;base64,AAA");
    }
}
