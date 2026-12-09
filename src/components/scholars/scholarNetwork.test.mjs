import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTHOR_MATCH_EXACT,
  AUTHOR_MATCH_INITIAL_ONLY,
  AUTHOR_MATCH_MIDDLE_EXPANDED,
  AUTHOR_MATCH_NONE,
  AUTHOR_MATCH_STRONG,
  buildScholarNetwork,
  cleanRawAuthorString,
  computeNetworkNodeSize,
  computeScholarNetworkLayout,
  extractAliasesFromPubMedQuery,
  extractLatinNameFromMixed,
  extractPaperYear,
  matchAuthorNames,
  normalizeExternalAuthor,
  searchNetworkNodes,
} from "./scholarNetwork.ts";

test("cleanRawAuthorString strips footnotes/punctuation and drops noise entries", () => {
  assert.equal(cleanRawAuthorString("  Jennifer A. Doudna*  "), "Jennifer A. Doudna");
  assert.equal(cleanRawAuthorString("Xin Chen†,"), "Xin Chen");
  assert.equal(cleanRawAuthorString("陈新"), "陈新");
  assert.equal(cleanRawAuthorString("et al."), "");
  assert.equal(cleanRawAuthorString("et al"), "");
  assert.equal(cleanRawAuthorString("Anonymous"), "");
  assert.equal(cleanRawAuthorString("..."), "");
  assert.equal(cleanRawAuthorString("   "), "");
});

