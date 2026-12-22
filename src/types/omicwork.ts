import type { CodexUsage } from "./orion";

export type { CodexUsage };

// ============================================================
// Orion Studio v1.8.4 — OmicWork TypeScript Contract
// Strictly aligned with Rust serde(rename_all = "camelCase") DTOs
// ============================================================

export type OmicWorkLanguage = "zh-CN" | "en-US";

export type DecisionStatus = "pending_human" | "decided" | "needs_changes";

export type AssetCategory = "data" | "code" | "result" | "file";

export type AssetRole =
  | "raw_data"
  | "cleaned_data"
  | "metadata"
  | "matrix"
  | "script"
  | "notebook"
  | "figure"
  | "result_table"
  | "report"
  | "other";

export type ArtifactStatus = "valid" | "stale";

export type AssetSource = "agent" | "scan";

export type PreviewableFileKind =
  | "markdown"
  | "image"
  | "table"
  | "code"
  | "json"
  | "text"
  | "pdf"
  | "binary"
  | "other";

export type NoteAuthor = "human" | "ai";

export type PendingFeedbackKind =
  | "decision_submitted"
  | "needs_changes"
  | "note_added"
  | "goal_updated";

export type OmicWorkTab =
  | "overview"
  | "data"
  | "code"
  | "results"
  | "notes"
  | "files";

export type McpHarnessId = "antigravity" | "codex" | "claude";
export type McpTransportMode = "stdio" | "http";

export const OMICWORK_MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MiB desktop IPC cap

export interface OmicWorkSessionSummary {
  id: string;
  projectId: string;
  title: string;
  goalTitle: string;
  taskDir: string | null;
  sourceHarness: string;
  pinned?: boolean;
  pinnedAt?: string | null;
  updatedAt: string;
  createdAt: string;
  pendingDecisions: number;
  needsChangesDecisions: number;
  staleResults: number;
  pendingFeedbackCount: number;
}

export interface OmicWorkProject {
  id: string;
  name: string;
  workspacePath: string;
  pinned: boolean;
  collapsed: boolean;
  createdAt: string;
  updatedAt: string;
  sessions: OmicWorkSessionSummary[];
}

export interface OmicWorkGoal {
  title: string;
  summary: string;
}

export interface DecisionOption {
  id: string;
  label: string;
  summary: string;
  pros: string[];
  cons: string[];
  impact: string;
}

export interface DecisionRevision {
  previousOption: string | null;
  newOption: string | null;
  statusAfter?: DecisionStatus | null;
  note?: string | null;
  feedback?: string | null;
  changedAt: string;
  source: string;
}

export interface DecisionNode {
  id: string;
  slug: string;
  title: string;
  background: string;
  status: DecisionStatus;
  options: DecisionOption[];
  recommendedOption: string | null;
  recommendationRationale: string;
  selectedOption: string | null;
  humanNote: string;
  changeRequest?: string | null;
  changeRequestedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  decidedAt: string | null;
  revisions?: DecisionRevision[];
}

export interface StaleReason {
  decisionId: string;
  decisionTitle?: string | null;
  previousOption: string | null;
  newOption: string | null;
  feedback?: string | null;
  viaPath: string[];
  reason: string;
  markedAt: string;
}

export interface BioAssetItem {
  id: string;
  category: AssetCategory;
  role: AssetRole | string;
  name: string;
  path: string;
  fileUri: string;
  description: string;
  dependsOn: string[];
  status: ArtifactStatus;
  staleReasons: StaleReason[];
  source: AssetSource;
  external: boolean;
  extension: string;
  language?: string | null;
  previewKind: PreviewableFileKind;
  exists: boolean;
  sizeBytes: number;
  updatedAt: string;
}

export interface ResultSections {
  questionAnswered: string;
  decisionsFollowed: string;
  findingsAndEvidence: string;
  nextAttention: string;
}

export interface ResultEvidenceRef {
  assetId: string;
  path: string;
  label: string;
  description?: string | null;
  category: AssetCategory;
  role: AssetRole | string;
  previewKind: PreviewableFileKind;
  fileUri: string;
  external: boolean;
  exists: boolean;
  sizeBytes: number;
}

