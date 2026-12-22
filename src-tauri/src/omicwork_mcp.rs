use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::omicwork_core;
use crate::omicwork_models::{
    OmicWorkSessionDetail, PendingFeedbackItem, ProposeDecisionInput, PublishMilestoneInput,
    RegisterAssetInput, SaveNoteInput, StatusInput, SubmitDecisionInput,
};

pub const SERVER_NAME: &str = "orion-studio-omicwork";
pub const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-03-26";
pub const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-03-26", "2025-06-18", "2024-11-05"];

const MAX_TOOL_TEXT_BYTES: usize = 900 * 1024;

// JSON-RPC 2.0 error codes
const ERR_PARSE_ERROR: i64 = -32700;
const ERR_INVALID_REQUEST: i64 = -32600;
const ERR_METHOD_NOT_FOUND: i64 = -32601;
const ERR_INVALID_PARAMS: i64 = -32602;
const ERR_INTERNAL_ERROR: i64 = -32603;
const ERR_RESOURCE_NOT_FOUND: i64 = -32002;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpMutationInfo {
    pub project_id: Option<String>,
    pub session_id: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct McpDispatchOutcome {
    /// `None` when the incoming JSON-RPC message is a notification (no `"id"` field).
    pub response: Option<Value>,
    /// Populated when this request negotiated an MCP protocol version via `initialize`.
    pub protocol_version: Option<String>,
    /// Populated when the call mutated SQLite OmicWork state.
    pub mutation: Option<McpMutationInfo>,
}

#[derive(Debug, Clone)]
pub struct McpBatchOutcome {
    /// `None` if every item in the request/batch was a notification.
    pub response: Option<Value>,
    pub protocol_version: Option<String>,
    pub mutations: Vec<McpMutationInfo>,
}

pub fn is_supported_protocol_version(version: &str) -> bool {
    SUPPORTED_PROTOCOL_VERSIONS.contains(&version.trim())
}

pub fn negotiate_protocol_version(requested: Option<&str>) -> &'static str {
    if let Some(raw) = requested.map(str::trim) {
        for &ver in SUPPORTED_PROTOCOL_VERSIONS {
            if ver == raw {
                return ver;
            }
        }
    }
    DEFAULT_PROTOCOL_VERSION
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

/// Parses raw JSON text and dispatches a single JSON-RPC 2.0 object or a JSON-RPC 2.0 batch.
pub fn handle_jsonrpc_str(conn: &Connection, raw: &str) -> McpBatchOutcome {
    let cleaned = raw.trim_start_matches('\u{feff}').trim();
    match serde_json::from_str::<Value>(cleaned) {
        Ok(val) => handle_jsonrpc_value(conn, val),
        Err(err) => McpBatchOutcome {
            response: Some(jsonrpc_err(
                Value::Null,
                ERR_PARSE_ERROR,
                format!("Parse error: {err}"),
            )),
            protocol_version: None,
            mutations: Vec::new(),
        },
    }
}

/// Dispatches a parsed JSON-RPC 2.0 request object or batch array.
pub fn handle_jsonrpc_value(conn: &Connection, payload: Value) -> McpBatchOutcome {
    match payload {
        Value::Object(map) => {
            let single = handle_single_request(conn, map);
            McpBatchOutcome {
                response: single.response,
                protocol_version: single.protocol_version,
                mutations: single.mutation.into_iter().collect(),
            }
        }
        Value::Array(items) => {
            if items.is_empty() {
                return McpBatchOutcome {
                    response: Some(jsonrpc_err(
                        Value::Null,
                        ERR_INVALID_REQUEST,
                        "Invalid Request: empty JSON-RPC batch",
                    )),
                    protocol_version: None,
                    mutations: Vec::new(),
                };
            }

            let mut responses = Vec::new();
            let mut mutations = Vec::new();
            let mut protocol_version = None;

            for item in items {
                match item {
                    Value::Object(map) => {
                        let single = handle_single_request(conn, map);
                        if single.protocol_version.is_some() {
                            protocol_version = single.protocol_version;
                        }
                        if let Some(m) = single.mutation {
                            mutations.push(m);
                        }
                        if let Some(r) = single.response {
                            responses.push(r);
                        }
                    }
                    _ => {
                        responses.push(jsonrpc_err(
                            Value::Null,
                            ERR_INVALID_REQUEST,
                            "Invalid Request: batch element must be a JSON object",
                        ));
                    }
                }
            }

            McpBatchOutcome {
                response: if responses.is_empty() {
                    None
                } else {
                    Some(Value::Array(responses))
                },
                protocol_version,
                mutations,
            }
        }
        _ => McpBatchOutcome {
            response: Some(jsonrpc_err(
                Value::Null,
                ERR_INVALID_REQUEST,
                "Invalid Request: payload must be a JSON object or batch array",
            )),
            protocol_version: None,
            mutations: Vec::new(),
        },
    }
}

fn handle_single_request(conn: &Connection, obj: Map<String, Value>) -> McpDispatchOutcome {
    let has_id = obj.contains_key("id");
    let id = obj.get("id").cloned().unwrap_or(Value::Null);

    if let Some(ver) = obj.get("jsonrpc") {
        if ver.as_str() != Some("2.0") {
            return McpDispatchOutcome {
                response: if has_id {
                    Some(jsonrpc_err(
                        id,
                        ERR_INVALID_REQUEST,
                        "Invalid Request: jsonrpc version must be \"2.0\"",
                    ))
                } else {
                    None
                },
                protocol_version: None,
                mutation: None,
            };
        }
    }

    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        return McpDispatchOutcome {
            response: if has_id {
                Some(jsonrpc_err(
                    id,
                    ERR_INVALID_REQUEST,
                    "Invalid Request: missing string \"method\"",
                ))
            } else {
                None
            },
            protocol_version: None,
            mutation: None,
        };
    };

    let params = obj
        .get("params")
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));

    // Handle notifications (no `id` key) cleanly with no JSON-RPC response
    if !has_id {
        return McpDispatchOutcome {
            response: None,
            protocol_version: None,
            mutation: None,
        };
    }

    match method {
        "initialize" => {
            let requested = params.get("protocolVersion").and_then(Value::as_str);
            let negotiated = negotiate_protocol_version(requested);
            let result = json!({
                "protocolVersion": negotiated,
                "capabilities": {
                    "tools": {
                        "listChanged": false
                    },
                    "resources": {
                        "subscribe": false,
                        "listChanged": true
                    }
                },
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": SERVER_VERSION
                },
                "instructions": "Orion Studio OmicWork MCP server. Call omicwork_status at the start of a bioinformatics session to initialize or inspect state and any unconsumed pendingFeedback submitted by the human in Orion Studio."
            });
            McpDispatchOutcome {
                response: Some(jsonrpc_ok(id, result)),
                protocol_version: Some(negotiated.to_string()),
                mutation: None,
            }
        }

        "notifications/initialized" => McpDispatchOutcome {
            response: Some(jsonrpc_ok(id, json!({}))),
            protocol_version: None,
            mutation: None,
        },

        "ping" => McpDispatchOutcome {
            response: Some(jsonrpc_ok(id, json!({}))),
            protocol_version: None,
            mutation: None,
        },

        "tools/list" => McpDispatchOutcome {
            response: Some(jsonrpc_ok(id, json!({ "tools": tool_definitions() }))),
            protocol_version: None,
            mutation: None,
        },

        "tools/call" => handle_tools_call(conn, id, params),

        "resources/list" => match list_mcp_resources(conn) {
            Ok(resources) => McpDispatchOutcome {
                response: Some(jsonrpc_ok(id, json!({ "resources": resources }))),
                protocol_version: None,
                mutation: None,
            },
            Err(err) => McpDispatchOutcome {
                response: Some(jsonrpc_err(
                    id,
                    ERR_INTERNAL_ERROR,
                    format!("Failed to list resources: {err}"),
                )),
                protocol_version: None,
                mutation: None,
            },
        },

        "resources/templates/list" => McpDispatchOutcome {
            response: Some(jsonrpc_ok(
                id,
                json!({
                    "resourceTemplates": [
                        {
                            "uriTemplate": "omicwork://session/{id}/overview.md",
                            "name": "OmicWork Session Overview Markdown",
                            "description": "Standalone Markdown overview report for a specific OmicWork session.",
                            "mimeType": "text/markdown"
                        }
                    ]
                }),
            )),
            protocol_version: None,
            mutation: None,
        },

        "resources/read" => handle_resources_read(conn, id, params),

        _ => McpDispatchOutcome {
            response: Some(jsonrpc_err(
                id,
                ERR_METHOD_NOT_FOUND,
                format!("Method not found: {method}"),
            )),
            protocol_version: None,
            mutation: None,
        },
    }
}

