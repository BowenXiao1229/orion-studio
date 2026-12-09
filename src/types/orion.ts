// ============================================================
// Orion Studio v1.5 — Authoritative Frontend TypeScript Contract
// Open-Source Edition: Multi AI Provider (Codex CLI + Antigravity CLI Gemini + Custom OpenAI-Compatible API)
// + Built-in Zero-Login Multi-Source Academic Search, OA PDF & Citation Engine
// ============================================================

export type NavTab =
  | "dashboard"
  | "scholars"
  | "ideas"
  | "timeline"
  | "zotero"
  | "lab"
  | "accounting"
  | "settings";

export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";
export type AiProviderMode = "codex_cli" | "antigravity_cli" | "custom_api";
export type CodexAuthMode = "chatgpt" | "api_key" | "none";
export type CodexLoginMode = "browser" | "device";

// ============================================================
// Codex Streaming Events
// ============================================================
export interface CodexUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export type CodexStreamEventKind =
  | "session"
  | "status"
  | "thinking"
  | "tool_start"
  | "tool_end"
  | "message_delta"
  | "message"
  | "usage";

export interface CodexStreamEvent {
  runId: string;
  sessionKey: string; // e.g. "zotero:<itemKey>", "patrol:<runId>", "idea:<ideaId>"
  kind: CodexStreamEventKind;
  threadId?: string | null;
  text?: string | null;
  toolName?: string | null;
  status?: string | null;
  usage?: CodexUsage | null;
  rawType: string;
}

export interface CodexDonePayload {
  runId: string;
  sessionKey: string;
  threadId: string | null;
  finalText: string;
  usage: CodexUsage | null;
  durationMs: number;
  exitCode: number;
}

export type CodexErrorCode =
  | "SPAWN_FAILED"
  | "TIMEOUT"
  | "NON_ZERO_EXIT"
  | "TURN_FAILED"
  | "CANCELLED"
  | "NOT_AUTHENTICATED";

export interface CodexErrorPayload {
  runId: string;
  sessionKey: string;
  code: CodexErrorCode | string;
  message: string;
  stderr?: string | null;
  cancelled: boolean;
}

// ============================================================
// Dual AI Provider, In-App Codex Auth & Model Discovery
// ============================================================
export type AiModelSource = "cache" | "discovered" | "config" | "manual" | "preset";

export interface AiModelOption {
  id: string;
  label: string;
  provider: AiProviderMode | string;
  source: AiModelSource | string;
  supportedEfforts: string[];
}

export interface AiModelsResponse {
  provider: AiProviderMode | string;
  models: AiModelOption[];
  discoveryOk: boolean;
  error: string | null;
}

export interface CodexLoginHandle {
  loginId: string;
  mode: CodexLoginMode | string;
}

export type CodexAuthStage =
  | "starting"
  | "browser_opened"
  | "device_code"
  | "polling"
  | "output"
  | "cancelled";

export interface CodexAuthEvent {
  loginId: string;
  stage: CodexAuthStage | string;
  message: string;
  verificationUrl: string | null;
  userCode: string | null;
  rawLine: string | null;
}

export interface CodexAuthDonePayload {
  loginId: string;
  success: boolean;
  message: string;
  status: CodexStatus;
  models: AiModelsResponse;
}

export interface CustomApiStatus {
  configured: boolean;
  baseUrl: string;
  apiKeySet: boolean;
  model: string;
  savedModelsCount: number;
  summary: string;
}

export interface AgyStatus {
  binaryPath: string;
  binaryExists: boolean;
  version: string | null;
  authenticated: boolean;
  authSummary: string;
  configuredModel: string;
  modelsCount: number;
  modelsCached: boolean;
}

export interface AiProviderStatus {
  activeProvider: AiProviderMode | string;
  ready: boolean;
  summary: string;
  activeModel: string;
  codex: CodexStatus;
  agy?: AgyStatus | null;
  customApi: CustomApiStatus;
}

export interface CustomApiTestInput {
  baseUrl?: string | null;
  apiKey?: string | null;
  model?: string | null;
}

export interface CustomApiTestResponse {
  ok: boolean;
  discoveryOk: boolean;
  models: AiModelOption[];
  latencyMs: number;
  message: string;
}

// ============================================================
// Native Login-Free Multi-Source Academic Search, OA PDF & Citations
// ============================================================
export type AcademicDomain =
  | "biomedical"
  | "cs_physics"
  | "cross_disciplinary"
  | "preprints"
  | "exhaustive";

