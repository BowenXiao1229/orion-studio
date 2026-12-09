import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BookmarkPlus,
  Check,
  ClipboardPaste,
  Compass,
  ExternalLink,
  FileClock,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Link2,
  Loader2,
  Package,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
  ZoomIn,
} from "lucide-react";
import type {
  Expense,
  ExpenseInput,
  ExpenseProductMetaResult,
  LabLog,
  LabSop,
  NavTab,
  ResearchTopic,
} from "../../types/orion";
import {
  expenseFetchProductMeta,
  expenseSaveDeliveryNote,
  expenseSaveImage,
  expenseUpsert,
  isTauriRuntime,
  openExternalUrl,
  openPath,
  pickFile,
} from "../../lib/tauri";
import { Badge, cn, getErrorMessage, todayIsoDate } from "../SharedUi";
import { SpringModal } from "../Motion";
import { useI18n } from "../I18nContext";
import { useToast } from "../ToastContext";
import {
  EXPENSE_CATEGORIES,
  EXPENSE_CURRENCIES,
  EXPENSE_STATUSES,
  formatMoney,
  getDeliveryNoteFileKind,
  getFilenameFromPath,
  normalizeHttpUrl,
  resolveDeliveryNoteImageSrc,
  resolveExpenseImageSrc,
  roundMoney,
} from "./accountingMeta";
import {
  type ExpenseDraftFields,
  type ExpenseFormState,
  type StashedExpenseDraft,
  buildExpenseFormFromDraft,
  clearExpenseDraft,
  createCleanExpenseForm,
  extractDraftFields,
  hasMeaningfulDraftContent,
  isExpenseFormDirty,
  loadExpenseDraft,
  saveExpenseDraft,
} from "./expenseDraft";
import { registerNavigationGuard } from "./navigationGuard";

export interface ExpenseFormModalProps {
  open: boolean;
  editingExpense: Expense | null;
  duplicateFrom?: Expense | null;
  defaultResearchLine?: string;
  topics: ResearchTopic[];
  sops: LabSop[];
  logs: LabLog[];
  onClose: () => void;
  onSaved: (saved: Expense) => void;
  onDraftChanged?: () => void;
}

type PendingExitPrompt =
  | { kind: "dismiss" }
  | { kind: "navigate"; targetTab: NavTab; resolve: (allowed: boolean) => void };

function buildInitialForm(
  editing: Expense | null,
  duplicateFrom: Expense | null | undefined,
  defaultResearchLine: string | undefined,
): ExpenseFormState {
  const src = editing ?? duplicateFrom ?? null;
  if (src) {
    const expectedTotal = roundMoney((src.unitPrice || 0) * (src.quantity || 0));
    const isManual = Math.abs(roundMoney(src.totalAmount || 0) - expectedTotal) > 0.01;
    return {
      id: editing ? editing.id : null,
      itemName: src.itemName || "",
      researchLine: src.researchLine || "",
      category: src.category || "reagent",
      vendor: src.vendor || "",
      catalogNo: src.catalogNo || "",
      spec: src.spec || "",
      experimentPurpose: src.experimentPurpose || "",
      linkedSopId: src.linkedSopId || "",
      linkedLogId: src.linkedLogId || "",
      productUrl: src.productUrl || "",
      imagePath: src.imagePath || "",
      imageSourceUrl: src.imageSourceUrl || "",
      deliveryNotePath: editing ? src.deliveryNotePath || "" : "",
      unitPriceStr: Number.isFinite(src.unitPrice) ? String(src.unitPrice) : "0",
      quantityStr: Number.isFinite(src.quantity) ? String(src.quantity) : "1",
      totalAmountStr: Number.isFinite(src.totalAmount) ? src.totalAmount.toFixed(2) : "0.00",
      manualTotalOverride: isManual,
      currency: src.currency || "CNY",
      purchaseDate: editing ? src.purchaseDate || todayIsoDate() : todayIsoDate(),
      status: editing ? src.status || "purchased" : "planned",
      invoiceNo: editing ? src.invoiceNo || "" : "",
      notes: src.notes || "",
    };
  }

  return createCleanExpenseForm(defaultResearchLine, todayIsoDate());
}

function parseNonNegNumber(raw: string, fallback = 0): number {
  const cleaned = raw.trim().replace(/,/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function readBlobAsDataUri(blob: Blob, fallbackMime?: string): Promise<string> {
  const sourceBlob = !blob.type && fallbackMime ? new Blob([blob], { type: fallbackMime }) : blob;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to read clipboard data"));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read clipboard data"));
    reader.readAsDataURL(sourceBlob);
  });
}

