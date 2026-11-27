import { useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  FileText,
  Loader2,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { LabCategory, LabSop, LabSopInput, LabSopStep } from "../../types/orion";

interface SopEditorViewProps {
  initialSop: LabSop | null;
  defaultCategory?: LabCategory;
  saving: boolean;
  onSave: (payload: LabSopInput) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onCancel: () => void;
}

const WET_GROUP_SUGGESTIONS = [
  "组织染色",
  "分子生物学",
  "蛋白与免疫",
  "细胞培养与原代提取",
  "动物模型与鉴定",
  "导入协议",
];

const DRY_GROUP_SUGGESTIONS = [
  "生物信息学",
  "数据科学",
  "计算建模",
  "影像与统计",
];

function createEmptyStep(stepNum: number): LabSopStep {
  return {
    step: stepNum,
    title: "",
    purpose: "",
    operation: "",
    params: "",
    notes: "",
  };
}

function cleanMarkdownInline(line: string): string {
  return line
    .replace(/<[^>]+>/g, "")
    .replace(/\ufeff/g, "")
    .replace(/==/g, "")
    .replace(/~~/g, "")
    .trim();
}

function stripImageEmbeds(line: string): string {
  return line
    .replace(/!\[\[[^\]]*\]\]/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "");
}

/**
 * Parses an Orion Studio exported Markdown SOP or a general Obsidian/lab-note
 * Markdown document into a structured `LabSopInput`.
 */
