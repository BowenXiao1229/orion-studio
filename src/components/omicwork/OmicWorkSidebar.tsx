import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  ListTree,
  Loader2,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import type { OmicWorkProject, OmicWorkSessionSummary } from "../../types/omicwork";
import {
  formatCompactAge,
  omicworkCreateProject,
  omicworkCreateSession,
  omicworkDeleteProject,
  omicworkOpenPath,
  omicworkUpdateProject,
} from "../../lib/omicworkApi";
import { isTauriRuntime, pickDirectory } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { useTheme } from "../ThemeContext";
import { useToast } from "../ToastContext";
import { ConfirmDialog, cn, getErrorMessage } from "../SharedUi";
import { AnimatePresence, MotionPopover, PulseDot, SPRING_PILL, SPRING_SNAPPY, motion } from "../Motion";

export interface OmicWorkResultsOutlineItem {
  id: string;
  title: string;
  stale: boolean;
}

export interface OmicWorkResultsOutline {
  visible: boolean;
  sessionId: string;
  milestones: OmicWorkResultsOutlineItem[];
  filesCount: number;
  activeSectionId: string | null;
}

export interface OmicWorkSidebarProps {
  expanded: boolean;
  projects: OmicWorkProject[];
  loading: boolean;
  selectedSessionId: string | null;
  mcpRunning: boolean;
  mcpPort: number;
  onSelectSession: (sessionId: string) => void;
  onRefresh: () => void;
  onOpenSettingsMcp: () => void;
  onProjectsChanged: () => void;
  resultsOutline?: OmicWorkResultsOutline | null;
  onJumpToMilestone?: (milestoneId: string) => void;
  onJumpToFiles?: () => void;
}

type StatusFilter = "all" | "pending" | "stale";

const DEFAULT_VISIBLE_SESSIONS = 6;

const OMIC_PALETTE = {
  dark: {
    sage: {
      fg: "#72c479",
      dot: "#65b86c",
      bar: "#65b86c",
      bg: "rgba(101, 184, 108, 0.14)",
      bgSubtle: "rgba(101, 184, 108, 0.06)",
      border: "rgba(114, 196, 121, 0.28)",
    },
    amber: {
      fg: "#e09f5a",
      dot: "#d6924a",
      bar: "#d6924a",
      bg: "rgba(214, 146, 74, 0.14)",
      bgSubtle: "rgba(214, 146, 74, 0.06)",
      border: "rgba(224, 159, 90, 0.28)",
    },
    rose: {
      fg: "#e07a78",
      dot: "#d46866",
      bar: "#d46866",
      bg: "rgba(212, 104, 102, 0.14)",
      bgSubtle: "rgba(212, 104, 102, 0.06)",
      border: "rgba(224, 122, 120, 0.28)",
    },
    milestone: {
      fg: "#76b3c8",
      bg: "rgba(118, 179, 200, 0.12)",
      bgSubtle: "rgba(118, 179, 200, 0.09)",
      border: "rgba(118, 179, 200, 0.25)",
    },
  },
  light: {
    sage: {
      fg: "#1f7a37",
      dot: "#2b9348",
      bar: "#2b9348",
      bg: "rgba(43, 147, 72, 0.10)",
      bgSubtle: "rgba(43, 147, 72, 0.045)",
      border: "rgba(43, 147, 72, 0.25)",
    },
    amber: {
      fg: "#b45d09",
      dot: "#d47514",
      bar: "#d47514",
      bg: "rgba(212, 117, 20, 0.10)",
      bgSubtle: "rgba(212, 117, 20, 0.045)",
      border: "rgba(212, 117, 20, 0.26)",
    },
    rose: {
      fg: "#be3a38",
      dot: "#d14946",
      bar: "#d14946",
      bg: "rgba(209, 73, 70, 0.09)",
      bgSubtle: "rgba(209, 73, 70, 0.04)",
      border: "rgba(209, 73, 70, 0.24)",
    },
    milestone: {
      fg: "#1d6886",
      bg: "rgba(29, 104, 134, 0.09)",
      bgSubtle: "rgba(29, 104, 134, 0.065)",
      border: "rgba(29, 104, 134, 0.22)",
    },
  },
} as const;

type OmicSidebarPalette = (typeof OMIC_PALETTE)["dark"] | (typeof OMIC_PALETTE)["light"];

function getProjectInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "OW";
  // Check for CJK characters
  if (/[\u4e00-\u9fff]/.test(trimmed)) {
    return trimmed.slice(0, 2);
  }
  const parts = trimmed.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

