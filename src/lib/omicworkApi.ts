import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./tauri";
import type {
  FilePreviewResult,
  McpHarnessId,
  McpInstallHarnessResult,
  McpServerStatus,
  McpTransportMode,
  OmicWorkAiStreamEvent,
  OmicWorkAiTaskInput,
  OmicWorkAiTaskResult,
  OmicWorkApplyMilestoneDraftInput,
  OmicWorkApplyMilestoneResult,
  OmicWorkClearScannedResult,
  OmicWorkDecisionMutationResult,
  OmicWorkDeleteFilesPreview,
  OmicWorkDeletePendingFeedbackResult,
  OmicWorkDeleteSessionResult,
  OmicWorkExportMarkdownResult,
  OmicWorkProject,
  OmicWorkSaveNoteResult,
  OmicWorkScanCommandResult,
  OmicWorkSessionDetail,
  OmicWorkUpdatedEvent,
  TablePreviewResult,
} from "../types/omicwork";

const noopUnlisten: UnlistenFn = () => {};

function invokeOmicWork<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new Error(`Tauri runtime unavailable (command "${cmd}" requires Orion Studio desktop app).`),
    );
  }
  return invoke<T>(cmd, args);
}

// ============================================================
// Event Subscription
// ============================================================

export async function listenOmicWorkUpdated(
  handler: (payload: OmicWorkUpdatedEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<OmicWorkUpdatedEvent>("omicwork:updated", (event) => {
    handler(event.payload ?? {});
  });
}

export async function listenOmicWorkAiStream(
  handler: (payload: OmicWorkAiStreamEvent) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) return noopUnlisten;
  return listen<OmicWorkAiStreamEvent>("omicwork://ai-stream", (event) => {
    if (event.payload) {
      handler(event.payload);
    }
  });
}

// ============================================================
// Projects & Sessions
// ============================================================

export function omicworkListProjects(params?: {
  includeSessions?: boolean;
  limitPerProject?: number;
}): Promise<OmicWorkProject[]> {
  return invokeOmicWork<OmicWorkProject[]>("omicwork_list_projects", {
    includeSessions: params?.includeSessions ?? true,
    limitPerProject: params?.limitPerProject ?? undefined,
  });
}

export function omicworkCreateProject(params: {
  workspacePath: string;
  name?: string;
}): Promise<OmicWorkProject> {
  return invokeOmicWork<OmicWorkProject>("omicwork_create_project", {
    workspacePath: params.workspacePath,
    name: params.name?.trim() || undefined,
  });
}

export function omicworkUpdateProject(params: {
  projectId: string;
  name?: string;
  pinned?: boolean;
  collapsed?: boolean;
}): Promise<OmicWorkProject> {
  return invokeOmicWork<OmicWorkProject>("omicwork_update_project", {
    projectId: params.projectId,
    name: params.name !== undefined ? params.name : undefined,
    pinned: params.pinned !== undefined ? params.pinned : undefined,
    collapsed: params.collapsed !== undefined ? params.collapsed : undefined,
  });
}

export function omicworkDeleteProject(projectId: string): Promise<void> {
  return invokeOmicWork<void>("omicwork_delete_project", { projectId });
}

export function omicworkGetSession(sessionId: string): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_get_session", { sessionId });
}

export function omicworkCreateSession(params: {
  projectId: string;
  title?: string;
  taskDir?: string;
}): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_create_session", {
    projectId: params.projectId,
    title: params.title?.trim() || undefined,
    taskDir: params.taskDir?.trim() || undefined,
  });
}

export function omicworkRenameSession(params: {
  sessionId: string;
  title: string;
}): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_rename_session", {
    sessionId: params.sessionId,
    title: params.title,
  });
}

export function omicworkPinSession(params: {
  sessionId: string;
  pinned: boolean;
}): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_pin_session", {
    sessionId: params.sessionId,
    pinned: params.pinned,
  });
}

export function omicworkPreviewSessionDeleteFiles(
  sessionId: string,
): Promise<OmicWorkDeleteFilesPreview> {
  return invokeOmicWork<OmicWorkDeleteFilesPreview>(
    "omicwork_preview_session_delete_files",
    { sessionId },
  );
}

