// ============================================================
// Orion Studio — Academic Collaboration Network Graph Engine
// Pure, dependency-free TypeScript module for co-authorship
// normalization, tracked-scholar matching, global & ego network
// construction, bridge detection, filtering, and analytics.
// ============================================================

export interface NetworkScholarInput {
  id: string;
  name: string;
  affiliation?: string;
  researchFocus?: string;
  pubmedQuery?: string;
  avatarUrl?: string;
  hIndex?: number;
  worksCount?: number;
  citationsCount?: number;
  tags?: string[];
  active?: boolean;
}

export interface NetworkPaperJournalMetrics {
  canonicalName?: string;
  casZone?: number | null;
  casTop?: boolean;
  impactFactor?: number | null;
  jcrQuartile?: string;
}

export interface NetworkPaperInput {
  id: string;
  scholarId?: string | null;
  scholarName?: string | null;
  externalId?: string;
  title: string;
  authors: string[];
  venue?: string;
  year?: number | null;
  publishedDate?: string;
  doi?: string;
  url?: string;
  pdfUrl?: string;
  relevanceScore?: number;
  matchedTopics?: string[];
  source?: string;
  citationCount?: number | null;
  citationsCount?: number | null;
  journalMetrics?: NetworkPaperJournalMetrics | null;
}

export type ScholarNetworkScope = "global" | string;
export type ScholarNetworkLayout = "force" | "circular";

export interface ScholarNetworkFilter {
  scope?: ScholarNetworkScope;
  minCoauthoredPapers?: number;
  yearFrom?: number | null;
  yearTo?: number | null;
  maxNodes?: number;
}

export interface ScholarNetworkPaperRef {
  id: string;
  title: string;
  venue: string;
  year: number | null;
  publishedDate: string;
  doi: string;
  url: string;
  pdfUrl: string;
  authors: string[];
  matchedTopics: string[];
  relevanceScore: number;
  source: string;
  citationCount: number | null;
  journalMetrics?: NetworkPaperJournalMetrics | null;
}

export interface ScholarNetworkNeighborSummary {
  nodeId: string;
  name: string;
  isTracked: boolean;
  isBridgeCollaborator: boolean;
  weight: number;
  latestYear: number | null;
  isBridge: boolean;
  edgeId: string;
}

export interface ScholarNetworkNode {
  id: string;
  name: string;
  aliases: string[];
  isTracked: boolean;
  scholarId: string | null;
  affiliation: string;
  avatarUrl: string;
  hIndex: number | null;
  worksCount: number | null;
  totalCitations: number | null;
  paperCount: number;
  degree: number;
  weightedDegree: number;
  recentYear: number | null;
  earliestYear: number | null;
  researchLine: string;
  researchLines: string[];
  isBridgeCollaborator: boolean;
  connectedTrackedScholarIds: string[];
  isEgoCenter: boolean;
  topCoauthors: ScholarNetworkNeighborSummary[];
  papers: ScholarNetworkPaperRef[];
}

export interface ScholarNetworkEdge {
  id: string;
  source: string;
  target: string;
  sourceName: string;
  targetName: string;
  weight: number;
  latestYear: number | null;
  earliestYear: number | null;
  isDirectTrackedBridge: boolean;
  isBridge: boolean;
  papers: ScholarNetworkPaperRef[];
}

export interface ScholarNetworkStats {
  trackedScholarsInGraph: number;
  externalCollaborators: number;
  totalNodes: number;
  totalNodesBeforeCap: number;
  truncatedNodeCount: number;
  totalEdges: number;
  papersConsidered: number;
  directTrackedBridges: number;
  bridgeCollaborators: number;
  totalBridgeSignals: number;
  maxEdgeWeight: number;
  maxNodePapers: number;
  availableMinYear: number | null;
  availableMaxYear: number | null;
  availableYears: number[];
  topCollaborators: Array<{
    nodeId: string;
    name: string;
    isTracked: boolean;
    isBridgeCollaborator: boolean;
    paperCount: number;
    degree: number;
    connectedTrackedCount: number;
    researchLine: string;
  }>;
  strongestPairs: Array<{
    edgeId: string;
    sourceId: string;
    targetId: string;
    sourceName: string;
    targetName: string;
    weight: number;
    latestYear: number | null;
    isDirectTrackedBridge: boolean;
    isBridge: boolean;
  }>;
}

export type ScholarNetworkEmptyReason =
  | "no_scholars"
  | "no_papers"
  | "no_coauthors"
  | "filtered_out"
  | null;

export interface ScholarNetworkGraph {
  scope: ScholarNetworkScope;
  egoNodeId: string | null;
  nodes: ScholarNetworkNode[];
  edges: ScholarNetworkEdge[];
  stats: ScholarNetworkStats;
  emptyReason: ScholarNetworkEmptyReason;
}

// ============================================================
// Name Matching & Conservative Normalization Constants
// ============================================================

export const AUTHOR_MATCH_NONE = 0;
export const AUTHOR_MATCH_INITIAL_ONLY = 1;
export const AUTHOR_MATCH_MIDDLE_EXPANDED = 2;
export const AUTHOR_MATCH_STRONG = 3;
export const AUTHOR_MATCH_EXACT = 4;

export type AuthorNameMatchTier = 0 | 1 | 2 | 3 | 4;

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF]/;
const UNICODE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const TRAILING_FOOTNOTE_RE = /[*†‡§¶∗#;,:\s]+$/g;
const NOISE_AUTHORS = new Set([
  "et al",
  "et al.",
  "others",
  "anonymous",
  "unknown",
  "n/a",
  "none",
  "the authors",
  "...",
  "…",
]);

const NAME_SUFFIXES = new Set([
  "jr",
  "sr",
  "ii",
  "iii",
  "iv",
  "md",
  "phd",
  "dr",
  "prof",
  "dds",
  "dvm",
  "rn",
  "mph",
  "msc",
  "bsc",
]);

const NAME_PREFIXES = new Set(["dr", "prof", "mr", "mrs", "ms", "sir"]);

const SURNAME_PARTICLES = new Set([
  "van",
  "von",
  "de",
  "del",
  "della",
  "der",
  "den",
  "la",
  "le",
  "da",
  "di",
  "du",
  "st",
  "saint",
  "mc",
  "mac",
  "ter",
  "ten",
]);

const LARGE_PAPER_AUTHOR_THRESHOLD = 25;

// ============================================================
// Low-Level Text & Name Utilities
// ============================================================

export function containsCjk(value: string): boolean {
  return CJK_RE.test(value);
}

export function foldLatinAscii(value: string): string {
  return value
    .replace(/[øØ]/g, "o")
    .replace(/[łŁ]/g, "l")
    .replace(/[đĐ]/g, "d")
    .replace(/ß/g, "ss")
    .replace(/ı/g, "i")
    .replace(/[æÆ]/g, "ae")
    .replace(/[œŒ]/g, "oe")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(UNICODE_DASH_RE, "-")
    .toLowerCase();
}

function alphaOnlyFolded(value: string): string {
  return foldLatinAscii(value).replace(/[^a-z0-9]/g, "");
}

function normalizeCjkExact(value: string): string {
  return value
    .replace(/[\s\p{P}·・]/gu, "")
    .toLowerCase();
}

export function cleanRawAuthorString(raw: string): string {
  if (!raw) return "";
  let s = raw
    .replace(/\u00a0/g, " ")
    .replace(UNICODE_DASH_RE, "-")
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, "")
    .replace(TRAILING_FOOTNOTE_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!s || s.length < 2) return "";
  if (NOISE_AUTHORS.has(s.toLowerCase())) return "";
  // Must contain at least one letter or CJK char
  if (!/[a-zA-Z\u3400-\u4DBF\u4E00-\u9FFF]/.test(s)) return "";
  return s;
}

interface RawNameToken {
  text: string;
  isTwoCharAllCapsInitials: boolean;
}

interface ParsedNameForm {
  givenParts: string[];
  givenJoined: string;
  surname: string;
  hasHyphenInGiven: boolean;
  singleTokenAllCapsInitials: boolean;
  strictOnly: boolean;
}

function isInitialsOnlyForm(form: ParsedNameForm): boolean {
  if (form.givenParts.length === 0) return false;
  return (
    form.givenParts.every((p) => p.length === 1) ||
    (form.givenParts.length === 1 && form.singleTokenAllCapsInitials)
  );
}

function getFormInitials(form: ParsedNameForm): string[] {
  if (form.givenParts.length === 1 && form.singleTokenAllCapsInitials) {
    return form.givenParts[0].split("");
  }
  return form.givenParts.filter((p) => p.length > 0).map((p) => p[0]);
}

function cleanRawNameTokens(raw: string): RawNameToken[] {
  const normalized = raw.replace(UNICODE_DASH_RE, "-").replace(/\./g, " ");

  let alphaCount = 0;
  let upperCount = 0;
  for (const ch of normalized) {
    if (/[a-zA-Z]/.test(ch)) {
      alphaCount += 1;
      if (ch >= "A" && ch <= "Z") {
        upperCount += 1;
      }
    }
  }
  const wholeAllCaps = alphaCount >= 2 && alphaCount === upperCount;

  const out: RawNameToken[] = [];
  for (const piece of normalized.split(/\s+/)) {
    const trimmed = piece
      .replace(/^[^a-zA-Z0-9\u00C0-\u024F-]+|[^a-zA-Z0-9\u00C0-\u024F-]+$/g, "")
      .replace(/^-+|-+$/g, "");
    if (!trimmed) continue;

    const isTwoCharAllCapsInitials =
      !wholeAllCaps && trimmed.length === 2 && /^[A-Z]{2}$/.test(trimmed);

    const folded = foldLatinAscii(trimmed)
      .replace(/[^a-z0-9-]/g, "")
      .replace(/^-+|-+$/g, "");
    if (folded) {
      out.push({ text: folded, isTwoCharAllCapsInitials });
    }
  }

  while (out.length >= 3 && NAME_SUFFIXES.has(out[out.length - 1].text)) {
    out.pop();
  }
  while (out.length >= 3 && NAME_PREFIXES.has(out[0].text)) {
    out.shift();
  }
  return out;
}

function buildNameForm(
  givenRaw: RawNameToken[],
  surnameRaw: string,
  strictOnly: boolean,
): ParsedNameForm | null {
  const surname = alphaOnlyFolded(surnameRaw);
  if (!surname || givenRaw.length === 0) return null;

  const givenParts: string[] = [];
  let hasHyphen = false;
  for (const tok of givenRaw) {
    if (tok.text.includes("-")) {
      hasHyphen = true;
      for (const sub of tok.text.split("-")) {
        const clean = alphaOnlyFolded(sub);
        if (clean) givenParts.push(clean);
      }
    } else {
      const clean = alphaOnlyFolded(tok.text);
      if (clean) givenParts.push(clean);
    }
  }
  if (givenParts.length === 0) return null;

  return {
    givenParts,
    givenJoined: givenParts.join(""),
    surname,
    hasHyphenInGiven: hasHyphen,
    singleTokenAllCapsInitials: givenRaw.length === 1 && givenRaw[0].isTwoCharAllCapsInitials,
    strictOnly,
  };
}

function parseLatinNameForms(raw: string): ParsedNameForm[] {
  const trimmed = raw.trim();
  if (!trimmed || containsCjk(trimmed)) return [];

  // Comma-separated "Last, First [Middle][, Suffix]"
  const commaParts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    // Handle "Smith, John, PhD" or "Smith, PhD"
    const leftTokens = cleanRawNameTokens(commaParts[0]);
    const rightTokens = cleanRawNameTokens(commaParts[1]);
    const rightAllSuffix =
      rightTokens.length > 0 && rightTokens.every((t) => NAME_SUFFIXES.has(t.text));

    if (!rightAllSuffix && leftTokens.length > 0 && rightTokens.length > 0) {
      const surnameJoined = leftTokens.map((t) => t.text).join("");
      const form = buildNameForm(rightTokens, surnameJoined, false);
      return form ? [form] : [];
    }
    if (rightAllSuffix && leftTokens.length >= 2) {
      return parseLatinNameForms(commaParts[0]);
    }
  }

  const tokens = cleanRawNameTokens(trimmed);
  if (tokens.length < 2) return [];

  const forms: ParsedNameForm[] = [];
  if (tokens.length === 2) {
    const [t0, t1] = tokens;
    // Standard Western / Pinyin: "First Last"
    if (t1.text.length >= 2 && !t1.isTwoCharAllCapsInitials) {
      const f = buildNameForm([t0], t1.text, false);
      if (f) forms.push(f);
    }
    // Chinese / PubMed reversed order: "Last First" or "Last Initials" (e.g. "Chen Xin", "Doudna JA")
    if (t1.text.length >= 1 && !t0.isTwoCharAllCapsInitials && t0.text.length >= 2) {
      const f = buildNameForm([t1], t0.text, false);
      if (f) forms.push(f);
    }
  } else {
    const lastIdx = tokens.length - 1;
    // Standard Western: given = tokens[..last], surname = tokens[last]
    if (tokens[lastIdx].text.length >= 2 && !tokens[lastIdx].isTwoCharAllCapsInitials) {
      const f = buildNameForm(tokens.slice(0, lastIdx), tokens[lastIdx].text, false);
      if (f) forms.push(f);
    }

    // Compound European surname with particle (e.g. "Jan van der Berg")
    if (tokens.length >= 3 && SURNAME_PARTICLES.has(tokens[lastIdx - 1].text)) {
      let start = lastIdx - 1;
      while (start > 1 && SURNAME_PARTICLES.has(tokens[start - 1].text)) {
        start -= 1;
      }
      const compoundSurname = tokens
        .slice(start)
        .map((t) => t.text)
        .join("");
      const f = buildNameForm(tokens.slice(0, start), compoundSurname, false);
      if (f) forms.push(f);
    }

    // 3-token Chinese/PubMed reversed order: "Lin Wei Ming" or "Weber Martin K"
    if (tokens.length === 3 && !tokens[0].text.includes("-") && tokens[0].text.length >= 2) {
      const isLastFirstMi = tokens[2].text.length === 1 && tokens[1].text.length >= 2;
      const f = buildNameForm(tokens.slice(1), tokens[0].text, !isLastFirstMi);
      if (f) forms.push(f);
    }
  }

  return forms;
}

