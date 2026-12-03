import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { AtSign, BookOpen, FlaskConical, ImagePlus, X } from "lucide-react";
import type { LabLog, LabMentionRef, LabSop } from "../../types/orion";
import { useI18n } from "../I18nContext";
import { FloatingToolbar } from "../Motion";
import { formatSopGroupName } from "./SopEditorView";

export interface LabMentionCandidate {
  kind: "log" | "sop";
  id: string;
  title: string;
  subtitle?: string;
  badge?: string;
  group: "today_log" | "sop" | "recent_log";
}

interface LabMentionTextareaProps {
  value: string;
  onChange: (next: string) => void;
  mentions: LabMentionRef[];
  onMentionsChange: (next: LabMentionRef[]) => void;
  todayLogs: LabLog[];
  recentLogs: LabLog[];
  sops: LabSop[];
  placeholder?: string;
  rows?: number;
  disabled?: boolean;
  textareaRef?: RefObject<HTMLTextAreaElement | null>;
  onSubmitShortcut?: () => void;
  onClickMention?: (ref: LabMentionRef) => void;
  onPasteImages?: (files: File[]) => void;
  onDropImages?: (files: File[]) => void;
}

const LOG_STATUS_SHORT: Record<string, { zh: string; en: string }> = {
  planned: { zh: "计划", en: "Planned" },
  running: { zh: "进行中", en: "Running" },
  completed: { zh: "已完成", en: "Done" },
  failed: { zh: "异常", en: "Issue" },
  archived: { zh: "归档", en: "Archived" },
};

interface ActiveMentionTrigger {
  start: number; // index of '@'
  end: number; // caret position
  query: string;
}

function detectMentionTrigger(text: string, caret: number): ActiveMentionTrigger | null {
  if (caret <= 0) return null;
  const before = text.slice(0, caret);
  const atIndex = before.lastIndexOf("@");
  if (atIndex < 0) return null;

  const query = before.slice(atIndex + 1);
  if (
    query.includes("\n") ||
    query.includes("》") ||
    query.includes("《") ||
    query.length > 32
  ) {
    return null;
  }
  if (atIndex > 0 && /[A-Za-z0-9._-]/.test(before[atIndex - 1])) {
    return null;
  }
  return { start: atIndex, end: caret, query };
}

