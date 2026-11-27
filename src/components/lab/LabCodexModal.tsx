import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  Play,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import type { LabSop, ReasoningEffort } from "../../types/orion";
import {
  aiGetStatus,
  codexCancel,
  codexQuickPrompt,
  isTauriRuntime,
  listenCodexDone,
  listenCodexError,
  listenCodexEvent,
  settingsGetAll,
} from "../../lib/tauri";
import { AiModelSelector } from "../AiModelSelector";
import { PulseDot, SpringModal } from "../Motion";
import { renderMarkdownHtml } from "../scholars/useOrionTheme";

interface LabCodexModalProps {
  open: boolean;
  sop: LabSop | null;
  onClose: () => void;
}

const OPTIMIZE_PRESETS = [
  "审查关键质控点（QC）、常见失败原因与排错方案",
  "优化实验参数与时间通量，补充阳/阴性对照设计",
  "检查可重复性隐患并输出规范的 Methods 段落草稿",
] as const;

export function LabCodexModal({ open, sop, onClose }: LabCodexModalProps) {
  const [instruction, setInstruction] = useState<string>(OPTIMIZE_PRESETS[0]);
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [effort, setEffort] = useState<ReasoningEffort>("medium");

  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState<string | null>(null);
  const [output, setOutput] = useState("");
  const [statusText, setStatusText] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const activeRunIdRef = useRef<string | null>(null);
  const activeSessionKeyRef = useRef<string | null>(null);
  const effortTouchedRef = useRef<boolean>(false);
  const lastSopRef = useRef<LabSop | null>(null);
  if (sop) {
    lastSopRef.current = sop;
  }
  const activeSop = sop ?? lastSopRef.current;

  useEffect(() => {
    if (!open || !isTauriRuntime()) return;
    let active = true;

    const syncActiveModel = () => {
      void aiGetStatus()
        .then((st) => {
          if (!active) return;
          setSelectedModel(st.activeModel || "");
        })
        .catch(() => {});

      void settingsGetAll()
        .then((s) => {
          if (!active) return;
          if (
            !effortTouchedRef.current &&
            (s.codexEffort === "low" ||
              s.codexEffort === "medium" ||
              s.codexEffort === "high" ||
              s.codexEffort === "xhigh")
          ) {
            setEffort(s.codexEffort);
          }
        })
        .catch(() => {});
    };

    syncActiveModel();
    window.addEventListener("orion:ai-updated", syncActiveModel);
    return () => {
      active = false;
      window.removeEventListener("orion:ai-updated", syncActiveModel);
    };
  }, [open]);

  useEffect(() => {
    let disposed = false;
    let unEv: (() => void) | null = null;
    let unDone: (() => void) | null = null;
    let unErr: (() => void) | null = null;

    const matchesCurrent = (evRunId: string, evSessionKey: string) => {
      if (!activeRunIdRef.current && !activeSessionKeyRef.current) return false;
      if (activeSessionKeyRef.current && evSessionKey === activeSessionKeyRef.current) return true;
      if (activeRunIdRef.current && evRunId === activeRunIdRef.current) return true;
      return false;
    };

    void (async () => {
      const u1 = await listenCodexEvent((ev) => {
        if (!matchesCurrent(ev.runId, ev.sessionKey)) return;
        if (ev.kind === "message_delta" && ev.text) {
          setOutput((prev) => prev + ev.text);
          setStatusText(null);
        } else if (ev.kind === "message" && ev.text) {
          setOutput(ev.text);
          setStatusText(null);
        } else if (ev.kind === "thinking") {
          setStatusText("正在评估 SOP 步骤与参数...");
        } else if (ev.kind === "status" && ev.status) {
          setStatusText(ev.status);
        }
      });
      if (disposed) {
        u1();
        return;
      }
      unEv = u1;

      const u2 = await listenCodexDone((payload) => {
        if (!matchesCurrent(payload.runId, payload.sessionKey)) return;
        if (payload.finalText) setOutput(payload.finalText);
        setRunning(false);
        setStatusText(null);
        activeRunIdRef.current = null;
        activeSessionKeyRef.current = null;
      });
      if (disposed) {
        u2();
        return;
      }
      unDone = u2;

      const u3 = await listenCodexError((payload) => {
        if (!matchesCurrent(payload.runId, payload.sessionKey)) return;
        setRunning(false);
        setStatusText(null);
        setErrorMsg(payload.cancelled ? "已停止生成" : payload.message || payload.code);
        activeRunIdRef.current = null;
        activeSessionKeyRef.current = null;
      });
      if (disposed) {
        u3();
        return;
      }
      unErr = u3;
    })();

    return () => {
      disposed = true;
      unEv?.();
      unDone?.();
      unErr?.();
    };
  }, []);

  async function handleRun() {
    if (!sop || running) return;
    setOutput("");
    setErrorMsg(null);
    setStatusText(`正在调用 ${selectedModel || "AI"} 审阅 SOP...`);
    setRunning(true);

    const stepsText = sop.steps
      .map(
        (s) =>
          `Step ${s.step} ${s.title}\n  目的: ${s.purpose}\n  操作: ${s.operation}\n  参数: ${s.params}\n  注意: ${s.notes}`,
      )
      .join("\n");

    const prompt = `你是一位资深实验与生信方法学专家。请使用简体中文针对以下实验 SOP 给出专业、可落地的优化建议。

优化重点：${instruction}

【SOP 信息】
- 名称：${sop.title} (${sop.category === "wet" ? "湿实验" : "干实验"} · ${sop.groupName} · ${sop.version})
- 简介：${sop.summary}
- 目的：${sop.objective}
- 原理：${sop.principle}
- 适用样本/数据：${sop.sampleTypes}
- 试剂/计算环境：${sop.reagentsOrEnv}

【标准步骤】
${stepsText || "（暂无步骤）"}

请以清晰的 Markdown 结构输出：1) 潜在风险与关键控制点；2) 参数/流程改进建议；3) 故障排查清单（Troubleshooting）。`;

    const sessionKey = `lab:${sop.id}:${Date.now()}`;
    activeSessionKeyRef.current = sessionKey;
    activeRunIdRef.current = null;
    try {
      const handle = await codexQuickPrompt({
        sessionKey,
        prompt,
        useMcp: false,
        model: selectedModel || null,
        reasoningEffort: effort,
      });
      setRunId(handle.runId);
      activeRunIdRef.current = handle.runId;
      activeSessionKeyRef.current = handle.sessionKey;
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setRunning(false);
      setStatusText(null);
      activeSessionKeyRef.current = null;
      activeRunIdRef.current = null;
    }
  }

  async function handleCancel() {
    if (!runId) return;
    try {
      await codexCancel(runId);
    } catch {
      // noop
    }
  }

  async function handleCopy() {
    if (!output) return;
    await navigator.clipboard.writeText(output);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <SpringModal
      open={Boolean(open && sop)}
      onClose={onClose}
      panelClassName="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
    >
      {activeSop && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                SOP 方案审阅 · {activeSop.title}
              </h3>
              {running && <PulseDot color="var(--accent)" size={6} />}
            </div>

            <div className="flex items-center gap-2">
              {/* Inline AI Model Dropdown Selector */}
              <AiModelSelector
              variant="inline"
              align="right"
              value={selectedModel}
              disabled={running}
              onChange={setSelectedModel}
            />
            <select
              value={effort}
              disabled={running}
              onChange={(e) => {
                effortTouchedRef.current = true;
                setEffort(e.target.value as ReasoningEffort);
              }}
              title="推理深度"
              className="h-7 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              <option value="low">low</option>
              <option value="medium">medium</option>
              <option value="high">high</option>
              <option value="xhigh">xhigh</option>
            </select>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="space-y-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-3.5">
          <div className="flex flex-wrap gap-1.5">
            {OPTIMIZE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                disabled={running}
                onClick={() => setInstruction(preset)}
                className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                  instruction === preset
                    ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                }`}
              >
                {preset}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <input
              value={instruction}
              disabled={running}
              onChange={(e) => setInstruction(e.target.value)}
              placeholder="输入自定义优化需求..."
              className="h-8 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            {running ? (
              <button
                type="button"
                onClick={() => void handleCancel()}
                className="inline-flex h-8 items-center gap-1 rounded-lg bg-red-500 px-3.5 text-xs font-medium text-white"
              >
                <Square className="h-3 w-3 fill-current" />
                停止
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleRun()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 text-xs font-semibold text-white hover:opacity-90"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                开始分析
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {statusText && (
            <div className="mb-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-soft)] px-3 py-1 text-xs text-[var(--accent)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {statusText}
            </div>
          )}
          {errorMsg && (
            <div className="mb-3 flex items-start gap-2 rounded-xl border border-red-500/35 bg-red-500/10 p-3 text-xs text-[var(--danger,#ef4444)]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              {errorMsg}
            </div>
          )}
          {output ? (
            <div
              className="orion-markdown text-xs"
              dangerouslySetInnerHTML={{ __html: renderMarkdownHtml(output) }}
            />
          ) : (
            <div className="flex h-44 items-center justify-center text-xs text-[var(--text-muted)]">
              选择预设或输入关注点，点击「开始分析」审阅本 SOP。
            </div>
          )}
        </div>

        {output && (
          <div className="flex justify-end border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-5 py-2.5">
            <button
              type="button"
              data-ripple="true"
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent)]"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? "已复制优化建议" : "复制 Markdown"}
            </button>
          </div>
        )}
        </>
      )}
    </SpringModal>
  );
}