function getSessionStatusDot(
  s: OmicWorkSessionSummary,
  pal: OmicSidebarPalette,
): {
  color: string;
  labelZh: string;
  labelEn: string;
} {
  if (s.needsChangesDecisions > 0) {
    return {
      color: pal.rose.dot,
      labelZh: "存在需修改决策",
      labelEn: "Decisions need changes",
    };
  }
  if (s.staleResults > 0 || s.pendingDecisions > 0 || s.pendingFeedbackCount > 0) {
    return {
      color: pal.amber.dot,
      labelZh: "有待处理决策或过期结果",
      labelEn: "Pending decisions or stale results",
    };
  }
  return {
    color: pal.sage.dot,
    labelZh: "状态正常",
    labelEn: "Up to date",
  };
}

export function OmicWorkSidebar({
  expanded,
  projects,
  loading,
  selectedSessionId,
  mcpRunning,
  mcpPort,
  onSelectSession,
  onRefresh,
  onOpenSettingsMcp,
  onProjectsChanged,
  resultsOutline,
  onJumpToMilestone,
  onJumpToFiles,
}: OmicWorkSidebarProps) {
  const { tr } = useI18n();
  const { resolvedTheme, toggleTheme } = useTheme();
  const pal = OMIC_PALETTE[resolvedTheme];
  const toast = useToast();

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [expandedLists, setExpandedLists] = useState<Record<string, boolean>>({});
  const [localCollapsed, setLocalCollapsed] = useState<Record<string, boolean>>({});
  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<OmicWorkProject | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [creatingSessionFor, setCreatingSessionFor] = useState<string | null>(null);
  const [outlineExpanded, setOutlineExpanded] = useState(true);

  const menuContainerRef = useRef<HTMLDivElement | null>(null);

  // Close project popover menu on outside click or Escape
  useEffect(() => {
    if (!menuProjectId) return;
    const onMouseDown = (e: MouseEvent) => {
      if (!menuContainerRef.current?.contains(e.target as Node)) {
        setMenuProjectId(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuProjectId(null);
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuProjectId]);

  // Reset optimistic collapsed overrides when projects refresh from backend
  useEffect(() => {
    setLocalCollapsed({});
  }, [projects]);

  const sortedProjects = useMemo(() => {
    return [...projects].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
  }, [projects]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const isFiltering = Boolean(q) || statusFilter !== "all";
    if (!isFiltering) return sortedProjects;

    return sortedProjects
      .map((proj) => {
        const projectNameMatches =
          Boolean(q) &&
          (proj.name.toLowerCase().includes(q) || proj.workspacePath.toLowerCase().includes(q));

        const matchingSessions = proj.sessions.filter((s) => {
          if (statusFilter === "pending" && s.pendingDecisions === 0 && s.pendingFeedbackCount === 0) {
            return false;
          }
          if (statusFilter === "stale" && s.staleResults === 0 && s.needsChangesDecisions === 0) {
            return false;
          }
          if (!q || projectNameMatches) return true;
          return (
            s.title.toLowerCase().includes(q) ||
            s.goalTitle.toLowerCase().includes(q) ||
            (s.taskDir ?? "").toLowerCase().includes(q) ||
            s.id.toLowerCase().includes(q)
          );
        });

        if (matchingSessions.length > 0 || (projectNameMatches && statusFilter === "all")) {
          return { ...proj, sessions: matchingSessions };
        }
        return null;
      })
      .filter((p): p is OmicWorkProject => p !== null);
  }, [sortedProjects, searchQuery, statusFilter]);

  const isCollapsed = (proj: OmicWorkProject): boolean => {
    if (searchQuery.trim() || statusFilter !== "all") return false;
    return localCollapsed[proj.id] ?? proj.collapsed;
  };

  const handleToggleCollapse = async (proj: OmicWorkProject) => {
    const next = !isCollapsed(proj);
    setLocalCollapsed((prev) => ({ ...prev, [proj.id]: next }));
    try {
      await omicworkUpdateProject({ projectId: proj.id, collapsed: next });
      onProjectsChanged();
    } catch (err) {
      setLocalCollapsed((prev) => ({ ...prev, [proj.id]: proj.collapsed }));
      toast.error(getErrorMessage(err));
    }
  };

  const handleNewProject = async () => {
    if (!isTauriRuntime() || creatingProject) return;
    try {
      const picked = await pickDirectory();
      if (!picked) return;
      setCreatingProject(true);
      const created = await omicworkCreateProject({ workspacePath: picked });
      const sess = await omicworkCreateSession({
        projectId: created.id,
        title: tr("新分析会话", "New Analysis Session"),
      });
      onProjectsChanged();
      onSelectSession(sess.id);
      toast.success(
        tr("已添加项目「{name}」", "Added project \"{name}\"", { name: created.name }),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("创建项目失败", "Failed to create project"));
    } finally {
      setCreatingProject(false);
    }
  };

  const handleNewSession = async (proj: OmicWorkProject) => {
    if (creatingSessionFor) return;
    setCreatingSessionFor(proj.id);
    try {
      const detail = await omicworkCreateSession({
        projectId: proj.id,
        title: tr("新分析会话", "New Analysis Session"),
      });
      if (isCollapsed(proj)) {
        await omicworkUpdateProject({ projectId: proj.id, collapsed: false }).catch(() => {});
      }
      onProjectsChanged();
      onSelectSession(detail.id);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("新建会话失败", "Failed to create session"));
    } finally {
      setCreatingSessionFor(null);
    }
  };

  const handleTogglePin = async (proj: OmicWorkProject) => {
    setMenuProjectId(null);
    try {
      await omicworkUpdateProject({ projectId: proj.id, pinned: !proj.pinned });
      onProjectsChanged();
    } catch (err) {
      toast.error(getErrorMessage(err));
    }
  };

  const handleStartRename = (proj: OmicWorkProject) => {
    setMenuProjectId(null);
    setRenamingProjectId(proj.id);
    setRenameDraft(proj.name);
  };

  const handleCommitRename = async (proj: OmicWorkProject) => {
    const trimmed = renameDraft.trim();
    setRenamingProjectId(null);
    if (!trimmed || trimmed === proj.name) return;
    try {
      await omicworkUpdateProject({ projectId: proj.id, name: trimmed });
      onProjectsChanged();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("重命名失败", "Rename failed"));
    }
  };

  const handleConfirmDeleteProject = async () => {
    if (!deleteTarget || deletingProject) return;
    setDeletingProject(true);
    try {
      await omicworkDeleteProject(deleteTarget.id);
      toast.success(
        tr("已移除项目「{name}」及其会话索引（本地磁盘文件不受影响）", "Removed project \"{name}\" index (local files untouched)", {
          name: deleteTarget.name,
        }),
      );
      setDeleteTarget(null);
      onProjectsChanged();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除项目失败", "Failed to delete project"));
    } finally {
      setDeletingProject(false);
    }
  };

  const handleOpenProjectFolder = async (proj: OmicWorkProject) => {
    setMenuProjectId(null);
    if (!proj.workspacePath) {
      toast.info(tr("该项目未绑定本地文件夹路径", "This project has no local workspace path"));
      return;
    }
    try {
      await omicworkOpenPath(proj.workspacePath, false);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("打开目录失败", "Failed to open folder"));
    }
  };

  // ============================================================
  // Collapsed 56px Icon Rail View
  // ============================================================
  if (!expanded) {
    return (
      <div className="flex h-full w-full flex-col justify-between">
        <div className="flex min-h-0 flex-1 flex-col items-center gap-1.5 overflow-y-auto px-1.5 py-2.5">
          <button
            type="button"
            data-orion-nav="true"
            onClick={() => void handleNewProject()}
            disabled={creatingProject}
            title={tr("新建生信项目", "New Project")}
            className="orion-nav-item group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)] hover:text-[var(--accent)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {creatingProject ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <FolderPlus className="h-4 w-4" />
            )}
            <span className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
              {tr("新建生信项目", "New Project")}
            </span>
          </button>

          <div
            className="my-0.5 h-[1px] w-6 shrink-0"
            style={{ backgroundColor: "var(--border-subtle)" }}
          />

          {sortedProjects.map((proj) => {
            const hasActiveSession = proj.sessions.some((s) => s.id === selectedSessionId);
            const hasAttention = proj.sessions.some(
              (s) =>
                s.pendingDecisions > 0 ||
                s.needsChangesDecisions > 0 ||
                s.staleResults > 0 ||
                s.pendingFeedbackCount > 0,
            );
            const hasNeedsChanges = proj.sessions.some(
              (s) => s.needsChangesDecisions > 0,
            );

            return (
              <button
                key={proj.id}
                type="button"
                data-orion-nav="true"
                onClick={() => {
                  const first = proj.sessions[0];
                  if (first) {
                    onSelectSession(first.id);
                  } else {
                    void handleNewSession(proj);
                  }
                }}
                className={cn(
                  "orion-nav-item group relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[11px] font-semibold transition-colors",
                  !hasActiveSession && "hover:bg-[var(--bg-hover)]",
                )}
                style={{
                  backgroundColor: hasActiveSession ? "var(--bg-active)" : "transparent",
                  color: hasActiveSession ? "var(--text-primary)" : "var(--text-secondary)",
                }}
              >
                {hasActiveSession && (
                  <span
                    className="orion-sidebar-active-bar pointer-events-none absolute top-2 bottom-2 -left-1.5 w-[2.5px] rounded-r-full"
                    style={{ backgroundColor: "var(--accent)" }}
                  />
                )}
                <span>{getProjectInitials(proj.name)}</span>
                {hasAttention && (
                  <span
                    className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full"
                    style={{
                      backgroundColor: hasNeedsChanges ? pal.rose.dot : pal.amber.dot,
                    }}
                  />
                )}
                <span className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
                  {proj.name} ({proj.sessions.length})
                </span>
              </button>
            );
          })}
        </div>

        {/* Collapsed Footer */}
        <div
          className="orion-sidebar-footer flex flex-col items-center gap-1 px-1.5 py-2.5"
          style={{
            borderTop: "var(--chrome-border-w, 1px) solid var(--sidebar-border, var(--border-subtle))",
          }}
        >
          <button
            type="button"
            data-orion-nav="true"
            onClick={onOpenSettingsMcp}
            className="orion-nav-item group relative flex h-9 w-9 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)]"
            title={
              mcpRunning
                ? tr("MCP 运行中 (:{port})", "MCP Running (:{port})", { port: mcpPort })
                : tr("MCP HTTP 未开启（点击设置）", "MCP HTTP Off (Configure)")
            }
          >
            <PulseDot
              size={8}
              active={mcpRunning}
              color={mcpRunning ? "var(--emerald)" : "var(--amber)"}
            />
            <span className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
              {mcpRunning ? `MCP :${mcpPort}` : tr("MCP 设置", "MCP Settings")}
            </span>
          </button>

          <button
            type="button"
            data-orion-nav="true"
            onClick={toggleTheme}
            className="orion-nav-item group relative flex h-9 w-9 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            {resolvedTheme === "dark" ? (
              <Sun className="h-[17px] w-[17px]" />
            ) : (
              <Moon className="h-[17px] w-[17px]" />
            )}
            <span className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
              {resolvedTheme === "dark"
                ? tr("切换浅色", "Switch to Light")
                : tr("切换深色", "Switch to Dark")}
            </span>
          </button>

          <button
            type="button"
            data-orion-nav="true"
            onClick={onOpenSettingsMcp}
            className="orion-nav-item group relative flex h-9 w-9 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)]"
            style={{ color: "var(--text-secondary)" }}
          >
            <Settings className="h-[17px] w-[17px]" />
            <span className="orion-rail-tooltip absolute left-[calc(100%+10px)] z-40 rounded-md px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
              {tr("MCP & 设置", "MCP & Settings")}
            </span>
          </button>
        </div>
      </div>
    );
  }

  // ============================================================
  // Expanded Codex-Style Projects Tree View
  // ============================================================
  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* Header Bar */}
      <div className="flex shrink-0 items-center justify-between gap-1.5 px-2.5 pt-2.5 pb-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            className="truncate text-[11px] font-semibold tracking-wider uppercase"
            style={{ color: "var(--text-muted)" }}
          >
            {tr("项目", "Projects")}
          </span>
          <span
            className="shrink-0 rounded px-1 py-0.2 font-mono text-[10px] tabular-nums"
            style={{
              backgroundColor: "var(--bg-elevated)",
              color: "var(--text-muted)",
            }}
          >
            {projects.length}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => void handleNewProject()}
            disabled={creatingProject}
            title={tr("绑定本地文件夹为新项目", "Add Local Project Folder")}
            className="orion-btn-ghost h-6 w-6 p-0"
          >
            {creatingProject ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderPlus className="h-3.5 w-3.5" />
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setSearchOpen((v) => {
                if (v) {
                  setSearchQuery("");
                  setStatusFilter("all");
                }
                return !v;
              });
            }}
            title={tr("搜索与筛选会话", "Search & Filter Sessions")}
            className={cn(
              "orion-btn-ghost h-6 w-6 p-0",
              (searchOpen || statusFilter !== "all") &&
                "bg-[var(--bg-active)] text-[var(--text-primary)]",
            )}
          >
            <Search className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            title={tr("刷新项目列表", "Refresh Projects")}
            className="orion-btn-ghost h-6 w-6 p-0"
          >
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          </button>
        </div>
      </div>

      {/* Collapsible Search & Status Filter */}
      {searchOpen && (
        <div className="shrink-0 space-y-1.5 px-2.5 pb-2">
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 h-3 w-3 -translate-y-1/2"
              style={{ color: "var(--text-muted)" }}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tr("筛选项目或会话...", "Filter projects or sessions...")}
              className="orion-input h-7 w-full pr-6 pl-7 text-[11.5px]"
              autoFocus
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute top-1/2 right-1.5 -translate-y-1/2 cursor-pointer p-0.5"
                style={{ color: "var(--text-muted)" }}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1">
            {(
              [
                ["all", tr("全部", "All"), tr("全部会话", "All sessions")],
                ["pending", tr("待处理", "Pending"), tr("有待决策或待同步反馈", "Pending decisions or feedback")],
                ["stale", tr("待更新", "Stale"), tr("需修改决策或过期结果", "Needs changes or stale results")],
              ] as const
            ).map(([key, label, tip]) => (
              <button
                key={key}
                type="button"
                title={tip}
                onClick={() => setStatusFilter(key)}
                className={cn(
                  "min-w-0 flex-1 cursor-pointer truncate rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium transition-colors",
                )}
                style={{
                  backgroundColor:
                    statusFilter === key ? "var(--bg-active)" : "var(--bg-elevated)",
                  borderColor:
                    statusFilter === key ? "var(--border-strong)" : "var(--border-subtle)",
                  color: statusFilter === key ? "var(--text-primary)" : "var(--text-secondary)",
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Projects Tree Scroll Area */}
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pb-2" ref={menuContainerRef}>
        {loading && projects.length === 0 ? (
          <div className="space-y-2 px-1 py-2">
            <div className="orion-skeleton h-7 w-full" />
            <div className="orion-skeleton h-6 w-5/6" />
            <div className="orion-skeleton h-6 w-4/5" />
          </div>
        ) : filteredProjects.length === 0 ? (
          <div
            className="mt-2 rounded-xl border border-dashed px-3 py-5 text-center text-[11.5px]"
            style={{
              borderColor: "var(--border-subtle)",
              color: "var(--text-muted)",
            }}
          >
            {projects.length === 0 ? (
              <div className="space-y-2">
                <p>{tr("暂无生信项目", "No OmicWork projects yet")}</p>
                <p className="text-[11px] leading-relaxed">
                  {tr(
                    "连接 MCP 后会自动按工作区目录归组，也可点击上方 + 添加本地文件夹。",
                    "Projects auto-group by workspace via MCP, or click + above to add a folder.",
                  )}
                </p>
              </div>
            ) : (
              <span>{tr("未找到匹配的项目或会话", "No matching projects or sessions")}</span>
            )}
          </div>
        ) : (
          <div className="space-y-1">
            {filteredProjects.map((proj) => {
              const collapsed = isCollapsed(proj);
              const showAll =
                expandedLists[proj.id] || Boolean(searchQuery.trim()) || statusFilter !== "all";
              const visibleSessions = showAll
                ? proj.sessions
                : proj.sessions.slice(0, DEFAULT_VISIBLE_SESSIONS);
              const hiddenCount = Math.max(0, proj.sessions.length - visibleSessions.length);
              const isRenaming = renamingProjectId === proj.id;
              const isMenuOpen = menuProjectId === proj.id;

              return (
                <div key={proj.id} className="relative">
                  {/* Project Folder Row */}
                  <div
                    className="group flex h-8 items-center justify-between gap-1 rounded-lg px-1.5 transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    {isRenaming ? (
                      <form
                        className="flex min-w-0 flex-1 items-center gap-1"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void handleCommitRename(proj);
                        }}
                      >
                        <input
                          type="text"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => void handleCommitRename(proj)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setRenamingProjectId(null);
                          }}
                          className="orion-input h-6 min-w-0 flex-1 px-1.5 text-[12px]"
                          autoFocus
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleToggleCollapse(proj)}
                        title={proj.workspacePath || proj.name}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                      >
                        {collapsed ? (
                          <ChevronRight
                            className="h-3 w-3 shrink-0"
                            style={{ color: "var(--text-muted)" }}
                          />
                        ) : (
                          <ChevronDown
                            className="h-3 w-3 shrink-0"
                            style={{ color: "var(--text-muted)" }}
                          />
                        )}
                        {collapsed ? (
                          <Folder
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: "var(--text-secondary)" }}
                          />
                        ) : (
                          <FolderOpen
                            className="h-3.5 w-3.5 shrink-0"
                            style={{ color: "var(--text-secondary)" }}
                          />
                        )}
                        <span
                          className="truncate text-[12.5px] font-medium"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {proj.name}
                        </span>
                        {proj.pinned && (
                          <Pin
                            className="h-2.5 w-2.5 shrink-0"
                            style={{ color: "var(--text-muted)" }}
                          />
                        )}
                      </button>
                    )}

                    {/* Hover Quick Actions */}
                    {!isRenaming && (
                      <div className="flex shrink-0 items-center gap-0.5">
                        {collapsed && proj.sessions.length > 0 && (
                          <span
                            className="px-1 font-mono text-[10px] tabular-nums group-hover:hidden"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {proj.sessions.length}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleNewSession(proj);
                          }}
                          disabled={creatingSessionFor === proj.id}
                          title={tr("在此项目下新建会话", "New session in this project")}
                          className="orion-btn-ghost hidden h-6 w-6 p-0 group-hover:inline-flex"
                        >
                          {creatingSessionFor === proj.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Plus className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setMenuProjectId((cur) => (cur === proj.id ? null : proj.id));
                          }}
                          title={tr("项目操作", "Project actions")}
                          className={cn(
                            "orion-btn-ghost h-6 w-6 p-0",
                            isMenuOpen ? "inline-flex bg-[var(--bg-active)]" : "hidden group-hover:inline-flex",
                          )}
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Project Context Popover */}
                  <MotionPopover
                    open={isMenuOpen}
                    origin="top"
                    className="orion-glass-popover absolute top-8 right-1 z-40 w-40 max-w-[calc(100%-8px)] rounded-xl p-1"
                  >
                    {proj.workspacePath && (
                      <button
                        type="button"
                        onClick={() => void handleOpenProjectFolder(proj)}
                        className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[11.5px]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>{tr("打开本地文件夹", "Open Folder")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleTogglePin(proj)}
                      className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[11.5px]"
                    >
                      {proj.pinned ? (
                        <PinOff className="h-3.5 w-3.5" />
                      ) : (
                        <Pin className="h-3.5 w-3.5" />
                      )}
                      <span>{proj.pinned ? tr("取消置顶", "Unpin") : tr("置顶项目", "Pin Project")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleStartRename(proj)}
                      className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[11.5px]"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      <span>{tr("重命名", "Rename")}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuProjectId(null);
                        setDeleteTarget(proj);
                      }}
                      className="orion-btn-ghost w-full justify-start px-2.5 py-1.5 text-[11.5px] hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{tr("移除项目索引", "Remove Project")}</span>
                    </button>
                  </MotionPopover>

                  {/* Nested Sessions */}
                  {!collapsed && (
                    <div className="mt-0.5 space-y-0.5 pl-3">
                      {proj.sessions.length === 0 ? (
                        <div
                          className="px-2.5 py-1 text-[11px]"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {tr("暂无分析会话", "No sessions yet")}
                        </div>
                      ) : (
                        <>
                          {visibleSessions.map((sess) => {
                            const active = selectedSessionId === sess.id;
                            const dot = getSessionStatusDot(sess, pal);
                            const displayTitle =
                              sess.title.trim() || sess.goalTitle.trim() || sess.id;

                            return (
                              <button
                                key={sess.id}
                                type="button"
                                data-orion-nav="true"
                                onClick={() => onSelectSession(sess.id)}
                                title={
                                  sess.taskDir
                                    ? `${displayTitle} (${sess.taskDir})`
                                    : displayTitle
                                }
                                className={cn(
                                  "orion-nav-item relative flex h-8 w-full items-center justify-between gap-2 rounded-lg px-2 text-left transition-colors",
                                  !active && "hover:bg-[var(--bg-hover)]",
                                )}
                                style={{
                                  color: active ? "var(--text-primary)" : "var(--text-secondary)",
                                }}
                              >
                                {active && (
                                  <>
                                    <motion.div
                                      layoutId="omicwork-sidebar-active"
                                      transition={SPRING_PILL}
                                      className="orion-sidebar-active-pill pointer-events-none absolute inset-0 rounded-lg"
                                      style={{ backgroundColor: "var(--bg-active)" }}
                                    />
                                    <motion.span
                                      layoutId="omicwork-sidebar-bar"
                                      transition={SPRING_PILL}
                                      className="orion-sidebar-active-bar pointer-events-none absolute top-1.5 bottom-1.5 -left-1.5 w-[2.5px] rounded-r-full"
                                      style={{ backgroundColor: "var(--accent)" }}
                                    />
                                  </>
                                )}

                                <div className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
                                  <span
                                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                                    style={{
                                      backgroundColor: dot.color,
                                      opacity: active ? 1 : 0.78,
                                    }}
                                    title={tr(dot.labelZh, dot.labelEn)}
                                  />
                                  <span
                                    className={cn(
                                      "truncate text-[12px]",
                                      active ? "font-medium" : "font-normal",
                                    )}
                                  >
                                    {displayTitle}
                                  </span>
                                </div>

                                <span
                                  className="relative z-10 shrink-0 font-mono text-[10.5px] tabular-nums"
                                  style={{
                                    color: active ? "var(--text-secondary)" : "var(--text-muted)",
                                    opacity: active ? 0.95 : 0.78,
                                  }}
                                >
                                  {formatCompactAge(sess.updatedAt)}
                                </span>
                              </button>
                            );
                          })}

                          {hiddenCount > 0 && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedLists((prev) => ({ ...prev, [proj.id]: true }))
                              }
                              className="orion-btn-ghost h-7 w-full justify-start px-2 text-[11px]"
                              style={{ color: "var(--text-muted)" }}
                            >
                              {tr("展开其余 {count} 条", "Show {count} more", {
                                count: hiddenCount,
                              })}
                            </button>
                          )}

                          {showAll &&
                            !searchQuery.trim() &&
                            statusFilter === "all" &&
                            proj.sessions.length > DEFAULT_VISIBLE_SESSIONS && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedLists((prev) => ({ ...prev, [proj.id]: false }))
                                }
                                className="orion-btn-ghost h-7 w-full justify-start px-2 text-[11px]"
                                style={{ color: "var(--text-muted)" }}
                              >
                                {tr("收起", "Show less")}
                              </button>
                            )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom-left Results Outline Panel (visible only on Results & Figures tab) */}
      {resultsOutline?.visible &&
        (!selectedSessionId || resultsOutline.sessionId === selectedSessionId) && (
        <section
          aria-label={tr("结果大纲", "Results outline")}
          className="flex max-h-[42%] shrink-0 flex-col overflow-hidden"
          style={{
            borderTop: "var(--chrome-border-w, 1px) solid var(--sidebar-border, var(--border-subtle))",
          }}
        >
          <button
            type="button"
            aria-expanded={outlineExpanded}
            onClick={() => setOutlineExpanded((v) => !v)}
            className="flex shrink-0 cursor-pointer items-center justify-between gap-1.5 px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-hover)]"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {outlineExpanded ? (
                <ChevronDown className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
              )}
              <ListTree className="h-3 w-3 shrink-0" style={{ color: "var(--text-muted)" }} />
              <span
                className="truncate text-[11px] font-semibold tracking-wider uppercase"
                style={{ color: "var(--text-muted)" }}
              >
                {tr("大纲", "Outline")}
              </span>
            </div>
            <span
              className="shrink-0 rounded px-1 py-px font-mono text-[10px] tabular-nums"
              style={{
                backgroundColor: "var(--bg-elevated)",
                color: "var(--text-muted)",
              }}
            >
              {resultsOutline.milestones.length}
            </span>
          </button>

          {outlineExpanded && (
            <div className="min-h-0 flex-1 space-y-0.5 overflow-x-hidden overflow-y-auto px-2 pb-2">
              {resultsOutline.milestones.length === 0 ? (
                <div
                  className="px-2 py-1 text-[11px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {tr("暂无里程碑", "No milestones yet")}
                </div>
              ) : (
                resultsOutline.milestones.map((item) => {
                  const isActive = resultsOutline.activeSectionId === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => onJumpToMilestone?.(item.id)}
                      title={`${item.id} ${item.title}`}
                      className={cn(
                        "relative flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-2 text-left transition-colors",
                        !isActive && "hover:bg-[var(--bg-hover)]",
                      )}
                      style={{
                        backgroundColor: isActive ? "var(--bg-active)" : "transparent",
                        color: isActive ? "var(--text-primary)" : "var(--text-secondary)",
                      }}
                    >
                      {isActive && (
                        <span
                          className="pointer-events-none absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                          style={{ backgroundColor: "var(--accent)" }}
                        />
                      )}
                      <span
                        className="shrink-0 font-mono text-[10.5px] font-medium tabular-nums"
                        style={{
                          color: item.stale ? pal.amber.fg : pal.milestone.fg,
                        }}
                      >
                        {item.id}
                      </span>
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-[11.5px]",
                          isActive ? "font-medium" : "font-normal",
                        )}
                      >
                        {item.title}
                      </span>
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{
                          backgroundColor: item.stale ? pal.amber.dot : pal.sage.dot,
                          opacity: item.stale || isActive ? 0.95 : 0.7,
                        }}
                        title={item.stale ? tr("待重算", "Stale") : tr("有效", "Valid")}
                      />
                    </button>
                  );
                })
              )}

              <div
                className="my-1 border-t"
                style={{ borderColor: "var(--border-subtle)" }}
              />

              {(() => {
                const isFilesActive = resultsOutline.activeSectionId === "__files__";
                return (
                  <button
                    type="button"
                    onClick={() => onJumpToFiles?.()}
                    title={tr("图表与结果文件", "Figures & Output Files")}
                    className={cn(
                      "relative flex h-7 w-full cursor-pointer items-center justify-between gap-1.5 rounded-md px-2 text-left transition-colors",
                      !isFilesActive && "hover:bg-[var(--bg-hover)]",
                    )}
                    style={{
                      backgroundColor: isFilesActive ? "var(--bg-active)" : "transparent",
                      color: isFilesActive ? "var(--text-primary)" : "var(--text-secondary)",
                    }}
                  >
                    {isFilesActive && (
                      <span
                        className="pointer-events-none absolute top-1.5 bottom-1.5 left-0 w-[2px] rounded-r-full"
                        style={{ backgroundColor: "var(--accent)" }}
                      />
                    )}
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <ImageIcon
                        className="h-3 w-3 shrink-0"
                        style={{ color: isFilesActive ? "var(--text-primary)" : "var(--text-muted)" }}
                      />
                      <span
                        className={cn(
                          "truncate text-[11.5px]",
                          isFilesActive ? "font-medium" : "font-normal",
                        )}
                      >
                        {tr("图表与结果文件", "Figures & Output Files")}
                      </span>
                    </div>
                    <span
                      className="shrink-0 font-mono text-[10.5px] tabular-nums"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {resultsOutline.filesCount}
                    </span>
                  </button>
                );
              })()}
            </div>
          )}
        </section>
      )}

      {/* Bottom Footer: Live MCP Pill + Theme + Settings */}
      <div
        className="orion-sidebar-footer flex shrink-0 items-center justify-between gap-1 overflow-hidden px-2 py-2"
        style={{
          borderTop: "var(--chrome-border-w, 1px) solid var(--sidebar-border, var(--border-subtle))",
        }}
      >
        <button
          type="button"
          onClick={onOpenSettingsMcp}
          title={tr("打开 MCP 与外部 AI 配置", "Open MCP & Harness Settings")}
          className="inline-flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg border px-2 font-mono text-[11px] transition-colors hover:border-[var(--border-strong)]"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
            color: "var(--text-secondary)",
          }}
        >
          <PulseDot
            size={6}
            active={mcpRunning}
            color={mcpRunning ? "var(--emerald)" : "var(--amber)"}
          />
          <span className="truncate">
            {mcpRunning ? `MCP :${mcpPort}` : tr("MCP 未运行", "MCP Off")}
          </span>
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          title={
            resolvedTheme === "dark"
              ? tr("切换浅色模式", "Switch to Light Mode")
              : tr("切换深色模式", "Switch to Dark Mode")
          }
          className="orion-btn-ghost h-7 w-7 shrink-0 p-0"
        >
          <AnimatePresence mode="wait" initial={false}>
            {resolvedTheme === "dark" ? (
              <motion.span
                key="sun"
                initial={{ rotate: -60, scale: 0.6, opacity: 0 }}
                animate={{ rotate: 0, scale: 1, opacity: 1 }}
                exit={{ rotate: 60, scale: 0.6, opacity: 0 }}
                transition={SPRING_SNAPPY}
                className="flex items-center justify-center"
              >
                <Sun className="h-3.5 w-3.5" />
              </motion.span>
            ) : (
              <motion.span
                key="moon"
                initial={{ rotate: 60, scale: 0.6, opacity: 0 }}
                animate={{ rotate: 0, scale: 1, opacity: 1 }}
                exit={{ rotate: -60, scale: 0.6, opacity: 0 }}
                transition={SPRING_SNAPPY}
                className="flex items-center justify-center"
              >
                <Moon className="h-3.5 w-3.5" />
              </motion.span>
            )}
          </AnimatePresence>
        </button>

        <button
          type="button"
          onClick={onOpenSettingsMcp}
          title={tr("MCP & 设置", "MCP & Settings")}
          className="orion-btn-ghost h-7 w-7 shrink-0 p-0"
        >
          <Settings className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Delete Project Confirm Modal */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDeleteProject()}
        loading={deletingProject}
        title={tr("移除 OmicWork 项目索引", "Remove OmicWork Project")}
        description={tr(
          "将从 Orion Studio 中移除「{name}」及其 {count} 个分析会话记录。您的本地生信数据、脚本与图表文件不会被删除或修改。",
          "Remove \"{name}\" and its {count} session record(s) from Orion Studio. Your local data, scripts, and figures will remain untouched on disk.",
          {
            name: deleteTarget?.name ?? "",
            count: deleteTarget?.sessions.length ?? 0,
          },
        )}
        confirmText={tr("移除索引", "Remove")}
      />
    </div>
  );
}