function initialsMatchFull(inits: string[], full: ParsedNameForm): boolean {
  if (inits.length === 0 || full.givenParts.length === 0) return false;
  if (inits.length === 1) {
    return full.givenParts[0].startsWith(inits[0]);
  }
  if (inits.length === 2) {
    if (full.givenParts.length >= 2) {
      return (
        full.givenParts[0].startsWith(inits[0]) &&
        full.givenParts[1].startsWith(inits[1])
      );
    }
    const word = full.givenParts[0];
    // Joined 2-syllable Pinyin like "weiming" (WM), "xinyi" (XY). Rejects short 1-syllable "xin" vs "XY".
    return word.startsWith(inits[0]) && word.length >= 5 && word.slice(1).includes(inits[1]);
  }
  return (
    full.givenParts.length >= inits.length &&
    inits.every((ch, idx) => full.givenParts[idx].startsWith(ch))
  );
}

function compareNameForms(a: ParsedNameForm, b: ParsedNameForm): AuthorNameMatchTier {
  if (a.surname !== b.surname) return AUTHOR_MATCH_NONE;

  const aInit = isInitialsOnlyForm(a);
  const bInit = isInitialsOnlyForm(b);

  if (aInit && bInit) {
    const ia = getFormInitials(a).join("");
    const ib = getFormInitials(b).join("");
    return ia === ib ? AUTHOR_MATCH_INITIAL_ONLY : AUTHOR_MATCH_NONE;
  }

  if (aInit || bInit) {
    if (a.strictOnly || b.strictOnly) return AUTHOR_MATCH_NONE;
    const initForm = aInit ? a : b;
    const fullForm = aInit ? b : a;
    return initialsMatchFull(getFormInitials(initForm), fullForm)
      ? AUTHOR_MATCH_INITIAL_ONLY
      : AUTHOR_MATCH_NONE;
  }

  // Exact joined given name match ("Wei-Ming" == "Weiming" == "Wei Ming")
  if (a.givenJoined === b.givenJoined) {
    return AUTHOR_MATCH_EXACT;
  }

  if (a.strictOnly || b.strictOnly) return AUTHOR_MATCH_NONE;

  // Hyphenated compound given names ("Xin-Yi", "Wei-Ming") are ONE given name, never "first + middle".
  if (a.hasHyphenInGiven || b.hasHyphenInGiven) return AUTHOR_MATCH_NONE;

  if (a.givenParts[0] === b.givenParts[0]) {
    const firstLen = a.givenParts[0].length;
    const lenA = a.givenParts.length;
    const lenB = b.givenParts.length;
    if ((lenA === 1 && lenB === 2) || (lenA === 2 && lenB === 1)) {
      const extra = lenA === 2 ? a.givenParts[1] : b.givenParts[1];
      if (extra.length === 1) {
        return AUTHOR_MATCH_STRONG;
      }
      if (firstLen >= 4 && extra.length >= 4) {
        return AUTHOR_MATCH_MIDDLE_EXPANDED;
      }
    } else if (lenA === 2 && lenB === 2) {
      const ma = a.givenParts[1];
      const mb = b.givenParts[1];
      if (
        (ma.length === 1 && mb.startsWith(ma)) ||
        (mb.length === 1 && ma.startsWith(mb))
      ) {
        return AUTHOR_MATCH_STRONG;
      }
    } else if (lenA >= 2 && lenB >= 2) {
      const ma = a.givenParts[1];
      const mb = b.givenParts[1];
      if (
        ma === mb ||
        (ma.length === 1 && mb.startsWith(ma)) ||
        (mb.length === 1 && ma.startsWith(mb))
      ) {
        return AUTHOR_MATCH_STRONG;
      }
    }
  }

  return AUTHOR_MATCH_NONE;
}

/**
 * Strictly compares two academic author names without prefix/substring false collisions.
 * Mirrors Orion Studio's Rust `openalex::match_author_names` semantics.
 */
export function matchAuthorNames(a: string, b: string): AuthorNameMatchTier {
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return AUTHOR_MATCH_NONE;

  const aCjk = containsCjk(ta);
  const bCjk = containsCjk(tb);
  if (aCjk || bCjk) {
    if (aCjk && bCjk && normalizeCjkExact(ta) === normalizeCjkExact(tb)) {
      return AUTHOR_MATCH_EXACT;
    }
    return AUTHOR_MATCH_NONE;
  }

  const formsA = parseLatinNameForms(ta);
  const formsB = parseLatinNameForms(tb);
  if (formsA.length === 0 || formsB.length === 0) {
    const sa = alphaOnlyFolded(ta);
    const sb = alphaOnlyFolded(tb);
    return sa && sa === sb ? AUTHOR_MATCH_EXACT : AUTHOR_MATCH_NONE;
  }

  let best: AuthorNameMatchTier = AUTHOR_MATCH_NONE;
  for (const fa of formsA) {
    for (const fb of formsB) {
      const m = compareNameForms(fa, fb);
      if (m > best) {
        best = m;
        if (best === AUTHOR_MATCH_EXACT) return best;
      }
    }
  }
  return best;
}

/**
 * Extracts embedded Latin name from a mixed CJK+Latin scholar name
 * (e.g. `"陈新 (Xin Chen)"` -> `"Xin Chen"`).
 */
export function extractLatinNameFromMixed(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!containsCjk(trimmed)) return trimmed;

  const latinOnly = trimmed
    .replace(UNICODE_DASH_RE, "-")
    .replace(/[^a-zA-Z\u00C0-\u024F\s.,-]/g, " ");

  const tokens = latinOnly
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-zA-Z\u00C0-\u024F.-]+|[^a-zA-Z\u00C0-\u024F.-]+$/g, ""))
    .map((t) => t.replace(/^-+|-+$/g, ""))
    .filter((t) => t.length > 0 && /[a-zA-Z\u00C0-\u024F]/.test(t));

  const meaningful = tokens.filter(
    (t) => !NAME_SUFFIXES.has(t.replace(/\./g, "").toLowerCase()),
  );
  if (meaningful.length < 2) return null;
  return tokens.join(" ");
}

/**
 * Extracts CJK personal name from a mixed CJK+Latin string (e.g. `"陈新 (Xin Chen)"` -> `"陈新"`).
 */
export function extractCjkNameFromMixed(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !containsCjk(trimmed)) return null;
  const cjkOnly = trimmed.replace(/[^\u3400-\u4DBF\u4E00-\u9FFF]/g, "");
  if (cjkOnly.length >= 2 && cjkOnly.length <= 5) {
    return cjkOnly;
  }
  return null;
}

/**
 * Extracts explicit `[Author]` / `[au]` / `[fau]` tokens from a scholar's `pubmedQuery`.
 */
export function extractAliasesFromPubMedQuery(query?: string | null): string[] {
  if (!query || !query.trim()) return [];
  const aliases: string[] = [];
  const re = /(?:"([^"]+)"|([A-Za-z][A-Za-z\s.'-]{1,48}))\s*\[(?:author|fau|au)\]/gi;
  let match: RegExpExecArray | null = re.exec(query);
  while (match !== null) {
    const candidate = (match[1] ?? match[2] ?? "").trim();
    // Strip leading boolean operators like "AND " or "OR "
    const cleaned = candidate
      .replace(/^(?:AND|OR|NOT)\s+/i, "")
      .replace(/^[(\s]+|[)\s]+$/g, "")
      .trim();
    if (cleaned.length >= 3 && !aliases.includes(cleaned)) {
      aliases.push(cleaned);
    }
    match = re.exec(query);
  }
  return aliases;
}

// ============================================================
// External Author Conservative Canonicalization
// ============================================================

export interface NormalizedExternalAuthor {
  primaryKey: string;
  baseKey: string | null;
  middleInitial: string | null;
  isInitialsOnly: boolean;
  displayName: string;
  initialsCount: number;
}

function selectPrimaryExternalForm(raw: string): ParsedNameForm | null {
  const trimmed = raw.trim();
  if (!trimmed || containsCjk(trimmed)) return null;

  // Unambiguous comma syntax: "Last, First [Middle]"
  const commaParts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    const leftTokens = cleanRawNameTokens(commaParts[0]);
    const rightTokens = cleanRawNameTokens(commaParts[1]);
    const rightAllSuffix =
      rightTokens.length > 0 && rightTokens.every((t) => NAME_SUFFIXES.has(t.text));
    if (!rightAllSuffix && leftTokens.length > 0 && rightTokens.length > 0) {
      const surnameJoined = leftTokens.map((t) => t.text).join("");
      return buildNameForm(rightTokens, surnameJoined, false);
    }
    if (rightAllSuffix && leftTokens.length >= 2) {
      return selectPrimaryExternalForm(commaParts[0]);
    }
  }

  const tokens = cleanRawNameTokens(trimmed);
  if (tokens.length < 2) return null;

  if (tokens.length === 2) {
    const [t0, t1] = tokens;
    // PubMed/EuropePMC style "Doudna JA" or "Chen X"
    if (
      (t1.text.length === 1 || t1.isTwoCharAllCapsInitials) &&
      t0.text.length >= 2 &&
      !t0.isTwoCharAllCapsInitials
    ) {
      return buildNameForm([t1], t0.text, false);
    }
    // Standard Western / Pinyin: "First Last"
    return buildNameForm([t0], t1.text, false);
  }

  const lastIdx = tokens.length - 1;

  // PubMed 3-token reversed with trailing initial: "Weber Martin K"
  if (
    tokens.length === 3 &&
    tokens[2].text.length === 1 &&
    tokens[1].text.length >= 2 &&
    tokens[0].text.length >= 2 &&
    !tokens[0].text.includes("-")
  ) {
    return buildNameForm(tokens.slice(1), tokens[0].text, false);
  }

  // Compound European surname with particle: "Jan van der Berg"
  if (tokens.length >= 3 && SURNAME_PARTICLES.has(tokens[lastIdx - 1].text)) {
    let start = lastIdx - 1;
    while (start > 1 && SURNAME_PARTICLES.has(tokens[start - 1].text)) {
      start -= 1;
    }
    const compoundSurname = tokens
      .slice(start)
      .map((t) => t.text)
      .join("");
    return buildNameForm(tokens.slice(0, start), compoundSurname, false);
  }

  // Standard Western: "First [Middle...] Last"
  return buildNameForm(tokens.slice(0, lastIdx), tokens[lastIdx].text, false);
}

/**
 * Conservatively normalizes a co-author name for external (untracked) graph nodes.
 * - Preserves distinction between `"Xin Chen"` and `"Xinyi Chen"` / `"Xin-Yi Chen"` / `"Xin Yi Chen"`.
 * - Preserves distinction between initials-only `"X. Chen"` and full name `"Xin Chen"`.
 * - Safely merges `"Last, First"` with `"First Last"`, diacritics, case, and hyphenated given names (`"Wei-Ming Lin"` == `"Weiming Lin"`).
 */
export function normalizeExternalAuthor(raw: string): NormalizedExternalAuthor | null {
  const cleaned = cleanRawAuthorString(raw);
  if (!cleaned) return null;

  if (containsCjk(cleaned)) {
    const latinPart = extractLatinNameFromMixed(cleaned);
    const cjkPart = extractCjkNameFromMixed(cleaned);
    if (cjkPart && !latinPart) {
      return {
        primaryKey: `cjk:${normalizeCjkExact(cjkPart)}`,
        baseKey: null,
        middleInitial: null,
        isInitialsOnly: false,
        displayName: cjkPart,
        initialsCount: 0,
      };
    }
    if (!latinPart) {
      return {
        primaryKey: `cjk:${normalizeCjkExact(cleaned)}`,
        baseKey: null,
        middleInitial: null,
        isInitialsOnly: false,
        displayName: cleaned,
        initialsCount: 0,
      };
    }
    // Mixed CJK+Latin external author -> normalize by Latin form, preserve readable display
    const latinNorm = normalizeExternalAuthor(latinPart);
    if (latinNorm) {
      return { ...latinNorm, displayName: cleaned };
    }
  }

  const form = selectPrimaryExternalForm(cleaned);
  if (!form) {
    const folded = alphaOnlyFolded(cleaned);
    if (folded.length < 2) return null;
    return {
      primaryKey: `raw:${folded}`,
      baseKey: null,
      middleInitial: null,
      isInitialsOnly: false,
      displayName: cleaned,
      initialsCount: 0,
    };
  }

  if (isInitialsOnlyForm(form)) {
    const inits = getFormInitials(form).join("");
    return {
      primaryKey: `lat-init:${form.surname}|${inits}`,
      baseKey: null,
      middleInitial: null,
      isInitialsOnly: true,
      displayName: cleaned,
      initialsCount: inits.length,
    };
  }

  // Hyphenated compound given name ("Wei-Ming Lin") -> single compound given key
  if (form.hasHyphenInGiven) {
    return {
      primaryKey: `lat:${form.surname}|${form.givenJoined}`,
      baseKey: null,
      middleInitial: null,
      isInitialsOnly: false,
      displayName: cleaned,
      initialsCount: 0,
    };
  }

  if (form.givenParts.length === 1) {
    const key = `lat:${form.surname}|${form.givenParts[0]}`;
    return {
      primaryKey: key,
      baseKey: key,
      middleInitial: null,
      isInitialsOnly: false,
      displayName: cleaned,
      initialsCount: 0,
    };
  }

  // 2+ given parts without hyphen
  const first = form.givenParts[0];
  const second = form.givenParts[1];

  // Short 2-syllable East Asian unhyphenated given name like "Xin Yi Chen" -> compound "xinyi"
  if (form.givenParts.length === 2 && first.length <= 3 && second.length >= 2 && second.length <= 4) {
    return {
      primaryKey: `lat:${form.surname}|${form.givenJoined}`,
      baseKey: null,
      middleInitial: null,
      isInitialsOnly: false,
      displayName: cleaned,
      initialsCount: 0,
    };
  }

  // Single-letter middle initial ("Jennifer A. Doudna") or full Western middle name ("David John Miller")
  const baseKey = `lat:${form.surname}|${first}`;
  const midInit = second[0] || null;
  const primaryKey =
    second.length === 1
      ? `lat:${form.surname}|${first}|${second}`
      : `lat:${form.surname}|${form.givenParts.join("_")}`;

  return {
    primaryKey,
    baseKey,
    middleInitial: midInit,
    isInitialsOnly: false,
    displayName: cleaned,
    initialsCount: 0,
  };
}

