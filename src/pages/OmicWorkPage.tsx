import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  BarChart3,
  Check,
  Code2,
  Copy,
  Database,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  LayoutDashboard,
  Loader2,
  Pencil,
  Plug,
  RefreshCw,
  StickyNote,
  Trash2,
} from "lucide-react";
import type {
  OmicWorkProject,
  OmicWorkSessionDetail,
  OmicWorkTab,
  ScanWorkspaceSummary,
} from "../types/omicwork";
import {
  copyTextToClipboard,
  extractSessionDetail,
  listenOmicWorkUpdated,
  omicworkAcknowledgeFeedback,
  omicworkBuildFeedbackPrompt,
  omicworkClearScanned,
  omicworkCreateProject,
  omicworkCreateSession,
  omicworkDeleteSession,
  omicworkExportMarkdown,
  omicworkGetSession,
  omicworkOpenPath,
  omicworkRenameSession,
  omicworkRequestDecisionChange,
  omicworkSaveNote,
  omicworkScanWorkspace,
  omicworkSubmitDecision,
  omicworkUpdateGoal,
  resolveOmicOpenTarget,
} from "../lib/omicworkApi";
import { isTauriRuntime, pickDirectory, saveFile } from "../lib/tauri";
import { useI18n } from "../components/I18nContext";
import { useToast } from "../components/ToastContext";
import { Badge, ConfirmDialog, cn, getErrorMessage } from "../components/SharedUi";
import { ActivePill, DocumentStage, PulseDot } from "../components/Motion";
import { OmicWorkLogo } from "../components/omicwork/OmicWorkLogo";
import { OverviewTab } from "../components/omicwork/OverviewTab";
import { DataTab } from "../components/omicwork/DataTab";
import { CodeTab } from "../components/omicwork/CodeTab";
import { ResultsTab } from "../components/omicwork/ResultsTab";
import { NotesTab, type SaveNotePayload } from "../components/omicwork/NotesTab";
import { FilesTab } from "../components/omicwork/FilesTab";
import { FilePreviewModal, type PreviewTarget } from "../components/omicwork/FilePreviewModal";

export interface OmicWorkPageProps {
  projects: OmicWorkProject[];
  selectedSessionId: string | null;
  mcpRunning: boolean;
  mcpPort: number;
  onSelectSession: (sessionId: string | null) => void;
  onProjectsChanged: () => void;
  onOpenSettingsMcp: () => void;
}

