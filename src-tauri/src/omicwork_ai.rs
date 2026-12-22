use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Listener, State};
use uuid::Uuid;

use crate::ai_provider;
use crate::codex_service::{CodexExecRequest, CodexRunError};
use crate::db;
use crate::omicwork_core;
use crate::omicwork_http;
use crate::omicwork_models::{
    OmicWorkSessionDetail, PublishEvidenceRefInput, PublishMilestoneInput, ResultItem,
};
use crate::omicwork_scanner::{from_posix_rel, has_parent_traversal_segment, is_path_inside_dir};
use crate::state::AppState;
use crate::zotero_models::{CodexStreamEvent, CodexUsage};

pub const OMICWORK_AI_STREAM_EVENT: &str = "omicwork://ai-stream";

const CANCEL_ENTRY_TTL: Duration = Duration::from_secs(300);

// Tracks request IDs cancelled before `execute_ai_streaming` inserts into `state.active_codex_runs`,
// bounded by TTL so delayed cancels after completion cannot leak memory indefinitely.
fn cancelled_requests() -> &'static StdMutex<HashMap<String, Instant>> {
    static MAP: OnceLock<StdMutex<HashMap<String, Instant>>> = OnceLock::new();
    MAP.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn prune_expired_cancellations(map: &mut HashMap<String, Instant>, now: Instant) {
    map.retain(|_, created_at| now.saturating_duration_since(*created_at) < CANCEL_ENTRY_TTL);
}

fn mark_request_cancelled(request_id: &str) {
    if let Ok(mut guard) = cancelled_requests().lock() {
        let now = Instant::now();
        prune_expired_cancellations(&mut guard, now);
        guard.insert(request_id.to_string(), now);
    }
}

fn take_request_cancelled(request_id: &str) -> bool {
    cancelled_requests()
        .lock()
        .map(|mut guard| {
            let now = Instant::now();
            prune_expired_cancellations(&mut guard, now);
            guard.remove(request_id).is_some()
        })
        .unwrap_or(false)
}

fn clear_request_cancelled(request_id: &str) {
    if let Ok(mut guard) = cancelled_requests().lock() {
        let now = Instant::now();
        prune_expired_cancellations(&mut guard, now);
        guard.remove(request_id);
    }
}

struct UnlistenGuard {
    app: AppHandle,
    listener_id: Option<u32>,
}

impl Drop for UnlistenGuard {
    fn drop(&mut self) {
        if let Some(id) = self.listener_id.take() {
            self.app.unlisten(id);
        }
    }
}