export type AcademicSort = "relevance" | "date" | "citations" | "combined";

export interface AcademicSearchInput {
  query: string;
  sources?: string[];
  domain?: AcademicDomain | string;
  sort?: AcademicSort | string;
  limitPerSource?: number;
  fromDate?: string | null;
}

export interface AcademicPaperHit {
  externalId: string;
  title: string;
  authors: string[];
  venue: string;
  year: number | null;
  publishedDate: string;
  doi: string;
  pmid: string;
  pmcid: string;
  arxivId: string;
  url: string;
  pdfUrl: string;
  abstractText: string;
  citationCount: number | null;
  source: string;
  isRetracted: boolean;
  isPreprint: boolean;
  relevanceScore: number | null;
}

export interface AcademicSourceError {
  source: string;
  message: string;
}

export interface AcademicSearchResponse {
  query: string;
  sourcesQueried: string[];
  results: AcademicPaperHit[];
  errors: AcademicSourceError[];
}

export interface MeshTermEntry {
  ui: string;
  name: string;
  scopeNote: string;
  entryTerms: string[];
  treeNumbers: string[];
}

export interface PaperLookupResult {
  found: boolean;
  identifier: string;
  paper: AcademicPaperHit | null;
  titleSimilarity: number | null;
  titleMismatch: boolean;
  message: string;
}

export interface ConvertedArticleId {
  inputId: string;
  pmid: string | null;
  pmcid: string | null;
  doi: string | null;
  status: string;
  message: string | null;
}

export interface ResolveOaPdfInput {
  doi?: string | null;
  pmid?: string | null;
  pmcid?: string | null;
  arxivId?: string | null;
  title?: string | null;
}

export interface OaPdfCandidate {
  url: string;
  source: string;
  license: string | null;
  isDirectPdf: boolean;
  priority: number;
}

export interface OaPdfResolveResult {
  resolved: boolean;
  bestUrl: string | null;
  source: string | null;
  pmcid: string | null;
  candidates: OaPdfCandidate[];
  message: string;
}

export interface DownloadOaPdfInput {
  pdfUrl?: string | null;
  doi?: string | null;
  pmid?: string | null;
  pmcid?: string | null;
  arxivId?: string | null;
  title?: string | null;
  destDir?: string | null;
  filename?: string | null;
}

export interface OaPdfDownloadResult {
  savedPath: string;
  sourceUrl: string;
  source: string;
  bytesWritten: number;
  sha256: string;
  filename: string;
}

export type CitationFormat =
  | "bibtex"
  | "ris"
  | "enw"
  | "apa"
  | "nature"
  | "ieee"
  | "vancouver";

export interface CitationExportInput {
  format: CitationFormat | string;
  title?: string;
  authors?: string[];
  venue?: string;
  year?: number | null;
  publishedDate?: string;
  doi?: string;
  pmid?: string;
  arxivId?: string;
  url?: string;
  abstractText?: string;
  preferOnlineCsl?: boolean;
}

export interface CitationExportResponse {
  format: string;
  content: string;
  fileExtension: string;
  usedOnlineCsl: boolean;
}

// ============================================================
// Shared & Dashboard
// ============================================================
export type AppLocale = "zh-CN" | "en";
export type LanguagePref = "auto" | AppLocale;
export type ContrastPreference = "default" | "strong";

export interface GithubUpdateInfo {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseName: string;
  releaseNotes: string;
  releaseUrl: string;
  downloadUrl: string;
  publishedAt: string;
  assetName: string;
  assetSize: number;
  assetSha256?: string | null;
  canDirectInstall: boolean;
}

export type AppUpdatePhase =
  | "downloading"
  | "verifying"
  | "installing"
  | "restarting"
  | "manual_required"
  | "cancelled"
  | "error";

export interface StartUpdateInput {
  targetVersion: string;
  downloadUrl: string;
  assetName: string;
  expectedSize: number;
  expectedSha256?: string | null;
}

export interface UpdateProgressEvent {
  phase: AppUpdatePhase;
  currentVersion: string;
  targetVersion: string;
  assetName: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec: number;
  message: string;
  localPath?: string | null;
}