function scoreDisplayNamePreference(name: string, count: number): number {
  let score = count * 2;
  // Prefer "First Last" over "Last, First"
  if (!name.includes(",")) score += 20;
  // Prefer mixed-case over ALL CAPS or all lowercase
  const hasUpper = /[A-Z]/.test(name);
  const hasLower = /[a-z]/.test(name);
  if (hasUpper && hasLower) score += 15;
  // Prefer fuller readable names (with middle initial / hyphen / diacritics)
  score += Math.min(name.length, 28) * 0.4;
  return score;
}

// ============================================================
// Paper Metadata & Deduplication Helpers
// ============================================================

export function extractPaperYear(paper: {
  year?: number | null;
  publishedDate?: string | null;
}): number | null {
  if (typeof paper.year === "number" && Number.isFinite(paper.year)) {
    const y = Math.trunc(paper.year);
    if (y >= 1900 && y <= 2100) return y;
  }
  const rawDate = (paper.publishedDate ?? "").trim();
  const m = /^(\d{4})/.exec(rawDate);
  if (m) {
    const y = Number(m[1]);
    if (y >= 1900 && y <= 2100) return y;
  }
  return null;
}

function normalizeDoi(doi?: string | null): string {
  if (!doi) return "";
  return doi
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .trim()
    .toLowerCase();
}

function getPaperCitationCount(paper: NetworkPaperInput): number | null {
  if (typeof paper.citationCount === "number" && Number.isFinite(paper.citationCount)) {
    return Math.max(0, Math.trunc(paper.citationCount));
  }
  if (typeof paper.citationsCount === "number" && Number.isFinite(paper.citationsCount)) {
    return Math.max(0, Math.trunc(paper.citationsCount));
  }
  return null;
}

interface DeduplicatedPaper {
  ref: ScholarNetworkPaperRef;
  linkedScholarIds: Set<string>;
}

function deduplicatePapers(papers: NetworkPaperInput[]): DeduplicatedPaper[] {
  const byKey = new Map<string, DeduplicatedPaper>();

  for (const p of papers) {
    const cleanDoi = normalizeDoi(p.doi);
    const cleanExt = (p.externalId ?? "").trim().toLowerCase();
    const dedupKey = cleanDoi
      ? `doi:${cleanDoi}`
      : cleanExt
        ? `ext:${cleanExt}`
        : `id:${p.id}`;

    const year = extractPaperYear(p);
    const cites = getPaperCitationCount(p);
    const cleanedAuthors = (p.authors ?? [])
      .map(cleanRawAuthorString)
      .filter((a) => a.length > 0);

    const existing = byKey.get(dedupKey);
    if (!existing) {
      const linkedScholarIds = new Set<string>();
      if (p.scholarId?.trim()) linkedScholarIds.add(p.scholarId.trim());
      byKey.set(dedupKey, {
        ref: {
          id: p.id,
          title: p.title?.trim() || "(Untitled)",
          venue: (p.venue ?? "").trim(),
          year,
          publishedDate: (p.publishedDate ?? "").trim(),
          doi: (p.doi ?? "").trim(),
          url: (p.url ?? "").trim(),
          pdfUrl: (p.pdfUrl ?? "").trim(),
          authors: cleanedAuthors,
          matchedTopics: [...new Set((p.matchedTopics ?? []).map((t) => t.trim()).filter(Boolean))],
          relevanceScore: typeof p.relevanceScore === "number" ? p.relevanceScore : 50,
          source: (p.source ?? "").trim(),
          citationCount: cites,
          journalMetrics: p.journalMetrics ?? null,
        },
        linkedScholarIds,
      });
    } else {
      if (p.scholarId?.trim()) existing.linkedScholarIds.add(p.scholarId.trim());
      if (cleanedAuthors.length > existing.ref.authors.length) {
        existing.ref.authors = cleanedAuthors;
      }
      if (!existing.ref.venue && p.venue?.trim()) existing.ref.venue = p.venue.trim();
      if (!existing.ref.doi && p.doi?.trim()) existing.ref.doi = p.doi.trim();
      if (!existing.ref.url && p.url?.trim()) existing.ref.url = p.url.trim();
      if (!existing.ref.pdfUrl && p.pdfUrl?.trim()) existing.ref.pdfUrl = p.pdfUrl.trim();
      if (!existing.ref.journalMetrics && p.journalMetrics) {
        existing.ref.journalMetrics = p.journalMetrics;
      }
      if (existing.ref.year === null && year !== null) existing.ref.year = year;
      if (
        (p.publishedDate ?? "").trim().length > existing.ref.publishedDate.length
      ) {
        existing.ref.publishedDate = (p.publishedDate ?? "").trim();
      }
      if (cites !== null) {
        existing.ref.citationCount =
          existing.ref.citationCount === null
            ? cites
            : Math.max(existing.ref.citationCount, cites);
      }
      if (typeof p.relevanceScore === "number") {
        existing.ref.relevanceScore = Math.max(existing.ref.relevanceScore, p.relevanceScore);
      }
      if (p.matchedTopics && p.matchedTopics.length > 0) {
        const merged = new Set(existing.ref.matchedTopics);
        for (const t of p.matchedTopics) {
          const ct = t.trim();
          if (ct) merged.add(ct);
        }
        existing.ref.matchedTopics = [...merged];
      }
    }
  }

  return [...byKey.values()];
}

function comparePaperRefsDesc(a: ScholarNetworkPaperRef, b: ScholarNetworkPaperRef): number {
  const ya = a.year ?? 0;
  const yb = b.year ?? 0;
  if (yb !== ya) return yb - ya;
  const da = a.publishedDate || "";
  const db = b.publishedDate || "";
  if (db !== da) return db.localeCompare(da);
  return a.title.localeCompare(b.title);
}

// ============================================================
// Tracked Scholar Alias Indexing & Matching
// ============================================================

interface TrackedScholarProfile {
  scholar: NetworkScholarInput;
  nodeId: string;
  aliases: string[];
  hasLatinAlias: boolean;
  defaultResearchLines: string[];
}

function buildTrackedProfiles(scholars: NetworkScholarInput[]): TrackedScholarProfile[] {
  return scholars.map((scholar) => {
    const aliasSet = new Set<string>();
    const rawName = scholar.name.trim();
    if (rawName) aliasSet.add(rawName);

    const extractedLatin = extractLatinNameFromMixed(rawName);
    if (extractedLatin) aliasSet.add(extractedLatin);

    const extractedCjk = extractCjkNameFromMixed(rawName);
    if (extractedCjk) aliasSet.add(extractedCjk);

    for (const pmAlias of extractAliasesFromPubMedQuery(scholar.pubmedQuery)) {
      aliasSet.add(pmAlias);
    }

    const aliases = [...aliasSet];
    const hasLatinAlias = aliases.some((a) => !containsCjk(a) && parseLatinNameForms(a).length > 0);

    const defaultLines: string[] = [];
    if (scholar.researchFocus?.trim()) {
      for (const part of scholar.researchFocus.split(/[/,，·;；|]+/)) {
        const clean = part.trim();
        if (clean && !defaultLines.includes(clean)) defaultLines.push(clean);
      }
    }
    if (scholar.tags && scholar.tags.length > 0) {
      for (const tag of scholar.tags) {
        const clean = tag.trim();
        if (clean && !defaultLines.includes(clean)) defaultLines.push(clean);
      }
    }

    return {
      scholar,
      nodeId: `tracked:${scholar.id}`,
      aliases,
      hasLatinAlias,
      defaultResearchLines: defaultLines,
    };
  });
}

function bestMatchTierForProfile(authorName: string, profile: TrackedScholarProfile): AuthorNameMatchTier {
  let best: AuthorNameMatchTier = AUTHOR_MATCH_NONE;
  for (const alias of profile.aliases) {
    const tier = matchAuthorNames(authorName, alias);
    if (tier > best) {
      best = tier;
      if (best === AUTHOR_MATCH_EXACT) return best;
    }
  }
  return best;
}

interface AuthorResolutionCandidate {
  rawName: string;
  matchedTrackedId: string | null;
  matchedTier: AuthorNameMatchTier;
  extNorm: NormalizedExternalAuthor | null;
}

function getInitialLength(rawName: string): number {
  const forms = parseLatinNameForms(rawName);
  for (const f of forms) {
    if (isInitialsOnlyForm(f)) {
      return getFormInitials(f).length;
    }
  }
  return 0;
}

// ============================================================
// Main Graph Builder
// ============================================================

