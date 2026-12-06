import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Compass,
  Edit3,
  Loader2,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { ResearchLineStat, ResearchTopic } from "../types/orion";
import {
  dashboardGetOverview,
  isTauriRuntime,
  topicDelete,
  topicList,
  topicRenameReferences,
  topicUpsert,
} from "../lib/tauri";
import { Badge, ConfirmDialog, EmptyState, cn, getErrorMessage } from "./SharedUi";
import { useToast } from "./ToastContext";
import { useI18n } from "./I18nContext";
import {
  AnimatedNumber,
  MotionCollapse,
  SpringDrawer,
  StaggerItem,
} from "./Motion";

interface ResearchLinesDrawerProps {
  open: boolean;
  onClose: () => void;
}

const COLOR_SWATCHES = [
  "#2f81f7",
  "#6366f1",
  "#10b981",
  "#f0883e",
  "#ec4899",
  "#a371f7",
  "#06b6d4",
  "#64748b",
] as const;

interface LineFormState {
  id: string | null;
  originalName: string;
  name: string;
  color: string;
  description: string;
  keywords: string[];
  keywordDraft: string;
  active: boolean;
  cascadeRename: boolean;
}

function createEmptyForm(presetName = ""): LineFormState {
  return {
    id: null,
    originalName: "",
    name: presetName,
    color: COLOR_SWATCHES[0],
    description: "",
    keywords: [],
    keywordDraft: "",
    active: true,
    cascadeRename: true,
  };
}