// ============================================================
// MCP Tool Definitions (7 Model-Facing Tools)
// ============================================================

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "omicwork_status",
            "title": "OmicWork Status",
            "description": "Inspect or auto-initialize the per-conversation OmicWork session in Orion Studio (zero project folder pollution). Returns a JSON status summary including any unconsumed pendingFeedback from human UI decisions or 'Needs changes' requests.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Current conversation / session ID (isolated per conversation)."
                    },
                    "workspace": {
                        "type": "string",
                        "description": "Absolute path to the top-level project workspace root (read-only reference; never polluted)."
                    },
                    "taskDir": {
                        "type": "string",
                        "description": "Optional workspace-relative task subfolder to scope file scanning inside a multi-task workspace."
                    },
                    "goalTitle": {
                        "type": "string",
                        "description": "Concise goal title for the Overview GOAL card."
                    },
                    "goalSummary": {
                        "type": "string",
                        "description": "1-2 sentence plain-language summary of the analysis goal."
                    },
                    "language": {
                        "type": "string",
                        "enum": ["zh-CN", "en-US"],
                        "description": "Preferred display language ('zh-CN' default or 'en-US')."
                    },
                    "harness": {
                        "type": "string",
                        "description": "Source harness identifier such as 'antigravity', 'codex', or 'claude'."
                    },
                    "initializeIfMissing": {
                        "type": "boolean",
                        "description": "Defaults to true: auto-initializes session when absent. Set false to inspect without creating."
                    },
                    "acknowledgeFeedbackIds": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Optional pending feedback IDs to mark as consumed/acknowledged after reading them."
                    }
                },
                "required": ["conversationId"]
            }
        },
        {
            "name": "omicwork_propose_decision",
            "title": "Propose Human Decision",
            "description": "Persist a high-impact decision fork (2-4 plain-language options with pros, cons, impact, and AI recommendation) for this session.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Current conversation / session ID."
                    },
                    "workspace": {
                        "type": "string",
                        "description": "Absolute path to the top-level workspace root."
                    },
                    "taskDir": {
                        "type": "string",
                        "description": "Optional workspace-relative task subfolder."
                    },
                    "decisionId": {
                        "type": "string",
                        "description": "Optional existing decision ID (e.g. 'D01') to update."
                    },
                    "title": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Clear human-readable decision title."
                    },
                    "background": {
                        "type": "string",
                        "minLength": 1,
                        "description": "Plain-language context explaining why human input is needed."
                    },
                    "options": {
                        "type": "array",
                        "minItems": 2,
                        "maxItems": 4,
                        "description": "Between 2 and 4 concrete alternative options.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string", "description": "Option ID such as 'A', 'B', 'C', or 'D'." },
                                "label": { "type": "string", "minLength": 1, "description": "Short plain-language label." },
                                "summary": { "type": "string", "minLength": 1, "description": "Plain-language explanation of this option." },
                                "pros": { "type": "array", "items": { "type": "string" }, "description": "Advantages of this option." },
                                "cons": { "type": "array", "items": { "type": "string" }, "description": "Trade-offs or risks." },
                                "impact": { "type": "string", "minLength": 1, "description": "Downstream scope affected if chosen." }
                            },
                            "required": ["label", "summary", "impact"]
                        }
                    },
                    "recommendedOption": {
                        "type": "string",
                        "description": "Option ID recommended by AI (e.g. 'A')."
                    },
                    "recommendationRationale": {
                        "type": "string",
                        "description": "Plain-language rationale for AI's recommendation."
                    },
                    "goalTitle": { "type": "string" },
                    "goalSummary": { "type": "string" },
                    "language": { "type": "string", "enum": ["zh-CN", "en-US"] }
                },
                "required": ["conversationId", "title", "background", "options"]
            }
        },
        {
            "name": "omicwork_submit_decision",
            "title": "Submit Human Decision",
            "description": "Record or revise a human decision choice and note. Restores green 'decided' status and cascades 'stale' along the DAG to affected downstream results and assets when the choice changed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": { "type": "string", "minLength": 1 },
                    "workspace": { "type": "string" },
                    "decisionId": { "type": "string", "minLength": 1, "description": "Decision ID such as 'D01'." },
                    "selectedOption": { "type": "string", "minLength": 1, "description": "Chosen option ID such as 'A' or 'B'." },
                    "humanNote": { "type": "string", "description": "Optional human rationale, conditions, or notes." }
                },
                "required": ["conversationId", "decisionId", "selectedOption"]
            }
        },
        {
            "name": "omicwork_register_asset",
            "title": "Register Bioinformatics Asset",
            "description": "Register one or a batch of workspace files—or existing read-only external absolute file paths—by path reference only (zero file copying) for Data / Code / Results & figures / Files tabs.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": { "type": "string", "minLength": 1 },
                    "workspace": { "type": "string" },
                    "taskDir": { "type": "string" },
                    "path": { "type": "string", "description": "Single file path to register (relative to workspace or existing external absolute path)." },
                    "category": { "type": "string", "enum": ["data", "code", "result", "file"] },
                    "role": {
                        "type": "string",
                        "enum": ["raw_data", "cleaned_data", "metadata", "matrix", "script", "notebook", "figure", "result_table", "report", "other"]
                    },
                    "description": { "type": "string", "description": "Concise 1-line plain-language description." },
                    "dependsOn": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "Upstream decision IDs (Dxx) or result IDs (Rxx)."
                    },
                    "assets": {
                        "type": "array",
                        "description": "Batch list of bioinfo files to register by path reference (zero file copying).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string", "minLength": 1 },
                                "category": { "type": "string", "enum": ["data", "code", "result", "file"] },
                                "role": {
                                    "type": "string",
                                    "enum": ["raw_data", "cleaned_data", "metadata", "matrix", "script", "notebook", "figure", "result_table", "report", "other"]
                                },
                                "description": { "type": "string" },
                                "dependsOn": { "type": "array", "items": { "type": "string" } }
                            },
                            "required": ["path"]
                        }
                    }
                },
                "required": ["conversationId"]
            }
        },
        {
            "name": "omicwork_publish_milestone",
            "title": "Publish Result / Milestone Explanation",
            "description": "Create or refresh a 4-section plain-language result card in Results & figures linked to upstream decisions and path-referenced figures/tables (zero file copying), marking the result valid.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": { "type": "string", "minLength": 1 },
                    "workspace": { "type": "string" },
                    "taskDir": { "type": "string" },
                    "milestoneId": { "type": "string", "description": "Optional existing result ID (e.g. 'R01' or 'M01') to refresh." },
                    "title": { "type": "string", "minLength": 1 },
                    "summary": { "type": "string", "minLength": 1 },
                    "dependsOn": { "type": "array", "items": { "type": "string" } },
                    "questionAnswered": { "type": "string", "minLength": 1, "description": "Section 1: What question this step answered." },
                    "decisionsFollowed": { "type": "string", "description": "Section 2: Which upstream decisions were followed (auto-filled from dependsOn if omitted)." },
                    "findingsAndEvidence": { "type": "string", "minLength": 1, "description": "Section 3: Plain-language findings and evidence interpretation." },
                    "nextAttention": { "type": "string", "minLength": 1, "description": "Section 4: What needs human attention next." },
                    "evidences": {
                        "type": "array",
                        "description": "Path-referenced figures/tables/reports (auto-registered as result assets; zero copying).",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string", "minLength": 1 },
                                "label": { "type": "string" },
                                "description": { "type": "string" },
                                "category": { "type": "string", "enum": ["data", "code", "result", "file"] },
                                "role": {
                                    "type": "string",
                                    "enum": ["raw_data", "cleaned_data", "metadata", "matrix", "script", "notebook", "figure", "result_table", "report", "other"]
                                }
                            },
                            "required": ["path"]
                        }
                    },
                    "goalTitle": { "type": "string" },
                    "goalSummary": { "type": "string" },
                    "language": { "type": "string", "enum": ["zh-CN", "en-US"] }
                },
                "required": ["conversationId", "title", "summary", "questionAnswered", "findingsAndEvidence", "nextAttention"]
            }
        },
        {
            "name": "omicwork_add_note",
            "title": "Add Analysis Note",
            "description": "Record a concise biological observation, caveat, or open question in this session's Notes tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "conversationId": { "type": "string", "minLength": 1 },
                    "workspace": { "type": "string" },
                    "title": { "type": "string" },
                    "content": { "type": "string", "minLength": 1 },
                    "tags": { "type": "array", "items": { "type": "string" } },
                    "author": { "type": "string", "enum": ["ai", "human"] }
                },
                "required": ["conversationId", "content"]
            }
        },
        {
            "name": "omicwork_list_projects",
            "title": "List OmicWork Projects",
            "description": "List all OmicWork projects and optionally their recent sessions stored in Orion Studio.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "includeSessions": {
                        "type": "boolean",
                        "description": "Whether to include session summaries under each project (defaults to true)."
                    },
                    "limitPerProject": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional maximum number of recent sessions returned per project."
                    }
                }
            }
        }
    ])
}

