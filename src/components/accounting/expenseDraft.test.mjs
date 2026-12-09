import test from "node:test";
import assert from "node:assert/strict";
import {
  EXPENSE_DRAFT_SCHEMA_VERSION,
  EXPENSE_DRAFT_STORAGE_KEY,
  areExpenseFormsEqual,
  buildExpenseFormFromDraft,
  clearExpenseDraft,
  createCleanExpenseForm,
  extractDraftFields,
  getExpenseDraftSummary,
  hasMeaningfulDraftContent,
  isExpenseFormDirty,
  loadExpenseDraft,
  parseStashedExpenseDraft,
  sanitizeDraftFieldsForStorage,
  saveExpenseDraft,
} from "./expenseDraft.ts";
import {
  clearNavigationGuards,
  evaluateNavigationGuards,
  registerNavigationGuard,
} from "./navigationGuard.ts";

function createMemoryStorage(options = {}) {
  const map = new Map();
  let throwOnSet = options.throwOnSet ?? false;
  let throwOnGet = options.throwOnGet ?? false;
  let throwOnRemove = options.throwOnRemove ?? false;
  let maxValueLength = options.maxValueLength ?? Infinity;

  return {
    map,
    setThrowOnSet(flag) {
      throwOnSet = flag;
    },
    getItem(key) {
      if (throwOnGet) throw new Error("Storage read blocked");
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (throwOnSet) throw new Error("QuotaExceededError");
      if (value.length > maxValueLength) throw new Error("QuotaExceededError");
      map.set(key, String(value));
    },
    removeItem(key) {
      if (throwOnRemove) throw new Error("Storage remove blocked");
      map.delete(key);
    },
  };
}

const FIXED_TODAY = "2026-12-09";
const FIXED_NOW = new Date("2026-12-09T10:30:00.000Z");

test("clean default form is pristine and matches its own baseline", () => {
  const clean = createCleanExpenseForm("", FIXED_TODAY);
  const fields = extractDraftFields(clean);

  assert.equal(clean.id, null);
  assert.equal(clean.purchaseDate, FIXED_TODAY);
  assert.equal(clean.category, "reagent");
  assert.equal(clean.currency, "CNY");
  assert.equal(clean.status, "purchased");
  assert.equal(clean.quantityStr, "1");
  assert.equal(clean.totalAmountStr, "0.00");
  assert.equal(clean.manualTotalOverride, false);

  assert.equal(isExpenseFormDirty(fields, fields), false);
  assert.equal(hasMeaningfulDraftContent(fields, "", FIXED_TODAY), false);
});

test("defaultResearchLine inheritance is pristine initially and dirty when changed", () => {
  const cleanWithLine = createCleanExpenseForm("CRISPR Screen", FIXED_TODAY);
  const baseline = extractDraftFields(cleanWithLine);

  assert.equal(cleanWithLine.researchLine, "CRISPR Screen");
  assert.equal(isExpenseFormDirty(baseline, baseline), false);
  assert.equal(hasMeaningfulDraftContent(baseline, "CRISPR Screen", FIXED_TODAY), false);

  // Changing away from the pre-selected research line marks the form dirty
  assert.equal(
    isExpenseFormDirty({ ...baseline, researchLine: "" }, baseline),
    true,
  );
  assert.equal(
    isExpenseFormDirty({ ...baseline, researchLine: "Proteomics" }, baseline),
    true,
  );
});

test("dirty detection triggers for every single user-editable form field", () => {
  const baseline = extractDraftFields(createCleanExpenseForm("", FIXED_TODAY));

  const singleFieldMutations = [
    ["itemName", "DMEM High Glucose"],
    ["researchLine", "Single-Cell Atlas"],
    ["category", "antibody"],
    ["vendor", "Thermo Fisher"],
    ["catalogNo", "11965-092"],
    ["spec", "500 mL"],
    ["experimentPurpose", "Cell culture passaging"],
    ["linkedSopId", "sop-123"],
    ["linkedLogId", "log-456"],
    ["productUrl", "https://www.thermofisher.com/item/11965"],
    ["imagePath", "C:\\orion\\images\\dmem.png"],
    ["imageSourceUrl", "https://cdn.example.com/dmem.jpg"],
    ["deliveryNotePath", "C:\\orion\\delivery\\note-01.pdf"],
    ["unitPriceStr", "185.5"],
    ["quantityStr", "4"],
    ["totalAmountStr", "742.00"],
    ["manualTotalOverride", true],
    ["currency", "USD"],
    ["purchaseDate", "2026-12-01"],
    ["status", "ordered"],
    ["invoiceNo", "INV-2026-889"],
    ["notes", "Store at 4C protected from light"],
  ];

  // Ensure every key in ExpenseDraftFields is covered
  assert.equal(singleFieldMutations.length, Object.keys(baseline).length);

  for (const [field, value] of singleFieldMutations) {
    const mutated = { ...baseline, [field]: value };
    assert.equal(
      isExpenseFormDirty(mutated, baseline),
      true,
      `Expected field "${field}" mutation to mark form dirty`,
    );
  }
});

