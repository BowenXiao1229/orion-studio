use serde::{Deserialize, Serialize};

// ============================================================
// Constants
// ============================================================

/// 2 MiB inline image preview cap (desktop IPC can handle larger crisp figures than 600 KiB MCP Apps).
pub const MAX_INLINE_IMAGE_BYTES: u64 = 2 * 1024 * 1024;
/// 512 KiB UTF-8 text / code preview cap.
pub const MAX_INLINE_TEXT_BYTES: usize = 512 * 1024;
/// Maximum rows per page for CSV/TSV table previews.
pub const MAX_TABLE_PAGE_SIZE: usize = 50;
/// Maximum directory recursion depth when scanning a scoped workspace directory.
pub const MAX_SCAN_DEPTH: usize = 5;
/// Maximum number of files collected in a single workspace scan.
pub const MAX_SCAN_FILES: usize = 200;
/// Maximum raw bytes read from a table file for RFC-4180 pagination.
pub const MAX_TABLE_PARSE_BYTES: usize = 16 * 1024 * 1024;

pub const FALLBACK_PROJECT_NAME: &str = "General / 未指定目录";

fn default_decision_status() -> String {
    "pending_human".to_string()
}

fn default_artifact_status() -> String {
    "valid".to_string()
}

fn default_asset_source() -> String {
    "agent".to_string()
}

fn default_preview_kind() -> String {
    "other".to_string()
}

fn default_note_author() -> String {
    "human".to_string()
}

fn default_revision_source() -> String {
    "tool".to_string()
}