test("matchAuthorNames handles variants accurately without false collisions", () => {
  assert.equal(matchAuthorNames("Xin Chen", "Xin Chen"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("Xin Chen", "Chen, Xin"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("Xin Chen", "Chen Xin"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("Xin Chen", "XIN CHEN"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("Wei-Ming Lin", "Weiming Lin"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("Wei-Ming Lin", "Lin, Wei-Ming"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("José García", "Jose Garcia"), AUTHOR_MATCH_EXACT);
  assert.equal(matchAuthorNames("陈新", "陈新"), AUTHOR_MATCH_EXACT);

  // Middle initials & expanded middle names
  assert.equal(matchAuthorNames("Jennifer Doudna", "Jennifer A. Doudna"), AUTHOR_MATCH_STRONG);
  assert.equal(
    matchAuthorNames("Jennifer Anne Doudna", "Jennifer A. Doudna"),
    AUTHOR_MATCH_STRONG,
  );
  assert.equal(matchAuthorNames("David Miller", "David John Miller"), AUTHOR_MATCH_MIDDLE_EXPANDED);

  // Initials-only tier
  assert.equal(matchAuthorNames("Xin Chen", "X. Chen"), AUTHOR_MATCH_INITIAL_ONLY);
  assert.equal(matchAuthorNames("Jennifer A. Doudna", "Doudna JA"), AUTHOR_MATCH_INITIAL_ONLY);
  assert.equal(matchAuthorNames("Wei-Ming Lin", "W.-M. Lin"), AUTHOR_MATCH_INITIAL_ONLY);

  // Strict anti-collision guarantees (never falsely merge distinct people)
  assert.equal(matchAuthorNames("Xin Chen", "Xinyi Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("Xin Chen", "Xin-Yi Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("Xin Chen", "Xin Yi Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("Xin Chen", "Yuxin Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("Xin Chen", "Shuchang Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("Xin Chen", "X. Y. Chen"), AUTHOR_MATCH_NONE);
  assert.equal(matchAuthorNames("David A. Miller", "David B. Miller"), AUTHOR_MATCH_NONE);
});

test("extractLatinNameFromMixed and extractAliasesFromPubMedQuery parse scholar aliases", () => {
  assert.equal(extractLatinNameFromMixed("陈新 (Xin Chen)"), "Xin Chen");
  assert.equal(extractLatinNameFromMixed("林伟明 · Wei-Ming Lin"), "Wei-Ming Lin");
  assert.equal(extractLatinNameFromMixed("陈新"), null);
  assert.equal(extractLatinNameFromMixed("陈新 MD"), null);

  assert.deepEqual(
    extractAliasesFromPubMedQuery('("Doudna JA"[Author] OR "Doudna J"[Author]) AND Berkeley[Affiliation]'),
    ["Doudna JA", "Doudna J"],
  );
  assert.deepEqual(
    extractAliasesFromPubMedQuery("Berenbaum F[au] AND Sorbonne[Affiliation]"),
    ["Berenbaum F"],
  );
});

test("normalizeExternalAuthor merges safe variants and avoids false merges", () => {
  const wm1 = normalizeExternalAuthor("Wei-Ming Lin");
  const wm2 = normalizeExternalAuthor("Weiming Lin");
  const wm3 = normalizeExternalAuthor("Lin, Wei-Ming");
  assert.ok(wm1 && wm2 && wm3);
  assert.equal(wm1.primaryKey, wm2.primaryKey);
  assert.equal(wm1.primaryKey, wm3.primaryKey);

  const d1 = normalizeExternalAuthor("José García");
  const d2 = normalizeExternalAuthor("GARCIA, JOSE");
  assert.ok(d1 && d2);
  assert.equal(d1.primaryKey, d2.primaryKey);

  const van1 = normalizeExternalAuthor("Jan van der Berg");
  const van2 = normalizeExternalAuthor("van der Berg, Jan");
  assert.ok(van1 && van2);
  assert.equal(van1.primaryKey, van2.primaryKey);

  // Distinct Chinese given names NEVER collide
  const xin = normalizeExternalAuthor("Xin Chen");
  const xinyi1 = normalizeExternalAuthor("Xinyi Chen");
  const xinyi2 = normalizeExternalAuthor("Xin-Yi Chen");
  const xinyi3 = normalizeExternalAuthor("Xin Yi Chen");
  const initX = normalizeExternalAuthor("X. Chen");
  assert.ok(xin && xinyi1 && xinyi2 && xinyi3 && initX);
  assert.notEqual(xin.primaryKey, xinyi1.primaryKey);
  assert.equal(xinyi1.primaryKey, xinyi2.primaryKey);
  assert.equal(xinyi1.primaryKey, xinyi3.primaryKey);
  assert.notEqual(xin.primaryKey, initX.primaryKey);
});

test("conservative external middle-initial merge avoids collision when two middle initials exist", () => {
  const scholars = [{ id: "s1", name: "Alice Smith", affiliation: "MIT" }];

  // Case A: Unambiguous single middle initial -> "John D. Lee" merges with "John Lee"
  const graphClean = buildScholarNetwork(scholars, [
    {
      id: "p1",
      scholarId: "s1",
      title: "Study 1",
      authors: ["Alice Smith", "John D. Lee"],
      year: 2024,
    },
    {
      id: "p2",
      scholarId: "s1",
      title: "Study 2",
      authors: ["Alice Smith", "John Lee"],
      year: 2025,
    },
  ]);
  assert.equal(graphClean.nodes.length, 2);
  const leeNode = graphClean.nodes.find((n) => !n.isTracked);
  assert.ok(leeNode);
  assert.equal(leeNode.paperCount, 2);
  assert.equal(graphClean.edges.length, 1);
  assert.equal(graphClean.edges[0].weight, 2);

  // Case B: Conflicting middle initials ("John D. Lee" AND "John M. Lee") -> keep separate!
  const graphConflict = buildScholarNetwork(scholars, [
    {
      id: "p1",
      scholarId: "s1",
      title: "Study 1",
      authors: ["Alice Smith", "John D. Lee"],
      year: 2024,
    },
    {
      id: "p2",
      scholarId: "s1",
      title: "Study 2",
      authors: ["Alice Smith", "John M. Lee"],
      year: 2025,
    },
    {
      id: "p3",
      scholarId: "s1",
      title: "Study 3",
      authors: ["Alice Smith", "John Lee"],
      year: 2025,
    },
  ]);
  const extNodes = graphConflict.nodes.filter((n) => !n.isTracked);
  assert.equal(extNodes.length, 3);
});

test("global network matches tracked aliases, detects direct bridges and bridge collaborators, and deduplicates DOIs", () => {
  const scholars = [
    {
      id: "s-doudna",
      name: "Jennifer Doudna",
      affiliation: "UC Berkeley",
      researchFocus: "CRISPR / Gene Editing",
      pubmedQuery: "Doudna JA[Author] AND Berkeley[Affiliation]",
      citationsCount: 120000,
      hIndex: 145,
      worksCount: 410,
    },
    {
      id: "s-chen",
      name: "陈新 (Xin Chen)",
      affiliation: "Stanford University",
      researchFocus: "Immunology",
      citationsCount: 18500,
      hIndex: 62,
      worksCount: 130,
    },
    {
      id: "s-theis",
      name: "Fabian J. Theis",
      affiliation: "Helmholtz Munich",
      researchFocus: "Single-Cell Genomics",
      citationsCount: 95000,
      hIndex: 118,
      worksCount: 380,
    },
  ];

  const papers = [
    // Direct cross-tracked-scholar collaboration (Doudna + Xin Chen + shared external Bob Wang)
    // Only assigned to scholarId = s-doudna, yet Xin Chen must match via mixed alias!
    {
      id: "p1",
      scholarId: "s-doudna",
      title: "CRISPR Immune Screen",
      authors: ["Doudna JA", "Chen, Xin", "Bob Wang"],
      venue: "Nature",
      year: 2025,
      publishedDate: "2025-05-12",
      doi: "10.1038/s41586-025-00001-1",
      url: "https://doi.org/10.1038/s41586-025-00001-1",
      matchedTopics: ["CRISPR"],
      citationCount: 85,
    },
    // Duplicate DOI copy under s-chen must deduplicate cleanly instead of double-counting!
    {
      id: "p1-dup",
      scholarId: "s-chen",
      title: "CRISPR Immune Screen",
      authors: ["Jennifer A. Doudna", "Xin Chen", "Bob Wang"],
      venue: "Nature",
      year: 2025,
      publishedDate: "2025-05-12",
      doi: "https://doi.org/10.1038/s41586-025-00001-1",
      matchedTopics: ["Immunology"],
      citationCount: 90,
    },
    // Bob Wang ALSO collaborates with Fabian Theis -> Bob Wang becomes a 3-scholar bridge collaborator!
    {
      id: "p2",
      scholarId: "s-theis",
      title: "Foundation Models for Perturbation",
      authors: ["Fabian Theis", "Bob Wang", "Clara Lin"],
      venue: "Nature Methods",
      year: 2026,
      publishedDate: "2026-02-01",
      doi: "10.1038/s41592-026-00002-2",
      matchedTopics: ["Single-Cell"],
      citationCount: 40,
    },
    // Second paper between Doudna and Bob Wang
    {
      id: "p3",
      scholarId: "s-doudna",
      title: "Base Editing Kinetics",
      authors: ["Jennifer Doudna", "Wang, Bob", "Xinyi Chen"],
      venue: "Science",
      year: 2024,
      publishedDate: "2024-09-10",
      doi: "10.1126/science.2024.0003",
      matchedTopics: ["CRISPR"],
      citationCount: 110,
    },
  ];

  const graph = buildScholarNetwork(scholars, papers, { scope: "global" });

  assert.equal(graph.emptyReason, null);
  assert.equal(graph.stats.papersConsidered, 3); // p1-dup merged into p1
  assert.equal(graph.stats.trackedScholarsInGraph, 3);
  assert.equal(graph.stats.directTrackedBridges, 1); // Doudna <-> Xin Chen

  // Direct bridge edge exists between Doudna and Xin Chen
  const directBridge = graph.edges.find((e) => e.isDirectTrackedBridge);
  assert.ok(directBridge);
  assert.equal(directBridge.weight, 1);
  assert.equal(directBridge.isBridge, true);
  assert.deepEqual(
    [directBridge.source, directBridge.target].sort(),
    ["tracked:s-chen", "tracked:s-doudna"],
  );
  // Merged paper carried max citations (90) and unioned topics
  assert.equal(directBridge.papers[0].citationCount, 90);
  assert.deepEqual(directBridge.papers[0].matchedTopics.sort(), ["CRISPR", "Immunology"]);

  // Xinyi Chen must stay external (NOT merged into tracked Xin Chen!)
  const xinyiNode = graph.nodes.find((n) => n.name === "Xinyi Chen");
  assert.ok(xinyiNode);
  assert.equal(xinyiNode.isTracked, false);

  // Bob Wang is detected as a bridge collaborator linking all 3 tracked scholars!
  const bobNode = graph.nodes.find((n) => n.name === "Bob Wang");
  assert.ok(bobNode);
  assert.equal(bobNode.isTracked, false);
  assert.equal(bobNode.isBridgeCollaborator, true);
  assert.equal(bobNode.connectedTrackedScholarIds.length, 3);
  assert.equal(bobNode.paperCount, 3);
  assert.equal(bobNode.totalCitations, 90 + 40 + 110);
  assert.equal(bobNode.recentYear, 2026);
  assert.equal(bobNode.researchLine, "CRISPR");
  assert.equal(graph.stats.bridgeCollaborators, 1);

  // Tracked scholar retains profile citationsCount
  const doudnaNode = graph.nodes.find((n) => n.id === "tracked:s-doudna");
  assert.ok(doudnaNode);
  assert.equal(doudnaNode.totalCitations, 120000);
  assert.equal(doudnaNode.hIndex, 145);
});

test("single-scholar ego network isolates focal scholar neighborhood and preserves co-author clusters", () => {
  const scholars = [
    { id: "s1", name: "Alice Zhang" },
    { id: "s2", name: "David Miller" },
  ];
  const papers = [
    {
      id: "p1",
      scholarId: "s1",
      title: "Alice + Co1 + Co2",
      authors: ["Alice Zhang", "Mei Li", "Ken Sato"],
      year: 2025,
    },
    {
      id: "p2",
      scholarId: "s1",
      title: "Alice + Co1",
      authors: ["Alice Zhang", "Mei Li"],
      year: 2026,
    },
    {
      id: "p3",
      scholarId: "s2",
      title: "Unrelated David Paper",
      authors: ["David Miller", "Sarah Connor"],
      year: 2025,
    },
  ];

  const ego = buildScholarNetwork(scholars, papers, { scope: "s1" });
  assert.equal(ego.emptyReason, null);
  assert.equal(ego.egoNodeId, "tracked:s1");

  const nodeNames = ego.nodes.map((n) => n.name).sort();
  assert.deepEqual(nodeNames, ["Alice Zhang", "Ken Sato", "Mei Li"]);
  assert.equal(ego.nodes.find((n) => n.id === "tracked:s1")?.isEgoCenter, true);

  // Includes edge between Mei Li and Ken Sato (cluster edge among Alice's co-authors)
  assert.equal(ego.edges.length, 3);
  const coEdge = ego.edges.find(
    (e) =>
      [e.sourceName, e.targetName].sort().join("|") === "Ken Sato|Mei Li",
  );
  assert.ok(coEdge);
  assert.equal(coEdge.weight, 1);

  // With minCoauthoredPapers = 2, only Alice <-> Mei Li survives
  const egoStrong = buildScholarNetwork(scholars, papers, {
    scope: "s1",
    minCoauthoredPapers: 2,
  });
  assert.equal(egoStrong.nodes.length, 2);
  assert.equal(egoStrong.edges.length, 1);
  assert.equal(egoStrong.edges[0].weight, 2);
});

test("pure CJK tracked scholar infers Latin alias unambiguously across papers without self-ghosting", () => {
  const scholars = [{ id: "cjk1", name: "陈新", affiliation: "Stanford" }];
  const papers = [
    {
      id: "p1",
      scholarId: "cjk1",
      title: "Paper A",
      authors: ["Xin Chen", "Yifan Zhang"],
      year: 2025,
    },
    {
      id: "p2",
      scholarId: "cjk1",
      title: "Paper B",
      authors: ["Xin Chen", "Wei Li"],
      year: 2026,
    },
  ];

  const graph = buildScholarNetwork(scholars, papers, { scope: "cjk1" });
  assert.equal(graph.emptyReason, null);
  // Nodes must be ["陈新", "Wei Li", "Yifan Zhang"] — NOT a ghost "Xin Chen" node!
  assert.equal(graph.nodes.length, 3);
  assert.ok(!graph.nodes.some((n) => n.name === "Xin Chen"));
  assert.equal(graph.nodes.find((n) => n.id === "tracked:cjk1")?.paperCount, 2);
});

test("filters (year range, minCoauthoredPapers, maxNodes cap) and empty reasons work cleanly", () => {
  // Empty: no scholars
  const e1 = buildScholarNetwork([], []);
  assert.equal(e1.emptyReason, "no_scholars");

  const scholars = [
    { id: "s1", name: "Alpha One" },
    { id: "s2", name: "Beta Two" },
  ];
  // Empty: no papers
  assert.equal(buildScholarNetwork(scholars, []).emptyReason, "no_papers");

  // Empty: solo papers only (no co-authors)
  assert.equal(
    buildScholarNetwork(scholars, [
      { id: "solo", scholarId: "s1", title: "Solo", authors: ["Alpha One"], year: 2025 },
    ]).emptyReason,
    "no_coauthors",
  );

  // Rich dataset for year filter, min threshold, and maxNodes cap
  const papers = [
    {
      id: "p-old",
      scholarId: "s1",
      title: "Old Collaboration",
      authors: ["Alpha One", "Old Collab"],
      year: 2019,
    },
    {
      id: "p-bridge-1",
      scholarId: "s1",
      title: "Bridge 1",
      authors: ["Alpha One", "Shared Bridge", "Periph A", "Periph B", "Periph C"],
      year: 2024,
    },
    {
      id: "p-bridge-2",
      scholarId: "s2",
      title: "Bridge 2",
      authors: ["Beta Two", "Shared Bridge", "Periph D", "Periph E"],
      year: 2025,
    },
  ];

  // Year filter excludes 2019 paper
  const recent = buildScholarNetwork(scholars, papers, { yearFrom: 2024, yearTo: 2025 });
  assert.equal(recent.emptyReason, null);
  assert.ok(!recent.nodes.some((n) => n.name === "Old Collab"));
  assert.equal(recent.stats.availableMinYear, 2019);
  assert.equal(recent.stats.availableMaxYear, 2025);

  // Year filter with no match yields filtered_out
  const noneInRange = buildScholarNetwork(scholars, papers, { yearFrom: 2026, yearTo: 2026 });
  assert.equal(noneInRange.emptyReason, "filtered_out");

  // maxNodes = 3 must retain both tracked scholars (Alpha One, Beta Two) AND the bridge collaborator (Shared Bridge)!
  const capped = buildScholarNetwork(scholars, papers, { maxNodes: 3 });
  assert.equal(capped.nodes.length, 3);
  assert.ok(capped.stats.truncatedNodeCount > 0);
  assert.deepEqual(
    capped.nodes.map((n) => n.name).sort(),
    ["Alpha One", "Beta Two", "Shared Bridge"],
  );

  // Search helper finds nodes by name & diacritic/case insensitive query
  const hits = searchNetworkNodes(capped.nodes, "bridge");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, "Shared Bridge");

  // extractPaperYear helper fallback to publishedDate
  assert.equal(extractPaperYear({ year: null, publishedDate: "2023-08-14" }), 2023);
  assert.equal(extractPaperYear({ year: 2025, publishedDate: "2023-08-14" }), 2025);
});

test("anti-hijack initial guards, self-loop prevention, and large-author consortium safeguard", () => {
  const scholars = [
    { id: "s-xin", name: "Xin Chen" },
    { id: "s-other", name: "Laura Evans" },
  ];

  // 1. On Laura's paper, single-initial "X. Chen" must NOT falsely bridge to tracked Xin Chen
  // 2. Duplicate author names in same paper must never create a self-loop
  // 3. On Xin Chen's own paper containing BOTH "Xin Chen" and "X. Chen", "X. Chen" stays separate
  const graph = buildScholarNetwork(scholars, [
    {
      id: "p-laura",
      scholarId: "s-other",
      title: "Unrelated Cohort",
      authors: ["Laura Evans", "Laura Evans", "X. Chen"],
      year: 2025,
    },
    {
      id: "p-xin",
      scholarId: "s-xin",
      title: "Two Chens Study",
      authors: ["Xin Chen", "X. Chen"],
      year: 2025,
    },
  ]);

  assert.equal(graph.stats.directTrackedBridges, 0);
  assert.ok(graph.edges.every((e) => e.source !== e.target));
  const xChenNode = graph.nodes.find((n) => n.name === "X. Chen");
  assert.ok(xChenNode);
  assert.equal(xChenNode.isTracked, false);

  // 4. Large consortium paper (32 authors) stays bounded and connects tracked scholar cleanly
  const manyAuthors = [
    "Xin Chen",
    ...Array.from({ length: 31 }, (_, i) => `Author${i + 1} Surname${i + 1}`),
  ];
  const consortiumGraph = buildScholarNetwork(
    [{ id: "s-xin", name: "Xin Chen" }],
    [{ id: "p-big", scholarId: "s-xin", title: "Consortium Atlas", authors: manyAuthors, year: 2026 }],
    { maxNodes: 80 },
  );
  assert.equal(consortiumGraph.nodes.length, 32);
  // Full clique would be 32*31/2 = 496 edges; bounded safeguard keeps edges significantly smaller
  assert.ok(consortiumGraph.edges.length < 200);
  // Tracked scholar Xin Chen is still connected to all 31 co-authors
  const xinNode = consortiumGraph.nodes.find((n) => n.id === "tracked:s-xin");
  assert.ok(xinNode);
  assert.equal(xinNode.degree, 31);
});

test("node cap leaving zero surviving edges reports filtered_out instead of null emptyReason", () => {
  const scholars = [
    { id: "s1", name: "Alice One" },
    { id: "s2", name: "Bob Two" },
  ];
  // Two disjoint tracked scholars each only co-authoring with distinct externals
  const papers = [
    { id: "p1", scholarId: "s1", title: "Paper 1", authors: ["Alice One", "Ext Alpha"], year: 2025 },
    { id: "p2", scholarId: "s2", title: "Paper 2", authors: ["Bob Two", "Ext Beta"], year: 2025 },
  ];
  // maxNodes=2 keeps only the 2 tracked scholars with 0 mutual edges -> must set emptyReason="filtered_out"
  const capped = buildScholarNetwork(scholars, papers, { maxNodes: 2 });
  assert.equal(capped.nodes.length, 0);
  assert.equal(capped.edges.length, 0);
  assert.equal(capped.emptyReason, "filtered_out");
});

test("computeScholarNetworkLayout is deterministic, finite, and guarantees generous collision-free spacing on small and dense graphs", () => {
  // Empty graph safety
  const emptyGraph = buildScholarNetwork([], []);
  const emptyLayout = computeScholarNetworkLayout(emptyGraph);
  assert.equal(Object.keys(emptyLayout.positions).length, 0);
  assert.equal(emptyLayout.overlapPairs, 0);

  // Small 12-node network
  const smallScholars = [
    { id: "s1", name: "Jennifer Doudna" },
    { id: "s2", name: "Xin Chen" },
  ];
  const smallPapers = [
    {
      id: "p1",
      scholarId: "s1",
      title: "Study A",
      authors: ["Jennifer Doudna", "Xin Chen", "Bob Wang", "Clara Lin", "Marcus Weber"],
      year: 2025,
    },
    {
      id: "p2",
      scholarId: "s1",
      title: "Study B",
      authors: ["Jennifer Doudna", "Bob Wang", "Elena Rossi", "David Kim", "Hannah Patel"],
      year: 2026,
    },
    {
      id: "p3",
      scholarId: "s2",
      title: "Study C",
      authors: ["Xin Chen", "Bob Wang", "Mei Li", "Ken Sato", "Sophia Meyer", "Omar Farooq"],
      year: 2025,
    },
  ];
  const smallGraph = buildScholarNetwork(smallScholars, smallPapers);
  assert.equal(smallGraph.nodes.length, 12);

  for (const layoutMode of ["force", "circular"]) {
    const run1 = computeScholarNetworkLayout(smallGraph, { layout: layoutMode });
    const run2 = computeScholarNetworkLayout(smallGraph, { layout: layoutMode });
    assert.deepEqual(run1.positions, run2.positions);
    assert.equal(run1.overlapPairs, 0);
    assert.ok(
      run1.minEdgeGap >= 40,
      `Expected small ${layoutMode} minEdgeGap >= 40, got ${run1.minEdgeGap}`,
    );
    for (const node of smallGraph.nodes) {
      const pos = run1.positions[node.id];
      assert.ok(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y));
    }
  }

  // Dense ~60-node multi-cluster network with multi-author cliques and cross-scholar bridges
  const denseScholars = [
    { id: "s1", name: "Jennifer Doudna" },
    { id: "s2", name: "Fabian J. Theis" },
    { id: "s3", name: "Xin Chen" },
    { id: "s4", name: "Feng Zhang" },
    { id: "s5", name: "Aviv Regev" },
  ];
  const densePapers = [
    {
      id: "d1",
      scholarId: "s1",
      title: "CRISPR Atlas 1",
      authors: [
        "Jennifer Doudna",
        "Lucas Chen",
        "Hannah Patel",
        "Marcus Weber",
        "Elena Rossi",
        "Noah Kim",
        "Sofia Alvarez",
        "Liam Brooks",
        "Chloe Martin",
      ],
      year: 2025,
    },
    {
      id: "d2",
      scholarId: "s4",
      title: "RNA Effectors",
      authors: [
        "Feng Zhang",
        "Jennifer Doudna",
        "Lucas Chen",
        "Maya Rao",
        "Ethan Cole",
        "Zoe Grant",
        "Aiden Wu",
        "Iris Cho",
        "Victor Hugo",
        "Tessa Lind",
      ],
      year: 2026,
    },
    {
      id: "d3",
      scholarId: "s2",
      title: "Perturbation Models 1",
      authors: [
        "Fabian J. Theis",
        "Lukas Heumos",
        "Malte Luecken",
        "Maren Buettner",
        "Felix Fischer",
        "Anna Schaar",
        "Philipp Angerer",
        "David Fischer",
        "Giovanni Palla",
        "Hanna Spitzer",
        "Mohammad Lotfollahi",
      ],
      year: 2025,
    },
    {
      id: "d4",
      scholarId: "s2",
      title: "Perturbation Models 2",
      authors: [
        "Fabian J. Theis",
        "Mohammad Lotfollahi",
        "Ilia Kats",
        "Stefan Peidli",
        "Yuge Ji",
        "Laura Martens",
        "Dominik Klein",
        "Sergei Rybakov",
      ],
      year: 2026,
    },
    {
      id: "d5",
      scholarId: "s5",
      title: "Human Cell Atlas",
      authors: [
        "Aviv Regev",
        "Fabian J. Theis",
        "Malte Luecken",
        "Mohammad Lotfollahi",
        "Orit Rozenblatt",
        "Joshua Levin",
        "Kamil Slowikowski",
        "Bo Li",
        "Gokcen Eraslan",
        "Tom Norman",
        "Britt Adamson",
        "Luke Gilbert",
      ],
      year: 2025,
    },
    {
      id: "d6",
      scholarId: "s3",
      title: "Immune Plasticity",
      authors: [
        "Xin Chen",
        "Mei Li",
        "Ken Sato",
        "Wei-Ming Lin",
        "Yifan Zhang",
        "Xinyi Chen",
        "Omar Farooq",
        "Sophia Meyer",
        "Daniel Cho",
        "Claire Dubois",
        "Mateo Silva",
        "Amina Hassan",
      ],
      year: 2025,
    },
    {
      id: "d7",
      scholarId: "s3",
      title: "Cross-Cluster Bridge Paper",
      authors: ["Xin Chen", "Jennifer Doudna", "Aviv Regev", "Lucas Chen", "Mei Li", "Bo Li"],
      year: 2026,
    },
    {
      id: "d8",
      scholarId: "s2",
      title: "Cross-Cluster Bridge Paper 2",
      authors: ["Fabian J. Theis", "Feng Zhang", "Mohammad Lotfollahi", "Maya Rao", "Wei-Ming Lin"],
      year: 2026,
    },
  ];
  const denseGraph = buildScholarNetwork(denseScholars, densePapers, { maxNodes: 80 });
  assert.ok(denseGraph.nodes.length >= 50);

  for (const layoutMode of ["force", "circular"]) {
    const res = computeScholarNetworkLayout(denseGraph, { layout: layoutMode });
    assert.equal(res.overlapPairs, 0, `Dense ${layoutMode} must have 0 overlapping node pairs`);
    assert.ok(
      res.minEdgeGap >= 16,
      `Expected dense ${layoutMode} minEdgeGap >= 16, got ${res.minEdgeGap}`,
    );
    assert.equal(res.recommendedZoom, 1);
  }
});

test("computeScholarNetworkLayout handles ego star hubs, disconnected components, and high-cap 120-node graphs cleanly", () => {
  // 1. Ego star network with 35 collaborators
  const egoScholars = [{ id: "s-ego", name: "Alice Star" }];
  const egoPapers = [];
  for (let b = 0; b < 5; b += 1) {
    egoPapers.push({
      id: `ep-${b}`,
      scholarId: "s-ego",
      title: `Cohort ${b}`,
      authors: [
        "Alice Star",
        ...Array.from({ length: 7 }, (_, k) => `Coauthor${b}_${k} Family${b}_${k}`),
      ],
      year: 2025,
    });
  }
  const egoGraph = buildScholarNetwork(egoScholars, egoPapers, { scope: "s-ego", maxNodes: 80 });
  assert.equal(egoGraph.nodes.length, 36);
  for (const layoutMode of ["force", "circular"]) {
    const egoLayout = computeScholarNetworkLayout(egoGraph, { layout: layoutMode });
    assert.equal(egoLayout.overlapPairs, 0);
    assert.ok(egoLayout.minEdgeGap >= 18, `Ego ${layoutMode} gap was ${egoLayout.minEdgeGap}`);
    const egoPos = egoLayout.positions["tracked:s-ego"];
    assert.ok(egoPos);
    // Ego node should sit close to the layout center
    assert.ok(Math.hypot(egoPos.x, egoPos.y) < 120);
  }

  // 2. Three completely disconnected labs
  const discScholars = [
    { id: "d1", name: "Lab One" },
    { id: "d2", name: "Lab Two" },
    { id: "d3", name: "Lab Three" },
  ];
  const discPapers = [
    { id: "dp1", scholarId: "d1", title: "L1", authors: ["Lab One", "A1 B1", "A2 B2", "A3 B3"], year: 2025 },
    { id: "dp2", scholarId: "d2", title: "L2", authors: ["Lab Two", "C1 D1", "C2 D2", "C3 D3"], year: 2025 },
    { id: "dp3", scholarId: "d3", title: "L3", authors: ["Lab Three", "E1 F1", "E2 F2", "E3 F3"], year: 2025 },
  ];
  const discGraph = buildScholarNetwork(discScholars, discPapers);
  const discLayout = computeScholarNetworkLayout(discGraph, { layout: "force" });
  assert.equal(discLayout.overlapPairs, 0);
  assert.ok(discLayout.minEdgeGap >= 25);

  // 3. Large 120-node graph scales node sizes & recommendedZoom cleanly with zero overlap
  const bigScholars = Array.from({ length: 4 }, (_, i) => ({
    id: `big-${i}`,
    name: `Principal${i} Investigator${i}`,
  }));
  const bigPapers = [];
  for (let i = 0; i < 4; i += 1) {
    for (let g = 0; g < 6; g += 1) {
      bigPapers.push({
        id: `bp-${i}-${g}`,
        scholarId: `big-${i}`,
        title: `Big Paper ${i}-${g}`,
        authors: [
          `Principal${i} Investigator${i}`,
          ...Array.from({ length: 5 }, (_, k) => `Member${i}_${g}_${k} Surname${i}_${g}_${k}`),
        ],
        year: 2025,
      });
    }
  }
  const bigGraph = buildScholarNetwork(bigScholars, bigPapers, { maxNodes: 150 });
  assert.ok(bigGraph.nodes.length >= 110);
  const bigLayout = computeScholarNetworkLayout(bigGraph, { layout: "force" });
  assert.equal(bigLayout.overlapPairs, 0);
  assert.ok(bigLayout.recommendedZoom > 1);
  assert.ok(bigLayout.minEdgeGap >= 10, `Large 120-node gap was ${bigLayout.minEdgeGap}`);

  // Node size hierarchy check
  const sampleTracked = computeNetworkNodeSize(
    {
      isEgoCenter: false,
      isTracked: true,
      isBridgeCollaborator: false,
      paperCount: 8,
      degree: 12,
      connectedTrackedScholarIds: [],
    },
    20,
  );
  const sampleExternal = computeNetworkNodeSize(
    {
      isEgoCenter: false,
      isTracked: false,
      isBridgeCollaborator: false,
      paperCount: 1,
      degree: 2,
      connectedTrackedScholarIds: [],
    },
    20,
  );
  const sampleTrackedDense = computeNetworkNodeSize(
    {
      isEgoCenter: false,
      isTracked: true,
      isBridgeCollaborator: false,
      paperCount: 8,
      degree: 12,
      connectedTrackedScholarIds: [],
    },
    120,
  );
  assert.ok(sampleTracked > sampleExternal);
  assert.ok(sampleTrackedDense < sampleTracked);
});

