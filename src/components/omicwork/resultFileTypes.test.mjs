import test from "node:test";
import assert from "node:assert/strict";
import {
  RESULT_FILE_TYPE_ORDER,
  buildResultFileTypeOptions,
  classifyResultFileType,
  countResultFileTypes,
  extractResultFileExtension,
  filterResultFiles,
  resolveActiveResultFileFilter,
} from "./resultFileTypes.ts";

test("extractResultFileExtension handles casing, missing dots, Windows paths, and compound bio extensions", () => {
  assert.equal(extractResultFileExtension({ extension: ".PNG" }), ".png");
  assert.equal(extractResultFileExtension({ extension: "svg" }), ".svg");
  assert.equal(
    extractResultFileExtension({ extension: "", path: "C:\\project\\plots\\Fig1_UMAP.TIFF" }),
    ".tiff",
  );
  // Compound extension overrides truncated ".gz"
  assert.equal(
    extractResultFileExtension({ extension: ".gz", path: "results/deg_all.csv.gz" }),
    ".csv.gz",
  );
  assert.equal(
    extractResultFileExtension({ extension: ".gz", name: "variants.vcf.gz" }),
    ".vcf.gz",
  );
  assert.equal(
    extractResultFileExtension({ extension: "", path: "archive/run_bundle.tar.gz" }),
    ".tar.gz",
  );
  // Dot inside parent folder name must not be treated as file extension
  assert.equal(
    extractResultFileExtension({ extension: "", path: "v1.2/README" }),
    "",
  );
  // Dotfile without extension
  assert.equal(
    extractResultFileExtension({ extension: "", name: ".gitignore" }),
    "",
  );
});

test("classifyResultFileType classifies common bioinformatics figures, PDFs, tables, reports, scripts, and archives", () => {
  // Images
  for (const name of [
    "umap.png",
    "heatmap.jpg",
    "volcano.jpeg",
    "dotplot.webp",
    "pathway.svg",
    "microscopy.tif",
    "panel_a.tiff",
    "vector.eps",
  ]) {
    assert.equal(
      classifyResultFileType({ name, extension: "", previewKind: "binary", role: "figure" }),
      "image",
      `Expected ${name} to classify as image`,
    );
  }

  // PDF stays separate from raster/SVG images even when backend marks role="figure"
  assert.equal(
    classifyResultFileType({
      name: "Fig1_publication.pdf",
      extension: ".pdf",
      previewKind: "pdf",
      role: "figure",
    }),
    "pdf",
  );

  // Data & tables (tabular + bioinformatics objects + JSON + compressed tables)
  for (const name of [
    "deg_results.csv",
    "markers.tsv",
    "supplementary.xlsx",
    "legacy_table.xls",
    "expression.parquet",
    "seurat_clustered.rds",
    "workspace.RData",
    "adata_annotated.h5ad",
    "matrix.h5",
    "counts.loom",
    "metrics.json",
    "deg_all.csv.gz",
    "markers.tsv.gz",
    "peaks.bed.gz",
    "calls.vcf.gz",
  ]) {
    assert.equal(
      classifyResultFileType({ name }),
      "table",
      `Expected ${name} to classify as table`,
    );
  }

  // Documents & reports
  for (const name of [
    "summary.md",
    "multiqc_report.html",
    "index.htm",
    "session_info.txt",
    "methods_draft.docx",
    "pipeline.log",
    "params.yaml",
  ]) {
    assert.equal(
      classifyResultFileType({ name }),
      "document",
      `Expected ${name} to classify as document`,
    );
  }

  // Scripts & notebooks (ipynb stays code even when previewKind is "json")
  assert.equal(
    classifyResultFileType({
      name: "02_clustering.ipynb",
      extension: ".ipynb",
      previewKind: "json",
      role: "notebook",
    }),
    "code",
  );
  for (const name of [
    "plot_figures.R",
    "analysis.Rmd",
    "report.qmd",
    "run_scanpy.py",
    "submit.sh",
    "workflow.smk",
    "main.nf",
    "Snakefile",
  ]) {
    assert.equal(
      classifyResultFileType({ name }),
      "code",
      `Expected ${name} to classify as code`,
    );
  }

  // Archives / binary sequencing outputs / unknown -> other
  for (const name of [
    "all_figures.zip",
    "results_export.tar.gz",
    "aligned.bam",
    "reads.fastq.gz",
    "artifact.bin",
    "README_NO_EXT",
  ]) {
    assert.equal(
      classifyResultFileType({ name, previewKind: "other", role: "other" }),
      "other",
      `Expected ${name} to classify as other`,
    );
  }
});

test("classifyResultFileType falls back cleanly to previewKind and role when extension is missing", () => {
  assert.equal(
    classifyResultFileType({ name: "inline_plot", previewKind: "image", role: "other" }),
    "image",
  );
  assert.equal(
    classifyResultFileType({ name: "exported_pdf", previewKind: "pdf", role: "other" }),
    "pdf",
  );
  assert.equal(
    classifyResultFileType({ name: "deg_matrix", previewKind: "table", role: "other" }),
    "table",
  );
  assert.equal(
    classifyResultFileType({ name: "summary_doc", previewKind: "markdown", role: "other" }),
    "document",
  );
  assert.equal(
    classifyResultFileType({ name: "run_script", previewKind: "code", role: "other" }),
    "code",
  );
  assert.equal(
    classifyResultFileType({ name: "seurat_obj", previewKind: "binary", role: "matrix" }),
    "table",
  );
  assert.equal(
    classifyResultFileType({ name: "qc_output", previewKind: "binary", role: "report" }),
    "document",
  );
  assert.equal(
    classifyResultFileType({ name: "unknown_fig", previewKind: "binary", role: "figure" }),
    "image",
  );
});

