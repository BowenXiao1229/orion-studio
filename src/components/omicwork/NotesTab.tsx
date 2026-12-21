import { useState } from "react";
import {
  Bot,
  Copy,
  Loader2,
  Pencil,
  Plus,
  StickyNote,
  Trash2,
  User,
} from "lucide-react";
import type { NoteItem } from "../../types/omicwork";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState, MarkdownView } from "../SharedUi";

export interface SaveNotePayload {
  noteId?: string;
  title?: string;
  content?: string;
  tags?: string[];
  delete?: boolean;
}

export interface NotesTabProps {
  sessionId: string;
  notes: NoteItem[];
  onSaveNote: (payload: SaveNotePayload) => Promise<boolean>;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
}

function parseTagsInput(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

export function NotesTab({
  sessionId,
  notes,
  onSaveNote,
  onCopyPrompt,
}: NotesTabProps) {
  const { tr, isEn, fmtRelative } = useI18n();

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [tagsRaw, setTagsRaw] = useState("");
  const [savingNew, setSavingNew] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editContent, setEditContent] = useState("");
  const [editTagsRaw, setEditTagsRaw] = useState("");
  const [busyNoteId, setBusyNoteId] = useState<string | null>(null);

  const orderedNotes = [...notes].reverse();

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!content.trim() || savingNew) return;
    setSavingNew(true);
    try {
      const ok = await onSaveNote({
        title: title.trim(),
        content: content.trim(),
        tags: parseTagsInput(tagsRaw),
      });
      if (ok) {
        setTitle("");
        setContent("");
        setTagsRaw("");
      }
    } finally {
      setSavingNew(false);
    }
  };

  const startEdit = (note: NoteItem) => {
    setEditingId(note.id);
    setEditTitle(note.title);
    setEditContent(note.content);
    setEditTagsRaw(note.tags.join(", "));
  };

  const handleSaveEdit = async (e: React.FormEvent, noteId: string) => {
    e.preventDefault();
    if (!editContent.trim() || busyNoteId) return;
    setBusyNoteId(noteId);
    try {
      const ok = await onSaveNote({
        noteId,
        title: editTitle.trim(),
        content: editContent.trim(),
        tags: parseTagsInput(editTagsRaw),
      });
      if (ok) setEditingId(null);
    } finally {
      setBusyNoteId(null);
    }
  };

  const handleDelete = async (noteId: string) => {
    if (busyNoteId) return;
    setBusyNoteId(noteId);
    try {
      await onSaveNote({ noteId, delete: true });
      if (editingId === noteId) setEditingId(null);
    } finally {
      setBusyNoteId(null);
    }
  };

  const handleCopyToChat = async (note: NoteItem) => {
    const header = note.title ? `${note.id} (${note.title})` : note.id;
    const prompt = isEn
      ? `Let's discuss OmicWork note ${header} in conversationId "${sessionId}":\n\n${note.content}`
      : `请结合这条 OmicWork 分析笔记（${header}，conversationId: "${sessionId}"）一起讨论：\n\n${note.content}`;
    await onCopyPrompt(prompt, tr("已复制笔记指令，可粘贴到 AI 对话", "Note prompt copied for chat"));
  };

  return (
    <div className="space-y-4">
      {/* Quick Note Composer */}
      <form onSubmit={(e) => void handleCreateNote(e)} className="orion-card space-y-2.5 p-4">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
          <StickyNote className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
          <span>{tr("记录分析笔记", "Add Analysis Note")}</span>
        </div>
        <input
          type="text"
          className="orion-input h-8 w-full px-3 text-[12.5px]"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={tr("笔记标题（可选）", "Note title (optional)")}
        />
        <textarea
          rows={3}
          className="orion-input w-full px-3 py-2 text-[12.5px]"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={tr(
            "记下生物学假设、异常样本排查线索、审稿意见或待验证思路（支持 Markdown）...",
            "Capture biological hypotheses, outlier sample clues, or reviewer ideas (Markdown supported)...",
          )}
        />
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            className="orion-input h-8 min-w-[180px] flex-1 px-3 text-[12px]"
            value={tagsRaw}
            onChange={(e) => setTagsRaw(e.target.value)}
            placeholder={tr("标签（用逗号分隔，例如：QC, 批次效应）", "Tags (comma-separated, e.g. QC, batch)")}
          />
          <button
            type="submit"
            className="orion-btn-primary h-8 px-3.5 text-[12px]"
            disabled={savingNew || !content.trim()}
          >
            {savingNew ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plus className="h-3.5 w-3.5" />
            )}
            <span>{tr("保存笔记", "Save Note")}</span>
          </button>
        </div>
      </form>

      {/* Notes Timeline */}
      {orderedNotes.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<StickyNote className="h-5 w-5" />}
            title={tr("还没有分析笔记", "No notes yet")}
            description={tr(
              "人工记录的实验思路与 AI 通过 omicwork_add_note 写入的观察都会按时间线汇总在此。",
              "Both your own observations and AI notes added via omicwork_add_note appear here chronologically.",
            )}
          />
        </div>
      ) : (
        <div className="space-y-2.5">
          {orderedNotes.map((note) => {
            const isEditing = editingId === note.id;
            const isBusy = busyNoteId === note.id;

            return (
              <article key={note.id} className="orion-card p-4">
                {isEditing ? (
                  <form
                    onSubmit={(e) => void handleSaveEdit(e, note.id)}
                    className="space-y-2.5"
                  >
                    <input
                      type="text"
                      className="orion-input h-8 w-full px-3 text-[12.5px]"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      placeholder={tr("笔记标题（可选）", "Note title (optional)")}
                    />
                    <textarea
                      rows={3}
                      className="orion-input w-full px-3 py-2 text-[12.5px]"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <input
                        type="text"
                        className="orion-input h-8 min-w-[160px] flex-1 px-3 text-[12px]"
                        value={editTagsRaw}
                        onChange={(e) => setEditTagsRaw(e.target.value)}
                        placeholder={tr("标签（逗号分隔）", "Tags (comma-separated)")}
                      />
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          className="orion-btn-ghost h-7 px-2.5 text-[12px]"
                          onClick={() => setEditingId(null)}
                        >
                          {tr("取消", "Cancel")}
                        </button>
                        <button
                          type="submit"
                          className="orion-btn-primary h-7 px-3 text-[12px]"
                          disabled={isBusy || !editContent.trim()}
                        >
                          {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                          <span>{tr("保存", "Save")}</span>
                        </button>
                      </div>
                    </div>
                  </form>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={note.author === "ai" ? "accent" : "default"} size="xs">
                          {note.author === "ai" ? (
                            <Bot className="h-3 w-3" />
                          ) : (
                            <User className="h-3 w-3" />
                          )}
                          {note.author === "ai" ? "AI" : tr("人工", "Human")}
                        </Badge>
                        <span
                          className="rounded border px-1.5 py-0.5 font-mono text-[10.5px]"
                          style={{
                            backgroundColor: "var(--bg-elevated)",
                            borderColor: "var(--border-subtle)",
                            color: "var(--text-muted)",
                          }}
                        >
                          {note.id}
                        </span>
                        {note.title && (
                          <h4
                            className="text-[13.5px] font-semibold"
                            style={{ color: "var(--text-primary)" }}
                          >
                            {note.title}
                          </h4>
                        )}
                      </div>

                      <div className="flex items-center gap-1">
                        <span className="mr-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                          {fmtRelative(note.updatedAt)}
                        </span>
                        <button
                          type="button"
                          className="orion-btn-ghost h-7 px-2 text-[11.5px]"
                          onClick={() => void handleCopyToChat(note)}
                          title={tr("复制为 AI 讨论指令", "Copy note as AI chat prompt")}
                        >
                          <Copy className="h-3 w-3" />
                          <span>{tr("复制去对话", "Copy to Chat")}</span>
                        </button>
                        <button
                          type="button"
                          className="orion-btn-ghost h-7 w-7 p-0"
                          title={tr("编辑", "Edit")}
                          onClick={() => startEdit(note)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          className="orion-btn-ghost h-7 w-7 p-0 hover:text-[var(--danger)]"
                          title={tr("删除", "Delete")}
                          disabled={isBusy}
                          onClick={() => void handleDelete(note.id)}
                        >
                          {isBusy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <MarkdownView content={note.content} className="text-[13px]" />

                    {note.tags.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {note.tags.map((tag) => (
                          <Badge key={tag} variant="muted" size="xs">
                            #{tag}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