export function LabMentionTextarea({
  value,
  onChange,
  mentions,
  onMentionsChange,
  todayLogs,
  recentLogs,
  sops,
  placeholder,
  rows = 3,
  disabled = false,
  textareaRef,
  onSubmitShortcut,
  onClickMention,
  onPasteImages,
  onDropImages,
}: LabMentionTextareaProps) {
  const { isEn, tr, fmtDate } = useI18n();
  const resolvedPlaceholder =
    placeholder ??
    tr(
      "记录今日实验进展，输入 @ 关联实验或 SOP，支持 Ctrl+V 粘贴图片...",
      "Log today's lab progress — type @ to link an experiment/SOP, or Ctrl+V to paste images...",
    );
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = textareaRef ?? internalRef;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);

  const [trigger, setTrigger] = useState<ActiveMentionTrigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);

  const todayLogIds = useMemo(() => new Set(todayLogs.map((l) => l.id)), [todayLogs]);

  const candidates = useMemo<LabMentionCandidate[]>(() => {
    const q = trigger?.query.trim().toLowerCase() ?? "";
    const out: LabMentionCandidate[] = [];
    const statusBadge = (st: string) => {
      const entry = LOG_STATUS_SHORT[st];
      return entry ? (isEn ? entry.en : entry.zh) : st;
    };

    for (const log of todayLogs) {
      const hay = `${log.title} ${log.researchLine} ${log.sopTitle ?? ""}`.toLowerCase();
      if (!q || hay.includes(q)) {
        const total = log.stepChecks.length;
        const done = log.stepChecks.filter((s) => s.checked).length;
        out.push({
          kind: "log",
          id: log.id,
          title: log.title,
          subtitle:
            total > 0
              ? tr("步骤 {done}/{total}", "Steps {done}/{total}", { done, total })
              : log.researchLine || fmtDate(log.date),
          badge: statusBadge(log.status),
          group: "today_log",
        });
      }
    }

    let sopCount = 0;
    const maxSops = q ? 10 : 6;
    for (const sop of sops) {
      if (sopCount >= maxSops) break;
      const displayGroup = sop.groupName ? formatSopGroupName(sop.groupName, isEn) : "";
      const hay = `${sop.title} ${sop.groupName} ${displayGroup} ${sop.tags.join(" ")}`.toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({
          kind: "sop",
          id: sop.id,
          title: sop.title,
          subtitle: displayGroup || (sop.category === "wet" ? tr("湿实验", "Wet Lab") : tr("干实验", "Dry Lab")),
          badge: sop.category === "wet" ? tr("湿实验", "Wet Lab") : tr("干实验", "Dry Lab"),
          group: "sop",
        });
        sopCount += 1;
      }
    }

    if (q || todayLogs.length === 0) {
      let recentCount = 0;
      const maxRecent = q ? 6 : 4;
      for (const log of recentLogs) {
        if (todayLogIds.has(log.id)) continue;
        if (recentCount >= maxRecent) break;
        const hay = `${log.title} ${log.date} ${log.researchLine}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push({
            kind: "log",
            id: log.id,
            title: log.title,
            subtitle: fmtDate(log.date),
            badge: statusBadge(log.status),
            group: "recent_log",
          });
          recentCount += 1;
        }
      }
    }

    return out;
  }, [trigger, todayLogs, recentLogs, todayLogIds, sops, isEn, tr, fmtDate]);

  const popupOpen = Boolean(trigger) && !disabled;

  useEffect(() => {
    setActiveIndex(0);
  }, [trigger?.query, candidates.length]);

  useEffect(() => {
    if (!popupOpen) return;
    function handleOutside(ev: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        setTrigger(null);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [popupOpen]);

  const syncTriggerFromDom = useCallback((nextText: string, caret: number | null) => {
    if (caret === null) {
      setTrigger(null);
      return;
    }
    setTrigger(detectMentionTrigger(nextText, caret));
  }, []);

  const insertCandidate = useCallback(
    (candidate: LabMentionCandidate) => {
      const el = inputRef.current;
      const token = `@《${candidate.title}》 `;
      let nextValue: string;
      let nextCaret: number;

      if (trigger) {
        nextValue = value.slice(0, trigger.start) + token + value.slice(trigger.end);
        nextCaret = trigger.start + token.length;
      } else {
        const pos = el?.selectionStart ?? value.length;
        nextValue = value.slice(0, pos) + token + value.slice(pos);
        nextCaret = pos + token.length;
      }

      onChange(nextValue);

      if (!mentions.some((m) => m.kind === candidate.kind && m.id === candidate.id)) {
        onMentionsChange([
          ...mentions,
          { kind: candidate.kind, id: candidate.id, title: candidate.title },
        ]);
      }

      setTrigger(null);
      requestAnimationFrame(() => {
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [inputRef, mentions, onChange, onMentionsChange, trigger, value],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (popupOpen && candidates.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((idx) => (idx + 1) % candidates.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((idx) => (idx - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const picked = candidates[activeIndex] ?? candidates[0];
        if (picked) insertCandidate(picked);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setTrigger(null);
        return;
      }
    }

    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      onSubmitShortcut?.();
    }
  };

  function removeMention(target: LabMentionRef) {
    onMentionsChange(
      mentions.filter((m) => !(m.kind === target.kind && m.id === target.id)),
    );
  }

  const handlePaste = useCallback(
    (e: ClipboardEvent<HTMLTextAreaElement>) => {
      if (disabled || !onPasteImages) return;
      const dt = e.clipboardData;
      if (!dt) return;

      const imageFiles: File[] = [];
      if (dt.items && dt.items.length > 0) {
        for (let i = 0; i < dt.items.length; i += 1) {
          const item = dt.items[i];
          if (item.kind === "file" && item.type.startsWith("image/")) {
            const file = item.getAsFile();
            if (file) imageFiles.push(file);
          }
        }
      }
      if (imageFiles.length === 0 && dt.files && dt.files.length > 0) {
        for (let i = 0; i < dt.files.length; i += 1) {
          const file = dt.files[i];
          if (file.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
            imageFiles.push(file);
          }
        }
      }

      if (imageFiles.length === 0) return;

      const plainText = dt.getData("text/plain") ?? "";
      // Prevent broken placeholder / filename paste when clipboard only carries image data,
      // while preserving normal text paste if clipboard genuinely has text too.
      if (!plainText.trim()) {
        e.preventDefault();
      }
      onPasteImages(imageFiles);
    },
    [disabled, onPasteImages],
  );

  const hasDraggedFiles = (e: DragEvent<HTMLDivElement>) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || !onDropImages || !hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || !onDropImages || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || !onDropImages) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (disabled || !onDropImages) return;
    dragDepthRef.current = 0;
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer?.files ?? []).filter(
      (f) => f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name),
    );
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    onDropImages(files);
  };

  const grouped = useMemo(() => {
    const sections: Array<{
      key: "today_log" | "sop" | "recent_log";
      label: string;
      items: Array<{ candidate: LabMentionCandidate; flatIndex: number }>;
    }> = [];
    const labels: Record<LabMentionCandidate["group"], string> = {
      today_log: tr("今日实验", "Today's Experiments"),
      sop: tr("SOP 协议", "SOP Protocols"),
      recent_log: tr("近期实验", "Recent Experiments"),
    };

    candidates.forEach((candidate, flatIndex) => {
      let sec = sections.find((s) => s.key === candidate.group);
      if (!sec) {
        sec = { key: candidate.group, label: labels[candidate.group], items: [] };
        sections.push(sec);
      }
      sec.items.push({ candidate, flatIndex });
    });
    return sections;
  }, [candidates, tr]);

  return (
    <div
      ref={containerRef}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative"
    >
      <textarea
        ref={inputRef}
        rows={rows}
        disabled={disabled}
        value={value}
        placeholder={resolvedPlaceholder}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next);
          syncTriggerFromDom(next, e.target.selectionStart);
        }}
        onClick={(e) => {
          const target = e.currentTarget;
          syncTriggerFromDom(target.value, target.selectionStart);
        }}
        onKeyUp={(e) => {
          if (
            e.key === "ArrowDown" ||
            e.key === "ArrowUp" ||
            e.key === "Enter" ||
            e.key === "Escape" ||
            e.key === "Tab"
          ) {
            return;
          }
          const target = e.currentTarget;
          syncTriggerFromDom(target.value, target.selectionStart);
        }}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        className={`w-full resize-none rounded-xl border bg-[var(--bg-canvas)] px-3 py-2.5 text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none transition-colors ${
          isDragOver
            ? "border-dashed border-[var(--accent)] ring-2 ring-[var(--accent)]/25"
            : "border-[var(--border-subtle)] focus:border-[var(--accent)]"
        }`}
      />

      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl bg-[var(--accent-soft)]/85 backdrop-blur-[1px]">
          <div className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent)]/40 bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] shadow-sm">
            <ImagePlus className="h-3.5 w-3.5" />
            <span>{tr("松开即可粘贴实验图片", "Drop images to attach")}</span>
          </div>
        </div>
      )}

      <FloatingToolbar
        open={popupOpen}
        placement="bottom"
        className="orion-glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 max-h-64 overflow-y-auto rounded-xl p-1.5"
      >
        {grouped.length === 0 ? (
          <div className="flex items-center gap-2 px-3 py-3 text-xs text-[var(--text-muted)]">
            <AtSign className="h-3.5 w-3.5 opacity-60" />
            <span>{tr("未找到匹配的实验或 SOP", "No matching experiments or SOPs")}</span>
          </div>
        ) : (
          <div className="space-y-1.5">
            {grouped.map((sec) => (
              <div key={sec.key}>
                <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  {sec.label}
                </div>
                <div className="space-y-0.5">
                  {sec.items.map(({ candidate, flatIndex }) => {
                    const isActive = flatIndex === activeIndex;
                    return (
                      <button
                        key={`${candidate.kind}:${candidate.id}`}
                        type="button"
                        onMouseEnter={() => setActiveIndex(flatIndex)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          insertCandidate(candidate);
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                          isActive
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        {candidate.kind === "sop" ? (
                          <BookOpen className="h-3.5 w-3.5 shrink-0 text-violet-400" />
                        ) : (
                          <FlaskConical className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        )}
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {candidate.title}
                        </span>
                        {candidate.subtitle && (
                          <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                            {candidate.subtitle}
                          </span>
                        )}
                        {candidate.badge && (
                          <span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                            {candidate.badge}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </FloatingToolbar>

      {mentions.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {mentions.map((m) => (
            <span
              key={`${m.kind}:${m.id}`}
              className={`orion-mention-chip ${
                m.kind === "sop" ? "orion-mention-chip--sop" : ""
              }`}
            >
              <button
                type="button"
                onClick={() => onClickMention?.(m)}
                className="inline-flex items-center gap-1"
              >
                {m.kind === "sop" ? (
                  <BookOpen className="h-3 w-3" />
                ) : (
                  <FlaskConical className="h-3 w-3" />
                )}
                <span className="max-w-[200px] truncate">{m.title}</span>
              </button>
              <button
                type="button"
                aria-label={tr("移除引用", "Remove mention")}
                title={tr("移除引用", "Remove mention")}
                onClick={() => removeMention(m)}
                className="ml-0.5 rounded-full p-0.5 opacity-70 transition-opacity hover:opacity-100"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function RichMentionText({
  content,
  mentions,
  onClickMention,
}: {
  content: string;
  mentions: LabMentionRef[];
  onClickMention?: (ref: LabMentionRef) => void;
}) {
  const parts = useMemo(() => {
    const regex = /@《([^》]+)》/g;
    const nodes: Array<
      | { type: "text"; text: string }
      | { type: "mention"; title: string; ref: LabMentionRef | null }
    > = [];
    let lastIdx = 0;
    let match: RegExpExecArray | null;

    while ((match = regex.exec(content)) !== null) {
      if (match.index > lastIdx) {
        nodes.push({ type: "text", text: content.slice(lastIdx, match.index) });
      }
      const title = match[1];
      const hit =
        mentions.find((m) => m.title === title) ??
        mentions.find((m) => m.title.includes(title) || title.includes(m.title)) ??
        null;
      nodes.push({ type: "mention", title, ref: hit });
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < content.length) {
      nodes.push({ type: "text", text: content.slice(lastIdx) });
    }
    return nodes;
  }, [content, mentions]);

  const inlineMatchedIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of parts) {
      if (p.type === "mention" && p.ref) {
        set.add(`${p.ref.kind}:${p.ref.id}`);
      }
    }
    return set;
  }, [parts]);

  const trailingMentions = useMemo(
    () => mentions.filter((m) => !inlineMatchedIds.has(`${m.kind}:${m.id}`)),
    [mentions, inlineMatchedIds],
  );

  return (
    <div className="space-y-2">
      <div className="whitespace-pre-wrap break-words text-xs leading-6 text-[var(--text-primary)]">
        {parts.map((part, idx) => {
          if (part.type === "text") {
            return <span key={idx}>{part.text}</span>;
          }
          const ref = part.ref;
          const isSop = ref?.kind === "sop";
          return (
            <button
              key={idx}
              type="button"
              onClick={() => {
                if (ref) onClickMention?.(ref);
              }}
              disabled={!ref}
              className={`orion-mention-chip mx-0.5 align-baseline ${
                isSop ? "orion-mention-chip--sop" : ""
              } ${!ref ? "cursor-default opacity-80" : "cursor-pointer"}`}
            >
              {isSop ? (
                <BookOpen className="h-3 w-3 shrink-0" />
              ) : (
                <FlaskConical className="h-3 w-3 shrink-0" />
              )}
              <span>{part.title}</span>
            </button>
          );
        })}
      </div>

      {trailingMentions.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {trailingMentions.map((m) => (
            <button
              key={`${m.kind}:${m.id}`}
              type="button"
              onClick={() => onClickMention?.(m)}
              className={`orion-mention-chip ${
                m.kind === "sop" ? "orion-mention-chip--sop" : ""
              }`}
            >
              {m.kind === "sop" ? (
                <BookOpen className="h-3 w-3 shrink-0" />
              ) : (
                <FlaskConical className="h-3 w-3 shrink-0" />
              )}
              <span className="max-w-[200px] truncate">{m.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