// ============================================================
// DTOs (camelCase JSON)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkAiTaskInput {
    pub request_id: String,
    pub session_id: String,
    /// `"summarize_step"` | `"organize_milestone"` | `"ask"`
    pub task_kind: String,
    #[serde(default)]
    pub user_prompt: Option<String>,
    #[serde(default)]
    pub provider_override: Option<String>,
    #[serde(default)]
    pub model_override: Option<String>,
    #[serde(default)]
    pub focus_decision_id: Option<String>,
    #[serde(default)]
    pub focus_milestone_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkMilestoneDraft {
    #[serde(default, alias = "milestone_id", alias = "id")]
    pub milestone_id: Option<String>,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default, alias = "depends_on")]
    pub depends_on: Vec<String>,
    #[serde(default, alias = "question_answered")]
    pub question_answered: String,
    #[serde(default, alias = "decisions_followed")]
    pub decisions_followed: Option<String>,
    #[serde(default, alias = "findings_and_evidence")]
    pub findings_and_evidence: String,
    #[serde(default, alias = "next_attention")]
    pub next_attention: String,
    #[serde(default, alias = "evidence_paths")]
    pub evidence_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkAiStreamEvent {
    pub request_id: String,
    pub session_id: String,
    /// `"delta"` | `"replace"` | `"status"` | `"tool"` | `"usage"` | `"done"` | `"error"`
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<CodexUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone_draft: Option<OmicWorkMilestoneDraft>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkAiTaskResult {
    pub request_id: String,
    pub session_id: String,
    pub task_kind: String,
    pub provider: String,
    pub model: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub milestone_draft: Option<OmicWorkMilestoneDraft>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<CodexUsage>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkApplyMilestoneDraftInput {
    pub session_id: String,
    pub draft: OmicWorkMilestoneDraft,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkApplyMilestoneResult {
    pub session: OmicWorkSessionDetail,
    pub result: ResultItem,
}

// ============================================================
// Pure Prompt Builder & Milestone Draft Parser
// ============================================================

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{prefix}...")
}

fn normalize_task_kind(raw: &str) -> Result<&'static str> {
    match raw.trim() {
        "summarize_step" => Ok("summarize_step"),
        "organize_milestone" => Ok("organize_milestone"),
        "ask" => Ok("ask"),
        other => Err(anyhow!(
            "不支持的 OmicWork AI 任务类型 \"{other}\"，可选值：summarize_step / organize_milestone / ask"
        )),
    }
}

pub fn build_omicwork_ai_prompt(
    detail: &OmicWorkSessionDetail,
    input: &OmicWorkAiTaskInput,
) -> Result<String> {
    let task_kind = normalize_task_kind(&input.task_kind)?;
    let user_prompt = input
        .user_prompt
        .as_deref()
        .map(str::trim)
        .unwrap_or("");
    if task_kind == "ask" && user_prompt.is_empty() {
        return Err(anyhow!("提问内容不能为空。"));
    }

    let focus_decision = input
        .focus_decision_id
        .as_deref()
        .map(omicwork_core::normalize_node_id)
        .filter(|s| !s.is_empty());
    let focus_milestone = input
        .focus_milestone_id
        .as_deref()
        .map(omicwork_core::normalize_node_id)
        .filter(|s| !s.is_empty());

    let mut p = String::with_capacity(4096);
    p.push_str(
        "你是 Orion Studio OmicWork 内置的生物信息学与科研分析助手。请使用专业、客观、凝练的简体中文回答，严格基于下方会话上下文，严禁编造不存在的文件路径、数值或统计结论。\n\n",
    );

    p.push_str("=== 会话概况 ===\n");
    p.push_str(&format!("- 项目：{}\n", detail.project_name));
    p.push_str(&format!("- 会话：{} (`{}`)\n", detail.title, detail.id));
    if let Some(ref ws) = detail.workspace {
        p.push_str(&format!("- 工作区：{ws}\n"));
    }
    if let Some(ref td) = detail.task_dir {
        p.push_str(&format!("- 子目录：{td}\n"));
    }
    if !detail.goal.title.trim().is_empty() || !detail.goal.summary.trim().is_empty() {
        p.push_str(&format!(
            "- 研究目标：{}{}\n",
            detail.goal.title.trim(),
            if detail.goal.summary.trim().is_empty() {
                String::new()
            } else {
                format!(" — {}", truncate_chars(&detail.goal.summary, 400))
            }
        ));
    }

    // Decisions
    if !detail.decisions.is_empty() {
        p.push_str("\n=== 关键决策 ===\n");
        for d in &detail.decisions {
            let focus_tag = if focus_decision.as_deref() == Some(d.id.as_str()) {
                " [当前聚焦]"
            } else {
                ""
            };
            let selected = d.selected_option.as_deref().unwrap_or("未拍板");
            let rec = d.recommended_option.as_deref().unwrap_or("-");
            p.push_str(&format!(
                "- {} {}{} | 状态: {} | 已选: {} | 推荐: {}\n",
                d.id, d.title, focus_tag, d.status, selected, rec
            ));
            if focus_decision.as_deref() == Some(d.id.as_str()) && !d.background.trim().is_empty() {
                p.push_str(&format!(
                    "  背景: {}\n",
                    truncate_chars(&d.background, 320)
                ));
            }
            if !d.options.is_empty() {
                let opts = d
                    .options
                    .iter()
                    .map(|o| format!("{}:{}", o.id, truncate_chars(&o.label, 40)))
                    .collect::<Vec<_>>()
                    .join(" | ");
                p.push_str(&format!("  方案: {opts}\n"));
            }
            if !d.human_note.trim().is_empty() {
                p.push_str(&format!(
                    "  人工备注: {}\n",
                    truncate_chars(&d.human_note, 220)
                ));
            }
            if let Some(ref cr) = d.change_request {
                if !cr.trim().is_empty() {
                    p.push_str(&format!("  待修改意见: {}\n", truncate_chars(cr, 220)));
                }
            }
        }
    }

    // Results / Milestones
    if !detail.results.is_empty() {
        p.push_str("\n=== 里程碑与阶段结果 ===\n");
        for r in &detail.results {
            let focus_tag = if focus_milestone.as_deref() == Some(r.id.as_str()) {
                " [当前聚焦]"
            } else {
                ""
            };
            let deps = if r.depends_on.is_empty() {
                "无".to_string()
            } else {
                r.depends_on.join(",")
            };
            p.push_str(&format!(
                "- {} {}{} | 状态: {} | 依赖: {}\n",
                r.id, r.title, focus_tag, r.status, deps
            ));
            if !r.summary.trim().is_empty() {
                p.push_str(&format!("  摘要: {}\n", truncate_chars(&r.summary, 240)));
            }
            if focus_milestone.as_deref() == Some(r.id.as_str()) {
                if !r.sections.findings_and_evidence.trim().is_empty() {
                    p.push_str(&format!(
                        "  核心发现: {}\n",
                        truncate_chars(&r.sections.findings_and_evidence, 500)
                    ));
                }
                if !r.sections.next_attention.trim().is_empty() {
                    p.push_str(&format!(
                        "  下一步关注: {}\n",
                        truncate_chars(&r.sections.next_attention, 300)
                    ));
                }
            }
        }
    }

    // Assets (prioritize agent-registered assets & results, cap at 40)
    if !detail.assets.is_empty() {
        p.push_str("\n=== 已挂载资产摘要 ===\n");
        let mut sorted: Vec<_> = detail.assets.iter().collect();
        sorted.sort_by_key(|a| {
            let source_rank = if a.source == "agent" { 0 } else { 1 };
            let cat_rank = match a.category.as_str() {
                "result" => 0,
                "data" => 1,
                "code" => 2,
                _ => 3,
            };
            (source_rank, cat_rank, a.id.as_str())
        });
        let total = sorted.len();
        for a in sorted.into_iter().take(40) {
            let desc = if a.description.trim().is_empty() {
                String::new()
            } else {
                format!(" — {}", truncate_chars(&a.description, 80))
            };
            p.push_str(&format!(
                "- {} [{}/{}/{}] `{}`{}\n",
                a.id, a.category, a.role, a.status, a.path, desc
            ));
        }
        if total > 40 {
            p.push_str(&format!("（其余 {} 项资产已省略）\n", total - 40));
        }
    }

    // Pending feedback
    let unconsumed: Vec<_> = detail
        .pending_feedback
        .iter()
        .filter(|f| f.consumed_at.is_none())
        .collect();
    if !unconsumed.is_empty() {
        p.push_str("\n=== 待同步反馈 ===\n");
        for fb in unconsumed.into_iter().take(20) {
            let detail_part = if fb.detail.trim().is_empty() {
                String::new()
            } else {
                format!("：{}", truncate_chars(&fb.detail, 200))
            };
            p.push_str(&format!(
                "- [{} / {}] {}{}\n",
                fb.kind, fb.target_id, fb.summary, detail_part
            ));
        }
    }

    // Recent notes
    if !detail.notes.is_empty() {
        p.push_str("\n=== 近期分析笔记 ===\n");
        for n in detail.notes.iter().take(5) {
            let title = if n.title.trim().is_empty() {
                n.id.as_str()
            } else {
                n.title.trim()
            };
            p.push_str(&format!(
                "- {} [{}]：{}\n",
                title,
                n.author,
                truncate_chars(&n.content, 200)
            ));
        }
    }

    p.push_str("\n=== 任务要求 ===\n");
    match task_kind {
        "summarize_step" => {
            if let Some(ref did) = focus_decision {
                p.push_str(&format!(
                    "请聚焦决策 `{did}` 及其上下游影响，输出精简清晰的阶段总结（使用 Markdown 小标题）：\n1. 当前步骤进展与核心决策状态\n2. 关键产出与依赖关系\n3. 风险、过期项或待确认意见\n4. 建议下一步行动\n"
                ));
            } else {
                p.push_str(
                    "请对当前会话阶段进展做精简、可执行的总结（使用 Markdown 小标题）：\n1. 当前目标与进展概况\n2. 已确认/待处理关键决策\n3. 已有里程碑与关键资产\n4. 风险、待同步修改意见与下一步建议\n",
                );
            }
            if !user_prompt.is_empty() {
                p.push_str(&format!("\n补充要求：{user_prompt}\n"));
            }
        }
        "organize_milestone" => {
            p.push_str(
                "请基于当前会话已有的决策、资产和阶段结果，整理一份面向人类研究者的通俗清晰“阶段解读”Markdown（包含：本步回答了什么问题、遵循了哪几个前置决策、核心发现与证据解读、下一步需要人关注什么）。\n\
                 然后在回答的**最末尾**附带一个严格合法的 ```json 代码块作为里程碑草稿（字段固定为 camelCase，且 `evidencePaths` 只能填写上方资产清单中已存在的 `path`，切勿编造）：\n\
                 ```json\n\
                 {\n  \"milestoneId\": null,\n  \"title\": \"简洁里程碑标题\",\n  \"summary\": \"1-2 句核心摘要\",\n  \"dependsOn\": [\"D01\"],\n  \"questionAnswered\": \"本步回答了什么问题\",\n  \"decisionsFollowed\": \"遵循了哪些前置决策及选型\",\n  \"findingsAndEvidence\": \"核心发现与证据解读\",\n  \"nextAttention\": \"下一步需要人关注什么\",\n  \"evidencePaths\": []\n}\n\
                 ```\n",
            );
            if let Some(ref mid) = focus_milestone {
                p.push_str(&format!(
                    "\n本次优先整理或刷新里程碑 `{mid}`（如需覆盖更新请在 JSON 中填写 `\"milestoneId\": \"{mid}\"`）。\n"
                ));
            }
            if !user_prompt.is_empty() {
                p.push_str(&format!("\n补充要求：{user_prompt}\n"));
            }
        }
        "ask" => {
            p.push_str("请直接回答下方用户提问；若上下文信息不足以得出确定结论，请明确指出缺失项。\n\n");
            p.push_str("用户提问：");
            p.push_str(user_prompt);
            p.push('\n');
        }
        _ => {}
    }

    Ok(p)
}

fn validate_milestone_draft(mut draft: OmicWorkMilestoneDraft) -> Option<OmicWorkMilestoneDraft> {
    draft.title = draft.title.trim().to_string();
    draft.summary = draft.summary.trim().to_string();
    draft.question_answered = draft.question_answered.trim().to_string();
    draft.decisions_followed = draft
        .decisions_followed
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    draft.findings_and_evidence = draft.findings_and_evidence.trim().to_string();
    draft.next_attention = draft.next_attention.trim().to_string();
    draft.milestone_id = draft
        .milestone_id
        .map(|s| omicwork_core::normalize_node_id(&s))
        .filter(|s| !s.is_empty());
    draft.depends_on = draft
        .depends_on
        .into_iter()
        .map(|s| omicwork_core::normalize_node_id(&s))
        .filter(|s| !s.is_empty())
        .collect();
    draft.evidence_paths = draft
        .evidence_paths
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    if draft.title.is_empty() {
        return None;
    }
    let has_content = !draft.summary.is_empty()
        || !draft.question_answered.is_empty()
        || !draft.findings_and_evidence.is_empty()
        || !draft.next_attention.is_empty();
    if !has_content {
        return None;
    }
    Some(draft)
}

fn try_parse_draft_json(raw: &str) -> Option<OmicWorkMilestoneDraft> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return None;
    }
    let parsed: OmicWorkMilestoneDraft = serde_json::from_str(trimmed).ok()?;
    validate_milestone_draft(parsed)
}

