import type {
  Expense,
  ExpenseCategory,
  ExpenseCurrency,
  ExpenseCurrencyTotal,
  ExpenseFilter,
  ExpenseStatus,
} from "../../types/orion";
import { convertAssetUrl } from "../../lib/tauri";
import type { BadgeVariant } from "../SharedUi";

export const UNASSIGNED_LINE_KEY = "__unassigned__";

export interface CategoryMeta {
  value: ExpenseCategory;
  zh: string;
  en: string;
  color: string;
}

export const EXPENSE_CATEGORIES: readonly CategoryMeta[] = [
  { value: "reagent", zh: "试剂", en: "Reagent", color: "#2f81f7" },
  { value: "consumable", zh: "耗材", en: "Consumable", color: "#06b6d4" },
  { value: "antibody", zh: "抗体", en: "Antibody", color: "#a371f7" },
  { value: "kit", zh: "试剂盒", en: "Kit", color: "#ec4899" },
  { value: "equipment", zh: "仪器设备", en: "Equipment", color: "#f0883e" },
  { value: "service", zh: "技术服务", en: "Service", color: "#10b981" },
  { value: "animal", zh: "实验动物", en: "Animal", color: "#eab308" },
  { value: "software", zh: "软件/算力", en: "Software & Compute", color: "#6366f1" },
  { value: "other", zh: "其他", en: "Other", color: "#64748b" },
] as const;

export interface StatusMeta {
  value: ExpenseStatus;
  zh: string;
  en: string;
  variant: BadgeVariant;
  next: ExpenseStatus;
  printBg: string;
  printColor: string;
  printBorder: string;
}

export const EXPENSE_STATUSES: readonly StatusMeta[] = [
  {
    value: "planned",
    zh: "待采购",
    en: "Planned",
    variant: "amber",
    next: "ordered",
    printBg: "#fef3c7",
    printColor: "#b45309",
    printBorder: "#fcd34d",
  },
  {
    value: "ordered",
    zh: "已下单",
    en: "Ordered",
    variant: "accent",
    next: "purchased",
    printBg: "#e8f2ff",
    printColor: "#1d4ed8",
    printBorder: "#93c5fd",
  },
  {
    value: "purchased",
    zh: "已入库",
    en: "Purchased",
    variant: "purple",
    next: "reimbursed",
    printBg: "#f3e8ff",
    printColor: "#6d28d9",
    printBorder: "#d8b4fe",
  },
  {
    value: "reimbursed",
    zh: "已报销",
    en: "Reimbursed",
    variant: "emerald",
    next: "planned",
    printBg: "#dcfce7",
    printColor: "#15803d",
    printBorder: "#86efac",
  },
] as const;

export interface CurrencyMeta {
  code: ExpenseCurrency;
  symbol: string;
  zh: string;
  en: string;
}

export const EXPENSE_CURRENCIES: readonly CurrencyMeta[] = [
  { code: "CNY", symbol: "¥", zh: "人民币 (CNY)", en: "CNY (¥)" },
  { code: "USD", symbol: "$", zh: "美元 (USD)", en: "USD ($)" },
  { code: "EUR", symbol: "€", zh: "欧元 (EUR)", en: "EUR (€)" },
  { code: "GBP", symbol: "£", zh: "英镑 (GBP)", en: "GBP (£)" },
  { code: "JPY", symbol: "JP¥", zh: "日元 (JPY)", en: "JPY (JP¥)" },
] as const;

const CURRENCY_ORDER: Record<string, number> = {
  CNY: 0,
  USD: 1,
  EUR: 2,
  GBP: 3,
  JPY: 4,
};

export function getCategoryMeta(category: string): CategoryMeta {
  const normalized = category.trim().toLowerCase();
  return (
    EXPENSE_CATEGORIES.find((c) => c.value === normalized) ??
    EXPENSE_CATEGORIES[EXPENSE_CATEGORIES.length - 1]
  );
}

export function getStatusMeta(status: string): StatusMeta {
  const normalized = status.trim().toLowerCase();
  return (
    EXPENSE_STATUSES.find((s) => s.value === normalized) ??
    EXPENSE_STATUSES[2] // purchased fallback
  );
}

export function getCurrencySymbol(currency: string): string {
  const code = currency.trim().toUpperCase();
  const hit = EXPENSE_CURRENCIES.find((c) => c.code === code);
  return hit ? hit.symbol : code ? `${code} ` : "¥";
}

