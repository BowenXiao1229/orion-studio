import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { open as openShell } from "@tauri-apps/plugin-shell";
import type {
  AcademicSearchInput,
  AcademicSearchResponse,
  AgyStatus,
  AiModelsResponse,
  AiProviderMode,
  AiProviderStatus,
  AppSettings,
  CapturePaperInput,
  CitationExportInput,
  CitationExportResponse,
  CodexAuthDonePayload,
  CodexAuthEvent,
  CodexDonePayload,
  CodexErrorPayload,
  CodexLoginHandle,
  CodexLoginMode,
  CodexQuickPromptInput,
  CodexRunHandle,
  CodexStatus,
  CodexStreamEvent,
  ConvertedArticleId,
  CreateAnnotationInput,
  CreateNoteInput,
  CustomApiTestInput,
  CustomApiTestResponse,
  DashboardOverview,
  DeleteAnnotationInput,
  DeleteAnnotationResult,
  DownloadOaPdfInput,
  Expense,
  ExpenseDeliveryNoteResult,
  ExpenseFetchMetaInput,
  ExpenseFilter,
  ExpenseImageResult,
  ExpenseInput,
  ExpensePdfExportInput,
  ExpensePdfExportResult,
  ExpenseProductMetaResult,
  ExpenseSaveDeliveryNoteInput,
  ExpenseSaveImageInput,
  ExpenseSummary,
  GithubUpdateInfo,
  Idea,
  IdeaInput,
  IdeaPatch,
  IdeaStatus,
  JournalEnrichReport,
  JournalMetrics,
  LabCategory,
  LabDailyNote,
  LabDailyNoteInput,
  LabLog,
  LabLogInput,
  LabLogStatus,
  LabSop,
  LabSopInput,
  LabSopSeedReport,
  LocalDataResetResult,
  LocalStorageUsageReport,
  MeshTermEntry,
  OaPdfDownloadResult,
  OaPdfResolveResult,
  OpenAlexAuthorCandidate,
  PaperChatInput,
  PaperLookupResult,
  PatrolRun,
  ResearchTopic,
  ResearchTopicInput,
  ResolveOaPdfInput,
  SaveClipImageInput,
  SaveClipImageResult,
  Scholar,
  ScholarAiSearchInput,
  ScholarAiSearchResponse,
  ScholarAvatarResolveInput,
  ScholarAvatarResolveResult,
  ScholarInput,
  ScholarPaper,
  ScholarPaperFilter,
  ScholarSearchCandidate,
  StartUpdateInput,
  TimelineEvent,
  TimelineEventInput,
  TimelineEventType,
  TopicRenameResult,
  TranslateAbstractInput,
  TranslateAbstractResponse,
  UnusedCacheCleanResult,
  UnusedCacheScanReport,
  UpdateAnnotationInput,
  UpdateProgressEvent,
  ZoteroAnnotation,
  ZoteroCollection,
  ZoteroFlushResult,
  ZoteroItemDetail,
  ZoteroItemFilter,
  ZoteroItemSummary,
  ZoteroNote,
  ZoteroPendingWrite,
  ZoteroSessionDetail,
  ZoteroStatus,
} from "../types/orion";

// ============================================================
// Runtime Detection & Platform Helpers
// ============================================================
export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function assertTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error(`Tauri runtime unavailable (command "${cmd}" requires Orion Studio desktop app).`),
    );
  }
  return invoke<T>(cmd, args);
}

export function convertAssetUrl(filePath: string): string {
  if (!isTauriRuntime()) return filePath;
  return convertFileSrc(filePath);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!trimmed) return;
  if (isTauriRuntime()) {
    try {
      await openShell(trimmed);
      return;
    } catch {
      // Fallback to browser window.open if shell plugin rejects
    }
  }
  if (typeof window !== "undefined") {
    window.open(trimmed, "_blank", "noopener,noreferrer");
  }
}