export function omicworkDeleteSession(
  sessionId: string,
  deleteFiles = false,
): Promise<OmicWorkDeleteSessionResult> {
  return invokeOmicWork<OmicWorkDeleteSessionResult>("omicwork_delete_session", {
    sessionId,
    deleteFiles,
  });
}

// ============================================================
// Goal, Decisions, Notes & Feedback
// ============================================================

export function omicworkUpdateGoal(params: {
  sessionId: string;
  title: string;
  summary: string;
}): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_update_goal", {
    sessionId: params.sessionId,
    title: params.title,
    summary: params.summary,
  });
}

export function omicworkRequestDecisionChange(params: {
  sessionId: string;
  decisionId: string;
  feedback: string;
  newOption?: string;
}): Promise<OmicWorkDecisionMutationResult | OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkDecisionMutationResult | OmicWorkSessionDetail>(
    "omicwork_request_decision_change",
    {
      sessionId: params.sessionId,
      decisionId: params.decisionId,
      feedback: params.feedback,
      newOption: params.newOption?.trim() || undefined,
    },
  );
}

export function omicworkSaveNote(params: {
  sessionId: string;
  noteId?: string;
  title?: string;
  content?: string;
  tags?: string[];
  delete?: boolean;
}): Promise<OmicWorkSaveNoteResult | OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSaveNoteResult | OmicWorkSessionDetail>("omicwork_save_note", {
    sessionId: params.sessionId,
    noteId: params.noteId || undefined,
    title: params.title !== undefined ? params.title : undefined,
    content: params.content !== undefined ? params.content : undefined,
    tags: params.tags !== undefined ? params.tags : undefined,
    delete: params.delete ?? undefined,
  });
}

export function omicworkDeletePendingFeedback(params: {
  sessionId: string;
  feedbackId: string;
}): Promise<OmicWorkDeletePendingFeedbackResult> {
  return invokeOmicWork<OmicWorkDeletePendingFeedbackResult>(
    "omicwork_delete_pending_feedback",
    {
      sessionId: params.sessionId,
      feedbackId: params.feedbackId,
    },
  );
}

export function omicworkAcknowledgeFeedback(params: {
  sessionId: string;
  feedbackIds?: string[];
}): Promise<OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkSessionDetail>("omicwork_acknowledge_feedback", {
    sessionId: params.sessionId,
    feedbackIds: params.feedbackIds ?? undefined,
  });
}

export function omicworkBuildFeedbackPrompt(sessionId: string): Promise<string> {
  return invokeOmicWork<string>("omicwork_build_feedback_prompt", { sessionId });
}

export function omicworkExportMarkdown(params: {
  sessionId: string;
  targetPath?: string;
}): Promise<OmicWorkExportMarkdownResult> {
  return invokeOmicWork<OmicWorkExportMarkdownResult>("omicwork_export_markdown", {
    sessionId: params.sessionId,
    targetPath: params.targetPath?.trim() || undefined,
  });
}

// ============================================================
// Workspace Scanner, Previews & OS Path Actions
// ============================================================

export function omicworkScanWorkspace(params: {
  sessionId: string;
  subDir?: string;
}): Promise<OmicWorkScanCommandResult | OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkScanCommandResult | OmicWorkSessionDetail>(
    "omicwork_scan_workspace",
    {
      sessionId: params.sessionId,
      subDir: params.subDir?.trim() || undefined,
    },
  );
}

export function omicworkClearScanned(
  sessionId: string,
): Promise<OmicWorkClearScannedResult | OmicWorkSessionDetail> {
  return invokeOmicWork<OmicWorkClearScannedResult | OmicWorkSessionDetail>(
    "omicwork_clear_scanned",
    { sessionId },
  );
}

export function omicworkPreviewFile(params: {
  sessionId: string;
  path: string;
}): Promise<FilePreviewResult> {
  return invokeOmicWork<FilePreviewResult>("omicwork_preview_file", {
    sessionId: params.sessionId,
    path: params.path,
  });
}