export interface ResultItem {
  id: string;
  slug: string;
  title: string;
  status: ArtifactStatus;
  dependsOn: string[];
  summary: string;
  sections: ResultSections;
  assetIds: string[];
  evidences: ResultEvidenceRef[];
  staleReasons: StaleReason[];
  createdAt: string;
  updatedAt: string;
}

export interface NoteItem {
  id: string;
  author: NoteAuthor;
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

export interface PendingFeedbackItem {
  id: string;
  kind: PendingFeedbackKind | string;
  targetId: string;
  summary: string;
  detail: string;
  staleResultIds: string[];
  staleAssetIds: string[];
  createdAt: string;
  consumedAt?: string | null;
}

export interface OmicWorkCounts {
  totalDecisions: number;
  pendingDecisions: number;
  decidedDecisions: number;
  needsChangesDecisions: number;
  totalResults: number;
  validResults: number;
  staleResults: number;
  dataAssets: number;
  codeAssets: number;
  resultAssets: number;
  otherFiles: number;
  totalFiles: number;
  totalNotes: number;
  pendingFeedback: number;
}

export interface OmicWorkSessionDetail {
  id: string;
  projectId: string;
  projectName: string;
  title: string;
  workspace: string | null;
  taskDir: string | null;
  scanScopeLabel: string | null;
  scannedScopeDirs: string[];
  availableSubDirs: string[];
  language: OmicWorkLanguage | string;
  sourceHarness: string;
  goal: OmicWorkGoal;
  decisions: DecisionNode[];
  results: ResultItem[];
  assets: BioAssetItem[];
  notes: NoteItem[];
  pendingFeedback: PendingFeedbackItem[];
  counts: OmicWorkCounts;
  pendingDecisionIds: string[];
  needsChangesDecisionIds: string[];
  staleResultIds: string[];
  staleAssetIds: string[];
  pinned?: boolean;
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  lastMcpActivityAt?: string | null;
}

export interface OmicWorkDeleteFileCandidate {
  assetId: string;
  path: string;
  absPath: string;
  sizeBytes: number;
  category: string;
  role: string;
}

export interface OmicWorkDeleteSkippedFile {
  path: string;
  reason: string;
}

export interface OmicWorkDeleteFilesPreview {
  sessionId: string;
  sessionTitle: string;
  workspace: string | null;
  deletableFiles: OmicWorkDeleteFileCandidate[];
  totalDeletableCount: number;
  totalDeletableBytes: number;
  skippedSharedCount: number;
  skippedExternalCount: number;
  skippedMissingCount: number;
  skippedUnsafeCount: number;
  skippedFiles: OmicWorkDeleteSkippedFile[];
}

export interface OmicWorkDeleteSessionResult {
  sessionId: string;
  deleteFiles: boolean;
  deletedFileCount: number;
  deletedBytes: number;
  removedEmptyDirs: number;
  skippedFiles: OmicWorkDeleteSkippedFile[];
  failedFiles: OmicWorkDeleteSkippedFile[];
}

export interface ScanWorkspaceSummary {
  scannedCount: number;
  addedCount: number;
  updatedCount: number;
  prunedCount: number;
  truncated: boolean;
  scanScopeLabel: string;
  scannedScopeDirs: string[];
  rootOnly: boolean;
  note?: string | null;
}

export interface FilePreviewResult {
  sessionId: string;
  workspace: string | null;
  path: string;
  absPath?: string;
  name: string;
  fileUri: string;
  kind: PreviewableFileKind;
  language?: string | null;
  mimeType: string;
  sizeBytes: number;
  truncated: boolean;
  content?: string | null;
  dataUri?: string | null;
  tooLargeForInline?: boolean;
  message?: string | null;
}

export interface TablePreviewResult {
  sessionId: string;
  workspace: string | null;
  path: string;
  absPath?: string;
  name: string;
  fileUri: string;
  delimiter: string;
  headers: string[];
  rows: string[][];
  page: number;
  pageSize: number;
  totalRows: number;
  totalPages: number;
  startRow: number;
  endRow: number;
  hasPrev: boolean;
  hasNext: boolean;
  truncatedColumns?: boolean;
}

export interface OmicWorkDecisionMutationResult {
  session: OmicWorkSessionDetail;
  decision: DecisionNode;
  newlyStaleResults: string[];
  newlyStaleAssets: string[];
}

export interface OmicWorkScanCommandResult {
  session: OmicWorkSessionDetail;
  scanSummary: ScanWorkspaceSummary;
}

export interface OmicWorkClearScannedResult {
  session: OmicWorkSessionDetail;
  clearedCount: number;
}

export interface OmicWorkSaveNoteResult {
  session: OmicWorkSessionDetail;
  note: NoteItem | null;
}

export interface OmicWorkExportMarkdownResult {
  markdown: string;
  savedPath: string | null;
}

export interface McpConfigExport {
  harness: string;
  transport: string;
  configPath: string;
  snippet: string;
}

export interface HarnessItemStatus {
  harness: string;
  displayName: string;
  configPath: string;
  configExists: boolean;
  configured: boolean;
  configuredTransport: string | null;
  configuredTarget: string | null;
  skillPath: string;
  skillInstalled: boolean;
  stdioSnippet: string;
  httpSnippet: string;
}

export interface HarnessConfigStatus {
  stdioBinaryPath: string;
  stdioBinaryExists: boolean;
  httpUrl: string;
  httpPort: number;
  httpEnabled: boolean;
  antigravity: HarnessItemStatus;
  codex: HarnessItemStatus;
  claude: HarnessItemStatus;
  exports: McpConfigExport[];
}

export interface McpServerStatus {
  httpEnabled: boolean;
  httpRunning: boolean;
  httpPort: number;
  httpUrl: string;
  stdioBinaryPath: string;
  stdioBinaryExists: boolean;
  lastError?: string | null;
  harnessStatus: HarnessConfigStatus;
}

export interface McpInstallHarnessResult {
  ok: boolean;
  message: string;
  configPath: string;
  skillPath: string | null;
  status?: McpServerStatus;
}

export interface OmicWorkUpdatedEvent {
  projectId?: string | null;
  sessionId?: string | null;
  reason?: string | null;
  source?: string | null;
}

export interface OmicWorkDeletePendingFeedbackResult {
  session: OmicWorkSessionDetail;
  deletedFeedbackId: string;
  restoredDecisionId: string | null;
  restoredDecisionStatus: DecisionStatus | string | null;
  clearedStaleResults: string[];
  clearedStaleAssets: string[];
}

export type OmicWorkAiTaskKind =
  | "summarize_step"
  | "organize_milestone"
  | "ask";

export interface OmicWorkAiTaskInput {
  requestId: string;
  sessionId: string;
  taskKind: OmicWorkAiTaskKind;
  userPrompt?: string;
  providerOverride?: string;
  modelOverride?: string;
  focusDecisionId?: string;
  focusMilestoneId?: string;
}

export interface OmicWorkMilestoneDraft {
  milestoneId?: string | null;
  title: string;
  summary: string;
  dependsOn: string[];
  questionAnswered: string;
  decisionsFollowed?: string | null;
  findingsAndEvidence: string;
  nextAttention: string;
  evidencePaths: string[];
}

export type OmicWorkAiStreamKind =
  | "delta"
  | "replace"
  | "status"
  | "tool"
  | "usage"
  | "done"
  | "error";

export interface OmicWorkAiStreamEvent {
  requestId: string;
  sessionId: string;
  kind: OmicWorkAiStreamKind;
  text?: string;
  toolName?: string;
  status?: string;
  usage?: CodexUsage;
  milestoneDraft?: OmicWorkMilestoneDraft;
  error?: string;
  cancelled?: boolean;
  provider?: string;
  model?: string;
  durationMs?: number;
}

export interface OmicWorkAiTaskResult {
  requestId: string;
  sessionId: string;
  taskKind: OmicWorkAiTaskKind;
  provider: string;
  model: string;
  text: string;
  milestoneDraft?: OmicWorkMilestoneDraft | null;
  usage?: CodexUsage | null;
  durationMs: number;
}

export interface OmicWorkApplyMilestoneDraftInput {
  sessionId: string;
  draft: OmicWorkMilestoneDraft;
}

export interface OmicWorkApplyMilestoneResult {
  session: OmicWorkSessionDetail;
  result: ResultItem;
}