test("whitespace-only edits and edit-then-revert return to pristine state", () => {
  const baseline = extractDraftFields(createCleanExpenseForm("", FIXED_TODAY));

  const whitespaceOnly = {
    ...baseline,
    itemName: "   ",
    vendor: "\t ",
    notes: "\n  ",
  };
  assert.equal(isExpenseFormDirty(whitespaceOnly, baseline), false);
  assert.equal(areExpenseFormsEqual(whitespaceOnly, baseline), true);

  // Edit then revert back to default
  const edited = { ...baseline, itemName: "Taq Polymerase", unitPriceStr: "320", totalAmountStr: "320.00" };
  assert.equal(isExpenseFormDirty(edited, baseline), true);

  const reverted = { ...edited, itemName: "", unitPriceStr: "", totalAmountStr: "0.00" };
  assert.equal(isExpenseFormDirty(reverted, baseline), false);
});

test("save, load, and clear round-trip all fields with versioned schema and timestamp", () => {
  const storage = createMemoryStorage();
  const form = {
    ...createCleanExpenseForm("Neuroimmunology", FIXED_TODAY),
    itemName: "Anti-CD45 Antibody",
    category: "antibody",
    vendor: "Abcam",
    catalogNo: "ab10558",
    spec: "100 ug",
    experimentPurpose: "FACS sorting",
    linkedSopId: "sop-facs-01",
    linkedLogId: "log-2026-12-09",
    productUrl: "https://www.abcam.com/ab10558",
    imagePath: "C:\\Users\\lab\\orion\\ab10558.png",
    imageSourceUrl: "https://www.abcam.com/img/ab10558.png",
    deliveryNotePath: "C:\\Users\\lab\\orion\\delivery-ab10558.pdf",
    unitPriceStr: "2450",
    quantityStr: "2",
    totalAmountStr: "4600.00",
    manualTotalOverride: true,
    currency: "CNY",
    purchaseDate: "2026-12-08",
    status: "ordered",
    invoiceNo: "PO-20261208-03",
    notes: "Discounted bulk price",
  };

  const saved = saveExpenseDraft(form, { storage, now: FIXED_NOW });
  assert.equal(saved.ok, true);
  assert.equal(saved.strippedOversizedInlineData, false);
  assert.ok(saved.draft);
  assert.equal(saved.draft.version, EXPENSE_DRAFT_SCHEMA_VERSION);
  assert.equal(saved.draft.savedAt, FIXED_NOW.toISOString());

  const loaded = loadExpenseDraft(storage, FIXED_TODAY);
  assert.ok(loaded);
  assert.equal(loaded.version, 1);
  assert.equal(loaded.savedAt, FIXED_NOW.toISOString());
  assert.deepEqual(loaded.fields, extractDraftFields(form));

  const restoredForm = buildExpenseFormFromDraft(loaded, "2026-12-15");
  assert.equal(restoredForm.id, null);
  assert.equal(restoredForm.purchaseDate, "2026-12-08");
  assert.equal(isExpenseFormDirty(extractDraftFields(restoredForm), loaded.fields), false);

  const cleared = clearExpenseDraft(storage);
  assert.equal(cleared, true);
  assert.equal(loadExpenseDraft(storage, FIXED_TODAY), null);
});

