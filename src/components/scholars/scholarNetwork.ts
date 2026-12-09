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
