import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  extractPaperMonthKey,
  formatPaperRelativeDate,
  resolvePaperDateMeta,
} from "./paperDate.ts";

// Fixed reference "now": 2026-12-04 17:30:00 local time
const NOW = new Date(2026, 11, 4, 17, 30, 0);

function localIsoPrefix(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

test("full YYYY-MM-DD dates compute local calendar day difference accurately", () => {
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-04" }, "zh-CN", NOW), "今天");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-04" }, "en", NOW), "Today");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-03" }, "zh-CN", NOW), "昨天");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-03" }, "en", NOW), "Yesterday");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-01" }, "zh-CN", NOW), "3天前");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-01" }, "en", NOW), "3d ago");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-10-15" }, "zh-CN", NOW), "1个月前");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-10-15" }, "en", NOW), "1mo ago");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2025-11-01" }, "zh-CN", NOW), "1年前");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2025-11-01" }, "en", NOW), "1y ago");
});

test("date-only strings avoid UTC timezone off-by-one bugs early/late in day", () => {
  // 00:30 local time (in UTC+8 this is 16:30 UTC of the previous day)
  const earlyMorningLocal = new Date(2026, 11, 4, 0, 30, 0);
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2026-12-04" }, "zh-CN", earlyMorningLocal),
    "今天",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2026-12-04T00:00:00Z" }, "zh-CN", earlyMorningLocal),
    "今天",
  );

  // 23:45 local time (in UTC-5 this is 04:45 UTC of the next day)
  const lateNightLocal = new Date(2026, 11, 4, 23, 45, 0);
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2026-12-04" }, "en", lateNightLocal),
    "Today",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2026-12-03" }, "en", lateNightLocal),
    "Yesterday",
  );
});