// ============================================================
// Core Domain Models (all camelCase for Tauri IPC & MCP JSON)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkProject {
    pub id: String,
    pub name: String,
    pub workspace_path: String,
    pub pinned: bool,
    pub collapsed: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub sessions: Vec<OmicWorkSessionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkSessionSummary {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub goal_title: String,
    pub task_dir: Option<String>,
    pub source_harness: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    pub updated_at: String,
    pub created_at: String,
    pub pending_decisions: usize,
    pub needs_changes_decisions: usize,
    pub stale_results: usize,
    pub pending_feedback_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkGoal {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub pros: Vec<String>,
    #[serde(default)]
    pub cons: Vec<String>,
    #[serde(default)]
    pub impact: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRevision {
    #[serde(default)]
    pub previous_option: Option<String>,
    #[serde(default)]
    pub new_option: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    pub changed_at: String,
    #[serde(default = "default_revision_source")]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DecisionNode {
    pub id: String,
    #[serde(default)]
    pub slug: String,
    pub title: String,
    #[serde(default)]
    pub background: String,
    /// `"pending_human"` | `"decided"` | `"needs_changes"`
    #[serde(default = "default_decision_status")]
    pub status: String,
    #[serde(default)]
    pub options: Vec<DecisionOption>,
    #[serde(default)]
    pub recommended_option: Option<String>,
    #[serde(default)]
    pub recommendation_rationale: String,
    #[serde(default)]
    pub selected_option: Option<String>,
    #[serde(default)]
    pub human_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_request: Option<String>,
    #[serde(default)]
    pub change_requested_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub decided_at: Option<String>,
    #[serde(default)]
    pub revisions: Vec<DecisionRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StaleReason {
    pub decision_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_title: Option<String>,
    #[serde(default)]
    pub previous_option: Option<String>,
    #[serde(default)]
    pub new_option: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
    #[serde(default)]
    pub via_path: Vec<String>,
    #[serde(default)]
    pub reason: String,
    pub marked_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BioAssetItem {
    pub id: String,
    /// `"data"` | `"code"` | `"result"` | `"file"`
    pub category: String,
    pub role: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub file_uri: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    /// `"valid"` | `"stale"`
    #[serde(default = "default_artifact_status")]
    pub status: String,
    #[serde(default)]
    pub stale_reasons: Vec<StaleReason>,
    /// `"agent"` | `"scan"`
    #[serde(default = "default_asset_source")]
    pub source: String,
    #[serde(default)]
    pub external: bool,
    #[serde(default)]
    pub extension: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default = "default_preview_kind")]
    pub preview_kind: String,
    #[serde(default)]
    pub exists: bool,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResultSections {
    #[serde(default)]
    pub question_answered: String,
    #[serde(default)]
    pub decisions_followed: String,
    #[serde(default)]
    pub findings_and_evidence: String,
    #[serde(default)]
    pub next_attention: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResultEvidenceRef {
    pub asset_id: String,
    pub path: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub category: String,
    pub role: String,
    pub preview_kind: String,
    #[serde(default)]
    pub file_uri: String,
    #[serde(default)]
    pub external: bool,
    #[serde(default)]
    pub exists: bool,
    #[serde(default)]
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResultItem {
    pub id: String,
    #[serde(default)]
    pub slug: String,
    pub title: String,
    /// `"valid"` | `"stale"`
    #[serde(default = "default_artifact_status")]
    pub status: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub sections: ResultSections,
    #[serde(default)]
    pub asset_ids: Vec<String>,
    #[serde(default)]
    pub evidences: Vec<ResultEvidenceRef>,
    #[serde(default)]
    pub stale_reasons: Vec<StaleReason>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NoteItem {
    pub id: String,
    /// `"human"` | `"ai"`
    #[serde(default = "default_note_author")]
    pub author: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingFeedbackItem {
    pub id: String,
    /// `"decision_submitted"` | `"needs_changes"` | `"note_added"` | `"goal_updated"`
    pub kind: String,
    pub target_id: String,
    pub summary: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub stale_result_ids: Vec<String>,
    #[serde(default)]
    pub stale_asset_ids: Vec<String>,
    pub created_at: String,
    #[serde(default)]
    pub consumed_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkCounts {
    pub total_decisions: usize,
    pub pending_decisions: usize,
    pub decided_decisions: usize,
    pub needs_changes_decisions: usize,
    pub total_results: usize,
    pub valid_results: usize,
    pub stale_results: usize,
    pub data_assets: usize,
    pub code_assets: usize,
    pub result_assets: usize,
    pub other_files: usize,
    pub total_files: usize,
    pub total_notes: usize,
    pub pending_feedback: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkSessionDetail {
    pub id: String,
    pub project_id: String,
    pub project_name: String,
    pub title: String,
    pub workspace: Option<String>,
    pub task_dir: Option<String>,
    pub scan_scope_label: Option<String>,
    pub scanned_scope_dirs: Vec<String>,
    pub available_sub_dirs: Vec<String>,
    pub language: String,
    pub source_harness: String,
    pub goal: OmicWorkGoal,
    pub decisions: Vec<DecisionNode>,
    pub results: Vec<ResultItem>,
    pub assets: Vec<BioAssetItem>,
    pub notes: Vec<NoteItem>,
    pub pending_feedback: Vec<PendingFeedbackItem>,
    pub counts: OmicWorkCounts,
    pub pending_decision_ids: Vec<String>,
    pub needs_changes_decision_ids: Vec<String>,
    pub stale_result_ids: Vec<String>,
    pub stale_asset_ids: Vec<String>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub last_mcp_activity_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDeleteFileCandidate {
    pub asset_id: String,
    pub path: String,
    pub abs_path: String,
    pub size_bytes: u64,
    pub category: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDeleteSkippedFile {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDeleteFilesPreview {
    pub session_id: String,
    pub session_title: String,
    pub workspace: Option<String>,
    pub deletable_files: Vec<OmicWorkDeleteFileCandidate>,
    pub total_deletable_count: usize,
    pub total_deletable_bytes: u64,
    pub skipped_shared_count: usize,
    pub skipped_external_count: usize,
    pub skipped_missing_count: usize,
    pub skipped_unsafe_count: usize,
    pub skipped_files: Vec<OmicWorkDeleteSkippedFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OmicWorkDeleteSessionResult {
    pub session_id: String,
    pub delete_files: bool,
    pub deleted_file_count: usize,
    pub deleted_bytes: u64,
    pub removed_empty_dirs: usize,
    pub skipped_files: Vec<OmicWorkDeleteSkippedFile>,
    pub failed_files: Vec<OmicWorkDeleteSkippedFile>,
}

// ============================================================
// Scanner, Preview & Harness Config DTOs
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScanWorkspaceSummary {
    pub scanned_count: usize,
    pub added_count: usize,
    pub updated_count: usize,
    pub pruned_count: usize,
    pub truncated: bool,
    pub scan_scope_label: String,
    pub scanned_scope_dirs: Vec<String>,
    pub root_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanWorkspaceOutcome {
    pub session: OmicWorkSessionDetail,
    pub scan_summary: ScanWorkspaceSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearScannedOutcome {
    pub session: OmicWorkSessionDetail,
    pub cleared_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilePreviewResult {
    pub session_id: String,
    pub workspace: Option<String>,
    pub path: String,
    pub abs_path: String,
    pub name: String,
    pub file_uri: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub mime_type: String,
    pub size_bytes: u64,
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_uri: Option<String>,
    #[serde(default)]
    pub too_large_for_inline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TablePreviewResult {
    pub session_id: String,
    pub workspace: Option<String>,
    pub path: String,
    pub abs_path: String,
    pub name: String,
    pub file_uri: String,
    pub delimiter: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub page: usize,
    pub page_size: usize,
    pub total_rows: usize,
    pub total_pages: usize,
    pub start_row: usize,
    pub end_row: usize,
    pub has_prev: bool,
    pub has_next: bool,
    #[serde(default)]
    pub truncated_columns: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct McpConfigExport {
    pub harness: String,
    pub transport: String,
    pub config_path: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessItemStatus {
    pub harness: String,
    pub display_name: String,
    pub config_path: String,
    pub config_exists: bool,
    pub configured: bool,
    pub configured_transport: Option<String>,
    pub configured_target: Option<String>,
    pub skill_path: String,
    pub skill_installed: bool,
    pub stdio_snippet: String,
    pub http_snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HarnessConfigStatus {
    pub stdio_binary_path: String,
    pub stdio_binary_exists: bool,
    pub http_url: String,
    pub http_port: u16,
    pub http_enabled: bool,
    pub antigravity: HarnessItemStatus,
    pub codex: HarnessItemStatus,
    pub claude: HarnessItemStatus,
    pub exports: Vec<McpConfigExport>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallHarnessResult {
    pub ok: bool,
    pub message: String,
    pub config_path: String,
    pub skill_path: Option<String>,
}

// ============================================================
// Operation Input DTOs
// ============================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub task_dir: Option<String>,
    #[serde(default)]
    pub goal_title: Option<String>,
    #[serde(default)]
    pub goal_summary: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub initialize_if_missing: Option<bool>,
    #[serde(default)]
    pub acknowledge_feedback_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposeDecisionOptionInput {
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub pros: Vec<String>,
    #[serde(default)]
    pub cons: Vec<String>,
    #[serde(default)]
    pub impact: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposeDecisionInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub task_dir: Option<String>,
    #[serde(default)]
    pub decision_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub background: String,
    pub options: Vec<ProposeDecisionOptionInput>,
    #[serde(default)]
    pub recommended_option: Option<String>,
    #[serde(default)]
    pub recommendation_rationale: Option<String>,
    #[serde(default)]
    pub goal_title: Option<String>,
    #[serde(default)]
    pub goal_summary: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitDecisionInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    pub decision_id: String,
    pub selected_option: String,
    #[serde(default)]
    pub human_note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterAssetItemInput {
    pub path: String,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterAssetInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub task_dir: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
    #[serde(default)]
    pub assets: Option<Vec<RegisterAssetItemInput>>,
    #[serde(default)]
    pub harness: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishEvidenceRefInput {
    pub path: String,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishMilestoneInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub task_dir: Option<String>,
    #[serde(default)]
    pub milestone_id: Option<String>,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub depends_on: Option<Vec<String>>,
    #[serde(default)]
    pub question_answered: String,
    #[serde(default)]
    pub decisions_followed: Option<String>,
    #[serde(default)]
    pub findings_and_evidence: String,
    #[serde(default)]
    pub next_attention: String,
    #[serde(default)]
    pub evidences: Option<Vec<PublishEvidenceRefInput>>,
    #[serde(default)]
    pub goal_title: Option<String>,
    #[serde(default)]
    pub goal_summary: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub harness: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveNoteInput {
    pub conversation_id: String,
    #[serde(default)]
    pub workspace: Option<String>,
    #[serde(default)]
    pub note_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub delete: Option<bool>,
    #[serde(default)]
    pub record_feedback: Option<bool>,
    #[serde(default)]
    pub harness: Option<String>,
}
