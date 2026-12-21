import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  Loader2,
  Pencil,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  DecisionNode,
  DecisionStatus,
  OmicWorkSessionDetail,
  PendingFeedbackItem,
  ResultItem,
} from "../../types/omicwork";
import { useI18n } from "../I18nContext";
import { useTheme } from "../ThemeContext";
import { EmptyState, cn } from "../SharedUi";
import { AnimatedProgressBar, MotionCollapse } from "../Motion";

export type OmicWorkAiTaskKind = "summarize_step" | "organize_milestone" | "ask";

export interface OmicWorkAiTriggerParams {
  taskKind: OmicWorkAiTaskKind;
  userPrompt?: string;
  focusDecisionId?: string;
  focusMilestoneId?: string;
}

export interface OverviewTabProps {
  session: OmicWorkSessionDetail;
  focusId: string | null;
  onUpdateGoal: (title: string, summary: string) => Promise<boolean>;
  onRequestDecisionChange: (
    decisionId: string,
    feedback: string,
    newOption?: string,
  ) => Promise<{
    ok: boolean;
    newlyStaleResults: string[];
    newlyStaleAssets: string[];
    error?: string;
  }>;
  onDeletePendingFeedback: (
    feedbackId: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  onInvokeAiTask: (params: OmicWorkAiTriggerParams) => void;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
  onJumpToResults: () => void;
}

// Shared Swarm-inspired restrained semantic palette (WCAG AA on dark #161616 & light #ffffff).
export const OMIC_PALETTE = {
  dark: {
    // Done / 已拍板 / 有效 / + Pros / Selected option / Completed bar / Healthy dot
    sage: {
      fg: "#72c479",
      dot: "#65b86c",
      bar: "#65b86c",
      bg: "rgba(101, 184, 108, 0.14)",
      bgSubtle: "rgba(101, 184, 108, 0.06)",
      border: "rgba(114, 196, 121, 0.28)",
    },
    // Pending / 待拍板 / 待重算 Stale / 拟建议 Suggested / In-progress bar
    amber: {
      fg: "#e09f5a",
      dot: "#d6924a",
      bar: "#d6924a",
      bg: "rgba(214, 146, 74, 0.14)",
      bgSubtle: "rgba(214, 146, 74, 0.06)",
      border: "rgba(224, 159, 90, 0.28)",
    },
    // Revision / 需修改 / 需修订 / − Cons
    rose: {
      fg: "#e07a78",
      dot: "#d46866",
      bar: "#d46866",
      bg: "rgba(212, 104, 102, 0.14)",
      bgSubtle: "rgba(212, 104, 102, 0.06)",
      border: "rgba(224, 122, 120, 0.28)",
    },
    // Milestone IDs (R01, R02), 01–04 narrative numerals, active scan scope (Nordic slate-teal)
    milestone: {
      fg: "#76b3c8",
      bg: "rgba(118, 179, 200, 0.12)",
      bgSubtle: "rgba(118, 179, 200, 0.09)",
      border: "rgba(118, 179, 200, 0.25)",
    },
    // Decision IDs (D01, D02), AI Recommended pill & rule (Muted slate-indigo)
    decision: {
      fg: "#89a7d6",
      bg: "rgba(137, 167, 214, 0.11)",
      border: "rgba(137, 167, 214, 0.24)",
      rule: "rgba(137, 167, 214, 0.36)",
    },
    // Secondary milestone states: 草稿 (draft) & 已归档/已替代 (archived/superseded)
    draft: {
      fg: "#9aa8bc",
      dot: "#8797ad",
      bg: "rgba(154, 168, 188, 0.10)",
      border: "rgba(154, 168, 188, 0.24)",
    },
    neutral: {
      fg: "#8c929c",
      dot: "#737984",
      bg: "rgba(140, 146, 156, 0.10)",
      border: "rgba(140, 146, 156, 0.22)",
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
    decision: {
      fg: "#2d5a9e",
      bg: "rgba(45, 90, 158, 0.08)",
      border: "rgba(45, 90, 158, 0.21)",
      rule: "rgba(45, 90, 158, 0.34)",
    },
    draft: {
      fg: "#4a5d78",
      dot: "#627794",
      bg: "rgba(74, 93, 120, 0.08)",
      border: "rgba(74, 93, 120, 0.22)",
    },
    neutral: {
      fg: "#5c6675",
      dot: "#7a8596",
      bg: "rgba(92, 102, 117, 0.08)",
      border: "rgba(92, 102, 117, 0.20)",
    },
  },
} as const;

type OmicPalette = (typeof OMIC_PALETTE)[keyof typeof OMIC_PALETTE];

function isDecisionChangeFeedback(item: PendingFeedbackItem): boolean {
  return (
    !item.consumedAt &&
    (item.kind === "needs_changes" || item.kind === "decision_change_requested")
  );
}

function buildUpdateStalePrompt(
  sessionId: string,
  staleResults: ResultItem[],
  decisions: DecisionNode[],
  isEn: boolean,
): string {
  const resultList = staleResults
    .map((r) => (isEn ? `${r.id} (${r.title})` : `${r.id}（${r.title}）`))
    .join(isEn ? ", " : "、");
  const changedNotes = decisions
    .filter((d) => d.status === "needs_changes")
    .map((d) => `${d.id}: ${d.changeRequest || d.title}`);

  if (isEn) {
    const extra =
      changedNotes.length > 0 ? ` Pending changes: ${changedNotes.join("; ")}.` : "";
    return `Please update ONLY the stale result(s) [${resultList}] in DAG dependency order for conversationId "${sessionId}".${extra} Keep unrelated valid results untouched, and republish updated results via omicwork_publish_milestone.`;
  }
  const extra = changedNotes.length > 0 ? `（待修改决策：${changedNotes.join("；")}）` : "";
  return `请按上游依赖（DAG）顺序仅重做并更新以下过期结果：${resultList}（conversationId: "${sessionId}"）${extra}。不要重复运行仍有效的无关结果，完成后请调用 omicwork_publish_milestone 更新。`;
}

function buildDecisionFeedbackPrompt(
  sessionId: string,
  decision: DecisionNode,
  feedback: string,
  newOption: string | undefined,
  staleResults: string[],
  isEn: boolean,
): string {
  const optObj = newOption ? decision.options.find((o) => o.id === newOption) : undefined;
  if (isEn) {
    const optPart = newOption
      ? ` Suggested option: ${newOption}${optObj ? ` (${optObj.label})` : ""}.`
      : "";
    const stalePart =
      staleResults.length > 0 ? ` Affected stale results: ${staleResults.join(", ")}.` : "";
    return `[Needs changes] Decision ${decision.id} (${decision.title}) in conversationId "${sessionId}": ${feedback}.${optPart}${stalePart} Please review this change request, clarify if needed, update ONLY the affected stale results in DAG order, and finalize ${decision.id} via omicwork_submit_decision.`;
  }
  const optPart = newOption
    ? ` 建议方案 ${newOption}${optObj ? `（${optObj.label}）` : ""}。`
    : "";
  const stalePart =
    staleResults.length > 0 ? ` 受影响的下游过期结果：${staleResults.join("、")}。` : "";
  return `【Needs changes】决策 ${decision.id}（${decision.title}，conversationId: "${sessionId}"）需要修改：${feedback}。${optPart}${stalePart}请先调用 omicwork_status 读取待处理反馈，若方案有歧义先向我确认，确认后仅按依赖顺序重做受影响的过期结果，完成后调用 omicwork_submit_decision 与 omicwork_publish_milestone 更新状态。`;
}

interface DecisionStatusIndicatorProps {
  status: DecisionStatus;
  pal: OmicPalette;
}

function DecisionStatusIndicator({ status, pal }: DecisionStatusIndicatorProps) {
  const { tr } = useI18n();

  if (status === "decided") {
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none"
        style={{
          backgroundColor: pal.sage.bg,
          borderColor: pal.sage.border,
          color: pal.sage.fg,
        }}
      >
        <Check className="h-3 w-3 shrink-0 stroke-[2.25]" aria-hidden="true" />
        <span>{tr("已拍板", "Decided")}</span>
      </span>
    );
  }

  if (status === "pending_human") {
    return (
      <span
        className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none"
        style={{
          backgroundColor: pal.amber.bg,
          borderColor: pal.amber.border,
          color: pal.amber.fg,
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: pal.amber.dot }}
          aria-hidden="true"
        />
        <span>{tr("待拍板", "Pending")}</span>
      </span>
    );
  }

  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none"
      style={{
        backgroundColor: pal.rose.bg,
        borderColor: pal.rose.border,
        color: pal.rose.fg,
      }}
    >
      <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{tr("需修改", "Needs changes")}</span>
    </span>
  );
}