test("restored-draft edge cases: no-change close stays clean, further edit marks dirty, clearing back to default has no meaningful content", () => {
  const storage = createMemoryStorage();
  const initialDraftForm = {
    ...createCleanExpenseForm("Metabolomics", "2026-12-01"),
    itemName: "LC-MS Grade Acetonitrile",
    unitPriceStr: "420",
    quantityStr: "3",
    totalAmountStr: "1260.00",
  };

  saveExpenseDraft(initialDraftForm, { storage, now: FIXED_NOW });

  // Simulate reopening on a later day with a different active page filter
  const loaded = loadExpenseDraft(storage, "2026-12-12");
  assert.ok(loaded);
  const restored = buildExpenseFormFromDraft(loaded, "2026-12-12");
  const restoredBaseline = extractDraftFields(restored);

  // Immediately closing without edits -> NOT dirty -> draft remains intact without nagging
  assert.equal(isExpenseFormDirty(extractDraftFields(restored), restoredBaseline), false);

  // Further editing the restored draft -> dirty (prompts to update / discard / continue)
  const furtherEdited = { ...restored, quantityStr: "4", totalAmountStr: "1680.00" };
  assert.equal(isExpenseFormDirty(extractDraftFields(furtherEdited), restoredBaseline), true);

  // Reverting the further edit -> clean again
  const revertedBackToDraft = { ...furtherEdited, quantityStr: "3", totalAmountStr: "1260.00" };
  assert.equal(isExpenseFormDirty(extractDraftFields(revertedBackToDraft), restoredBaseline), false);

  // Manually clearing every field back to clean default
  const emptied = createCleanExpenseForm("Metabolomics", "2026-12-12");
  assert.equal(isExpenseFormDirty(extractDraftFields(emptied), restoredBaseline), true);
  assert.equal(hasMeaningfulDraftContent(extractDraftFields(emptied), "Metabolomics", "2026-12-12"), false);
});