export function buildScholarNetwork(
  scholars: NetworkScholarInput[],
  papers: NetworkPaperInput[],
  filter: ScholarNetworkFilter = {},
): ScholarNetworkGraph {
  const scope: ScholarNetworkScope = filter.scope?.trim() || "global";
  const minCoauthoredPapers = Math.max(1, Math.trunc(filter.minCoauthoredPapers ?? 1));
  const yearFrom = typeof filter.yearFrom === "number" && Number.isFinite(filter.yearFrom)
    ? Math.trunc(filter.yearFrom)
    : null;
  const yearTo = typeof filter.yearTo === "number" && Number.isFinite(filter.yearTo)
    ? Math.trunc(filter.yearTo)
    : null;
  const maxNodes = Math.max(2, Math.trunc(filter.maxNodes ?? 80));

  const emptyStats = (
    availableYears: number[] = [],
  ): ScholarNetworkStats => ({
    trackedScholarsInGraph: 0,
    externalCollaborators: 0,
    totalNodes: 0,
    totalNodesBeforeCap: 0,
    truncatedNodeCount: 0,
    totalEdges: 0,
    papersConsidered: 0,
    directTrackedBridges: 0,
    bridgeCollaborators: 0,
    totalBridgeSignals: 0,
    maxEdgeWeight: 0,
    maxNodePapers: 0,
    availableMinYear: availableYears.length > 0 ? availableYears[0] : null,
    availableMaxYear: availableYears.length > 0 ? availableYears[availableYears.length - 1] : null,
    availableYears,
    topCollaborators: [],
    strongestPairs: [],
  });

  if (scholars.length === 0) {
    return {
      scope,
      egoNodeId: null,
      nodes: [],
      edges: [],
      stats: emptyStats(),
      emptyReason: "no_scholars",
    };
  }

  const profiles = buildTrackedProfiles(scholars);
  const profileByScholarId = new Map<string, TrackedScholarProfile>();
  const profileByNodeId = new Map<string, TrackedScholarProfile>();
  for (const p of profiles) {
    profileByScholarId.set(p.scholar.id, p);
    profileByNodeId.set(p.nodeId, p);
  }

  const egoProfile = scope !== "global" ? profileByScholarId.get(scope) ?? null : null;
  const egoNodeId = egoProfile ? egoProfile.nodeId : null;

  const dedupedPapers = deduplicatePapers(papers);

  // Collect all available years across deduplicated papers (for year filter UI)
  const allYearSet = new Set<number>();
  for (const dp of dedupedPapers) {
    if (dp.ref.year !== null) allYearSet.add(dp.ref.year);
  }
  const availableYears = [...allYearSet].sort((a, b) => a - b);

  if (dedupedPapers.length === 0) {
    return {
      scope,
      egoNodeId,
      nodes: [],
      edges: [],
      stats: emptyStats(availableYears),
      emptyReason: "no_papers",
    };
  }

  // Step 1: Resolve raw authors on each paper against tracked scholars & external normalizer
  const perPaperCandidates = new Map<DeduplicatedPaper, AuthorResolutionCandidate[]>();
  const baseKeyMiddleInitials = new Map<string, Set<string>>();

  for (const dp of dedupedPapers) {
    // First pass: evaluate all tracked scholar match tiers for each author on this paper
    const rawCandidates: Array<{
      rawName: string;
      matches: Array<{ profile: TrackedScholarProfile; tier: AuthorNameMatchTier }>;
      extNorm: NormalizedExternalAuthor | null;
    }> = [];

    for (const rawName of dp.ref.authors) {
      const matches: Array<{ profile: TrackedScholarProfile; tier: AuthorNameMatchTier }> = [];
      for (const profile of profiles) {
        const tier = bestMatchTierForProfile(rawName, profile);
        if (tier > AUTHOR_MATCH_NONE) {
          matches.push({ profile, tier });
        }
      }
      const extNorm = normalizeExternalAuthor(rawName);
      rawCandidates.push({ rawName, matches, extNorm });
    }

    // Track the strongest tier achieved for each tracked scholar on this paper
    const bestTierOnPaperByScholar = new Map<string, AuthorNameMatchTier>();
    for (const cand of rawCandidates) {
      for (const m of cand.matches) {
        const prev = bestTierOnPaperByScholar.get(m.profile.scholar.id) ?? AUTHOR_MATCH_NONE;
        if (m.tier > prev) {
          bestTierOnPaperByScholar.set(m.profile.scholar.id, m.tier);
        }
      }
    }

    const resolvedList: AuthorResolutionCandidate[] = [];
    for (const cand of rawCandidates) {
      let chosenProfile: TrackedScholarProfile | null = null;
      let chosenTier: AuthorNameMatchTier = AUTHOR_MATCH_NONE;

      // Sort candidate tracked matches: highest tier first, then paper-owner tie-breaker
      const sortedMatches = [...cand.matches].sort((a, b) => {
        if (b.tier !== a.tier) return b.tier - a.tier;
        const aOwns = dp.linkedScholarIds.has(a.profile.scholar.id) ? 1 : 0;
        const bOwns = dp.linkedScholarIds.has(b.profile.scholar.id) ? 1 : 0;
        return bOwns - aOwns;
      });

      for (const m of sortedMatches) {
        if (m.tier >= AUTHOR_MATCH_MIDDLE_EXPANDED) {
          chosenProfile = m.profile;
          chosenTier = m.tier;
          break;
        }
        if (m.tier === AUTHOR_MATCH_INITIAL_ONLY) {
          const paperMaxTier = bestTierOnPaperByScholar.get(m.profile.scholar.id) ?? AUTHOR_MATCH_NONE;
          // Do not let an initial-only author steal or duplicate a stronger full-name match on the same paper
          if (paperMaxTier >= AUTHOR_MATCH_MIDDLE_EXPANDED) continue;

          const ownsPaper = dp.linkedScholarIds.has(m.profile.scholar.id);
          const initLen = getInitialLength(cand.rawName);
          const uniqueInitialMatch =
            sortedMatches.filter((x) => x.tier === AUTHOR_MATCH_INITIAL_ONLY).length === 1;

          if (ownsPaper || (initLen >= 2 && uniqueInitialMatch)) {
            chosenProfile = m.profile;
            chosenTier = m.tier;
            break;
          }
        }
      }

      if (!chosenProfile && cand.extNorm?.baseKey && cand.extNorm.middleInitial) {
        let set = baseKeyMiddleInitials.get(cand.extNorm.baseKey);
        if (!set) {
          set = new Set<string>();
          baseKeyMiddleInitials.set(cand.extNorm.baseKey, set);
        }
        set.add(cand.extNorm.middleInitial);
      }

      resolvedList.push({
        rawName: cand.rawName,
        matchedTrackedId: chosenProfile ? chosenProfile.scholar.id : null,
        matchedTier: chosenTier,
        extNorm: cand.extNorm,
      });
    }

    perPaperCandidates.set(dp, resolvedList);
  }

  // Step 2: Conservative middle-initial consolidation map for external authors
  // Only merge "First M. Last" with "First Last" when at most ONE distinct middle initial exists for that baseKey.
  const canConsolidateBaseKey = new Set<string>();
  for (const [baseKey, midSet] of baseKeyMiddleInitials.entries()) {
    if (midSet.size <= 1) {
      canConsolidateBaseKey.add(baseKey);
    }
  }

  function resolveExternalCanonicalKey(norm: NormalizedExternalAuthor): string {
    if (norm.baseKey && canConsolidateBaseKey.has(norm.baseKey)) {
      return `ext:${norm.baseKey}`;
    }
    return `ext:${norm.primaryKey}`;
  }

  // Step 3: Infer Latin external-key alias for pure-CJK tracked scholars (when unambiguous across >= 2 papers)
  const inferredExtKeyToScholarId = new Map<string, string>();
  for (const profile of profiles) {
    if (profile.hasLatinAlias) continue;
    const unmatchedOwnPapers = dedupedPapers.filter((dp) => {
      if (!dp.linkedScholarIds.has(profile.scholar.id)) return false;
      const list = perPaperCandidates.get(dp) ?? [];
      return !list.some((c) => c.matchedTrackedId === profile.scholar.id);
    });
    if (unmatchedOwnPapers.length < 2) continue;

    const extFreq = new Map<string, number>();
    for (const dp of unmatchedOwnPapers) {
      const seenInPaper = new Set<string>();
      for (const c of perPaperCandidates.get(dp) ?? []) {
        if (c.matchedTrackedId || !c.extNorm) continue;
        const key = resolveExternalCanonicalKey(c.extNorm);
        if (!seenInPaper.has(key)) {
          seenInPaper.add(key);
          extFreq.set(key, (extFreq.get(key) ?? 0) + 1);
        }
      }
    }
    const ranked = [...extFreq.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length > 0) {
      const [topKey, topCount] = ranked[0];
      const secondCount = ranked[1]?.[1] ?? 0;
      const threshold = Math.ceil(unmatchedOwnPapers.length * 0.8);
      if (topCount >= threshold && topCount > secondCount && !inferredExtKeyToScholarId.has(topKey)) {
        inferredExtKeyToScholarId.set(topKey, profile.scholar.id);
      }
    }
  }

  // Step 4: Resolve final participant node IDs per paper
  interface ResolvedPaperRecord {
    paper: DeduplicatedPaper;
    participantIds: string[];
    rawNamesByNodeId: Map<string, string[]>;
  }

  const allResolvedPapers: ResolvedPaperRecord[] = [];
  const externalRawNameCounts = new Map<string, Map<string, number>>();

  for (const dp of dedupedPapers) {
    const candidates = perPaperCandidates.get(dp) ?? [];
    const participantSet = new Set<string>();
    const rawNamesByNodeId = new Map<string, string[]>();

    for (const c of candidates) {
      let nodeId: string | null = null;
      if (c.matchedTrackedId) {
        nodeId = `tracked:${c.matchedTrackedId}`;
      } else if (c.extNorm) {
        const extKey = resolveExternalCanonicalKey(c.extNorm);
        const inferredScholarId = inferredExtKeyToScholarId.get(extKey);
        if (inferredScholarId) {
          nodeId = `tracked:${inferredScholarId}`;
        } else {
          nodeId = extKey;
          let countMap = externalRawNameCounts.get(extKey);
          if (!countMap) {
            countMap = new Map<string, number>();
            externalRawNameCounts.set(extKey, countMap);
          }
          countMap.set(c.extNorm.displayName, (countMap.get(c.extNorm.displayName) ?? 0) + 1);
        }
      }

      if (nodeId) {
        participantSet.add(nodeId);
        let list = rawNamesByNodeId.get(nodeId);
        if (!list) {
          list = [];
          rawNamesByNodeId.set(nodeId, list);
        }
        if (!list.includes(c.rawName)) list.push(c.rawName);
      }
    }

    // Ensure papers explicitly linked to a tracked scholar via scholarId connect that scholar
    // (e.g. pure-CJK scholar whose single Latin paper doesn't carry a Chinese name)
    for (const sid of dp.linkedScholarIds) {
      if (!profileByScholarId.has(sid)) continue;
      const tNodeId = `tracked:${sid}`;
      if (!participantSet.has(tNodeId)) {
        if (participantSet.size === 1) {
          // Single-author paper assigned to this scholar -> that author IS the scholar
          const onlyId = [...participantSet][0];
          if (!onlyId.startsWith("tracked:")) {
            participantSet.delete(onlyId);
            participantSet.add(tNodeId);
          } else {
            participantSet.add(tNodeId);
          }
        } else if (participantSet.size >= 2) {
          participantSet.add(tNodeId);
        }
      }
    }

    allResolvedPapers.push({
      paper: dp,
      participantIds: [...participantSet],
      rawNamesByNodeId,
    });
  }

  // Filter papers to the requested scope BEFORE year filtering to detect empty reasons accurately
  const scopePapers = allResolvedPapers.filter((rec) => {
    if (egoNodeId) {
      return rec.participantIds.includes(egoNodeId);
    }
    // Global scope: include papers involving at least one tracked scholar
    return rec.participantIds.some((id) => id.startsWith("tracked:"));
  });

  if (scopePapers.length === 0) {
    return {
      scope,
      egoNodeId,
      nodes: [],
      edges: [],
      stats: emptyStats(availableYears),
      emptyReason: "no_papers",
    };
  }

  const scopePapersWithCoauthors = scopePapers.filter((rec) => rec.participantIds.length >= 2);
  if (scopePapersWithCoauthors.length === 0) {
    return {
      scope,
      egoNodeId,
      nodes: [],
      edges: [],
      stats: emptyStats(availableYears),
      emptyReason: "no_coauthors",
    };
  }

  // Apply Year Range filter
  const filteredPapers = scopePapersWithCoauthors.filter((rec) => {
    const y = rec.paper.ref.year;
    if (yearFrom !== null && (y === null || y < yearFrom)) return false;
    if (yearTo !== null && (y === null || y > yearTo)) return false;
    return true;
  });

  if (filteredPapers.length === 0) {
    return {
      scope,
      egoNodeId,
      nodes: [],
      edges: [],
      stats: emptyStats(availableYears),
      emptyReason: "filtered_out",
    };
  }

  // Pick cleanest display name for every external canonical node
  const externalDisplayNames = new Map<string, { displayName: string; aliases: string[] }>();
  for (const [extKey, countMap] of externalRawNameCounts.entries()) {
    const variants = [...countMap.entries()].sort((a, b) => {
      const sa = scoreDisplayNamePreference(a[0], a[1]);
      const sb = scoreDisplayNamePreference(b[0], b[1]);
      return sb - sa || a[0].localeCompare(b[0]);
    });
    const best = variants[0]?.[0] ?? extKey.replace(/^ext:/, "");
    const aliases = variants.slice(1).map(([n]) => n);
    externalDisplayNames.set(extKey, { displayName: best, aliases });
  }

  // Step 5: Accumulate raw nodes and co-authorship edges
  interface MutableNodeAcc {
    id: string;
    isTracked: boolean;
    scholarId: string | null;
    papers: ScholarNetworkPaperRef[];
    paperIdSet: Set<string>;
    aliases: Set<string>;
    topicCounts: Map<string, number>;
    paperCitationsSum: number;
    hasAnyPaperCitation: boolean;
    recentYear: number | null;
    earliestYear: number | null;
  }

  interface MutableEdgeAcc {
    id: string;
    source: string;
    target: string;
    papers: ScholarNetworkPaperRef[];
    paperIdSet: Set<string>;
    latestYear: number | null;
    earliestYear: number | null;
  }

  const nodeAccMap = new Map<string, MutableNodeAcc>();
  const edgeAccMap = new Map<string, MutableEdgeAcc>();

  function getOrCreateNodeAcc(nodeId: string): MutableNodeAcc {
    let acc = nodeAccMap.get(nodeId);
    if (!acc) {
      const profile = profileByNodeId.get(nodeId);
      acc = {
        id: nodeId,
        isTracked: Boolean(profile),
        scholarId: profile ? profile.scholar.id : null,
        papers: [],
        paperIdSet: new Set<string>(),
        aliases: new Set<string>(),
        topicCounts: new Map<string, number>(),
        paperCitationsSum: 0,
        hasAnyPaperCitation: false,
        recentYear: null,
        earliestYear: null,
      };
      nodeAccMap.set(nodeId, acc);
    }
    return acc;
  }

  function addEdgePaper(u: string, v: string, paperRef: ScholarNetworkPaperRef) {
    if (u === v) return;
    const [source, target] = u < v ? [u, v] : [v, u];
    const edgeId = `${source}--${target}`;
    let edge = edgeAccMap.get(edgeId);
    if (!edge) {
      edge = {
        id: edgeId,
        source,
        target,
        papers: [],
        paperIdSet: new Set<string>(),
        latestYear: null,
        earliestYear: null,
      };
      edgeAccMap.set(edgeId, edge);
    }
    if (!edge.paperIdSet.has(paperRef.id)) {
      edge.paperIdSet.add(paperRef.id);
      edge.papers.push(paperRef);
      if (paperRef.year !== null) {
        edge.latestYear =
          edge.latestYear === null ? paperRef.year : Math.max(edge.latestYear, paperRef.year);
        edge.earliestYear =
          edge.earliestYear === null ? paperRef.year : Math.min(edge.earliestYear, paperRef.year);
      }
    }
  }

  for (const rec of filteredPapers) {
    const pRef = rec.paper.ref;
    const participants = rec.participantIds;

    for (const nodeId of participants) {
      const acc = getOrCreateNodeAcc(nodeId);
      if (!acc.paperIdSet.has(pRef.id)) {
        acc.paperIdSet.add(pRef.id);
        acc.papers.push(pRef);
        if (pRef.year !== null) {
          acc.recentYear =
            acc.recentYear === null ? pRef.year : Math.max(acc.recentYear, pRef.year);
          acc.earliestYear =
            acc.earliestYear === null ? pRef.year : Math.min(acc.earliestYear, pRef.year);
        }
        if (pRef.citationCount !== null) {
          acc.paperCitationsSum += pRef.citationCount;
          acc.hasAnyPaperCitation = true;
        }
        for (const topic of pRef.matchedTopics) {
          acc.topicCounts.set(topic, (acc.topicCounts.get(topic) ?? 0) + 1);
        }
      }
      for (const rawAlias of rec.rawNamesByNodeId.get(nodeId) ?? []) {
        acc.aliases.add(rawAlias);
      }
    }

    if (participants.length <= LARGE_PAPER_AUTHOR_THRESHOLD) {
      for (let i = 0; i < participants.length; i += 1) {
        for (let j = i + 1; j < participants.length; j += 1) {
          addEdgePaper(participants[i], participants[j], pRef);
        }
      }
    } else {
      // Large consortium paper safeguard: connect tracked scholars to everyone, plus core first-10 & last-5 authors
      const trackedSet = new Set(participants.filter((id) => id.startsWith("tracked:")));
      const coreIndices = new Set<number>();
      for (let i = 0; i < Math.min(10, participants.length); i += 1) coreIndices.add(i);
      for (let i = Math.max(0, participants.length - 5); i < participants.length; i += 1) {
        coreIndices.add(i);
      }
      const coreList = [...coreIndices].map((i) => participants[i]);
      for (const tid of trackedSet) {
        for (const other of participants) {
          if (tid !== other) addEdgePaper(tid, other, pRef);
        }
      }
      for (let i = 0; i < coreList.length; i += 1) {
        for (let j = i + 1; j < coreList.length; j += 1) {
          addEdgePaper(coreList[i], coreList[j], pRef);
        }
      }
    }
  }

  // Step 6: Apply minimum co-authored papers threshold
  let survivingEdges = [...edgeAccMap.values()].filter(
    (e) => e.papers.length >= minCoauthoredPapers,
  );

  // In Ego mode, restrict to ego node + direct co-authors of ego (whose ego-edge meets threshold)
  if (egoNodeId) {
    const egoNeighbors = new Set<string>();
    for (const e of survivingEdges) {
      if (e.source === egoNodeId) egoNeighbors.add(e.target);
      else if (e.target === egoNodeId) egoNeighbors.add(e.source);
    }
    if (egoNeighbors.size === 0) {
      return {
        scope,
        egoNodeId,
        nodes: [],
        edges: [],
        stats: emptyStats(availableYears),
        emptyReason: "filtered_out",
      };
    }
    const allowedInEgo = new Set<string>([egoNodeId, ...egoNeighbors]);
    survivingEdges = survivingEdges.filter(
      (e) => allowedInEgo.has(e.source) && allowedInEgo.has(e.target),
    );
  }

  if (survivingEdges.length === 0) {
    return {
      scope,
      egoNodeId,
      nodes: [],
      edges: [],
      stats: emptyStats(availableYears),
      emptyReason: "filtered_out",
    };
  }

  // Build preliminary adjacency to identify connected nodes, bridge collaborators, and importance scores
  const prelimNodeIds = new Set<string>();
  const prelimDegree = new Map<string, number>();
  const prelimWeightedDegree = new Map<string, number>();
  const prelimConnectedTracked = new Map<string, Set<string>>();
  const prelimWeightToTracked = new Map<string, number>();
  const prelimWeightToEgo = new Map<string, number>();

  for (const e of survivingEdges) {
    const w = e.papers.length;
    prelimNodeIds.add(e.source);
    prelimNodeIds.add(e.target);
    prelimDegree.set(e.source, (prelimDegree.get(e.source) ?? 0) + 1);
    prelimDegree.set(e.target, (prelimDegree.get(e.target) ?? 0) + 1);
    prelimWeightedDegree.set(e.source, (prelimWeightedDegree.get(e.source) ?? 0) + w);
    prelimWeightedDegree.set(e.target, (prelimWeightedDegree.get(e.target) ?? 0) + w);

    const srcTracked = profileByNodeId.get(e.source);
    const tgtTracked = profileByNodeId.get(e.target);
    if (srcTracked) {
      let s = prelimConnectedTracked.get(e.target);
      if (!s) {
        s = new Set<string>();
        prelimConnectedTracked.set(e.target, s);
      }
      s.add(srcTracked.scholar.id);
      prelimWeightToTracked.set(e.target, (prelimWeightToTracked.get(e.target) ?? 0) + w);
    }
    if (tgtTracked) {
      let s = prelimConnectedTracked.get(e.source);
      if (!s) {
        s = new Set<string>();
        prelimConnectedTracked.set(e.source, s);
      }
      s.add(tgtTracked.scholar.id);
      prelimWeightToTracked.set(e.source, (prelimWeightToTracked.get(e.source) ?? 0) + w);
    }
    if (egoNodeId) {
      if (e.source === egoNodeId) prelimWeightToEgo.set(e.target, w);
      else if (e.target === egoNodeId) prelimWeightToEgo.set(e.source, w);
    }
  }

  const totalNodesBeforeCap = prelimNodeIds.size;

  // Step 7: Apply maxNodes cap prioritizing: Ego -> Tracked -> Bridge Collaborators -> Strongest External Collaborators
  let retainedNodeIds: Set<string>;
  if (totalNodesBeforeCap <= maxNodes) {
    retainedNodeIds = new Set(prelimNodeIds);
  } else {
    const rankedNodeIds = [...prelimNodeIds].sort((a, b) => {
      if (egoNodeId) {
        if (a === egoNodeId) return -1;
        if (b === egoNodeId) return 1;
      }
      const aTracked = profileByNodeId.has(a) ? 1 : 0;
      const bTracked = profileByNodeId.has(b) ? 1 : 0;
      if (bTracked !== aTracked) return bTracked - aTracked;

      const aTrackedConn = prelimConnectedTracked.get(a)?.size ?? 0;
      const bTrackedConn = prelimConnectedTracked.get(b)?.size ?? 0;
      const aBridge = !aTracked && aTrackedConn >= 2 ? 1 : 0;
      const bBridge = !bTracked && bTrackedConn >= 2 ? 1 : 0;
      if (bBridge !== aBridge) return bBridge - aBridge;
      if (aBridge && bBridge && bTrackedConn !== aTrackedConn) return bTrackedConn - aTrackedConn;

      if (egoNodeId) {
        const aEgoW = prelimWeightToEgo.get(a) ?? 0;
        const bEgoW = prelimWeightToEgo.get(b) ?? 0;
        if (bEgoW !== aEgoW) return bEgoW - aEgoW;
      }

      const aTrW = prelimWeightToTracked.get(a) ?? 0;
      const bTrW = prelimWeightToTracked.get(b) ?? 0;
      if (bTrW !== aTrW) return bTrW - aTrW;

      const aPapers = nodeAccMap.get(a)?.papers.length ?? 0;
      const bPapers = nodeAccMap.get(b)?.papers.length ?? 0;
      if (bPapers !== aPapers) return bPapers - aPapers;

      const aDeg = prelimDegree.get(a) ?? 0;
      const bDeg = prelimDegree.get(b) ?? 0;
      if (bDeg !== aDeg) return bDeg - aDeg;

      const aYear = nodeAccMap.get(a)?.recentYear ?? 0;
      const bYear = nodeAccMap.get(b)?.recentYear ?? 0;
      if (bYear !== aYear) return bYear - aYear;

      return a.localeCompare(b);
    });
    retainedNodeIds = new Set(rankedNodeIds.slice(0, maxNodes));
  }

  // Filter edges to retained nodes and prune any nodes that became isolated after capping
  const finalRawEdges = survivingEdges.filter(
    (e) => retainedNodeIds.has(e.source) && retainedNodeIds.has(e.target),
  );
  const connectedFinalIds = new Set<string>();
  for (const e of finalRawEdges) {
    connectedFinalIds.add(e.source);
    connectedFinalIds.add(e.target);
  }
  if (egoNodeId && retainedNodeIds.has(egoNodeId)) {
    connectedFinalIds.add(egoNodeId);
  }

  // Step 8: Compute final metrics, bridge flags, and sorted neighbor/paper lists
  const finalConnectedTracked = new Map<string, Set<string>>();
  for (const e of finalRawEdges) {
    const srcProf = profileByNodeId.get(e.source);
    const tgtProf = profileByNodeId.get(e.target);
    if (srcProf) {
      let s = finalConnectedTracked.get(e.target);
      if (!s) {
        s = new Set<string>();
        finalConnectedTracked.set(e.target, s);
      }
      s.add(srcProf.scholar.id);
    }
    if (tgtProf) {
      let s = finalConnectedTracked.get(e.source);
      if (!s) {
        s = new Set<string>();
        finalConnectedTracked.set(e.source, s);
      }
      s.add(tgtProf.scholar.id);
    }
  }

  function getNodeDisplayName(nodeId: string): string {
    const prof = profileByNodeId.get(nodeId);
    if (prof) return prof.scholar.name.trim();
    return externalDisplayNames.get(nodeId)?.displayName ?? nodeId.replace(/^ext:/, "");
  }

  function isBridgeCollaboratorId(nodeId: string): boolean {
    if (profileByNodeId.has(nodeId)) return false;
    return (finalConnectedTracked.get(nodeId)?.size ?? 0) >= 2;
  }

  const finalEdges: ScholarNetworkEdge[] = finalRawEdges
    .map((e) => {
      const srcTracked = profileByNodeId.has(e.source);
      const tgtTracked = profileByNodeId.has(e.target);
      const isDirectTrackedBridge = srcTracked && tgtTracked;
      const isBridge =
        isDirectTrackedBridge ||
        (srcTracked && isBridgeCollaboratorId(e.target)) ||
        (tgtTracked && isBridgeCollaboratorId(e.source));

      const sortedPapers = [...e.papers].sort(comparePaperRefsDesc);
      return {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceName: getNodeDisplayName(e.source),
        targetName: getNodeDisplayName(e.target),
        weight: sortedPapers.length,
        latestYear: e.latestYear,
        earliestYear: e.earliestYear,
        isDirectTrackedBridge,
        isBridge,
        papers: sortedPapers,
      };
    })
    .sort((a, b) => {
      if (b.weight !== a.weight) return b.weight - a.weight;
      if (a.isDirectTrackedBridge !== b.isDirectTrackedBridge) {
        return a.isDirectTrackedBridge ? -1 : 1;
      }
      return (b.latestYear ?? 0) - (a.latestYear ?? 0) || a.id.localeCompare(b.id);
    });

  // Build neighbor lists from finalEdges
  const neighborMap = new Map<string, ScholarNetworkNeighborSummary[]>();
  for (const e of finalEdges) {
    const pushNeighbor = (from: string, to: string, toName: string) => {
      let arr = neighborMap.get(from);
      if (!arr) {
        arr = [];
        neighborMap.set(from, arr);
      }
      arr.push({
        nodeId: to,
        name: toName,
        isTracked: profileByNodeId.has(to),
        isBridgeCollaborator: isBridgeCollaboratorId(to),
        weight: e.weight,
        latestYear: e.latestYear,
        isBridge: e.isBridge,
        edgeId: e.id,
      });
    };
    pushNeighbor(e.source, e.target, e.targetName);
    pushNeighbor(e.target, e.source, e.sourceName);
  }

  const finalNodes: ScholarNetworkNode[] = [...connectedFinalIds]
    .map((nodeId) => {
      const acc = nodeAccMap.get(nodeId)!;
      const prof = profileByNodeId.get(nodeId);
      const displayName = getNodeDisplayName(nodeId);
      const neighbors = (neighborMap.get(nodeId) ?? []).sort(
        (a, b) =>
          b.weight - a.weight ||
          (b.isTracked ? 1 : 0) - (a.isTracked ? 1 : 0) ||
          (b.latestYear ?? 0) - (a.latestYear ?? 0) ||
          a.name.localeCompare(b.name),
      );
      const weightedDegree = neighbors.reduce((sum, n) => sum + n.weight, 0);

      const topicEntries = [...acc.topicCounts.entries()].sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      );
      const researchLines =
        topicEntries.length > 0
          ? topicEntries.map(([t]) => t)
          : prof
            ? prof.defaultResearchLines
            : [];
      const primaryResearchLine = researchLines[0] ?? "";

      const aliasList = [...acc.aliases].filter(
        (a) => a.toLowerCase() !== displayName.toLowerCase(),
      );
      const connectedTrackedScholarIds = [...(finalConnectedTracked.get(nodeId) ?? [])];
      const bridgeCollab = !prof && connectedTrackedScholarIds.length >= 2;

      const totalCitations = prof
        ? typeof prof.scholar.citationsCount === "number" && prof.scholar.citationsCount > 0
          ? prof.scholar.citationsCount
          : acc.hasAnyPaperCitation
            ? acc.paperCitationsSum
            : prof.scholar.citationsCount ?? null
        : acc.hasAnyPaperCitation
          ? acc.paperCitationsSum
          : null;

      return {
        id: nodeId,
        name: displayName,
        aliases: aliasList,
        isTracked: Boolean(prof),
        scholarId: prof ? prof.scholar.id : null,
        affiliation: prof?.scholar.affiliation?.trim() ?? "",
        avatarUrl: prof?.scholar.avatarUrl?.trim() ?? "",
        hIndex: prof && typeof prof.scholar.hIndex === "number" ? prof.scholar.hIndex : null,
        worksCount:
          prof && typeof prof.scholar.worksCount === "number" ? prof.scholar.worksCount : null,
        totalCitations,
        paperCount: acc.papers.length,
        degree: neighbors.length,
        weightedDegree,
        recentYear: acc.recentYear,
        earliestYear: acc.earliestYear,
        researchLine: primaryResearchLine,
        researchLines: researchLines.slice(0, 5),
        isBridgeCollaborator: bridgeCollab,
        connectedTrackedScholarIds,
        isEgoCenter: nodeId === egoNodeId,
        topCoauthors: neighbors,
        papers: [...acc.papers].sort(comparePaperRefsDesc),
      };
    })
    .sort((a, b) => {
      if (a.isEgoCenter !== b.isEgoCenter) return a.isEgoCenter ? -1 : 1;
      if (a.isTracked !== b.isTracked) return a.isTracked ? -1 : 1;
      if (a.isBridgeCollaborator !== b.isBridgeCollaborator) {
        return a.isBridgeCollaborator ? -1 : 1;
      }
      if (b.paperCount !== a.paperCount) return b.paperCount - a.paperCount;
      if (b.degree !== a.degree) return b.degree - a.degree;
      return a.name.localeCompare(b.name);
    });

  // Compute Overview Stats
  const trackedScholarsInGraph = finalNodes.filter((n) => n.isTracked).length;
  const externalCollaborators = finalNodes.length - trackedScholarsInGraph;
  const directTrackedBridges = finalEdges.filter((e) => e.isDirectTrackedBridge).length;
  const bridgeCollaborators = finalNodes.filter((n) => n.isBridgeCollaborator).length;
  const maxEdgeWeight = finalEdges.reduce((m, e) => Math.max(m, e.weight), 1);
  const maxNodePapers = finalNodes.reduce((m, n) => Math.max(m, n.paperCount), 1);

  const topCollaborators = [...finalNodes]
    .filter((n) => !n.isEgoCenter)
    .sort((a, b) => {
      if (a.isBridgeCollaborator !== b.isBridgeCollaborator) {
        return a.isBridgeCollaborator ? -1 : 1;
      }
      if (b.weightedDegree !== a.weightedDegree) return b.weightedDegree - a.weightedDegree;
      if (b.paperCount !== a.paperCount) return b.paperCount - a.paperCount;
      return b.degree - a.degree || a.name.localeCompare(b.name);
    })
    .slice(0, 8)
    .map((n) => ({
      nodeId: n.id,
      name: n.name,
      isTracked: n.isTracked,
      isBridgeCollaborator: n.isBridgeCollaborator,
      paperCount: n.paperCount,
      degree: n.degree,
      connectedTrackedCount: n.connectedTrackedScholarIds.length,
      researchLine: n.researchLine,
    }));

  const strongestPairs = finalEdges.slice(0, 8).map((e) => ({
    edgeId: e.id,
    sourceId: e.source,
    targetId: e.target,
    sourceName: e.sourceName,
    targetName: e.targetName,
    weight: e.weight,
    latestYear: e.latestYear,
    isDirectTrackedBridge: e.isDirectTrackedBridge,
    isBridge: e.isBridge,
  }));

  return {
    scope,
    egoNodeId,
    nodes: finalNodes,
    edges: finalEdges,
    stats: {
      trackedScholarsInGraph,
      externalCollaborators,
      totalNodes: finalNodes.length,
      totalNodesBeforeCap,
      truncatedNodeCount: Math.max(0, totalNodesBeforeCap - finalNodes.length),
      totalEdges: finalEdges.length,
      papersConsidered: filteredPapers.length,
      directTrackedBridges,
      bridgeCollaborators,
      totalBridgeSignals: directTrackedBridges + bridgeCollaborators,
      maxEdgeWeight,
      maxNodePapers,
      availableMinYear: availableYears.length > 0 ? availableYears[0] : null,
      availableMaxYear: availableYears.length > 0 ? availableYears[availableYears.length - 1] : null,
      availableYears,
      topCollaborators,
      strongestPairs,
    },
    emptyReason: finalNodes.length === 0 ? "filtered_out" : null,
  };
}

