use serde::{Deserialize, Serialize};

// ============================================================
// Zotero Read & Write-Back DTOs (100% aligned with src/types/orion.ts)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroStatus {
    pub zotero_dir: String,
    pub db_exists: bool,
    pub zotero_running: bool,
    pub local_api_online: bool,
    pub write_mode: String, // "direct_sqlite" | "web_api" | "queued"
    pub pending_writes_count: i64,
    pub total_items: i64,
    pub total_collections: i64,
    pub last_snapshot_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroCollection {
    pub collection_id: i64,
    pub key: String,
    pub name: String,
    pub parent_key: Option<String>,
    pub item_count: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItemFilter {
    pub collection_key: Option<String>,
    pub tag: Option<String>,
    pub search: Option<String>,
    #[serde(default, alias = "hasPdfOnly")]
    pub pdf_only: Option<bool>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItemSummary {
    pub item_id: i64,
    pub key: String,
    pub item_type: String,
    pub title: String,
    pub authors: Vec<String>,
    pub year: String,
    pub venue: String,
    pub doi: String,
    pub abstract_note: String,
    pub url: String,
    pub tags: Vec<String>,
    pub date_added: String,
    pub date_modified: String,
    pub primary_pdf_key: Option<String>,
    pub primary_pdf_file_path: Option<String>,
    pub annotation_count: i64,
    pub note_count: i64,
    pub pending_writes_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAttachment {
    pub item_id: i64,
    pub key: String,
    pub filename: String,
    pub content_type: String,
    pub absolute_path: Option<String>,
    pub exists_on_disk: bool,
    pub has_fulltext_cache: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAnnotationPosition {
    pub page_index: i64,
    pub rects: Vec<[f64; 4]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroAnnotation {
    pub key: String,
    pub pending_write_id: Option<String>,
    pub sync_status: String, // "synced" | "unsynced_local" | "pending"
    pub parent_attachment_key: String,
    pub annotation_type: String, // "highlight" | "note" | "image" | "ink" | "underline" | "text"
    pub text: Option<String>,
    pub comment: Option<String>,
    pub color: String,
    pub page_label: String,
    pub sort_index: String,
    pub position: ZoteroAnnotationPosition,
    pub date_added: String,
    pub date_modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroNote {
    pub key: String,
    pub pending_write_id: Option<String>,
    pub sync_status: String, // "synced" | "unsynced_local" | "pending"
    pub parent_item_key: String,
    pub title: String,
    pub note_html: String,
    pub tags: Vec<String>,
    pub date_added: String,
    pub date_modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroItemDetail {
    pub summary: ZoteroItemSummary,
    pub attachments: Vec<ZoteroAttachment>,
    pub annotations: Vec<ZoteroAnnotation>,
    pub notes: Vec<ZoteroNote>,
    pub fulltext_excerpt: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAnnotationInput {
    pub parent_item_key: String,
    pub parent_attachment_key: String,
    pub annotation_type: String, // "highlight" | "underline" | "note" | "image"
    pub text: Option<String>,
    pub comment: Option<String>,
    pub color: String,
    pub page_label: String,
    pub page_height_pt: f64,
    pub char_offset: Option<u32>,
    pub position: ZoteroAnnotationPosition,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAnnotationInput {
    pub key: String,
    pub pending_write_id: Option<String>,
    pub comment: Option<String>,
    pub color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateNoteInput {
    pub parent_item_key: String,
    pub title: String,
    pub content_markdown_or_html: String,
    pub is_html: Option<bool>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZoteroPendingWriteType {
    Annotation,
    Note,
    DeleteAnnotation,
}

impl ZoteroPendingWriteType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Annotation => "annotation",
            Self::Note => "note",
            Self::DeleteAnnotation => "delete_annotation",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteAnnotationInput {
    pub key: String,
    pub parent_item_key: String,
    #[serde(default)]
    pub pending_write_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteAnnotationResult {
    pub deleted_key: String,
    pub mode: String, // "cancelled_pending" | "web_api" | "direct_sqlite" | "queued"
    #[serde(default)]
    pub pending_write_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveClipImageInput {
    pub image_base64: String,
    #[serde(default)]
    pub prefix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveClipImageResult {
    pub file_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroPendingWrite {
    pub id: String,
    pub write_type: String, // "annotation" | "note" | "delete_annotation"
    pub target_item_key: String,
    pub target_attachment_key: Option<String>,
    pub payload_json: String,
    pub status: String, // "pending" | "synced" | "failed" | "cancelled"
    pub zotero_created_key: Option<String>,
    pub error_message: Option<String>,
    pub created_at: String,
    pub synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroFlushResult {
    pub flushed: usize,
    pub failed: usize,
    pub remaining: usize,
    pub write_mode_used: String, // "direct_sqlite" | "web_api" | "blocked"
    pub blocked_reason: Option<String>,
    pub backup_path: Option<String>,
    pub errors: Vec<String>,
}

// ============================================================
// Internal Serialized Payloads Stored in zotero_pending_writes
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingAnnotationPayload {
    pub parent_item_key: String,
    pub parent_attachment_key: String,
    pub annotation_type: String,
    pub text: Option<String>,
    pub comment: Option<String>,
    pub color: String,
    pub page_label: String,
    pub sort_index: String,
    pub position: ZoteroAnnotationPosition,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingNotePayload {
    pub parent_item_key: String,
    pub title: String,
    pub note_html: String,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingDeleteAnnotationPayload {
    pub key: String,
    pub parent_item_key: String,
}

// ============================================================
// Codex CLI & Streaming Event DTOs (Sections 2.3 & 4.2)
// ============================================================

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexUsage {
    pub input_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_input_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexStreamEvent {
    pub run_id: String,
    pub session_key: String,
    pub kind: String, // "session" | "status" | "thinking" | "tool_start" | "tool_end" | "message_delta" | "message" | "usage"
    pub thread_id: Option<String>,
    pub text: Option<String>,
    pub tool_name: Option<String>,
    pub status: Option<String>,
    pub usage: Option<CodexUsage>,
    pub raw_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexDonePayload {
    pub run_id: String,
    pub session_key: String,
    pub thread_id: Option<String>,
    pub final_text: String,
    pub usage: Option<CodexUsage>,
    pub duration_ms: u64,
    pub exit_code: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexErrorPayload {
    pub run_id: String,
    pub session_key: String,
    pub code: String, // "SPAWN_FAILED" | "TIMEOUT" | "NON_ZERO_EXIT" | "TURN_FAILED" | "CANCELLED" | "NOT_AUTHENTICATED"
    pub message: String,
    pub stderr: Option<String>,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexStatus {
    pub binary_path: String,
    pub binary_exists: bool,
    pub version: Option<String>,
    pub authenticated: bool,
    pub auth_mode: String, // "chatgpt" | "api_key" | "none"
    pub auth_summary: String,
    pub configured_model: String,
    pub configured_effort: String,
    pub mcp_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLoginHandle {
    pub login_id: String,
    pub mode: String, // "browser" | "device"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexAuthEvent {
    pub login_id: String,
    pub stage: String, // "starting" | "browser_opened" | "device_code" | "polling" | "output" | "cancelled"
    pub message: String,
    pub verification_url: Option<String>,
    pub user_code: Option<String>,
    pub raw_line: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexAuthDonePayload {
    pub login_id: String,
    pub success: bool,
    pub message: String,
    pub status: CodexStatus,
    pub models: AiModelsResponse,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomApiStatus {
    pub configured: bool,
    pub base_url: String,
    pub api_key_set: bool,
    pub model: String,
    pub saved_models_count: usize,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderStatus {
    pub active_provider: String, // "codex_cli" | "antigravity_cli" | "custom_api"
    pub ready: bool,
    pub summary: String,
    pub active_model: String,
    pub codex: CodexStatus,
    #[serde(default)]
    pub agy: Option<crate::agy_service::AgyStatus>,
    pub custom_api: CustomApiStatus,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomApiTestInput {
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomApiTestResponse {
    pub ok: bool,
    pub discovery_ok: bool,
    pub models: Vec<AiModelOption>,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexRunHandle {
    pub run_id: String,
    pub session_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroMessage {
    pub id: String,
    pub session_id: String,
    pub role: String, // "user" | "assistant" | "system"
    pub content: String,
    pub quoted_text: Option<String>,
    pub quoted_page: Option<i64>,
    #[serde(default)]
    pub quoted_image_path: Option<String>,
    pub usage: Option<CodexUsage>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoteroSessionDetail {
    pub session_id: Option<String>,
    pub zotero_item_key: String,
    pub codex_thread_id: Option<String>,
    pub model: String,
    pub reasoning_effort: String,
    pub use_mcp: bool,
    pub messages: Vec<ZoteroMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperChatInput {
    pub zotero_item_key: String,
    #[serde(default)]
    pub attachment_key: Option<String>,
    pub message: String,
    #[serde(default)]
    pub quoted_text: Option<String>,
    #[serde(default)]
    pub quoted_page: Option<i64>,
    #[serde(default)]
    pub quoted_image_base64: Option<String>,
    #[serde(default)]
    pub use_mcp: Option<bool>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub enable_web_search: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexQuickPromptInput {
    pub session_key: String,
    pub prompt: String,
    #[serde(default)]
    pub use_mcp: Option<bool>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
}

// ============================================================
// Codex GPT Model Discovery DTOs
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelOption {
    pub id: String,
    pub label: String,
    pub provider: String, // "codex_cli"
    pub source: String,   // "cache" | "manual" | "preset"
    pub supported_efforts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiModelsResponse {
    pub provider: String,
    pub models: Vec<AiModelOption>,
    pub discovery_ok: bool,
    pub error: Option<String>,
}

// ============================================================
// Encapsulated Multi-Source Academic Search, OA PDF & Export DTOs
// ============================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcademicSearchInput {
    pub query: String,
    #[serde(default)]
    pub sources: Option<Vec<String>>,
    #[serde(default)]
    pub domain: Option<String>, // "biomedical" | "cs_physics" | "cross_disciplinary" | "preprints" | "exhaustive"
    #[serde(default)]
    pub sort: Option<String>, // "relevance" | "date" | "citations" | "combined"
    #[serde(default)]
    pub limit_per_source: Option<u32>,
    #[serde(default)]
    pub from_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcademicPaperHit {
    pub external_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub venue: String,
    pub year: Option<i64>,
    pub published_date: String,
    pub doi: String,
    pub pmid: String,
    #[serde(default)]
    pub pmcid: String,
    pub arxiv_id: String,
    pub url: String,
    pub pdf_url: String,
    pub abstract_text: String,
    pub citation_count: Option<i64>,
    pub source: String, // "pubmed" | "europepmc" | "openalex" | "crossref" | "arxiv" | "biorxiv" | "medrxiv" | "semantic_scholar"
    #[serde(default)]
    pub is_retracted: bool,
    #[serde(default)]
    pub is_preprint: bool,
    #[serde(default)]
    pub relevance_score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcademicSourceError {
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcademicSearchResponse {
    pub query: String,
    pub sources_queried: Vec<String>,
    pub results: Vec<AcademicPaperHit>,
    pub errors: Vec<AcademicSourceError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshTermEntry {
    pub ui: String,
    pub name: String,
    pub scope_note: String,
    pub entry_terms: Vec<String>,
    pub tree_numbers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperLookupResult {
    pub found: bool,
    pub identifier: String,
    pub paper: Option<AcademicPaperHit>,
    pub title_similarity: Option<f64>,
    pub title_mismatch: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConvertedArticleId {
    pub input_id: String,
    pub pmid: Option<String>,
    pub pmcid: Option<String>,
    pub doi: Option<String>,
    pub status: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveOaPdfInput {
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub pmid: Option<String>,
    #[serde(default)]
    pub pmcid: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OaPdfCandidate {
    pub url: String,
    pub source: String, // "pmc" | "unpaywall" | "publisher_oa" | "repository" | "arxiv" | "crossref" | "europepmc"
    pub license: Option<String>,
    pub is_direct_pdf: bool,
    pub priority: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OaPdfResolveResult {
    pub resolved: bool,
    pub best_url: Option<String>,
    pub source: Option<String>,
    pub pmcid: Option<String>,
    pub candidates: Vec<OaPdfCandidate>,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOaPdfInput {
    #[serde(default)]
    pub pdf_url: Option<String>,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub pmid: Option<String>,
    #[serde(default)]
    pub pmcid: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub dest_dir: Option<String>,
    #[serde(default)]
    pub filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OaPdfDownloadResult {
    pub saved_path: String,
    pub source_url: String,
    pub source: String,
    pub bytes_written: u64,
    pub sha256: String,
    pub filename: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationExportInput {
    pub format: String, // "bibtex" | "ris" | "enw" | "apa" | "nature" | "ieee" | "vancouver"
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub authors: Vec<String>,
    #[serde(default)]
    pub venue: String,
    #[serde(default)]
    pub year: Option<i64>,
    #[serde(default)]
    pub published_date: String,
    #[serde(default)]
    pub doi: String,
    #[serde(default)]
    pub pmid: String,
    #[serde(default)]
    pub arxiv_id: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub abstract_text: String,
    #[serde(default)]
    pub prefer_online_csl: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitationExportResponse {
    pub format: String,
    pub content: String,
    pub file_extension: String,
    pub used_online_csl: bool,
}

// ============================================================
// Abstract Translation DTOs
// ============================================================

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateAbstractInput {
    #[serde(default)]
    pub paper_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    pub abstract_text: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateAbstractResponse {
    pub abstract_zh: String,
    pub model: String,
    pub duration_ms: u64,
}