export function ResearchLinesDrawer({ open, onClose }: ResearchLinesDrawerProps) {
  const toast = useToast();
  const { tr } = useI18n();

  const [topics, setTopics] = useState<ResearchTopic[]>([]);
  const [stats, setStats] = useState<ResearchLineStat[]>([]);
  const [loading, setLoading] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<LineFormState>(() => createEmptyForm());
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<ResearchTopic | null>(null);
  const [deleting, setDeleting] = useState(false);
  const selfDispatchingRef = useRef(false);

  const emitLinesUpdated = useCallback(() => {
    selfDispatchingRef.current = true;
    try {
      window.dispatchEvent(new Event("orion:research-lines-updated"));
    } finally {
      selfDispatchingRef.current = false;
    }
  }, []);

  const loadAll = useCallback(async (silent = false) => {
    if (!isTauriRuntime()) return;
    if (!silent) setLoading(true);
    try {
      const [topicRes, ovRes] = await Promise.allSettled([
        topicList(),
        dashboardGetOverview(),
      ]);
      if (topicRes.status === "fulfilled") {
        setTopics(topicRes.value);
      }
      if (ovRes.status === "fulfilled") {
        setStats(ovRes.value.researchLineStats ?? []);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadAll();
    const onExternalUpdate = () => {
      if (selfDispatchingRef.current) return;
      void loadAll(true);
    };
    window.addEventListener("orion:research-lines-updated", onExternalUpdate);
    window.addEventListener("orion:sync-completed", onExternalUpdate);
    return () => {
      window.removeEventListener("orion:research-lines-updated", onExternalUpdate);
      window.removeEventListener("orion:sync-completed", onExternalUpdate);
    };
  }, [open, loadAll]);

  const statByName = useMemo(() => {
    const map = new Map<string, ResearchLineStat>();
    for (const st of stats) {
      map.set(st.name.trim(), st);
    }
    return map;
  }, [stats]);

  const orphanStats = useMemo(() => {
    const known = new Set(topics.map((t) => t.name.trim()));
    return stats.filter((st) => st.name.trim() && !known.has(st.name.trim()));
  }, [topics, stats]);

  const startCreate = (presetName = "") => {
    setForm(createEmptyForm(presetName));
    setFormOpen(true);
  };

  const startEdit = (topic: ResearchTopic) => {
    setForm({
      id: topic.id,
      originalName: topic.name,
      name: topic.name,
      color: topic.color || COLOR_SWATCHES[0],
      description: topic.description || "",
      keywords: [...topic.keywords],
      keywordDraft: "",
      active: topic.active,
      cascadeRename: true,
    });
    setFormOpen(true);
  };

  const commitKeywordDraft = () => {
    const pieces = form.keywordDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setForm((prev) => ({
      ...prev,
      keywords: Array.from(new Set([...prev.keywords, ...pieces])),
      keywordDraft: "",
    }));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = form.name.trim();
    if (!cleanName) {
      toast.warning(tr("请输入研究线名称", "Please enter a research line name"));
      return;
    }

    const extraKw = form.keywordDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const mergedKeywords = Array.from(new Set([...form.keywords, ...extraKw]));

    setSaving(true);
    try {
      await topicUpsert({
        id: form.id,
        name: cleanName,
        color: form.color,
        description: form.description.trim(),
        keywords: mergedKeywords,
        active: form.active,
      });

      let cascadedTotal = 0;
      let cascadedExpenses = 0;
      if (
        form.id &&
        form.cascadeRename &&
        form.originalName.trim() &&
        form.originalName.trim() !== cleanName
      ) {
        try {
          const res = await topicRenameReferences(form.originalName.trim(), cleanName);
          cascadedExpenses = res.expensesUpdated ?? 0;
          cascadedTotal =
            res.ideasUpdated +
            res.eventsUpdated +
            res.logsUpdated +
            res.dailyNotesUpdated +
            cascadedExpenses;
        } catch {
          // Graceful if older backend binary doesn't expose cascade command yet
        }
      }

      await loadAll();
      setFormOpen(false);
      emitLinesUpdated();
      toast.success(
        cascadedTotal > 0
          ? cascadedExpenses > 0
            ? tr(
                "已保存，并同步更新 {count} 条关联记录（含 {expenses} 条账目）",
                "Saved and updated {count} linked records ({expenses} expenses)",
                { count: cascadedTotal, expenses: cascadedExpenses },
              )
            : tr(
                "已保存，并同步更新 {count} 条关联记录",
                "Saved and updated {count} linked records",
                { count: cascadedTotal },
              )
          : form.id
            ? tr("已更新研究线", "Research line updated")
            : tr("已新建研究线", "Research line created"),
      );
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存失败", "Save failed"));
    } finally {
      setSaving(false);
    }
  };

  const handlePromoteOrphan = async (name: string) => {
    setSaving(true);
    try {
      const idx = topics.length % COLOR_SWATCHES.length;
      await topicUpsert({
        id: null,
        name,
        color: COLOR_SWATCHES[idx],
        keywords: [],
        description: "",
        active: true,
      });
      await loadAll();
      emitLinesUpdated();
      toast.success(tr("已收录「{name}」", 'Registered "{name}"', { name }));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("收录失败", "Registration failed"));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (topic: ResearchTopic) => {
    try {
      await topicUpsert({
        id: topic.id,
        name: topic.name,
        keywords: topic.keywords,
        description: topic.description,
        color: topic.color,
        active: !topic.active,
      });
      await loadAll();
      emitLinesUpdated();
    } catch (err) {
      toast.error(getErrorMessage(err), tr("更新状态失败", "Failed to update status"));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await topicDelete(deleteTarget.id);
      setDeleteTarget(null);
      await loadAll();
      emitLinesUpdated();
      toast.success(tr("已删除研究线", "Research line deleted"));
    } catch (err) {
      toast.error(getErrorMessage(err), tr("删除失败", "Delete failed"));
    } finally {
      setDeleting(false);
    }
  };

  const isRenamingExisting =
    Boolean(form.id) &&
    Boolean(form.originalName.trim()) &&
    form.name.trim().length > 0 &&
    form.name.trim() !== form.originalName.trim();

  return (
    <>
      <SpringDrawer
        open={open}
        onClose={onClose}
        side="right"
        panelClassName="flex h-full w-full max-w-[460px] flex-col border-l shadow-2xl"
        panelStyle={{
          backgroundColor: "var(--bg-surface)",
          borderColor: "var(--border-strong)",
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: "1px solid var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4" style={{ color: "var(--accent)" }} />
            <h2
              className="text-[15px] font-semibold tracking-tight"
              style={{ color: "var(--text-primary)" }}
            >
              {tr("研究线", "Research Lines")}
            </h2>
            <Badge variant="muted" size="xs" className="tabular-nums">
              <AnimatedNumber value={topics.length} />
            </Badge>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => startCreate()}
              className="orion-btn-primary px-2.5 py-1 text-[12px]"
            >
              <Plus className="h-3.5 w-3.5" />
              {tr("新建", "New")}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="orion-btn-ghost p-1.5"
              aria-label={tr("关闭", "Close")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Collapsible Create / Edit Form */}
          <MotionCollapse open={formOpen}>
            <form
              onSubmit={(e) => void handleSave(e)}
              className="mb-1 space-y-3 rounded-xl border p-4"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--accent-border)",
              }}
            >
              <div className="flex items-center justify-between">
                <span
                  className="text-[13px] font-semibold"
                  style={{ color: "var(--text-primary)" }}
                >
                  {form.id
                    ? tr("编辑研究线", "Edit Research Line")
                    : tr("新建研究线", "New Research Line")}
                </span>
                <button
                  type="button"
                  onClick={() => setFormOpen(false)}
                  className="orion-btn-ghost p-1"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div>
                <label
                  className="mb-1 block text-[11.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("名称 *", "Name *")}
                </label>
                <input
                  type="text"
                  autoFocus
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder={tr(
                    "例如：空间转录组 / 多模态模型",
                    "e.g., Spatial Transcriptomics / Multimodal Models",
                  )}
                  className="orion-input w-full px-3 py-1.5 text-[13px]"
                />
              </div>

              {/* Cascade Rename Option */}
              <MotionCollapse open={isRenamingExisting}>
                <label
                  className="flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-2 text-[12px]"
                  style={{
                    backgroundColor: "var(--accent-soft)",
                    borderColor: "var(--accent-border)",
                    color: "var(--accent)",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={form.cascadeRename}
                    onChange={(e) => setForm({ ...form, cascadeRename: e.target.checked })}
                  />
                  <span>
                    {tr(
                      "同步更新已有 Idea、时间轴、实验记录与账目中的名称",
                      "Rename references across existing ideas, timeline, lab logs, and expenses",
                    )}
                  </span>
                </label>
              </MotionCollapse>

              {/* Color Swatches */}
              <div>
                <label
                  className="mb-1.5 block text-[11.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("标识颜色", "Color")}
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  {COLOR_SWATCHES.map((hex) => {
                    const selected = form.color.toLowerCase() === hex.toLowerCase();
                    return (
                      <button
                        key={hex}
                        type="button"
                        onClick={() => setForm({ ...form, color: hex })}
                        aria-label={tr("选择颜色 {hex}", "Select color {hex}", { hex })}
                        className="flex h-6 w-6 items-center justify-center rounded-full transition-transform hover:scale-110"
                        style={{
                          backgroundColor: hex,
                          boxShadow: selected
                            ? `0 0 0 2px var(--bg-surface), 0 0 0 4px ${hex}`
                            : undefined,
                        }}
                      >
                        {selected && <Check className="h-3 w-3 text-white" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Keywords */}
              <div>
                <label
                  className="mb-1 block text-[11.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr(
                    "关联关键词（用于学者文献匹配）",
                    "Keywords (used to match scholar publications)",
                  )}
                </label>
                <div className="orion-input flex flex-wrap items-center gap-1.5 px-2.5 py-1.5">
                  {form.keywords.map((kw) => (
                    <span
                      key={kw}
                      className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11.5px]"
                      style={{
                        backgroundColor: "var(--bg-surface)",
                        borderColor: "var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      {kw}
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            keywords: prev.keywords.filter((k) => k !== kw),
                          }))
                        }
                        style={{ color: "var(--text-muted)" }}
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  ))}
                  <input
                    type="text"
                    value={form.keywordDraft}
                    onChange={(e) => setForm({ ...form, keywordDraft: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === ",") {
                        e.preventDefault();
                        commitKeywordDraft();
                      }
                    }}
                    onBlur={commitKeywordDraft}
                    placeholder={tr("回车添加关键词...", "Press Enter to add keywords...")}
                    className="min-w-[110px] flex-1 bg-transparent py-0.5 text-[12px] outline-none"
                    style={{ color: "var(--text-primary)" }}
                  />
                </div>
              </div>

              {/* Description */}
              <div>
                <label
                  className="mb-1 block text-[11.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("备注（可选）", "Notes (optional)")}
                </label>
                <input
                  type="text"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder={tr("课题目标或阶段备注", "Project goals or stage notes")}
                  className="orion-input w-full px-3 py-1.5 text-[12.5px]"
                />
              </div>

              <div className="flex items-center justify-between pt-1">
                <label
                  className="inline-flex cursor-pointer items-center gap-2 text-[12px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <input
                    type="checkbox"
                    checked={form.active}
                    onChange={(e) => setForm({ ...form, active: e.target.checked })}
                  />
                  {tr("启用状态", "Active")}
                </label>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setFormOpen(false)}
                    className="orion-btn-secondary px-3 py-1 text-[12px]"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                  <button
                    type="submit"
                    disabled={saving || !form.name.trim()}
                    className="orion-btn-primary px-3.5 py-1 text-[12px]"
                  >
                    {saving && <Loader2 className="h-3 w-3 animate-spin" />}
                    {tr("保存", "Save")}
                  </button>
                </div>
              </div>
            </form>
          </MotionCollapse>

          {/* Research Line List */}
          {loading && topics.length === 0 ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="h-5 w-5 animate-spin" style={{ color: "var(--accent)" }} />
            </div>
          ) : topics.length === 0 ? (
            <EmptyState
              compact
              icon={<Compass className="h-5 w-5" />}
              title={tr("暂无研究线", "No research lines yet")}
              action={
                <button
                  type="button"
                  onClick={() => startCreate()}
                  className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {tr("新建研究线", "New Research Line")}
                </button>
              }
            />
          ) : (
            <div className="space-y-2.5">
              {topics.map((topic, idx) => {
                const st = statByName.get(topic.name.trim());
                return (
                  <StaggerItem key={topic.id} index={idx}>
                    <div
                      className={cn(
                        "orion-elevated group relative overflow-hidden p-3.5 transition-colors hover:border-[var(--border-strong)]",
                        !topic.active && "opacity-60",
                      )}
                    >
                      <span
                        className="absolute top-0 bottom-0 left-0 w-[3px]"
                        style={{ backgroundColor: topic.color || "var(--accent)" }}
                      />
                      <div className="flex items-start justify-between gap-2 pl-1.5">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: topic.color || "var(--accent)" }}
                            />
                            <span
                              className="truncate text-[13.5px] font-semibold"
                              style={{ color: "var(--text-primary)" }}
                            >
                              {topic.name}
                            </span>
                            {!topic.active && (
                              <Badge variant="muted" size="xs">
                                {tr("已暂停", "Paused")}
                              </Badge>
                            )}
                          </div>

                          {topic.description && (
                            <p
                              className="mt-1 line-clamp-2 text-[12px]"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {topic.description}
                            </p>
                          )}

                          {/* Cross-module stats */}
                          <div
                            className="mt-2 flex flex-wrap items-center gap-2 text-[11px] tabular-nums"
                            style={{ color: "var(--text-muted)" }}
                          >
                            <span>{tr("Idea {count}", "Ideas {count}", { count: st?.ideas ?? 0 })}</span>
                            <span>·</span>
                            <span>
                              {tr("节点 {count}", "Milestones {count}", { count: st?.events ?? 0 })}
                            </span>
                            <span>·</span>
                            <span>
                              {tr("实验 {count}", "Logs {count}", { count: st?.logs ?? 0 })}
                            </span>
                            <span>·</span>
                            <span>
                              {tr("账目 {count}", "Expenses {count}", { count: st?.expenses ?? 0 })}
                            </span>
                          </div>

                          {topic.keywords.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1">
                              {topic.keywords.slice(0, 6).map((kw) => (
                                <span
                                  key={kw}
                                  className="rounded border px-1.5 py-0.5 text-[10.5px]"
                                  style={{
                                    backgroundColor: "var(--bg-surface)",
                                    borderColor: "var(--border-subtle)",
                                    color: "var(--text-secondary)",
                                  }}
                                >
                                  {kw}
                                </span>
                              ))}
                              {topic.keywords.length > 6 && (
                                <span
                                  className="px-1 text-[10.5px]"
                                  style={{ color: "var(--text-muted)" }}
                                >
                                  +{topic.keywords.length - 6}
                                </span>
                              )}
                            </div>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => void handleToggleActive(topic)}
                            title={topic.active ? tr("暂停", "Pause") : tr("启用", "Enable")}
                            className="orion-btn-ghost px-1.5 py-1 text-[11px]"
                          >
                            {topic.active ? tr("停用", "Pause") : tr("启用", "Enable")}
                          </button>
                          <button
                            type="button"
                            onClick={() => startEdit(topic)}
                            title={tr("编辑", "Edit")}
                            className="orion-btn-ghost p-1.5"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteTarget(topic)}
                            title={tr("删除", "Delete")}
                            className="orion-btn-ghost p-1.5 hover:text-[var(--danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  </StaggerItem>
                );
              })}
            </div>
          )}

          {/* Unregistered lines discovered in existing records */}
          {orphanStats.length > 0 && (
            <div
              className="space-y-2 border-t pt-3.5"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div
                className="flex items-center justify-between text-[11.5px] font-medium"
                style={{ color: "var(--text-muted)" }}
              >
                <span>{tr("记录中未收录的标签", "Unregistered labels in records")}</span>
                <span className="tabular-nums">{orphanStats.length}</span>
              </div>
              <div className="space-y-1.5">
                {orphanStats.map((st) => (
                  <div
                    key={st.name}
                    className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-[12px]"
                    style={{
                      backgroundColor: "var(--bg-canvas)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="min-w-0">
                      <span
                        className="truncate font-medium"
                        style={{ color: "var(--text-primary)" }}
                      >
                        {st.name}
                      </span>
                      <span
                        className="ml-2 text-[11px] tabular-nums"
                        style={{ color: "var(--text-muted)" }}
                      >
                        {tr("{count} 条", "{count} items", {
                          count: st.ideas + st.events + st.logs + (st.expenses ?? 0),
                        })}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handlePromoteOrphan(st.name)}
                      className="orion-btn-secondary shrink-0 px-2 py-1 text-[11px]"
                    >
                      <Sparkles className="h-3 w-3" style={{ color: "var(--accent)" }} />
                      {tr("收录", "Register")}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </SpringDrawer>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
        loading={deleting}
        title={tr("删除研究线", "Delete Research Line")}
        description={tr(
          "确定删除「{name}」？已有 Idea 与实验记录内容不会被删除。",
          'Delete "{name}"? Existing ideas and lab logs will not be deleted.',
          { name: deleteTarget?.name ?? "" },
        )}
        confirmText={tr("确认删除", "Delete")}
      />
    </>
  );
}