export function parseMarkdownToSopDraft(
  filenameStem: string,
  markdown: string,
  defaultCategory: LabCategory = "wet",
): LabSopInput {
  const normalized = markdown.replace(/\r\n/g, "\n").replace(/\ufeff/g, "");
  const lines = normalized.split("\n");

  let idx = 0;
  const tags: string[] = [];
  let category: LabCategory = defaultCategory;
  let groupName = "";
  let version = "v1.0";
  let title = filenameStem.trim();

  // Optional YAML frontmatter
  if (lines[0]?.trim() === "---") {
    idx = 1;
    let inTagsList = false;
    while (idx < lines.length) {
      const trimmed = lines[idx].trim();
      idx += 1;
      if (trimmed === "---") break;
      if (trimmed.startsWith("tags:") || trimmed.startsWith("标签:")) {
        inTagsList = true;
        const rest = trimmed.slice(trimmed.indexOf(":") + 1).trim();
        if (rest) {
          for (const part of rest.replace(/^\[|\]$/g, "").split(/[,，]/)) {
            const clean = part.trim().replace(/^["']|["']$/g, "");
            if (clean && !tags.includes(clean)) tags.push(clean);
          }
          inTagsList = false;
        }
      } else if (inTagsList && trimmed.startsWith("-")) {
        const clean = trimmed
          .replace(/^-+/, "")
          .trim()
          .replace(/^["']|["']$/g, "");
        if (clean && !tags.includes(clean)) tags.push(clean);
      } else {
        inTagsList = false;
      }
    }
  }

  const summaryLines: string[] = [];
  const objectiveLines: string[] = [];
  const principleLines: string[] = [];
  const sampleLines: string[] = [];
  const reagentLines: string[] = [];
  const steps: LabSopStep[] = [];

  type Section =
    | "header"
    | "summary"
    | "objective"
    | "principle"
    | "samples"
    | "reagents"
    | "steps"
    | "generic_step";

  let section: Section = "header";
  let currentStep: LabSopStep | null = null;

  const flushStep = () => {
    if (!currentStep) return;
    currentStep.operation = currentStep.operation.trim();
    currentStep.notes = currentStep.notes.trim();
    currentStep.purpose = currentStep.purpose.trim();
    currentStep.params = currentStep.params.trim();
    if (currentStep.title.trim() || currentStep.operation || currentStep.notes) {
      currentStep.step = steps.length + 1;
      steps.push(currentStep);
    }
    currentStep = null;
  };

  for (let i = idx; i < lines.length; i += 1) {
    const trimmed = stripImageEmbeds(lines[i]).trim();
    if (!trimmed || trimmed === "---") continue;

    if (trimmed.startsWith("# ")) {
      const cleanH1 = cleanMarkdownInline(trimmed.slice(2));
      if (cleanH1) title = cleanH1;
      continue;
    }

    // Orion exported metadata bullets
    if (section === "header" && trimmed.startsWith("- **")) {
      const clean = cleanMarkdownInline(trimmed.slice(1));
      if (clean.startsWith("**分类**：") || clean.startsWith("**分类**:")) {
        const val = clean.replace(/^\*\*分类\*\*[：:]/, "").trim();
        category = val.includes("干实验") || val.toLowerCase().includes("dry") ? "dry" : "wet";
        const slashIdx = val.indexOf("/");
        if (slashIdx >= 0) groupName = val.slice(slashIdx + 1).trim();
        continue;
      }
      if (clean.startsWith("**版本**：") || clean.startsWith("**版本**:")) {
        const val = clean.replace(/^\*\*版本\*\*[：:]/, "").split("·")[0]?.trim();
        if (val) version = val;
        continue;
      }
      if (clean.startsWith("**标签**：") || clean.startsWith("**标签**:")) {
        const val = clean.replace(/^\*\*标签\*\*[：:]/, "").trim();
        for (const t of val.split(/[,，]/)) {
          const ct = t.trim();
          if (ct && !tags.includes(ct)) tags.push(ct);
        }
        continue;
      }
    }

    if (trimmed.startsWith("## ")) {
      flushStep();
      const h2 = cleanMarkdownInline(trimmed.slice(3));
      const lower = h2.toLowerCase();
      if (h2.includes("实验简介") || h2.includes("简介") || lower === "summary") {
        section = "summary";
      } else if (h2.includes("实验目的") || lower === "objective") {
        section = "objective";
      } else if (h2.includes("实验原理") || lower === "principle") {
        section = "principle";
      } else if (h2.includes("适用样本") || h2.includes("适用数据") || h2.includes("样品准备")) {
        section = "samples";
      } else if (
        h2.includes("试剂") ||
        h2.includes("耗材") ||
        h2.includes("工作液") ||
        h2.includes("计算环境") ||
        lower.includes("reagent")
      ) {
        section = "reagents";
      } else if (
        h2.includes("标准实验流程") ||
        h2.includes("操作步骤") ||
        h2.includes("提取过程") ||
        lower.includes("procedure")
      ) {
        section = "steps";
      } else {
        section = "generic_step";
        currentStep = {
          step: steps.length + 1,
          title: h2,
          purpose: "",
          operation: "",
          params: "",
          notes: "",
        };
      }
      continue;
    }

    if (trimmed.startsWith("### ")) {
      const h3 = cleanMarkdownInline(trimmed.slice(4));
      if (section === "steps" || section === "generic_step" || section === "header") {
        flushStep();
        const dotIdx = h3.indexOf("·");
        const stepTitle = dotIdx >= 0 ? h3.slice(dotIdx + 1).trim() : h3;
        currentStep = {
          step: steps.length + 1,
          title: stepTitle || `步骤 ${steps.length + 1}`,
          purpose: "",
          operation: "",
          params: "",
          notes: "",
        };
        section = "steps";
        continue;
      }
    }

    const cleanLine = cleanMarkdownInline(trimmed);
    if (!cleanLine) continue;

    if (section === "summary") {
      summaryLines.push(cleanLine);
    } else if (section === "objective") {
      objectiveLines.push(cleanLine);
    } else if (section === "principle") {
      principleLines.push(cleanLine);
    } else if (section === "samples") {
      sampleLines.push(cleanLine.replace(/^[-*]\s*/, ""));
    } else if (section === "reagents") {
      reagentLines.push(cleanLine.replace(/^[-*]\s*/, ""));
    } else if (section === "steps" || section === "generic_step") {
      if (!currentStep) {
        currentStep = {
          step: steps.length + 1,
          title: `步骤 ${steps.length + 1}`,
          purpose: "",
          operation: "",
          params: "",
          notes: "",
        };
      }
      const bullet = cleanLine.replace(/^[-*]\s*/, "");
      if (/^\*\*目的\*\*[：:]/.test(bullet)) {
        currentStep.purpose = bullet.replace(/^\*\*目的\*\*[：:]/, "").trim();
      } else if (/^\*\*操作\*\*[：:]/.test(bullet)) {
        const val = bullet.replace(/^\*\*操作\*\*[：:]/, "").trim();
        currentStep.operation = currentStep.operation ? `${currentStep.operation}\n${val}` : val;
      } else if (/^\*\*参数\*\*[：:]/.test(bullet)) {
        currentStep.params = bullet.replace(/^\*\*参数\*\*[：:]/, "").trim();
      } else if (/^\*\*注意事项\*\*[：:]/.test(bullet)) {
        const val = bullet.replace(/^\*\*注意事项\*\*[：:]/, "").trim();
        currentStep.notes = currentStep.notes ? `${currentStep.notes}\n${val}` : val;
      } else if (cleanLine.startsWith(">")) {
        const noteText = cleanLine.replace(/^>+\s*/, "").trim();
        if (noteText && !noteText.startsWith("[!")) {
          currentStep.notes = currentStep.notes ? `${currentStep.notes}\n${noteText}` : noteText;
        }
      } else {
        currentStep.operation = currentStep.operation
          ? `${currentStep.operation}\n${cleanLine}`
          : cleanLine;
      }
    } else {
      if (cleanLine.startsWith(">")) {
        const noteText = cleanLine.replace(/^>+\s*/, "").trim();
        if (noteText && !noteText.startsWith("[!")) summaryLines.push(noteText);
      } else {
        if (!currentStep) {
          currentStep = {
            step: 1,
            title: "标准操作步骤",
            purpose: "",
            operation: "",
            params: "",
            notes: "",
          };
        }
        currentStep.operation = currentStep.operation
          ? `${currentStep.operation}\n${cleanLine}`
          : cleanLine;
      }
    }
  }

  flushStep();

  if (!tags.includes("本地导入")) {
    tags.push("本地导入");
  }

  return {
    id: null,
    category,
    groupName: groupName || (category === "dry" ? "生物信息学" : "导入协议"),
    title: title || "未命名导入 SOP",
    tags,
    summary:
      summaryLines.join("\n") ||
      `从本地 Markdown（${filenameStem || "protocol"}.md）导入的实验 SOP。`,
    objective: objectiveLines.join("\n"),
    principle: principleLines.join("\n"),
    sampleTypes: sampleLines.join("、"),
    reagentsOrEnv: reagentLines.join("\n"),
    steps: steps.length > 0 ? steps : [createEmptyStep(1)],
    version,
  };
}

export function SopEditorView({
  initialSop,
  defaultCategory = "wet",
  saving,
  onSave,
  onDelete,
  onCancel,
}: SopEditorViewProps) {
  const [title, setTitle] = useState(initialSop?.title ?? "");
  const [category, setCategory] = useState<LabCategory>(
    initialSop?.category ?? defaultCategory,
  );
  const [groupName, setGroupName] = useState(
    initialSop?.groupName ?? (defaultCategory === "wet" ? "分子生物学" : "生物信息学"),
  );
  const [version, setVersion] = useState(initialSop?.version ?? "v1.0");
  const [tags, setTags] = useState<string[]>(initialSop?.tags ?? []);
  const [tagDraft, setTagDraft] = useState("");
  const [summary, setSummary] = useState(initialSop?.summary ?? "");
  const [objective, setObjective] = useState(initialSop?.objective ?? "");
  const [principle, setPrinciple] = useState(initialSop?.principle ?? "");
  const [sampleTypes, setSampleTypes] = useState(initialSop?.sampleTypes ?? "");
  const [reagentsOrEnv, setReagentsOrEnv] = useState(initialSop?.reagentsOrEnv ?? "");
  const [steps, setSteps] = useState<LabSopStep[]>(
    initialSop && initialSop.steps.length > 0
      ? initialSop.steps.map((s, idx) => ({ ...s, step: idx + 1 }))
      : [createEmptyStep(1)],
  );
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Markdown import helper inside editor
  const [mdDrawerOpen, setMdDrawerOpen] = useState(false);
  const [mdPasteDraft, setMdPasteDraft] = useState("");
  const mdFileInputRef = useRef<HTMLInputElement | null>(null);

  function applyParsedDraft(draft: LabSopInput) {
    if (!title.trim() || !initialSop) {
      setTitle(draft.title);
    }
    setCategory(draft.category);
    if (draft.groupName) setGroupName(draft.groupName);
    if (draft.version) setVersion(draft.version);
    if (draft.tags && draft.tags.length > 0) setTags(draft.tags);
    if (draft.summary) setSummary(draft.summary);
    if (draft.objective) setObjective(draft.objective);
    if (draft.principle) setPrinciple(draft.principle);
    if (draft.sampleTypes) setSampleTypes(draft.sampleTypes);
    if (draft.reagentsOrEnv) setReagentsOrEnv(draft.reagentsOrEnv);
    if (draft.steps.length > 0) {
      setSteps(draft.steps.map((s, idx) => ({ ...s, step: idx + 1 })));
    }
    setMdDrawerOpen(false);
    setMdPasteDraft("");
  }

  async function handlePickMarkdownFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const stem = file.name.replace(/\.(md|markdown|txt)$/i, "");
      const draft = parseMarkdownToSopDraft(stem, text, category);
      applyParsedDraft(draft);
    } catch (err) {
      setErrorMsg(`读取 Markdown 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function handleParsePastedMarkdown() {
    if (!mdPasteDraft.trim()) return;
    const draft = parseMarkdownToSopDraft(title.trim() || "导入实验 SOP", mdPasteDraft, category);
    applyParsedDraft(draft);
  }

  function addTag() {
    const clean = tagDraft.trim();
    if (!clean) return;
    if (!tags.includes(clean)) {
      setTags((prev) => [...prev, clean]);
    }
    setTagDraft("");
  }

  function removeTag(tag: string) {
    setTags((prev) => prev.filter((t) => t !== tag));
  }

  function updateStep(idx: number, patch: Partial<LabSopStep>) {
    setSteps((prev) =>
      prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
    );
  }

  function addStep() {
    setSteps((prev) => [...prev, createEmptyStep(prev.length + 1)]);
  }

  function removeStep(idx: number) {
    setSteps((prev) =>
      prev
        .filter((_, i) => i !== idx)
        .map((s, i) => ({ ...s, step: i + 1 })),
    );
  }

  function moveStep(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= steps.length) return;
    setSteps((prev) => {
      const next = [...prev];
      const temp = next[idx];
      next[idx] = next[target];
      next[target] = temp;
      return next.map((s, i) => ({ ...s, step: i + 1 }));
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) {
      setErrorMsg("请填写 SOP 实验名称");
      return;
    }
    setErrorMsg(null);
    const cleanedSteps = steps
      .filter((s) => s.title.trim() || s.operation.trim() || s.purpose.trim())
      .map((s, idx) => ({
        ...s,
        step: idx + 1,
        title: s.title.trim() || `步骤 ${idx + 1}`,
      }));

    await onSave({
      id: initialSop?.id ?? null,
      category,
      groupName: groupName.trim() || (category === "wet" ? "分子生物学" : "生物信息学"),
      title: title.trim(),
      tags,
      summary: summary.trim(),
      objective: objective.trim(),
      principle: principle.trim(),
      sampleTypes: sampleTypes.trim(),
      reagentsOrEnv: reagentsOrEnv.trim(),
      steps: cleanedSteps,
      version: version.trim() || "v1.0",
    });
  }

  const groupSuggestions = category === "wet" ? WET_GROUP_SUGGESTIONS : DRY_GROUP_SUGGESTIONS;

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      <input
        ref={mdFileInputRef}
        type="file"
        accept=".md,.markdown,.txt"
        onChange={(e) => void handlePickMarkdownFile(e)}
        className="hidden"
      />

      {errorMsg && (
        <div className="rounded-xl border border-red-500/35 bg-red-500/10 px-4 py-2.5 text-xs text-[var(--danger,#ef4444)]">
          {errorMsg}
        </div>
      )}

      {/* Basic Metadata Card */}
      <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            {initialSop ? "编辑实验 SOP" : "新建实验 SOP"}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setMdDrawerOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <FileText className="h-3.5 w-3.5" />
              从 Markdown 填充
            </button>
            {initialSop && onDelete && (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-[var(--danger,#ef4444)]">确认删除？</span>
                  <button
                    type="button"
                    onClick={() => void onDelete(initialSop.id)}
                    className="rounded-lg bg-red-500 px-2.5 py-1 text-xs font-medium text-white"
                  >
                    确认
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1.5 text-xs text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  删除 SOP
                </button>
              )
            )}
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              保存 SOP
            </button>
          </div>
        </div>

        {/* Collapsible Markdown Import Helper */}
        {mdDrawerOpen && (
          <div className="space-y-2.5 rounded-xl border border-[var(--accent)]/35 bg-[var(--bg-canvas)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--text-primary)]">
                支持导入 Orion Studio 导出的 SOP Markdown 或个人实验笔记（自动解析标题、试剂与步骤）
              </span>
              <button
                type="button"
                onClick={() => mdFileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:opacity-90"
              >
                <Upload className="h-3.5 w-3.5" />
                选择本地 .md 文件
              </button>
            </div>
            <textarea
              rows={4}
              value={mdPasteDraft}
              onChange={(e) => setMdPasteDraft(e.target.value)}
              placeholder="或直接粘贴 Markdown 实验笔记内容..."
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMdDrawerOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
              >
                收起
              </button>
              <button
                type="button"
                disabled={!mdPasteDraft.trim()}
                onClick={handleParsePastedMarkdown}
                className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-white disabled:opacity-40"
              >
                解析并填充表单
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="md:col-span-5">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">实验名称 *</label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="如 Western Blot 标准流程 / RNA-seq 质控与差异分析"
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div className="md:col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">实验分类</label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as LabCategory)}
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="wet">湿实验 Wet Lab</option>
              <option value="dry">干实验 Dry Lab</option>
            </select>
          </div>

          <div className="md:col-span-3">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">子分组 / 领域</label>
            <input
              list="orion-lab-group-suggestions"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="组织染色 / 分子生物学 / 蛋白与免疫"
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <datalist id="orion-lab-group-suggestions">
              {groupSuggestions.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </div>

          <div className="md:col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">版本号</label>
            <input
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="v1.0"
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        {/* Tags Editor */}
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">标签</label>
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
            {tags.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]"
              >
                {t}
                <button
                  type="button"
                  onClick={() => removeTag(t)}
                  className="hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
            <input
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addTag();
                }
              }}
              placeholder="输入标签回车添加..."
              className="h-6 min-w-[140px] flex-1 bg-transparent px-1 text-xs text-[var(--text-primary)] outline-none"
            />
          </div>
        </div>
      </div>

      {/* Overview Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              实验简介（可含预计耗时与适用说明）
            </label>
            <textarea
              rows={3}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder="简要说明本实验/流程的应用场景、预计耗时与产出..."
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              实验目的
            </label>
            <textarea
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder="明确需要达成的纯度、指标或科学验证目标..."
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              实验原理
            </label>
            <textarea
              rows={3}
              value={principle}
              onChange={(e) => setPrinciple(e.target.value)}
              placeholder="说明生化反应机制或算法/统计原理..."
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {category === "wet" ? "适用样本类型（逗号分隔）" : "适用数据类型（逗号分隔）"}
            </label>
            <input
              value={sampleTypes}
              onChange={(e) => setSampleTypes(e.target.value)}
              placeholder={
                category === "wet"
                  ? "组织样本, 细胞样本, 血液样本, 石蜡切片"
                  : "10x Visium h5ad, scRNA-seq 表达矩阵, Bulk RNA-seq counts"
              }
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {category === "wet" ? "主要试剂与耗材（每行一条配方/耗材）" : "计算环境与依赖包（每行一条）"}
            </label>
            <textarea
              rows={3}
              value={reagentsOrEnv}
              onChange={(e) => setReagentsOrEnv(e.target.value)}
              placeholder={
                category === "wet"
                  ? "【工作液配方】...\n裂解液、蛋白酶K、无水乙醇、硅胶柱..."
                  : "Python 3.11 (venv/conda)\nscanpy>=1.10, PyTorch CUDA 12.1..."
              }
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>
      </div>

      {/* Dynamic Step List Editor */}
      <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              标准实验流程 ({steps.length} 步)
            </h3>
            <p className="text-xs text-[var(--text-muted)]">
              支持上下调整步骤顺序；新建实验记录时将自动转化为可勾选执行清单
            </p>
          </div>
          <button
            type="button"
            onClick={addStep}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            添加步骤
          </button>
        </div>

        <div className="space-y-3">
          {steps.map((st, idx) => (
            <div
              key={idx}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4"
            >
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex flex-1 items-center gap-2">
                  <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-bold text-[var(--accent)]">
                    Step {idx + 1}
                  </span>
                  <input
                    value={st.title}
                    onChange={(e) => updateStep(idx, { title: e.target.value })}
                    placeholder="步骤标题（如：样品裂解 / 高变基因筛选）"
                    className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveStep(idx, -1)}
                    title="上移"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === steps.length - 1}
                    onClick={() => moveStep(idx, 1)}
                    title="下移"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={steps.length <= 1}
                    onClick={() => removeStep(idx)}
                    title="删除步骤"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)] disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">目的</label>
                  <input
                    value={st.purpose}
                    onChange={(e) => updateStep(idx, { purpose: e.target.value })}
                    placeholder="破坏细胞结构，释放 DNA"
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">关键参数</label>
                  <input
                    value={st.params}
                    onChange={(e) => updateStep(idx, { params: e.target.value })}
                    placeholder="56℃, 10-15 min / n_top_genes=2000"
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">具体操作</label>
                  <textarea
                    rows={3}
                    value={st.operation}
                    onChange={(e) => updateStep(idx, { operation: e.target.value })}
                    placeholder="加入裂解液和蛋白酶 K，充分混匀后水浴..."
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">注意事项</label>
                  <textarea
                    rows={3}
                    value={st.notes}
                    onChange={(e) => updateStep(idx, { notes: e.target.value })}
                    placeholder="避免剧烈涡旋震荡导致基因组断裂..."
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </form>
  );
}