export function OmicWorkPage({
  projects,
  selectedSessionId,
  mcpRunning,
  mcpPort,
  onSelectSession,
  onProjectsChanged,
  onOpenSettingsMcp,
}: OmicWorkPageProps) {
  const { tr, fmtRelative } = useI18n();
  const toast = useToast();

  const [session, setSession] = useState<OmicWorkSessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<OmicWorkTab>("overview");
  const [focusId, setFocusId] = useState<string | null>(null);

  // Header actions state
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [exportingMd, setExportingMd] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingSession, setDeletingSession] = useState(false);

  // Feedback banner state
  const [copyingFeedbackPrompt, setCopyingFeedbackPrompt] = useState(false);
  const [dismissingFeedback, setDismissingFeedback] = useState(false);

  // Scanner state
  const [busyScan, setBusyScan] = useState(false);
  const [busyClearScanned, setBusyClearScanned] = useState(false);
  const [lastScanSummary, setLastScanSummary] = useState<ScanWorkspaceSummary | null>(null);

  // Empty state CTA loading
  const [creatingProject, setCreatingProject] = useState(false);

  // Preview Modal
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget | null>(null);

  const loadSession = useCallback(
    async (id: string, silent = false) => {
      if (!isTauriRuntime()) return;
      if (!silent) setLoading(true);
      setLoadError(null);
      try {
        const detail = await omicworkGetSession(id);
        setSession(detail);
      } catch (err) {
        setLoadError(getErrorMessage(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!selectedSessionId) {
      setSession(null);
      setLoadError(null);
      setLastScanSummary(null);
      setEditingTitle(false);
      return;
    }
    setLastScanSummary(null);
    setFocusId(null);
    setEditingTitle(false);
    void loadSession(selectedSessionId);
  }, [selectedSessionId, loadSession]);

  // Live refresh whenever MCP (HTTP or stdio) or the 3s SQLite revision fallback updates the session
  useEffect(() => {
    if (!selectedSessionId || !isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenOmicWorkUpdated((ev) => {
      if (disposed) return;
      if (!ev.sessionId || ev.sessionId === selectedSessionId) {
        void loadSession(selectedSessionId, true);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    const onRevisionChanged = () => {
      if (disposed) return;
      void loadSession(selectedSessionId, true);
    };
    window.addEventListener("orion:omicwork-revision-changed", onRevisionChanged);

    return () => {
      disposed = true;
      unlisten?.();
      window.removeEventListener("orion:omicwork-revision-changed", onRevisionChanged);
    };
  }, [selectedSessionId, loadSession]);

  const unconsumedFeedback = useMemo(
    () => (session?.pendingFeedback ?? []).filter((f) => !f.consumedAt),
    [session?.pendingFeedback],
  );

  const showFeedbackBanner = Boolean(
    session &&
      (unconsumedFeedback.length > 0 ||
        session.needsChangesDecisionIds.length > 0 ||
        session.staleResultIds.length > 0),
  );

  const hasScannedAssets = useMemo(
    () => (session?.assets ?? []).some((a) => a.source === "scan"),
    [session?.assets],
  );

  // ============================================================
  // Handlers
  // ============================================================

  const handleCopyPrompt = useCallback(
    async (prompt: string, label?: string) => {
      const ok = await copyTextToClipboard(prompt);
      if (ok) {
        toast.success(label || tr("已复制到剪贴板，可直接粘贴给 AI", "Copied to clipboard for AI"));
      } else {
        toast.error(tr("复制失败，请检查剪贴板权限", "Failed to copy to clipboard"));
      }
    },
    [toast, tr],
  );

  const handleCopyFeedbackBannerPrompt = async () => {
    if (!session || copyingFeedbackPrompt) return;
    setCopyingFeedbackPrompt(true);
    try {
      const prompt = await omicworkBuildFeedbackPrompt(session.id);
      await handleCopyPrompt(
        prompt,
        tr("已复制结构化回发指令，可一键粘贴到 Antigravity / Codex", "Structured AI feedback prompt copied"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("生成回发指令失败", "Failed to build feedback prompt"));
    } finally {
      setCopyingFeedbackPrompt(false);
    }
  };

  const handleDismissFeedback = async () => {
    if (!session || dismissingFeedback) return;
    setDismissingFeedback(true);
    try {
      const ids = unconsumedFeedback.map((f) => f.id);
      const updated = await omicworkAcknowledgeFeedback({
        sessionId: session.id,
        feedbackIds: ids.length > 0 ? ids : undefined,
      });
      setSession(updated);
      onProjectsChanged();
      toast.success(tr("已标记反馈为已同步", "Marked feedback as synced"));
    } catch (err) {
      toast.error(getErrorMessage(err));
    } finally {
      setDismissingFeedback(false);
    }
  };

  const handleCommitTitle = async () => {
    if (!session) return;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === session.title) return;
    try {
      const updated = await omicworkRenameSession({ sessionId: session.id, title: trimmed });
      setSession(updated);
      onProjectsChanged();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("重命名会话失败", "Failed to rename session"));
    }
  };

  const handleExportMarkdown = async () => {
    if (!session || exportingMd) return;
    setExportingMd(true);
    try {
      const safeName = (session.title || session.goal.title || session.id)
        .replace(/[\\/:*?"<>|]+/g, "_")
        .slice(0, 60);
      const pickedPath = await saveFile({
        title: tr("导出 OmicWork Markdown 报告", "Export OmicWork Markdown Report"),
        defaultPath: `${safeName || "omicwork-report"}.md`,
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (!pickedPath) return;
      const res = await omicworkExportMarkdown({
        sessionId: session.id,
        targetPath: pickedPath,
      });
      toast.success(
        tr("已导出 Markdown 报告至 {path}", "Exported Markdown report to {path}", {
          path: res.savedPath || pickedPath,
        }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("导出 Markdown 失败", "Markdown export failed"));
    } finally {
      setExportingMd(false);
    }
  };

  const handleConfirmDeleteSession = async () => {
    if (!session || deletingSession) return;
    setDeletingSession(true);
    try {
      await omicworkDeleteSession(session.id);
      setDeleteDialogOpen(false);
      setSession(null);
      onSelectSession(null);
      onProjectsChanged();
      toast.success(tr("已删除该分析会话记录", "Session deleted"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除会话失败", "Failed to delete session"));
    } finally {
      setDeletingSession(false);
    }
  };

  const handleUpdateGoal = async (title: string, summary: string): Promise<boolean> => {
    if (!session) return false;
    try {
      const updated = await omicworkUpdateGoal({ sessionId: session.id, title, summary });
      setSession(updated);
      onProjectsChanged();
      toast.success(tr("分析目标已保存", "Goal updated"));
      return true;
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存目标失败", "Failed to save goal"));
      return false;
    }
  };

  const handleSubmitDecision = async (
    decisionId: string,
    selectedOption: string,
    humanNote?: string,
  ) => {
    if (!session) return { ok: false, newlyStaleResults: [], newlyStaleAssets: [] };
    try {
      const res = await omicworkSubmitDecision({
        sessionId: session.id,
        decisionId,
        selectedOption,
        humanNote,
      });
      const updated = extractSessionDetail(res);
      setSession(updated);
      onProjectsChanged();
      const newlyStaleResults =
        "newlyStaleResults" in res && Array.isArray(res.newlyStaleResults)
          ? res.newlyStaleResults
          : [];
      const newlyStaleAssets =
        "newlyStaleAssets" in res && Array.isArray(res.newlyStaleAssets)
          ? res.newlyStaleAssets
          : [];
      toast.success(
        tr("已确认决策 {id} → 方案 {opt}", "Confirmed {id} → Option {opt}", {
          id: decisionId,
          opt: selectedOption,
        }),
      );
      return { ok: true, newlyStaleResults, newlyStaleAssets };
    } catch (err) {
      toast.error(getErrorMessage(err), tr("提交决策失败", "Failed to submit decision"));
      return { ok: false, newlyStaleResults: [], newlyStaleAssets: [] };
    }
  };

  const handleRequestDecisionChange = async (
    decisionId: string,
    feedback: string,
    newOption?: string,
  ) => {
    if (!session) return { ok: false, newlyStaleResults: [], newlyStaleAssets: [] };
    try {
      const res = await omicworkRequestDecisionChange({
        sessionId: session.id,
        decisionId,
        feedback,
        newOption,
      });
      const updated = extractSessionDetail(res);
      setSession(updated);
      onProjectsChanged();
      const newlyStaleResults =
        "newlyStaleResults" in res && Array.isArray(res.newlyStaleResults)
          ? res.newlyStaleResults
          : [];
      const newlyStaleAssets =
        "newlyStaleAssets" in res && Array.isArray(res.newlyStaleAssets)
          ? res.newlyStaleAssets
          : [];
      toast.warning(
        newlyStaleResults.length > 0
          ? tr(
              "已标记 {id} 需修改，并级联标红 {count} 个下游结果",
              "Flagged {id} needs changes ({count} downstream results marked stale)",
              { id: decisionId, count: newlyStaleResults.length },
            )
          : tr("已记录 {id} 修改意见，可一键复制回发给 AI", "Saved change request for {id}", {
              id: decisionId,
            }),
      );
      return { ok: true, newlyStaleResults, newlyStaleAssets };
    } catch (err) {
      const msg = getErrorMessage(err);
      toast.error(msg, tr("提交修改意见失败", "Failed to request changes"));
      return { ok: false, newlyStaleResults: [], newlyStaleAssets: [], error: msg };
    }
  };

  const handleSaveNote = async (payload: SaveNotePayload): Promise<boolean> => {
    if (!session) return false;
    try {
      const res = await omicworkSaveNote({
        sessionId: session.id,
        ...payload,
      });
      setSession(extractSessionDetail(res));
      onProjectsChanged();
      toast.success(
        payload.delete ? tr("已删除笔记", "Note deleted") : tr("笔记已保存", "Note saved"),
      );
      return true;
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存笔记失败", "Failed to save note"));
      return false;
    }
  };

  const handleScanWorkspace = async (subDir?: string): Promise<{ ok: boolean }> => {
    if (!session || busyScan) return { ok: false };
    setBusyScan(true);
    try {
      const res = await omicworkScanWorkspace({ sessionId: session.id, subDir });
      setSession(extractSessionDetail(res));
      if ("scanSummary" in res && res.scanSummary) {
        setLastScanSummary(res.scanSummary);
        toast.success(
          tr(
            "扫描完成：发现 {total} 个文件（新增 {added}，更新 {updated}）",
            "Scan complete: {total} files ({added} added, {updated} updated)",
            {
              total: res.scanSummary.scannedCount,
              added: res.scanSummary.addedCount,
              updated: res.scanSummary.updatedCount,
            },
          ),
        );
      }
      onProjectsChanged();
      return { ok: true };
    } catch (err) {
      toast.error(getErrorMessage(err), tr("扫描工作区失败", "Workspace scan failed"));
      return { ok: false };
    } finally {
      setBusyScan(false);
    }
  };

  const handleClearScanned = async (): Promise<{ ok: boolean; clearedCount: number }> => {
    if (!session || busyClearScanned) return { ok: false, clearedCount: 0 };
    setBusyClearScanned(true);
    try {
      const res = await omicworkClearScanned(session.id);
      setSession(extractSessionDetail(res));
      setLastScanSummary(null);
      const count = "clearedCount" in res ? res.clearedCount : 0;
      onProjectsChanged();
      return { ok: true, clearedCount: count };
    } catch (err) {
      toast.error(getErrorMessage(err), tr("清空扫描项失败", "Failed to clear scanned items"));
      return { ok: false, clearedCount: 0 };
    } finally {
      setBusyClearScanned(false);
    }
  };

  const handleOpenPath = useCallback(
    async (path: string, revealInFolder = false) => {
      try {
        const resolved = resolveOmicOpenTarget(path, session?.workspace);
        await omicworkOpenPath(resolved, revealInFolder);
      } catch (err) {
        toast.error(getErrorMessage(err), tr("打开路径失败", "Failed to open path"));
      }
    },
    [session?.workspace, toast, tr],
  );

  const handleJumpToDecision = (decisionId: string) => {
    setActiveTab("overview");
    setFocusId(decisionId);
  };

  const handleJumpToResult = (resultId: string) => {
    setActiveTab("results");
    setFocusId(resultId);
  };

  const handleCreateLocalProjectFromEmpty = async () => {
    if (!isTauriRuntime() || creatingProject) return;
    try {
      const picked = await pickDirectory();
      if (!picked) return;
      setCreatingProject(true);
      const proj = await omicworkCreateProject({ workspacePath: picked });
      const detail = await omicworkCreateSession({
        projectId: proj.id,
        title: tr("新分析会话", "New Analysis Session"),
      });
      onProjectsChanged();
      onSelectSession(detail.id);
      toast.success(
        tr("已创建项目「{name}」", "Created project \"{name}\"", { name: proj.name }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("创建项目失败", "Failed to create project"));
    } finally {
      setCreatingProject(false);
    }
  };

  // ============================================================
  // Empty State (No Session Selected)
  // ============================================================
  if (!selectedSessionId) {
    const totalSessions = projects.reduce((acc, p) => acc + p.sessions.length, 0);

    return (
      <div className="flex h-full w-full items-center justify-center overflow-y-auto p-6">
        <div className="w-full max-w-xl space-y-5">
          <div className="flex flex-col items-center text-center">
            <div
              className="mb-3.5 flex h-16 w-16 items-center justify-center rounded-2xl border shadow-sm"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <OmicWorkLogo size={42} />
            </div>
            <h1
              className="text-[20px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("OmicWork 生信决策工作台", "OmicWork Bioinformatics Workbench")}
            </h1>
            <p
              className="mt-1.5 max-w-md text-[13px] leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr(
                "以人机协作决策、DAG 下游过期追踪与零拷贝路径索引为核心的生信分析工作区。在左侧选择已有会话，或接入 Antigravity / Codex / Claude Code。",
                "Decision-first bioinformatics workbench with DAG stale tracking and zero-copy asset indexing. Pick a session from the sidebar or connect your AI harness.",
              )}
            </p>
          </div>

          {/* Live MCP Status Card */}
          <div className="orion-card flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border"
                style={{
                  backgroundColor: mcpRunning ? "var(--emerald-soft)" : "var(--amber-soft)",
                  borderColor: mcpRunning ? "var(--emerald-border)" : "var(--amber-border)",
                  color: mcpRunning ? "var(--emerald)" : "var(--amber)",
                }}
              >
                <Plug className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[13px] font-semibold">
                  <PulseDot
                    size={7}
                    active={mcpRunning}
                    color={mcpRunning ? "var(--emerald)" : "var(--amber)"}
                  />
                  <span style={{ color: "var(--text-primary)" }}>
                    {mcpRunning
                      ? tr("本地 MCP 服务运行中", "Local MCP Server Running")
                      : tr("MCP HTTP 服务未开启（Stdio 仍可用）", "HTTP MCP Off (Stdio Available)")}
                  </span>
                </div>
                <p className="mt-0.5 truncate font-mono text-[11.5px]" style={{ color: "var(--text-muted)" }}>
                  {mcpRunning
                    ? `http://127.0.0.1:${mcpPort}/mcp · orion-mcp stdio`
                    : tr("一键配置 Antigravity / Codex / Claude Code", "One-click setup for Antigravity / Codex / Claude Code")}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenSettingsMcp}
              className="orion-btn-secondary h-8 px-3 text-[12px]"
            >
              {tr("MCP 配置", "Configure MCP")}
            </button>
          </div>

          {/* Quick CTA */}
          <button
            type="button"
            onClick={() => void handleCreateLocalProjectFromEmpty()}
            disabled={creatingProject}
            className="orion-card orion-card-hover flex w-full cursor-pointer items-center justify-between gap-3 p-4 text-left"
          >
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border"
                style={{
                  backgroundColor: "var(--accent-soft)",
                  borderColor: "var(--accent-border)",
                  color: "var(--accent)",
                }}
              >
                {creatingProject ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <FolderPlus className="h-4 w-4" />
                )}
              </div>
              <div className="min-w-0">
                <div className="text-[13px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("新建本地生信项目", "Create Local Project")}
                </div>
                <p className="mt-0.5 text-[11.5px] leading-snug" style={{ color: "var(--text-muted)" }}>
                  {tr(
                    "选择本地分析目录并开启会话，不向项目文件夹写入任何隐藏文件",
                    "Bind a local workspace directory without writing any hidden files into it",
                  )}
                </p>
              </div>
            </div>
            <span
              className="orion-btn-primary shrink-0 px-3 py-1.5 text-[12px]"
              aria-hidden="true"
            >
              {tr("选择目录", "Pick Folder")}
            </span>
          </button>

          {totalSessions > 0 && (
            <p className="text-center text-[11.5px]" style={{ color: "var(--text-muted)" }}>
              {tr(
                "左侧共有 {projects} 个项目 · {sessions} 个会话，点击任意会话即可打开。",
                "{projects} project(s) · {sessions} session(s) ready in the sidebar.",
                { projects: projects.length, sessions: totalSessions },
              )}
            </p>
          )}
        </div>
      </div>
    );
  }

  // ============================================================
  // Loading / Error States
  // ============================================================
  if (loading && !session) {
    return (
      <div className="flex h-full w-full items-center justify-center gap-2.5">
        <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
        <span className="text-[13px]" style={{ color: "var(--text-secondary)" }}>
          {tr("正在加载生信会话...", "Loading OmicWork session...")}
        </span>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-6 text-center">
        <AlertTriangle className="h-8 w-8" style={{ color: "var(--amber)" }} />
        <div className="text-[14px] font-semibold" style={{ color: "var(--text-primary)" }}>
          {tr("无法加载该会话", "Could not load session")}
        </div>
        {loadError && (
          <p className="max-w-md text-[12px]" style={{ color: "var(--text-secondary)" }}>
            {loadError}
          </p>
        )}
        <button
          type="button"
          className="orion-btn-secondary h-8 px-3 text-[12px]"
          onClick={() => void loadSession(selectedSessionId)}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          <span>{tr("重试", "Retry")}</span>
        </button>
      </div>
    );
  }

  const tabs: Array<{
    id: OmicWorkTab;
    label: string;
    count: number;
    icon: React.ComponentType<{ className?: string }>;
    dotColor?: string;
  }> = [
    {
      id: "overview",
      label: tr("概览与决策", "Overview"),
      count: session.counts.totalDecisions,
      icon: LayoutDashboard,
      dotColor:
        session.counts.needsChangesDecisions > 0
          ? "var(--danger)"
          : session.counts.pendingDecisions > 0
            ? "var(--amber)"
            : undefined,
    },
    {
      id: "data",
      label: tr("数据", "Data"),
      count: session.counts.dataAssets,
      icon: Database,
    },
    {
      id: "code",
      label: tr("代码", "Code"),
      count: session.counts.codeAssets,
      icon: Code2,
    },
    {
      id: "results",
      label: tr("结果与图表", "Results & figures"),
      count: session.counts.totalResults,
      icon: BarChart3,
      dotColor: session.counts.staleResults > 0 ? "var(--danger)" : undefined,
    },
    {
      id: "notes",
      label: tr("笔记", "Notes"),
      count: session.counts.totalNotes,
      icon: StickyNote,
    },
    {
      id: "files",
      label: tr("文件", "Files"),
      count: session.counts.totalFiles,
      icon: Folder,
    },
  ];

  const displaySessionTitle = session.title.trim() || session.goal.title.trim() || session.id;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* Top Session Header */}
      <header
        className="shrink-0 border-b px-6 pt-3.5 pb-2.5"
        style={{
          backgroundColor: "var(--bg-surface)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <div className="mx-auto max-w-6xl space-y-2">
          {/* Breadcrumb & Workspace Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Badge variant="accent" size="xs">
                <Folder className="h-3 w-3" />
                {session.projectName}
              </Badge>

              {session.workspace && (
                <button
                  type="button"
                  onClick={() => void handleOpenPath(session.workspace!, false)}
                  title={tr("点击打开本地工作区目录", "Click to open workspace folder")}
                  className="inline-flex max-w-[340px] cursor-pointer items-center gap-1 truncate font-mono text-[11px] transition-colors hover:text-[var(--accent)]"
                  style={{ color: "var(--text-muted)" }}
                >
                  <FolderOpen className="h-3 w-3 shrink-0" />
                  <span className="truncate">{session.workspace}</span>
                  <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" />
                </button>
              )}

              {session.taskDir && (
                <Badge variant="purple" size="xs" className="font-mono">
                  {session.taskDir}/
                </Badge>
              )}

              {session.sourceHarness && (
                <Badge variant="muted" size="xs" className="font-mono">
                  {session.sourceHarness}
                </Badge>
              )}

              <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                {tr("更新于 {time}", "Updated {time}", {
                  time: fmtRelative(session.updatedAt),
                })}
              </span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                disabled={exportingMd}
                onClick={() => void handleExportMarkdown()}
              >
                {exportingMd ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>{tr("导出 Markdown", "Export Markdown")}</span>
              </button>
              <button
                type="button"
                className="orion-btn-ghost h-7 w-7 p-0"
                title={tr("刷新当前会话", "Refresh session")}
                disabled={loading}
                onClick={() => void loadSession(session.id)}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              </button>
              <button
                type="button"
                className="orion-btn-ghost h-7 w-7 p-0 hover:text-[var(--danger)]"
                title={tr("删除会话", "Delete session")}
                onClick={() => setDeleteDialogOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* Inline-Editable Session Title */}
          <div className="flex items-center gap-2">
            {editingTitle ? (
              <form
                className="flex min-w-0 flex-1 items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleCommitTitle();
                }}
              >
                <input
                  type="text"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={() => void handleCommitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setEditingTitle(false);
                  }}
                  className="orion-input h-8 max-w-lg flex-1 px-2.5 text-[15px] font-semibold"
                  autoFocus
                />
              </form>
            ) : (
              <div className="group flex min-w-0 items-center gap-2">
                <h1
                  onDoubleClick={() => {
                    setTitleDraft(displaySessionTitle);
                    setEditingTitle(true);
                  }}
                  className="truncate text-[16.5px] font-semibold tracking-tight"
                  style={{ color: "var(--text-primary)" }}
                  title={tr("双击可重命名会话", "Double-click to rename session")}
                >
                  {displaySessionTitle}
                </h1>
                <button
                  type="button"
                  className="orion-btn-ghost h-6 w-6 p-0 opacity-0 transition-opacity group-hover:opacity-100"
                  title={tr("重命名会话", "Rename session")}
                  onClick={() => {
                    setTitleDraft(displaySessionTitle);
                    setEditingTitle(true);
                  }}
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>

          {/* Pending Human Feedback Banner */}
          {showFeedbackBanner && (
            <div
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2"
              style={{
                backgroundColor: "var(--amber-soft)",
                borderColor: "var(--amber-border)",
              }}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px]">
                <AlertTriangle
                  className="h-4 w-4 shrink-0"
                  style={{ color: "var(--amber)" }}
                />
                <span className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
                  {unconsumedFeedback.length > 0
                    ? tr(
                        "有 {count} 条人工决策 / 修改反馈等待外部 AI（Antigravity / Codex）同步处理",
                        "{count} human decision / feedback update(s) waiting for external AI harness",
                        { count: unconsumedFeedback.length },
                      )
                    : tr(
                        "存在 {changes} 项需修改决策 · {stale} 项下游过期结果，等待 AI 重算更新",
                        "{changes} decision(s) need changes · {stale} stale result(s) awaiting AI recompute",
                        {
                          changes: session.needsChangesDecisionIds.length,
                          stale: session.staleResultIds.length,
                        },
                      )}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  className="orion-btn-primary h-7 px-2.5 text-[11.5px]"
                  disabled={copyingFeedbackPrompt}
                  onClick={() => void handleCopyFeedbackBannerPrompt()}
                >
                  {copyingFeedbackPrompt ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  <span>{tr("复制回发指令", "Copy Prompt for AI")}</span>
                </button>
                {unconsumedFeedback.length > 0 && (
                  <button
                    type="button"
                    className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
                    disabled={dismissingFeedback}
                    onClick={() => void handleDismissFeedback()}
                  >
                    {dismissingFeedback ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Check className="h-3 w-3" />
                    )}
                    <span>{tr("标记已同步", "Dismiss")}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 6-Tab Bar */}
          <nav
            className="flex items-center gap-1 overflow-x-auto pt-1"
            aria-label={tr("工作台标签", "Workbench tabs")}
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(tab.id);
                    setFocusId(null);
                  }}
                  className={cn(
                    "relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-medium transition-colors",
                    !isActive && "hover:bg-[var(--bg-hover)]",
                  )}
                  style={{
                    color: isActive ? "var(--accent)" : "var(--text-secondary)",
                  }}
                >
                  {isActive && (
                    <ActivePill
                      layoutId="omicwork-workbench-tab"
                      className="pointer-events-none absolute inset-0 rounded-lg"
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        border: "1px solid var(--accent-border)",
                      }}
                    />
                  )}
                  <Icon className="relative z-10 h-3.5 w-3.5 shrink-0" />
                  <span className="relative z-10 whitespace-nowrap">{tab.label}</span>
                  <span
                    className="relative z-10 rounded px-1 py-0.2 font-mono text-[10.5px] tabular-nums"
                    style={{
                      backgroundColor: isActive ? "transparent" : "var(--bg-elevated)",
                      color: isActive ? "var(--accent)" : "var(--text-muted)",
                    }}
                  >
                    {tab.count}
                  </span>
                  {tab.dotColor && (
                    <span
                      className="relative z-10 h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: tab.dotColor }}
                    />
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Scrollable Tab Canvas */}
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-6xl pb-8">
          <DocumentStage docKey={`${session.id}-${activeTab}`} direction="fade">
            {activeTab === "overview" && (
              <OverviewTab
                session={session}
                focusId={focusId}
                onUpdateGoal={handleUpdateGoal}
                onSubmitDecision={handleSubmitDecision}
                onRequestDecisionChange={handleRequestDecisionChange}
                onCopyPrompt={handleCopyPrompt}
                onJumpToResults={() => setActiveTab("results")}
              />
            )}

            {activeTab === "data" && (
              <DataTab
                assets={session.assets}
                hasWorkspace={Boolean(session.workspace)}
                taskDir={session.taskDir}
                scanScopeLabel={session.scanScopeLabel}
                scannedScopeDirs={session.scannedScopeDirs}
                availableSubDirs={session.availableSubDirs}
                hasScannedAssets={hasScannedAssets}
                busyScan={busyScan}
                busyClearScanned={busyClearScanned}
                lastScanSummary={lastScanSummary}
                onScanWorkspace={handleScanWorkspace}
                onClearScannedAssets={handleClearScanned}
                onPreviewFile={setPreviewTarget}
                onOpenPath={handleOpenPath}
              />
            )}

            {activeTab === "code" && (
              <CodeTab
                assets={session.assets}
                hasWorkspace={Boolean(session.workspace)}
                taskDir={session.taskDir}
                scanScopeLabel={session.scanScopeLabel}
                scannedScopeDirs={session.scannedScopeDirs}
                availableSubDirs={session.availableSubDirs}
                hasScannedAssets={hasScannedAssets}
                busyScan={busyScan}
                busyClearScanned={busyClearScanned}
                lastScanSummary={lastScanSummary}
                onScanWorkspace={handleScanWorkspace}
                onClearScannedAssets={handleClearScanned}
                onPreviewFile={setPreviewTarget}
                onOpenPath={handleOpenPath}
                onJumpToDecision={handleJumpToDecision}
              />
            )}

            {activeTab === "results" && (
              <ResultsTab
                sessionId={session.id}
                results={session.results}
                assets={session.assets}
                decisions={session.decisions}
                workspace={session.workspace}
                taskDir={session.taskDir}
                scanScopeLabel={session.scanScopeLabel}
                scannedScopeDirs={session.scannedScopeDirs}
                availableSubDirs={session.availableSubDirs}
                hasScannedAssets={hasScannedAssets}
                focusId={focusId}
                busyScan={busyScan}
                busyClearScanned={busyClearScanned}
                lastScanSummary={lastScanSummary}
                onScanWorkspace={handleScanWorkspace}
                onClearScannedAssets={handleClearScanned}
                onJumpToDecision={handleJumpToDecision}
                onJumpToResult={handleJumpToResult}
                onPreviewFile={setPreviewTarget}
                onOpenPath={handleOpenPath}
                onCopyPrompt={handleCopyPrompt}
              />
            )}

            {activeTab === "notes" && (
              <NotesTab
                sessionId={session.id}
                notes={session.notes}
                onSaveNote={handleSaveNote}
                onCopyPrompt={handleCopyPrompt}
              />
            )}

            {activeTab === "files" && (
              <FilesTab
                assets={session.assets}
                hasWorkspace={Boolean(session.workspace)}
                taskDir={session.taskDir}
                scanScopeLabel={session.scanScopeLabel}
                scannedScopeDirs={session.scannedScopeDirs}
                availableSubDirs={session.availableSubDirs}
                hasScannedAssets={hasScannedAssets}
                busyScan={busyScan}
                busyClearScanned={busyClearScanned}
                lastScanSummary={lastScanSummary}
                onScanWorkspace={handleScanWorkspace}
                onClearScannedAssets={handleClearScanned}
                onPreviewFile={setPreviewTarget}
                onOpenPath={handleOpenPath}
              />
            )}
          </DocumentStage>
        </div>
      </div>

      {/* Desktop File / Table / Image Preview Modal */}
      <FilePreviewModal
        open={Boolean(previewTarget)}
        sessionId={session.id}
        workspace={session.workspace}
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
      />

      {/* Delete Session Confirm Dialog */}
      <ConfirmDialog
        open={deleteDialogOpen}
        onClose={() => setDeleteDialogOpen(false)}
        onConfirm={() => void handleConfirmDeleteSession()}
        loading={deletingSession}
        title={tr("删除 OmicWork 分析会话", "Delete OmicWork Session")}
        description={tr(
          "确定删除会话「{title}」的决策与里程碑记录吗？本地磁盘上的生信数据、脚本和图表不会被删除。",
          "Delete session \"{title}\" and its decision/milestone records? Local data, scripts, and figures on disk will NOT be deleted.",
          { title: displaySessionTitle },
        )}
        confirmText={tr("删除会话", "Delete Session")}
      />
    </div>
  );
}

export default OmicWorkPage;