/**
 * Searches nodes in a constructed graph by display name, aliases, affiliation, or research line.
 */
export function searchNetworkNodes(
  nodes: ScholarNetworkNode[],
  query: string,
  limit = 12,
): ScholarNetworkNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const foldedQ = foldLatinAscii(q);

  const scored: Array<{ node: ScholarNetworkNode; score: number }> = [];
  for (const node of nodes) {
    const nameLc = node.name.toLowerCase();
    const nameFold = foldLatinAscii(node.name);
    let score = 0;

    if (nameLc === q || nameFold === foldedQ) score = 100;
    else if (nameLc.startsWith(q) || nameFold.startsWith(foldedQ)) score = 80;
    else if (nameLc.includes(q) || nameFold.includes(foldedQ)) score = 60;
    else if (
      node.aliases.some(
        (a) => a.toLowerCase().includes(q) || foldLatinAscii(a).includes(foldedQ),
      )
    ) {
      score = 50;
    } else if (
      node.affiliation.toLowerCase().includes(q) ||
      node.researchLine.toLowerCase().includes(q)
    ) {
      score = 35;
    }

    if (score > 0) {
      if (node.isTracked) score += 8;
      if (node.isBridgeCollaborator) score += 4;
      scored.push({ node, score });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.node.paperCount - a.node.paperCount)
    .slice(0, limit)
    .map((item) => item.node);
}