/// Extracts a structured `OmicWorkMilestoneDraft` from the trailing fenced JSON block
/// (or fallback last JSON object containing `"title"`) in an AI response.
pub fn parse_milestone_draft_from_text(text: &str) -> Option<OmicWorkMilestoneDraft> {
    let normalized = text.replace("\r\n", "\n");

    // 1. Scan fenced code blocks from the end so the trailing milestone draft wins.
    let mut blocks: Vec<&str> = Vec::new();
    let mut cursor = 0usize;
    while let Some(rel_start) = normalized[cursor..].find("```") {
        let fence_start = cursor + rel_start;
        let after_open = fence_start + 3;
        let Some(nl_rel) = normalized[after_open..].find('\n') else {
            break;
        };
        let lang = normalized[after_open..after_open + nl_rel]
            .trim()
            .to_ascii_lowercase();
        let body_start = after_open + nl_rel + 1;
        let Some(close_rel) = normalized[body_start..].find("```") else {
            break;
        };
        let body = &normalized[body_start..body_start + close_rel];
        if lang.is_empty() || lang == "json" || lang == "jsonc" {
            blocks.push(body);
        }
        cursor = body_start + close_rel + 3;
    }
    for block in blocks.into_iter().rev() {
        if let Some(draft) = try_parse_draft_json(block) {
            return Some(draft);
        }
    }

    // 2. Fallback: find the last balanced `{...}` object referencing `"title"`.
    if let Some(end_idx) = normalized.rfind('}') {
        let mut depth = 0usize;
        let mut in_str = false;
        let mut escape = false;
        let slice = &normalized[..=end_idx];
        let mut start_candidate: Option<usize> = None;
        for (i, ch) in slice.char_indices().rev() {
            if in_str {
                if escape {
                    escape = false;
                } else if ch == '\\' {
                    escape = true;
                } else if ch == '"' {
                    in_str = false;
                }
                continue;
            }
            match ch {
                '"' => in_str = true,
                '}' => depth += 1,
                '{' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        start_candidate = Some(i);
                        break;
                    }
                }
                _ => {}
            }
        }
        if let Some(start_idx) = start_candidate {
            let candidate = &normalized[start_idx..=end_idx];
            if candidate.contains("\"title\"") {
                if let Some(draft) = try_parse_draft_json(candidate) {
                    return Some(draft);
                }
            }
        }
    }

    None
}