// ============================================================
// Tool Call Dispatcher
// ============================================================

fn merge_meta_conversation_id(params: &Value, raw_args: Value) -> Value {
    let meta_conv = params
        .get("_meta")
        .and_then(|m| m.get("conversationId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let mut obj = match raw_args {
        Value::Object(m) => m,
        _ => Map::new(),
    };

    let has_conv = obj
        .get("conversationId")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    if !has_conv {
        if let Some(conv) = meta_conv {
            obj.insert("conversationId".to_string(), Value::String(conv.to_string()));
        }
    }

    Value::Object(obj)
}

fn tool_error_result(message: impl Into<String>) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": message.into()
            }
        ],
        "isError": true
    })
}

fn truncate_text_safely(text: String) -> String {
    if text.len() <= MAX_TOOL_TEXT_BYTES {
        return text;
    }
    let mut end = MAX_TOOL_TEXT_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...(truncated)", &text[..end])
}

fn make_tool_ok(text: String, structured: Value) -> Value {
    json!({
        "content": [
            {
                "type": "text",
                "text": truncate_text_safely(text)
            }
        ],
        "structuredContent": structured,
        "isError": false
    })
}

fn unconsumed_feedback(detail: &OmicWorkSessionDetail) -> Vec<&PendingFeedbackItem> {
    detail
        .pending_feedback
        .iter()
        .filter(|f| f.consumed_at.as_deref().map(str::trim).unwrap_or("").is_empty())
        .collect()
}

