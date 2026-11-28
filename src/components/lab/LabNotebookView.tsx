import { useEffect, useMemo, useState } from "react";
import {
  Calendar,
  Check,
  CheckSquare,
  ClipboardList,
  Edit3,
  Loader2,
  Plus,
  Square,
  Trash2,
} from "lucide-react";
import type {
  LabLog,
  LabLogInput,
  LabLogStatus,
  LabLogStepCheck,
  LabSop,
  ResearchTopic,
  TimelineEvent,
} from "../../types/orion";
import { isTauriRuntime, topicList } from "../../lib/tauri";
import { useI18n } from "../I18nContext";
import { AnimatedNumber, AnimatedProgressBar, CheckBounce } from "../Motion";

interface LabNotebookViewProps {
  sop: LabSop;
  logs: LabLog[];
  timelineEvents: TimelineEvent[];
  onUpsertLog: (payload: LabLogInput) => Promise<void>;
  onDeleteLog: (id: string) => Promise<void>;
  onJumpTimeline: () => void;
}

const STATUS_META: Record<LabLogStatus, { zh: string; en: string; cls: string }> = {
  planned: {
    zh: "计划中",
    en: "Planned",
    cls: "border-slate-500/35 bg-slate-500/10 text-[var(--text-secondary)]",
  },
  running: {
    zh: "进行中",
    en: "In Progress",
    cls: "border-blue-500/35 bg-blue-500/10 text-[var(--accent)]",
  },
  completed: {
    zh: "已完成",
    en: "Completed",
    cls: "border-emerald-500/35 bg-emerald-500/10 text-[var(--emerald,#10b981)]",
  },
  failed: {
    zh: "异常 / 失败",
    en: "Issue / Failed",
    cls: "border-red-500/35 bg-red-500/10 text-[var(--danger,#ef4444)]",
  },
  archived: {
    zh: "已归档",
    en: "Archived",
    cls: "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]",
  },
};

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function LabNotebookView({
  sop,
  logs,
  timelineEvents,
  onUpsertLog,
  onDeleteLog,
  onJumpTimeline,
}: LabNotebookViewProps) {
  const { isEn, tr, fmtDate } = useI18n();
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [topics, setTopics] = useState<ResearchTopic[]>([]);

  const [logId, setLogId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [date, setDate] = useState(todayIso());
  const [researchLine, setResearchLine] = useState("");
  const [status, setStatus] = useState<LabLogStatus>("running");
  const [stepChecks, setStepChecks] = useState<LabLogStepCheck[]>([]);
  const [observations, setObservations] = useState("");
  const [conclusions, setConclusions] = useState("");
  const [nextActions, setNextActions] = useState("");
  const [linkedTimelineId, setLinkedTimelineId] = useState<string>("");

  useEffect(() => {
    const refresh = () => {
      if (!isTauriRuntime()) return;
      void topicList()
        .then(setTopics)
        .catch(() => {});
    };
    refresh();
    window.addEventListener("orion:research-lines-updated", refresh);
    return () => window.removeEventListener("orion:research-lines-updated", refresh);
  }, []);

  const timelineMap = useMemo(() => {
    const map = new Map<string, TimelineEvent>();
    for (const ev of timelineEvents) map.set(ev.id, ev);
    return map;
  }, [timelineEvents]);

  function startNewLog() {
    setLogId(null);
    setTitle(`${sop.title} (${todayIso()})`);
    setDate(todayIso());
    setResearchLine("");
    setStatus("running");
    setStepChecks(
      sop.steps.map((s) => ({
        step: s.step,
        checked: false,
        actualParams: s.params || "",
        note: "",
      })),
    );
    setObservations("");
    setConclusions("");
    setNextActions("");
    setLinkedTimelineId("");
    setEditing(true);
  }

  function startEditLog(log: LabLog) {
    setLogId(log.id);
    setTitle(log.title);
    setDate(log.date || todayIso());
    setResearchLine(log.researchLine);
    setStatus(log.status);
    const existingMap = new Map<number, LabLogStepCheck>();
    for (const sc of log.stepChecks) existingMap.set(sc.step, sc);
    const mergedChecks: LabLogStepCheck[] =
      sop.steps.length > 0
        ? sop.steps.map((s) => {
            const hit = existingMap.get(s.step);
            return (
              hit ?? {
                step: s.step,
                checked: false,
                actualParams: s.params || "",
                note: "",
              }
            );
          })
        : log.stepChecks;
    setStepChecks(mergedChecks);
    setObservations(log.observations);
    setConclusions(log.conclusions);
    setNextActions(log.nextActions);
    setLinkedTimelineId(log.linkedTimelineId ?? "");
    setEditing(true);
  }

  function updateStepCheck(stepNum: number, patch: Partial<LabLogStepCheck>) {
    setStepChecks((prev) =>
      prev.map((sc) => (sc.step === stepNum ? { ...sc, ...patch } : sc)),
    );
  }

  async function handleSaveLog(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      await onUpsertLog({
        id: logId,
        sopId: sop.id,
        title: title.trim(),
        date: date || todayIso(),
        researchLine: researchLine.trim(),
        status,
        stepChecks,
        observations: observations.trim(),
        conclusions: conclusions.trim(),
        nextActions: nextActions.trim(),
        linkedTimelineId: linkedTimelineId || null,
      });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  if (editing) {
    const doneCount = stepChecks.filter((s) => s.checked).length;
    const pct = stepChecks.length > 0 ? Math.round((doneCount / stepChecks.length) * 100) : 0;
    return (
      <form
        onSubmit={(e) => void handleSaveLog(e)}
        className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              {logId ? tr("编辑记录", "Edit Log") : tr("新建记录", "New Log")} · {sop.title}
            </h3>
            {stepChecks.length > 0 && (
              <div className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)]">
                <span className="tabular-nums">
                  <AnimatedNumber value={doneCount} />/<AnimatedNumber value={stepChecks.length} />
                </span>
                <AnimatedProgressBar
                  value={pct}
                  className="h-1.5 w-20 rounded-full bg-[var(--bg-canvas)]"
                  barClassName="h-full rounded-full bg-[var(--accent)]"
                />
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {tr("保存", "Save")}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="md:col-span-5">
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
              {tr("记录标题 *", "Log Title *")}
            </label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="md:col-span-2">
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
              {tr("日期", "Date")}
            </label>
            <input
              type="date"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="md:col-span-2">
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
              {tr("状态", "Status")}
            </label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as LabLogStatus)}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="planned">{tr("计划中", "Planned")}</option>
              <option value="running">{tr("进行中", "In Progress")}</option>
              <option value="completed">{tr("已完成", "Completed")}</option>
              <option value="failed">{tr("异常 / 失败", "Issue / Failed")}</option>
              <option value="archived">{tr("已归档", "Archived")}</option>
            </select>
          </div>
          <div className="md:col-span-3">
            <div className="mb-1 flex items-center justify-between">
              <label className="text-[11px] text-[var(--text-muted)]">
                {tr("所属研究线", "Research Line")}
              </label>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                className="text-[10px] text-[var(--accent)] hover:underline"
              >
                {tr("管理", "Manage")}
              </button>
            </div>
            <input
              list="orion-lab-notebook-topics"
              value={researchLine}
              onChange={(e) => setResearchLine(e.target.value)}
              placeholder={tr("选择或输入研究线", "Select or enter research line")}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <datalist id="orion-lab-notebook-topics">
              {topics.map((t) => (
                <option key={t.id} value={t.name} />
              ))}
            </datalist>
          </div>
          <div className="md:col-span-12">
            <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
              {tr("关联时间轴节点（可选）", "Linked Milestone (Optional)")}
            </label>
            <select
              value={linkedTimelineId}
              onChange={(e) => setLinkedTimelineId(e.target.value)}
              className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="">{tr("不关联", "None")}</option>
              {timelineEvents.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  [{fmtDate(ev.targetDate)}] {ev.title} {ev.researchLine ? `(${ev.researchLine})` : ""}
                </option>
              ))}
            </select>
          </div>
        </div>

        {stepChecks.length > 0 && (
          <div className="space-y-2">
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              {tr("步骤执行清单", "Step Checklist")}
            </div>
            <div className="space-y-2">
              {stepChecks.map((sc) => {
                const sopStep = sop.steps.find((s) => s.step === sc.step);
                return (
                  <div
                    key={sc.step}
                    className={`rounded-xl border p-3 transition-colors ${
                      sc.checked
                        ? "border-emerald-500/35 bg-emerald-500/6"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => updateStepCheck(sc.step, { checked: !sc.checked })}
                        className="inline-flex items-center gap-2 text-left text-xs font-semibold text-[var(--text-primary)]"
                      >
                        <CheckBounce checked={sc.checked}>
                          {sc.checked ? (
                            <CheckSquare className="h-4 w-4 text-[var(--emerald,#10b981)]" />
                          ) : (
                            <Square className="h-4 w-4 text-[var(--text-muted)]" />
                          )}
                        </CheckBounce>
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-bold text-[var(--accent)]">
                          Step {sc.step}
                        </span>
                        <span className={sc.checked ? "line-through opacity-75" : ""}>
                          {sopStep?.title || tr("步骤 {n}", "Step {n}", { n: sc.step })}
                        </span>
                      </button>
                      {sopStep?.params && (
                        <span className="ml-auto text-[11px] text-[var(--text-muted)]">
                          {tr("标准：{params}", "Std: {params}", { params: sopStep.params })}
                        </span>
                      )}
                    </div>
                    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        value={sc.actualParams}
                        onChange={(e) =>
                          updateStepCheck(sc.step, { actualParams: e.target.value })
                        }
                        placeholder={tr("实际参数...", "Actual parameters...")}
                        className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <input
                        value={sc.note}
                        onChange={(e) => updateStepCheck(sc.step, { note: e.target.value })}
                        placeholder={tr("偏差或现象备注...", "Deviation or observation notes...")}
                        className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-primary)]">
              {tr("现象观察", "Observations")}
            </label>
            <textarea
              rows={4}
              value={observations}
              onChange={(e) => setObservations(e.target.value)}
              placeholder={tr("OD260/280、电泳条带、指标曲线...", "OD260/280, gel bands, metric curves...")}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-primary)]">
              {tr("结论分析", "Conclusions")}
            </label>
            <textarea
              rows={4}
              value={conclusions}
              onChange={(e) => setConclusions(e.target.value)}
              placeholder={tr("结果是否符合预期、原因定位...", "Expected vs. actual outcome, root cause...")}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-primary)]">
              {tr("下一步计划", "Next Actions")}
            </label>
            <textarea
              rows={4}
              value={nextActions}
              onChange={(e) => setNextActions(e.target.value)}
              placeholder={tr(
                "计划进行的重复实验、参数调整或下游分析...",
                "Planned replicates, parameter tweaks, or downstream analysis...",
              )}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-3.5">
        <div className="flex items-center gap-2">
          <ClipboardList className="h-4 w-4 text-[var(--accent)]" />
          <span className="text-sm font-semibold text-[var(--text-primary)]">
            {tr("执行记录", "Execution Logs")} (<AnimatedNumber value={logs.length} />)
          </span>
        </div>
        <button
          type="button"
          onClick={startNewLog}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white hover:opacity-90"
        >
          <Plus className="h-3.5 w-3.5" />
          {tr("新建记录", "New Log")}
        </button>
      </div>

      {logs.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] py-12 text-center">
          <ClipboardList className="mx-auto mb-2 h-8 w-8 text-[var(--text-muted)]/40" />
          <p className="text-xs text-[var(--text-muted)]">{tr("暂无实验记录", "No lab logs yet")}</p>
          <button
            type="button"
            onClick={startNewLog}
            className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-medium text-white"
          >
            <Plus className="h-3.5 w-3.5" />
            {tr("新建记录", "New Log")}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          {logs.map((log) => {
            const meta = STATUS_META[log.status] ?? STATUS_META.planned;
            const totalSteps = log.stepChecks.length;
            const doneSteps = log.stepChecks.filter((s) => s.checked).length;
            const pct = totalSteps > 0 ? Math.round((doneSteps / totalSteps) * 100) : 0;
            const linkedEv = log.linkedTimelineId
              ? timelineMap.get(log.linkedTimelineId)
              : undefined;

            return (
              <div
                key={log.id}
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition-colors hover:border-[var(--border-strong)]"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${meta.cls}`}
                      >
                        {isEn ? meta.en : meta.zh}
                      </span>
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {log.title}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-xs text-[var(--text-muted)]">
                      <span className="inline-flex items-center gap-1 tabular-nums">
                        <Calendar className="h-3 w-3" />
                        {fmtDate(log.date)}
                      </span>
                      {log.researchLine && <span>{log.researchLine}</span>}
                      {totalSteps > 0 && (
                        <span className="inline-flex items-center gap-2 tabular-nums text-[var(--accent)]">
                          <span>
                            {tr("{done}/{total} 步", "{done}/{total} steps", {
                              done: doneSteps,
                              total: totalSteps,
                            })}
                          </span>
                          <AnimatedProgressBar
                            value={pct}
                            className="h-1.5 w-16 rounded-full bg-[var(--bg-canvas)]"
                            barClassName="h-full rounded-full bg-[var(--accent)]"
                          />
                        </span>
                      )}
                      {linkedEv && (
                        <button
                          type="button"
                          onClick={onJumpTimeline}
                          className="rounded bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] text-[var(--accent)] hover:underline"
                        >
                          {linkedEv.title}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => startEditLog(log)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-3 w-3" />
                      {tr("编辑", "Edit")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void onDeleteLog(log.id)}
                      title={tr("删除", "Delete")}
                      aria-label={tr("删除", "Delete")}
                      className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {(log.observations || log.conclusions || log.nextActions) && (
                  <div className="mt-3 grid grid-cols-1 gap-2.5 border-t border-[var(--border-subtle)] pt-3 text-xs md:grid-cols-3">
                    {log.observations && (
                      <div className="rounded-lg bg-[var(--bg-canvas)] p-2.5">
                        <div className="mb-1 text-[11px] font-semibold text-[var(--text-muted)]">
                          {tr("现象观察", "Observations")}
                        </div>
                        <p className="whitespace-pre-wrap text-[var(--text-secondary)]">
                          {log.observations}
                        </p>
                      </div>
                    )}
                    {log.conclusions && (
                      <div className="rounded-lg bg-[var(--bg-canvas)] p-2.5">
                        <div className="mb-1 text-[11px] font-semibold text-[var(--text-muted)]">
                          {tr("结论分析", "Conclusions")}
                        </div>
                        <p className="whitespace-pre-wrap text-[var(--text-secondary)]">
                          {log.conclusions}
                        </p>
                      </div>
                    )}
                    {log.nextActions && (
                      <div className="rounded-lg bg-[var(--bg-canvas)] p-2.5">
                        <div className="mb-1 text-[11px] font-semibold text-[var(--text-muted)]">
                          {tr("下一步", "Next Steps")}
                        </div>
                        <p className="whitespace-pre-wrap text-[var(--text-secondary)]">
                          {log.nextActions}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