export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatMoney(amount: number, currency = "CNY"): string {
  const code = (currency || "CNY").trim().toUpperCase();
  const sym = getCurrencySymbol(code);
  const safe = Number.isFinite(amount) ? amount : 0;
  const decimals = code === "JPY" ? 0 : 2;
  const formatted = safe.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return `${sym}${formatted}`;
}

export function formatQuantity(quantity: number): string {
  if (!Number.isFinite(quantity)) return "1";
  if (Math.abs(quantity - Math.round(quantity)) < 1e-6) {
    return String(Math.round(quantity));
  }
  return Number(quantity.toFixed(3)).toString();
}

export function sortCurrencyTotals(totals: ExpenseCurrencyTotal[]): ExpenseCurrencyTotal[] {
  return [...totals].sort((a, b) => {
    const oa = CURRENCY_ORDER[a.currency.toUpperCase()] ?? 99;
    const ob = CURRENCY_ORDER[b.currency.toUpperCase()] ?? 99;
    if (oa !== ob) return oa - ob;
    return a.currency.localeCompare(b.currency);
  });
}

export function computeCurrencyTotals(items: Expense[]): ExpenseCurrencyTotal[] {
  const map = new Map<string, { totalAmount: number; count: number }>();
  for (const item of items) {
    const code = (item.currency || "CNY").trim().toUpperCase() || "CNY";
    const cur = map.get(code) ?? { totalAmount: 0, count: 0 };
    cur.totalAmount = roundMoney(cur.totalAmount + (Number.isFinite(item.totalAmount) ? item.totalAmount : 0));
    cur.count += 1;
    map.set(code, cur);
  }
  const list: ExpenseCurrencyTotal[] = Array.from(map.entries()).map(([currency, agg]) => ({
    currency,
    totalAmount: agg.totalAmount,
    count: agg.count,
  }));
  return sortCurrencyTotals(list);
}

export function formatCurrencyTotalsInline(
  totals: ExpenseCurrencyTotal[],
  emptyText = "¥0.00",
): string {
  const sorted = sortCurrencyTotals(totals.filter((t) => t.count > 0 || Math.abs(t.totalAmount) > 0));
  if (sorted.length === 0) return emptyText;
  return sorted.map((t) => formatMoney(t.totalAmount, t.currency)).join(" + ");
}

export function normalizeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$|\?|#)/i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return null;
}

export function getUrlHostname(raw: string): string {
  const normalized = normalizeHttpUrl(raw);
  if (!normalized) return raw.trim();
  try {
    return new URL(normalized).hostname.replace(/^www\./i, "");
  } catch {
    return raw.trim();
  }
}

export function resolveExpenseImageSrc(expense: {
  imagePath?: string | null;
  imageSourceUrl?: string | null;
}): string | null {
  const local = expense.imagePath?.trim();
  if (local) {
    if (/^(https?:|data:image\/|blob:)/i.test(local)) {
      return local;
    }
    return convertAssetUrl(local);
  }
  const remote = expense.imageSourceUrl?.trim();
  if (remote && /^(https?:|data:image\/)/i.test(remote)) {
    return remote;
  }
  return null;
}

export type DeliveryNoteFileKind = "image" | "pdf" | "other" | "";