export async function pickDirectory(defaultPath?: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await openDialog({
    directory: true,
    multiple: false,
    defaultPath: defaultPath || undefined,
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickFile(options?: {
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await openDialog({
    directory: false,
    multiple: false,
    defaultPath: options?.defaultPath,
    filters: options?.filters,
  });
  return typeof selected === "string" ? selected : null;
}

export async function saveFile(options?: {
  title?: string;
  defaultPath?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await saveDialog({
    title: options?.title,
    defaultPath: options?.defaultPath,
    filters: options?.filters,
  });
  return typeof selected === "string" && selected.trim() ? selected : null;
}

export async function openPath(
  targetPath: string,
  revealInFolder = false,
): Promise<boolean> {
  const trimmed = targetPath.trim();
  if (!trimmed || !isTauriRuntime()) return false;
  try {
    await expenseOpenPath(trimmed, revealInFolder);
    return true;
  } catch {
    return false;
  }
}

// ============================================================
// Tauri Event Subscriptions (AI Stream, Codex Auth & Tray Nav)
// ============================================================
const noopUnlisten: UnlistenFn = () => {};

export async function listenCodexEvent(
  handler: (payload: CodexStreamEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<CodexStreamEvent>("codex:event", (event) => handler(event.payload));
}

export async function listenCodexDone(
  handler: (payload: CodexDonePayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<CodexDonePayload>("codex:done", (event) => handler(event.payload));
}

export async function listenCodexError(
  handler: (payload: CodexErrorPayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<CodexErrorPayload>("codex:error", (event) => handler(event.payload));
}

export async function listenCodexAuthEvent(
  handler: (payload: CodexAuthEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<CodexAuthEvent>("codex:auth-event", (event) => handler(event.payload));
}

export async function listenCodexAuthDone(
  handler: (payload: CodexAuthDonePayload) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<CodexAuthDonePayload>("codex:auth-done", (event) => handler(event.payload));
}

export async function listenOrionNavigate(
  handler: (tab: string) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<string>("orion:navigate", (event) => handler(event.payload));
}

export async function listenAppUpdateProgress(
  handler: (payload: UpdateProgressEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<UpdateProgressEvent>("orion:update-progress", (event) =>
    handler(event.payload),
  );
}

// ============================================================
// Desktop App & Tray
// ============================================================
export function appQuit(): Promise<void> {
  return assertTauri<void>("app_quit");
}

export function traySetLanguage(lang: string): Promise<void> {
  return assertTauri<void>("tray_set_language", { lang });
}

export function autostartGetStatus(): Promise<boolean> {
  return assertTauri<boolean>("autostart_get_status");
}

export function autostartSetEnabled(enabled: boolean): Promise<boolean> {
  return assertTauri<boolean>("autostart_set_enabled", { enabled });
}

export function appCheckGithubUpdate(force?: boolean): Promise<GithubUpdateInfo> {
  return assertTauri<GithubUpdateInfo>("app_check_github_update", {
    force: force ?? false,
  });
}

export function appStartUpdate(input: StartUpdateInput): Promise<void> {
  return assertTauri<void>("app_start_update", { input });
}

export function appCancelUpdate(): Promise<boolean> {
  return assertTauri<boolean>("app_cancel_update");
}

// ============================================================
// Dashboard & Settings
// ============================================================
export function dashboardGetOverview(): Promise<DashboardOverview> {
  return assertTauri<DashboardOverview>("dashboard_get_overview");
}

export function settingsGetAll(): Promise<AppSettings> {
  return assertTauri<AppSettings>("settings_get_all");
}

export function settingsUpdate(updates: Record<string, string>): Promise<AppSettings> {
  return assertTauri<AppSettings>("settings_update", { updates });
}

export function storageGetUsage(): Promise<LocalStorageUsageReport> {
  return assertTauri<LocalStorageUsageReport>("storage_get_usage");
}

export function storageScanUnusedCache(): Promise<UnusedCacheScanReport> {
  return assertTauri<UnusedCacheScanReport>("storage_scan_unused_cache");
}

export function storageCleanUnusedCache(
  categoryIds?: string[] | null,
): Promise<UnusedCacheCleanResult> {
  return assertTauri<UnusedCacheCleanResult>("storage_clean_unused_cache", {
    categoryIds: categoryIds ?? null,
  });
}

export function storageResetAllLocalData(): Promise<LocalDataResetResult> {
  return assertTauri<LocalDataResetResult>("storage_reset_all_local_data");
}

// ============================================================
// Module 1: Scholars, Topics & Native Multi-Source Patrol
// ============================================================
export function scholarList(): Promise<Scholar[]> {
  return assertTauri<Scholar[]>("scholar_list");
}

export function scholarUpsert(payload: ScholarInput): Promise<Scholar> {
  return assertTauri<Scholar>("scholar_upsert", { payload });
}

export function scholarDelete(id: string): Promise<void> {
  return assertTauri<void>("scholar_delete", { id });
}

export function scholarSearchOpenAlexAuthors(query: string): Promise<OpenAlexAuthorCandidate[]> {
  return assertTauri<OpenAlexAuthorCandidate[]>("scholar_search_openalex_authors", { query });
}

export function scholarSearchAuthors(params: {
  query: string;
  sources?: string[];
  affiliation?: string | null;
}): Promise<ScholarSearchCandidate[]> {
  return assertTauri<ScholarSearchCandidate[]>("scholar_search_authors", {
    query: params.query,
    sources: params.sources,
    affiliation: params.affiliation?.trim() || undefined,
  });
}

export function scholarSyncOpenAlex(options?: {
  scholarIds?: string[];
  daysBack?: number;
}): Promise<PatrolRun> {
  return assertTauri<PatrolRun>("scholar_sync_openalex", {
    scholarIds: options?.scholarIds,
    daysBack: options?.daysBack,
  });
}

export function scholarListPapers(filter?: ScholarPaperFilter): Promise<ScholarPaper[]> {
  return assertTauri<ScholarPaper[]>("scholar_list_papers", { filter });
}

export function scholarCapturePaper(payload: CapturePaperInput): Promise<ScholarPaper> {
  return assertTauri<ScholarPaper>("scholar_capture_paper", { payload });
}

export function scholarUpdatePaperFlags(params: {
  id: string;
  isRead?: boolean;
  isStarred?: boolean;
  importedToZotero?: boolean;
}): Promise<ScholarPaper> {
  return assertTauri<ScholarPaper>("scholar_update_paper_flags", {
    id: params.id,
    isRead: params.isRead,
    isStarred: params.isStarred,
    importedToZotero: params.importedToZotero,
  });
}

export function scholarBatchUpdatePaperFlags(params: {
  ids: string[];
  isRead?: boolean;
  isStarred?: boolean;
}): Promise<number> {
  return assertTauri<number>("scholar_batch_update_paper_flags", {
    ids: params.ids,
    isRead: params.isRead,
    isStarred: params.isStarred,
  });
}

export function scholarAiSearch(payload: ScholarAiSearchInput): Promise<ScholarAiSearchResponse> {
  return assertTauri<ScholarAiSearchResponse>("scholar_ai_search", { payload });
}

export function scholarResolveAvatar(
  payload: ScholarAvatarResolveInput,
): Promise<ScholarAvatarResolveResult> {
  return assertTauri<ScholarAvatarResolveResult>("scholar_resolve_avatar", { payload });
}

export function scholarSetAvatar(params: {
  scholarId: string;
  avatarSource: string;
}): Promise<Scholar> {
  return assertTauri<Scholar>("scholar_set_avatar", {
    scholarId: params.scholarId,
    avatarSource: params.avatarSource,
  });
}

export function journalLookupMetric(
  venue: string,
  allowRemote?: boolean,
): Promise<JournalMetrics | null> {
  return assertTauri<JournalMetrics | null>("journal_lookup_metric", {
    venue,
    allowRemote: allowRemote ?? false,
  });
}

export function scholarEnrichJournalMetrics(options?: {
  paperIds?: string[];
  forceRefresh?: boolean;
}): Promise<JournalEnrichReport> {
  return assertTauri<JournalEnrichReport>("scholar_enrich_journal_metrics", {
    paperIds: options?.paperIds,
    forceRefresh: options?.forceRefresh,
  });
}

export function topicList(): Promise<ResearchTopic[]> {
  return assertTauri<ResearchTopic[]>("topic_list");
}

export function topicUpsert(payload: ResearchTopicInput): Promise<ResearchTopic> {
  return assertTauri<ResearchTopic>("topic_upsert", { payload });
}

export function topicDelete(id: string): Promise<void> {
  return assertTauri<void>("topic_delete", { id });
}

export function topicRenameReferences(
  oldName: string,
  newName: string,
): Promise<TopicRenameResult> {
  return assertTauri<TopicRenameResult>("topic_rename_references", { oldName, newName });
}

export function patrolListRuns(limit?: number): Promise<PatrolRun[]> {
  return assertTauri<PatrolRun[]>("patrol_list_runs", { limit });
}

export function scholarRunCodexPatrol(options?: {
  daysBack?: number;
  useMcp?: boolean;
  topicIds?: string[];
  model?: string | null;
  provider?: AiProviderMode | string | null;
}): Promise<CodexRunHandle> {
  return assertTauri<CodexRunHandle>("scholar_run_codex_patrol", {
    daysBack: options?.daysBack,
    useMcp: options?.useMcp,
    topicIds: options?.topicIds,
    model: options?.model || undefined,
    provider: options?.provider || undefined,
  });
}

export function scholarTranslateAbstract(
  payload: TranslateAbstractInput,
): Promise<TranslateAbstractResponse> {
  return assertTauri<TranslateAbstractResponse>("scholar_translate_abstract", { payload });
}

// ============================================================
// Built-in Login-Free Academic Search, MeSH, IDs, OA PDF & Citations
// ============================================================
export function academicSearchPapers(
  payload: AcademicSearchInput,
): Promise<AcademicSearchResponse> {
  return assertTauri<AcademicSearchResponse>("academic_search_papers", { payload });
}

export function academicLookupMesh(term: string, limit?: number): Promise<MeshTermEntry[]> {
  return assertTauri<MeshTermEntry[]>("academic_lookup_mesh", {
    term,
    limit: limit ?? undefined,
  });
}

export function academicGetPaperById(
  identifier: string,
  expectedTitle?: string,
): Promise<PaperLookupResult> {
  return assertTauri<PaperLookupResult>("academic_get_paper_by_id", {
    identifier,
    expectedTitle: expectedTitle?.trim() || undefined,
  });
}

export function academicConvertIds(ids: string[]): Promise<ConvertedArticleId[]> {
  return assertTauri<ConvertedArticleId[]>("academic_convert_ids", { ids });
}

export function academicResolveOaPdf(payload: ResolveOaPdfInput): Promise<OaPdfResolveResult> {
  return assertTauri<OaPdfResolveResult>("academic_resolve_oa_pdf", { payload });
}

export function academicDownloadOaPdf(payload: DownloadOaPdfInput): Promise<OaPdfDownloadResult> {
  return assertTauri<OaPdfDownloadResult>("academic_download_oa_pdf", { payload });
}

export function academicExportCitation(
  payload: CitationExportInput,
): Promise<CitationExportResponse> {
  return assertTauri<CitationExportResponse>("academic_export_citation", { payload });
}

// ============================================================
// Module 2: Idea Vault
// ============================================================
export function ideaList(params?: {
  status?: IdeaStatus | string;
  search?: string;
  researchLine?: string;
}): Promise<Idea[]> {
  return assertTauri<Idea[]>("idea_list", {
    status: params?.status,
    search: params?.search,
    researchLine: params?.researchLine,
  });
}

export function ideaCreate(payload: IdeaInput): Promise<Idea> {
  return assertTauri<Idea>("idea_create", { payload });
}

export function ideaUpdate(id: string, payload: IdeaPatch): Promise<Idea> {
  return assertTauri<Idea>("idea_update", { id, payload });
}

export function ideaDelete(id: string): Promise<void> {
  return assertTauri<void>("idea_delete", { id });
}

export function ideaAiOrganize(
  ideaId: string,
  instruction?: string,
  model?: string | null,
  provider?: AiProviderMode | string | null,
): Promise<CodexRunHandle> {
  return assertTauri<CodexRunHandle>("idea_ai_organize", {
    ideaId,
    instruction,
    model: model || undefined,
    provider: provider || undefined,
  });
}

// ============================================================
// Module 3: Research Timeline & Submissions
// ============================================================
export function timelineList(params?: {
  eventType?: TimelineEventType | string;
  researchLine?: string;
}): Promise<TimelineEvent[]> {
  return assertTauri<TimelineEvent[]>("timeline_list", {
    eventType: params?.eventType,
    researchLine: params?.researchLine,
  });
}

export function timelineUpsert(payload: TimelineEventInput): Promise<TimelineEvent> {
  return assertTauri<TimelineEvent>("timeline_upsert", { payload });
}

export function timelineDelete(id: string): Promise<void> {
  return assertTauri<void>("timeline_delete", { id });
}

// ============================================================
// Module 5: Lab SOPs & Experiment Logs
// ============================================================
export function labSopList(params?: {
  category?: LabCategory | string;
  search?: string;
}): Promise<LabSop[]> {
  return assertTauri<LabSop[]>("lab_sop_list", {
    category: params?.category,
    search: params?.search,
  });
}

export function labSopUpsert(payload: LabSopInput): Promise<LabSop> {
  return assertTauri<LabSop>("lab_sop_upsert", { payload });
}

export function labSopDelete(id: string): Promise<void> {
  return assertTauri<void>("lab_sop_delete", { id });
}

export function labSopSyncBuiltin(): Promise<LabSopSeedReport> {
  return assertTauri<LabSopSeedReport>("lab_sop_sync_builtin");
}

export function labLogList(params?: {
  sopId?: string;
  status?: LabLogStatus | string;
  date?: string;
}): Promise<LabLog[]> {
  return assertTauri<LabLog[]>("lab_log_list", {
    sopId: params?.sopId,
    status: params?.status,
    date: params?.date,
  });
}

export function labLogUpsert(payload: LabLogInput): Promise<LabLog> {
  return assertTauri<LabLog>("lab_log_upsert", { payload });
}

export function labLogDelete(id: string): Promise<void> {
  return assertTauri<void>("lab_log_delete", { id });
}

export function labDailyNoteList(params?: {
  date?: string;
  limit?: number;
}): Promise<LabDailyNote[]> {
  return assertTauri<LabDailyNote[]>("lab_daily_note_list", {
    date: params?.date,
    limit: params?.limit,
  });
}

export function labDailyNoteUpsert(payload: LabDailyNoteInput): Promise<LabDailyNote> {
  return assertTauri<LabDailyNote>("lab_daily_note_upsert", { payload });
}

export function labDailyNoteDelete(id: string): Promise<void> {
  return assertTauri<void>("lab_daily_note_delete", { id });
}

// ============================================================
// Module 7: Lab Accounting & Expense Tracking
// ============================================================
export function expenseList(filter?: ExpenseFilter): Promise<Expense[]> {
  return assertTauri<Expense[]>("expense_list", { filter });
}

export function expenseUpsert(payload: ExpenseInput): Promise<Expense> {
  return assertTauri<Expense>("expense_upsert", { payload });
}

export function expenseDelete(id: string): Promise<void> {
  return assertTauri<void>("expense_delete", { id });
}

export function expenseGetSummary(filter?: ExpenseFilter): Promise<ExpenseSummary> {
  return assertTauri<ExpenseSummary>("expense_get_summary", { filter });
}

export function expenseFetchProductMeta(
  payload: ExpenseFetchMetaInput,
): Promise<ExpenseProductMetaResult> {
  return assertTauri<ExpenseProductMetaResult>("expense_fetch_product_meta", { payload });
}

export function expenseSaveImage(payload: ExpenseSaveImageInput): Promise<ExpenseImageResult> {
  return assertTauri<ExpenseImageResult>("expense_save_image", { payload });
}

export function expenseSaveDeliveryNote(
  payload: ExpenseSaveDeliveryNoteInput,
): Promise<ExpenseDeliveryNoteResult> {
  return assertTauri<ExpenseDeliveryNoteResult>("expense_save_delivery_note", { payload });
}

export function expenseExportPdf(
  payload: ExpensePdfExportInput,
): Promise<ExpensePdfExportResult> {
  return assertTauri<ExpensePdfExportResult>("expense_export_pdf", { payload });
}

export function expenseOpenPath(path: string, revealInFolder?: boolean): Promise<void> {
  return assertTauri<void>("expense_open_path", {
    path,
    revealInFolder: revealInFolder ?? false,
  });
}

export function expenseExportCsv(outputPath: string, csvContent: string): Promise<number> {
  return assertTauri<number>("expense_export_csv", { outputPath, csvContent });
}

// ============================================================
// Module 4: Zotero Reader & Safe Write-Back
// ============================================================
export function zoteroGetStatus(): Promise<ZoteroStatus> {
  return assertTauri<ZoteroStatus>("zotero_get_status");
}

export function zoteroListCollections(): Promise<ZoteroCollection[]> {
  return assertTauri<ZoteroCollection[]>("zotero_list_collections");
}

export function zoteroListItems(filter?: ZoteroItemFilter): Promise<ZoteroItemSummary[]> {
  return assertTauri<ZoteroItemSummary[]>("zotero_list_items", { filter });
}

export function zoteroGetItemDetail(itemKey: string): Promise<ZoteroItemDetail> {
  return assertTauri<ZoteroItemDetail>("zotero_get_item_detail", { itemKey });
}

export function zoteroReadPdfBase64(attachmentKey: string): Promise<string> {
  return assertTauri<string>("zotero_read_pdf_base64", { attachmentKey });
}

export function zoteroCreateAnnotation(payload: CreateAnnotationInput): Promise<ZoteroAnnotation> {
  return assertTauri<ZoteroAnnotation>("zotero_create_annotation", { payload });
}

export function zoteroUpdateAnnotation(payload: UpdateAnnotationInput): Promise<ZoteroAnnotation> {
  return assertTauri<ZoteroAnnotation>("zotero_update_annotation", { payload });
}

export function zoteroDeleteAnnotation(
  payload: DeleteAnnotationInput,
): Promise<DeleteAnnotationResult> {
  return assertTauri<DeleteAnnotationResult>("zotero_delete_annotation", { payload });
}

export function zoteroSaveClipImage(payload: SaveClipImageInput): Promise<SaveClipImageResult> {
  return assertTauri<SaveClipImageResult>("zotero_save_clip_image", { payload });
}

export function zoteroDeletePendingWrite(pendingWriteId: string): Promise<void> {
  return assertTauri<void>("zotero_delete_pending_write", { pendingWriteId });
}

export function zoteroCreateNote(payload: CreateNoteInput): Promise<ZoteroNote> {
  return assertTauri<ZoteroNote>("zotero_create_note", { payload });
}

export function zoteroListPendingWrites(itemKey?: string): Promise<ZoteroPendingWrite[]> {
  return assertTauri<ZoteroPendingWrite[]>("zotero_list_pending_writes", { itemKey });
}

export function zoteroFlushPendingWrites(): Promise<ZoteroFlushResult> {
  return assertTauri<ZoteroFlushResult>("zotero_flush_pending_writes");
}

// ============================================================
// Dual AI Provider, In-App Codex Auth & Paper Chat
// ============================================================
export function codexGetStatus(): Promise<CodexStatus> {
  return assertTauri<CodexStatus>("codex_get_status");
}

export function codexLoginStart(mode?: CodexLoginMode): Promise<CodexLoginHandle> {
  return assertTauri<CodexLoginHandle>("codex_login_start", {
    mode: mode ?? undefined,
  });
}

export function codexLoginCancel(): Promise<void> {
  return assertTauri<void>("codex_login_cancel");
}

export function codexLoginWithApiKey(apiKey: string): Promise<CodexStatus> {
  return assertTauri<CodexStatus>("codex_login_with_api_key", { apiKey });
}

export function codexLogout(): Promise<CodexStatus> {
  return assertTauri<CodexStatus>("codex_logout");
}

export function agyGetStatus(forceRefresh = false): Promise<AgyStatus> {
  return assertTauri<AgyStatus>("agy_get_status", { forceRefresh });
}

export function agyRefreshModels(): Promise<AiModelsResponse> {
  return assertTauri<AiModelsResponse>("agy_refresh_models");
}

export function agyLaunchLogin(binaryPath?: string): Promise<string> {
  return assertTauri<string>("agy_launch_login", {
    binaryPath: binaryPath?.trim() || undefined,
  });
}

export function aiGetStatus(): Promise<AiProviderStatus> {
  return assertTauri<AiProviderStatus>("ai_get_status");
}

export async function aiListModels(options?: {
  provider?: AiProviderMode | string;
  baseUrl?: string;
  apiKey?: string;
}): Promise<AiModelsResponse> {
  const args: Record<string, unknown> = {};
  if (options?.provider) args.provider = options.provider;
  if (options?.baseUrl?.trim()) args.baseUrl = options.baseUrl.trim();
  if (options?.apiKey?.trim()) args.apiKey = options.apiKey.trim();

  try {
    return await assertTauri<AiModelsResponse>("ai_list_models", args);
  } catch (firstErr) {
    if (!options?.provider || options.provider === "codex_cli") {
      try {
        return await assertTauri<AiModelsResponse>("codex_list_models");
      } catch {
        throw firstErr;
      }
    }
    throw firstErr;
  }
}

export function aiTestCustomApi(payload?: CustomApiTestInput): Promise<CustomApiTestResponse> {
  return assertTauri<CustomApiTestResponse>("ai_test_custom_api", {
    payload: payload ?? undefined,
  });
}

export function codexGetPaperSession(zoteroItemKey: string): Promise<ZoteroSessionDetail> {
  return assertTauri<ZoteroSessionDetail>("codex_get_paper_session", { zoteroItemKey });
}

export function codexResetPaperSession(zoteroItemKey: string): Promise<void> {
  return assertTauri<void>("codex_reset_paper_session", { zoteroItemKey });
}

export function codexSendPaperMessage(payload: PaperChatInput): Promise<CodexRunHandle> {
  return assertTauri<CodexRunHandle>("codex_send_paper_message", { payload });
}

export function codexQuickPrompt(payload: CodexQuickPromptInput): Promise<CodexRunHandle> {
  return assertTauri<CodexRunHandle>("codex_quick_prompt", { payload });
}

export function codexCancel(runId: string): Promise<void> {
  return assertTauri<void>("codex_cancel", { runId });
}

// ============================================================
// Grouped Namespace Convenience Export
// ============================================================
export const orionApi = {
  app: {
    quit: appQuit,
    setTrayLanguage: traySetLanguage,
    getAutoStart: autostartGetStatus,
    setAutoStart: autostartSetEnabled,
    checkGithubUpdate: appCheckGithubUpdate,
    listenNavigate: listenOrionNavigate,
  },
  dashboard: {
    getOverview: dashboardGetOverview,
  },
  settings: {
    getAll: settingsGetAll,
    update: settingsUpdate,
  },
  storage: {
    getUsage: storageGetUsage,
    scanUnusedCache: storageScanUnusedCache,
    cleanUnusedCache: storageCleanUnusedCache,
    resetAllLocalData: storageResetAllLocalData,
  },
  scholars: {
    list: scholarList,
    upsert: scholarUpsert,
    delete: scholarDelete,
    searchOpenAlexAuthors: scholarSearchOpenAlexAuthors,
    searchAuthors: scholarSearchAuthors,
    aiSearch: scholarAiSearch,
    resolveAvatar: scholarResolveAvatar,
    setAvatar: scholarSetAvatar,
    lookupJournalMetric: journalLookupMetric,
    enrichJournalMetrics: scholarEnrichJournalMetrics,
    syncOpenAlex: scholarSyncOpenAlex,
    listPapers: scholarListPapers,
    capturePaper: scholarCapturePaper,
    updatePaperFlags: scholarUpdatePaperFlags,
    batchUpdatePaperFlags: scholarBatchUpdatePaperFlags,
    listTopics: topicList,
    upsertTopic: topicUpsert,
    deleteTopic: topicDelete,
    renameTopicReferences: topicRenameReferences,
    listPatrolRuns: patrolListRuns,
    runCodexPatrol: scholarRunCodexPatrol,
    translateAbstract: scholarTranslateAbstract,
  },
  academic: {
    searchPapers: academicSearchPapers,
    lookupMesh: academicLookupMesh,
    getPaperById: academicGetPaperById,
    convertIds: academicConvertIds,
    resolveOaPdf: academicResolveOaPdf,
    downloadOaPdf: academicDownloadOaPdf,
    exportCitation: academicExportCitation,
  },
  ideas: {
    list: ideaList,
    create: ideaCreate,
    update: ideaUpdate,
    delete: ideaDelete,
    aiOrganize: ideaAiOrganize,
  },
  timeline: {
    list: timelineList,
    upsert: timelineUpsert,
    delete: timelineDelete,
  },
  lab: {
    listSops: labSopList,
    upsertSop: labSopUpsert,
    deleteSop: labSopDelete,
    syncBuiltinSops: labSopSyncBuiltin,
    listLogs: labLogList,
    upsertLog: labLogUpsert,
    deleteLog: labLogDelete,
    listDailyNotes: labDailyNoteList,
    upsertDailyNote: labDailyNoteUpsert,
    deleteDailyNote: labDailyNoteDelete,
  },
  expenses: {
    list: expenseList,
    upsert: expenseUpsert,
    delete: expenseDelete,
    getSummary: expenseGetSummary,
    fetchProductMeta: expenseFetchProductMeta,
    saveImage: expenseSaveImage,
    saveDeliveryNote: expenseSaveDeliveryNote,
    exportPdf: expenseExportPdf,
    openPath: expenseOpenPath,
    exportCsv: expenseExportCsv,
  },
  zotero: {
    getStatus: zoteroGetStatus,
    listCollections: zoteroListCollections,
    listItems: zoteroListItems,
    getItemDetail: zoteroGetItemDetail,
    readPdfBase64: zoteroReadPdfBase64,
    createAnnotation: zoteroCreateAnnotation,
    updateAnnotation: zoteroUpdateAnnotation,
    deleteAnnotation: zoteroDeleteAnnotation,
    saveClipImage: zoteroSaveClipImage,
    deletePendingWrite: zoteroDeletePendingWrite,
    createNote: zoteroCreateNote,
    listPendingWrites: zoteroListPendingWrites,
    flushPendingWrites: zoteroFlushPendingWrites,
  },
  ai: {
    getStatus: aiGetStatus,
    listModels: aiListModels,
    testCustomApi: aiTestCustomApi,
  },
  agy: {
    getStatus: agyGetStatus,
    refreshModels: agyRefreshModels,
    launchLogin: agyLaunchLogin,
  },
  codex: {
    getStatus: codexGetStatus,
    loginStart: codexLoginStart,
    loginCancel: codexLoginCancel,
    loginWithApiKey: codexLoginWithApiKey,
    logout: codexLogout,
    listModels: aiListModels,
    getPaperSession: codexGetPaperSession,
    resetPaperSession: codexResetPaperSession,
    sendPaperMessage: codexSendPaperMessage,
    quickPrompt: codexQuickPrompt,
    cancel: codexCancel,
    listenEvent: listenCodexEvent,
    listenDone: listenCodexDone,
    listenError: listenCodexError,
    listenAuthEvent: listenCodexAuthEvent,
    listenAuthDone: listenCodexAuthDone,
  },
} as const;
