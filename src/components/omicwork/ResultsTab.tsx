import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Sparkles,
} from "lucide-react";
import {
  OMICWORK_MAX_INLINE_IMAGE_BYTES,
  type BioAssetItem,
  type DecisionNode,
  type ResultEvidenceRef,
  type ResultItem,
  type ScanWorkspaceSummary,
} from "../../types/omicwork";
import { formatOmicBytes, omicworkPreviewFile } from "../../lib/omicworkApi";
import { useI18n } from "../I18nContext";
import { Badge, EmptyState, MarkdownView, cn } from "../SharedUi";
import { ScanControlsBar } from "./ScanControlsBar";
import type { PreviewTarget } from "./FilePreviewModal";

export interface ResultsTabProps {
  sessionId: string;
  results: ResultItem[];
  assets: BioAssetItem[];
  decisions: DecisionNode[];
  workspace: string | null;
  taskDir: string | null;
  scanScopeLabel: string | null;
  scannedScopeDirs: string[];
  availableSubDirs: string[];
  hasScannedAssets: boolean;
  focusId: string | null;
  busyScan: boolean;
  busyClearScanned: boolean;
  lastScanSummary: ScanWorkspaceSummary | null;
  onScanWorkspace: (subDir?: string) => Promise<{ ok: boolean }>;
  onClearScannedAssets: () => Promise<{ ok: boolean; clearedCount: number }>;
  onJumpToDecision: (decisionId: string) => void;
  onJumpToResult: (resultId: string) => void;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
}

function buildOrganizeResultPrompt(
  sessionId: string,
  workspace: string | null,
  isEn: boolean,
): string {
  if (isEn) {
    const ws = workspace ? ` (workspace: "${workspace}")` : "";
    return `Please summarize the just-completed bioinformatics step (conversationId: "${sessionId}"${ws}) into a 4-section plain-language result card via omicwork_publish_milestone and reference key figure/table paths without copying files or attaching terminal logs.`;
  }
  const ws = workspace ? `，工作区：${workspace}` : "";
  return `请将刚完成的分析整理为一份 4 段白话结果解读（conversationId: "${sessionId}"${ws}），通过 omicwork_publish_milestone 发布并仅用路径引用挂载核心图表与汇总表（不复制大文件、不附带终端日志或堆栈）。`;
}

function buildUpdateAllStalePrompt(
  sessionId: string,
  staleResults: ResultItem[],
  isEn: boolean,
): string {
  const list = staleResults
    .map((r) => (isEn ? `${r.id} (${r.title})` : `${r.id}（${r.title}）`))
    .join(isEn ? ", " : "、");
  if (isEn) {
    return `Please re-run and update ONLY the affected stale result(s) [${list}] in DAG dependency order for conversationId "${sessionId}". Keep unrelated valid results untouched and call omicwork_publish_milestone once verified.`;
  }
  return `请按上游依赖（DAG）顺序仅重做并更新以下过期结果：${list}（conversationId: "${sessionId}"）。不要重复运行仍有效的无关结果，完成后请调用 omicwork_publish_milestone 更新。`;
}

function buildUpdateSingleResultPrompt(
  sessionId: string,
  result: ResultItem,
  isEn: boolean,
): string {
  const reasons = result.staleReasons
    .map((sr) => (sr.feedback ? `${sr.decisionId}: ${sr.feedback}` : `${sr.decisionId}: ${sr.reason}`))
    .join("; ");
  if (isEn) {
    const why = reasons ? ` Context: ${reasons}.` : "";
    return `Please re-run and update ONLY stale result ${result.id} (${result.title}) for conversationId "${sessionId}".${why} Keep all other valid results untouched, then republish with omicwork_publish_milestone (milestoneId: "${result.id}").`;
  }
  const why = reasons ? `（变更说明：${reasons}）` : "";
  return `请仅重做并更新过期结果 ${result.id}（${result.title}，conversationId: "${sessionId}"）${why}。不要重复运行其他仍有效的结果，完成后请用 omicwork_publish_milestone（milestoneId: "${result.id}"）更新。`;
}