test("safe attachment storage strips oversized inline data URIs and recovers on quota errors", () => {
  const largeInline = `data:image/png;base64,${"A".repeat(2048)}`;
  const smallInline = "data:image/png;base64,iVBORw0KGgo=";
  const localPath = "C:\\Users\\lab\\orion\\receipt.pdf";

  // 1. Oversized inline data URI stripped while local paths are preserved
  const baseFields = {
    ...extractDraftFields(createCleanExpenseForm("", FIXED_TODAY)),
    itemName: "Cryovials",
    imagePath: largeInline,
    deliveryNotePath: localPath,
  };
  const sanitized = sanitizeDraftFieldsForStorage(baseFields, { maxInlineChars: 256 });
  assert.equal(sanitized.strippedOversizedInlineData, true);
  assert.equal(sanitized.fields.imagePath, "");
  assert.equal(sanitized.fields.deliveryNotePath, localPath);

  // 2. Quota error triggers retry with inline data URIs stripped
  const tightStorage = createMemoryStorage({ maxValueLength: 700 });
  const formWithInline = {
    ...createCleanExpenseForm("", FIXED_TODAY),
    itemName: "Pipette Tips",
    imagePath: `data:image/png;base64,${"B".repeat(400)}`,
    deliveryNotePath: localPath,
  };
  const retryRes = saveExpenseDraft(formWithInline, {
    storage: tightStorage,
    now: FIXED_NOW,
    maxInlineChars: 10000,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.strippedOversizedInlineData, true);
  assert.equal(retryRes.draft?.fields.imagePath, "");
  assert.equal(retryRes.draft?.fields.deliveryNotePath, localPath);
  assert.equal(retryRes.draft?.fields.itemName, "Pipette Tips");

  // 3. Small inline data URI persists when storage allows it
  const normalStorage = createMemoryStorage();
  const smallRes = saveExpenseDraft(
    { ...createCleanExpenseForm("", FIXED_TODAY), itemName: "Tube", imagePath: smallInline },
    { storage: normalStorage, now: FIXED_NOW },
  );
  assert.equal(smallRes.ok, true);
  assert.equal(smallRes.strippedOversizedInlineData, false);
  assert.equal(loadExpenseDraft(normalStorage)?.fields.imagePath, smallInline);

  // 4. Hard storage failure returns { ok: false } gracefully without throwing
  const brokenStorage = createMemoryStorage({ throwOnSet: true });
  const failRes = saveExpenseDraft(
    { ...createCleanExpenseForm("", FIXED_TODAY), itemName: "Blocked" },
    { storage: brokenStorage, now: FIXED_NOW },
  );
  assert.equal(failRes.ok, false);
  assert.equal(failRes.draft, null);
  assert.ok(failRes.error);
});

test("corrupt or incompatible localStorage payloads are handled gracefully and auto-cleaned", () => {
  const corruptPayloads = [
    "{not valid json",
    "null",
    "[]",
    JSON.stringify({ version: 99, savedAt: FIXED_NOW.toISOString(), fields: {} }),
    JSON.stringify({ version: 1, savedAt: "not-a-date", fields: {} }),
    JSON.stringify({ version: 1, savedAt: FIXED_NOW.toISOString(), fields: "bad" }),
    JSON.stringify({
      version: 1,
      savedAt: FIXED_NOW.toISOString(),
      fields: { itemName: 12345 },
    }),
    JSON.stringify({
      version: 1,
      savedAt: FIXED_NOW.toISOString(),
      fields: { manualTotalOverride: "yes" },
    }),
  ];

  for (const raw of corruptPayloads) {
    const parsed = parseStashedExpenseDraft(raw, FIXED_TODAY);
    assert.equal(parsed.draft, null, `Expected null draft for payload: ${raw}`);
    assert.equal(parsed.corrupted, true, `Expected corrupted=true for payload: ${raw}`);

    const storage = createMemoryStorage();
    storage.map.set(EXPENSE_DRAFT_STORAGE_KEY, raw);
    const loaded = loadExpenseDraft(storage, FIXED_TODAY);
    assert.equal(loaded, null);
    assert.equal(
      storage.map.has(EXPENSE_DRAFT_STORAGE_KEY),
      false,
      "Expected corrupt storage key to be cleared automatically",
    );
  }

  // Storage read failure degrades safely to null
  const unreadableStorage = createMemoryStorage({ throwOnGet: true });
  assert.equal(loadExpenseDraft(unreadableStorage, FIXED_TODAY), null);
});

test("getExpenseDraftSummary computes totals, manual overrides, attachments, and field count", () => {
  const draftAuto = {
    version: EXPENSE_DRAFT_SCHEMA_VERSION,
    savedAt: FIXED_NOW.toISOString(),
    fields: {
      ...extractDraftFields(createCleanExpenseForm("Oncology", FIXED_TODAY)),
      itemName: "FBS Serum",
      vendor: "Gibco",
      unitPriceStr: "1250",
      quantityStr: "2",
      totalAmountStr: "2500.00",
      manualTotalOverride: false,
      deliveryNotePath: "C:\\notes\\dn.jpg",
    },
  };
  const summaryAuto = getExpenseDraftSummary(draftAuto);
  assert.equal(summaryAuto.itemName, "FBS Serum");
  assert.equal(summaryAuto.vendor, "Gibco");
  assert.equal(summaryAuto.researchLine, "Oncology");
  assert.equal(summaryAuto.totalAmount, 2500);
  assert.equal(summaryAuto.hasAttachment, true);
  assert.ok(summaryAuto.filledFieldCount >= 5);

  const draftManual = {
    ...draftAuto,
    fields: {
      ...draftAuto.fields,
      totalAmountStr: "2380.50",
      manualTotalOverride: true,
      deliveryNotePath: "",
    },
  };
  const summaryManual = getExpenseDraftSummary(draftManual);
  assert.equal(summaryManual.totalAmount, 2380.5);
  assert.equal(summaryManual.hasAttachment, false);
});

test("navigationGuard supports sync, async allow/block, chaining, and cleanup", async () => {
  clearNavigationGuards();

  // No guards registered -> synchronous true
  assert.equal(evaluateNavigationGuards({ tab: "dashboard" }, "accounting"), true);

  // Sync blocking guard
  const unsubBlock = registerNavigationGuard(() => false);
  assert.equal(evaluateNavigationGuards({ tab: "scholars" }, "accounting"), false);
  unsubBlock();
  assert.equal(evaluateNavigationGuards({ tab: "scholars" }, "accounting"), true);

  // Async guard resolving true / false
  let pendingResolve = null;
  const unsubAsync = registerNavigationGuard(
    (target, current) =>
      new Promise((resolve) => {
        assert.equal(target.tab, "ideas");
        assert.equal(current, "accounting");
        pendingResolve = resolve;
      }),
  );

  const resultPromise = evaluateNavigationGuards({ tab: "ideas" }, "accounting");
  assert.ok(resultPromise instanceof Promise);
  pendingResolve(false);
  assert.equal(await resultPromise, false);

  const resultPromise2 = evaluateNavigationGuards({ tab: "ideas" }, "accounting");
  assert.ok(resultPromise2 instanceof Promise);
  pendingResolve(true);
  assert.equal(await resultPromise2, true);

  unsubAsync();
  clearNavigationGuards();
});