fn resolve_work_dir(state: &AppState) -> PathBuf {
    state
        .db_path
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| state.cache_dir.clone())
}

fn emit_ai_stream(app: &AppHandle, evt: &OmicWorkAiStreamEvent) {
    let _ = app.emit(OMICWORK_AI_STREAM_EVENT, evt);
}

fn forward_codex_stream_event(
    app: &AppHandle,
    request_id: &str,
    session_id: &str,
    ev: CodexStreamEvent,
) {
    let mapped = match ev.kind.as_str() {
        "message_delta" => Some(OmicWorkAiStreamEvent {
            request_id: request_id.to_string(),
            session_id: session_id.to_string(),
            kind: "delta".to_string(),
            text: ev.text,
            tool_name: None,
            status: None,
            usage: None,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: None,
            model: None,
            duration_ms: None,
        }),
        "message" => Some(OmicWorkAiStreamEvent {
            request_id: request_id.to_string(),
            session_id: session_id.to_string(),
            kind: "replace".to_string(),
            text: ev.text,
            tool_name: None,
            status: None,
            usage: None,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: None,
            model: None,
            duration_ms: None,
        }),
        "status" | "thinking" => Some(OmicWorkAiStreamEvent {
            request_id: request_id.to_string(),
            session_id: session_id.to_string(),
            kind: "status".to_string(),
            text: ev.text,
            tool_name: None,
            status: ev.status.or_else(|| {
                (ev.kind == "thinking").then(|| "正在思考...".to_string())
            }),
            usage: None,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: None,
            model: None,
            duration_ms: None,
        }),
        "tool_start" | "tool_end" => Some(OmicWorkAiStreamEvent {
            request_id: request_id.to_string(),
            session_id: session_id.to_string(),
            kind: "tool".to_string(),
            text: ev.text,
            tool_name: ev.tool_name,
            status: ev.status,
            usage: None,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: None,
            model: None,
            duration_ms: None,
        }),
        "usage" => Some(OmicWorkAiStreamEvent {
            request_id: request_id.to_string(),
            session_id: session_id.to_string(),
            kind: "usage".to_string(),
            text: None,
            tool_name: None,
            status: None,
            usage: ev.usage,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: None,
            model: None,
            duration_ms: None,
        }),
        _ => None,
    };

    if let Some(payload) = mapped {
        emit_ai_stream(app, &payload);
    }
}