fn build_human_summary_text(detail: &OmicWorkSessionDetail) -> String {
    let c = &detail.counts;
    let mut lines = vec![
        format!(
            "OmicWork [conversation: {}] (project: {})",
            detail.id, detail.project_name
        ),
        format!(
            "Goal: {}{}",
            if detail.goal.title.trim().is_empty() {
                "(not set)"
            } else {
                detail.goal.title.trim()
            },
            if detail.goal.summary.trim().is_empty() {
                String::new()
            } else {
                format!(" — {}", detail.goal.summary.trim())
            }
        ),
        format!(
            "Decisions: {} decided / {} pending / {} needs_changes | Results: {} valid / {} stale | Assets: {} data, {} code, {} results, {} other | Notes: {} | Unconsumed feedback: {}",
            c.decided_decisions,
            c.pending_decisions,
            c.needs_changes_decisions,
            c.valid_results,
            c.stale_results,
            c.data_assets,
            c.code_assets,
            c.result_assets,
            c.other_files,
            c.total_notes,
            c.pending_feedback
        ),
    ];

    if !detail.pending_decision_ids.is_empty() {
        lines.push(format!(
            "Pending decisions: {}",
            detail.pending_decision_ids.join(", ")
        ));
    }
    if !detail.needs_changes_decision_ids.is_empty() {
        lines.push(format!(
            "Needs changes: {}",
            detail.needs_changes_decision_ids.join(", ")
        ));
    }
    if !detail.stale_result_ids.is_empty() {
        lines.push(format!("Stale results: {}", detail.stale_result_ids.join(", ")));
    }
    lines.join("\n")
}

fn build_status_json_payload(detail: &OmicWorkSessionDetail) -> Value {
    let unconsumed = unconsumed_feedback(detail);
    let decisions_brief: Vec<Value> = detail
        .decisions
        .iter()
        .map(|d| {
            json!({
                "id": d.id,
                "title": d.title,
                "status": d.status,
                "selectedOption": d.selected_option,
                "recommendedOption": d.recommended_option,
                "humanNote": d.human_note,
                "changeRequest": d.change_request,
            })
        })
        .collect();
    let results_brief: Vec<Value> = detail
        .results
        .iter()
        .map(|r| {
            json!({
                "id": r.id,
                "title": r.title,
                "status": r.status,
                "dependsOn": r.depends_on,
                "summary": r.summary,
            })
        })
        .collect();

    json!({
        "active": true,
        "conversationId": detail.id,
        "projectId": detail.project_id,
        "projectName": detail.project_name,
        "workspace": detail.workspace,
        "taskDir": detail.task_dir,
        "language": detail.language,
        "sourceHarness": detail.source_harness,
        "goal": detail.goal,
        "counts": detail.counts,
        "pendingDecisionIds": detail.pending_decision_ids,
        "needsChangesDecisionIds": detail.needs_changes_decision_ids,
        "staleResultIds": detail.stale_result_ids,
        "staleAssetIds": detail.stale_asset_ids,
        "pendingFeedback": unconsumed,
        "allFeedbackCount": detail.pending_feedback.len(),
        "decisions": decisions_brief,
        "results": results_brief,
        "summary": build_human_summary_text(detail),
    })
}

