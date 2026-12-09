use serde::{Deserialize, Deserializer, Serialize};

/// Deserializes an optional nullable patch field:
/// - field absent in JSON -> `None` (leave unchanged)
/// - field is `null` in JSON -> `Some(None)` (clear to NULL)
/// - field is `"abc"` in JSON -> `Some(Some("abc"))` (set new value)
pub fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

// ============================================================
// Shared & Dashboard
// ============================================================
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchLineStat {
    pub name: String,
    pub ideas: i64,
    pub events: i64,
    pub logs: i64,
    #[serde(default)]
    pub expenses: i64,
    #[serde(default)]
    pub expense_total: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicRenameResult {
    pub ideas_updated: usize,
    pub events_updated: usize,
    pub logs_updated: usize,
    pub daily_notes_updated: usize,
    #[serde(default)]
    pub expenses_updated: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardOverview {
    pub scholar_count: i64,
    pub unread_paper_count: i64,
    pub idea_inbox_count: i64,
    pub idea_total_count: i64,
    pub upcoming_deadlines: Vec<TimelineEvent>,
    pub recent_papers: Vec<ScholarPaper>,
    pub recent_logs: Vec<LabLog>,
    pub active_sop_count: i64,
    pub zotero_pending_writes_count: i64,
    pub research_line_stats: Vec<ResearchLineStat>,
}

// ============================================================
// Module 1: Scholar Patrol
// ============================================================
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scholar {
    pub id: String,
    pub name: String,
    pub affiliation: String,
    pub research_focus: String,
    pub homepage_url: String,
    pub orcid: String,
    pub openalex_id: String,
    pub google_scholar_id: String,
    #[serde(default)]
    pub pubmed_query: String,
    #[serde(default)]
    pub avatar_url: String,
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub tags: Vec<String>,
    pub active: bool,
    pub last_synced_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub affiliation: Option<String>,
    #[serde(default)]
    pub research_focus: Option<String>,
    #[serde(default)]
    pub homepage_url: Option<String>,
    #[serde(default)]
    pub orcid: Option<String>,
    #[serde(default)]
    pub openalex_id: Option<String>,
    #[serde(default)]
    pub google_scholar_id: Option<String>,
    #[serde(default)]
    pub pubmed_query: Option<String>,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub h_index: Option<i64>,
    #[serde(default)]
    pub works_count: Option<i64>,
    #[serde(default)]
    pub citations_count: Option<i64>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenAlexAuthorCandidate {
    pub openalex_id: String,
    pub display_name: String,
    pub affiliation: String,
    pub orcid: String,
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub topics: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarSearchCandidate {
    pub source: String, // "pubmed" | "europepmc" | "openalex" | "merged"
    pub openalex_id: String,
    pub pubmed_query: String,
    pub display_name: String,
    pub affiliation: String,
    pub orcid: String,
    pub h_index: i64,
    pub works_count: i64,
    pub citations_count: i64,
    pub topics: Vec<String>,
    pub recent_journals: Vec<String>,
    pub sample_papers: Vec<String>,
    #[serde(default)]
    pub avatar_url: String,
    #[serde(default)]
    pub match_reason: String,
    #[serde(default)]
    pub chinese_name: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAiSearchInput {
    pub query: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAiQueryPlan {
    #[serde(default)]
    pub intent: String, // "specific_person" | "topic_experts"
    #[serde(default)]
    pub person_name_zh: String,
    #[serde(default)]
    pub person_name_en_variants: Vec<String>,
    #[serde(default)]
    pub institution_zh: String,
    #[serde(default)]
    pub institution_en_variants: Vec<String>,
    #[serde(default)]
    pub department_or_field_zh: String,
    #[serde(default)]
    pub department_or_field_en: Vec<String>,
    #[serde(default)]
    pub pubmed_queries: Vec<String>,
    #[serde(default)]
    pub openalex_name: String,
    #[serde(default)]
    pub openalex_institution: String,
    #[serde(default)]
    pub portrait_queries: Vec<String>,
    #[serde(default)]
    pub explanation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAiSearchResponse {
    pub original_query: String,
    pub plan: ScholarAiQueryPlan,
    pub candidates: Vec<ScholarSearchCandidate>,
    pub sources_queried: Vec<String>,
    pub warnings: Vec<String>,
    pub model: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAvatarResolveInput {
    #[serde(default)]
    pub scholar_id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub chinese_name: Option<String>,
    #[serde(default)]
    pub affiliation: Option<String>,
    #[serde(default)]
    pub research_focus: Option<String>,
    #[serde(default)]
    pub orcid: Option<String>,
    #[serde(default)]
    pub openalex_id: Option<String>,
    #[serde(default)]
    pub homepage_url: Option<String>,
    #[serde(default)]
    pub use_ai_verify: Option<bool>,
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAvatarCandidate {
    pub image_url: String,
    #[serde(default)]
    pub thumbnail_url: String,
    #[serde(default)]
    pub page_url: String,
    #[serde(default)]
    pub title: String,
    pub source: String, // "orcid_homepage" | "wikidata" | "baidu_baike" | "bing" | "cache"
    pub confidence: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarAvatarResolveResult {
    pub resolved: bool,
    pub avatar_path: Option<String>,
    pub source: String,
    pub candidates: Vec<ScholarAvatarCandidate>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchTopic {
    pub id: String,
    pub name: String,
    pub keywords: Vec<String>,
    pub description: String,
    pub color: String,
    pub active: bool,
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResearchTopicInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    #[serde(default)]
    pub keywords: Vec<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JournalMetrics {
    pub canonical_name: String,
    #[serde(default)]
    pub issn: String,
    pub cas_zone: Option<i64>,
    #[serde(default)]
    pub cas_top: bool,
    #[serde(default)]
    pub cas_category: String,
    pub impact_factor: Option<f64>,
    #[serde(default)]
    pub jcr_quartile: String,
    pub two_yr_citedness: Option<f64>,
    #[serde(default)]
    pub source: String, // "cas_jcr_bundled" | "openalex_cache"
    #[serde(default)]
    pub edition: String, // e.g. "CAS 2025 / JCR 2024" | "OpenAlex"
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEnrichReport {
    pub total_papers: usize,
    pub matched_local: usize,
    pub queried_remote: usize,
    pub matched_remote: usize,
    pub newly_cached: usize,
    pub bundled_journal_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarPaper {
    pub id: String,
    pub scholar_id: Option<String>,
    pub scholar_name: Option<String>,
    pub topic_id: Option<String>,
    pub external_id: String,
    pub title: String,
    pub authors: Vec<String>,
    pub venue: String,
    pub year: Option<i64>,
    pub published_date: String,
    pub doi: String,
    pub url: String,
    pub pdf_url: String,
    pub abstract_text: String,
    #[serde(default)]
    pub abstract_zh: String,
    pub ai_summary: String,
    pub key_takeaway: String,
    pub relevance_score: i64,
    pub matched_topics: Vec<String>,
    pub source: String,
    pub is_read: bool,
    pub is_starred: bool,
    pub imported_to_zotero: bool,
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
    #[serde(default)]
    pub journal_metrics: Option<JournalMetrics>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScholarPaperFilter {
    #[serde(default)]
    pub scholar_id: Option<String>,
    #[serde(default)]
    pub topic: Option<String>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub unread_only: Option<bool>,
    #[serde(default)]
    pub starred_only: Option<bool>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
    #[serde(default)]
    pub lightweight: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePaperInput {
    pub url_or_title: String,
    #[serde(default)]
    pub why_read: Option<String>,
    #[serde(default)]
    pub scholar_id: Option<String>,
    #[serde(default)]
    pub topic_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatrolRun {
    pub id: String,
    pub mode: String,
    pub status: String,
    pub scholars_checked: i64,
    pub new_papers_count: i64,
    pub summary_markdown: String,
    pub error_message: Option<String>,
    pub started_at: String,
    pub finished_at: Option<String>,
}

// ============================================================
// Module 2: Idea Vault
// ============================================================
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Idea {
    pub id: String,
    pub title: String,
    pub content: String,
    pub status: String,
    pub research_line: String,
    pub tags: Vec<String>,
    pub source: String,
    pub priority: String,
    pub linked_zotero_key: Option<String>,
    pub linked_lab_id: Option<String>,
    pub organized_markdown: String,
    #[serde(default)]
    pub image_path: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaInput {
    pub title: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub linked_zotero_key: Option<String>,
    #[serde(default)]
    pub linked_lab_id: Option<String>,
    #[serde(default)]
    pub image_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeaPatch {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub linked_zotero_key: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub linked_lab_id: Option<Option<String>>,
    #[serde(default)]
    pub organized_markdown: Option<String>,
    #[serde(default)]
    pub image_path: Option<String>,
}

// ============================================================
// Module 3: Research Timeline & Submissions
// ============================================================
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEvent {
    pub id: String,
    pub event_type: String,
    pub title: String,
    pub subtitle: String,
    pub target_date: String,
    pub end_date: Option<String>,
    pub research_line: String,
    pub venue: String,
    pub tier_tags: Vec<String>,
    pub acceptance_rate: String,
    pub starred: bool,
    pub status: String,
    pub progress: i64,
    pub notes: String,
    pub linked_idea_id: Option<String>,
    pub linked_lab_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEventInput {
    #[serde(default)]
    pub id: Option<String>,
    pub event_type: String,
    pub title: String,
    #[serde(default)]
    pub subtitle: Option<String>,
    pub target_date: String,
    #[serde(default)]
    pub end_date: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub venue: Option<String>,
    #[serde(default)]
    pub tier_tags: Option<Vec<String>>,
    #[serde(default)]
    pub acceptance_rate: Option<String>,
    #[serde(default)]
    pub starred: Option<bool>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub progress: Option<i64>,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub linked_idea_id: Option<String>,
    #[serde(default)]
    pub linked_lab_id: Option<String>,
}

// ============================================================
// Module 5: Lab SOPs, Experiment Logs & Daily Notes
// ============================================================
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSopStep {
    pub step: i64,
    pub title: String,
    #[serde(default)]
    pub purpose: String,
    #[serde(default)]
    pub operation: String,
    #[serde(default)]
    pub params: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSop {
    pub id: String,
    pub category: String,
    pub group_name: String,
    pub title: String,
    pub tags: Vec<String>,
    pub summary: String,
    pub objective: String,
    pub principle: String,
    pub sample_types: String,
    pub reagents_or_env: String,
    pub steps: Vec<LabSopStep>,
    pub version: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabSopInput {
    #[serde(default)]
    pub id: Option<String>,
    pub category: String,
    #[serde(default)]
    pub group_name: String,
    pub title: String,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub objective: Option<String>,
    #[serde(default)]
    pub principle: Option<String>,
    #[serde(default)]
    pub sample_types: Option<String>,
    #[serde(default)]
    pub reagents_or_env: Option<String>,
    #[serde(default)]
    pub steps: Vec<LabSopStep>,
    #[serde(default)]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabLogStepCheck {
    pub step: i64,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub actual_params: String,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabLog {
    pub id: String,
    pub sop_id: Option<String>,
    pub sop_title: Option<String>,
    pub title: String,
    pub date: String,
    pub research_line: String,
    pub status: String,
    pub step_checks: Vec<LabLogStepCheck>,
    pub observations: String,
    pub conclusions: String,
    pub next_actions: String,
    pub linked_timeline_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabLogInput {
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub sop_id: Option<String>,
    pub title: String,
    pub date: String,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub step_checks: Option<Vec<LabLogStepCheck>>,
    #[serde(default)]
    pub observations: Option<String>,
    #[serde(default)]
    pub conclusions: Option<String>,
    #[serde(default)]
    pub next_actions: Option<String>,
    #[serde(default)]
    pub linked_timeline_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabMentionRef {
    pub kind: String, // "log" | "sop"
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LabNoteImage {
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabDailyNote {
    pub id: String,
    pub date: String, // YYYY-MM-DD
    pub content: String,
    pub mentions: Vec<LabMentionRef>,
    #[serde(default)]
    pub images: Vec<LabNoteImage>,
    pub research_line: String,
    pub mood_tag: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabDailyNoteInput {
    #[serde(default)]
    pub id: Option<String>,
    pub date: String, // YYYY-MM-DD
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub mentions: Option<Vec<LabMentionRef>>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub mood_tag: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabDailyNoteUpsertPayload {
    #[serde(default)]
    pub id: Option<String>,
    pub date: String, // YYYY-MM-DD
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub mentions: Option<Vec<LabMentionRef>>,
    #[serde(default)]
    pub images: Option<Vec<LabNoteImage>>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub mood_tag: Option<String>,
}

impl From<LabDailyNoteInput> for LabDailyNoteUpsertPayload {
    fn from(v: LabDailyNoteInput) -> Self {
        Self {
            id: v.id,
            date: v.date,
            content: v.content,
            mentions: v.mentions,
            images: None,
            research_line: v.research_line,
            mood_tag: v.mood_tag,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabDailyNoteFilter {
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub mood_tag: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

// ============================================================
// Module 7: Accounting / Expense Tracking
// ============================================================
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseFilter {
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub research_lines: Option<Vec<String>>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Expense {
    pub id: String,
    pub item_name: String,
    pub research_line: String,
    pub category: String,
    pub vendor: String,
    pub catalog_no: String,
    pub spec: String,
    pub experiment_purpose: String,
    pub linked_sop_id: Option<String>,
    pub linked_log_id: Option<String>,
    pub sop_title: Option<String>,
    pub log_title: Option<String>,
    pub product_url: String,
    pub image_path: String,
    pub image_source_url: String,
    #[serde(default)]
    pub delivery_note_path: String,
    pub unit_price: f64,
    pub quantity: f64,
    pub total_amount: f64,
    pub currency: String,
    pub purchase_date: String,
    pub status: String,
    pub invoice_no: String,
    pub notes: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseInput {
    #[serde(default)]
    pub id: Option<String>,
    pub item_name: String,
    #[serde(default)]
    pub research_line: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub vendor: Option<String>,
    #[serde(default)]
    pub catalog_no: Option<String>,
    #[serde(default)]
    pub spec: Option<String>,
    #[serde(default)]
    pub experiment_purpose: Option<String>,
    #[serde(default)]
    pub linked_sop_id: Option<String>,
    #[serde(default)]
    pub linked_log_id: Option<String>,
    #[serde(default)]
    pub product_url: Option<String>,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub image_source_url: Option<String>,
    #[serde(default)]
    pub delivery_note_path: Option<String>,
    #[serde(default)]
    pub unit_price: Option<f64>,
    #[serde(default)]
    pub quantity: Option<f64>,
    #[serde(default)]
    pub total_amount: Option<f64>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub purchase_date: String,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub invoice_no: Option<String>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseCurrencyTotal {
    pub currency: String,
    pub total_amount: f64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseLineBreakdown {
    pub research_line: String,
    pub currency: String,
    pub total_amount: f64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseCategoryBreakdown {
    pub category: String,
    pub currency: String,
    pub total_amount: f64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseStatusBreakdown {
    pub status: String,
    pub currency: String,
    pub total_amount: f64,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseMonthBreakdown {
    pub month: String,
    pub currency: String,
    pub total_amount: f64,
    pub count: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseSummary {
    pub total_count: i64,
    pub currency_totals: Vec<ExpenseCurrencyTotal>,
    pub by_research_line: Vec<ExpenseLineBreakdown>,
    pub by_category: Vec<ExpenseCategoryBreakdown>,
    pub by_status: Vec<ExpenseStatusBreakdown>,
    pub by_month: Vec<ExpenseMonthBreakdown>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseFetchMetaInput {
    pub url: String,
    #[serde(default)]
    pub expense_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseProductMetaResult {
    pub ok: bool,
    pub local_image_path: Option<String>,
    pub image_source_url: String,
    pub candidate_images: Vec<String>,
    pub suggested_name: String,
    pub suggested_vendor: String,
    pub suggested_catalog_no: String,
    pub suggested_spec: String,
    pub suggested_price: Option<f64>,
    pub suggested_currency: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseSaveImageInput {
    #[serde(default)]
    pub expense_id: Option<String>,
    pub image_source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseImageResult {
    pub image_path: String,
    pub image_source_url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseSaveDeliveryNoteInput {
    #[serde(default)]
    pub expense_id: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpenseDeliveryNoteResult {
    pub delivery_note_path: String,
    pub file_type: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpensePdfExportInput {
    pub output_path: String,
    #[serde(default)]
    pub filter: Option<ExpenseFilter>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub locale: Option<String>,
    #[serde(default)]
    pub include_images: Option<bool>,
    #[serde(default)]
    pub include_notes: Option<bool>,
    #[serde(default)]
    pub orientation: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExpensePdfExportResult {
    pub ok: bool,
    pub output_path: String,
    pub row_count: usize,
    pub file_size_bytes: u64,
    pub engine: String,
    pub fallback_recommended: bool,
    pub message: String,
}