export interface AppSettings {
  theme: "dark" | "light" | "system";
  zoteroDir: string;
  codexPath: string;
  codexModel: string;
  codexEffort: ReasoningEffort;
  codexUseMcp: boolean;
  researchTopicsKeywords: string[];
  openalexEmail: string;
  zoteroWebApiEnabled: boolean;
  zoteroUserId: string;
  zoteroApiKeySet: boolean; // Never send raw secret back to UI; write-only via settings_update
  // Profile, Tray, Public Academic API Keys & Dual AI Provider
  userName: string;
  userAffiliation: string;
  onboardingCompleted: boolean;
  closeToTray: boolean;
  autoStart: boolean;
  codexSavedModels?: string[];
  ncbiApiKeySet?: boolean;
  semanticScholarApiKeySet?: boolean;
  openalexApiKeySet?: boolean;
  aiProviderMode: AiProviderMode | string;
  agyPath?: string;
  agyModel?: string;
  agySavedModels?: string[];
  customApiBaseUrl: string;
  customApiKeySet: boolean;
  customApiModel: string;
  customApiSavedModels: string[];
  navOrder?: string[];
  language?: LanguagePref;
  contrast?: ContrastPreference;
}

export interface ResearchLineStat {
  name: string;
  ideas: number;
  events: number;
  logs: number;
  expenses?: number;
  expenseTotal?: number;
}

export interface TopicRenameResult {
  ideasUpdated: number;
  eventsUpdated: number;
  logsUpdated: number;
  dailyNotesUpdated: number;
  expensesUpdated?: number;
}

export interface DashboardOverview {
  scholarCount: number;
  unreadPaperCount: number;
  ideaInboxCount: number;
  ideaTotalCount: number;
  upcomingDeadlines: TimelineEvent[];
  recentPapers: ScholarPaper[];
  recentLogs: LabLog[];
  activeSopCount: number;
  zoteroPendingWritesCount: number;
  researchLineStats: ResearchLineStat[];
}