test("countResultFileTypes and buildResultFileTypeOptions count accurately and omit empty secondary groups", () => {
  const sampleAssets = [
    { id: "1", name: "umap.png", extension: ".png", previewKind: "image", role: "figure" },
    { id: "2", name: "heatmap.svg", extension: ".svg", previewKind: "image", role: "figure" },
    { id: "3", name: "fig1.pdf", extension: ".pdf", previewKind: "pdf", role: "figure" },
    { id: "4", name: "deg.csv", extension: ".csv", previewKind: "table", role: "result_table" },
    { id: "5", name: "adata.h5ad", extension: ".h5ad", previewKind: "binary", role: "matrix" },
    { id: "6", name: "multiqc.html", extension: ".html", previewKind: "text", role: "report" },
  ];

  const counts = countResultFileTypes(sampleAssets);
  assert.deepEqual(counts, {
    all: 6,
    image: 2,
    pdf: 1,
    table: 2,
    document: 1,
    code: 0,
    other: 0,
  });

  const options = buildResultFileTypeOptions(sampleAssets);
  assert.deepEqual(
    options.map((o) => [o.id, o.count]),
    [
      ["all", 6],
      ["image", 2],
      ["pdf", 1],
      ["table", 2],
      ["document", 1],
    ],
  );
  assert.equal(options[0].labelZh, "全部");
  assert.equal(options[0].labelEn, "All");

  // Empty list still keeps "all" with count 0
  const emptyOptions = buildResultFileTypeOptions([]);
  assert.deepEqual(
    emptyOptions.map((o) => [o.id, o.count]),
    [["all", 0]],
  );

  // Order constant covers all 6 groups
  assert.equal(RESULT_FILE_TYPE_ORDER.length, 6);
});

test("resolveActiveResultFileFilter and filterResultFiles avoid empty-category traps and combine type + query", () => {
  const assets = [
    {
      id: "a1",
      name: "Fig1_UMAP.png",
      path: "figures/Fig1_UMAP.png",
      extension: ".png",
      description: "Cluster UMAP overview",
    },
    {
      id: "a2",
      name: "Fig2_Heatmap.pdf",
      path: "figures/Fig2_Heatmap.pdf",
      extension: ".pdf",
      description: "Top marker genes heatmap",
    },
    {
      id: "a3",
      name: "deg_Tcell.csv",
      path: "tables/deg_Tcell.csv",
      extension: ".csv",
      description: "Differential expression markers",
    },
  ];

  // Active category still present -> preserved
  assert.equal(resolveActiveResultFileFilter("pdf", assets), "pdf");
  // Active category no longer has files -> safely resets to "all"
  assert.equal(resolveActiveResultFileFilter("code", assets), "all");
  assert.equal(resolveActiveResultFileFilter("pdf", []), "all");

  // Type filtering
  assert.deepEqual(
    filterResultFiles(assets, "all").map((a) => a.id),
    ["a1", "a2", "a3"],
  );
  assert.deepEqual(
    filterResultFiles(assets, "image").map((a) => a.id),
    ["a1"],
  );
  assert.deepEqual(
    filterResultFiles(assets, "table").map((a) => a.id),
    ["a3"],
  );

  // Combined type + search query (matches name, description, extension, path)
  assert.deepEqual(
    filterResultFiles(assets, "all", "marker").map((a) => a.id),
    ["a2", "a3"],
  );
  assert.deepEqual(
    filterResultFiles(assets, "pdf", "marker").map((a) => a.id),
    ["a2"],
  );
  assert.deepEqual(
    filterResultFiles(assets, "image", "marker").map((a) => a.id),
    [],
  );
  assert.deepEqual(
    filterResultFiles(assets, "all", ".csv").map((a) => a.id),
    ["a3"],
  );
});

test("handles uppercase extensions, whitespace, nullish fields, and full 6-group canonical order", () => {
  const mixed = [
    { name: "archive.ZIP", extension: "  .ZIP  ", path: null, previewKind: null, role: null },
    { name: "plot.R", extension: " R ", path: "scripts/plot.R" },
    { name: "report.HTML", extension: ".HTML" },
    { name: "obj.H5AD", extension: ".H5AD" },
    { name: "panel.PDF", extension: "PDF" },
    { name: "fig.PNG", extension: ".PNG" },
  ];

  const options = buildResultFileTypeOptions(mixed);
  assert.deepEqual(
    options.map((o) => [o.id, o.count]),
    [
      ["all", 6],
      ["image", 1],
      ["pdf", 1],
      ["table", 1],
      ["document", 1],
      ["code", 1],
      ["other", 1],
    ],
  );
  // Empty / completely nullish item degrades safely to "other"
  assert.equal(classifyResultFileType({}), "other");
  assert.equal(extractResultFileExtension({ extension: ".", name: null, path: undefined }), "");
});