fn handle_tools_call(conn: &Connection, id: Value, params: Value) -> McpDispatchOutcome {
    let Some(name) = params.get("name").and_then(Value::as_str) else {
        return McpDispatchOutcome {
            response: Some(jsonrpc_err(
                id,
                ERR_INVALID_PARAMS,
                "Invalid params: missing tool \"name\"",
            )),
            protocol_version: None,
            mutation: None,
        };
    };

    let raw_args = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| Value::Object(Map::new()));
    let args_val = merge_meta_conversation_id(&params, raw_args);

    match name {
        "omicwork_status" => {
            let input: StatusInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!("Invalid arguments for omicwork_status: {err}")),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };
            if input.conversation_id.trim().is_empty() {
                return McpDispatchOutcome {
                    response: Some(jsonrpc_ok(
                        id,
                        tool_error_result("Invalid arguments: conversationId must not be empty"),
                    )),
                    protocol_version: None,
                    mutation: None,
                };
            }

            let conv_id = input.conversation_id.clone();

            match omicwork_core::status_upsert_opt(conn, input) {
                Ok(Some(detail)) => {
                    let payload = build_status_json_payload(&detail);
                    let text = serde_json::to_string_pretty(&payload)
                        .unwrap_or_else(|_| build_human_summary_text(&detail));
                    let mutation = Some(McpMutationInfo {
                        project_id: Some(detail.project_id.clone()),
                        session_id: Some(detail.id.clone()),
                        reason: "status".to_string(),
                    });
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, payload))),
                        protocol_version: None,
                        mutation,
                    }
                }
                Ok(None) => {
                    let payload = json!({
                        "active": false,
                        "conversationId": conv_id,
                        "pendingFeedback": [],
                        "message": format!("No OmicWork session initialized for conversation \"{conv_id}\".")
                    });
                    let text = serde_json::to_string_pretty(&payload).unwrap_or_default();
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, payload))),
                        protocol_version: None,
                        mutation: None,
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_propose_decision" => {
            let input: ProposeDecisionInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!(
                                "Invalid arguments for omicwork_propose_decision: {err}"
                            )),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };

            match omicwork_core::propose_decision(conn, input) {
                Ok((detail, decision)) => {
                    let option_summary = decision
                        .options
                        .iter()
                        .map(|o| {
                            let rec = if decision.recommended_option.as_deref() == Some(o.id.as_str()) {
                                " [AI 推荐]"
                            } else {
                                ""
                            };
                            format!("{}. {}{}", o.id, o.label, rec)
                        })
                        .collect::<Vec<_>>()
                        .join(" | ");
                    let text = format!(
                        "已记录待拍板分岔 {}: {}\n备选方案: {}\n请先与人类逐项确认（或在 Orion Studio OmicWork 面板拍板），确认后调用 omicwork_submit_decision 落盘。",
                        decision.id, decision.title, option_summary
                    );
                    let structured = json!({
                        "conversationId": detail.id,
                        "projectId": detail.project_id,
                        "decision": decision,
                        "counts": detail.counts,
                        "pendingFeedback": unconsumed_feedback(&detail),
                    });
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, structured))),
                        protocol_version: None,
                        mutation: Some(McpMutationInfo {
                            project_id: Some(detail.project_id),
                            session_id: Some(detail.id),
                            reason: "propose_decision".to_string(),
                        }),
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_submit_decision" => {
            let input: SubmitDecisionInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!(
                                "Invalid arguments for omicwork_submit_decision: {err}"
                            )),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };

            match omicwork_core::submit_decision(conn, input, "tool") {
                Ok((detail, decision, newly_stale_results, newly_stale_assets)) => {
                    let chosen_label = decision
                        .options
                        .iter()
                        .find(|o| decision.selected_option.as_deref() == Some(o.id.as_str()))
                        .map(|o| format!("{} ({})", o.id, o.label))
                        .unwrap_or_else(|| decision.selected_option.clone().unwrap_or_default());

                    let mut lines = vec![format!(
                        "已落盘决策 {} ({}) -> {}",
                        decision.id, decision.title, chosen_label
                    )];
                    if !decision.human_note.trim().is_empty() {
                        lines.push(format!("批注: {}", decision.human_note.trim()));
                    }
                    if !newly_stale_results.is_empty() {
                        lines.push(format!(
                            "下游受影响结果已自动标为 stale: {}",
                            newly_stale_results.join(", ")
                        ));
                    }
                    if !newly_stale_assets.is_empty() {
                        lines.push(format!(
                            "下游受影响产出文件已自动标为 stale: {}",
                            newly_stale_assets.join(", ")
                        ));
                    }

                    let structured = json!({
                        "conversationId": detail.id,
                        "projectId": detail.project_id,
                        "decision": decision,
                        "newlyStaleResults": newly_stale_results,
                        "newlyStaleAssets": newly_stale_assets,
                        "counts": detail.counts,
                        "pendingFeedback": unconsumed_feedback(&detail),
                    });

                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(lines.join("\n"), structured))),
                        protocol_version: None,
                        mutation: Some(McpMutationInfo {
                            project_id: Some(detail.project_id),
                            session_id: Some(detail.id),
                            reason: "submit_decision".to_string(),
                        }),
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_register_asset" => {
            let input: RegisterAssetInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!(
                                "Invalid arguments for omicwork_register_asset: {err}"
                            )),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };

            match omicwork_core::register_assets(conn, input) {
                Ok((detail, assets)) => {
                    let list = assets
                        .iter()
                        .map(|a| format!("{} [{}/{}] {}", a.id, a.category, a.role, a.path))
                        .collect::<Vec<_>>()
                        .join("\n");
                    let text = format!(
                        "已登记 {} 个文件引用（零文件复制）：\n{}",
                        assets.len(),
                        list
                    );
                    let structured = json!({
                        "conversationId": detail.id,
                        "projectId": detail.project_id,
                        "assets": assets,
                        "counts": detail.counts,
                    });
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, structured))),
                        protocol_version: None,
                        mutation: Some(McpMutationInfo {
                            project_id: Some(detail.project_id),
                            session_id: Some(detail.id),
                            reason: "register_asset".to_string(),
                        }),
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_publish_milestone" => {
            let input: PublishMilestoneInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!(
                                "Invalid arguments for omicwork_publish_milestone: {err}"
                            )),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };

            match omicwork_core::publish_milestone(conn, input) {
                Ok((detail, result)) => {
                    let deps = if result.depends_on.is_empty() {
                        "无".to_string()
                    } else {
                        result.depends_on.join(", ")
                    };
                    let text = format!(
                        "已发布阶段结论 {}: {} (status: {})\n上游依赖: {}\n关联图表/表格数: {}",
                        result.id,
                        result.title,
                        result.status,
                        deps,
                        result.evidences.len()
                    );
                    let structured = json!({
                        "conversationId": detail.id,
                        "projectId": detail.project_id,
                        "result": result,
                        "counts": detail.counts,
                        "pendingFeedback": unconsumed_feedback(&detail),
                    });
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, structured))),
                        protocol_version: None,
                        mutation: Some(McpMutationInfo {
                            project_id: Some(detail.project_id),
                            session_id: Some(detail.id),
                            reason: "publish_milestone".to_string(),
                        }),
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_add_note" => {
            let mut input: SaveNoteInput = match serde_json::from_value(args_val) {
                Ok(v) => v,
                Err(err) => {
                    return McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            tool_error_result(format!(
                                "Invalid arguments for omicwork_add_note: {err}"
                            )),
                        )),
                        protocol_version: None,
                        mutation: None,
                    };
                }
            };
            if input.author.as_deref().map(str::trim).unwrap_or("").is_empty() {
                input.author = Some("ai".to_string());
            }
            input.delete = Some(false);
            if input.content.as_deref().map(str::trim).unwrap_or("").is_empty() {
                return McpDispatchOutcome {
                    response: Some(jsonrpc_ok(
                        id,
                        tool_error_result("Invalid arguments: content must not be empty"),
                    )),
                    protocol_version: None,
                    mutation: None,
                };
            }

            match omicwork_core::save_note(conn, input) {
                Ok((detail, note)) => {
                    let note_id = note.as_ref().map(|n| n.id.as_str()).unwrap_or("");
                    let note_title = note
                        .as_ref()
                        .map(|n| n.title.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .map(|t| format!(": {t}"))
                        .unwrap_or_default();
                    let text = format!("已添加笔记 {note_id}{note_title}");
                    let structured = json!({
                        "conversationId": detail.id,
                        "projectId": detail.project_id,
                        "note": note,
                        "counts": detail.counts,
                    });
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, structured))),
                        protocol_version: None,
                        mutation: Some(McpMutationInfo {
                            project_id: Some(detail.project_id),
                            session_id: Some(detail.id),
                            reason: "add_note".to_string(),
                        }),
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        "omicwork_list_projects" => {
            let include_sessions = args_val
                .get("includeSessions")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let limit_per_project = args_val
                .get("limitPerProject")
                .and_then(Value::as_u64)
                .map(|n| n as usize);

            match omicwork_core::list_projects(conn, include_sessions, limit_per_project) {
                Ok(projects) => {
                    let structured = json!({
                        "projects": projects,
                        "projectCount": projects.len(),
                    });
                    let text = serde_json::to_string_pretty(&structured).unwrap_or_default();
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(id, make_tool_ok(text, structured))),
                        protocol_version: None,
                        mutation: None,
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_ok(id, tool_error_result(err.to_string()))),
                    protocol_version: None,
                    mutation: None,
                },
            }
        }

        unknown => McpDispatchOutcome {
            response: Some(jsonrpc_err(
                id,
                ERR_INVALID_PARAMS,
                format!("Unknown tool: {unknown}"),
            )),
            protocol_version: None,
            mutation: None,
        },
    }
}