// ============================================================
// Module 1: Scholar Patrol (OpenAlex + PubMed / Europe PMC)
// ============================================================
export interface Scholar {
  id: string;
  name: string;
  affiliation: string;
  researchFocus: string;
  homepageUrl: string;
  orcid: string;
  openalexId: string;
  pubmedQuery: string;
  googleScholarId: string;
  avatarUrl: string;
  hIndex: number;
  worksCount: number;
  citationsCount: number;
  tags: string[];
  active: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ScholarInput {
  id?: string | null;
  name: string;
  affiliation?: string;
  researchFocus?: string;
  homepageUrl?: string;
  orcid?: string;
  openalexId?: string;
  pubmedQuery?: string;
  googleScholarId?: string;
  avatarUrl?: string;
  hIndex?: number;
  worksCount?: number;
  citationsCount?: number;
  tags?: string[];
  active?: boolean;
}

export interface OpenAlexAuthorCandidate {
  openalexId: string;
  displayName: string;
  affiliation: string;
  orcid: string;
  hIndex: number;
  worksCount: number;
  citationsCount: number;
  topics: string[];
}

export type ScholarSearchSource = "pubmed" | "europepmc" | "openalex" | "merged";

export interface ScholarSearchCandidate {
  source: ScholarSearchSource | string;
  openalexId: string;
  pubmedQuery: string;
  displayName: string;
  affiliation: string;
  orcid: string;
  hIndex: number;
  worksCount: number;
  citationsCount: number;
  topics: string[];
  recentJournals: string[];
  samplePapers: string[];
  avatarUrl?: string;
  matchReason?: string;
  chineseName?: string;
}

export interface ScholarAiSearchInput {
  query: string;
  model?: string | null;
  provider?: AiProviderMode | string | null;
  limit?: number;
}

export interface ScholarAiQueryPlan {
  intent: "specific_person" | "topic_experts" | string;
  personNameZh: string;
  personNameEnVariants: string[];
  institutionZh: string;
  institutionEnVariants: string[];
  departmentOrFieldZh: string;
  departmentOrFieldEn: string[];
  pubmedQueries: string[];
  openalexName: string;
  openalexInstitution: string;
  portraitQueries: string[];
  explanation: string;
}

export interface ScholarAiSearchResponse {
  originalQuery: string;
  plan: ScholarAiQueryPlan;
  candidates: ScholarSearchCandidate[];
  sourcesQueried: string[];
  warnings: string[];
  model: string;
  durationMs: number;
}

export interface ScholarAvatarResolveInput {
  scholarId?: string | null;
  name: string;
  chineseName?: string | null;
  affiliation?: string | null;
  researchFocus?: string | null;
  orcid?: string | null;
  openalexId?: string | null;
  homepageUrl?: string | null;
  useAiVerify?: boolean;
  forceRefresh?: boolean;
}

export interface ScholarAvatarCandidate {
  imageUrl: string;
  thumbnailUrl: string;
  pageUrl: string;
  title: string;
  source: "orcid_homepage" | "wikidata" | "baidu_baike" | "bing" | "cache" | string;
  confidence: number;
}

export interface ScholarAvatarResolveResult {
  resolved: boolean;
  avatarPath: string | null;
  source: string;
  candidates: ScholarAvatarCandidate[];
  message: string;
}

export interface ResearchTopic {
  id: string;
  name: string;
  keywords: string[];
  description: string;
  color: string;
  active: boolean;
  createdAt: string;
}

export interface ResearchTopicInput {
  id?: string | null;
  name: string;
  keywords: string[];
  description?: string;
  color?: string;
  active?: boolean;
}

export type ScholarPaperSource =
  | "openalex"
  | "pubmed"
  | "europepmc"
  | "crossref"
  | "arxiv"
  | "biorxiv"
  | "medrxiv"
  | "semantic_scholar"
  | "native_rag"
  | "codex"
  | "manual";

export interface JournalMetrics {
  canonicalName: string;
  issn: string;
  casZone: number | null; // 1 | 2 | 3 | 4
  casTop: boolean;
  casCategory: string;
  impactFactor: number | null; // Clarivate JCR IF
  jcrQuartile: string; // "Q1" | "Q2" | "Q3" | "Q4" | ""
  twoYrCitedness: number | null; // OpenAlex 2yr_mean_citedness fallback
  source: "cas_jcr_bundled" | "openalex_cache" | string;
  edition: string;
}

export interface JournalEnrichReport {
  totalPapers: number;
  matchedLocal: number;
  queriedRemote: number;
  matchedRemote: number;
  newlyCached: number;
  bundledJournalCount: number;
}

export interface ScholarPaper {
  id: string;
  scholarId: string | null;
  scholarName: string | null;
  topicId: string | null;
  externalId: string;
  title: string;
  authors: string[];
  venue: string;
  year: number | null;
  publishedDate: string;
  doi: string;
  url: string;
  pdfUrl: string;
  abstractText: string;
  abstractZh: string;
  aiSummary: string;
  keyTakeaway: string;
  relevanceScore: number;
  matchedTopics: string[];
  source: ScholarPaperSource | string;
  isRead: boolean;
  isStarred: boolean;
  importedToZotero: boolean;
  createdAt: string;
  journalMetrics?: JournalMetrics | null;
}

export interface ScholarPaperFilter {
  scholarId?: string | null;
  topic?: string | null;
  source?: string | null;
  unreadOnly?: boolean;
  starredOnly?: boolean;
  search?: string | null;
  limit?: number;
  lightweight?: boolean;
}

export interface CapturePaperInput {
  urlOrTitle: string;
  whyRead?: string;
  scholarId?: string | null;
  topicId?: string | null;
}

export interface TranslateAbstractInput {
  paperId?: string | null;
  title?: string | null;
  abstractText: string;
  model?: string | null;
  provider?: AiProviderMode | string | null;
}

export interface TranslateAbstractResponse {
  abstractZh: string;
  model: string;
  durationMs: number;
}

export type PatrolMode = "openalex" | "codex" | "hybrid" | "native_rag";
export type PatrolStatus = "running" | "completed" | "failed" | "cancelled";

export interface PatrolRun {
  id: string;
  mode: PatrolMode;
  status: PatrolStatus;
  scholarsChecked: number;
  newPapersCount: number;
  summaryMarkdown: string;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
}

// ============================================================
// Module 2: Idea Vault
// ============================================================
export type IdeaStatus = "inbox" | "kept" | "organized" | "discarded";
export type IdeaPriority = "low" | "medium" | "high";

export interface Idea {
  id: string;
  title: string;
  content: string;
  status: IdeaStatus;
  researchLine: string;
  tags: string[];
  source: string;
  priority: IdeaPriority;
  linkedZoteroKey: string | null;
  linkedLabId: string | null;
  organizedMarkdown: string;
  imagePath?: string;
  createdAt: string;
  updatedAt: string;
}

export interface IdeaInput {
  title: string;
  content?: string;
  status?: IdeaStatus;
  researchLine?: string;
  tags?: string[];
  source?: string;
  priority?: IdeaPriority;
  linkedZoteroKey?: string | null;
  linkedLabId?: string | null;
  imagePath?: string;
}

export interface IdeaPatch {
  title?: string;
  content?: string;
  status?: IdeaStatus;
  researchLine?: string;
  tags?: string[];
  source?: string;
  priority?: IdeaPriority;
  linkedZoteroKey?: string | null;
  linkedLabId?: string | null;
  organizedMarkdown?: string;
  imagePath?: string;
}

// ============================================================
// Module 3: Research Timeline & Submissions
// ============================================================
export type TimelineEventType = "milestone" | "submission" | "meeting" | "deadline";
export type TimelineStatus =
  | "planned"
  | "in_progress"
  | "submitted"
  | "under_review"
  | "revision"
  | "accepted"
  | "completed"
  | "missed";

export interface TimelineEvent {
  id: string;
  eventType: TimelineEventType;
  title: string;
  subtitle: string;
  targetDate: string; // YYYY-MM-DD
  endDate: string | null;
  researchLine: string;
  venue: string;
  tierTags: string[];
  acceptanceRate: string;
  starred: boolean;
  status: TimelineStatus;
  progress: number; // 0..100
  notes: string;
  linkedIdeaId: string | null;
  linkedLabId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TimelineEventInput {
  id?: string | null;
  eventType: TimelineEventType;
  title: string;
  subtitle?: string;
  targetDate: string;
  endDate?: string | null;
  researchLine?: string;
  venue?: string;
  tierTags?: string[];
  acceptanceRate?: string;
  starred?: boolean;
  status?: TimelineStatus;
  progress?: number;
  notes?: string;
  linkedIdeaId?: string | null;
  linkedLabId?: string | null;
}

// ============================================================
// Module 4: Zotero & AI Reader
// ============================================================
export type ZoteroWriteMode = "direct_sqlite" | "web_api" | "queued";

export interface ZoteroStatus {
  zoteroDir: string;
  dbExists: boolean;
  zoteroRunning: boolean;
  localApiOnline: boolean;
  writeMode: ZoteroWriteMode;
  pendingWritesCount: number;
  totalItems: number;
  totalCollections: number;
  lastSnapshotAt: string | null;
}

export interface ZoteroCollection {
  collectionId: number;
  key: string;
  name: string;
  parentKey: string | null;
  itemCount: number;
}

export interface ZoteroItemFilter {
  collectionKey?: string | null;
  tag?: string | null;
  search?: string | null;
  pdfOnly?: boolean;
}

export interface ZoteroItemSummary {
  itemId: number;
  key: string;
  itemType: string;
  title: string;
  authors: string[];
  year: string;
  venue: string;
  doi: string;
  abstractNote: string;
  url: string;
  tags: string[];
  dateAdded: string;
  dateModified: string;
  primaryPdfKey: string | null;
  primaryPdfFilePath: string | null;
  annotationCount: number;
  noteCount: number;
  pendingWritesCount: number;
}

export interface ZoteroAttachment {
  itemId: number;
  key: string;
  filename: string;
  contentType: string;
  absolutePath: string | null;
  existsOnDisk: boolean;
  hasFulltextCache: boolean;
}

export interface ZoteroAnnotationPosition {
  pageIndex: number; // 0-based
  rects: [number, number, number, number][]; // PDF bottom-left pts [x1, y1, x2, y2]
}

export type ZoteroAnnotationType =
  | "highlight"
  | "note"
  | "image"
  | "ink"
  | "underline"
  | "text";

export type ZoteroSyncStatus = "synced" | "unsynced_local" | "pending";

export interface ZoteroAnnotation {
  key: string; // Zotero 8-char key or "pending:<uuid>"
  pendingWriteId: string | null;
  syncStatus: ZoteroSyncStatus;
  parentAttachmentKey: string;
  annotationType: ZoteroAnnotationType;
  text: string | null;
  comment: string | null;
  color: string; // Hex e.g. "#ffd400"
  pageLabel: string;
  sortIndex: string;
  position: ZoteroAnnotationPosition;
  dateAdded: string;
  dateModified: string;
}

export interface ZoteroNote {
  key: string; // Zotero 8-char key or "pending:<uuid>"
  pendingWriteId: string | null;
  syncStatus: ZoteroSyncStatus;
  parentItemKey: string;
  title: string;
  noteHtml: string;
  tags: string[];
  dateAdded: string;
  dateModified: string;
}

export interface ZoteroItemDetail {
  summary: ZoteroItemSummary;
  attachments: ZoteroAttachment[];
  annotations: ZoteroAnnotation[];
  notes: ZoteroNote[];
  fulltextExcerpt: string | null;
}

export interface CreateAnnotationInput {
  parentItemKey: string;
  parentAttachmentKey: string;
  annotationType: "highlight" | "underline" | "note" | "image";
  text?: string | null;
  comment?: string | null;
  color: string;
  pageLabel: string;
  pageHeightPt: number;
  charOffset?: number;
  position: ZoteroAnnotationPosition;
  tags?: string[];
}

export interface UpdateAnnotationInput {
  key: string;
  pendingWriteId?: string | null;
  comment?: string | null;
  color?: string | null;
}

export interface CreateNoteInput {
  parentItemKey: string;
  title: string;
  contentMarkdownOrHtml: string;
  isHtml?: boolean;
  tags?: string[];
}

export interface DeleteAnnotationInput {
  key: string;
  parentItemKey: string;
  pendingWriteId?: string | null;
}

export interface DeleteAnnotationResult {
  deletedKey: string;
  mode: "cancelled_pending" | "web_api" | "direct_sqlite" | "queued" | string;
  pendingWriteId?: string | null;
}

export interface SaveClipImageInput {
  imageBase64: string;
  prefix?: string | null;
}

export interface SaveClipImageResult {
  filePath: string;
}

export type ZoteroPendingWriteType = "annotation" | "note" | "delete_annotation";
export type ZoteroPendingWriteStatus = "pending" | "synced" | "failed" | "cancelled";

export interface ZoteroPendingWrite {
  id: string;
  writeType: ZoteroPendingWriteType;
  targetItemKey: string;
  targetAttachmentKey: string | null;
  payloadJson: string;
  status: ZoteroPendingWriteStatus;
  zoteroCreatedKey: string | null;
  errorMessage: string | null;
  createdAt: string;
  syncedAt: string | null;
}

export interface ZoteroFlushResult {
  flushed: number;
  failed: number;
  remaining: number;
  writeModeUsed: "direct_sqlite" | "web_api" | "blocked";
  blockedReason: string | null;
  backupPath: string | null;
  errors: string[];
}

// ============================================================
// Codex CLI & Paper Chat
// ============================================================
export interface CodexStatus {
  binaryPath: string;
  binaryExists: boolean;
  version: string | null;
  authenticated: boolean;
  authMode: CodexAuthMode | string;
  authSummary: string;
  configuredModel: string;
  configuredEffort: string;
  mcpEnabled: boolean;
}

export interface CodexRunHandle {
  runId: string;
  sessionKey: string;
}

export interface ZoteroMessage {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "system";
  content: string;
  quotedText: string | null;
  quotedPage: number | null;
  quotedImagePath?: string | null;
  usage: CodexUsage | null;
  createdAt: string;
}

export interface ZoteroSessionDetail {
  sessionId: string | null;
  zoteroItemKey: string;
  codexThreadId: string | null;
  model: string;
  reasoningEffort: string;
  useMcp: boolean;
  messages: ZoteroMessage[];
}

export interface PaperChatInput {
  zoteroItemKey: string;
  attachmentKey?: string | null;
  message: string;
  quotedText?: string | null;
  quotedPage?: number | null;
  quotedImageBase64?: string | null;
  useMcp?: boolean;
  model?: string | null;
  provider?: AiProviderMode | string | null;
  enableWebSearch?: boolean | null;
  reasoningEffort?: ReasoningEffort | null;
}

export interface CodexQuickPromptInput {
  sessionKey: string;
  prompt: string;
  useMcp?: boolean;
  model?: string | null;
  provider?: AiProviderMode | string | null;
  reasoningEffort?: ReasoningEffort;
}

// ============================================================
// Module 5: Lab SOPs, Experiment Logs & Daily Notes
// ============================================================
export type LabCategory = "wet" | "dry";

export interface LabSopSeedReport {
  inserted: number;
  skipped: number;
  total: number;
  insertedTitles: string[];
}

export interface LabSopStep {
  step: number;
  title: string;
  purpose: string;
  operation: string;
  params: string;
  notes: string;
}

export interface LabSop {
  id: string;
  category: LabCategory;
  groupName: string;
  title: string;
  tags: string[];
  summary: string;
  objective: string;
  principle: string;
  sampleTypes: string;
  reagentsOrEnv: string;
  steps: LabSopStep[];
  version: string;
  createdAt: string;
  updatedAt: string;
}

export interface LabSopInput {
  id?: string | null;
  category: LabCategory;
  groupName: string;
  title: string;
  tags?: string[];
  summary?: string;
  objective?: string;
  principle?: string;
  sampleTypes?: string;
  reagentsOrEnv?: string;
  steps: LabSopStep[];
  version?: string;
}

export interface LabSopBatchDeleteResult {
  deletedCount: number;
  deletedIds: string[];
  notFoundIds: string[];
}

export interface LabSopBatchUpdatePayload {
  ids: string[];
  category?: LabCategory;
  groupName?: string;
  version?: string;
  replaceTags?: string[];
  addTags?: string[];
  removeTags?: string[];
}

export interface LabSopBatchUpdateResult {
  updatedCount: number;
  updatedIds: string[];
  notFoundIds: string[];
  updatedSops: LabSop[];
}

export interface LabLogStepCheck {
  step: number;
  checked: boolean;
  actualParams: string;
  note: string;
}

export type LabLogStatus = "planned" | "running" | "completed" | "failed" | "archived";

export interface LabLog {
  id: string;
  sopId: string | null;
  sopTitle: string | null;
  title: string;
  date: string; // YYYY-MM-DD
  researchLine: string;
  status: LabLogStatus;
  stepChecks: LabLogStepCheck[];
  observations: string;
  conclusions: string;
  nextActions: string;
  linkedTimelineId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LabLogInput {
  id?: string | null;
  sopId?: string | null;
  title: string;
  date: string;
  researchLine?: string;
  status?: LabLogStatus;
  stepChecks?: LabLogStepCheck[];
  observations?: string;
  conclusions?: string;
  nextActions?: string;
  linkedTimelineId?: string | null;
}

export type LabMentionKind = "log" | "sop";

export interface LabMentionRef {
  kind: LabMentionKind | string;
  id: string;
  title: string;
}

export interface LabDailyNote {
  id: string;
  date: string; // YYYY-MM-DD
  content: string;
  mentions: LabMentionRef[];
  researchLine: string;
  moodTag: string;
  createdAt: string;
  updatedAt: string;
}

export interface LabDailyNoteInput {
  id?: string | null;
  date: string; // YYYY-MM-DD
  content: string;
  mentions?: LabMentionRef[];
  researchLine?: string;
  moodTag?: string;
}

// ============================================================
// Module 7: Lab Accounting & Expense Tracking
// ============================================================
export type ExpenseCategory =
  | "reagent"
  | "consumable"
  | "antibody"
  | "kit"
  | "equipment"
  | "service"
  | "animal"
  | "software"
  | "other";

export type ExpenseStatus = "planned" | "ordered" | "purchased" | "reimbursed";

export type ExpenseCurrency = "CNY" | "USD" | "EUR" | "GBP" | "JPY";

export interface ExpenseFilter {
  researchLine?: string;
  researchLines?: string[];
  category?: string;
  status?: string;
  currency?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

export interface Expense {
  id: string;
  itemName: string;
  researchLine: string;
  category: ExpenseCategory | string;
  vendor: string;
  catalogNo: string;
  spec: string;
  experimentPurpose: string;
  linkedSopId?: string | null;
  linkedLogId?: string | null;
  sopTitle?: string | null;
  logTitle?: string | null;
  productUrl: string;
  imagePath: string;
  imageSourceUrl: string;
  deliveryNotePath: string;
  unitPrice: number;
  quantity: number;
  totalAmount: number;
  currency: string;
  purchaseDate: string;
  status: ExpenseStatus | string;
  invoiceNo: string;
  notes: string;
  createdAt: string;
  updatedAt: string;
}

export interface ExpenseInput {
  id?: string | null;
  itemName: string;
  researchLine?: string;
  category?: string;
  vendor?: string;
  catalogNo?: string;
  spec?: string;
  experimentPurpose?: string;
  linkedSopId?: string | null;
  linkedLogId?: string | null;
  productUrl?: string;
  imagePath?: string;
  imageSourceUrl?: string;
  deliveryNotePath?: string;
  unitPrice?: number;
  quantity?: number;
  totalAmount?: number | null;
  currency?: string;
  purchaseDate?: string;
  status?: string;
  invoiceNo?: string;
  notes?: string;
}

export interface ExpenseCurrencyTotal {
  currency: string;
  totalAmount: number;
  count: number;
}

export interface ExpenseLineBreakdown {
  researchLine: string;
  currency: string;
  totalAmount: number;
  count: number;
}

export interface ExpenseCategoryBreakdown {
  category: string;
  currency: string;
  totalAmount: number;
  count: number;
}

export interface ExpenseStatusBreakdown {
  status: string;
  currency: string;
  totalAmount: number;
  count: number;
}

export interface ExpenseMonthBreakdown {
  month: string;
  currency: string;
  totalAmount: number;
  count: number;
}

export interface ExpenseSummary {
  totalCount: number;
  currencyTotals: ExpenseCurrencyTotal[];
  byResearchLine: ExpenseLineBreakdown[];
  byCategory: ExpenseCategoryBreakdown[];
  byStatus: ExpenseStatusBreakdown[];
  byMonth: ExpenseMonthBreakdown[];
}

export interface ExpenseFetchMetaInput {
  url: string;
  expenseId?: string | null;
}

export interface ExpenseProductMetaResult {
  ok: boolean;
  localImagePath?: string | null;
  imageSourceUrl: string;
  candidateImages: string[];
  suggestedName: string;
  suggestedVendor: string;
  suggestedCatalogNo: string;
  suggestedSpec: string;
  suggestedPrice?: number | null;
  suggestedCurrency: string;
  message: string;
}

export interface ExpenseSaveImageInput {
  expenseId?: string | null;
  imageSource: string;
}

export interface ExpenseImageResult {
  imagePath: string;
  imageSourceUrl: string;
}

export interface ExpenseSaveDeliveryNoteInput {
  expenseId?: string | null;
  source: string;
}

export interface ExpenseDeliveryNoteResult {
  deliveryNotePath: string;
  fileType: "image" | "pdf" | "" | string;
}

export interface ExpensePdfExportInput {
  outputPath: string;
  filter?: ExpenseFilter | null;
  title?: string | null;
  locale?: string | null;
  includeImages?: boolean;
  includeNotes?: boolean;
  orientation?: "landscape" | "portrait" | string | null;
}

export interface ExpensePdfExportResult {
  ok: boolean;
  outputPath: string;
  rowCount: number;
  fileSizeBytes: number;
  engine: string;
  fallbackRecommended: boolean;
  message: string;
}

// ============================================================
// Local Storage Maintenance & Data Reset
// ============================================================
export type StorageUsageCategoryKey =
  | "database"
  | "lab_media"
  | "expense_media"
  | "clip_media"
  | "avatars"
  | "oa_pdfs"
  | "zotero_snapshot"
  | "backups"
  | "updates_temp"
  | "other";

export interface StorageUsageCategory {
  key: StorageUsageCategoryKey | string;
  labelZh: string;
  labelEn: string;
  bytes: number;
  fileCount: number;
  percentage: number;
  reclaimableBytes: number;
}

export interface LocalStorageUsageReport {
  totalBytes: number;
  totalFiles: number;
  reclaimableBytes: number;
  scannedAt: string;
  dataDir: string;
  cacheDir: string;
  categories: StorageUsageCategory[];
}

export interface CacheCategoryItem {
  id: string;
  labelZh: string;
  labelEn: string;
  descriptionZh: string;
  descriptionEn: string;
  fileCount: number;
  bytes: number;
  defaultSelected: boolean;
  sampleFiles: string[];
}

export interface UnusedCacheScanReport {
  totalBytes: number;
  totalFiles: number;
  scannedAt: string;
  dataDir: string;
  cacheDir: string;
  categories: CacheCategoryItem[];
}

export interface UnusedCacheCleanResult {
  freedBytes: number;
  deletedFiles: number;
  skippedFiles: number;
  errors: string[];
}

export interface LocalDataResetResult {
  deletedFiles: number;
  freedBytes: number;
  clearedTables: string[];
  warnings: string[];
  reinitialized: boolean;
}