export function getDeliveryNoteFileKind(filePath?: string | null): DeliveryNoteFileKind {
  const trimmed = filePath?.trim() ?? "";
  if (!trimmed) return "";
  if (/^data:application\/pdf/i.test(trimmed) || /\.pdf(?:[?#].*)?$/i.test(trimmed)) {
    return "pdf";
  }
  if (
    /^data:image\//i.test(trimmed) ||
    /\.(png|jpe?g|webp|gif)(?:[?#].*)?$/i.test(trimmed)
  ) {
    return "image";
  }
  return "other";
}

export function getFilenameFromPath(filePath?: string | null): string {
  const trimmed = filePath?.trim() ?? "";
  if (!trimmed) return "";
  const withoutQuery = trimmed.split(/[?#]/)[0] ?? trimmed;
  const parts = withoutQuery.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

export function resolveDeliveryNoteImageSrc(filePath?: string | null): string | null {
  if (getDeliveryNoteFileKind(filePath) !== "image") return null;
  const trimmed = filePath?.trim() ?? "";
  if (!trimmed) return null;
  if (/^(https?:|data:image\/|blob:)/i.test(trimmed)) {
    return trimmed;
  }
  return convertAssetUrl(trimmed);
}

export function sanitizeFilenamePart(input: string): string {
  return input
    .trim()
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 48);
}

export function getParentDirectory(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  const lastSlash = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (lastSlash <= 0) return trimmed;
  return trimmed.slice(0, lastSlash);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function filterExpensesLocally(expenses: Expense[], filter?: ExpenseFilter | null): Expense[] {
  if (!filter) return expenses;
  const line = filter.researchLine?.trim();
  const lines = filter.researchLines?.map((s) => s.trim()).filter(Boolean);
  const category = filter.category?.trim().toLowerCase();
  const status = filter.status?.trim().toLowerCase();
  const currency = filter.currency?.trim().toUpperCase();
  const dateFrom = filter.dateFrom?.trim();
  const dateTo = filter.dateTo?.trim();
  const search = filter.search?.trim().toLowerCase();

  return expenses.filter((exp) => {
    const expLine = exp.researchLine.trim();

    if (lines && lines.length > 0) {
      const matched = lines.some((target) =>
        target === UNASSIGNED_LINE_KEY ? expLine === "" : expLine === target,
      );
      if (!matched) return false;
    } else if (line) {
      if (line === UNASSIGNED_LINE_KEY) {
        if (expLine !== "") return false;
      } else if (expLine !== line) {
        return false;
      }
    }

    if (category && exp.category.trim().toLowerCase() !== category) {
      return false;
    }
    if (status && exp.status.trim().toLowerCase() !== status) {
      return false;
    }
    if (currency && exp.currency.trim().toUpperCase() !== currency) {
      return false;
    }
    if (dateFrom && exp.purchaseDate && exp.purchaseDate < dateFrom) {
      return false;
    }
    if (dateTo && exp.purchaseDate && exp.purchaseDate > dateTo) {
      return false;
    }
    if (search) {
      const haystack = [
        exp.itemName,
        exp.vendor,
        exp.catalogNo,
        exp.spec,
        exp.researchLine,
        exp.experimentPurpose,
        exp.invoiceNo,
        exp.notes,
        exp.productUrl,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(search)) return false;
    }

    return true;
  });
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

export function buildExpensesCsv(
  expenses: Expense[],
  isEn: boolean,
): string {
  const headers = isEn
    ? [
        "Purchase Date",
        "Item Name",
        "Catalog No.",
        "Brand / Vendor",
        "Spec",
        "Category",
        "Research Line",
        "Experiment Purpose",
        "Currency",
        "Unit Price",
        "Quantity",
        "Total Amount",
        "Status",
        "Invoice / Order No.",
        "Official URL",
        "Notes",
      ]
    : [
        "采购日期",
        "品名",
        "货号",
        "品牌/供应商",
        "规格",
        "分类",
        "所属研究线",
        "实验用途",
        "币种",
        "单价",
        "数量",
        "总金额",
        "状态",
        "发票/订单号",
        "官网链接",
        "备注",
      ];

  const rows = expenses.map((exp) => {
    const cat = getCategoryMeta(exp.category);
    const st = getStatusMeta(exp.status);
    return [
      exp.purchaseDate,
      exp.itemName,
      exp.catalogNo,
      exp.vendor,
      exp.spec,
      isEn ? cat.en : cat.zh,
      exp.researchLine || (isEn ? "Unassigned" : "未归类"),
      exp.experimentPurpose,
      exp.currency,
      exp.unitPrice,
      exp.quantity,
      exp.totalAmount,
      isEn ? st.en : st.zh,
      exp.invoiceNo,
      exp.productUrl,
      exp.notes,
    ]
      .map(escapeCsvCell)
      .join(",");
  });

  // Prepend UTF-8 BOM so Microsoft Excel opens CJK CSVs cleanly without mojibake
  return `\uFEFF${headers.map(escapeCsvCell).join(",")}\r\n${rows.join("\r\n")}\r\n`;
}

export interface AccountingPrintConfig {
  title: string;
  orientation: "landscape" | "portrait";
  includeImages: boolean;
  includeNotes: boolean;
  expenses: Expense[];
  filterSummary: string;
}
