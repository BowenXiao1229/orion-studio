import React, { useEffect, useRef, useState } from "react";
import { Lightbulb, Loader2, Plus, Sparkles, Tag, X } from "lucide-react";
import type { Idea, IdeaPriority } from "../types/orion";
import { ideaCreate, ideaList, isTauriRuntime, topicList } from "../lib/tauri";
import { Modal, getErrorMessage } from "./SharedUi";
import { useToast } from "./ToastContext";

interface QuickIdeaModalProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (idea: Idea) => void;
  defaultResearchLine?: string;
}

const PRIORITY_OPTIONS: Array<{ value: IdeaPriority; label: string }> = [
  { value: "high", label: "高优先" },
  { value: "medium", label: "中优先" },
  { value: "low", label: "低优先" },
];

export function QuickIdeaModal({
  open,
  onClose,
  onCreated,
  defaultResearchLine = "",
}: QuickIdeaModalProps) {
  const toast = useToast();
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [researchLine, setResearchLine] = useState(defaultResearchLine);
  const [priority, setPriority] = useState<IdeaPriority>("medium");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [suggestedLines, setSuggestedLines] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setResearchLine((prev) => prev || defaultResearchLine);
    const focusTimer = window.setTimeout(() => {
      titleInputRef.current?.focus();
    }, 40);

    if (isTauriRuntime()) {
      Promise.allSettled([topicList(), ideaList()]).then(([topicsRes, ideasRes]) => {
        const lineSet = new Set<string>();
        if (topicsRes.status === "fulfilled") {
          for (const t of topicsRes.value) {
            if (t.name.trim()) lineSet.add(t.name.trim());
          }
        }
        if (ideasRes.status === "fulfilled") {
          for (const item of ideasRes.value) {
            if (item.researchLine.trim()) lineSet.add(item.researchLine.trim());
          }
        }
        setSuggestedLines(Array.from(lineSet));
      });
    }

    return () => window.clearTimeout(focusTimer);
  }, [open, defaultResearchLine]);

  const resetForm = () => {
    setTitle("");
    setContent("");
    setResearchLine(defaultResearchLine);
    setPriority("medium");
    setTags([]);
    setTagDraft("");
  };

  const commitTagDraft = (raw: string) => {
    const pieces = raw
      .split(/[,，\s#]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setTags((prev) => Array.from(new Set([...prev, ...pieces])));
    setTagDraft("");
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      toast.warning("请先输入一句话 Idea 内容");
      titleInputRef.current?.focus();
      return;
    }

    const extraTags = tagDraft
      .split(/[,，\s#]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const finalTags = Array.from(new Set([...tags, ...extraTags]));

    setSubmitting(true);
    try {
      const created = await ideaCreate({
        title: trimmedTitle,
        content: content.trim(),
        status: "inbox",
        researchLine: researchLine.trim(),
        tags: finalTags,
        priority,
        source: "快速捕捉 (Ctrl+I)",
      });
      toast.success("已记下新 Idea", "灵感已入库");
      window.dispatchEvent(new CustomEvent("orion:idea-created", { detail: created }));
      onCreated?.(created);
      resetForm();
      onClose();
    } catch (err) {
      toast.error(getErrorMessage(err), "保存 Idea 失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      title={
        <span className="inline-flex items-center gap-2">
          <span
            className="flex h-6 w-6 items-center justify-center rounded-lg"
            style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent)" }}
          >
            <Lightbulb className="h-3.5 w-3.5" />
          </span>
          快速记下 Idea
        </span>
      }
      subtitle="按 Enter 立即保存，支持研究线分类与标签，随时按 Ctrl+I 唤起"
      footer={
        <>
          <span className="mr-auto text-[11.5px]" style={{ color: "var(--text-muted)" }}>
            快捷键：Enter 提交 · Esc 关闭
          </span>
          <button
            type="button"
            className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="orion-btn-primary px-4 py-1.5 text-[13px]"
            onClick={() => void handleSubmit()}
            disabled={submitting || !title.trim()}
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            记下
          </button>
        </>
      }
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        <div>
          <label
            className="mb-1.5 block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            核心灵感 / 假设 *
          </label>
          <input
            ref={titleInputRef}
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：对比多模态表征学习与传统特征工程在小样本实验数据上的泛化边界..."
            className="orion-input w-full px-3.5 py-2.5 text-[14px]"
          />
        </div>

        <div>
          <label
            className="mb-1.5 block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            补充细节 / 验证思路（可选，Ctrl+Enter 提交）
          </label>
          <textarea
            rows={3}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder="记录灵感来源、初步对照实验设计或预期观察指标..."
            className="orion-input w-full resize-none px-3.5 py-2 text-[13px] leading-relaxed"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              className="mb-1.5 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              研究线 / 课题
            </label>
            <input
              type="text"
              list="quick-idea-research-lines"
              value={researchLine}
              onChange={(e) => setResearchLine(e.target.value)}
              placeholder="选择或输入研究线名称"
              className="orion-input w-full px-3 py-2 text-[13px]"
            />
            <datalist id="quick-idea-research-lines">
              {suggestedLines.map((line) => (
                <option key={line} value={line} />
              ))}
            </datalist>
            {suggestedLines.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {suggestedLines.slice(0, 4).map((line) => (
                  <button
                    key={line}
                    type="button"
                    onClick={() => setResearchLine(line)}
                    className="rounded-md border px-2 py-0.5 text-[11px] transition-colors"
                    style={{
                      backgroundColor:
                        researchLine === line ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor:
                        researchLine === line ? "var(--accent-border)" : "var(--border-subtle)",
                      color: researchLine === line ? "var(--accent)" : "var(--text-secondary)",
                    }}
                  >
                    {line}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div>
            <label
              className="mb-1.5 block text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              优先级
            </label>
            <div className="grid grid-cols-3 gap-1.5">
              {PRIORITY_OPTIONS.map((opt) => {
                const active = priority === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setPriority(opt.value)}
                    className="rounded-lg border py-2 text-[12.5px] font-medium transition-colors"
                    style={{
                      backgroundColor: active ? "var(--accent-soft)" : "var(--bg-elevated)",
                      borderColor: active ? "var(--accent-border)" : "var(--border-subtle)",
                      color: active ? "var(--accent)" : "var(--text-secondary)",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div>
          <label
            className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            <Tag className="h-3.5 w-3.5" />
            标签（回车添加）
          </label>
          <div
            className="orion-input flex flex-wrap items-center gap-1.5 px-2.5 py-1.5"
          >
            {tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[12px]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                #{tag}
                <button
                  type="button"
                  onClick={() => setTags((prev) => prev.filter((t) => t !== tag))}
                  className="hover:opacity-75"
                  style={{ color: "var(--text-muted)" }}
                  aria-label={`移除标签 ${tag}`}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <input
              type="text"
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === ",") {
                  e.preventDefault();
                  commitTagDraft(tagDraft);
                } else if (e.key === "Backspace" && !tagDraft && tags.length > 0) {
                  setTags((prev) => prev.slice(0, -1));
                }
              }}
              onBlur={() => {
                if (tagDraft.trim()) commitTagDraft(tagDraft);
              }}
              placeholder={tags.length === 0 ? "输入标签如 方法学、验证实验、单细胞..." : "继续添加..."}
              className="min-w-[140px] flex-1 bg-transparent py-0.5 text-[13px] outline-none"
              style={{ color: "var(--text-primary)" }}
            />
            {tagDraft.trim() && (
              <button
                type="button"
                onClick={() => commitTagDraft(tagDraft)}
                className="orion-btn-ghost p-1"
                title="添加标签"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </form>
    </Modal>
  );
}