export function ExpenseFormModal({
  open,
  editingExpense,
  duplicateFrom,
  defaultResearchLine,
  topics,
  sops,
  logs,
  onClose,
  onSaved,
  onDraftChanged,
}: ExpenseFormModalProps) {
  const { tr, isEn, fmtDateTime, fmtRelative } = useI18n();
  const toast = useToast();

  const isCreateMode = !editingExpense;
  const isFreshCreateMode = !editingExpense && !duplicateFrom;

  const [form, setForm] = useState<ExpenseFormState>(() =>
    buildInitialForm(editingExpense, duplicateFrom, defaultResearchLine),
  );
  const [baselineFields, setBaselineFields] = useState<ExpenseDraftFields>(() =>
    extractDraftFields(buildInitialForm(editingExpense, duplicateFrom, defaultResearchLine)),
  );
  const [restoredDraft, setRestoredDraft] = useState<StashedExpenseDraft | null>(null);
  const [exitPrompt, setExitPrompt] = useState<PendingExitPrompt | null>(null);
  const [saving, setSaving] = useState(false);

  // URL metadata & image scraping state
  const [fetchingMeta, setFetchingMeta] = useState(false);
  const [savingImage, setSavingImage] = useState(false);
  const [savingDeliveryNote, setSavingDeliveryNote] = useState(false);
  const [metaResult, setMetaResult] = useState<ExpenseProductMetaResult | null>(null);
  const [metaNotice, setMetaNotice] = useState<{
    tone: "info" | "success" | "warning" | "error";
    text: string;
  } | null>(null);
  const [candidateImages, setCandidateImages] = useState<string[]>([]);
  const [imageLoadError, setImageLoadError] = useState(false);
  const [deliveryNoteLoadError, setDeliveryNoteLoadError] = useState(false);
  const [deliveryNoteZoneFocused, setDeliveryNoteZoneFocused] = useState(false);

  const formRef = useRef(form);
  formRef.current = form;
  const defaultResearchLineRef = useRef(defaultResearchLine);
  defaultResearchLineRef.current = defaultResearchLine;
  const restoredDraftRef = useRef(restoredDraft);
  restoredDraftRef.current = restoredDraft;
  const exitPromptRef = useRef(exitPrompt);
  exitPromptRef.current = exitPrompt;
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const isCreateModeRef = useRef(isCreateMode);
  isCreateModeRef.current = isCreateMode;

  // Monotonic session token prevents stale async meta/image responses from mutating a closed or switched modal
  const modalSessionRef = useRef(0);
  const deliveryNoteZoneRef = useRef<HTMLDivElement | null>(null);

  const isDirty = useMemo(
    () => open && isCreateMode && isExpenseFormDirty(extractDraftFields(form), baselineFields),
    [open, isCreateMode, form, baselineFields],
  );
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    modalSessionRef.current += 1;
    if (!open) {
      const pending = exitPromptRef.current;
      if (pending?.kind === "navigate") {
        pending.resolve(false);
      }
      setExitPrompt(null);
      setRestoredDraft(null);
      return;
    }

    const today = todayIsoDate();
    if (!editingExpense && !duplicateFrom) {
      const stashed = loadExpenseDraft(undefined, today);
      if (stashed) {
        const restored = buildExpenseFormFromDraft(stashed, today);
        setForm(restored);
        setBaselineFields(extractDraftFields(restored));
        setRestoredDraft(stashed);
      } else {
        const clean = createCleanExpenseForm(defaultResearchLineRef.current, today);
        setForm(clean);
        setBaselineFields(extractDraftFields(clean));
        setRestoredDraft(null);
      }
    } else {
      const initial = buildInitialForm(editingExpense, duplicateFrom, defaultResearchLineRef.current);
      setForm(initial);
      setBaselineFields(extractDraftFields(initial));
      setRestoredDraft(null);
    }

    setExitPrompt(null);
    setMetaResult(null);
    setMetaNotice(null);
    setCandidateImages([]);
    setImageLoadError(false);
    setDeliveryNoteLoadError(false);
    setDeliveryNoteZoneFocused(false);
    setFetchingMeta(false);
    setSavingImage(false);
    setSavingDeliveryNote(false);
  }, [open, editingExpense, duplicateFrom]);

  // Clean up any pending navigation promise if unmounted unexpectedly
  useEffect(() => {
    return () => {
      const pending = exitPromptRef.current;
      if (pending?.kind === "navigate") {
        pending.resolve(false);
      }
    };
  }, []);

  // Intercept sidebar/Layout/programmatic navigation while New Expense form is open and dirty
  useEffect(() => {
    if (!open || !isCreateMode) return;
    return registerNavigationGuard((target, currentTab) => {
      if (target.tab === currentTab && target.ctx === undefined) return true;
      if (savingRef.current) return false;
      if (!isDirtyRef.current) return true;
      return new Promise<boolean>((resolve) => {
        const prev = exitPromptRef.current;
        if (prev?.kind === "navigate") {
          prev.resolve(false);
        }
        setExitPrompt({
          kind: "navigate",
          targetTab: target.tab,
          resolve,
        });
      });
    });
  }, [open, isCreateMode]);

  // Warn before accidental browser refresh/close while New Expense form has unsaved changes
  useEffect(() => {
    if (!open || !isCreateMode || !isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [open, isCreateMode, isDirty]);

  const previewSrc = useMemo(
    () =>
      resolveExpenseImageSrc({
        imagePath: form.imagePath,
        imageSourceUrl: form.imageSourceUrl,
      }),
    [form.imagePath, form.imageSourceUrl],
  );

  const deliveryNoteKind = useMemo(
    () => getDeliveryNoteFileKind(form.deliveryNotePath),
    [form.deliveryNotePath],
  );
  const deliveryNotePreviewSrc = useMemo(
    () => resolveDeliveryNoteImageSrc(form.deliveryNotePath),
    [form.deliveryNotePath],
  );
  const deliveryNoteFilename = useMemo(
    () => getFilenameFromPath(form.deliveryNotePath),
    [form.deliveryNotePath],
  );

  useEffect(() => {
    setImageLoadError(false);
  }, [previewSrc]);

  useEffect(() => {
    setDeliveryNoteLoadError(false);
  }, [deliveryNotePreviewSrc]);

  const researchLineOptions = useMemo(() => {
    const activeTopics = topics.filter((t) => t.active);
    const inactiveTopics = topics.filter((t) => !t.active);
    const known = new Set(topics.map((t) => t.name.trim()));
    const current = form.researchLine.trim();
    const extraCustom = current && !known.has(current) ? current : null;
    return { activeTopics, inactiveTopics, extraCustom };
  }, [topics, form.researchLine]);

  const applyMetaSuggestions = useCallback(
    (meta: ExpenseProductMetaResult, overwriteExisting: boolean) => {
      setForm((prev) => {
        const nextItemName =
          overwriteExisting || !prev.itemName.trim()
            ? meta.suggestedName?.trim() || prev.itemName
            : prev.itemName;
        const nextVendor =
          overwriteExisting || !prev.vendor.trim()
            ? meta.suggestedVendor?.trim() || prev.vendor
            : prev.vendor;
        const nextCatalogNo =
          overwriteExisting || !prev.catalogNo.trim()
            ? meta.suggestedCatalogNo?.trim() || prev.catalogNo
            : prev.catalogNo;
        const nextSpec =
          overwriteExisting || !prev.spec.trim()
            ? meta.suggestedSpec?.trim() || prev.spec
            : prev.spec;

        let nextUnitPriceStr = prev.unitPriceStr;
        let nextTotalAmountStr = prev.totalAmountStr;
        if (
          typeof meta.suggestedPrice === "number" &&
          Number.isFinite(meta.suggestedPrice) &&
          meta.suggestedPrice > 0 &&
          (overwriteExisting || !prev.unitPriceStr.trim() || parseNonNegNumber(prev.unitPriceStr) === 0)
        ) {
          nextUnitPriceStr = String(meta.suggestedPrice);
          if (!prev.manualTotalOverride || overwriteExisting) {
            const qty = parseNonNegNumber(prev.quantityStr, 1);
            nextTotalAmountStr = roundMoney(meta.suggestedPrice * qty).toFixed(2);
          }
        }

        const nextCurrency =
          meta.suggestedCurrency?.trim() &&
          (overwriteExisting || !prev.unitPriceStr.trim() || parseNonNegNumber(prev.unitPriceStr) === 0)
            ? meta.suggestedCurrency.trim().toUpperCase()
            : prev.currency;

        const nextImagePath = meta.localImagePath?.trim() || prev.imagePath;
        const nextImageSourceUrl = meta.imageSourceUrl?.trim() || prev.imageSourceUrl;

        return {
          ...prev,
          itemName: nextItemName,
          vendor: nextVendor,
          catalogNo: nextCatalogNo,
          spec: nextSpec,
          unitPriceStr: nextUnitPriceStr,
          totalAmountStr: nextTotalAmountStr,
          currency: nextCurrency,
          imagePath: nextImagePath,
          imageSourceUrl: nextImageSourceUrl,
        };
      });
    },
    [],
  );

  const handleFetchMeta = useCallback(
    async (explicitUrl?: string, silentOnEmpty = false) => {
      const rawUrl = (explicitUrl ?? formRef.current.productUrl).trim();
      const normalized = normalizeHttpUrl(rawUrl);
      if (!normalized) {
        if (!silentOnEmpty) {
          setMetaNotice({
            tone: "warning",
            text: tr("请输入有效的 http(s) 官网链接", "Please enter a valid http(s) product URL"),
          });
        }
        return;
      }
      if (!isTauriRuntime()) {
        setMetaNotice({
          tone: "warning",
          text: tr("官网自动抓取仅在桌面端可用", "Auto-fetching requires the Orion Studio desktop app"),
        });
        return;
      }

      const sessionId = modalSessionRef.current;
      setFetchingMeta(true);
      setMetaNotice({
        tone: "info",
        text: tr("正在解析商品页面与图片...", "Fetching product metadata & image..."),
      });

      try {
        // Always pass expenseId: null while editing so cancelling the modal never mutates DB or deletes existing image
        const res = await expenseFetchProductMeta({
          url: normalized,
          expenseId: null,
        });
        if (modalSessionRef.current !== sessionId) return;
        setMetaResult(res);

        const uniqueCandidates = Array.from(
          new Set(
            [res.imageSourceUrl, ...(res.candidateImages ?? [])]
              .map((u) => u?.trim())
              .filter((u): u is string => Boolean(u && /^https?:\/\//i.test(u))),
          ),
        );
        setCandidateImages(uniqueCandidates);

        if (res.ok || res.localImagePath || res.suggestedName || res.suggestedCatalogNo) {
          applyMetaSuggestions(res, false);
          setMetaNotice({
            tone: res.localImagePath ? "success" : "info",
            text:
              res.message?.trim() ||
              (res.localImagePath
                ? tr("已同步图片与信息", "Synced photo & info")
                : tr("已解析部分信息", "Partial info parsed")),
          });
        } else {
          setMetaNotice({
            tone: "warning",
            text:
              res.message?.trim() ||
              tr(
                "未获取到图片，可粘贴截图或本地上传",
                "No image found; paste (Ctrl+V) or upload locally",
              ),
          });
        }
      } catch (err) {
        if (modalSessionRef.current !== sessionId) return;
        setMetaNotice({
          tone: "error",
          text: getErrorMessage(err),
        });
      } finally {
        if (modalSessionRef.current === sessionId) {
          setFetchingMeta(false);
        }
      }
    },
    [applyMetaSuggestions, tr],
  );

  const handleUrlPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text/plain").trim();
    const normalized = normalizeHttpUrl(pasted);
    if (!normalized) return;
    const sessionId = modalSessionRef.current;
    if (!formRef.current.imagePath && !formRef.current.imageSourceUrl && !fetchingMeta) {
      window.setTimeout(() => {
        if (modalSessionRef.current !== sessionId) return;
        void handleFetchMeta(normalized, true);
      }, 60);
    }
  };

  const persistImageSource = useCallback(
    async (imageSource: string, successText?: string) => {
      if (!isTauriRuntime()) {
        toast.warning(tr("图片保存仅在桌面端可用", "Saving images requires the desktop app"));
        return;
      }
      const sessionId = modalSessionRef.current;
      setSavingImage(true);
      try {
        // Always pass expenseId: null so DB/old image is only replaced atomically on Save (expenseUpsert)
        const res = await expenseSaveImage({
          expenseId: null,
          imageSource,
        });
        if (modalSessionRef.current !== sessionId) return;
        setForm((prev) => ({
          ...prev,
          imagePath: res.imagePath,
          imageSourceUrl: res.imageSourceUrl,
        }));
        setImageLoadError(false);
        if (successText) {
          toast.success(successText);
        }
      } catch (err) {
        if (modalSessionRef.current !== sessionId) return;
        toast.error(getErrorMessage(err), tr("保存商品图片失败", "Failed to save image"));
      } finally {
        if (modalSessionRef.current === sessionId) {
          setSavingImage(false);
        }
      }
    },
    [toast, tr],
  );

  const handleUploadLocalImage = async () => {
    const sessionId = modalSessionRef.current;
    const picked = await pickFile({
      filters: [{ name: tr("图片文件", "Images"), extensions: ["png", "jpg", "jpeg", "webp", "gif"] }],
    });
    if (!picked || modalSessionRef.current !== sessionId) return;
    await persistImageSource(picked, tr("已保存商品图片", "Product image saved"));
  };

  const persistDeliveryNoteSource = useCallback(
    async (source: string, successText?: string) => {
      if (!isTauriRuntime()) {
        toast.warning(tr("送货单保存仅在桌面端可用", "Saving attachments requires the desktop app"));
        return;
      }
      const sessionId = modalSessionRef.current;
      setSavingDeliveryNote(true);
      try {
        // Always pass expenseId: null so cancelling the modal never mutates DB; committed on Save
        const res = await expenseSaveDeliveryNote({
          expenseId: null,
          source,
        });
        if (modalSessionRef.current !== sessionId) return;
        setForm((prev) => ({
          ...prev,
          deliveryNotePath: res.deliveryNotePath,
        }));
        setDeliveryNoteLoadError(false);
        if (successText) {
          toast.success(successText);
        }
      } catch (err) {
        if (modalSessionRef.current !== sessionId) return;
        toast.error(getErrorMessage(err), tr("保存送货单失败", "Failed to save delivery note"));
      } finally {
        if (modalSessionRef.current === sessionId) {
          setSavingDeliveryNote(false);
        }
      }
    },
    [toast, tr],
  );

  const handleUploadDeliveryNote = async () => {
    const sessionId = modalSessionRef.current;
    const picked = await pickFile({
      filters: [
        {
          name: tr("送货单 (图片 / PDF)", "Delivery Note (Image / PDF)"),
          extensions: ["png", "jpg", "jpeg", "webp", "gif", "pdf"],
        },
      ],
    });
    if (!picked || modalSessionRef.current !== sessionId) return;
    await persistDeliveryNoteSource(picked, tr("已上传送货单", "Delivery note uploaded"));
  };

  const handleDeliveryNotePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (savingDeliveryNote) {
      e.preventDefault();
      return;
    }
    const items = e.clipboardData?.items;
    let matchedFile: File | null = null;
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item) continue;
        if (item.type.startsWith("image/") || item.type === "application/pdf") {
          const file = item.getAsFile();
          if (file) {
            matchedFile = file;
            break;
          }
        }
      }
    }
    if (!matchedFile && e.clipboardData?.files && e.clipboardData.files.length > 0) {
      for (let i = 0; i < e.clipboardData.files.length; i += 1) {
        const file = e.clipboardData.files[i];
        if (
          file &&
          (file.type.startsWith("image/") ||
            file.type === "application/pdf" ||
            /\.(png|jpe?g|webp|gif|pdf)$/i.test(file.name))
        ) {
          matchedFile = file;
          break;
        }
      }
    }
    if (!matchedFile) {
      toast.info(tr("剪贴板中无图片或 PDF", "No image or PDF in clipboard"));
      return;
    }
    e.preventDefault();
    const sessionId = modalSessionRef.current;
    const fallbackMime = /\.pdf$/i.test(matchedFile.name)
      ? "application/pdf"
      : /\.png$/i.test(matchedFile.name)
        ? "image/png"
        : /\.jpe?g$/i.test(matchedFile.name)
          ? "image/jpeg"
          : /\.webp$/i.test(matchedFile.name)
            ? "image/webp"
            : /\.gif$/i.test(matchedFile.name)
              ? "image/gif"
              : undefined;
    void readBlobAsDataUri(matchedFile, fallbackMime)
      .then((dataUri) => {
        if (modalSessionRef.current !== sessionId || !dataUri) return;
        return persistDeliveryNoteSource(dataUri, tr("已粘贴送货单", "Delivery note pasted"));
      })
      .catch((err) => {
        if (modalSessionRef.current !== sessionId) return;
        toast.error(getErrorMessage(err), tr("读取剪贴板失败", "Failed to read clipboard"));
      });
  };

  const handlePasteDeliveryNoteButton = async () => {
    if (savingDeliveryNote) return;
    const sessionId = modalSessionRef.current;
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.read === "function"
    ) {
      try {
        const clipItems = await navigator.clipboard.read();
        for (const item of clipItems) {
          const matchedType =
            item.types.find((t) => t.startsWith("image/")) ??
            item.types.find((t) => t === "application/pdf");
          if (!matchedType) continue;
          const blob = await item.getType(matchedType);
          if (modalSessionRef.current !== sessionId) return;
          const dataUri = await readBlobAsDataUri(blob, matchedType);
          if (modalSessionRef.current !== sessionId) return;
          if (dataUri) {
            await persistDeliveryNoteSource(dataUri, tr("已粘贴送货单", "Delivery note pasted"));
            return;
          }
        }
      } catch {
        // Fallback to focusing the dropzone for Ctrl+V paste
      }
    }
    deliveryNoteZoneRef.current?.focus();
    toast.info(tr("请按 Ctrl+V 粘贴送货单图片", "Press Ctrl+V to paste delivery note image"));
  };

  const handleClearDeliveryNote = () => {
    deliveryNoteZoneRef.current?.focus();
    setForm((prev) => ({ ...prev, deliveryNotePath: "" }));
  };

  const handleOpenDeliveryNoteFile = async (revealInFolder = false) => {
    const target = form.deliveryNotePath.trim();
    if (!target) return;
    const ok = await openPath(target, revealInFolder);
    if (!ok) {
      toast.error(tr("无法打开送货单文件", "Failed to open delivery note file"));
    }
  };

  const handleModalPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    // Zero-collision guard: never intercept pastes originating inside the Delivery Note zone
    if (
      deliveryNoteZoneRef.current &&
      ((e.target instanceof Node && deliveryNoteZoneRef.current.contains(e.target)) ||
        (document.activeElement instanceof Node &&
          deliveryNoteZoneRef.current.contains(document.activeElement)))
    ) {
      return;
    }
    const items = e.clipboardData?.items;
    if (!items || items.length === 0) return;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (!file) continue;
        e.preventDefault();
        const sessionId = modalSessionRef.current;
        const reader = new FileReader();
        reader.onload = () => {
          if (modalSessionRef.current !== sessionId) return;
          const dataUri = typeof reader.result === "string" ? reader.result : "";
          if (dataUri) {
            void persistImageSource(
              dataUri,
              tr("已粘贴商品图片", "Pasted product image"),
            );
          }
        };
        reader.readAsDataURL(file);
        return;
      }
    }
  };

  const handlePriceOrQtyChange = (field: "unitPriceStr" | "quantityStr", value: string) => {
    setForm((prev) => {
      const next = { ...prev, [field]: value };
      if (!prev.manualTotalOverride) {
        const p = parseNonNegNumber(next.unitPriceStr, 0);
        const q = parseNonNegNumber(next.quantityStr, 0);
        next.totalAmountStr = roundMoney(p * q).toFixed(2);
      }
      return next;
    });
  };

  const handleTotalChange = (value: string) => {
    setForm((prev) => ({
      ...prev,
      totalAmountStr: value,
      manualTotalOverride: true,
    }));
  };

  const handleResetAutoTotal = () => {
    setForm((prev) => {
      const p = parseNonNegNumber(prev.unitPriceStr, 0);
      const q = parseNonNegNumber(prev.quantityStr, 0);
      return {
        ...prev,
        totalAmountStr: roundMoney(p * q).toFixed(2),
        manualTotalOverride: false,
      };
    });
  };

  const handleSelectSop = (sopId: string) => {
    const sop = sops.find((s) => s.id === sopId);
    setForm((prev) => ({
      ...prev,
      linkedSopId: sopId,
      experimentPurpose:
        !prev.experimentPurpose.trim() && sop ? sop.title : prev.experimentPurpose,
    }));
  };

  const handleSelectLog = (logId: string) => {
    const log = logs.find((l) => l.id === logId);
    setForm((prev) => ({
      ...prev,
      linkedLogId: logId,
      experimentPurpose:
        !prev.experimentPurpose.trim() && log ? log.title : prev.experimentPurpose,
      researchLine:
        !prev.researchLine.trim() && log?.researchLine?.trim()
          ? log.researchLine.trim()
          : prev.researchLine,
    }));
  };

  const hasOverwritableSuggestions = useMemo(() => {
    if (!metaResult) return false;
    return Boolean(
      (metaResult.suggestedName && metaResult.suggestedName.trim() !== form.itemName.trim()) ||
        (metaResult.suggestedVendor && metaResult.suggestedVendor.trim() !== form.vendor.trim()) ||
        (metaResult.suggestedCatalogNo &&
          metaResult.suggestedCatalogNo.trim() !== form.catalogNo.trim()) ||
        (metaResult.suggestedSpec && metaResult.suggestedSpec.trim() !== form.spec.trim()),
    );
  }, [metaResult, form.itemName, form.vendor, form.catalogNo, form.spec]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = form.itemName.trim();
    if (!cleanName) {
      toast.warning(tr("请输入品名", "Please enter an item name"));
      return;
    }

    const unitPrice = roundMoney(parseNonNegNumber(form.unitPriceStr, 0));
    const quantity = parseNonNegNumber(form.quantityStr, 1);
    const totalAmount = form.manualTotalOverride
      ? roundMoney(parseNonNegNumber(form.totalAmountStr, roundMoney(unitPrice * quantity)))
      : roundMoney(unitPrice * quantity);

    const payload: ExpenseInput = {
      id: form.id,
      itemName: cleanName,
      researchLine: form.researchLine.trim(),
      category: form.category || "reagent",
      vendor: form.vendor.trim(),
      catalogNo: form.catalogNo.trim(),
      spec: form.spec.trim(),
      experimentPurpose: form.experimentPurpose.trim(),
      linkedSopId: form.linkedSopId || null,
      linkedLogId: form.linkedLogId || null,
      productUrl: form.productUrl.trim(),
      imagePath: form.imagePath.trim(),
      imageSourceUrl: form.imageSourceUrl.trim(),
      deliveryNotePath: form.deliveryNotePath.trim(),
      unitPrice,
      quantity,
      totalAmount,
      currency: (form.currency || "CNY").toUpperCase(),
      purchaseDate: form.purchaseDate || todayIsoDate(),
      status: form.status || "purchased",
      invoiceNo: form.invoiceNo.trim(),
      notes: form.notes.trim(),
    };

    setSaving(true);
    try {
      const saved = await expenseUpsert(payload);
      if (!editingExpense && (!duplicateFrom || restoredDraftRef.current)) {
        clearExpenseDraft();
        setRestoredDraft(null);
        onDraftChanged?.();
      }
      toast.success(
        form.id
          ? tr("已更新账目记录", "Expense updated")
          : tr("已新增账目记录", "Expense created"),
      );
      onSaved(saved);
    } catch (err) {
      toast.error(getErrorMessage(err), tr("保存账目失败", "Failed to save expense"));
    } finally {
      setSaving(false);
    }
  };

  const handleExplicitCancel = useCallback(() => {
    if (savingRef.current) return;
    const pending = exitPromptRef.current;
    exitPromptRef.current = null;
    setExitPrompt(null);
    if (pending?.kind === "navigate") {
      pending.resolve(false);
    }
    onClose();
  }, [onClose]);

  const handleRequestDismiss = useCallback(() => {
    if (savingRef.current) return;
    if (isCreateModeRef.current && isDirtyRef.current) {
      if (!exitPromptRef.current) {
        const nextPrompt: PendingExitPrompt = { kind: "dismiss" };
        exitPromptRef.current = nextPrompt;
        setExitPrompt(nextPrompt);
      }
      return;
    }
    onClose();
  }, [onClose]);

  const handleContinueEditing = useCallback(() => {
    const pending = exitPromptRef.current;
    if (!pending) return;
    exitPromptRef.current = null;
    setExitPrompt(null);
    if (pending.kind === "navigate") {
      pending.resolve(false);
    }
  }, []);

  const handleConfirmDiscardAndExit = useCallback(() => {
    const pending = exitPromptRef.current;
    if (!pending) return;
    exitPromptRef.current = null;
    setExitPrompt(null);
    onClose();
    if (pending.kind === "navigate") {
      pending.resolve(true);
    }
  }, [onClose]);

  const handleConfirmStashAndExit = useCallback(() => {
    const pending = exitPromptRef.current;
    if (!pending) return;
    const currentFields = extractDraftFields(formRef.current);
    const updatingExisting = Boolean(restoredDraftRef.current);
    const today = todayIsoDate();

    if (
      updatingExisting &&
      !hasMeaningfulDraftContent(currentFields, defaultResearchLineRef.current, today)
    ) {
      clearExpenseDraft();
      setRestoredDraft(null);
      onDraftChanged?.();
      toast.info(tr("表单内容为空，已清空暂存草稿", "Form is empty; stashed draft cleared"));
      exitPromptRef.current = null;
      setExitPrompt(null);
      onClose();
      if (pending?.kind === "navigate") {
        pending.resolve(true);
      }
      return;
    }

    const result = saveExpenseDraft(formRef.current);
    if (!result.ok) {
      toast.error(
        tr(
          "暂存草稿失败，请检查本地存储空间后重试",
          "Failed to save draft to local storage. Please check available space.",
        ),
      );
      return;
    }

    onDraftChanged?.();
    if (result.strippedOversizedInlineData) {
      toast.warning(
        tr(
          "草稿已暂存（超大内联附件未存入本地缓存）",
          "Draft stashed (oversized inline attachment omitted)",
        ),
      );
    } else if (updatingExisting) {
      toast.success(tr("已更新暂存草稿", "Stashed draft updated"));
    } else {
      toast.success(tr("已暂存新增账目草稿", "New expense draft stashed"));
    }

    exitPromptRef.current = null;
    setExitPrompt(null);
    onClose();
    if (pending?.kind === "navigate") {
      pending.resolve(true);
    }
  }, [onClose, onDraftChanged, toast, tr]);

  const handleClearAndResetDraft = useCallback(() => {
    clearExpenseDraft();
    onDraftChanged?.();
    const clean = createCleanExpenseForm(defaultResearchLineRef.current, todayIsoDate());
    setForm(clean);
    setBaselineFields(extractDraftFields(clean));
    setRestoredDraft(null);
    setMetaResult(null);
    setMetaNotice(null);
    setCandidateImages([]);
    setImageLoadError(false);
    setDeliveryNoteLoadError(false);
    toast.info(tr("已清空暂存草稿并重置表单", "Stashed draft cleared and form reset"));
  }, [onDraftChanged, toast, tr]);

  const computedPreviewAmount = useMemo(
    () =>
      form.manualTotalOverride
        ? parseNonNegNumber(form.totalAmountStr, 0)
        : roundMoney(
            parseNonNegNumber(form.unitPriceStr, 0) * parseNonNegNumber(form.quantityStr, 0),
          ),
    [form.manualTotalOverride, form.totalAmountStr, form.unitPriceStr, form.quantityStr],
  );

  const computedPreviewTotal = useMemo(
    () => formatMoney(computedPreviewAmount, form.currency),
    [computedPreviewAmount, form.currency],
  );

  const hasDraftAttachment = Boolean(
    form.imagePath.trim() || form.imageSourceUrl.trim() || form.deliveryNotePath.trim(),
  );
  const isUpdatingRestoredDraft = Boolean(restoredDraft && isFreshCreateMode);

  const modalTitle = editingExpense
    ? tr("编辑账目", "Edit Expense")
    : duplicateFrom
      ? tr("复制账目", "Duplicate Expense")
      : tr("新增账目", "New Expense");

  const mainModalRoot =
    typeof document !== "undefined" ? document.getElementById("orion-main-modal-root") : null;

  const mainModalContent = (
    <SpringModal
      open={open}
      onClose={handleRequestDismiss}
      closeOnBackdrop={true}
      backdropClassName={
        mainModalRoot
          ? "no-print fixed inset-0 z-[15] pointer-events-auto flex items-center justify-center p-4 orion-modal-backdrop"
          : undefined
      }
      backdropStyle={
        mainModalRoot
          ? { position: "absolute", inset: 0, zIndex: 15 }
          : undefined
      }
      panelClassName={cn(
        "orion-modal-panel flex w-full max-w-4xl flex-col overflow-hidden rounded-2xl",
        mainModalRoot ? "max-h-[min(88vh,calc(100%-1rem))]" : "max-h-[88vh]",
      )}
      panelStyle={{
        backgroundColor: "var(--modal-bg, var(--bg-surface))",
        border: "var(--chrome-border-w, 1px) solid var(--modal-border, var(--border-strong))",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      <div
        className="orion-modal-header flex items-start justify-between gap-4 px-5 py-4"
        style={{
          borderBottom: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <h2
            className="truncate text-[15px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            {modalTitle}
          </h2>
          {isCreateMode && isDirty && (
            <Badge variant="amber" size="xs">
              {tr("未保存", "Unsaved")}
            </Badge>
          )}
        </div>
        <button
          type="button"
          onClick={handleRequestDismiss}
          disabled={saving}
          className="orion-modal-close orion-btn-ghost -mr-1 -mt-1 p-1.5"
          aria-label={tr("关闭窗口", "Close dialog")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4">
        <div onPaste={handleModalPaste}>
          <form id="orion-expense-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {/* Restored Stashed Draft Banner */}
            {isFreshCreateMode && restoredDraft && (
              <div
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3.5 py-2.5"
                style={{
                  backgroundColor: "var(--amber-soft)",
                  borderColor: "var(--amber-border)",
                }}
              >
                <div className="flex min-w-0 items-center gap-2 text-[12px]">
                  <FileClock className="h-4 w-4 shrink-0" style={{ color: "var(--amber)" }} />
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="font-semibold" style={{ color: "var(--text-primary)" }}>
                      {tr("已恢复上次暂存草稿", "Restored previous draft")}
                    </span>
                    <span
                      className="text-[11.5px]"
                      style={{ color: "var(--text-secondary)" }}
                      title={fmtDateTime(restoredDraft.savedAt)}
                    >
                      {tr("暂存于 {time}", "Saved {time}", {
                        time: fmtRelative(restoredDraft.savedAt),
                      })}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleClearAndResetDraft}
                  className="orion-btn-secondary shrink-0 px-2.5 py-1 text-[11.5px]"
                >
                  <RotateCcw className="h-3 w-3" />
                  {tr("清空重填", "Clear & Reset")}
                </button>
              </div>
            )}

            {/* 1. Prominent Official URL Auto-Sync Bar */}
          <div
            className="rounded-xl border p-3.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                className="inline-flex items-center gap-1.5 text-[12px] font-semibold"
                style={{ color: "var(--text-primary)" }}
              >
                <Link2 className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                {tr("商品链接", "Product URL")}
              </label>
              {normalizeHttpUrl(form.productUrl) && (
                <button
                  type="button"
                  onClick={() => {
                    const href = normalizeHttpUrl(form.productUrl);
                    if (href) void openExternalUrl(href);
                  }}
                  className="inline-flex items-center gap-1 text-[11.5px] transition-opacity hover:opacity-80"
                  style={{ color: "var(--accent)" }}
                >
                  <ExternalLink className="h-3 w-3" />
                  {tr("打开页面", "Open URL")}
                </button>
              )}
            </div>

            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="url"
                value={form.productUrl}
                onChange={(e) => setForm({ ...form, productUrl: e.target.value })}
                onPaste={handleUrlPaste}
                placeholder="https://www.thermofisher.com/order/catalog/product/..."
                className="orion-input min-w-0 flex-1 px-3 py-2 text-[13px]"
              />
              <button
                type="button"
                disabled={fetchingMeta || !form.productUrl.trim()}
                onClick={() => void handleFetchMeta()}
                className="orion-btn-primary shrink-0 px-3.5 py-2 text-[12.5px]"
              >
                {fetchingMeta ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {tr("抓取信息", "Fetch Info")}
              </button>
            </div>

            {metaNotice && (
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                <span
                  style={{
                    color:
                      metaNotice.tone === "success"
                        ? "var(--emerald)"
                        : metaNotice.tone === "error"
                          ? "var(--danger)"
                          : metaNotice.tone === "warning"
                            ? "var(--amber)"
                            : "var(--text-secondary)",
                  }}
                >
                  {metaNotice.text}
                </span>
                {hasOverwritableSuggestions && metaResult && (
                  <button
                    type="button"
                    onClick={() => {
                      applyMetaSuggestions(metaResult, true);
                      toast.info(tr("已用抓取结果更新商品字段", "Updated fields with fetched metadata"));
                    }}
                    className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                    style={{
                      borderColor: "var(--accent-border)",
                      color: "var(--accent)",
                    }}
                  >
                    <Wand2 className="h-3 w-3" />
                    {tr("覆盖填入抓取建议", "Overwrite with fetched info")}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 2. Product Image Studio */}
          <div
            className="flex flex-col gap-3.5 rounded-xl border p-3.5 sm:flex-row sm:items-center"
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div
              className="relative flex h-[92px] w-[92px] shrink-0 items-center justify-center overflow-hidden rounded-xl border"
              style={{
                backgroundColor: "var(--bg-elevated)",
                borderColor: "var(--border-subtle)",
              }}
            >
              {previewSrc && !imageLoadError ? (
                <img
                  src={previewSrc}
                  alt={form.itemName || tr("商品图片", "Product photo")}
                  onError={() => setImageLoadError(true)}
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex flex-col items-center gap-1 text-center" style={{ color: "var(--text-muted)" }}>
                  <Package className="h-6 w-6 opacity-60" />
                  <span className="text-[10px]">{tr("暂无图片", "No Photo")}</span>
                </div>
              )}
              {(savingImage || fetchingMeta) && (
                <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                  <Loader2 className="h-5 w-5 animate-spin text-white" />
                </div>
              )}
            </div>

            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("商品缩略图", "Product Image")}
                </span>
                <Badge variant="muted" size="xs">
                  {tr("Ctrl+V 粘贴", "Ctrl+V paste")}
                </Badge>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={savingImage}
                  onClick={() => void handleUploadLocalImage()}
                  className="orion-btn-secondary px-2.5 py-1.5 text-[12px]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {tr("本地上传图片", "Upload Local Image")}
                </button>
                {(form.imagePath || form.imageSourceUrl) && (
                  <button
                    type="button"
                    disabled={savingImage}
                    onClick={() =>
                      setForm((prev) => ({
                        ...prev,
                        imagePath: "",
                        imageSourceUrl: "",
                      }))
                    }
                    className="orion-btn-ghost px-2.5 py-1.5 text-[12px] hover:text-[var(--danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {tr("清除图片", "Clear")}
                  </button>
                )}
              </div>

              {/* Candidate Images Strip from URL Scraper */}
              {candidateImages.length > 0 && (
                <div className="space-y-1 pt-1">
                  <div
                    className="flex items-center gap-1 text-[11px]"
                    style={{ color: "var(--text-muted)" }}
                  >
                    <ImageIcon className="h-3 w-3" />
                    {tr("候选图片", "Candidates")}
                  </div>
                  <div className="flex items-center gap-2 overflow-x-auto pb-1">
                    {candidateImages.slice(0, 8).map((imgUrl) => {
                      const selected = form.imageSourceUrl.trim() === imgUrl;
                      return (
                        <button
                          key={imgUrl}
                          type="button"
                          disabled={savingImage}
                          onClick={() =>
                            void persistImageSource(
                              imgUrl,
                              tr("已切换商品图片", "Selected product image"),
                            )
                          }
                          title={imgUrl}
                          className={cn(
                            "relative h-11 w-11 shrink-0 overflow-hidden rounded-lg border transition-transform hover:scale-105",
                            selected ? "ring-2 ring-[var(--accent)]" : "",
                          )}
                          style={{
                            borderColor: selected ? "var(--accent)" : "var(--border-subtle)",
                            backgroundColor: "var(--bg-elevated)",
                          }}
                        >
                          <img src={imgUrl} alt="" className="h-full w-full object-cover" />
                          {selected && (
                            <span
                              className="absolute right-0.5 bottom-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full text-white"
                              style={{ backgroundColor: "var(--accent)" }}
                            >
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 3. Core Item Identity */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("品名 *", "Item Name *")}
              </label>
              <input
                type="text"
                required
                autoFocus
                value={form.itemName}
                onChange={(e) => setForm({ ...form, itemName: e.target.value })}
                placeholder={tr(
                  "例如：DMEM 高糖培养基 / Taq DNA Polymerase",
                  "e.g., DMEM High Glucose Medium / Taq DNA Polymerase",
                )}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("货号 (Cat.# / SKU)", "Catalog No.")}
              </label>
              <input
                type="text"
                value={form.catalogNo}
                onChange={(e) => setForm({ ...form, catalogNo: e.target.value })}
                placeholder={tr("例如：11965-092", "e.g., 11965-092")}
                className="orion-input w-full px-3 py-1.5 font-mono text-[12.5px]"
              />
            </div>
          </div>

          {/* 4. Research Line & Category */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label
                  className="text-[11.5px] font-medium"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("所属研究线", "Research Line")}
                </label>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event("orion:open-research-lines"))}
                  className="inline-flex items-center gap-1 text-[11px] font-medium transition-opacity hover:opacity-80"
                  style={{ color: "var(--accent)" }}
                >
                  <Compass className="h-3 w-3" />
                  {tr("+ 管理研究线", "+ Manage Lines")}
                </button>
              </div>
              <select
                value={form.researchLine}
                onChange={(e) => setForm({ ...form, researchLine: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              >
                <option value="">{tr("未归类", "Unassigned")}</option>
                {researchLineOptions.activeTopics.map((topic) => (
                  <option key={topic.id} value={topic.name}>
                    {topic.name}
                  </option>
                ))}
                {researchLineOptions.inactiveTopics.length > 0 && (
                  <optgroup label={tr("已暂停研究线", "Paused Research Lines")}>
                    {researchLineOptions.inactiveTopics.map((topic) => (
                      <option key={topic.id} value={topic.name}>
                        {topic.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {researchLineOptions.extraCustom && (
                  <option value={researchLineOptions.extraCustom}>
                    {researchLineOptions.extraCustom} ({tr("历史标签", "Legacy")})
                  </option>
                )}
              </select>
            </div>

            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("支出分类", "Category")}
              </label>
              <select
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              >
                {EXPENSE_CATEGORIES.map((c) => (
                  <option key={c.value} value={c.value}>
                    {isEn ? c.en : c.zh}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 5. Vendor & Spec */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("品牌 / 供应商", "Brand / Vendor")}
              </label>
              <input
                type="text"
                value={form.vendor}
                onChange={(e) => setForm({ ...form, vendor: e.target.value })}
                placeholder={tr("例如：Thermo Fisher / Abcam / Sigma", "e.g., Thermo Fisher / Abcam / Bio-Rad")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("规格包装", "Specification / Pack Size")}
              </label>
              <input
                type="text"
                value={form.spec}
                onChange={(e) => setForm({ ...form, spec: e.target.value })}
                placeholder={tr("例如：500 mL / 100 μL / 100 rxns", "e.g., 500 mL / 100 μL / 100 rxns")}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>
          </div>

          {/* 6. Experiment Purpose & Optional SOP / Lab Log Link */}
          <div className="space-y-2.5">
            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("实验用途", "Purpose")}
              </label>
              <input
                type="text"
                value={form.experimentPurpose}
                onChange={(e) => setForm({ ...form, experimentPurpose: e.target.value })}
                placeholder={tr(
                  "例如：细胞传代培养 / Western Blot 蛋白检测 / qPCR 扩增",
                  "e.g., Cell culture / Western Blot assay / qPCR amplification",
                )}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {tr("关联 SOP（可选）", "Linked SOP (optional)")}
                </label>
                <select
                  value={form.linkedSopId}
                  onChange={(e) => handleSelectSop(e.target.value)}
                  className="orion-input w-full px-2.5 py-1.5 text-[12.5px]"
                >
                  <option value="">{tr("不关联 SOP", "No linked SOP")}</option>
                  {sops.map((sop) => (
                    <option key={sop.id} value={sop.id}>
                      [{sop.category === "wet" ? tr("湿", "Wet") : tr("干", "Dry")}] {sop.title}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-muted)" }}
                >
                  {tr("关联实验记录（可选）", "Linked Lab Log (optional)")}
                </label>
                <select
                  value={form.linkedLogId}
                  onChange={(e) => handleSelectLog(e.target.value)}
                  className="orion-input w-full px-2.5 py-1.5 text-[12.5px]"
                >
                  <option value="">{tr("不关联实验记录", "No linked lab log")}</option>
                  {logs.slice(0, 80).map((log) => (
                    <option key={log.id} value={log.id}>
                      {log.date} · {log.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* 7. Pricing Block */}
          <div
            className="rounded-xl border p-3.5"
            style={{
              backgroundColor: "var(--bg-elevated)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold" style={{ color: "var(--text-primary)" }}>
                {tr("金额与数量", "Pricing & Quantity")}
              </span>
              {form.manualTotalOverride ? (
                <button
                  type="button"
                  onClick={handleResetAutoTotal}
                  className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderColor: "var(--amber-border)",
                    backgroundColor: "var(--amber-soft)",
                    color: "var(--amber)",
                  }}
                >
                  <RefreshCw className="h-3 w-3" />
                  {tr("已手动改价 · 恢复自动计算", "Manual total · Auto-calc")}
                </button>
              ) : (
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  {tr("单价 × 数量", "Unit × Qty")}
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("币种", "Currency")}
                </label>
                <select
                  value={form.currency}
                  onChange={(e) => setForm({ ...form, currency: e.target.value })}
                  className="orion-input w-full px-2.5 py-1.5 text-[12.5px]"
                >
                  {EXPENSE_CURRENCIES.map((cur) => (
                    <option key={cur.code} value={cur.code}>
                      {isEn ? cur.en : cur.zh}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("单价", "Unit Price")}
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={form.unitPriceStr}
                  onChange={(e) => handlePriceOrQtyChange("unitPriceStr", e.target.value)}
                  placeholder="0.00"
                  className="orion-input w-full px-2.5 py-1.5 text-right tabular-nums text-[13px]"
                />
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("数量", "Quantity")}
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={form.quantityStr}
                  onChange={(e) => handlePriceOrQtyChange("quantityStr", e.target.value)}
                  placeholder="1"
                  className="orion-input w-full px-2.5 py-1.5 text-right tabular-nums text-[13px]"
                />
              </div>

              <div>
                <label
                  className="mb-1 block text-[11px]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {tr("总金额", "Total Amount")}
                </label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={form.totalAmountStr}
                  onChange={(e) => handleTotalChange(e.target.value)}
                  placeholder="0.00"
                  className="orion-input w-full px-2.5 py-1.5 text-right font-semibold tabular-nums text-[13px]"
                />
              </div>
            </div>
          </div>

          {/* 8. Date, Status, Invoice */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("采购日期", "Purchase Date")}
              </label>
              <input
                type="date"
                value={form.purchaseDate}
                onChange={(e) => setForm({ ...form, purchaseDate: e.target.value })}
                className="orion-input w-full px-3 py-1.5 tabular-nums text-[13px]"
              />
            </div>

            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("采购 / 报销状态", "Status")}
              </label>
              <select
                value={form.status}
                onChange={(e) => setForm({ ...form, status: e.target.value })}
                className="orion-input w-full px-3 py-1.5 text-[13px]"
              >
                {EXPENSE_STATUSES.map((st) => (
                  <option key={st.value} value={st.value}>
                    {isEn ? st.en : st.zh}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                className="mb-1 block text-[11.5px] font-medium"
                style={{ color: "var(--text-secondary)" }}
              >
                {tr("发票 / 订单号", "Invoice / Order No.")}
              </label>
              <input
                type="text"
                value={form.invoiceNo}
                onChange={(e) => setForm({ ...form, invoiceNo: e.target.value })}
                placeholder={tr("例如：PO-20260401 / 发票号", "e.g., PO-20260401 / Invoice #")}
                className="orion-input w-full px-3 py-1.5 font-mono text-[12.5px]"
              />
            </div>
          </div>

          {/* 9. Delivery Note Attachment */}
          <div
            ref={deliveryNoteZoneRef}
            tabIndex={0}
            onPaste={handleDeliveryNotePaste}
            onFocus={() => setDeliveryNoteZoneFocused(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDeliveryNoteZoneFocused(false);
              }
            }}
            className={cn(
              "relative rounded-xl border p-3.5 outline-none transition-colors",
              !form.deliveryNotePath.trim() && !deliveryNoteZoneFocused && "border-dashed",
            )}
            style={{
              backgroundColor: "var(--bg-surface)",
              borderColor: deliveryNoteZoneFocused ? "var(--accent)" : "var(--border-subtle)",
              boxShadow: deliveryNoteZoneFocused ? "0 0 0 2px var(--accent-soft)" : undefined,
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Paperclip className="h-3.5 w-3.5" style={{ color: "var(--accent)" }} />
                <span className="text-[12.5px] font-semibold" style={{ color: "var(--text-primary)" }}>
                  {tr("送货单", "Delivery Note")}
                </span>
                <Badge variant="muted" size="xs">
                  {tr("Ctrl+V 粘贴", "Ctrl+V paste")}
                </Badge>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={savingDeliveryNote}
                  onClick={() => void handlePasteDeliveryNoteButton()}
                  className="orion-btn-secondary px-2.5 py-1 text-[12px]"
                >
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  {tr("粘贴送货单", "Paste")}
                </button>
                <button
                  type="button"
                  disabled={savingDeliveryNote}
                  onClick={() => void handleUploadDeliveryNote()}
                  className="orion-btn-secondary px-2.5 py-1 text-[12px]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  {tr("上传图片/PDF", "Upload Image/PDF")}
                </button>
              </div>
            </div>

            {form.deliveryNotePath.trim() ? (
              deliveryNoteKind === "image" ? (
                <div
                  className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border p-2.5"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => void handleOpenDeliveryNoteFile(false)}
                    title={tr("打开送货单原图", "Open delivery note image")}
                    className="group/dn relative flex h-14 w-14 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-lg border"
                    style={{
                      backgroundColor: "var(--bg-surface)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    {deliveryNotePreviewSrc && !deliveryNoteLoadError ? (
                      <>
                        <img
                          src={deliveryNotePreviewSrc}
                          alt={tr("送货单", "Delivery Note")}
                          onError={() => setDeliveryNoteLoadError(true)}
                          className="h-full w-full object-cover"
                        />
                        <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/40 opacity-0 transition-opacity group-hover/dn:opacity-100">
                          <ZoomIn className="h-3.5 w-3.5 text-white" />
                        </span>
                      </>
                    ) : (
                      <ImageIcon className="h-5 w-5 opacity-60" style={{ color: "var(--text-muted)" }} />
                    )}
                  </button>

                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate font-mono text-[12px] font-medium"
                      style={{ color: "var(--text-primary)" }}
                      title={form.deliveryNotePath}
                    >
                      {deliveryNoteFilename || tr("送货单图片", "Delivery Note Image")}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleOpenDeliveryNoteFile(false)}
                        className="orion-btn-secondary px-2 py-0.5 text-[11.5px]"
                      >
                        <ExternalLink className="h-3 w-3" />
                        {tr("打开", "Open")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleOpenDeliveryNoteFile(true)}
                        className="orion-btn-ghost px-2 py-0.5 text-[11.5px]"
                      >
                        <FolderOpen className="h-3 w-3" />
                        {tr("打开目录", "Open Folder")}
                      </button>
                      <button
                        type="button"
                        disabled={savingDeliveryNote}
                        onClick={handleClearDeliveryNote}
                        className="orion-btn-ghost px-2 py-0.5 text-[11.5px] hover:text-[var(--danger)]"
                      >
                        <Trash2 className="h-3 w-3" />
                        {tr("清除", "Clear")}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  className="mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-lg border px-3 py-2.5"
                  style={{
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border"
                      style={{
                        backgroundColor: "var(--accent-soft)",
                        borderColor: "var(--accent-border)",
                        color: "var(--accent)",
                      }}
                    >
                      <FileText className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div
                        className="truncate font-mono text-[12px] font-medium"
                        style={{ color: "var(--text-primary)" }}
                        title={form.deliveryNotePath}
                      >
                        {deliveryNoteFilename || tr("送货单.pdf", "delivery-note.pdf")}
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {deliveryNoteKind === "pdf" ? "PDF" : tr("附件", "Attachment")}
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void handleOpenDeliveryNoteFile(false)}
                      className="orion-btn-secondary px-2 py-1 text-[11.5px]"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {deliveryNoteKind === "pdf"
                        ? tr("打开 PDF", "Open PDF")
                        : tr("打开", "Open")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleOpenDeliveryNoteFile(true)}
                      className="orion-btn-ghost px-2 py-1 text-[11.5px]"
                    >
                      <FolderOpen className="h-3 w-3" />
                      {tr("打开目录", "Open Folder")}
                    </button>
                    <button
                      type="button"
                      disabled={savingDeliveryNote}
                      onClick={handleClearDeliveryNote}
                      className="orion-btn-ghost px-2 py-1 text-[11.5px] hover:text-[var(--danger)]"
                    >
                      <Trash2 className="h-3 w-3" />
                      {tr("清除", "Clear")}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div
                className="mt-2.5 flex items-center gap-2 rounded-lg px-2.5 py-2 text-[11.5px]"
                style={{
                  backgroundColor: "var(--bg-elevated)",
                  color: "var(--text-muted)",
                }}
              >
                <FileText className="h-3.5 w-3.5 shrink-0 opacity-70" />
                <span>
                  {tr(
                    "点击此区后按 Ctrl+V 粘贴送货单截图，或上传图片 / PDF",
                    "Click here and press Ctrl+V to paste a screenshot, or upload an image / PDF",
                  )}
                </span>
              </div>
            )}

            {savingDeliveryNote && (
              <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/45">
                <Loader2 className="h-5 w-5 animate-spin text-white" />
              </div>
            )}
          </div>

          {/* 10. Notes */}
          <div>
            <label
              className="mb-1 block text-[11.5px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              {tr("备注", "Notes")}
            </label>
            <textarea
              rows={2}
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              placeholder={tr(
                "保存条件（如 -20°C）、批号、报销说明或到货情况...",
                "Storage conditions (e.g., -20°C), lot number, reimbursement notes...",
              )}
              className="orion-input w-full resize-none px-3 py-2 text-[12.5px]"
            />
          </div>
        </form>
        </div>
      </div>

      <div
        className="orion-modal-footer flex items-center justify-end gap-2 px-5 py-3.5"
        style={{
          borderTop: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
          backgroundColor: "var(--modal-footer-bg, var(--bg-elevated))",
        }}
      >
        <div className="flex w-full items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-[12px]" style={{ color: "var(--text-secondary)" }}>
            <span>{tr("本笔小计", "Subtotal")}:</span>
            <span
              className="tabular-nums text-[14px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {computedPreviewTotal}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExplicitCancel}
              disabled={saving}
              className="orion-btn-secondary px-3.5 py-1.5 text-[13px]"
            >
              {tr("取消", "Cancel")}
            </button>
            <button
              type="submit"
              form="orion-expense-form"
              disabled={saving || !form.itemName.trim()}
              className="orion-btn-primary px-4 py-1.5 text-[13px]"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {form.id ? tr("保存修改", "Save Changes") : tr("保存账目", "Create Expense")}
            </button>
          </div>
        </div>
      </div>
    </SpringModal>
  );

  const exitConfirmDialog = (
    <SpringModal
      open={Boolean(exitPrompt)}
      onClose={handleContinueEditing}
      closeOnBackdrop={true}
      closeOnEscape={true}
      backdropClassName="no-print fixed inset-0 z-[60] flex items-center justify-center p-4 orion-modal-backdrop"
      panelClassName="orion-modal-panel flex max-h-[88vh] w-full max-w-[500px] flex-col overflow-hidden rounded-2xl"
      panelStyle={{
        backgroundColor: "var(--modal-bg, var(--bg-surface))",
        border: "var(--chrome-border-w, 1px) solid var(--modal-border, var(--border-strong))",
        boxShadow: "var(--shadow-modal)",
      }}
    >
      <div
        className="orion-modal-header flex items-start justify-between gap-3 px-5 py-4"
        style={{
          borderBottom: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
        }}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: "var(--amber-soft)",
              borderColor: "var(--amber-border)",
              color: "var(--amber)",
            }}
          >
            <FileClock className="h-4 w-4" />
          </div>
          <h3
            className="truncate text-[14.5px] font-semibold"
            style={{ color: "var(--text-primary)" }}
          >
            {isUpdatingRestoredDraft
              ? tr("更新暂存草稿？", "Update stashed draft?")
              : tr("暂存未保存的新增账目？", "Save unsaved expense draft?")}
          </h3>
        </div>
        <button
          type="button"
          onClick={handleContinueEditing}
          className="orion-modal-close orion-btn-ghost -mr-1 -mt-1 p-1.5"
          aria-label={tr("继续编辑", "Continue editing")}
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="space-y-3 px-5 py-4">
        <p className="text-[13px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          {isUpdatingRestoredDraft
            ? tr(
                "你对已恢复的暂存草稿做了新的修改，尚未保存。退出前是否更新暂存内容，或放弃本次修改？",
                "You made new changes to the restored draft. Would you like to update the stashed draft before leaving, or discard your new edits?",
              )
            : tr(
                "当前新增账目表单包含尚未保存的内容。退出前是否暂存为草稿，以便下次继续填写？",
                "This new expense form has unsaved content. Would you like to stash it as a draft before leaving?",
              )}
        </p>

        {/* Compact draft content preview */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2.5 text-[12px]"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium" style={{ color: "var(--text-primary)" }}>
              {form.itemName.trim() || tr("未命名账目", "Untitled expense")}
            </div>
            {(form.vendor.trim() || form.researchLine.trim() || hasDraftAttachment) && (
              <div
                className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]"
                style={{ color: "var(--text-muted)" }}
              >
                {form.vendor.trim() && <span className="truncate">{form.vendor.trim()}</span>}
                {form.researchLine.trim() && (
                  <span className="truncate">{form.researchLine.trim()}</span>
                )}
                {hasDraftAttachment && (
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--accent)" }}>
                    <Paperclip className="h-3 w-3" />
                    {tr("含附件", "Has attachment")}
                  </span>
                )}
              </div>
            )}
          </div>
          {computedPreviewAmount > 0 && (
            <span
              className="shrink-0 tabular-nums text-[13px] font-semibold"
              style={{ color: "var(--text-primary)" }}
            >
              {computedPreviewTotal}
            </span>
          )}
        </div>
      </div>

      <div
        className="orion-modal-footer flex flex-wrap items-center justify-between gap-2 px-5 py-3.5"
        style={{
          borderTop: "var(--chrome-border-w, 1px) solid var(--mac-hairline, var(--border-subtle))",
          backgroundColor: "var(--modal-footer-bg, var(--bg-elevated))",
        }}
      >
        <button
          type="button"
          onClick={handleContinueEditing}
          className="orion-btn-ghost px-3 py-1.5 text-[12.5px]"
        >
          {tr("继续编辑", "Continue Editing")}
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleConfirmDiscardAndExit}
            className="orion-btn-secondary px-3 py-1.5 text-[12.5px] hover:border-[var(--danger-border)] hover:text-[var(--danger)]"
          >
            {tr("不暂存直接退出", "Discard & Exit")}
          </button>
          <button
            type="button"
            onClick={handleConfirmStashAndExit}
            className="orion-btn-primary px-3.5 py-1.5 text-[12.5px]"
          >
            <BookmarkPlus className="h-3.5 w-3.5" />
            {isUpdatingRestoredDraft
              ? tr("更新暂存并退出", "Update Draft & Exit")
              : tr("暂存并退出", "Save Draft & Exit")}
          </button>
        </div>
      </div>
    </SpringModal>
  );

  return (
    <>
      {mainModalRoot ? createPortal(mainModalContent, mainModalRoot) : mainModalContent}
      {typeof document !== "undefined" && document.body
        ? createPortal(exitConfirmDialog, document.body)
        : exitConfirmDialog}
    </>
  );
}