fn filter_valid_evidence_refs(
    detail: &OmicWorkSessionDetail,
    raw_paths: &[String],
) -> Vec<PublishEvidenceRefInput> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let ws_path = detail.workspace.as_deref().map(Path::new);

    for raw in raw_paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        // 1. Prefer matching an already registered asset by id or path
        if let Some(asset) = detail.assets.iter().find(|a| {
            a.id.eq_ignore_ascii_case(trimmed)
                || omicwork_core::same_asset_path(&a.path, trimmed)
        }) {
            if seen.insert(asset.path.to_ascii_lowercase()) {
                out.push(PublishEvidenceRefInput {
                    path: asset.path.clone(),
                    label: Some(asset.name.clone()),
                    description: (!asset.description.trim().is_empty())
                        .then(|| asset.description.clone()),
                    category: Some(asset.category.clone()),
                    role: Some(asset.role.clone()),
                });
            }
            continue;
        }

        // 2. Accept valid existing absolute file or workspace-relative file inside workspace
        if omicwork_core::is_absolute_or_rooted(trimmed) {
            let p = Path::new(trimmed);
            if p.is_file() && seen.insert(trimmed.to_ascii_lowercase()) {
                out.push(PublishEvidenceRefInput {
                    path: trimmed.to_string(),
                    label: None,
                    description: None,
                    category: Some("result".to_string()),
                    role: None,
                });
            }
        } else if let Some(ws) = ws_path {
            let clean = trimmed.replace('\\', "/");
            if !has_parent_traversal_segment(&clean) {
                let abs = from_posix_rel(ws, &clean);
                if is_path_inside_dir(ws, &abs)
                    && abs.is_file()
                    && seen.insert(clean.to_ascii_lowercase())
                {
                    out.push(PublishEvidenceRefInput {
                        path: clean,
                        label: None,
                        description: None,
                        category: Some("result".to_string()),
                        role: None,
                    });
                }
            }
        }
    }

    out
}