test("date-only parsing remains timezone-safe under negative UTC offset (America/New_York)", () => {
  const script = `
    import assert from "node:assert/strict";
    import { formatPaperRelativeDate } from "./src/lib/paperDate.ts";
    const now = new Date(2026, 11, 4, 21, 0, 0);
    assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-04" }, "en", now), "Today");
    assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-03" }, "en", now), "Yesterday");
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    stdio: "pipe",
  });
});

test("future publishedDate never displays Today", () => {
  // Later in the same month
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-20" }, "zh-CN", NOW), "本月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12-20" }, "en", NOW), "This month");

  // Next month / next year ahead-of-print
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2027-01-01" }, "zh-CN", NOW),
    "2027-01-01",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2027-01-01" }, "en", NOW),
    "2027-01-01",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2027-03" }, "zh-CN", NOW),
    "2027年3月",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "2027-03" }, "en", NOW),
    "Mar 2027",
  );
});

test("month-only YYYY-MM never pads -01 to show Today or Xd ago", () => {
  const decFirst = new Date(2026, 11, 1, 10, 0, 0);
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12" }, "zh-CN", decFirst), "本月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12" }, "zh-CN", NOW), "本月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-12" }, "en", NOW), "This month");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-11" }, "zh-CN", NOW), "上月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-11" }, "en", NOW), "Last month");

  // Cross-year last month
  const janNow = new Date(2026, 0, 15, 10, 0, 0);
  assert.equal(formatPaperRelativeDate({ publishedDate: "2025-12" }, "zh-CN", janNow), "上月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2025-12" }, "en", janNow), "Last month");

  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-09" }, "zh-CN", NOW), "2026年9月");
  assert.equal(formatPaperRelativeDate({ publishedDate: "2026-09" }, "en", NOW), "Sep 2026");
});

test("year-only or empty publishedDate never displays Today and uses createdAt prudently", () => {
  const createdToday = new Date(2026, 11, 4, 9, 15, 0).toISOString();
  const created5DaysAgo = new Date(2026, 10, 29, 12, 0, 0).toISOString();
  const created18DaysAgo = new Date(2026, 10, 16, 12, 0, 0).toISOString();
  const created120DaysAgo = new Date(2026, 7, 6, 12, 0, 0).toISOString();

  // Unknown publishedDate collected today -> This week (NOT Today!)
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: createdToday }, "zh-CN", NOW),
    "本周",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: createdToday }, "en", NOW),
    "This week",
  );

  // Current year YYYY only collected 5 days ago -> This week
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "2026", year: 2026, createdAt: created5DaysAgo },
      "zh-CN",
      NOW,
    ),
    "本周",
  );

  // Unknown publishedDate collected 18 days ago -> This month
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: created18DaysAgo }, "zh-CN", NOW),
    "本月",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: created18DaysAgo }, "en", NOW),
    "This month",
  );

  // Unknown publishedDate collected earlier this year -> This year
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: created120DaysAgo }, "zh-CN", NOW),
    "今年",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", createdAt: created120DaysAgo }, "en", NOW),
    "This year",
  );

  // Past-year paper collected TODAY must show past year, NOT This week / This month / Today
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "", year: 2024, createdAt: createdToday },
      "zh-CN",
      NOW,
    ),
    "2024年",
  );
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "2024", year: 2024, createdAt: createdToday },
      "en",
      NOW,
    ),
    "2024",
  );

  // Future year-only paper collected today shows future year
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "2027", year: 2027, createdAt: createdToday },
      "zh-CN",
      NOW,
    ),
    "2027年",
  );

  // Missing both publishedDate and createdAt
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", year: 2026, createdAt: "" }, "zh-CN", NOW),
    "2026年",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", year: null, createdAt: "" }, "zh-CN", NOW),
    "近期",
  );
  assert.equal(
    formatPaperRelativeDate({ publishedDate: "", year: null, createdAt: "" }, "en", NOW),
    "Recent",
  );
});

test("tooltip lines show exact publication date precision and local collection timestamp", () => {
  const created = new Date(2026, 11, 4, 17, 30, 0);
  const expectedLocal = localIsoPrefix(created);

  const dayMeta = resolvePaperDateMeta(
    { publishedDate: "2026-12-04", createdAt: created.toISOString() },
    "zh-CN",
    NOW,
  );
  assert.equal(dayMeta.publishedLine, "发表日期：2026-12-04");
  assert.equal(dayMeta.collectedLine, `收录时间：${expectedLocal}`);
  assert.equal(dayMeta.titleText, `发表日期：2026-12-04\n收录时间：${expectedLocal}`);

  const monthMetaZh = resolvePaperDateMeta(
    { publishedDate: "2026-12", createdAt: created.toISOString() },
    "zh-CN",
    NOW,
  );
  assert.equal(monthMetaZh.publishedLine, "发表日期：2026-12（未知具体日）");

  const monthMetaEn = resolvePaperDateMeta(
    { publishedDate: "2026-12", createdAt: created.toISOString() },
    "en",
    NOW,
  );
  assert.equal(monthMetaEn.publishedLine, "Published: 2026-12 (day unknown)");
  assert.equal(monthMetaEn.collectedLine, `Collected: ${expectedLocal}`);

  const yearMetaZh = resolvePaperDateMeta(
    { publishedDate: "", year: 2026, createdAt: created.toISOString() },
    "zh-CN",
    NOW,
  );
  assert.equal(yearMetaZh.publishedLine, "发表日期：2026年（未知具体日期）");

  const unknownMetaZh = resolvePaperDateMeta(
    { publishedDate: "", year: null, createdAt: "" },
    "zh-CN",
    NOW,
  );
  assert.equal(unknownMetaZh.publishedLine, "发表日期：未知具体发表日期");
  assert.equal(unknownMetaZh.collectedLine, null);
  assert.equal(unknownMetaZh.titleText, "发表日期：未知具体发表日期");
});

test("invalid date strings degrade safely without NaN or Invalid Date", () => {
  const bad = resolvePaperDateMeta(
    { publishedDate: "2026-02-30", year: null, createdAt: "not-a-date" },
    "zh-CN",
    NOW,
  );
  assert.equal(bad.precision, "unknown");
  assert.equal(bad.label, "近期");
  assert.equal(bad.collectedLine, null);
  assert.ok(!bad.titleText.includes("NaN"));
  assert.ok(!bad.titleText.includes("Invalid"));

  // Non-midnight invalid ISO timestamps must not roll over to March 2
  const rolled = resolvePaperDateMeta(
    {
      publishedDate: "2026-02-30T12:00:00Z",
      year: null,
      createdAt: "2026-02-30T12:00:00Z",
    },
    "zh-CN",
    NOW,
  );
  assert.equal(rolled.precision, "unknown");
  assert.equal(rolled.collectedLine, null);
  assert.equal(rolled.label, "近期");
});

test("parseCreatedAt handles SQLite local datetimes, rejects partial dates, and handles future clock skew", () => {
  // SQLite local datetime without timezone
  const sqliteMeta = resolvePaperDateMeta(
    { publishedDate: "", year: null, createdAt: "2026-12-04 08:15:30" },
    "zh-CN",
    NOW,
  );
  assert.equal(sqliteMeta.label, "本周");
  assert.equal(sqliteMeta.collectedLocal, "2026-12-04 08:15");

  // Year-only / month-only createdAt must be rejected instead of producing fake Jan 1 timestamps
  const partialCreated = resolvePaperDateMeta(
    { publishedDate: "", year: null, createdAt: "2026-12" },
    "zh-CN",
    NOW,
  );
  assert.equal(partialCreated.collectedLine, null);
  assert.equal(partialCreated.label, "近期");

  // Future clock skew in same year with effectiveYear === null must hit createdDiffDays < 0 ("近期")
  const janNow = new Date(2026, 0, 15, 10, 0, 0);
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "", year: null, createdAt: "2026-02-01T10:00:00" },
      "zh-CN",
      janNow,
    ),
    "近期",
  );
  assert.equal(
    formatPaperRelativeDate(
      { publishedDate: "", year: null, createdAt: "2026-02-01T10:00:00" },
      "en",
      janNow,
    ),
    "Recent",
  );
});

test("extractPaperMonthKey excludes year-only and mismatched past-year papers from createdAt month", () => {
  assert.equal(
    extractPaperMonthKey("2026-11-20", "2026-12-04T09:00:00Z", 2026),
    "2026-11",
  );
  assert.equal(
    extractPaperMonthKey("2026-10", "2026-12-04T09:00:00Z", 2026),
    "2026-10",
  );
  // Year-only publishedDate must NOT fall back to createdAt month
  assert.equal(
    extractPaperMonthKey("2024", "2026-12-04T09:00:00Z", 2024),
    null,
  );
  assert.equal(
    extractPaperMonthKey("2026", "2026-12-04T09:00:00Z", 2026),
    null,
  );
  // Empty publishedDate with past year must NOT fall back to current createdAt month
  assert.equal(
    extractPaperMonthKey("", "2026-12-04T09:00:00Z", 2024),
    null,
  );
  // Empty publishedDate with matching year (or null year) uses createdAt month
  assert.equal(
    extractPaperMonthKey("", "2026-12-04T09:00:00Z", 2026),
    "2026-12",
  );
  assert.equal(
    extractPaperMonthKey("", "2026-12-04T09:00:00Z", null),
    "2026-12",
  );
});