// ============================================================
// Deterministic, Collision-Free 2D Network Layout Engine
// ============================================================

export interface ScholarNetworkLayoutOptions {
  layout?: ScholarNetworkLayout;
  /** Reference inner viewport width in CSS px (used for aspect & screen-space separation). */
  viewportWidth?: number;
  /** Reference inner viewport height in CSS px (used for aspect & screen-space separation). */
  viewportHeight?: number;
}

export interface ScholarNetworkLayoutNodePosition {
  id: string;
  x: number;
  y: number;
  symbolSize: number;
  radius: number;
}

export interface ScholarNetworkLayoutBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
}

export interface ScholarNetworkLayoutResult {
  layout: ScholarNetworkLayout;
  positions: Record<string, ScholarNetworkLayoutNodePosition>;
  bounds: ScholarNetworkLayoutBounds;
  recommendedZoom: number;
  /** Minimum edge-to-edge gap (in reference viewport CSS px) across all distinct node pairs. */
  minEdgeGap: number;
  /** Number of overlapping node pairs (edge-to-edge gap < 0) at recommendedZoom in reference viewport. */
  overlapPairs: number;
}

/**
 * Computes consistent visual node diameter (px) scaled gracefully by graph density.
 * Shared by both the collision-aware layout solver and the ECharts renderer.
 */
export function computeNetworkNodeSize(
  node: Pick<
    ScholarNetworkNode,
    | "isEgoCenter"
    | "isTracked"
    | "isBridgeCollaborator"
    | "paperCount"
    | "degree"
    | "connectedTrackedScholarIds"
  >,
  totalNodes: number,
): number {
  const densityScale =
    totalNodes <= 30 ? 1.0 : totalNodes <= 70 ? 0.88 : totalNodes <= 110 ? 0.78 : 0.7;

  const base = node.isEgoCenter
    ? Math.min(44, Math.max(34, 28 + Math.sqrt(node.paperCount) * 3.0))
    : node.isTracked
      ? Math.min(
          38,
          Math.max(
            22,
            18 + Math.sqrt(node.paperCount) * 3.8 + Math.sqrt(node.degree) * 1.2,
          ),
        )
      : node.isBridgeCollaborator
        ? Math.min(
            28,
            Math.max(
              16,
              13 +
                Math.sqrt(node.paperCount) * 3.0 +
                node.connectedTrackedScholarIds.length * 1.8,
            ),
          )
        : Math.min(
            22,
            Math.max(
              11,
              8.5 + Math.sqrt(node.paperCount) * 2.8 + Math.sqrt(node.degree) * 0.9,
            ),
          );

  return Math.round(Math.max(10, base * densityScale) * 10) / 10;
}

/** Deterministic 32-bit FNV-1a hash in [0, 1) for reproducible tie-breaking without Math.random(). */
function hashStringUnit(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 1000003) / 1000003;
}

interface InternalLayoutNode {
  idx: number;
  node: ScholarNetworkNode;
  x: number;
  y: number;
  dx: number;
  dy: number;
  symbolSize: number;
  radius: number;
  isCore: boolean;
  isLabeled: boolean;
  pinned: boolean;
}

function findConnectedComponents(
  nodeCount: number,
  adj: Array<Array<{ to: number; weight: number }>>,
): number[][] {
  const visited = new Uint8Array(nodeCount);
  const components: number[][] = [];
  for (let start = 0; start < nodeCount; start += 1) {
    if (visited[start]) continue;
    const comp: number[] = [];
    const queue: number[] = [start];
    visited[start] = 1;
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      comp.push(u);
      for (const edge of adj[u]) {
        if (!visited[edge.to]) {
          visited[edge.to] = 1;
          queue.push(edge.to);
        }
      }
    }
    components.push(comp);
  }
  components.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return components;
}

function resolvePairwiseCollisions(
  items: InternalLayoutNode[],
  baseMinGap: number,
  rxBound: number,
  ryBound: number,
  passes: number,
  screenScaleCompensation = 1,
): void {
  const n = items.length;
  if (n <= 1) return;
  const invScale = 1 / Math.max(0.25, screenScaleCompensation);

  for (let pass = 0; pass < passes; pass += 1) {
    const stepFactor = pass < passes * 0.7 ? 0.56 : 0.42;
    let anyMoved = false;

    for (let i = 0; i < n; i += 1) {
      const a = items[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = items[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);

        const coreBonus = a.isCore && b.isCore ? 16 : a.isCore || b.isCore ? 8 : 0;
        const labelBonus = a.isLabeled && b.isLabeled ? 8 : 0;
        const minDist = (a.radius + b.radius + baseMinGap + coreBonus + labelBonus) * invScale;

        if (dist < minDist) {
          if (dist < 1e-4) {
            const angle = (hashStringUnit(`${a.node.id}|${b.node.id}`) * Math.PI * 2) + i * 0.13;
            dx = Math.cos(angle);
            dy = Math.sin(angle);
            dist = 1;
          }
          const overlap = minDist - dist;
          const nx = dx / dist;
          const ny = dy / dist;
          const push = overlap * stepFactor;

          if (a.pinned && !b.pinned) {
            b.x += nx * overlap * 0.85;
            b.y += ny * overlap * 0.85;
          } else if (b.pinned && !a.pinned) {
            a.x -= nx * overlap * 0.85;
            a.y -= ny * overlap * 0.85;
          } else if (!a.pinned && !b.pinned) {
            // Heavier / core nodes yield slightly less than leaf nodes
            const wa = a.isCore ? 0.4 : 0.5;
            const wb = b.isCore ? 0.4 : 0.5;
            const wSum = wa + wb;
            a.x -= nx * push * (wa / wSum) * 2;
            a.y -= ny * push * (wa / wSum) * 2;
            b.x += nx * push * (wb / wSum) * 2;
            b.y += ny * push * (wb / wSum) * 2;
          }
          anyMoved = true;
        }
      }
    }

    // Soft landscape boundary keeps extreme outliers from shrinking ECharts View scale
    // without flattening organic clusters against a hard oval rim.
    if (rxBound > 0 && ryBound > 0) {
      const pullStrength = pass < passes * 0.7 ? 0.18 : 0.08;
      for (let i = 0; i < n; i += 1) {
        const it = items[i];
        if (it.pinned) continue;
        const norm = Math.hypot(it.x / rxBound, it.y / ryBound);
        if (norm > 1.06) {
          const targetNorm = 1.06 + (norm - 1.06) * (1 - pullStrength);
          const ratio = targetNorm / norm;
          it.x *= ratio;
          it.y *= ratio;
        }
      }
    }

    if (!anyMoved && pass > 8) break;
  }
}

