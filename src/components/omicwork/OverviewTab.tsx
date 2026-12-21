import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  History,
  Loader2,
  Pencil,
  Send,
  Sparkles,
  Target,
} from "lucide-react";
import type {
  DecisionNode,
  DecisionStatus,
  OmicWorkSessionDetail,
  ResultItem,
} from "../../types/omicwork";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState, cn } from "../SharedUi";
import { AnimatedProgressBar, MotionCollapse } from "../Motion";

export interface OverviewTabProps {
  session: OmicWorkSessionDetail;
  focusId: string | null;
  onUpdateGoal: (title: string, summary: string) => Promise<boolean>;
  onSubmitDecision: (
    decisionId: string,
    selectedOption: string,
    humanNote?: string,
  ) => Promise<{
    ok: boolean;
    newlyStaleResults: string[];
    newlyStaleAssets: string[];
  }>;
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
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
  onJumpToResults: () => void;
}

function buildOrganizeForksPrompt(
  sessionId: string,
  workspace: string | null,
  isEn: boolean,
): string {
  if (isEn) {
    const ws = workspace ? ` (workspace: "${workspace}")` : "";
    return `Please inspect the current OmicWork session (conversationId: "${sessionId}"${ws}), log any high-impact unresolved forks via omicwork_propose_decision, and interview me one decision at a time (recommended option first with concise pros, cons, and impact).`;
  }
  const ws = workspace ? `，工作区：${workspace}` : "";
  return `请检查当前 OmicWork 会话的分析进展与关键分岔（conversationId: "${sessionId}"${ws}），把高影响待拍板分岔用 omicwork_propose_decision 登记下来，并逐项向我确认（推荐选项置顶，简明说明优缺点与影响范围）。`;
}

function buildSummarizeStepPrompt(
  sessionId: string,
  workspace: string | null,
  isEn: boolean,
): string {
  if (isEn) {
    const ws = workspace ? ` (workspace: "${workspace}")` : "";
    return `Please summarize the just-completed bioinformatics step (conversationId: "${sessionId}"${ws}) into a 4-section plain-language result card via omicwork_publish_milestone with path-referenced figures/tables (no file copying, no terminal logs).`;
  }
  const ws = workspace ? `，工作区：${workspace}` : "";
  return `请将刚完成的生信分析整理为一份 4 段白话阶段解读（conversationId: "${sessionId}"${ws}），通过 omicwork_publish_milestone 发布到 Results & figures 并仅用路径引用挂载关键图表与汇总表（不复制大文件、不附带终端日志）。`;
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
    const extra = changedNotes.length > 0 ? ` Pending changes: ${changedNotes.join("; ")}.` : "";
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
      ? ` Switched option to ${newOption}${optObj ? ` (${optObj.label})` : ""}.`
      : "";
    const stalePart =
      staleResults.length > 0 ? ` Affected stale results: ${staleResults.join(", ")}.` : "";
    return `[Needs changes] Decision ${decision.id} (${decision.title}) in conversationId "${sessionId}": ${feedback}.${optPart}${stalePart} Please review this change request, clarify if needed, update ONLY the affected stale results in DAG order, and mark ${decision.id} decided again via omicwork_submit_decision.`;
  }
  const optPart = newOption
    ? ` 同时改选为方案 ${newOption}${optObj ? `（${optObj.label}）` : ""}。`
    : "";
  const stalePart =
    staleResults.length > 0 ? ` 受影响的下游过期结果：${staleResults.join("、")}。` : "";
  return `【Needs changes】决策 ${decision.id}（${decision.title}，conversationId: "${sessionId}"）需要修改：${feedback}。${optPart}${stalePart}请先调用 omicwork_status 读取待处理反馈，若方案有歧义先向我确认，确认后仅按依赖顺序重做受影响的过期结果，完成后调用 omicwork_submit_decision 与 omicwork_publish_milestone 恢复绿色有效状态。`;
}

interface DecisionCardProps {
  decision: DecisionNode;
  sessionId: string;
  isFocused: boolean;
  onSubmitDecision: OverviewTabProps["onSubmitDecision"];
  onRequestDecisionChange: OverviewTabProps["onRequestDecisionChange"];
  onCopyPrompt: OverviewTabProps["onCopyPrompt"];
}