// ============================================================
// Tauri IPC Commands (3 Commands)
// ============================================================

#[tauri::command]
pub async fn omicwork_run_ai_task(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: OmicWorkAiTaskInput,
) -> Result<OmicWorkAiTaskResult, String> {
    Box::pin(omicwork_run_ai_task_inner(app, state.inner(), payload)).await
}

async fn omicwork_run_ai_task_inner(
    app: AppHandle,
    state: &AppState,
    payload: OmicWorkAiTaskInput,
) -> Result<OmicWorkAiTaskResult, String> {
    let task_kind = normalize_task_kind(&payload.task_kind).map_err(|e| e.to_string())?;
    let request_id = if payload.request_id.trim().is_empty() {
        Uuid::new_v4().to_string()
    } else {
        payload.request_id.trim().to_string()
    };
    let session_id = payload.session_id.trim().to_string();

    let (settings, detail) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let st = db::load_app_settings(&conn).map_err(|e| e.to_string())?;
        let dt = omicwork_core::get_session_detail(&conn, &session_id).map_err(|e| e.to_string())?;
        (st, dt)
    };

    let prompt = build_omicwork_ai_prompt(&detail, &payload).map_err(|e| e.to_string())?;
    let effective_provider =
        ai_provider::resolve_effective_provider(&settings, payload.provider_override.as_deref());
    let effective_model = ai_provider::resolve_effective_model_for_provider(
        &settings,
        &effective_provider,
        payload.model_override.as_deref(),
    );
    let session_key = format!("omicwork:{session_id}");

    // Honor early cancel before subprocess/HTTP launch
    if take_request_cancelled(&request_id) {
        emit_ai_stream(
            &app,
            &OmicWorkAiStreamEvent {
                request_id: request_id.clone(),
                session_id: session_id.clone(),
                kind: "error".to_string(),
                text: None,
                tool_name: None,
                status: None,
                usage: None,
                milestone_draft: None,
                error: Some("已取消当前 AI 任务".to_string()),
                cancelled: Some(true),
                provider: Some(effective_provider),
                model: Some(effective_model),
                duration_ms: Some(0),
            },
        );
        return Err("已取消当前 AI 任务".to_string());
    }

    emit_ai_stream(
        &app,
        &OmicWorkAiStreamEvent {
            request_id: request_id.clone(),
            session_id: session_id.clone(),
            kind: "status".to_string(),
            text: None,
            tool_name: None,
            status: Some(format!("正在调用 {effective_provider} ({effective_model})...")),
            usage: None,
            milestone_draft: None,
            error: None,
            cancelled: None,
            provider: Some(effective_provider.clone()),
            model: Some(effective_model.clone()),
            duration_ms: None,
        },
    );

    // Bridge `codex:event` from unified `ai_provider::execute_ai_streaming` to `omicwork://ai-stream`
    let listener_app = app.clone();
    let listener_req_id = request_id.clone();
    let listener_session_id = session_id.clone();
    let listener_id = app.listen("codex:event", move |event| {
        if let Ok(stream_ev) = serde_json::from_str::<CodexStreamEvent>(event.payload()) {
            if stream_ev.run_id == listener_req_id {
                forward_codex_stream_event(
                    &listener_app,
                    &listener_req_id,
                    &listener_session_id,
                    stream_ev,
                );
            }
        }
    });
    let _unlisten_guard = UnlistenGuard {
        app: app.clone(),
        listener_id: Some(listener_id),
    };

    let req = CodexExecRequest {
        run_id: request_id.clone(),
        session_key: session_key.clone(),
        prompt,
        binary_path: settings.codex_path.clone(),
        work_dir: resolve_work_dir(state),
        model: effective_model.clone(),
        reasoning_effort: settings.codex_effort.clone(),
        use_mcp: false,
        enable_search: false,
        ephemeral: true,
        resume_thread_id: None,
        output_schema_path: None,
        timeout_secs: 240,
    };

    let result = ai_provider::execute_ai_streaming(
        &app,
        state.active_codex_runs.clone(),
        &settings,
        Some(&effective_provider),
        req,
    )
    .await;

    clear_request_cancelled(&request_id);

    match result {
        Ok(outcome) => {
            let milestone_draft = if task_kind == "organize_milestone" {
                parse_milestone_draft_from_text(&outcome.final_text)
            } else {
                None
            };
            emit_ai_stream(
                &app,
                &OmicWorkAiStreamEvent {
                    request_id: request_id.clone(),
                    session_id: session_id.clone(),
                    kind: "done".to_string(),
                    text: Some(outcome.final_text.clone()),
                    tool_name: None,
                    status: Some("已完成".to_string()),
                    usage: outcome.usage.clone(),
                    milestone_draft: milestone_draft.clone(),
                    error: None,
                    cancelled: Some(false),
                    provider: Some(effective_provider.clone()),
                    model: Some(effective_model.clone()),
                    duration_ms: Some(outcome.duration_ms),
                },
            );
            Ok(OmicWorkAiTaskResult {
                request_id,
                session_id,
                task_kind: task_kind.to_string(),
                provider: effective_provider,
                model: effective_model,
                text: outcome.final_text,
                milestone_draft,
                usage: outcome.usage,
                duration_ms: outcome.duration_ms,
            })
        }
        Err(err) => {
            let is_cancelled = matches!(err, CodexRunError::Cancelled);
            let msg = if is_cancelled {
                "已取消当前 AI 任务".to_string()
            } else {
                err.to_error_payload(&request_id, &session_key).message
            };
            emit_ai_stream(
                &app,
                &OmicWorkAiStreamEvent {
                    request_id,
                    session_id,
                    kind: "error".to_string(),
                    text: None,
                    tool_name: None,
                    status: None,
                    usage: None,
                    milestone_draft: None,
                    error: Some(msg.clone()),
                    cancelled: Some(is_cancelled),
                    provider: Some(effective_provider),
                    model: Some(effective_model),
                    duration_ms: None,
                },
            );
            Err(msg)
        }
    }
}