function layoutOrganicComponent(
  items: InternalLayoutNode[],
  allEdges: Array<{ u: number; v: number; weight: number }>,
  globalToLocal: Map<number, number>,
  egoLocalIdx: number | null,
  arenaW: number,
  arenaH: number,
  baseMinGap: number,
): void {
  const n = items.length;
  if (n === 0) return;
  if (n === 1) {
    items[0].x = 0;
    items[0].y = 0;
    return;
  }
  if (n === 2) {
    const sep = Math.max(150, items[0].radius + items[1].radius + baseMinGap * 2.2);
    items[0].x = -sep / 2;
    items[0].y = -14;
    items[1].x = sep / 2;
    items[1].y = 14;
    return;
  }

  // Filter edges internal to this component
  const localEdges: Array<{ u: number; v: number; weight: number }> = [];
  const deg = new Int32Array(n);
  const localAdj: Array<Array<{ to: number; weight: number }>> = Array.from(
    { length: n },
    () => [],
  );
  for (const e of allEdges) {
    const lu = globalToLocal.get(e.u);
    const lv = globalToLocal.get(e.v);
    if (lu === undefined || lv === undefined || lu === lv) continue;
    localEdges.push({ u: lu, v: lv, weight: e.weight });
    deg[lu] += 1;
    deg[lv] += 1;
    localAdj[lu].push({ to: lv, weight: e.weight });
    localAdj[lv].push({ to: lu, weight: e.weight });
  }

  const rxMax = arenaW * 0.48;
  const ryMax = arenaH * 0.48;

  // Topology-aware deterministic initial placement
  const trackedLocals = items.filter((it) => it.node.isTracked);
  const bridgeLocals = items.filter((it) => !it.node.isTracked && it.node.isBridgeCollaborator);
  const extLocals = items.filter((it) => !it.node.isTracked && !it.node.isBridgeCollaborator);

  if (egoLocalIdx !== null) {
    // Ego star / wheel topology: focal scholar anchored at origin; co-authors grouped by mutual ties
    const ego = items[egoLocalIdx];
    ego.x = 0;
    ego.y = 0;
    ego.pinned = true;

    const others = items.filter((it) => it.idx !== egoLocalIdx);
    // Order co-authors greedily by co-authorship adjacency so sub-clusters stay together angularly
    const remaining = new Set(others.map((it) => it.idx));
    const ordered: InternalLayoutNode[] = [];
    const byLocalIdx = new Map<number, InternalLayoutNode>();
    for (const it of items) byLocalIdx.set(it.idx, it);

    while (remaining.size > 0) {
      let seedIdx = -1;
      let bestScore = -1;
      for (const idx of remaining) {
        const sc = items[idx].node.weightedDegree * 10 + items[idx].node.degree;
        if (sc > bestScore) {
          bestScore = sc;
          seedIdx = idx;
        }
      }
      if (seedIdx < 0) break;
      const bfsQueue = [seedIdx];
      remaining.delete(seedIdx);
      while (bfsQueue.length > 0) {
        const cur = bfsQueue.shift()!;
        ordered.push(items[cur]);
        const nbs = localAdj[cur]
          .filter((nb) => nb.to !== egoLocalIdx && remaining.has(nb.to))
          .sort((a, b) => b.weight - a.weight || a.to - b.to);
        for (const nb of nbs) {
          if (remaining.has(nb.to)) {
            remaining.delete(nb.to);
            bfsQueue.push(nb.to);
          }
        }
      }
    }

    const useTwoShells = ordered.length > 18;
    const innerShellCount = useTwoShells ? Math.min(14, Math.floor(ordered.length * 0.36)) : ordered.length;
    ordered.forEach((it, orderIdx) => {
      const angle = (orderIdx / Math.max(1, ordered.length)) * Math.PI * 2 - Math.PI / 2;
      const isInner = orderIdx < innerShellCount && (!useTwoShells || orderIdx % 2 === 0);
      const rFrac = useTwoShells ? (isInner ? 0.56 : 0.94) : 0.78;
      it.x = Math.cos(angle) * rxMax * rFrac;
      it.y = Math.sin(angle) * ryMax * rFrac;
    });
  } else {
    // Global multi-scholar component: spread tracked scholars cleanly on an inner ellipse,
    // place bridges between their linked tracked scholars, and fan externals outward as petals.
    const trackedPos = new Map<string, { x: number; y: number; angle: number }>();
    const tCount = trackedLocals.length;
    if (tCount === 1) {
      const t = trackedLocals[0];
      t.x = 0;
      t.y = 0;
      trackedPos.set(t.node.scholarId ?? t.node.id, { x: 0, y: 0, angle: 0 });
    } else if (tCount > 1) {
      const tRx = rxMax * (tCount <= 3 ? 0.46 : 0.52);
      const tRy = ryMax * (tCount <= 3 ? 0.44 : 0.5);
      trackedLocals.forEach((t, i) => {
        const angle = (i / tCount) * Math.PI * 2 - Math.PI / 2;
        t.x = Math.cos(angle) * tRx;
        t.y = Math.sin(angle) * tRy;
        trackedPos.set(t.node.scholarId ?? t.node.id, { x: t.x, y: t.y, angle });
      });
    }

    // Place bridge collaborators near weighted centroid of connected tracked scholars with slight spread
    bridgeLocals.forEach((b, bIdx) => {
      let cx = 0;
      let cy = 0;
      let cnt = 0;
      for (const sid of b.node.connectedTrackedScholarIds) {
        const p = trackedPos.get(sid);
        if (p) {
          cx += p.x;
          cy += p.y;
          cnt += 1;
        }
      }
      const jitterAngle = (bIdx * 2.399963) + hashStringUnit(b.node.id) * 0.5;
      const spread = 34 + (bIdx % 4) * 18;
      if (cnt > 0) {
        b.x = cx / cnt + Math.cos(jitterAngle) * spread;
        b.y = cy / cnt + Math.sin(jitterAngle) * spread;
      } else {
        b.x = Math.cos(jitterAngle) * rxMax * 0.3;
        b.y = Math.sin(jitterAngle) * ryMax * 0.3;
      }
    });

    // Group external collaborators by their primary tracked scholar and fan them radially outward
    const byOwner = new Map<string, InternalLayoutNode[]>();
    for (const ext of extLocals) {
      const ownerSid = ext.node.connectedTrackedScholarIds[0] ?? "__other__";
      let arr = byOwner.get(ownerSid);
      if (!arr) {
        arr = [];
        byOwner.set(ownerSid, arr);
      }
      arr.push(ext);
    }

    for (const [ownerSid, list] of byOwner.entries()) {
      const anchor = trackedPos.get(ownerSid);
      const count = list.length;
      if (anchor && tCount > 1) {
        const baseAngle = anchor.angle;
        const arcSpan = Math.min(Math.PI * 1.15, (Math.PI * 2) / Math.max(2, tCount) * 0.92);
        list.forEach((ext, idx) => {
          const frac = count === 1 ? 0 : idx / (count - 1) - 0.5;
          const angle = baseAngle + frac * arcSpan;
          const tier = idx % 2 === 0 ? 1.0 : 0.72;
          const distX = Math.max(76, rxMax * 0.42) * tier;
          const distY = Math.max(66, ryMax * 0.42) * tier;
          ext.x = anchor.x + Math.cos(angle) * distX;
          ext.y = anchor.y + Math.sin(angle) * distY;
        });
      } else {
        // Single tracked scholar or unanchored component: golden-angle phyllotaxis spiral
        list.forEach((ext, idx) => {
          const angle = idx * 2.399963229728653;
          const rFrac = 0.42 + 0.54 * Math.sqrt((idx + 1) / Math.max(1, count));
          ext.x = Math.cos(angle) * rxMax * rFrac;
          ext.y = Math.sin(angle) * ryMax * rFrac;
        });
      }
    }
  }

  // Deterministic bounded Fruchterman-Reingold force iterations with degree-normalized springs
  // Repulsion is density-normalized so clusters form natural organic constellations instead of hitting a wall.
  const k = Math.sqrt((arenaW * arenaH) / Math.max(n, 1)) * 0.82;
  const kSq = k * k;
  const repScale = 0.42 / Math.max(1, Math.pow(n / 8, 0.78));
  const iterations = n <= 40 ? 220 : n <= 90 ? 190 : 155;
  const aspectRatio = arenaW / Math.max(1, arenaH);
  const initialTemp = Math.min(arenaW, arenaH) * 0.13;

  for (let iter = 0; iter < iterations; iter += 1) {
    const progress = iter / iterations;
    const temp = Math.max(0.45, initialTemp * Math.pow(1 - progress, 1.55));

    for (let i = 0; i < n; i += 1) {
      items[i].dx = 0;
      items[i].dy = 0;
    }

    // 1. Density-normalized global repulsion + local separation barrier (zero explosions, natural cluster silhouettes)
    for (let i = 0; i < n; i += 1) {
      const a = items[i];
      for (let j = i + 1; j < n; j += 1) {
        const b = items[j];
        let vx = b.x - a.x;
        let vy = b.y - a.y;
        let dist = Math.hypot(vx, vy);
        if (dist < 0.5) {
          const ang = hashStringUnit(`${a.node.id}:${b.node.id}`) * Math.PI * 2;
          vx = Math.cos(ang) * 0.5;
          vy = Math.sin(ang) * 0.5;
          dist = 0.5;
        }
        const ux = vx / dist;
        const uy = vy / dist;

        const coreBoost =
          a.node.isTracked && b.node.isTracked
            ? 2.2
            : a.isCore && b.isCore
              ? 1.45
              : a.isCore || b.isCore
                ? 1.15
                : 1.0;
        let force = (kSq * repScale * coreBoost) / Math.max(dist, 16);

        const desiredMin =
          a.radius +
          b.radius +
          baseMinGap +
          (a.node.isTracked && b.node.isTracked ? 44 : a.isCore && b.isCore ? 22 : a.isCore || b.isCore ? 10 : 0);
        const softRange = desiredMin * 1.42;
        if (dist < softRange) {
          const t = (softRange - dist) / softRange;
          force += t * t * k * 1.45;
        }

        force = Math.min(force, k * 2.6);
        const fx = ux * force;
        const fy = uy * force;
        a.dx -= fx;
        a.dy -= fy;
        b.dx += fx;
        b.dy += fy;
      }
    }

    // 2. Degree-normalized spring attraction along edges (keeps co-authors clustered around their tracked scholar)
    for (let i = 0; i < localEdges.length; i += 1) {
      const e = localEdges[i];
      const a = items[e.u];
      const b = items[e.v];
      const vx = b.x - a.x;
      const vy = b.y - a.y;
      const dist = Math.hypot(vx, vy);
      if (dist < 0.5) continue;

      const bothTracked = a.node.isTracked && b.node.isTracked;
      const bothExternal = !a.isCore && !b.isCore;
      const weightFactor = Math.min(1, Math.log2(e.weight + 1) / 3);

      const idealLen = bothTracked
        ? k * 2.05
        : bothExternal
          ? k * 0.82
          : a.isCore && b.isCore
            ? k * 1.32
            : k * (0.98 - 0.14 * weightFactor);

      // Soften clique edges between externals & normalize by degree so hubs stay centered inside airy clusters
      const degNorm = 1 / Math.sqrt(Math.max(1, Math.min(deg[e.u], deg[e.v])));
      const stiffness = (bothExternal ? 0.14 : bothTracked ? 0.42 : a.isCore && b.isCore ? 0.58 : 0.82) * degNorm;
      const springForce = (dist - idealLen) * stiffness * 0.62;

      const fx = (vx / dist) * springForce;
      const fy = (vy / dist) * springForce;
      a.dx += fx;
      a.dy += fy;
      b.dx -= fx;
      b.dy -= fy;
    }

    // 3. Gentle aspect-aware centering gravity + soft elastic outer boundary (no hard oval wall!)
    const gravX = 0.042;
    const gravY = 0.042 * aspectRatio;
    for (let i = 0; i < n; i += 1) {
      const it = items[i];
      if (it.pinned) continue;
      // Slightly stronger centering for core/tracked hubs so they sit inside their clusters rather than on the rim
      const coreGrav = it.node.isTracked ? 1.35 : 1.0;
      it.dx -= it.x * gravX * coreGrav;
      it.dy -= it.y * gravY * coreGrav;

      const norm = Math.hypot(it.x / rxMax, it.y / ryMax);
      if (norm > 0.96) {
        const excess = norm - 0.96;
        it.dx -= (it.x / norm) * excess * k * 0.55;
        it.dy -= (it.y / norm) * excess * k * 0.55;
      }
    }

    // 4. Integrate with temperature cap and wide emergency outlier guard
    for (let i = 0; i < n; i += 1) {
      const it = items[i];
      if (it.pinned) continue;
      const disp = Math.hypot(it.dx, it.dy);
      if (disp > 1e-6) {
        const clamped = Math.min(disp, temp);
        it.x += (it.dx / disp) * clamped;
        it.y += (it.dy / disp) * clamped;
      }
      const norm = Math.hypot(it.x / rxMax, it.y / ryMax);
      if (norm > 1.24) {
        const pull = 1.24 / norm;
        it.x *= pull;
        it.y *= pull;
      }
    }
  }

  // Post-pass deterministic circle-collision relaxation
  resolvePairwiseCollisions(items, baseMinGap, rxMax * 1.08, ryMax * 1.08, 65, 1);
}

function layoutCircularGraph(
  items: InternalLayoutNode[],
  adj: Array<Array<{ to: number; weight: number }>>,
  egoIdx: number | null,
  virtW: number,
  virtH: number,
  baseMinGap: number,
): void {
  const n = items.length;
  if (n === 0) return;
  if (n === 1) {
    items[0].x = 0;
    items[0].y = 0;
    return;
  }

  // Build angular ordering helper that places connected nodes close together
  const rxOuter = virtW * 0.47;
  const ryOuter = virtH * 0.46;

  if (n <= 26) {
    // Single spacious ring (circle/gentle ellipse) ordered by BFS from hubs to minimize chord crossings
    const remaining = new Set<number>(items.map((_, i) => i));
    const ordered: number[] = [];
    while (remaining.size > 0) {
      let seed = -1;
      let bestScore = -1;
      for (const idx of remaining) {
        const node = items[idx].node;
        const sc =
          (node.isEgoCenter ? 100000 : 0) +
          (node.isTracked ? 10000 : 0) +
          (node.isBridgeCollaborator ? 1000 : 0) +
          node.weightedDegree;
        if (sc > bestScore) {
          bestScore = sc;
          seed = idx;
        }
      }
      if (seed < 0) break;
      const queue = [seed];
      remaining.delete(seed);
      while (queue.length > 0) {
        const cur = queue.shift()!;
        ordered.push(cur);
        const nbs = adj[cur]
          .filter((nb) => remaining.has(nb.to))
          .sort((a, b) => b.weight - a.weight || a.to - b.to);
        for (const nb of nbs) {
          if (remaining.has(nb.to)) {
            remaining.delete(nb.to);
            queue.push(nb.to);
          }
        }
      }
    }

    const r = Math.min(rxOuter, ryOuter);
    const rx = Math.max(r, rxOuter * 0.88);
    const ry = r;
    ordered.forEach((nodeIdx, posIdx) => {
      const angle = (posIdx / ordered.length) * Math.PI * 2 - Math.PI / 2;
      items[nodeIdx].x = Math.cos(angle) * rx;
      items[nodeIdx].y = Math.sin(angle) * ry;
    });
    resolvePairwiseCollisions(items, baseMinGap, rxOuter * 1.03, ryOuter * 1.03, 35, 1);
    return;
  }

  // Concentric multi-ring circular layout for denser graphs (n > 26) so every node stays well-separated!
  const placedAngles = new Map<number, number>();

  if (egoIdx !== null) {
    // Ego center at (0, 0), inner ring = strongest co-authors, outer ring(s) = remaining co-authors
    items[egoIdx].x = 0;
    items[egoIdx].y = 0;
    items[egoIdx].pinned = true;

    const others = items
      .map((_, i) => i)
      .filter((i) => i !== egoIdx)
      .sort(
        (a, b) =>
          items[b].node.weightedDegree - items[a].node.weightedDegree ||
          items[b].node.paperCount - items[a].node.paperCount ||
          items[a].node.name.localeCompare(items[b].node.name),
      );

    const innerCount = Math.min(18, Math.max(10, Math.round(others.length * 0.34)));
    const innerRing = others.slice(0, innerCount);
    const outerRing = others.slice(innerCount);

    innerRing.forEach((idx, i) => {
      const ang = (i / innerRing.length) * Math.PI * 2 - Math.PI / 2;
      placedAngles.set(idx, ang);
      items[idx].x = Math.cos(ang) * rxOuter * 0.5;
      items[idx].y = Math.sin(ang) * ryOuter * 0.5;
    });

    placeOuterRingByNeighborAngles(items, adj, outerRing, placedAngles, rxOuter, ryOuter);
    resolvePairwiseCollisions(items, baseMinGap, rxOuter * 1.03, ryOuter * 1.03, 45, 1);
    return;
  }

  // Global dense network: 2 rings (27..76 nodes) or 3 rings (>76 nodes)
  const coreCandidates = items
    .map((_, i) => i)
    .filter((i) => items[i].node.isTracked || items[i].node.isBridgeCollaborator);
  const extCandidates = items
    .map((_, i) => i)
    .filter((i) => !items[i].node.isTracked && !items[i].node.isBridgeCollaborator);

  const maxInnerRing = n <= 76 ? Math.min(22, Math.floor(n * 0.35)) : Math.min(20, Math.floor(n * 0.22));
  const innerRing = coreCandidates.slice(0, maxInnerRing);
  const overflowCore = coreCandidates.slice(maxInnerRing);
  const outerPool = [...overflowCore, ...extCandidates];

  // Place tracked scholars evenly around the inner ring, and interleave bridge collaborators in between
  const innerTracked = innerRing.filter((i) => items[i].node.isTracked);
  const innerBridges = innerRing.filter((i) => !items[i].node.isTracked);
  const useThreeRings = n > 76 && outerPool.length > 44;
  const innerFrac = useThreeRings ? 0.36 : 0.5;

  if (innerTracked.length > 0 && innerBridges.length > 0) {
    // Assign each tracked scholar an evenly spaced primary sector angle, then place bridges inside
    // the exact angular arcs between the tracked scholars they connect so tracked hubs stay balanced.
    const tCount = innerTracked.length;
    const trackedAngleMap = new Map<string, number>();
    const sectorBuckets: number[][] = Array.from({ length: tCount }, () => []);

    innerTracked.forEach((idx, pos) => {
      const ang = (pos / tCount) * Math.PI * 2 - Math.PI / 2;
      const sid = items[idx].node.scholarId ?? items[idx].node.id;
      trackedAngleMap.set(sid, ang);
      placedAngles.set(idx, ang);
      items[idx].x = Math.cos(ang) * rxOuter * innerFrac;
      items[idx].y = Math.sin(ang) * ryOuter * innerFrac;
    });

    for (const bIdx of innerBridges) {
      let sx = 0;
      let sy = 0;
      for (const sid of items[bIdx].node.connectedTrackedScholarIds) {
        const ang = trackedAngleMap.get(sid);
        if (ang !== undefined) {
          sx += Math.cos(ang);
          sy += Math.sin(ang);
        }
      }
      const rawAngle =
        Math.hypot(sx, sy) > 1e-4
          ? Math.atan2(sy, sx)
          : hashStringUnit(items[bIdx].node.id) * Math.PI * 2 - Math.PI;
      const normAngle = (((rawAngle + Math.PI / 2) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      const sector = Math.min(tCount - 1, Math.floor((normAngle / (Math.PI * 2)) * tCount));
      sectorBuckets[sector].push(bIdx);
    }

    // Spread bridges evenly inside their assigned sector arc between tracked[s] and tracked[(s+1)%tCount]
    const sectorSpan = (Math.PI * 2) / tCount;
    for (let s = 0; s < tCount; s += 1) {
      const bucket = sectorBuckets[s];
      if (bucket.length === 0) continue;
      const startAng = s * sectorSpan - Math.PI / 2;
      bucket.forEach((bIdx, kPos) => {
        const frac = (kPos + 1) / (bucket.length + 1);
        const ang = startAng + frac * sectorSpan;
        // Stagger slightly inward/outward if a sector holds many bridges so arc spacing stays generous
        const radialOffset = bucket.length >= 4 ? (kPos % 2 === 0 ? 0.94 : 1.08) : 1.0;
        placedAngles.set(bIdx, ang);
        items[bIdx].x = Math.cos(ang) * rxOuter * innerFrac * radialOffset;
        items[bIdx].y = Math.sin(ang) * ryOuter * innerFrac * radialOffset;
      });
    }
  } else {
    innerRing.forEach((idx, pos) => {
      const ang = (pos / Math.max(1, innerRing.length)) * Math.PI * 2 - Math.PI / 2;
      placedAngles.set(idx, ang);
      items[idx].x = Math.cos(ang) * rxOuter * innerFrac;
      items[idx].y = Math.sin(ang) * ryOuter * innerFrac;
    });
  }

  if (useThreeRings) {
    const midCount = Math.round(outerPool.length * 0.42);
    const midRing = outerPool.slice(0, midCount);
    const farRing = outerPool.slice(midCount);
    placeOuterRingByNeighborAngles(
      items,
      adj,
      midRing,
      placedAngles,
      rxOuter * 0.69,
      ryOuter * 0.69,
    );
    placeOuterRingByNeighborAngles(items, adj, farRing, placedAngles, rxOuter, ryOuter);
  } else {
    placeOuterRingByNeighborAngles(items, adj, outerPool, placedAngles, rxOuter, ryOuter);
  }

  resolvePairwiseCollisions(items, baseMinGap, rxOuter * 1.04, ryOuter * 1.04, 45, 1);
}

function placeOuterRingByNeighborAngles(
  items: InternalLayoutNode[],
  adj: Array<Array<{ to: number; weight: number }>>,
  ringIndices: number[],
  placedAngles: Map<number, number>,
  rx: number,
  ry: number,
): void {
  if (ringIndices.length === 0) return;

  const scored = ringIndices.map((idx) => {
    let sx = 0;
    let sy = 0;
    let totalW = 0;
    for (const nb of adj[idx]) {
      const ang = placedAngles.get(nb.to);
      if (ang !== undefined) {
        const w = nb.weight * (items[nb.to].node.isTracked ? 2.5 : 1);
        sx += Math.cos(ang) * w;
        sy += Math.sin(ang) * w;
        totalW += w;
      }
    }
    const desiredAngle =
      totalW > 0 && Math.hypot(sx, sy) > 1e-4
        ? Math.atan2(sy, sx)
        : hashStringUnit(items[idx].node.id) * Math.PI * 2 - Math.PI;
    return { idx, desiredAngle };
  });

  scored.sort((a, b) => a.desiredAngle - b.desiredAngle || a.idx - b.idx);

  // Align ring start angle to minimize total angular displacement
  let sinDiff = 0;
  let cosDiff = 0;
  scored.forEach((ent, i) => {
    const slotAngle = (i / scored.length) * Math.PI * 2;
    const diff = ent.desiredAngle - slotAngle;
    sinDiff += Math.sin(diff);
    cosDiff += Math.cos(diff);
  });
  const baseOffset = Math.atan2(sinDiff, cosDiff);

  scored.forEach((ent, i) => {
    const ang = baseOffset + (i / scored.length) * Math.PI * 2;
    placedAngles.set(ent.idx, ang);
    items[ent.idx].x = Math.cos(ang) * rx;
    items[ent.idx].y = Math.sin(ang) * ry;
  });
}

function computeLayoutBounds(items: InternalLayoutNode[]): ScholarNetworkLayoutBounds {
  if (items.length === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0, centerX: 0, centerY: 0 };
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    if (it.x < minX) minX = it.x;
    if (it.x > maxX) maxX = it.x;
    if (it.y < minY) minY = it.y;
    if (it.y > maxY) maxY = it.y;
  }
  const width = maxX - minX;
  const height = maxY - minY;
  return {
    minX,
    maxX,
    minY,
    maxY,
    width,
    height,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
  };
}

function measureScreenSpaceSeparation(
  items: InternalLayoutNode[],
  bounds: ScholarNetworkLayoutBounds,
  refW: number,
  refH: number,
  zoom: number,
): { scale: number; minEdgeGap: number; overlapPairs: number } {
  const n = items.length;
  if (n <= 1) {
    return { scale: 1, minEdgeGap: Infinity, overlapPairs: 0 };
  }
  const bw = Math.max(bounds.width, 2);
  const bh = Math.max(bounds.height, 2);
  const scale = Math.min(refW / bw, refH / bh) * zoom;

  let minEdgeGap = Infinity;
  let overlapPairs = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      const distPx = Math.hypot(items[i].x - items[j].x, items[i].y - items[j].y) * scale;
      const gapPx = distPx - (items[i].radius + items[j].radius);
      if (gapPx < minEdgeGap) minEdgeGap = gapPx;
      if (gapPx < 0) overlapPairs += 1;
    }
  }
  return { scale, minEdgeGap, overlapPairs };
}