function DecisionCard({
  decision,
  sessionId,
  isFocused,
  onSubmitDecision,
  onRequestDecisionChange,
  onCopyPrompt,
}: DecisionCardProps) {
  const { tr, isEn, fmtRelative } = useI18n();
  const cardRef = useRef<HTMLElement | null>(null);

  const isPending = decision.status === "pending_human";
  const isDecided = decision.status === "decided";
  const isNeedsChanges = decision.status === "needs_changes";

  const [expanded, setExpanded] = useState(isFocused || isPending || isNeedsChanges);
  const [selectedDraft, setSelectedDraft] = useState<string | null>(
    decision.selectedOption ?? decision.recommendedOption,
  );
  const [noteDraft, setNoteDraft] = useState<string>(decision.humanNote ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [validationMsg, setValidationMsg] = useState<string | null>(null);

  const [changeText, setChangeText] = useState("");
  const [changeOption, setChangeOption] = useState("");
  const [submittingChange, setSubmittingChange] = useState(false);
  const [lastChangePrompt, setLastChangePrompt] = useState<string | null>(null);
  const [lastNewlyStale, setLastNewlyStale] = useState<string[]>([]);
  const [showRevisions, setShowRevisions] = useState(false);

  useEffect(() => {
    setSelectedDraft(decision.selectedOption ?? decision.recommendedOption);
    setNoteDraft(decision.humanNote ?? "");
  }, [decision.selectedOption, decision.recommendedOption, decision.humanNote]);

  useEffect(() => {
    if (isFocused) {
      setExpanded(true);
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [isFocused]);

  const chosenOpt = decision.options.find((o) => o.id === decision.selectedOption);

  const dotColor = isDecided
    ? "var(--emerald)"
    : isPending
      ? "var(--amber)"
      : "var(--danger)";

  const statusBadgeVariant = isDecided ? "emerald" : isPending ? "amber" : "danger";
  const statusLabel = isDecided
    ? tr("已拍板", "Decided")
    : isPending
      ? tr("待拍板", "Pending")
      : tr("需修改", "Needs changes");

  const summaryLine = isNeedsChanges
    ? decision.changeRequest || decision.background
    : isDecided && chosenOpt
      ? `${chosenOpt.id} · ${chosenOpt.label}${decision.humanNote ? ` — ${decision.humanNote}` : ""}`
      : decision.background;

  const handleSubmitPending = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedDraft) {
      setValidationMsg(tr("请先选择一个方案", "Please select an option first"));
      return;
    }
    setValidationMsg(null);
    setSubmitting(true);
    try {
      await onSubmitDecision(decision.id, selectedDraft, noteDraft.trim());
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitNeedsChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = changeText.trim();
    if (!trimmed) {
      setValidationMsg(tr("请填写具体的修改原因或要求", "Please enter change feedback"));
      return;
    }
    setValidationMsg(null);
    setSubmittingChange(true);
    try {
      const optToPass = changeOption || undefined;
      const res = await onRequestDecisionChange(decision.id, trimmed, optToPass);
      if (res.ok) {
        const prompt = buildDecisionFeedbackPrompt(
          sessionId,
          decision,
          trimmed,
          optToPass,
          res.newlyStaleResults,
          isEn,
        );
        setLastChangePrompt(prompt);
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

  const revisions = decision.revisions ?? [];

  return (
    <article
      ref={cardRef}
      className={cn(
        "orion-card overflow-hidden transition-colors",
        isFocused && "orion-highlight-flash",
      )}
      style={{
        borderColor: isNeedsChanges
          ? "var(--danger-border)"
          : isFocused
            ? "var(--accent)"
            : isPending
              ? "var(--amber-border)"
              : "var(--border-subtle)",
      }}
    >
      {/* Header Toggle */}
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-start justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: dotColor }}
              aria-hidden="true"
            />
            <span
              className="rounded border px-1.5 py-0.5 font-mono text-[11px] font-medium"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              {decision.id}
            </span>
            <h4
              className="truncate text-[13.5px] font-semibold"
              style={{ color: "var(--text-primary)" }}
              title={decision.title}
            >
              {decision.title}
            </h4>
          </div>
          {summaryLine && (
            <p
              className="mt-1 line-clamp-2 text-[12px] leading-relaxed"
              style={{ color: "var(--text-secondary)" }}
            >
              {summaryLine}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          <Badge variant={statusBadgeVariant} size="xs" dot>
            {statusLabel}
          </Badge>
          {expanded ? (
            <ChevronDown className="h-4 w-4" style={{ color: "var(--text-muted)" }} />
          ) : (
            <ChevronRight className="h-4 w-4" style={{ color: "var(--text-muted)" }} />
          )}
        </div>
      </button>

      {/* Expanded Details */}
      <MotionCollapse open={expanded}>
        <div
          className="space-y-3.5 border-t px-4 py-3.5"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {/* Meta row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {decision.recommendedOption && (
                <Badge variant="accent" size="xs">
                  <Sparkles className="h-3 w-3" />
                  {tr("AI 推荐方案 {opt}", "AI Recommended: {opt}", {
                    opt: decision.recommendedOption,
                  })}
                </Badge>
              )}
              {decision.decidedAt && (
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("拍板于 {time}", "Decided {time}", {
                    time: fmtRelative(decision.decidedAt),
                  })}
                </span>
              )}
            </div>
            {revisions.length > 0 && (
              <button
                type="button"
                className="orion-btn-ghost h-6 px-2 text-[11px]"
                onClick={() => setShowRevisions((v) => !v)}
              >
                <History className="h-3 w-3" />
                <span>
                  {tr("修订记录 ({count})", "Revisions ({count})", {
                    count: revisions.length,
                  })}
                </span>
              </button>
            )}
          </div>

          {decision.background && (
            <div
              className="rounded-lg border px-3 py-2.5 text-[12.5px] leading-relaxed"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <div
                className="mb-1 text-[10.5px] font-semibold tracking-wider uppercase"
                style={{ color: "var(--text-muted)" }}
              >
                {tr("分岔背景", "Background")}
              </div>
              {decision.background}
            </div>
          )}

          {decision.recommendationRationale && (
            <div
              className="rounded-lg border px-3 py-2 text-[12px] leading-relaxed"
              style={{
                backgroundColor: "var(--accent-soft)",
                borderColor: "var(--accent-border)",
                color: "var(--text-primary)",
              }}
            >
              <strong style={{ color: "var(--accent)" }}>
                {tr("AI 推荐理由：", "AI Rationale: ")}
              </strong>
              {decision.recommendationRationale}
            </div>
          )}

          {isNeedsChanges && decision.changeRequest && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: "var(--danger-soft)",
                borderColor: "var(--danger-border)",
                color: "var(--danger)",
              }}
            >
              <div className="min-w-0 flex-1">
                <strong>{tr("当前修改反馈：", "Active change request: ")}</strong>
                <span style={{ color: "var(--text-primary)" }}>{decision.changeRequest}</span>
              </div>
              <button
                type="button"
                className="orion-btn-secondary h-7 px-2.5 text-[11px]"
                onClick={() =>
                  void onCopyPrompt(
                    buildDecisionFeedbackPrompt(
                      sessionId,
                      decision,
                      decision.changeRequest || "",
                      decision.selectedOption || undefined,
                      [],
                      isEn,
                    ),
                    tr("已复制修改指令", "Change prompt copied"),
                  )
                }
              >
                <Copy className="h-3 w-3" />
                {tr("复制给 AI", "Copy for AI")}
              </button>
            </div>
          )}

          {/* Options Grid */}
          <div className="space-y-2">
            <div
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: "var(--text-muted)" }}
            >
              {tr("候选方案", "Candidate Options")}
            </div>
            <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-2">
              {decision.options.map((opt) => {
                const isSelected = isPending
                  ? selectedDraft === opt.id
                  : decision.selectedOption === opt.id;
                const isRecommended = decision.recommendedOption === opt.id;

                const cardStyle: React.CSSProperties = {
                  backgroundColor: isSelected ? "var(--accent-soft)" : "var(--bg-elevated)",
                  borderColor: isSelected ? "var(--accent)" : "var(--border-subtle)",
                };

                const content = (
                  <>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md font-mono text-[11px] font-bold"
                          style={{
                            backgroundColor: isSelected ? "var(--accent)" : "var(--bg-surface)",
                            color: isSelected ? "#ffffff" : "var(--text-primary)",
                            border: isSelected ? "none" : "1px solid var(--border-strong)",
                          }}
                        >
                          {opt.id}
                        </span>
                        <span
                          className="text-[13px] font-semibold"
                          style={{ color: "var(--text-primary)" }}
                        >
                          {opt.label}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {isRecommended && (
                          <Badge variant="accent" size="xs">
                            {tr("推荐", "Rec")}
                          </Badge>
                        )}
                        {isSelected && (
                          <Badge variant="emerald" size="xs">
                            <Check className="h-2.5 w-2.5" />
                            {isPending ? tr("待确认", "Picked") : tr("已选", "Selected")}
                          </Badge>
                        )}
                      </div>
                    </div>

                    {opt.summary && (
                      <p
                        className="mt-1.5 text-[12px] leading-relaxed"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {opt.summary}
                      </p>
                    )}

                    {opt.pros.length > 0 && (
                      <ul className="mt-2 space-y-0.5 text-[11.5px]">
                        {opt.pros.map((p, idx) => (
                          <li key={idx} style={{ color: "var(--emerald)" }}>
                            + {p}
                          </li>
                        ))}
                      </ul>
                    )}

                    {opt.cons.length > 0 && (
                      <ul className="mt-1 space-y-0.5 text-[11.5px]">
                        {opt.cons.map((c, idx) => (
                          <li key={idx} style={{ color: "var(--amber)" }}>
                            − {c}
                          </li>
                        ))}
                      </ul>
                    )}

                    {opt.impact && (
                      <div
                        className="mt-2 border-t pt-1.5 text-[11px]"
                        style={{
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-muted)",
                        }}
                      >
                        {tr("影响范围：", "Impact: ")}
                        {opt.impact}
                      </div>
                    )}
                  </>
                );

                if (isPending) {
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={submitting}
                      onClick={() => {
                        setSelectedDraft(opt.id);
                        setValidationMsg(null);
                      }}
                      className="flex cursor-pointer flex-col rounded-xl border p-3 text-left transition-all hover:border-[var(--accent-border)]"
                      style={cardStyle}
                    >
                      {content}
                    </button>
                  );
                }

                return (
                  <div
                    key={opt.id}
                    className="flex flex-col rounded-xl border p-3"
                    style={cardStyle}
                  >
                    {content}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Pending Human Decision Submission Form */}
          {isPending ? (
            <form
              onSubmit={(e) => void handleSubmitPending(e)}
              className="space-y-2.5 rounded-xl border p-3"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <label
                htmlFor={`ow-note-${decision.id}`}
                className="block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("补充说明（可选，会随拍板记录回传给 AI）", "Human note (optional)")}
              </label>
              <textarea
                id={`ow-note-${decision.id}`}
                rows={2}
                className="orion-input w-full px-3 py-2 text-[12.5px]"
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                placeholder={tr(
                  "例如：保留高线粒体细胞单独建亚群观察，不要直接过滤",
                  "e.g., Keep high-MT cluster for separate inspection instead of dropping",
                )}
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11.5px]" style={{ color: "var(--danger)" }}>
                  {validationMsg || ""}
                </span>
                <button
                  type="submit"
                  className="orion-btn-primary h-8 px-3.5 text-[12px]"
                  disabled={submitting || !selectedDraft}
                >
                  {submitting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {selectedDraft
                      ? tr("确认拍板方案 {opt}", "Confirm Option {opt}", { opt: selectedDraft })
                      : tr("确认拍板", "Confirm Decision")}
                  </span>
                </button>
              </div>
            </form>
          ) : (
            <>
              {decision.humanNote && (
                <div
                  className="rounded-lg border px-3 py-2 text-[12px]"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <span className="font-medium" style={{ color: "var(--text-primary)" }}>
                    {tr("人工备注：", "Human note: ")}
                  </span>
                  {decision.humanNote}
                </div>
              )}

              {/* Needs changes box */}
              <form
                onSubmit={(e) => void handleSubmitNeedsChanges(e)}
                className="space-y-2.5 rounded-xl border p-3"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  borderColor: "var(--amber-border)",
                }}
              >
                <div
                  className="flex items-center gap-1.5 text-[12px] font-semibold"
                  style={{ color: "var(--amber)" }}
                >
                  <AlertTriangle className="h-3.5 w-3.5" />
                  <span>{tr("需要修改此决策 (Needs changes)", "Request changes on this decision")}</span>
                </div>
                <textarea
                  rows={2}
                  className="orion-input w-full px-3 py-2 text-[12.5px]"
                  value={changeText}
                  onChange={(e) => setChangeText(e.target.value)}
                  placeholder={tr(
                    "写下修改要求（提交后将自动标红所有下游依赖结果，并生成一键回发 AI 指令）",
                    "Describe requested changes (automatically flags downstream dependent results stale and prepares a 1-click AI prompt)",
                  )}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    className="orion-select h-8 flex-1 text-[12px]"
                    value={changeOption}
                    onChange={(e) => setChangeOption(e.target.value)}
                    aria-label={tr("可选改选方案", "Optional new option")}
                  >
                    <option value="">
                      {tr("保持当前方案（仅提修改意见）", "Keep current option (feedback only)")}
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
                    className="orion-btn-danger h-8 px-3 text-[12px]"
                  >
                    {submittingChange ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Send className="h-3.5 w-3.5" />
                    )}
                    <span>{tr("提交修改意见", "Submit Needs Changes")}</span>
                  </button>
                </div>

                {validationMsg && (
                  <p className="text-[11.5px]" style={{ color: "var(--danger)" }}>
                    {validationMsg}
                  </p>
                )}

                {lastChangePrompt && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      backgroundColor: "var(--amber-soft)",
                      borderColor: "var(--amber-border)",
                      color: "var(--text-primary)",
                    }}
                  >
                    <span>
                      {tr("已记录修改意见", "Change request saved")}
                      {lastNewlyStale.length > 0
                        ? tr(" · 受影响过期结果: {ids}", " · Newly stale results: {ids}", {
                            ids: lastNewlyStale.join(", "),
                          })
                        : ""}
                    </span>
                    <button
                      type="button"
                      className="orion-btn-primary h-7 px-2.5 text-[11.5px]"
                      onClick={() =>
                        void onCopyPrompt(
                          lastChangePrompt,
                          tr("已复制修改指令，可直接粘贴给 AI", "Prompt copied for AI"),
                        )
                      }
                    >
                      <Copy className="h-3 w-3" />
                      {tr("复制回发指令", "Copy Prompt for AI")}
                    </button>
                  </div>
                )}
              </form>
            </>
          )}

          {/* Revision history */}
          {showRevisions && revisions.length > 0 && (
            <div
              className="space-y-1.5 rounded-lg border p-2.5 text-[11.5px]"
              style={{
                backgroundColor: "var(--bg-canvas)",
                borderColor: "var(--border-subtle)",
              }}
            >
              {revisions.map((rev, idx) => (
                <div
                  key={idx}
                  className="flex flex-wrap items-baseline justify-between gap-2"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <span>
                    <span className="font-mono">
                      {rev.previousOption ?? "—"} → {rev.newOption ?? "—"}
                    </span>
                    {rev.feedback ? ` · ${rev.feedback}` : rev.note ? ` · ${rev.note}` : ""}
                  </span>
                  <span className="text-[10.5px]" style={{ color: "var(--text-muted)" }}>
                    {rev.source} · {fmtRelative(rev.changedAt)}
                  </span>
                </div>
              ))}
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
  onSubmitDecision,
  onRequestDecisionChange,
  onCopyPrompt,
  onJumpToResults,
}: OverviewTabProps) {
  const { tr, isEn } = useI18n();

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
          <div className="flex items-center gap-1.5">
            <Target className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
            <span
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: "var(--text-muted)" }}
            >
              {tr("分析目标 (GOAL)", "ANALYSIS GOAL")}
            </span>
          </div>
          {!editingGoal && (
            <button
              type="button"
              className="orion-btn-ghost h-7 px-2 text-[11.5px]"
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
              placeholder={tr("输入本次生信分析的核心研究问题...", "Core research question...")}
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
                className="orion-btn-primary h-7 px-3 text-[12px]"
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
              className="mt-1 text-[12.5px] leading-relaxed"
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

      {/* Decision Progress & AI Prompt Quick Bar */}
      <section className="orion-card p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            {hasIssues ? (
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: "var(--danger)" }}
              />
            ) : hasPending ? (
              <span
                className="h-2.5 w-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: "var(--amber)" }}
              />
            ) : (
              <CheckCircle2
                className="h-4 w-4 shrink-0"
                style={{ color: "var(--emerald)" }}
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[12.5px] font-medium">
                <span style={{ color: "var(--text-primary)" }}>
                  {counts.totalDecisions === 0
                    ? tr("尚无登记决策", "No decisions logged yet")
                    : !hasPending && !hasIssues
                      ? tr(
                          "全部 {total} 项关键决策均已确认生效",
                          "All {total} key decisions finalized & valid",
                          { total: counts.totalDecisions },
                        )
                      : tr(
                          "已拍板 {decided}/{total} · 待拍板 {pending} · 需修改 {changes}",
                          "{decided}/{total} decided · {pending} pending · {changes} needs changes",
                          {
                            decided: counts.decidedDecisions,
                            total: counts.totalDecisions,
                            pending: counts.pendingDecisions,
                            changes: counts.needsChangesDecisions,
                          },
                        )}
                </span>
                {counts.staleResults > 0 && (
                  <Badge variant="danger" size="xs" dot onClick={onJumpToResults}>
                    {tr("{count} 个结果过期", "{count} stale results", {
                      count: counts.staleResults,
                    })}
                  </Badge>
                )}
              </div>
              {counts.totalDecisions > 0 && (
                <AnimatedProgressBar
                  value={progressPct}
                  height={4}
                  color={hasIssues ? "var(--danger)" : hasPending ? "var(--amber)" : "var(--emerald)"}
                  className="mt-1.5 max-w-xs"
                />
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
              onClick={() =>
                void onCopyPrompt(
                  buildOrganizeForksPrompt(session.id, session.workspace, isEn),
                  tr("已复制「整理分岔」指令", "Organize-forks prompt copied"),
                )
              }
            >
              <Copy className="h-3 w-3" />
              <span>{tr("整理分岔指令", "Organize forks")}</span>
            </button>
            <button
              type="button"
              className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
              onClick={() =>
                void onCopyPrompt(
                  buildSummarizeStepPrompt(session.id, session.workspace, isEn),
                  tr("已复制「阶段总结」指令", "Summarize-step prompt copied"),
                )
              }
            >
              <Copy className="h-3 w-3" />
              <span>{tr("阶段总结指令", "Summarize step")}</span>
            </button>
            {staleResults.length > 0 && (
              <button
                type="button"
                className="orion-btn-danger h-7 px-2.5 text-[11.5px]"
                onClick={() =>
                  void onCopyPrompt(
                    buildUpdateStalePrompt(session.id, staleResults, session.decisions, isEn),
                    tr("已复制「重算过期结果」指令", "Recompute-stale prompt copied"),
                  )
                }
              >
                <Copy className="h-3 w-3" />
                <span>{tr("重算过期结果", "Recompute stale")}</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Decisions Section Header & Filter */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2">
          <h3
            className="text-[13.5px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {tr("关键分析决策", "Key Analysis Decisions")}
          </h3>
          <Badge variant="default" size="xs" className="tabular-nums">
            {session.decisions.length}
          </Badge>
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
        <div className="space-y-2.5">
          {filteredDecisions.map((decision) => (
            <DecisionCard
              key={decision.id}
              decision={decision}
              sessionId={session.id}
              isFocused={focusId === decision.id}
              onSubmitDecision={onSubmitDecision}
              onRequestDecisionChange={onRequestDecisionChange}
              onCopyPrompt={onCopyPrompt}
            />
          ))}
        </div>
      )}
    </div>
  );
}