// Shared lazy image thumbnail hook
function useLazyThumb(
  sessionId: string,
  path: string,
  enabled: boolean,
  sizeBytes: number,
): string | null {
  const [dataUri, setDataUri] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled || sizeBytes > OMICWORK_MAX_INLINE_IMAGE_BYTES) {
      setDataUri(null);
      return;
    }
    let cancelled = false;
    void omicworkPreviewFile({ sessionId, path })
      .then((res) => {
        if (!cancelled && res.dataUri && res.dataUri.startsWith("data:image/")) {
          setDataUri(res.dataUri);
        }
      })
      .catch(() => {
        // Non-fatal thumbnail load skip
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, path, enabled, sizeBytes]);

  return dataUri;
}

function EvidenceItemCard({
  sessionId,
  evidence,
  onPreviewFile,
  onOpenPath,
}: {
  sessionId: string;
  evidence: ResultEvidenceRef;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
}) {
  const { tr } = useI18n();
  const isImage = evidence.previewKind === "image";
  const thumbUri = useLazyThumb(sessionId, evidence.path, isImage && evidence.exists, evidence.sizeBytes);

  const KindIcon =
    evidence.previewKind === "image"
      ? ImageIcon
      : evidence.previewKind === "table"
        ? FileSpreadsheet
        : FileText;

  const openModal = () =>
    onPreviewFile({
      path: evidence.path,
      name: evidence.label,
      previewKind: evidence.previewKind,
      external: evidence.external,
      sizeBytes: evidence.sizeBytes,
    });

  return (
    <div
      className="flex flex-col gap-2 rounded-xl border p-2.5 transition-colors hover:border-[var(--border-strong)]"
      style={{
        backgroundColor: "var(--bg-elevated)",
        borderColor: "var(--border-subtle)",
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={openModal}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[12.5px] font-medium transition-colors hover:text-[var(--accent)]"
          style={{ color: "var(--text-primary)" }}
          title={evidence.path}
        >
          <KindIcon className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span className="truncate">{evidence.label}</span>
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <span className="font-mono text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {formatOmicBytes(evidence.sizeBytes)}
          </span>
          <button
            type="button"
            className="orion-btn-ghost h-6 w-6 p-0"
            title={tr("定位文件", "Reveal in folder")}
            onClick={() => void onOpenPath(evidence.path, true)}
          >
            <FolderOpen className="h-3 w-3" />
          </button>
          <button
            type="button"
            className="orion-btn-ghost h-6 w-6 p-0"
            title={tr("系统打开", "Open with system app")}
            onClick={() => void onOpenPath(evidence.path, false)}
          >
            <ExternalLink className="h-3 w-3" />
          </button>
        </div>
      </div>

      {thumbUri && (
        <button
          type="button"
          onClick={openModal}
          className="group relative flex h-36 w-full cursor-pointer items-center justify-center overflow-hidden rounded-lg border"
          style={{
            backgroundColor: "var(--bg-canvas)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <img
            src={thumbUri}
            alt={evidence.label}
            className="h-full w-full object-contain transition-transform duration-200 group-hover:scale-[1.03]"
          />
          <span
            className="pointer-events-none absolute right-2 bottom-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium opacity-0 transition-opacity group-hover:opacity-100"
            style={{
              backgroundColor: "var(--glass-bg-elevated)",
              color: "var(--text-primary)",
              border: "1px solid var(--glass-border)",
            }}
          >
            <Maximize2 className="h-2.5 w-2.5" />
            {tr("放大查看", "Zoom")}
          </span>
        </button>
      )}

      {evidence.description && (
        <p className="text-[11.5px] leading-snug" style={{ color: "var(--text-secondary)" }}>
          {evidence.description}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="truncate font-mono text-[10.5px]" style={{ color: "var(--text-muted)" }}>
          {evidence.path}
        </span>
        {evidence.external && (
          <Badge variant="accent" size="xs">
            {tr("外部只读", "External")}
          </Badge>
        )}
        {!evidence.exists && (
          <Badge variant="danger" size="xs">
            {tr("路径缺失", "Missing")}
          </Badge>
        )}
      </div>
    </div>
  );
}

function FigureGalleryTile({
  sessionId,
  asset,
  autoLoadThumb,
  onPreviewFile,
  onOpenPath,
}: {
  sessionId: string;
  asset: BioAssetItem;
  autoLoadThumb: boolean;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
}) {
  const { tr } = useI18n();
  const isImage = asset.previewKind === "image";
  const thumbUri = useLazyThumb(
    sessionId,
    asset.path,
    autoLoadThumb && isImage && asset.exists,
    asset.sizeBytes,
  );

  const openModal = () =>
    onPreviewFile({
      path: asset.path,
      name: asset.name,
      previewKind: asset.previewKind,
      external: asset.external,
      status: asset.status,
      sizeBytes: asset.sizeBytes,
    });

  const extLabel = asset.extension ? asset.extension.replace(/^\./, "").toUpperCase() : "OUT";

  return (
    <div className="orion-card orion-card-hover flex flex-col overflow-hidden">
      <button
        type="button"
        onClick={openModal}
        className="group relative flex h-32 w-full cursor-pointer items-center justify-center overflow-hidden border-b"
        style={{
          backgroundColor: "var(--bg-canvas)",
          borderColor: "var(--border-subtle)",
        }}
        title={asset.path}
      >
        {thumbUri ? (
          <img
            src={thumbUri}
            alt={asset.name}
            className="h-full w-full object-contain p-1.5 transition-transform duration-200 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="flex flex-col items-center gap-1.5" style={{ color: "var(--text-muted)" }}>
            {asset.previewKind === "image" ? (
              <ImageIcon className="h-6 w-6" />
            ) : asset.previewKind === "table" ? (
              <FileSpreadsheet className="h-6 w-6" />
            ) : (
              <FileText className="h-6 w-6" />
            )}
            <Badge variant="default" size="xs" className="font-mono">
              {extLabel}
            </Badge>
          </div>
        )}
        {asset.status === "stale" && (
          <span
            className="absolute top-2 right-2 h-2.5 w-2.5 rounded-full"
            style={{ backgroundColor: "var(--danger)" }}
            title={tr("上游决策变更，结果待更新", "Stale")}
          />
        )}
      </button>

      <div className="flex flex-1 flex-col justify-between gap-1.5 p-2.5">
        <div className="min-w-0">
          <button
            type="button"
            onClick={openModal}
            className="block w-full cursor-pointer truncate text-left text-[12px] font-semibold transition-colors hover:text-[var(--accent)]"
            style={{ color: "var(--text-primary)" }}
            title={asset.name}
          >
            {asset.name}
          </button>
          {asset.description && (
            <p className="mt-0.5 truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
              {asset.description}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-1 pt-1">
          <span className="font-mono text-[10.5px] tabular-nums" style={{ color: "var(--text-muted)" }}>
            {formatOmicBytes(asset.sizeBytes)}
          </span>
          <div className="flex items-center gap-0.5">
            {asset.external && (
              <Badge variant="accent" size="xs">
                {tr("外部", "Ext")}
              </Badge>
            )}
            <button
              type="button"
              className="orion-btn-ghost h-6 w-6 p-0"
              title={tr("定位文件", "Reveal")}
              onClick={() => void onOpenPath(asset.path, true)}
            >
              <FolderOpen className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function MilestoneCard({
  sessionId,
  result,
  decisions,
  results,
  isFocused,
  onJumpToDecision,
  onJumpToResult,
  onPreviewFile,
  onOpenPath,
  onCopyPrompt,
}: {
  sessionId: string;
  result: ResultItem;
  decisions: DecisionNode[];
  results: ResultItem[];
  isFocused: boolean;
  onJumpToDecision: (decisionId: string) => void;
  onJumpToResult: (resultId: string) => void;
  onPreviewFile: (target: PreviewTarget) => void;
  onOpenPath: (path: string, revealInFolder?: boolean) => Promise<void>;
  onCopyPrompt: (prompt: string, label?: string) => Promise<void>;
}) {
  const { tr, isEn, fmtRelative } = useI18n();
  const cardRef = useRef<HTMLElement | null>(null);
  const isStale = result.status === "stale";

  useEffect(() => {
    if (isFocused) {
      cardRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [isFocused]);

  const sections = [
    {
      num: "1",
      title: tr("本步回答了什么问题", "Question Answered"),
      content: result.sections.questionAnswered,
    },
    {
      num: "2",
      title: tr("遵循了哪几个前置决策", "Decisions Followed"),
      content: result.sections.decisionsFollowed,
    },
    {
      num: "3",
      title: tr("核心发现与证据解读", "Core Findings & Evidence"),
      content: result.sections.findingsAndEvidence,
    },
    {
      num: "4",
      title: tr("下一步需要人关注什么", "What Needs Human Attention Next"),
      content: result.sections.nextAttention,
    },
  ];

  return (
    <article
      ref={cardRef}
      className={cn("orion-card space-y-3.5 p-4", isFocused && "orion-highlight-flash")}
      style={{
        borderColor: isStale
          ? "var(--danger-border)"
          : isFocused
            ? "var(--accent)"
            : "var(--border-subtle)",
      }}
    >
      {/* Card Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: isStale ? "var(--danger)" : "var(--emerald)" }}
          />
          <span
            className="rounded border px-1.5 py-0.5 font-mono text-[11px] font-semibold"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            {result.id}
          </span>
          <h3
            className="text-[14.5px] font-semibold tracking-tight"
            style={{ color: "var(--text-primary)" }}
          >
            {result.title}
          </h3>
          <Badge variant={isStale ? "danger" : "emerald"} size="xs" dot>
            {isStale ? tr("需重算 (Stale)", "Stale") : tr("有效 (Valid)", "Valid")}
          </Badge>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            {fmtRelative(result.updatedAt)}
          </span>
          {isStale && (
            <button
              type="button"
              className="orion-btn-danger h-7 px-2.5 text-[11.5px]"
              onClick={() =>
                void onCopyPrompt(
                  buildUpdateSingleResultPrompt(sessionId, result, isEn),
                  tr("已复制 {id} 重算指令", "Copied recompute prompt for {id}", {
                    id: result.id,
                  }),
                )
              }
            >
              <Copy className="h-3 w-3" />
              <span>{tr("复制重算指令", "Copy Recompute Prompt")}</span>
            </button>
          )}
        </div>
      </div>

      {result.summary && (
        <p className="text-[13px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {result.summary}
        </p>
      )}

      {/* Upstream DAG Dependencies */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
          {tr("上游依赖：", "Depends on:")}
        </span>
        {result.dependsOn.length === 0 ? (
          <span className="text-[11.5px]" style={{ color: "var(--text-muted)" }}>
            {tr("无显式前置依赖", "None")}
          </span>
        ) : (
          result.dependsOn.map((depId) => {
            const d = decisions.find((item) => item.id === depId);
            if (d) {
              const variant =
                d.status === "decided"
                  ? "emerald"
                  : d.status === "pending_human"
                    ? "amber"
                    : "danger";
              return (
                <Badge
                  key={depId}
                  variant={variant}
                  size="xs"
                  dot
                  onClick={() => onJumpToDecision(d.id)}
                  title={d.title}
                >
                  <span className="font-mono">{d.id}</span>
                  <span className="max-w-[160px] truncate">{d.title}</span>
                </Badge>
              );
            }
            const r = results.find((item) => item.id === depId);
            if (r) {
              return (
                <Badge
                  key={depId}
                  variant={r.status === "stale" ? "danger" : "default"}
                  size="xs"
                  onClick={() => onJumpToResult(r.id)}
                  title={r.title}
                >
                  <span className="font-mono">{r.id}</span>
                  <span className="max-w-[160px] truncate">{r.title}</span>
                </Badge>
              );
            }
            return (
              <Badge key={depId} variant="default" size="xs" className="font-mono">
                {depId}
              </Badge>
            );
          })
        )}
      </div>

      {/* Stale Reasons Alert */}
      {isStale && result.staleReasons.length > 0 && (
        <div
          className="space-y-1 rounded-xl border px-3.5 py-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--danger-soft)",
            borderColor: "var(--danger-border)",
          }}
        >
          <div className="flex items-center gap-1.5 font-semibold" style={{ color: "var(--danger)" }}>
            <AlertTriangle className="h-3.5 w-3.5" />
            <span>{tr("过期原因（受上游决策变更影响）", "Stale reasons (upstream decision changed)")}</span>
          </div>
          {result.staleReasons.map((sr, idx) => (
            <div key={idx} className="leading-snug" style={{ color: "var(--text-primary)" }}>
              <button
                type="button"
                className="mr-1.5 cursor-pointer font-mono font-semibold underline"
                style={{ color: "var(--danger)" }}
                onClick={() => onJumpToDecision(sr.decisionId)}
              >
                {sr.decisionId}
              </button>
              <span>{sr.feedback || sr.reason}</span>
              {sr.viaPath.length > 1 && (
                <span className="ml-1.5 font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
                  [{sr.viaPath.join(" → ")}]
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 4 Plain-Language Sections */}
      <div className="grid grid-cols-1 gap-2.5 xl:grid-cols-2">
        {sections.map((sec) => (
          <div
            key={sec.num}
            className="rounded-xl border px-3.5 py-3"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <h4
              className="mb-1.5 text-[11.5px] font-semibold tracking-tight"
              style={{ color: "var(--accent)" }}
            >
              {sec.num}. {sec.title}
            </h4>
            {sec.content?.trim() ? (
              <MarkdownView content={sec.content} className="text-[12.5px]" />
            ) : (
              <span className="text-[12px]" style={{ color: "var(--text-muted)" }}>
                —
              </span>
            )}
          </div>
        ))}
      </div>

      {/* Attached Evidences */}
      {result.evidences.length > 0 && (
        <div className="space-y-2 pt-1">
          <div
            className="text-[11px] font-semibold tracking-wider uppercase"
            style={{ color: "var(--text-muted)" }}
          >
            {tr("挂载图表与证据 ({count})", "Linked Figures & Evidence ({count})", {
              count: result.evidences.length,
            })}
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            {result.evidences.map((ev) => (
              <EvidenceItemCard
                key={ev.assetId || ev.path}
                sessionId={sessionId}
                evidence={ev}
                onPreviewFile={onPreviewFile}
                onOpenPath={onOpenPath}
              />
            ))}
          </div>
        </div>
      )}
    </article>
  );
}

export function ResultsTab({
  sessionId,
  results,
  assets,
  decisions,
  workspace,
  taskDir,
  scanScopeLabel,
  scannedScopeDirs,
  availableSubDirs,
  hasScannedAssets,
  focusId,
  busyScan,
  busyClearScanned,
  lastScanSummary,
  onScanWorkspace,
  onClearScannedAssets,
  onJumpToDecision,
  onJumpToResult,
  onPreviewFile,
  onOpenPath,
  onCopyPrompt,
}: ResultsTabProps) {
  const { tr, isEn } = useI18n();

  const staleResults = useMemo(
    () => results.filter((r) => r.status === "stale"),
    [results],
  );

  const figureAssets = useMemo(
    () => assets.filter((a) => a.category === "result"),
    [assets],
  );

  return (
    <div className="space-y-4">
      {/* Top Action Row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
            {tr("阶段解读里程碑", "Milestone Interpretations")}
          </h3>
          <Badge variant="default" size="xs" className="tabular-nums">
            {results.length}
          </Badge>
        </div>

        <button
          type="button"
          className="orion-btn-secondary h-7 px-2.5 text-[11.5px]"
          onClick={() =>
            void onCopyPrompt(
              buildOrganizeResultPrompt(sessionId, workspace, isEn),
              tr("已复制「整理阶段结果」指令", "Milestone summary prompt copied"),
            )
          }
        >
          <Sparkles className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
          <span>{tr("复制整理阶段解读指令", "Copy Summarize Milestone Prompt")}</span>
        </button>
      </div>

      <ScanControlsBar
        hasWorkspace={Boolean(workspace)}
        taskDir={taskDir}
        scanScopeLabel={scanScopeLabel}
        scannedScopeDirs={scannedScopeDirs}
        availableSubDirs={availableSubDirs}
        hasScannedAssets={hasScannedAssets}
        busyScan={busyScan}
        busyClearScanned={busyClearScanned}
        lastScanSummary={lastScanSummary}
        onScanWorkspace={onScanWorkspace}
        onClearScannedAssets={onClearScannedAssets}
      />

      {/* Global Stale Banner */}
      {staleResults.length > 0 && (
        <section
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3"
          style={{
            backgroundColor: "var(--danger-soft)",
            borderColor: "var(--danger-border)",
          }}
        >
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold" style={{ color: "var(--danger)" }}>
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>
                {tr(
                  "有 {count} 项下游结果因上游决策调整已过期",
                  "{count} downstream result(s) marked stale after upstream decision changes",
                  { count: staleResults.length },
                )}
              </span>
            </div>
            <p className="mt-0.5 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              {staleResults.map((r) => `${r.id} (${r.title})`).join(" · ")}
            </p>
          </div>
          <button
            type="button"
            className="orion-btn-danger h-8 px-3 text-[12px]"
            onClick={() =>
              void onCopyPrompt(
                buildUpdateAllStalePrompt(sessionId, staleResults, isEn),
                tr("已复制全部过期结果重算指令", "Copied recompute-all-stale prompt"),
              )
            }
          >
            <Copy className="h-3.5 w-3.5" />
            <span>{tr("复制按 DAG 重算指令", "Copy Recompute All Stale")}</span>
          </button>
        </section>
      )}

      {/* Milestones */}
      {results.length === 0 ? (
        <div className="orion-card">
          <EmptyState
            compact
            icon={<CheckCircle2 className="h-5 w-5" />}
            title={tr("暂无阶段解读里程碑", "No milestone cards published yet")}
            description={tr(
              "完成一阶段生信分析后，让 AI 调用 omicwork_publish_milestone 生成 4 段白话总结并挂载图表与汇总表。",
              "Ask your AI harness to call omicwork_publish_milestone after completing an analysis step.",
            )}
          />
        </div>
      ) : (
        <div className="space-y-3.5">
          {results.map((r) => (
            <MilestoneCard
              key={r.id}
              sessionId={sessionId}
              result={r}
              decisions={decisions}
              results={results}
              isFocused={focusId === r.id}
              onJumpToDecision={onJumpToDecision}
              onJumpToResult={onJumpToResult}
              onPreviewFile={onPreviewFile}
              onOpenPath={onOpenPath}
              onCopyPrompt={onCopyPrompt}
            />
          ))}
        </div>
      )}

      {/* Figures & Output Files Gallery */}
      <div className="space-y-2.5 pt-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[13.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
            {tr("图表与结果文件", "Figures & Output Files")}
          </h3>
          <Badge variant="default" size="xs" className="tabular-nums">
            {figureAssets.length}
          </Badge>
        </div>

        {figureAssets.length === 0 ? (
          <div className="orion-card">
            <EmptyState
              compact
              icon={<ImageIcon className="h-5 w-5" />}
              title={tr("暂无图表或输出文件", "No figures or output files")}
              description={tr(
                "点击上方「扫描工作区」或发布里程碑后，PNG/PDF/SVG 图表和结果表会在此以画廊方式展示。",
                "Scan the workspace or publish milestones to view figures and output tables here.",
              )}
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {figureAssets.map((asset, idx) => (
              <FigureGalleryTile
                key={asset.id}
                sessionId={sessionId}
                asset={asset}
                autoLoadThumb={idx < 12}
                onPreviewFile={onPreviewFile}
                onOpenPath={onOpenPath}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