/**
 * Computes a deterministic, collision-free, generously spaced 2D layout for both
 * organic ("force") and concentric ("circular") modes.
 * Rendered with ECharts `layout: "none"` + `draggable: true` so interactions never
 * trigger jittery continuous physics restarts, explosions, or snap-back.
 */
export function computeScholarNetworkLayout(
  graph: ScholarNetworkGraph,
  options: ScholarNetworkLayoutOptions = {},
): ScholarNetworkLayoutResult {
  const layout: ScholarNetworkLayout = options.layout ?? "force";
  const refW = Math.max(320, options.viewportWidth ?? 680);
  const refH = Math.max(240, options.viewportHeight ?? 480);
  const n = graph.nodes.length;

  if (n === 0) {
    return {
      layout,
      positions: {},
      bounds: { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0, centerX: 0, centerY: 0 },
      recommendedZoom: 1,
      minEdgeGap: 0,
      overlapPairs: 0,
    };
  }

  // Keep <= 75 nodes fully visible inside initial viewport; expand smoothly for 80–150 node caps
  const recommendedZoom =
    n <= 75 ? 1.0 : Math.min(1.55, Math.round(Math.sqrt(n / 70) * 100) / 100);
  const virtW = refW * recommendedZoom;
  const virtH = refH * recommendedZoom;

  const baseMinGap = n <= 18 ? 48 : n <= 36 ? 32 : n <= 65 ? 22 : 17;

  const topLabelBudget = n <= 45 ? 14 : n <= 90 ? 9 : 6;
  const topExternalLabelIds = new Set(
    graph.nodes
      .filter((node) => !node.isTracked && !node.isBridgeCollaborator)
      .sort((a, b) => b.weightedDegree - a.weightedDegree || b.paperCount - a.paperCount)
      .slice(0, topLabelBudget)
      .map((node) => node.id),
  );

  const idToIndex = new Map<string, number>();
  const items: InternalLayoutNode[] = graph.nodes.map((node, idx) => {
    idToIndex.set(node.id, idx);
    const symbolSize = computeNetworkNodeSize(node, n);
    const isCore = node.isEgoCenter || node.isTracked || node.isBridgeCollaborator;
    const isLabeled = isCore || topExternalLabelIds.has(node.id);
    return {
      idx,
      node,
      x: 0,
      y: 0,
      dx: 0,
      dy: 0,
      symbolSize,
      radius: symbolSize / 2,
      isCore,
      isLabeled,
      pinned: false,
    };
  });

  const adj: Array<Array<{ to: number; weight: number }>> = Array.from({ length: n }, () => []);
  const indexedEdges: Array<{ u: number; v: number; weight: number }> = [];
  for (const e of graph.edges) {
    const u = idToIndex.get(e.source);
    const v = idToIndex.get(e.target);
    if (u === undefined || v === undefined || u === v) continue;
    indexedEdges.push({ u, v, weight: e.weight });
    adj[u].push({ to: v, weight: e.weight });
    adj[v].push({ to: u, weight: e.weight });
  }

  const egoIdx = graph.egoNodeId ? (idToIndex.get(graph.egoNodeId) ?? null) : null;

  if (layout === "circular") {
    layoutCircularGraph(items, adj, egoIdx, virtW, virtH, baseMinGap);
  } else {
    const components = findConnectedComponents(n, adj);
    if (components.length <= 1) {
      const globalToLocal = new Map<number, number>();
      items.forEach((_, i) => globalToLocal.set(i, i));
      layoutOrganicComponent(items, indexedEdges, globalToLocal, egoIdx, virtW, virtH, baseMinGap);
    } else {
      // Lay out each disconnected component independently and pack them cleanly side-by-side
      const compBoxes: Array<{
        compItems: InternalLayoutNode[];
        bounds: ScholarNetworkLayoutBounds;
      }> = [];

      for (const comp of components) {
        const share = Math.sqrt(comp.length / n);
        const cW = Math.max(180, virtW * Math.max(0.32, share * 0.96));
        const cH = Math.max(160, virtH * Math.max(0.36, share * 0.96));
        const compItems: InternalLayoutNode[] = comp.map((gIdx, lIdx) => ({
          ...items[gIdx],
          idx: lIdx,
        }));
        const globalToLocal = new Map<number, number>();
        comp.forEach((gIdx, lIdx) => globalToLocal.set(gIdx, lIdx));
        const compEgoLocal = egoIdx !== null ? (globalToLocal.get(egoIdx) ?? null) : null;

        layoutOrganicComponent(
          compItems,
          indexedEdges,
          globalToLocal,
          compEgoLocal,
          cW,
          cH,
          baseMinGap,
        );

        const cBounds = computeLayoutBounds(compItems);
        // Center component around (0, 0)
        for (const it of compItems) {
          it.x -= cBounds.centerX;
          it.y -= cBounds.centerY;
        }
        compBoxes.push({
          compItems,
          bounds: computeLayoutBounds(compItems),
        });
      }

      // Pack component boxes cleanly in rows matching landscape aspect ratio
      const pad = Math.max(68, baseMinGap * 2.2);
      const maxRowWidth = Math.max(
        virtW * 1.05,
        compBoxes[0].bounds.width + pad * 2,
      );
      let cursorX = 0;
      let cursorY = 0;
      let rowHeight = 0;

      for (let c = 0; c < compBoxes.length; c += 1) {
        const box = compBoxes[c];
        const bw = Math.max(80, box.bounds.width + 44);
        const bh = Math.max(80, box.bounds.height + 44);
        if (cursorX > 0 && cursorX + bw > maxRowWidth) {
          cursorX = 0;
          cursorY += rowHeight + pad;
          rowHeight = 0;
        }
        const offsetX = cursorX + bw / 2;
        const offsetY = cursorY + bh / 2;
        for (let i = 0; i < components[c].length; i += 1) {
          const gIdx = components[c][i];
          items[gIdx].x = box.compItems[i].x + offsetX;
          items[gIdx].y = box.compItems[i].y + offsetY;
        }
        cursorX += bw + pad;
        if (bh > rowHeight) rowHeight = bh;
      }

      // Final gentle global separation pass across all components
      const packedBounds = computeLayoutBounds(items);
      for (const it of items) {
        it.x -= packedBounds.centerX;
        it.y -= packedBounds.centerY;
      }
      resolvePairwiseCollisions(
        items,
        baseMinGap,
        Math.max(virtW * 0.56, packedBounds.width * 0.55),
        Math.max(virtH * 0.56, packedBounds.height * 0.55),
        30,
        1,
      );
    }
  }

  // Center coordinates cleanly around (0, 0)
  let bounds = computeLayoutBounds(items);
  for (const it of items) {
    it.x -= bounds.centerX;
    it.y -= bounds.centerY;
  }
  bounds = computeLayoutBounds(items);

  // Verify screen-space separation and run one safety compensation pass if ECharts View scale < 0.95
  let sep = measureScreenSpaceSeparation(items, bounds, refW, refH, recommendedZoom);
  const minSafeGap = n <= 40 ? 18 : n <= 75 ? 14 : 10;
  if (n > 1 && (sep.overlapPairs > 0 || sep.minEdgeGap < minSafeGap)) {
    resolvePairwiseCollisions(
      items,
      Math.max(minSafeGap + 4, baseMinGap * 0.85),
      Math.max(virtW * 0.5, bounds.width * 0.51),
      Math.max(virtH * 0.5, bounds.height * 0.51),
      50,
      sep.scale,
    );
    bounds = computeLayoutBounds(items);
    for (const it of items) {
      it.x -= bounds.centerX;
      it.y -= bounds.centerY;
    }
    bounds = computeLayoutBounds(items);
    sep = measureScreenSpaceSeparation(items, bounds, refW, refH, recommendedZoom);
  }

  const positions: Record<string, ScholarNetworkLayoutNodePosition> = {};
  for (const it of items) {
    positions[it.node.id] = {
      id: it.node.id,
      x: Math.round(it.x * 100) / 100,
      y: Math.round(it.y * 100) / 100,
      symbolSize: it.symbolSize,
      radius: it.radius,
    };
  }

  return {
    layout,
    positions,
    bounds,
    recommendedZoom,
    minEdgeGap: Number.isFinite(sep.minEdgeGap) ? Math.round(sep.minEdgeGap * 10) / 10 : 0,
    overlapPairs: sep.overlapPairs,
  };
}
