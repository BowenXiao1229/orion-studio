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
import { type AppLocale, useI18n } from "../I18nContext";
import { MotionCollapse } from "../Motion";

interface SopEditorViewProps {
  initialSop: LabSop | null;
  defaultCategory?: LabCategory;
  saving: boolean;
  onSave: (payload: LabSopInput) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onCancel: () => void;
}

const BUILTIN_GROUP_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["组织染色", "Histology & Staining"],
  ["蛋白与免疫", "Protein & Immunology"],
  ["分子生物学", "Molecular Biology"],
  ["细胞培养与原代提取", "Cell Culture & Primary Isolation"],
  ["细胞培养", "Cell Culture"],
  ["动物模型与鉴定", "Animal Models & Genotyping"],
  ["生物信息学", "Bioinformatics"],
  ["数据科学", "Data Science"],
  ["计算建模", "Computational Modeling"],
  ["计算与方法学", "Computation & Methodology"],
  ["影像与统计", "Imaging & Statistics"],
  ["评测基准", "Benchmarks"],
  ["导入协议", "Imported Protocols"],
  ["未分组", "Ungrouped"],
];

export function formatSopGroupName(name: string, isEn: boolean): string {
  const trimmed = name.trim();
  if (!trimmed) return isEn ? "Ungrouped" : "未分组";
  for (const [zh, en] of BUILTIN_GROUP_PAIRS) {
    if (trimmed === zh || trimmed.toLowerCase() === en.toLowerCase()) {
      return isEn ? en : zh;
    }
  }
  return trimmed;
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
  locale: AppLocale = "zh-CN",
): LabSopInput {
  const isEn = locale === "en";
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
      if (
        clean.startsWith("**分类**：") ||
        clean.startsWith("**分类**:") ||
        /^\*\*Category\*\*\s*[：:]/i.test(clean)
      ) {
        const val = clean.replace(/^\*\*(?:分类|Category)\*\*\s*[：:]/i, "").trim();
        category = val.includes("干实验") || val.toLowerCase().includes("dry") ? "dry" : "wet";
        const slashIdx = val.indexOf("/");
        if (slashIdx >= 0) groupName = val.slice(slashIdx + 1).trim();
        continue;
      }
      if (
        clean.startsWith("**版本**：") ||
        clean.startsWith("**版本**:") ||
        /^\*\*Version\*\*\s*[：:]/i.test(clean)
      ) {
        const val = clean
          .replace(/^\*\*(?:版本|Version)\*\*\s*[：:]/i, "")
          .split("·")[0]
          ?.trim();
        if (val) version = val;
        continue;
      }
      if (
        clean.startsWith("**标签**：") ||
        clean.startsWith("**标签**:") ||
        /^\*\*Tags\*\*\s*[：:]/i.test(clean)
      ) {
        const val = clean.replace(/^\*\*(?:标签|Tags)\*\*\s*[：:]/i, "").trim();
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
      if (
        h2.includes("实验简介") ||
        h2.includes("简介") ||
        lower === "summary" ||
        lower === "overview"
      ) {
        section = "summary";
      } else if (h2.includes("实验目的") || lower === "objective") {
        section = "objective";
      } else if (h2.includes("实验原理") || lower === "principle") {
        section = "principle";
      } else if (
        h2.includes("适用样本") ||
        h2.includes("适用数据") ||
        h2.includes("样品准备") ||
        lower.includes("applicable sample") ||
        lower.includes("applicable data") ||
        lower.includes("sample types") ||
        lower.includes("data types")
      ) {
        section = "samples";
      } else if (
        h2.includes("试剂") ||
        h2.includes("耗材") ||
        h2.includes("工作液") ||
        h2.includes("计算环境") ||
        lower.includes("reagent") ||
        lower.includes("consumable") ||
        lower.includes("compute environment") ||
        lower.includes("dependencies")
      ) {
        section = "reagents";
      } else if (
        h2.includes("标准实验流程") ||
        h2.includes("操作步骤") ||
        h2.includes("提取过程") ||
        lower.includes("procedure") ||
        lower.includes("workflow")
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
          title: stepTitle || (isEn ? `Step ${steps.length + 1}` : `步骤 ${steps.length + 1}`),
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
          title: isEn ? `Step ${steps.length + 1}` : `步骤 ${steps.length + 1}`,
          purpose: "",
          operation: "",
          params: "",
          notes: "",
        };
      }
      const bullet = cleanLine.replace(/^[-*]\s*/, "");
      if (/^\*\*(?:目的|Purpose)\*\*\s*[：:]/i.test(bullet)) {
        currentStep.purpose = bullet.replace(/^\*\*(?:目的|Purpose)\*\*\s*[：:]/i, "").trim();
      } else if (/^\*\*(?:操作|Operation)\*\*\s*[：:]/i.test(bullet)) {
        const val = bullet.replace(/^\*\*(?:操作|Operation)\*\*\s*[：:]/i, "").trim();
        currentStep.operation = currentStep.operation ? `${currentStep.operation}\n${val}` : val;
      } else if (/^\*\*(?:参数|Parameters?)\*\*\s*[：:]/i.test(bullet)) {
        currentStep.params = bullet.replace(/^\*\*(?:参数|Parameters?)\*\*\s*[：:]/i, "").trim();
      } else if (/^\*\*(?:注意事项|Notes?)\*\*\s*[：:]/i.test(bullet)) {
        const val = bullet.replace(/^\*\*(?:注意事项|Notes?)\*\*\s*[：:]/i, "").trim();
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
            title: isEn ? "Standard Operating Procedure" : "标准操作步骤",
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

  if (!tags.includes("本地导入") && !tags.includes("Imported")) {
    tags.push(isEn ? "Imported" : "本地导入");
  }

  return {
    id: null,
    category,
    groupName:
      groupName ||
      (category === "dry"
        ? isEn
          ? "Bioinformatics"
          : "生物信息学"
        : isEn
          ? "Imported Protocols"
          : "导入协议"),
    title: title || (isEn ? "Untitled Imported SOP" : "未命名导入 SOP"),
    tags,
    summary:
      summaryLines.join("\n") ||
      (isEn
        ? `Experimental SOP imported from local Markdown (${filenameStem || "protocol"}.md).`
        : `从本地 Markdown（${filenameStem || "protocol"}.md）导入的实验 SOP。`),
    objective: objectiveLines.join("\n"),
    principle: principleLines.join("\n"),
    sampleTypes: sampleLines.join(isEn ? ", " : "、"),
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
  const { locale, isEn, tr } = useI18n();
  const [title, setTitle] = useState(initialSop?.title ?? "");
  const [category, setCategory] = useState<LabCategory>(
    initialSop?.category ?? defaultCategory,
  );
  const [groupName, setGroupName] = useState(
    initialSop?.groupName ??
      (defaultCategory === "wet"
        ? tr("分子生物学", "Molecular Biology")
        : tr("生物信息学", "Bioinformatics")),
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
      const draft = parseMarkdownToSopDraft(stem, text, category, locale);
      applyParsedDraft(draft);
    } catch (err) {
      setErrorMsg(
        tr("读取 Markdown 失败：{err}", "Failed to read Markdown: {err}", {
          err: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  function handleParsePastedMarkdown() {
    if (!mdPasteDraft.trim()) return;
    const draft = parseMarkdownToSopDraft(
      title.trim() || tr("导入实验 SOP", "Imported SOP"),
      mdPasteDraft,
      category,
      locale,
    );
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
      setErrorMsg(tr("请填写 SOP 实验名称", "Please enter an SOP title"));
      return;
    }
    setErrorMsg(null);
    const cleanedSteps = steps
      .filter((s) => s.title.trim() || s.operation.trim() || s.purpose.trim())
      .map((s, idx) => ({
        ...s,
        step: idx + 1,
        title: s.title.trim() || tr("步骤 {n}", "Step {n}", { n: idx + 1 }),
      }));

    await onSave({
      id: initialSop?.id ?? null,
      category,
      groupName:
        groupName.trim() ||
        (category === "wet"
          ? tr("分子生物学", "Molecular Biology")
          : tr("生物信息学", "Bioinformatics")),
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

  const groupSuggestions = (
    category === "wet" ? WET_GROUP_SUGGESTIONS : DRY_GROUP_SUGGESTIONS
  ).map((g) => formatSopGroupName(g, isEn));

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
            {initialSop ? tr("编辑实验 SOP", "Edit SOP") : tr("新建实验 SOP", "New SOP")}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setMdDrawerOpen((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              <FileText className="h-3.5 w-3.5" />
              {tr("从 Markdown 填充", "Import from Markdown")}
            </button>
            {initialSop && onDelete && (
              confirmDelete ? (
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-[var(--danger,#ef4444)]">
                    {tr("确认删除？", "Delete SOP?")}
                  </span>
                  <button
                    type="button"
                    onClick={() => void onDelete(initialSop.id)}
                    className="rounded-lg bg-red-500 px-2.5 py-1 text-xs font-medium text-white"
                  >
                    {tr("确认", "Confirm")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
                  >
                    {tr("取消", "Cancel")}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-500/30 px-2.5 py-1.5 text-xs text-[var(--danger,#ef4444)] hover:bg-red-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {tr("删除 SOP", "Delete SOP")}
                </button>
              )
            )}
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              {tr("保存 SOP", "Save SOP")}
            </button>
          </div>
        </div>

        {/* Collapsible Markdown Import Helper */}
        <MotionCollapse open={mdDrawerOpen}>
          <div className="space-y-2.5 rounded-xl border border-[var(--accent)]/35 bg-[var(--bg-canvas)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[var(--text-primary)]">
                {tr("导入 Markdown 解析为 SOP", "Parse Markdown into SOP")}
              </span>
              <button
                type="button"
                onClick={() => mdFileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--accent)] hover:opacity-90"
              >
                <Upload className="h-3.5 w-3.5" />
                {tr("选择 .md 文件", "Choose .md File")}
              </button>
            </div>
            <textarea
              rows={4}
              value={mdPasteDraft}
              onChange={(e) => setMdPasteDraft(e.target.value)}
              placeholder={tr("粘贴 Markdown 内容...", "Paste Markdown content...")}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setMdDrawerOpen(false)}
                className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)]"
              >
                {tr("收起", "Hide")}
              </button>
              <button
                type="button"
                disabled={!mdPasteDraft.trim()}
                onClick={handleParsePastedMarkdown}
                className="rounded-lg bg-[var(--accent)] px-3 py-1 text-xs font-medium text-white disabled:opacity-40"
              >
                {tr("解析填充", "Parse & Fill")}
              </button>
            </div>
          </div>
        </MotionCollapse>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
          <div className="md:col-span-5">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("实验名称 *", "SOP Title *")}
            </label>
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={tr(
                "如 Western Blot 标准流程 / RNA-seq 质控与差异分析",
                "e.g. Western Blot Protocol / RNA-seq QC & DE Pipeline",
              )}
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div className="md:col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("实验分类", "Category")}
            </label>
            <select
              value={category}
              onChange={(e) => setCategory(e.target.value as LabCategory)}
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="wet">{tr("湿实验 Wet Lab", "Wet Lab")}</option>
              <option value="dry">{tr("干实验 Dry Lab", "Dry Lab")}</option>
            </select>
          </div>

          <div className="md:col-span-3">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("子分组 / 领域", "Group / Domain")}
            </label>
            <input
              list="orion-lab-group-suggestions"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder={tr(
                "组织染色 / 分子生物学 / 蛋白与免疫",
                "Histology / Molecular Biology / Protein",
              )}
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            <datalist id="orion-lab-group-suggestions">
              {groupSuggestions.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </div>

          <div className="md:col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-muted)]">
              {tr("版本号", "Version")}
            </label>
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
          <label className="mb-1 block text-xs text-[var(--text-muted)]">
            {tr("标签", "Tags")}
          </label>
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
            {tags.map((t) => (
              <span
                key={t}
                className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-xs text-[var(--accent)]"
              >
                {t}
                <button
                  type="button"
                  aria-label={tr("移除标签 {tag}", "Remove tag {tag}", { tag: t })}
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
              placeholder={tr("输入标签回车添加...", "Type a tag and press Enter...")}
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
              {tr("实验简介（可含预计耗时与适用说明）", "Summary (duration & scope)")}
            </label>
            <textarea
              rows={3}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder={tr(
                "简要说明本实验/流程的应用场景、预计耗时与产出...",
                "Briefly describe use cases, estimated duration, and outputs...",
              )}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {tr("实验目的", "Objective")}
            </label>
            <textarea
              rows={3}
              value={objective}
              onChange={(e) => setObjective(e.target.value)}
              placeholder={tr(
                "明确需要达成的纯度、指标或科学验证目标...",
                "Specify target purity, metrics, or validation goals...",
              )}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
        </div>

        <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {tr("实验原理", "Principle")}
            </label>
            <textarea
              rows={3}
              value={principle}
              onChange={(e) => setPrinciple(e.target.value)}
              placeholder={tr(
                "说明生化反应机制或算法/统计原理...",
                "Describe the biochemical mechanism or algorithmic/statistical basis...",
              )}
              className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {category === "wet"
                ? tr("适用样本类型（逗号分隔）", "Applicable Sample Types (comma-separated)")
                : tr("适用数据类型（逗号分隔）", "Applicable Data Types (comma-separated)")}
            </label>
            <input
              value={sampleTypes}
              onChange={(e) => setSampleTypes(e.target.value)}
              placeholder={
                category === "wet"
                  ? tr("组织样本, 细胞样本, 血液样本, 石蜡切片", "Tissue, cells, blood, paraffin sections")
                  : tr(
                      "10x Visium h5ad, scRNA-seq 表达矩阵, Bulk RNA-seq counts",
                      "10x Visium h5ad, scRNA-seq count matrix, Bulk RNA-seq counts",
                    )
              }
              className="h-9 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--text-primary)]">
              {category === "wet"
                ? tr("主要试剂与耗材（每行一条配方/耗材）", "Reagents & Consumables (one per line)")
                : tr("计算环境与依赖包（每行一条）", "Compute Environment & Dependencies (one per line)")}
            </label>
            <textarea
              rows={3}
              value={reagentsOrEnv}
              onChange={(e) => setReagentsOrEnv(e.target.value)}
              placeholder={
                category === "wet"
                  ? tr(
                      "【工作液配方】...\n裂解液、蛋白酶K、无水乙醇、硅胶柱...",
                      "[Working Solution] ...\nLysis buffer, Proteinase K, ethanol, spin columns...",
                    )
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
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            {tr("标准实验流程 ({n} 步)", "Standard Procedure ({n} steps)", { n: steps.length })}
          </h3>
          <button
            type="button"
            onClick={addStep}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent)] bg-[var(--accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--accent)] hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            {tr("添加步骤", "Add Step")}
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
                    placeholder={tr(
                      "步骤标题（如：样品裂解 / 高变基因筛选）",
                      "Step title (e.g. Sample Lysis / HVG Selection)",
                    )}
                    className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={() => moveStep(idx, -1)}
                    title={tr("上移", "Move up")}
                    aria-label={tr("上移", "Move up")}
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === steps.length - 1}
                    onClick={() => moveStep(idx, 1)}
                    title={tr("下移", "Move down")}
                    aria-label={tr("下移", "Move down")}
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] disabled:opacity-30"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={steps.length <= 1}
                    onClick={() => removeStep(idx)}
                    title={tr("删除步骤", "Delete step")}
                    aria-label={tr("删除步骤", "Delete step")}
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--danger,#ef4444)] disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    {tr("目的", "Purpose")}
                  </label>
                  <input
                    value={st.purpose}
                    onChange={(e) => updateStep(idx, { purpose: e.target.value })}
                    placeholder={tr("破坏细胞结构，释放 DNA", "Disrupt cell membranes to release DNA")}
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    {tr("关键参数", "Key Parameters")}
                  </label>
                  <input
                    value={st.params}
                    onChange={(e) => updateStep(idx, { params: e.target.value })}
                    placeholder={tr("56℃, 10-15 min / n_top_genes=2000", "56°C, 10-15 min / n_top_genes=2000")}
                    className="h-8 w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    {tr("具体操作", "Operation")}
                  </label>
                  <textarea
                    rows={3}
                    value={st.operation}
                    onChange={(e) => updateStep(idx, { operation: e.target.value })}
                    placeholder={tr(
                      "加入裂解液和蛋白酶 K，充分混匀后水浴...",
                      "Add lysis buffer and Proteinase K, mix thoroughly, and incubate...",
                    )}
                    className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    {tr("注意事项", "Notes")}
                  </label>
                  <textarea
                    rows={3}
                    value={st.notes}
                    onChange={(e) => updateStep(idx, { notes: e.target.value })}
                    placeholder={tr(
                      "避免剧烈涡旋震荡导致基因组断裂...",
                      "Avoid vigorous vortexing to prevent genomic DNA shearing...",
                    )}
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