#[tauri::command]
pub async fn omicwork_cancel_ai_task(
    state: State<'_, AppState>,
    request_id: String,
) -> Result<bool, String> {
    let clean_id = request_id.trim();
    if clean_id.is_empty() {
        return Ok(false);
    }
    mark_request_cancelled(clean_id);
    let mut map = state.active_codex_runs.lock().await;
    if let Some(tx) = map.remove(clean_id) {
        let _ = tx.send(());
        clear_request_cancelled(clean_id);
        return Ok(true);
    }
    Ok(true)
}

#[tauri::command]
pub fn omicwork_apply_milestone_draft(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: OmicWorkApplyMilestoneDraftInput,
) -> Result<OmicWorkApplyMilestoneResult, String> {
    let draft = validate_milestone_draft(payload.draft)
        .ok_or_else(|| "里程碑草稿缺少标题或正文内容，无法保存。".to_string())?;

    let (session, result) = {
        let conn = state.lock_db().map_err(|e| e.to_string())?;
        let existing_detail =
            omicwork_core::get_session_detail(&conn, &payload.session_id).map_err(|e| e.to_string())?;
        let evidences = filter_valid_evidence_refs(&existing_detail, &draft.evidence_paths);
        let evidences_opt = (!evidences.is_empty()).then_some(evidences);
        let deps_opt = (!draft.depends_on.is_empty()).then_some(draft.depends_on);

        omicwork_core::publish_milestone(
            &conn,
            PublishMilestoneInput {
                conversation_id: payload.session_id,
                workspace: None,
                task_dir: None,
                milestone_id: draft.milestone_id,
                title: draft.title,
                summary: draft.summary,
                depends_on: deps_opt,
                question_answered: draft.question_answered,
                decisions_followed: draft.decisions_followed,
                findings_and_evidence: draft.findings_and_evidence,
                next_attention: draft.next_attention,
                evidences: evidences_opt,
                goal_title: None,
                goal_summary: None,
                language: None,
                harness: Some("orion_ai".to_string()),
            },
        )
        .map_err(|e| e.to_string())?
    };

    let _ = app.emit(
        omicwork_http::OMICWORK_UPDATED_EVENT,
        &omicwork_http::OmicWorkUpdatedEvent {
            project_id: Some(session.project_id.clone()),
            session_id: Some(session.id.clone()),
            reason: "apply_milestone_draft".to_string(),
            source: "ui_ai".to_string(),
        },
    );
    omicwork_http::notify_sse_resources_changed();

    Ok(OmicWorkApplyMilestoneResult { session, result })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::omicwork_models::{
        OmicWorkCounts, OmicWorkGoal,
    };

    fn sample_detail() -> OmicWorkSessionDetail {
        OmicWorkSessionDetail {
            id: "ow-test".into(),
            project_id: "proj-1".into(),
            project_name: "DemoProject".into(),
            title: "QC Session".into(),
            workspace: Some(r"D:\data\demo".into()),
            task_dir: Some("step1_qc".into()),
            scan_scope_label: None,
            scanned_scope_dirs: vec![],
            available_sub_dirs: vec![],
            language: "zh-CN".into(),
            source_harness: "antigravity".into(),
            goal: OmicWorkGoal {
                title: "Single-cell QC".into(),
                summary: "Filter low-quality cells cleanly.".into(),
            },
            decisions: vec![],
            results: vec![],
            assets: vec![],
            notes: vec![],
            pending_feedback: vec![],
            counts: OmicWorkCounts::default(),
            pending_decision_ids: vec![],
            needs_changes_decision_ids: vec![],
            stale_result_ids: vec![],
            stale_asset_ids: vec![],
            pinned: false,
            pinned_at: None,
            created_at: "2026-12-21T00:00:00.000Z".into(),
            updated_at: "2026-12-21T00:00:00.000Z".into(),
            last_mcp_activity_at: None,
        }
    }

    #[test]
    fn test_parse_milestone_draft_from_fenced_json_and_fallback() {
        let fenced = r#"
这里是通俗解读正文。

```json
{
  "title": "忽略前面这个",
  "summary": "old"
}
```

最终草稿如下：
```json
{
  "milestone_id": "r1",
  "title": "质控过滤完成",
  "summary": "保留 8,420 个高质量细胞",
  "dependsOn": ["d1"],
  "questionAnswered": "哪些细胞需剔除",
  "findingsAndEvidence": "线粒体比例 > 15% 的细胞已移除",
  "nextAttention": "确认聚类分辨率",
  "evidencePaths": ["plots/qc.png"]
}
```
"#;
        let draft = parse_milestone_draft_from_text(fenced).expect("should parse trailing draft");
        assert_eq!(draft.milestone_id.as_deref(), Some("R01"));
        assert_eq!(draft.title, "质控过滤完成");
        assert_eq!(draft.depends_on, vec!["D01"]);
        assert_eq!(draft.evidence_paths, vec!["plots/qc.png"]);

        // Missing title or empty content rejected
        assert!(parse_milestone_draft_from_text(r#"```json
{"title":"   ","summary":"x"}
```"#)
        .is_none());
        assert!(parse_milestone_draft_from_text(r#"{"title":"Only title"}"#).is_none());

        // Fallback bare JSON object without fences
        let bare = r#"解读完成 {"title":"差异分析","summary":"共 320 个 DEG"}"#;
        let parsed_bare = parse_milestone_draft_from_text(bare).expect("should parse bare json");
        assert_eq!(parsed_bare.title, "差异分析");
        assert_eq!(parsed_bare.summary, "共 320 个 DEG");
    }

    #[test]
    fn test_build_omicwork_ai_prompt_modes_and_validation() {
        let detail = sample_detail();

        let err = build_omicwork_ai_prompt(
            &detail,
            &OmicWorkAiTaskInput {
                request_id: "req-1".into(),
                session_id: "ow-test".into(),
                task_kind: "ask".into(),
                user_prompt: Some("   ".into()),
                provider_override: None,
                model_override: None,
                focus_decision_id: None,
                focus_milestone_id: None,
            },
        );
        assert!(err.is_err());

        let sum_prompt = build_omicwork_ai_prompt(
            &detail,
            &OmicWorkAiTaskInput {
                request_id: "req-2".into(),
                session_id: "ow-test".into(),
                task_kind: "summarize_step".into(),
                user_prompt: None,
                provider_override: None,
                model_override: None,
                focus_decision_id: Some("d2".into()),
                focus_milestone_id: None,
            },
        )
        .unwrap();
        assert!(sum_prompt.contains("DemoProject"));
        assert!(sum_prompt.contains("D02"));

        let org_prompt = build_omicwork_ai_prompt(
            &detail,
            &OmicWorkAiTaskInput {
                request_id: "req-3".into(),
                session_id: "ow-test".into(),
                task_kind: "organize_milestone".into(),
                user_prompt: None,
                provider_override: None,
                model_override: None,
                focus_decision_id: None,
                focus_milestone_id: Some("r1".into()),
            },
        )
        .unwrap();
        assert!(org_prompt.contains("```json"));
        assert!(org_prompt.contains("R01"));
    }
}
