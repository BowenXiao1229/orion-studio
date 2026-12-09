export const EXPENSE_DRAFT_STORAGE_KEY = "orion.accounting.newExpenseDraft.v1";
export const EXPENSE_DRAFT_SCHEMA_VERSION = 1 as const;
export const MAX_INLINE_DATA_URI_CHARS = 512 * 1024;

export interface ExpenseFormState {
  id: string | null;
  itemName: string;
  researchLine: string;
  category: string;
  vendor: string;
  catalogNo: string;
  spec: string;
  experimentPurpose: string;
  linkedSopId: string;
  linkedLogId: string;
  productUrl: string;
  imagePath: string;
  imageSourceUrl: string;
  deliveryNotePath: string;
  unitPriceStr: string;
  quantityStr: string;
  totalAmountStr: string;
  manualTotalOverride: boolean;
  currency: string;
  purchaseDate: string;
  status: string;
  invoiceNo: string;
  notes: string;
}

export type ExpenseDraftFields = Omit<ExpenseFormState, "id">;

export interface StashedExpenseDraft {
  version: typeof EXPENSE_DRAFT_SCHEMA_VERSION;
  savedAt: string;
  fields: ExpenseDraftFields;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface ParseExpenseDraftResult {
  draft: StashedExpenseDraft | null;
  corrupted: boolean;
}

export interface SaveExpenseDraftResult {
  ok: boolean;
  draft: StashedExpenseDraft | null;
  strippedOversizedInlineData: boolean;
  error?: string;
}

export interface ExpenseDraftSummary {
  itemName: string;
  vendor: string;
  catalogNo: string;
  researchLine: string;
  category: string;
  currency: string;
  totalAmount: number;
  hasAttachment: boolean;
  savedAt: string;
  filledFieldCount: number;
}

const STRING_DRAFT_KEYS: ReadonlyArray<Exclude<keyof ExpenseDraftFields, "manualTotalOverride">> = [
  "itemName",
  "researchLine",
  "category",
  "vendor",
  "catalogNo",
  "spec",
  "experimentPurpose",
  "linkedSopId",
  "linkedLogId",
  "productUrl",
  "imagePath",
  "imageSourceUrl",
  "deliveryNotePath",
  "unitPriceStr",
  "quantityStr",
  "totalAmountStr",
  "currency",
  "purchaseDate",
  "status",
  "invoiceNo",
  "notes",
];

const ATTACHMENT_KEYS: ReadonlyArray<"imagePath" | "imageSourceUrl" | "deliveryNotePath"> = [
  "imagePath",
  "imageSourceUrl",
  "deliveryNotePath",
];

export function formatLocalIsoDate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function roundMoneyLocal(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function parseNonNegNumberLocal(raw: string, fallback = 0): number {
  const cleaned = raw.trim().replace(/,/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function createCleanExpenseForm(
  defaultResearchLine?: string,
  todayDate: string = formatLocalIsoDate(),
): ExpenseFormState {
  return {
    id: null,
    itemName: "",
    researchLine: defaultResearchLine?.trim() || "",
    category: "reagent",
    vendor: "",
    catalogNo: "",
    spec: "",
    experimentPurpose: "",
    linkedSopId: "",
    linkedLogId: "",
    productUrl: "",
    imagePath: "",
    imageSourceUrl: "",
    deliveryNotePath: "",
    unitPriceStr: "",
    quantityStr: "1",
    totalAmountStr: "0.00",
    manualTotalOverride: false,
    currency: "CNY",
    purchaseDate: todayDate,
    status: "purchased",
    invoiceNo: "",
    notes: "",
  };
}

export function extractDraftFields(form: ExpenseFormState): ExpenseDraftFields {
  return {
    itemName: form.itemName,
    researchLine: form.researchLine,
    category: form.category,
    vendor: form.vendor,
    catalogNo: form.catalogNo,
    spec: form.spec,
    experimentPurpose: form.experimentPurpose,
    linkedSopId: form.linkedSopId,
    linkedLogId: form.linkedLogId,
    productUrl: form.productUrl,
    imagePath: form.imagePath,
    imageSourceUrl: form.imageSourceUrl,
    deliveryNotePath: form.deliveryNotePath,
    unitPriceStr: form.unitPriceStr,
    quantityStr: form.quantityStr,
    totalAmountStr: form.totalAmountStr,
    manualTotalOverride: Boolean(form.manualTotalOverride),
    currency: form.currency,
    purchaseDate: form.purchaseDate,
    status: form.status,
    invoiceNo: form.invoiceNo,
    notes: form.notes,
  };
}

export function buildExpenseFormFromDraft(
  draft: StashedExpenseDraft,
  fallbackToday: string = formatLocalIsoDate(),
): ExpenseFormState {
  const f = draft.fields;
  return {
    id: null,
    itemName: f.itemName ?? "",
    researchLine: f.researchLine ?? "",
    category: f.category || "reagent",
    vendor: f.vendor ?? "",
    catalogNo: f.catalogNo ?? "",
    spec: f.spec ?? "",
    experimentPurpose: f.experimentPurpose ?? "",
    linkedSopId: f.linkedSopId ?? "",
    linkedLogId: f.linkedLogId ?? "",
    productUrl: f.productUrl ?? "",
    imagePath: f.imagePath ?? "",
    imageSourceUrl: f.imageSourceUrl ?? "",
    deliveryNotePath: f.deliveryNotePath ?? "",
    unitPriceStr: f.unitPriceStr ?? "",
    quantityStr: f.quantityStr ?? "1",
    totalAmountStr: f.totalAmountStr ?? "0.00",
    manualTotalOverride: Boolean(f.manualTotalOverride),
    currency: (f.currency || "CNY").toUpperCase(),
    purchaseDate: f.purchaseDate || fallbackToday,
    status: f.status || "purchased",
    invoiceNo: f.invoiceNo ?? "",
    notes: f.notes ?? "",
  };
}

function normalizeFieldForDiff(
  key: Exclude<keyof ExpenseDraftFields, "manualTotalOverride">,
  value: string,
): string {
  const trimmed = (value ?? "").trim();
  if (key === "currency") return trimmed.toUpperCase();
  if (key === "category" || key === "status") return trimmed.toLowerCase();
  return trimmed;
}

export function areExpenseFormsEqual(
  a: ExpenseDraftFields,
  b: ExpenseDraftFields,
): boolean {
  if (Boolean(a.manualTotalOverride) !== Boolean(b.manualTotalOverride)) {
    return false;
  }
  for (const key of STRING_DRAFT_KEYS) {
    if (normalizeFieldForDiff(key, a[key]) !== normalizeFieldForDiff(key, b[key])) {
      return false;
    }
  }
  return true;
}

export function isExpenseFormDirty(
  current: ExpenseDraftFields,
  baseline: ExpenseDraftFields,
): boolean {
  return !areExpenseFormsEqual(current, baseline);
}

export function hasMeaningfulDraftContent(
  fields: ExpenseDraftFields,
  defaultResearchLine?: string,
  todayDate: string = formatLocalIsoDate(),
): boolean {
  const clean = createCleanExpenseForm(defaultResearchLine, todayDate);
  return isExpenseFormDirty(fields, extractDraftFields(clean));
}

function isInlineDataUri(value: string): boolean {
  return /^data:/i.test(value.trim());
}

export function sanitizeDraftFieldsForStorage(
  fields: ExpenseDraftFields,
  options?: { stripAllInlineData?: boolean; maxInlineChars?: number },
): { fields: ExpenseDraftFields; strippedOversizedInlineData: boolean } {
  const stripAll = options?.stripAllInlineData ?? false;
  const maxChars = options?.maxInlineChars ?? MAX_INLINE_DATA_URI_CHARS;
  const next: ExpenseDraftFields = { ...fields };
  let stripped = false;

  for (const key of ATTACHMENT_KEYS) {
    const val = (next[key] ?? "").trim();
    if (!val) continue;
    if (isInlineDataUri(val) && (stripAll || val.length > maxChars)) {
      next[key] = "";
      stripped = true;
    }
  }

  return { fields: next, strippedOversizedInlineData: stripped };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(
  obj: Record<string, unknown>,
  key: string,
  fallback: string,
): { value: string; valid: boolean } {
  const raw = obj[key];
  if (raw === undefined || raw === null) {
    return { value: fallback, valid: true };
  }
  if (typeof raw === "string") {
    return { value: raw, valid: true };
  }
  return { value: fallback, valid: false };
}

export function parseStashedExpenseDraft(
  raw: string | null,
  fallbackToday: string = formatLocalIsoDate(),
): ParseExpenseDraftResult {
  if (raw === null || raw.trim() === "") {
    return { draft: null, corrupted: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { draft: null, corrupted: true };
  }

  if (!isRecord(parsed)) {
    return { draft: null, corrupted: true };
  }

  if (parsed.version !== EXPENSE_DRAFT_SCHEMA_VERSION) {
    return { draft: null, corrupted: true };
  }

  if (typeof parsed.savedAt !== "string" || Number.isNaN(Date.parse(parsed.savedAt))) {
    return { draft: null, corrupted: true };
  }

  if (!isRecord(parsed.fields)) {
    return { draft: null, corrupted: true };
  }

  const f = parsed.fields;
  if (f.manualTotalOverride !== undefined && typeof f.manualTotalOverride !== "boolean") {
    return { draft: null, corrupted: true };
  }

  const defaults = extractDraftFields(createCleanExpenseForm("", fallbackToday));
  const normalizedFields: ExpenseDraftFields = {
    ...defaults,
    manualTotalOverride: Boolean(f.manualTotalOverride),
  };

  for (const key of STRING_DRAFT_KEYS) {
    const res = readStringField(f, key, defaults[key]);
    if (!res.valid) {
      return { draft: null, corrupted: true };
    }
    normalizedFields[key] = res.value;
  }

  return {
    draft: {
      version: EXPENSE_DRAFT_SCHEMA_VERSION,
      savedAt: parsed.savedAt,
      fields: normalizedFields,
    },
    corrupted: false,
  };
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function clearExpenseDraft(storage?: StorageLike | null): boolean {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return false;
  try {
    store.removeItem(EXPENSE_DRAFT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function loadExpenseDraft(
  storage?: StorageLike | null,
  fallbackToday?: string,
): StashedExpenseDraft | null {
  const store = storage === undefined ? getDefaultStorage() : storage;
  if (!store) return null;
  let raw: string | null = null;
  try {
    raw = store.getItem(EXPENSE_DRAFT_STORAGE_KEY);
  } catch {
    return null;
  }
  const { draft, corrupted } = parseStashedExpenseDraft(raw, fallbackToday);
  if (corrupted) {
    clearExpenseDraft(store);
    return null;
  }
  return draft;
}

export function saveExpenseDraft(
  form: ExpenseFormState | ExpenseDraftFields,
  options?: {
    storage?: StorageLike | null;
    now?: Date;
    maxInlineChars?: number;
  },
): SaveExpenseDraftResult {
  const store = options?.storage === undefined ? getDefaultStorage() : options.storage;
  if (!store) {
    return {
      ok: false,
      draft: null,
      strippedOversizedInlineData: false,
      error: "Storage unavailable",
    };
  }

  const baseFields: ExpenseDraftFields =
    "id" in form ? extractDraftFields(form) : { ...form };
  const savedAt = (options?.now ?? new Date()).toISOString();

  const firstPass = sanitizeDraftFieldsForStorage(baseFields, {
    maxInlineChars: options?.maxInlineChars,
  });
  const firstDraft: StashedExpenseDraft = {
    version: EXPENSE_DRAFT_SCHEMA_VERSION,
    savedAt,
    fields: firstPass.fields,
  };

  try {
    store.setItem(EXPENSE_DRAFT_STORAGE_KEY, JSON.stringify(firstDraft));
    return {
      ok: true,
      draft: firstDraft,
      strippedOversizedInlineData: firstPass.strippedOversizedInlineData,
    };
  } catch (err) {
    // Retry once without any inline data URIs in case storage quota was exceeded
    const fallbackPass = sanitizeDraftFieldsForStorage(baseFields, {
      stripAllInlineData: true,
    });
    if (fallbackPass.strippedOversizedInlineData) {
      const fallbackDraft: StashedExpenseDraft = {
        version: EXPENSE_DRAFT_SCHEMA_VERSION,
        savedAt,
        fields: fallbackPass.fields,
      };
      try {
        store.setItem(EXPENSE_DRAFT_STORAGE_KEY, JSON.stringify(fallbackDraft));
        return {
          ok: true,
          draft: fallbackDraft,
          strippedOversizedInlineData: true,
        };
      } catch (retryErr) {
        return {
          ok: false,
          draft: null,
          strippedOversizedInlineData: false,
          error: retryErr instanceof Error ? retryErr.message : String(retryErr),
        };
      }
    }

    return {
      ok: false,
      draft: null,
      strippedOversizedInlineData: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function getExpenseDraftSummary(draft: StashedExpenseDraft): ExpenseDraftSummary {
  const f = draft.fields;
  const unitPrice = parseNonNegNumberLocal(f.unitPriceStr, 0);
  const quantity = parseNonNegNumberLocal(f.quantityStr, 1);
  const totalAmount = f.manualTotalOverride
    ? roundMoneyLocal(parseNonNegNumberLocal(f.totalAmountStr, roundMoneyLocal(unitPrice * quantity)))
    : roundMoneyLocal(unitPrice * quantity);

  const hasAttachment = Boolean(
    f.imagePath.trim() || f.imageSourceUrl.trim() || f.deliveryNotePath.trim(),
  );

  let filledFieldCount = 0;
  if (f.itemName.trim()) filledFieldCount += 1;
  if (f.researchLine.trim()) filledFieldCount += 1;
  if (f.category.trim().toLowerCase() && f.category.trim().toLowerCase() !== "reagent") {
    filledFieldCount += 1;
  }
  if (f.vendor.trim()) filledFieldCount += 1;
  if (f.catalogNo.trim()) filledFieldCount += 1;
  if (f.spec.trim()) filledFieldCount += 1;
  if (f.experimentPurpose.trim()) filledFieldCount += 1;
  if (f.linkedSopId.trim()) filledFieldCount += 1;
  if (f.linkedLogId.trim()) filledFieldCount += 1;
  if (f.productUrl.trim()) filledFieldCount += 1;
  if (f.imagePath.trim() || f.imageSourceUrl.trim()) filledFieldCount += 1;
  if (f.deliveryNotePath.trim()) filledFieldCount += 1;
  if (f.unitPriceStr.trim() || totalAmount > 0 || f.manualTotalOverride) filledFieldCount += 1;
  if (f.quantityStr.trim() && f.quantityStr.trim() !== "1") filledFieldCount += 1;
  if (f.currency.trim().toUpperCase() && f.currency.trim().toUpperCase() !== "CNY") {
    filledFieldCount += 1;
  }
  if (f.status.trim().toLowerCase() && f.status.trim().toLowerCase() !== "purchased") {
    filledFieldCount += 1;
  }
  if (f.invoiceNo.trim()) filledFieldCount += 1;
  if (f.notes.trim()) filledFieldCount += 1;

  return {
    itemName: f.itemName.trim(),
    vendor: f.vendor.trim(),
    catalogNo: f.catalogNo.trim(),
    researchLine: f.researchLine.trim(),
    category: f.category || "reagent",
    currency: (f.currency || "CNY").toUpperCase(),
    totalAmount,
    hasAttachment,
    savedAt: draft.savedAt,
    filledFieldCount,
  };
}