// ============================================================
// MCP Resources (`omicwork://projects`, `omicwork://session/{id}/overview.md`)
// ============================================================

fn list_mcp_resources(conn: &Connection) -> anyhow::Result<Vec<Value>> {
    let mut resources = vec![json!({
        "uri": "omicwork://projects",
        "name": "OmicWork Projects",
        "description": "JSON list of all OmicWork projects and sessions stored in Orion Studio.",
        "mimeType": "application/json"
    })];

    let projects = omicwork_core::list_projects(conn, true, Some(20))?;
    for proj in projects {
        for sess in proj.sessions {
            let encoded_id = urlencoding::encode(&sess.id);
            let label = if !sess.title.trim().is_empty() {
                sess.title.trim().to_string()
            } else if !sess.goal_title.trim().is_empty() {
                sess.goal_title.trim().to_string()
            } else {
                sess.id.clone()
            };
            resources.push(json!({
                "uri": format!("omicwork://session/{encoded_id}/overview.md"),
                "name": format!("{} / {}", proj.name, label),
                "description": format!("Standalone Markdown overview for OmicWork session {}", sess.id),
                "mimeType": "text/markdown"
            }));
        }
    }

    Ok(resources)
}

fn handle_resources_read(conn: &Connection, id: Value, params: Value) -> McpDispatchOutcome {
    let Some(uri) = params.get("uri").and_then(Value::as_str).map(str::trim) else {
        return McpDispatchOutcome {
            response: Some(jsonrpc_err(
                id,
                ERR_INVALID_PARAMS,
                "Invalid params: missing resource \"uri\"",
            )),
            protocol_version: None,
            mutation: None,
        };
    };

    if uri == "omicwork://projects" {
        return match omicwork_core::list_projects(conn, true, None) {
            Ok(projects) => {
                let text = serde_json::to_string_pretty(&projects).unwrap_or_else(|_| "[]".into());
                McpDispatchOutcome {
                    response: Some(jsonrpc_ok(
                        id,
                        json!({
                            "contents": [
                                {
                                    "uri": uri,
                                    "mimeType": "application/json",
                                    "text": text
                                }
                            ]
                        }),
                    )),
                    protocol_version: None,
                    mutation: None,
                }
            }
            Err(err) => McpDispatchOutcome {
                response: Some(jsonrpc_err(
                    id,
                    ERR_INTERNAL_ERROR,
                    format!("Failed to read projects resource: {err}"),
                )),
                protocol_version: None,
                mutation: None,
            },
        };
    }

    if let Some(rest) = uri.strip_prefix("omicwork://session/") {
        if let Some(raw_session_id) = rest.strip_suffix("/overview.md") {
            let decoded_id = urlencoding::decode(raw_session_id)
                .map(|c| c.into_owned())
                .unwrap_or_else(|_| raw_session_id.to_string());
            if decoded_id.trim().is_empty() {
                return McpDispatchOutcome {
                    response: Some(jsonrpc_err(
                        id,
                        ERR_INVALID_PARAMS,
                        "Invalid resource URI: empty session id",
                    )),
                    protocol_version: None,
                    mutation: None,
                };
            }
            return match omicwork_core::get_session_detail(conn, &decoded_id) {
                Ok(detail) => {
                    let md = omicwork_core::export_session_markdown(&detail);
                    McpDispatchOutcome {
                        response: Some(jsonrpc_ok(
                            id,
                            json!({
                                "contents": [
                                    {
                                        "uri": uri,
                                        "mimeType": "text/markdown",
                                        "text": md
                                    }
                                ]
                            }),
                        )),
                        protocol_version: None,
                        mutation: None,
                    }
                }
                Err(err) => McpDispatchOutcome {
                    response: Some(jsonrpc_err(
                        id,
                        ERR_RESOURCE_NOT_FOUND,
                        format!("Session resource not found: {err}"),
                    )),
                    protocol_version: None,
                    mutation: None,
                },
            };
        }
    }

    McpDispatchOutcome {
        response: Some(jsonrpc_err(
            id,
            ERR_RESOURCE_NOT_FOUND,
            format!("Unknown resource URI: {uri}"),
        )),
        protocol_version: None,
        mutation: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn setup_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        db::init_db(&conn).unwrap();
        conn
    }

    #[test]
    fn test_protocol_negotiation_and_initialize() {
        let conn = setup_db();

        for ver in ["2025-03-26", "2025-06-18", "2024-11-05"] {
            let out = handle_jsonrpc_value(
                &conn,
                json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": { "protocolVersion": ver }
                }),
            );
            let resp = out.response.unwrap();
            assert_eq!(resp["result"]["protocolVersion"], ver);
            assert_eq!(resp["result"]["serverInfo"]["name"], "orion-studio-omicwork");
            assert_eq!(resp["result"]["serverInfo"]["version"], "1.8.4");
            assert_eq!(
                resp["result"]["serverInfo"]["version"],
                env!("CARGO_PKG_VERSION")
            );
            assert_eq!(out.protocol_version.as_deref(), Some(ver));
        }

        // Unsupported version falls back to 2025-03-26
        let fallback = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "initialize",
                "params": { "protocolVersion": "1999-01-01" }
            }),
        );
        assert_eq!(
            fallback.response.unwrap()["result"]["protocolVersion"],
            "2025-03-26"
        );
    }

    #[test]
    fn test_tools_list_exposes_exact_seven_tools() {
        let conn = setup_db();
        let out = handle_jsonrpc_value(
            &conn,
            json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/list" }),
        );
        let resp = out.response.unwrap();
        let tools = resp["result"]["tools"].as_array().unwrap();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert_eq!(
            names,
            vec![
                "omicwork_status",
                "omicwork_propose_decision",
                "omicwork_submit_decision",
                "omicwork_register_asset",
                "omicwork_publish_milestone",
                "omicwork_add_note",
                "omicwork_list_projects",
            ]
        );
    }

    #[test]
    fn test_full_mcp_workflow_resources_and_stale_cascade() {
        let conn = setup_db();
        let tmp = std::env::temp_dir().join(format!(
            "orion_mcp_test_{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(tmp.join("subA")).unwrap();
        std::fs::write(tmp.join("subA").join("qc.R"), "# qc script\n").unwrap();
        std::fs::write(tmp.join("subA").join("volcano.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        let ws = tmp.to_string_lossy().into_owned();

        // 1. omicwork_status
        let status_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_status",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "workspace": ws,
                        "taskDir": "subA",
                        "goalTitle": "Bulk RNA-seq QC",
                        "goalSummary": "Compare filtering thresholds",
                        "harness": "antigravity"
                    }
                }
            }),
        );
        assert_eq!(status_out.mutations.len(), 1);
        let status_resp = status_out.response.unwrap();
        assert_eq!(status_resp["result"]["isError"], false);
        assert!(status_resp["result"]["structuredContent"]["pendingFeedback"].is_array());

        // 2. omicwork_propose_decision
        let prop_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_propose_decision",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "title": "Gene filtering cutoff",
                        "background": "Low-count genes inflate variance.",
                        "options": [
                            { "id": "A", "label": "CPM >= 1", "summary": "Standard cutoff", "pros": ["Clean"], "cons": ["Drops rare"], "impact": "DE gene set" },
                            { "id": "B", "label": "Counts >= 10", "summary": "Conservative cutoff", "pros": ["Fast"], "cons": ["Size bias"], "impact": "DE gene set" }
                        ],
                        "recommendedOption": "A",
                        "recommendationRationale": "Library size normalized."
                    }
                }
            }),
        );
        assert_eq!(prop_out.mutations.len(), 1);
        let d_id = prop_out.response.unwrap()["result"]["structuredContent"]["decision"]["id"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(d_id, "D01");

        // 3. omicwork_submit_decision (initial A)
        let sub_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_submit_decision",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "decisionId": "D01",
                        "selectedOption": "A",
                        "humanNote": "Use CPM >= 1"
                    }
                }
            }),
        );
        assert_eq!(sub_out.response.unwrap()["result"]["isError"], false);

        // 4. omicwork_register_asset & omicwork_publish_milestone
        let reg_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_register_asset",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "path": "subA/qc.R",
                        "category": "code",
                        "role": "script",
                        "description": "QC script",
                        "dependsOn": ["D01"]
                    }
                }
            }),
        );
        assert_eq!(reg_out.response.unwrap()["result"]["isError"], false);

        let ms_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_publish_milestone",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "title": "QC Completed",
                        "summary": "All samples passed QC.",
                        "dependsOn": ["D01"],
                        "questionAnswered": "Are libraries clean?",
                        "findingsAndEvidence": "Volcano plot looks balanced.",
                        "nextAttention": "Proceed to DESeq2.",
                        "evidences": [{ "path": "subA/volcano.png", "label": "Volcano" }]
                    }
                }
            }),
        );
        assert_eq!(ms_out.response.unwrap()["result"]["isError"], false);

        // 5. Revise D01 to B -> verify stale cascade
        let rev_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_submit_decision",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "decisionId": "D01",
                        "selectedOption": "B"
                    }
                }
            }),
        );
        let rev_resp = rev_out.response.unwrap();
        let stale_results = rev_resp["result"]["structuredContent"]["newlyStaleResults"]
            .as_array()
            .unwrap();
        assert!(!stale_results.is_empty(), "expected R01 stale after D01 change");

        // 6. omicwork_add_note & omicwork_list_projects
        let note_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 7,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_add_note",
                    "arguments": {
                        "conversationId": "conv-mcp-1",
                        "title": "Batch effect check",
                        "content": "PCA shows donor clustering.",
                        "tags": ["qc", "pca"]
                    }
                }
            }),
        );
        assert_eq!(note_out.response.unwrap()["result"]["isError"], false);

        let list_out = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 8,
                "method": "tools/call",
                "params": {
                    "name": "omicwork_list_projects",
                    "arguments": { "includeSessions": true }
                }
            }),
        );
        assert!(list_out.mutations.is_empty());
        let list_resp = list_out.response.unwrap();
        assert_eq!(list_resp["result"]["structuredContent"]["projectCount"], 1);

        // 7. resources/list & resources/read
        let res_list = handle_jsonrpc_value(
            &conn,
            json!({ "jsonrpc": "2.0", "id": 9, "method": "resources/list" }),
        )
        .response
        .unwrap();
        let resources = res_list["result"]["resources"].as_array().unwrap();
        assert!(resources.iter().any(|r| r["uri"] == "omicwork://projects"));
        assert!(resources
            .iter()
            .any(|r| r["uri"] == "omicwork://session/conv-mcp-1/overview.md"));

        let res_read_proj = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "resources/read",
                "params": { "uri": "omicwork://projects" }
            }),
        )
        .response
        .unwrap();
        assert!(res_read_proj["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("conv-mcp-1"));

        let res_read_md = handle_jsonrpc_value(
            &conn,
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "resources/read",
                "params": { "uri": "omicwork://session/conv-mcp-1/overview.md" }
            }),
        )
        .response
        .unwrap();
        let md_text = res_read_md["result"]["contents"][0]["text"]
            .as_str()
            .unwrap();
        assert!(md_text.contains("Bulk RNA-seq QC"));
        assert!(md_text.contains("Gene filtering cutoff"));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
