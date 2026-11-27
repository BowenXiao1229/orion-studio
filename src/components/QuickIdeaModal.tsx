import React, { useCallback, useEffect, useRef, useState } from "react";
import { Compass, Image as ImageIcon, Lightbulb, Loader2, Plus, Tag, X } from "lucide-react";
import type { Idea, IdeaPriority } from "../types/orion";
import {
  convertAssetUrl,
  ideaCreate,
  ideaList,
  isTauriRuntime,
  topicList,
} from "../lib/tauri";
import { Modal, getErrorMessage } from "./SharedUi";
import { useToast } from "./ToastContext";

export interface QuickIdeaDraft {
  title?: string;
  content?: string;
  researchLine?: string;
  tags?: string[];
  source?: string;
  linkedZoteroKey?: string | null;
  imagePath?: string;
}

interface QuickIdeaModalProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (idea: Idea) => void;
  defaultResearchLine?: string;
  initialDraft?: QuickIdeaDraft | null;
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
  initialDraft = null,
}: QuickIdeaModalProps) {
  const toast = useToast();
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [researchLine, setResearchLine] = useState(defaultResearchLine);
  const [priority, setPriority] = useState<IdeaPriority>("medium");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [source, setSource] = useState("快速捕捉 (Ctrl+I)");
  const [linkedZoteroKey, setLinkedZoteroKey] = useState<string | null>(null);
  const [imagePath, setImagePath] = useState<string>("");
  const [suggestedLines, setSuggestedLines] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const refreshLines = useCallback(() => {
    if (!isTauriRuntime()) return;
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
  }, []);

  useEffect(() => {
    if (!open) return;
    if (initialDraft) {
      setTitle(initialDraft.title ?? "");
      setContent(initialDraft.content ?? "");
      setResearchLine(initialDraft.researchLine ?? defaultResearchLine);
      setTags(initialDraft.tags ? [...initialDraft.tags] : []);
      setSource(initialDraft.source ?? "Zotero 伴读");
      setLinkedZoteroKey(initialDraft.linkedZoteroKey ?? null);
      setImagePath(initialDraft.imagePath ?? "");
    } else {
      setResearchLine((prev) => prev || defaultResearchLine);
      setSource("快速捕捉 (Ctrl+I)");
      setLinkedZoteroKey(null);
      setImagePath("");
    }

    const focusTimer = window.setTimeout(() => {
      titleInputRef.current?.focus();
    }, 40);

    refreshLines();
    window.addEventListener("orion:research-lines-updated", refreshLines);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("orion:research-lines-updated", refreshLines);
    };
  }, [open, defaultResearchLine, initialDraft, refreshLines]);

  const resetForm = () => {
    setTitle("");
    setContent("");
    setResearchLine(defaultResearchLine);
    setPriority("medium");
    setTags([]);
    setTagDraft("");
    setSource("快速捕捉 (Ctrl+I)");
    setLinkedZoteroKey(null);
    setImagePath("");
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
      toast.warning("请先输入 Idea 标题");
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
        source: source.trim() || "快速捕捉 (Ctrl+I)",
        linkedZoteroKey,
        imagePath: imagePath.trim() || undefined,
      });
      toast.success("已保存 Idea");
      window.dispatchEvent(new CustomEvent("orion:idea-created", { detail: created }));
      onCreated?.(created);
      resetForm();
      onClose();
    } catch (err) {
      toast.error(getErrorMessage(err), "保存失败");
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
      footer={
        <>
          <span className="mr-auto text-[11px]" style={{ color: "var(--text-muted)" }}>
            Enter 提交 · Esc 关闭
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
            {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            记下
          </button>
        </>
      }
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
        {imagePath && (
          <div
            className="relative overflow-hidden rounded-xl border p-2"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
              <span
                className="inline-flex items-center gap-1 font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                <ImageIcon className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                附带文献截图
              </span>
              <button
                type="button"
                onClick={() => setImagePath("")}
                className="orion-btn-ghost px-1.5 py-0.5 text-[11px]"
              >
                移除
              </button>
            </div>
            <img
              src={convertAssetUrl(imagePath)}
              alt="PDF 选区截图"
              className="max-h-48 w-full rounded-lg border object-contain"
              style={{
                borderColor: "var(--border-subtle)",
                backgroundColor: "var(--bg-canvas)",
              }}
            />
          </div>
        )}

        <div>
          <label
            className="mb-1.5 block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            标题 *
          </label>
          <input
            ref={titleInputRef}
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="记下核心假设或灵感..."
            className="orion-input w-full px-3.5 py-2.5 text-[14px]"
          />
        </div>

        <div>
          <label
            className="mb-1.5 block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            细节（可选）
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
            placeholder="补充来源、对照思路或观察指标..."
            className="orion-input w-full resize-none px-3.5 py-2 text-[13px] leading-relaxed"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                className="text-[12px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                研究线
              </label>
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                className="inline-flex items-center gap-1 text-[11px] hover:underline"
                style={{ color: "var(--accent)" }}
              >
                <Compass className="h-3 w-3" />
                管理
              </button>
            </div>
            <input
              type="text"
              list="quick-idea-research-lines"
              value={researchLine}
              onChange={(e) => setResearchLine(e.target.value)}
              placeholder="选择或输入研究线"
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
            标签
          </label>
          <div className="orion-input flex flex-wrap items-center gap-1.5 px-2.5 py-1.5">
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
              placeholder={tags.length === 0 ? "回车添加标签..." : "继续添加..."}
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