export function omicworkPreviewTable(params: {
  sessionId: string;
  path: string;
  page?: number;
  pageSize?: number;
}): Promise<TablePreviewResult> {
  return invokeOmicWork<TablePreviewResult>("omicwork_preview_table", {
    sessionId: params.sessionId,
    path: params.path,
    page: params.page ?? 1,
    pageSize: params.pageSize ?? 50,
  });
}

export function omicworkOpenPath(path: string, revealInFolder = false): Promise<void> {
  return invokeOmicWork<void>("omicwork_open_path", {
    path,
    revealInFolder,
  });
}

// ============================================================
// MCP Server & Polling
// ============================================================

export function omicworkMcpGetStatus(): Promise<McpServerStatus> {
  return invokeOmicWork<McpServerStatus>("omicwork_mcp_get_status");
}

export function omicworkMcpUpdateConfig(params: {
  httpEnabled: boolean;
  httpPort: number;
}): Promise<McpServerStatus> {
  return invokeOmicWork<McpServerStatus>("omicwork_mcp_update_config", {
    httpEnabled: params.httpEnabled,
    httpPort: params.httpPort,
  });
}

export function omicworkMcpInstallHarness(params: {
  harness: McpHarnessId | string;
  transport: McpTransportMode | string;
  installSkill: boolean;
}): Promise<McpInstallHarnessResult> {
  return invokeOmicWork<McpInstallHarnessResult>("omicwork_mcp_install_harness", {
    harness: params.harness,
    transport: params.transport,
    installSkill: params.installSkill,
  });
}

export function omicworkGetDbRevision(): Promise<number> {
  return invokeOmicWork<number>("omicwork_get_db_revision");
}

// ============================================================
// Built-in AI Tasks (Codex CLI / Antigravity / Custom API)
// ============================================================

export function omicworkRunAiTask(
  input: OmicWorkAiTaskInput,
): Promise<OmicWorkAiTaskResult> {
  return invokeOmicWork<OmicWorkAiTaskResult>("omicwork_run_ai_task", {
    payload: input,
  });
}

export function omicworkCancelAiTask(requestId: string): Promise<boolean> {
  return invokeOmicWork<boolean>("omicwork_cancel_ai_task", {
    requestId,
  });
}

export function omicworkApplyMilestoneDraft(
  params: OmicWorkApplyMilestoneDraftInput,
): Promise<OmicWorkApplyMilestoneResult> {
  return invokeOmicWork<OmicWorkApplyMilestoneResult>(
    "omicwork_apply_milestone_draft",
    {
      payload: params,
    },
  );
}

// ============================================================
// Shared Frontend Helpers
// ============================================================

export function extractSessionDetail(
  res:
    | OmicWorkSessionDetail
    | OmicWorkDecisionMutationResult
    | OmicWorkDeletePendingFeedbackResult
    | OmicWorkApplyMilestoneResult
    | OmicWorkScanCommandResult
    | OmicWorkClearScannedResult
    | OmicWorkSaveNoteResult,
): OmicWorkSessionDetail {
  if ("session" in res && res.session) {
    return res.session;
  }
  return res as OmicWorkSessionDetail;
}

export function formatOmicBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Compact Codex-style relative age: 5m, 21h, 2d, 12d, 3mo */
export function formatCompactAge(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

export function resolveOmicOpenTarget(
  path: string,
  workspace?: string | null,
  fileUri?: string | null,
): string {
  const uri = fileUri?.trim();
  if (uri && uri.toLowerCase().startsWith("file://")) {
    return uri;
  }
  const raw = path.trim();
  if (!raw) return "";
  if (/^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("/") || raw.startsWith("\\\\")) {
    return raw;
  }
  const ws = workspace?.trim();
  if (!ws) return raw;
  const sep = ws.includes("\\") ? "\\" : "/";
  const cleanWs = ws.replace(/[\\/]+$/, "");
  const cleanRel = raw.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return `${cleanWs}${sep}${cleanRel}`;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  if (typeof document === "undefined") return false;
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}