interface DecisionCardProps {
  decision: DecisionNode;
  sessionId: string;
  pendingFeedback: PendingFeedbackItem[];
  isFocused: boolean;
  pal: OmicPalette;
  onRequestDecisionChange: OverviewTabProps["onRequestDecisionChange"];
  onDeletePendingFeedback: OverviewTabProps["onDeletePendingFeedback"];
  onCopyPrompt: OverviewTabProps["onCopyPrompt"];
}

function DecisionCard({
  decision,
  sessionId,
  pendingFeedback,
  isFocused,
  pal,
  onRequestDecisionChange,
  onDeletePendingFeedback,
  onCopyPrompt,
}: DecisionCardProps) {
  const { tr, isEn, fmtRelative } = useI18n();
  const cardRef = useRef<HTMLElement | null>(null);

  const isPending = decision.status === "pending_human";
  const isDecided = decision.status === "decided";
  const isNeedsChanges = decision.status === "needs_changes";

  const [expanded, setExpanded] = useState(isFocused || isPending || isNeedsChanges);
  const [changeText, setChangeText] = useState("");
  const [changeOption, setChangeOption] = useState("");
  const [submittingChange, setSubmittingChange] = useState(false);
  const [validationMsg, setValidationMsg] = useState<string | null>(null);
  const [lastChangePrompt, setLastChangePrompt] = useState<string | null>(null);
  const [lastNewlyStale, setLastNewlyStale] = useState<string[]>([]);
  const [deletingFeedbackId, setDeletingFeedbackId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [showRevisions, setShowRevisions] = useState(false);

  const linkedFeedback = useMemo(
    () =>
      pendingFeedback.filter(
        (item) => item.targetId === decision.id && isDecisionChangeFeedback(item),
      ),
    [pendingFeedback, decision.id],
  );

  useEffect(() => {
    if (isFocused) {
      setExpanded(true);
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [isFocused]);

  useEffect(() => {
    if (linkedFeedback.length === 0 && !isNeedsChanges) {
      setLastChangePrompt(null);
      setLastNewlyStale([]);
    }
  }, [linkedFeedback.length, isNeedsChanges]);

  const chosenOpt = decision.options.find((o) => o.id === decision.selectedOption);
  const recommendedOpt = decision.options.find(
    (o) => o.id === decision.recommendedOption,
  );
  const revisions = decision.revisions ?? [];

  const summaryLine = isNeedsChanges
    ? decision.changeRequest || linkedFeedback[0]?.detail || decision.background
    : isDecided && chosenOpt
      ? `${chosenOpt.id} · ${chosenOpt.label}${decision.humanNote ? ` — ${decision.humanNote}` : ""}`
      : decision.background;

  const hasRecordedFeedback =
    linkedFeedback.length > 0 || Boolean(isNeedsChanges && decision.changeRequest);

  const handleSubmitChange = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = changeText.trim();
    if (!trimmed) {
      setValidationMsg(
        tr("请填写具体的修改意见或说明", "Please enter your change feedback"),
      );
      return;
    }
    setValidationMsg(null);
    setDeleteError(null);
    setSubmittingChange(true);
    try {
      const optToPass = changeOption || undefined;
      const res = await onRequestDecisionChange(decision.id, trimmed, optToPass);
      if (res.ok) {
        setLastChangePrompt(
          buildDecisionFeedbackPrompt(
            sessionId,
            decision,
            trimmed,
            optToPass,
            res.newlyStaleResults,
            isEn,
          ),
        );
        setLastNewlyStale(res.newlyStaleResults);
        setChangeText("");
        setChangeOption("");
      } else if (res.error) {
        setValidationMsg(res.error);
      }
    } finally {
      setSubmittingChange(false);
    }
  };

  const handleDeleteFeedback = async (feedbackId: string) => {
    if (deletingFeedbackId) return;
    setDeleteError(null);
    setDeletingFeedbackId(feedbackId);
    try {
      const res = await onDeletePendingFeedback(feedbackId);
      if (!res.ok) {
        setDeleteError(
          res.error || tr("撤销失败，请稍后重试", "Failed to revoke feedback"),
        );
      }
    } finally {
      setDeletingFeedbackId(null);
    }
  };

  const uniqueLinkedStaleIds = useMemo(
    () => Array.from(new Set(linkedFeedback.flatMap((f) => f.staleResultIds))),
    [linkedFeedback],
  );

  const activeFeedbackTextForCopy =
    decision.changeRequest ||
    linkedFeedback[linkedFeedback.length - 1]?.detail ||
    linkedFeedback[linkedFeedback.length - 1]?.summary ||
    "";

  const baseBorderColor = isFocused ? "var(--accent)" : "var(--border-subtle)";

  return (
    <article
      ref={cardRef}
      className={cn(
        "orion-card overflow-hidden transition-colors",
        isFocused && "orion-highlight-flash",
      )}
      style={{
        backgroundColor: "var(--bg-surface)",
        borderTopColor: baseBorderColor,
        borderRightColor: baseBorderColor,
        borderBottomColor: baseBorderColor,
        borderLeftColor: isNeedsChanges
          ? isFocused
            ? "var(--accent)"
            : pal.rose.dot
          : baseBorderColor,
        borderLeftWidth: isNeedsChanges ? "2px" : undefined,
      }}
    >
      {/* Header Toggle */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-start justify-between gap-4 px-4 py-3.5 text-left transition-colors hover:bg-[var(--bg-hover)]"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{
                backgroundColor: isDecided
                  ? pal.sage.dot
                  : isPending
                    ? pal.amber.dot
                    : pal.rose.dot,
              }}
              aria-hidden="true"
            />
            <span
              className="shrink-0 rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold leading-none tabular-nums"
              style={{
                backgroundColor: pal.decision.bg,
                borderColor: pal.decision.border,
                color: pal.decision.fg,
              }}
            >
              {decision.id}
            </span>
            <h4
              className="min-w-0 truncate text-[13.5px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
              title={decision.title}
            >
              {decision.title}
            </h4>
          </div>
          {!expanded && summaryLine && (
            <p
              className="mt-1.5 pl-4 line-clamp-1 text-[12px] leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              {isDecided && chosenOpt ? (
                <>
                  <span
                    className="font-mono font-semibold"
                    style={{ color: pal.sage.fg }}
                  >
                    {chosenOpt.id}
                  </span>
                  {` · ${chosenOpt.label}${decision.humanNote ? ` — ${decision.humanNote}` : ""}`}
                </>
              ) : (
                summaryLine
              )}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2.5 pt-0.5">
          {linkedFeedback.length > 0 && !expanded && (
            <span
              className="text-[11px] tabular-nums"
              style={{ color: "var(--text-muted)" }}
            >
              {tr("{count} 条意见", "{count} note(s)", {
                count: linkedFeedback.length,
              })}
            </span>
          )}
          <DecisionStatusIndicator status={decision.status} pal={pal} />
          {expanded ? (
            <ChevronDown
              className="h-3.5 w-3.5"
              style={{ color: "var(--text-muted)" }}
            />
          ) : (
            <ChevronRight
              className="h-3.5 w-3.5"
              style={{ color: "var(--text-muted)" }}
            />
          )}
        </div>
      </button>

      {/* Expanded Details */}
      <MotionCollapse open={expanded}>
        <div
          className="space-y-4 border-t px-4 py-4"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {/* Background & AI Recommendation (single quiet block, no nested box clutter) */}
          {(decision.background ||
            decision.recommendedOption ||
            decision.recommendationRationale ||
            decision.decidedAt) && (
            <div className="space-y-2.5">
              {decision.background && (
                <div>
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <span
                      className="text-[10.5px] font-medium tracking-wider uppercase"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {tr("分岔背景", "Background")}
                    </span>
                    {decision.decidedAt && (
                      <span
                        className="text-[11px] tabular-nums"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {tr("拍板于 {time}", "Decided {time}", {
                          time: fmtRelative(decision.decidedAt),
                        })}
                      </span>
                    )}
                  </div>
                  <p
                    className="text-[12.5px] leading-relaxed"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {decision.background}
                  </p>
                </div>
              )}

              {(decision.recommendedOption || decision.recommendationRationale) && (
                <div
                  className="border-l-2 py-0.5 pl-3 text-[12px] leading-relaxed"
                  style={{ borderColor: pal.decision.rule }}
                >
                  {decision.recommendedOption && (
                    <span className="font-medium" style={{ color: pal.decision.fg }}>
                      {tr("AI 推荐 · 方案 {opt}", "AI Recommended · {opt}", {
                        opt: decision.recommendedOption,
                      })}
                      {recommendedOpt && (
                        <span
                          className="font-normal"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {`（${recommendedOpt.label}）`}
                        </span>
                      )}
                    </span>
                  )}
                  {decision.recommendationRationale && (
                    <span style={{ color: "var(--text-secondary)" }}>
                      {decision.recommendedOption ? " — " : ""}
                      {decision.recommendationRationale}
                    </span>
                  )}
                </div>
              )}

              {!decision.background && decision.decidedAt && (
                <div
                  className="text-[11px] tabular-nums"
                  style={{ color: "var(--text-muted)" }}
                >
                  {tr("拍板于 {time}", "Decided {time}", {
                    time: fmtRelative(decision.decidedAt),
                  })}
                </div>
              )}
            </div>
          )}

          {/* Candidate Options (horizontal full-width stacked rows, strictly read-only) */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span
                className="text-[10.5px] font-medium tracking-wider uppercase"
                style={{ color: "var(--text-muted)" }}
              >
                {tr("候选方案", "Candidate Options")}
              </span>
              <span
                className="text-[11px] leading-snug"
                style={{ color: "var(--text-muted)" }}
              >
                {tr(
                  "拍板选择请在 AI Harness（Antigravity / Codex / Claude）中完成；此处仅查看与提交修改意见。",
                  "Finalize selection in your AI Harness (Antigravity / Codex / Claude); this view is read-only with change feedback.",
                )}
              </span>
            </div>

            <div className="flex flex-col gap-2" role="list">
              {decision.options.map((opt) => {
                const isSelected = decision.selectedOption === opt.id;
                const isRecommended = decision.recommendedOption === opt.id;
                const isSuggested = !isSelected && changeOption === opt.id;

                const handleActivate = () => {
                  if (isSelected) {
                    if (changeOption) setChangeOption("");
                    return;
                  }
                  setChangeOption((prev) => (prev === opt.id ? "" : opt.id));
                };

                const rowStyle: React.CSSProperties | undefined = isSelected
                  ? {
                      backgroundColor: pal.sage.bgSubtle,
                      borderTopColor: pal.sage.border,
                      borderRightColor: pal.sage.border,
                      borderBottomColor: pal.sage.border,
                      borderLeftColor: pal.sage.dot,
                      borderLeftWidth: "2.5px",
                    }
                  : isSuggested
                    ? {
                        backgroundColor: pal.amber.bgSubtle,
                        borderTopColor: pal.amber.border,
                        borderRightColor: pal.amber.border,
                        borderBottomColor: pal.amber.border,
                        borderLeftColor: pal.amber.dot,
                        borderLeftWidth: "2.5px",
                      }
                    : undefined;

                return (
                  <div
                    key={opt.id}
                    role="listitem"
                    tabIndex={!isSelected ? 0 : undefined}
                    onClick={() => {
                      if (
                        typeof window !== "undefined" &&
                        window.getSelection()?.toString()
                      ) {
                        return;
                      }
                      handleActivate();
                    }}
                    onKeyDown={
                      !isSelected
                        ? (e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              handleActivate();
                            }
                          }
                        : undefined
                    }
                    title={
                      isSelected
                        ? undefined
                        : isSuggested
                          ? tr(
                              "再次点击取消作为修改建议方案",
                              "Click again to clear suggested option",
                            )
                          : tr(
                              "点击标记为下方修改意见的建议方案（不直接拍板）",
                              "Click to suggest this option in feedback below (read-only)",
                            )
                    }
                    className={cn(
                      "group relative flex w-full items-start gap-3 rounded-lg border px-3.5 py-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--border-strong)]",
                      isSelected
                        ? "cursor-default"
                        : isSuggested
                          ? "cursor-pointer"
                          : "cursor-pointer bg-[var(--bg-surface)] border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]",
                    )}
                    style={rowStyle}
                  >
                    {/* Left Circular Letter / Radio Marker */}
                    <span
                      className="mt-0.5 flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border font-mono text-[11px] font-semibold tabular-nums transition-colors"
                      style={
                        isSelected
                          ? {
                              backgroundColor: pal.sage.bg,
                              borderColor: pal.sage.border,
                              color: pal.sage.fg,
                            }
                          : isSuggested
                            ? {
                                backgroundColor: pal.amber.bg,
                                borderColor: pal.amber.border,
                                color: pal.amber.fg,
                              }
                            : {
                                backgroundColor: "var(--bg-elevated)",
                                borderColor: "var(--border-strong)",
                                color: "var(--text-secondary)",
                              }
                      }
                    >
                      {opt.id}
                    </span>

                    {/* Right Full-Width Body */}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span
                            className={cn(
                              "text-[13px] leading-snug",
                              isSelected ? "font-semibold" : "font-medium",
                            )}
                            style={{ color: "var(--text-primary)" }}
                          >
                            {opt.label}
                          </span>
                          {isRecommended && (
                            <span
                              className="inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium leading-none"
                              style={{
                                backgroundColor: pal.decision.bg,
                                borderColor: pal.decision.border,
                                color: pal.decision.fg,
                              }}
                            >
                              {tr("AI 推荐", "Recommended")}
                            </span>
                          )}
                        </div>

                        {(isSelected || isSuggested) && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            {isSelected ? (
                              <span
                                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium leading-none"
                                style={{
                                  backgroundColor: pal.sage.bg,
                                  borderColor: pal.sage.border,
                                  color: pal.sage.fg,
                                }}
                              >
                                <Check
                                  className="h-3 w-3 stroke-[2.25]"
                                  aria-hidden="true"
                                />
                                <span>{tr("已拍板", "Selected")}</span>
                              </span>
                            ) : (
                              <span
                                className="inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] font-medium leading-none"
                                style={{
                                  backgroundColor: pal.amber.bg,
                                  borderColor: pal.amber.border,
                                  color: pal.amber.fg,
                                }}
                              >
                                {tr("拟建议改选", "Suggested")}
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {opt.summary && (
                        <p
                          className="text-[12px] leading-relaxed"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {opt.summary}
                        </p>
                      )}

                      {(opt.pros.length > 0 || opt.cons.length > 0) && (
                        <ul className="space-y-1 pt-0.5">
                          {opt.pros.map((p, idx) => (
                            <li
                              key={`pro-${idx}`}
                              className="flex items-start gap-2 text-[12px] leading-relaxed"
                            >
                              <span
                                aria-hidden="true"
                                className="mt-[2px] inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[11.5px] font-semibold leading-none"
                                style={{
                                  backgroundColor: pal.sage.bg,
                                  color: pal.sage.fg,
                                }}
                              >
                                +
                              </span>
                              <span style={{ color: "var(--text-secondary)" }}>
                                {p}
                              </span>
                            </li>
                          ))}
                          {opt.cons.map((c, idx) => (
                            <li
                              key={`con-${idx}`}
                              className="flex items-start gap-2 text-[12px] leading-relaxed"
                            >
                              <span
                                aria-hidden="true"
                                className="mt-[2px] inline-flex h-4 w-4 shrink-0 items-center justify-center rounded font-mono text-[11.5px] font-semibold leading-none"
                                style={{
                                  backgroundColor: pal.rose.bg,
                                  color: pal.rose.fg,
                                }}
                              >
                                −
                              </span>
                              <span style={{ color: "var(--text-secondary)" }}>
                                {c}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}

                      {opt.impact && (
                        <div
                          className="border-t pt-1.5 text-[11.5px] leading-relaxed"
                          style={{
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-muted)",
                          }}
                        >
                          <span>{tr("影响范围：", "Impact: ")}</span>
                          <span style={{ color: "var(--text-secondary)" }}>
                            {opt.impact}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Human Note (from harness finalization) */}
          {decision.humanNote && (
            <div
              className="border-t pt-3 text-[12px] leading-relaxed"
              style={{
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <span
                className="mr-1.5 font-medium"
                style={{ color: "var(--text-primary)" }}
              >
                {tr("人工备注：", "Human note:")}
              </span>
              <span>{decision.humanNote}</span>
            </div>
          )}

          {/* Recorded Change Requests / Pending Feedback (with revoke/delete) */}
          {hasRecordedFeedback && (
            <div
              className="overflow-hidden rounded-lg border"
              style={{
                backgroundColor: "var(--bg-surface)",
                borderColor: "var(--border-strong)",
              }}
            >
              <div
                className="flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center gap-2 text-[11.5px] font-medium">
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{
                      backgroundColor: isNeedsChanges
                        ? pal.rose.dot
                        : pal.amber.dot,
                    }}
                    aria-hidden="true"
                  />
                  <span style={{ color: "var(--text-primary)" }}>
                    {tr("已记录修改意见", "Recorded change requests")}
                  </span>
                  {linkedFeedback.length > 0 && (
                    <span
                      className="tabular-nums"
                      style={{ color: "var(--text-muted)" }}
                    >
                      {linkedFeedback.length}
                    </span>
                  )}
                </div>
                {activeFeedbackTextForCopy && (
                  <button
                    type="button"
                    className="orion-btn-ghost h-6 px-2 text-[11px]"
                    onClick={() =>
                      void onCopyPrompt(
                        buildDecisionFeedbackPrompt(
                          sessionId,
                          decision,
                          activeFeedbackTextForCopy,
                          undefined,
                          uniqueLinkedStaleIds,
                          isEn,
                        ),
                        tr("已复制修改指令", "Change prompt copied"),
                      )
                    }
                  >
                    <Copy className="h-3 w-3" />
                    <span>{tr("复制给 AI", "Copy for AI")}</span>
                  </button>
                )}
              </div>

              {linkedFeedback.length > 0 ? (
                <ul>
                  {linkedFeedback.map((item, idx) => {
                    const isDeleting = deletingFeedbackId === item.id;
                    const displayText = item.detail || item.summary;
                    return (
                      <li
                        key={item.id}
                        className={cn(
                          "flex items-start justify-between gap-3 px-3.5 py-2.5",
                          idx > 0 && "border-t",
                        )}
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <div className="min-w-0 flex-1">
                          <p
                            className="break-words text-[12.5px] leading-relaxed"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {displayText}
                          </p>
                          <div
                            className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] tabular-nums"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <span>{fmtRelative(item.createdAt)}</span>
                            {item.staleResultIds.length > 0 && (
                              <span className="font-mono">
                                {tr("影响：{ids}", "Affects: {ids}", {
                                  ids: item.staleResultIds.join(", "),
                                })}
                              </span>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={Boolean(deletingFeedbackId)}
                          onClick={() => void handleDeleteFeedback(item.id)}
                          title={tr(
                            "撤销此条修改意见",
                            "Revoke this change request",
                          )}
                          className="orion-btn-ghost h-7 shrink-0 px-2 text-[11.5px]"
                          style={{
                            color: isDeleting
                              ? "var(--text-muted)"
                              : "var(--text-secondary)",
                          }}
                        >
                          {isDeleting ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                          <span>{isDeleting ? tr("撤销中", "Revoking") : tr("撤销", "Revoke")}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="px-3.5 py-2.5">
                  <p
                    className="break-words text-[12.5px] leading-relaxed"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {decision.changeRequest}
                  </p>
                </div>
              )}

              {deleteError && (
                <div
                  className="border-t px-3.5 py-2 text-[11.5px]"
                  style={{
                    borderColor: "var(--border-subtle)",
                    color: "var(--danger)",
                  }}
                >
                  {deleteError}
                </div>
              )}
            </div>
          )}

          {/* Change Request Form (available for both pending and decided decisions) */}
          <form
            onSubmit={(e) => void handleSubmitChange(e)}
            className="space-y-2.5 rounded-lg border p-3.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <label
                htmlFor={`ow-feedback-${decision.id}`}
                className="text-[12px] font-medium"
                style={{ color: "var(--text-primary)" }}
              >
                {tr("提交修改意见", "Submit change feedback")}
              </label>
              <span
                className="text-[11px]"
                style={{ color: "var(--text-muted)" }}
              >
                {isPending
                  ? tr(
                      "对候选方案的补充或异议可在此记录，同步给 AI Harness 处理",
                      "Record objections or adjustments for your AI Harness",
                    )
                  : tr(
                      "提交后将标记下游依赖结果需复核，发回前可随时撤销",
                      "Flags downstream results for review; revocable before syncing",
                    )}
              </span>
            </div>

            <textarea
              id={`ow-feedback-${decision.id}`}
              rows={2}
              className="orion-input w-full px-3 py-2 text-[12.5px]"
              value={changeText}
              onChange={(e) => {
                setChangeText(e.target.value);
                if (validationMsg) setValidationMsg(null);
              }}
              placeholder={
                isPending
                  ? tr(
                      "例如：补充评估线粒体阈值 15% 对肿瘤亚群的影响后再决定",
                      "e.g., Check how a 15% MT threshold affects tumor subclusters first",
                    )
                  : tr(
                      "例如：改为先保留高线粒体细胞单独建亚群，再决定是否过滤",
                      "e.g., Keep high-MT cells as a separate cluster before deciding to filter",
                    )
              }
            />

            <div className="flex flex-wrap items-center gap-2">
              <select
                className="orion-select h-8 min-w-[200px] flex-1 px-2.5 text-[12px]"
                value={changeOption}
                onChange={(e) => setChangeOption(e.target.value)}
                aria-label={tr("可选建议方案", "Optional suggested option")}
              >
                <option value="">
                  {isPending
                    ? tr(
                        "不指定倾向方案（仅提修改意见）",
                        "No option preference (feedback only)",
                      )
                    : tr(
                        "保持当前方案（仅提修改意见）",
                        "Keep current option (feedback only)",
                      )}
                </option>
                {decision.options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.id} · {opt.label}
                  </option>
                ))}
              </select>

              <button
                type="submit"
                disabled={submittingChange || !changeText.trim()}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  backgroundColor: "var(--text-primary)",
                  color: "var(--bg-surface)",
                }}
              >
                {submittingChange ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
                <span>{tr("提交修改意见", "Submit feedback")}</span>
              </button>
            </div>

            {validationMsg && (
              <p className="text-[11.5px]" style={{ color: "var(--danger)" }}>
                {validationMsg}
              </p>
            )}

            {lastChangePrompt && (
              <div
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--bg-surface)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                <span>
                  <span style={{ color: "var(--text-primary)" }}>
                    {tr("已记录修改意见", "Change feedback saved")}
                  </span>
                  {lastNewlyStale.length > 0
                    ? tr(" · 待复核结果：{ids}", " · Stale results: {ids}", {
                        ids: lastNewlyStale.join(", "),
                      })
                    : ""}
                </span>
                <button
                  type="button"
                  className="orion-btn-secondary h-7 px-2.5 text-[11px]"
                  onClick={() =>
                    void onCopyPrompt(
                      lastChangePrompt,
                      tr(
                        "已复制修改指令，可直接粘贴给 AI",
                        "Prompt copied for AI",
                      ),
                    )
                  }
                >
                  <Copy className="h-3 w-3" />
                  <span>{tr("复制回发指令", "Copy prompt")}</span>
                </button>
              </div>
            )}
          </form>

          {/* Revision History */}
          {revisions.length > 0 && (
            <div
              className="border-t pt-2.5"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                className="orion-btn-ghost -ml-2 h-7 px-2 text-[11.5px]"
                onClick={() => setShowRevisions((v) => !v)}
                aria-expanded={showRevisions}
              >
                <History className="h-3.5 w-3.5" />
                <span>
                  {tr("修订记录 ({count})", "Revisions ({count})", {
                    count: revisions.length,
                  })}
                </span>
                {showRevisions ? (
                  <ChevronDown className="h-3 w-3" />
                ) : (
                  <ChevronRight className="h-3 w-3" />
                )}
              </button>

              {showRevisions && (
                <ul
                  className="mt-2 border-t text-[11.5px]"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  {revisions.map((rev, idx) => (
                    <li
                      key={idx}
                      className={cn(
                        "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2",
                        idx > 0 && "border-t",
                      )}
                      style={{ borderColor: "var(--border-subtle)" }}
                    >
                      <div className="min-w-0 flex-1">
                        <span
                          className="font-mono text-[11px] font-medium"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {rev.previousOption ?? "—"} → {rev.newOption ?? "—"}
                        </span>
                        {(rev.feedback || rev.note) && (
                          <span
                            className="ml-2"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {rev.feedback || rev.note}
                          </span>
                        )}
                      </div>
                      <span
                        className="shrink-0 text-[11px] tabular-nums"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {rev.source} · {fmtRelative(rev.changedAt)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </MotionCollapse>
    </article>
  );
}

export function OverviewTab({
  session,
  focusId,
  onUpdateGoal,
  onRequestDecisionChange,
  onDeletePendingFeedback,
  onInvokeAiTask,
  onCopyPrompt,
  onJumpToResults,
}: OverviewTabProps) {
  const { tr, isEn } = useI18n();
  const { resolvedTheme } = useTheme();
  const pal = OMIC_PALETTE[resolvedTheme];

  const [editingGoal, setEditingGoal] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.goal.title);
  const [summaryDraft, setSummaryDraft] = useState(session.goal.summary);
  const [savingGoal, setSavingGoal] = useState(false);
  const [statusFilter, setStatusFilter] = useState<"all" | DecisionStatus>("all");

  useEffect(() => {
    if (!editingGoal) {
      setTitleDraft(session.goal.title);
      setSummaryDraft(session.goal.summary);
    }
  }, [editingGoal, session.goal.title, session.goal.summary]);

  const staleResults = useMemo(
    () => session.results.filter((r) => r.status === "stale"),
    [session.results],
  );

  const filteredDecisions = useMemo(() => {
    if (statusFilter === "all") return session.decisions;
    return session.decisions.filter((d) => d.status === statusFilter);
  }, [session.decisions, statusFilter]);

  const { counts } = session;
  const hasIssues = counts.needsChangesDecisions > 0 || counts.staleResults > 0;
  const hasPending = counts.pendingDecisions > 0;
  const progressPct =
    counts.totalDecisions > 0
      ? Math.round((counts.decidedDecisions / counts.totalDecisions) * 100)
      : 0;

  const handleSaveGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGoal(true);
    try {
      const ok = await onUpdateGoal(titleDraft.trim(), summaryDraft.trim());
      if (ok) setEditingGoal(false);
    } finally {
      setSavingGoal(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* GOAL Card */}
      <section className="orion-card p-4">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span
            className="text-[10.5px] font-medium tracking-wider uppercase"
            style={{ color: "var(--text-muted)" }}
          >
            {tr("分析目标", "ANALYSIS GOAL")}
          </span>
          {!editingGoal && (
            <button
              type="button"
              className="orion-btn-ghost -mr-1.5 h-7 px-2 text-[11.5px]"
              onClick={() => {
                setTitleDraft(session.goal.title);
                setSummaryDraft(session.goal.summary);
                setEditingGoal(true);
              }}
            >
              <Pencil className="h-3 w-3" />
              <span>{tr("编辑", "Edit")}</span>
            </button>
          )}
        </div>

        {editingGoal ? (
          <form onSubmit={(e) => void handleSaveGoal(e)} className="space-y-2.5">
            <input
              type="text"
              className="orion-input h-9 w-full px-3 text-[13.5px] font-medium"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder={tr(
                "输入本次生信分析的核心研究问题...",
                "Core research question...",
              )}
              autoFocus
            />
            <textarea
              rows={2}
              className="orion-input w-full px-3 py-2 text-[12.5px]"
              value={summaryDraft}
              onChange={(e) => setSummaryDraft(e.target.value)}
              placeholder={tr(
                "简述样本队列、输入数据背景及预期终点...",
                "Briefly describe cohorts, input data, and expected deliverable...",
              )}
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                className="orion-btn-ghost h-7 px-2.5 text-[12px]"
                onClick={() => setEditingGoal(false)}
                disabled={savingGoal}
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="submit"
                className="inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-lg px-3 text-[12px] font-medium transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                style={{
                  backgroundColor: "var(--text-primary)",
                  color: "var(--bg-surface)",
                }}
                disabled={savingGoal}
              >
                {savingGoal && <Loader2 className="h-3 w-3 animate-spin" />}
                <span>{tr("保存目标", "Save Goal")}</span>
              </button>
            </div>
          </form>
        ) : (
          <div>
            <h2
              className="text-[15px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {session.goal.title || tr("暂未设定分析目标", "No analysis goal set yet")}
            </h2>
            <p
              className="mt-1.5 max-w-[82ch] text-[12.5px] leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              {session.goal.summary ||
                tr(
                  "点击右上角「编辑」填写研究问题，或由外部 AI 通过 omicwork_status 自动写入。",
                  "Click Edit to define the goal, or let your AI harness populate it via omicwork_status.",
                )}
            </p>
          </div>
        )}
      </section>

      {/* Swarm-Style Progress Summary Strip & Built-in AI Quick Bar */}
      <section className="orion-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-[240px] flex-1 items-center gap-3">
            {/* Swarm Circular Status Badge */}
            {counts.totalDecisions > 0 && !hasPending && !hasIssues ? (
              <div
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border"
                style={{
                  backgroundColor: pal.sage.bg,
                  borderColor: pal.sage.border,
                  color: pal.sage.fg,
                }}
                aria-hidden="true"
              >
                <Check className="h-3.5 w-3.5 stroke-[2.25]" />
              </div>
            ) : counts.needsChangesDecisions > 0 ? (
              <div
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border"
                style={{
                  backgroundColor: pal.rose.bg,
                  borderColor: pal.rose.border,
                  color: pal.rose.fg,
                }}
                aria-hidden="true"
              >
                <AlertCircle className="h-3.5 w-3.5" />
              </div>
            ) : hasPending || counts.staleResults > 0 ? (
              <div
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border"
                style={{
                  backgroundColor: pal.amber.bg,
                  borderColor: pal.amber.border,
                  color: pal.amber.fg,
                }}
                aria-hidden="true"
              >
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: pal.amber.dot }}
                />
              </div>
            ) : (
              <div
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--border-subtle)",
                }}
                aria-hidden="true"
              >
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: "var(--text-muted)" }}
                />
              </div>
            )}

            {/* Headline + Progress Bar */}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                {counts.totalDecisions === 0 ? (
                  <span
                    className="font-medium tabular-nums"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {tr("尚无登记决策", "No decisions logged yet")}
                  </span>
                ) : !hasPending && !hasIssues ? (
                  <span className="inline-flex flex-wrap items-baseline gap-2">
                    <span>
                      <span
                        className="font-semibold tabular-nums"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {tr("全部 {total} 项", "{total} of {total}", {
                          total: counts.totalDecisions,
                        })}
                      </span>
                      {isEn ? " " : ""}
                      <span style={{ color: "var(--text-secondary)" }}>
                        {tr("决策均已拍板生效", "decisions finalized")}
                      </span>
                    </span>
                    <span
                      className="font-mono text-[11.5px] font-medium tabular-nums"
                      style={{ color: pal.sage.fg }}
                    >
                      {counts.decidedDecisions}/{counts.totalDecisions}
                    </span>
                  </span>
                ) : (
                  <span className="inline-flex flex-wrap items-center gap-1.5 tabular-nums">
                    <span
                      className="font-semibold"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {tr("已拍板 {decided}/{total}", "{decided}/{total} decided", {
                        decided: counts.decidedDecisions,
                        total: counts.totalDecisions,
                      })}
                    </span>
                    {counts.pendingDecisions > 0 && (
                      <>
                        <span
                          style={{ color: "var(--text-muted)" }}
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <span
                          className="font-medium"
                          style={{ color: pal.amber.fg }}
                        >
                          {tr("待拍板 {pending}", "{pending} pending", {
                            pending: counts.pendingDecisions,
                          })}
                        </span>
                      </>
                    )}
                    {counts.needsChangesDecisions > 0 && (
                      <>
                        <span
                          style={{ color: "var(--text-muted)" }}
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <span
                          className="font-medium"
                          style={{ color: pal.rose.fg }}
                        >
                          {tr("需修改 {changes}", "{changes} needs changes", {
                            changes: counts.needsChangesDecisions,
                          })}
                        </span>
                      </>
                    )}
                  </span>
                )}

                {counts.staleResults > 0 && (
                  <button
                    type="button"
                    onClick={onJumpToResults}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-opacity hover:opacity-85"
                    style={{
                      backgroundColor: pal.amber.bg,
                      borderColor: pal.amber.border,
                      color: pal.amber.fg,
                    }}
                  >
                    <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {tr("{count} 个结果过期", "{count} stale", {
                        count: counts.staleResults,
                      })}
                    </span>
                  </button>
                )}
              </div>

              {counts.totalDecisions > 0 && (
                <AnimatedProgressBar
                  value={progressPct}
                  height={4}
                  color={
                    counts.needsChangesDecisions > 0
                      ? pal.rose.bar
                      : hasPending || counts.staleResults > 0
                        ? pal.amber.bar
                        : pal.sage.bar
                  }
                  trackColor="var(--bg-hover)"
                  className="mt-2 max-w-[260px]"
                />
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="orion-btn-secondary h-7 px-2.5 text-[12px]"
              onClick={() => onInvokeAiTask({ taskKind: "summarize_step" })}
              title={tr(
                "调用右侧内置 AI 生成当前阶段总结",
                "Run built-in AI assistant to summarize the current step",
              )}
            >
              <Sparkles className="h-3.5 w-3.5" style={{ color: pal.decision.fg }} />
              <span>{tr("阶段总结", "Summarize step")}</span>
            </button>

            {staleResults.length > 0 && (
              <button
                type="button"
                className="orion-btn-secondary h-7 px-2.5 text-[12px]"
                onClick={() =>
                  void onCopyPrompt(
                    buildUpdateStalePrompt(
                      session.id,
                      staleResults,
                      session.decisions,
                      isEn,
                    ),
                    tr(
                      "已复制「重算过期结果」指令",
                      "Recompute-stale prompt copied",
                    ),
                  )
                }
              >
                <Copy className="h-3 w-3" style={{ color: pal.amber.fg }} />
                <span>{tr("重算过期结果", "Recompute stale")}</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Decisions Section Header & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-baseline gap-2">
          <h3
            className="text-[13.5px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("关键分析决策", "Key Analysis Decisions")}
          </h3>
          <span
            className="text-[12px] tabular-nums"
            style={{ color: "var(--text-muted)" }}
          >
            {session.decisions.length}
          </span>
        </div>

        {session.decisions.length > 0 && (
          <div className="orion-segment">
            {(
              [
                ["all", tr("全部", "All")],
                ["pending_human", tr("待拍板", "Pending")],
                ["decided", tr("已拍板", "Decided")],
                ["needs_changes", tr("需修改", "Needs changes")],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                data-active={statusFilter === key ? "true" : "false"}
                className="orion-segment-item px-2.5 py-1 text-[11.5px]"
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Decisions List */}
      {session.decisions.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<Sparkles className="h-5 w-5" />}
            title={tr("还没有登记关键分岔", "No decision forks recorded yet")}
            description={tr(
              "当 AI 分析遇到质控阈值、去批次策略、聚类分辨率等高影响分岔时，调用 omicwork_propose_decision 后会出现在这里。",
              "High-impact forks (QC thresholds, batch correction, clustering resolution) logged via omicwork_propose_decision appear here.",
            )}
          />
        </div>
      ) : filteredDecisions.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            title={tr("当前筛选条件下没有决策项", "No decisions match this filter")}
          />
        </div>
      ) : (
        <div className="space-y-3">
          {filteredDecisions.map((decision) => (
            <DecisionCard
              key={decision.id}
              decision={decision}
              sessionId={session.id}
              pendingFeedback={session.pendingFeedback}
              isFocused={focusId === decision.id}
              pal={pal}
              onRequestDecisionChange={onRequestDecisionChange}
              onDeletePendingFeedback={onDeletePendingFeedback}
              onCopyPrompt={onCopyPrompt}
            />
          ))}
        </div>
      )}
    </div>
  );
}
