export type Locale = 'zh' | 'en';

export interface PromoCopy {
  locale: Locale;
  fontSans: string;
  act1: {
    headlineLines: readonly string[];
    headlineFontSize: number;
    promptTop: number;
    promptText: string;
    chaosProps: readonly string[];
    freezeHeadline: string;
    freezeFontSize: number;
  };
  act2: {
    revealText: string;
    revealFontSize: number;
  };
  macroZotero: {
    askBtn: string;
    saveIdeaToolbar: string;
    engineTitle: string;
    engineBadge: string;
    contextPrefix: string;
    linkedBadge: string;
    starterPrompts: readonly [string, string, string];
    userPrompt: string;
    analysisHeader: string;
    statusDone: string;
    statusAnalyzing: string;
    line1Prefix: string;
    line1Mid: string;
    line2Text: string;
    line3Prefix: string;
    line3Suffix: string;
    writebackIdle: string;
    writebackDone: string;
    saveIdeaBottom: string;
  };
  macroScholar: {
    searchQuery: string;
    extraSourcesPill: string;
    q1Badge: string;
    orcidBadge: string;
    actionIdle: string;
    actionDone: string;
    citationsLabel: string;
    abstractAfter: string;
    heatmapTitle: string;
    journalsBadge: string;
    months: readonly string[];
  };
  macroLab: {
    sopTitle: string;
    steps: readonly [string, string, string];
    dailyTitle: string;
    qcIdle: string;
    qcDone: string;
    noteLinePrefix: string;
    noteLineMid: string;
    noteLineEnd: string;
    linkedLabel: string;
    chipLog: string;
    chipSop: string;
    popoverLog: string;
    popoverSop: string;
    popoverWetLab: string;
    popoverFooter: string;
    pasteTag: string;
    pasteTitle: string;
    exportSubtitle: string;
    exportTitle: string;
  };
  act4: {
    floatingPill: string;
    versionBadge: string;
    statusPill: string;
    kpis: readonly [string, string, string, string];
    card1Title: string;
    card1Synced: string;
    card1Model: string;
    card1Writeback: string;
    card1Insight: string;
    card1Tags: readonly [string, string, string];
    card2Title: string;
    card2Q1: string;
    card2Meta: string;
    card3Title: string;
    card3Badge: string;
    card3Row1: string;
    card3Chip1: string;
    card3Row2: string;
    preflight: readonly [string, string, string];
    timelineHeader: string;
    dayPrefix: string;
    acceptedHeader: string;
    acceptedCenter: string;
    acceptedNodeBadge: string;
    lanes: readonly [string, string, string];
    nodes: readonly [string, string, string, string, string, string, string, string, string];
  };
  act5: {
    pill: string;
    repoUrl: string;
  };
  poster: {
    badge: string;
    headline: string;
    cta: string;
  };
}

export const PROMO_COPY: Record<Locale, PromoCopy> = {
  zh: {
    locale: 'zh',
    fontSans: '"Noto Sans SC", "Microsoft YaHei UI", "Segoe UI", system-ui, sans-serif',
    act1: {
      headlineLines: ['AI 时代做科研。'],
      headlineFontSize: 72,
      promptTop: 344,
      promptText: '“帮我精读这篇 Nature”',
      chaosProps: [
        'Chrome · 23 个标签页未关闭',
        '复制到网页端：请总结全文…',
        '无法直接读取 PDF 局部图表',
        'Zotero 笔记未同步 · 3 天前',
        '文献汇总_v14_最终版.xlsx',
        'Context limit exceeded',
        '灵感备忘录（未归档 47 条）',
        '审稿意见 R2 · 3 天后截止',
        '重新上传 PDF，刚才的上下文丢了',
        '实验记录_2026_未命名(6).docx',
        'PubMed / arXiv 漏追 12 篇',
        '截图 → 粘贴 → 重写 Prompt',
        'SOP 版本冲突 · qPCR_final2',
        '换台 Mac · 实验数据没同步',
      ],
      freezeHeadline: '装了十个工具，依然割裂。',
      freezeFontSize: 74,
    },
    act2: {
      revealText: 'AI 科研，一屏闭环。',
      revealFontSize: 82,
    },
    macroZotero: {
      askBtn: '问 AI',
      saveIdeaToolbar: '存为 Idea',
      engineTitle: 'Tri-Engine AI',
      engineBadge: 'Codex · Gemini · API',
      contextPrefix: '当前文献 · Chondrocyte OA Atlas',
      linkedBadge: 'Zotero Linked',
      starterPrompts: [
        '解读此图含义与结论',
        '分析图中数据与显著性',
        '拆解实验流程与对照',
      ],
      userPrompt: '解读此图含义与结论',
      analysisHeader: 'AI 多模态图像解析',
      statusDone: 'Done · 0.8s',
      statusAnalyzing: 'Analyzing...',
      line1Prefix: 'MMP13',
      line1Mid: ' 在 OA 软骨细胞中显著上调 ',
      line2Text: 'C4–C5 衰老亚群富集，差异极显著 ',
      line3Prefix: '建议验证 ',
      line3Suffix: ' 下游信号通路',
      writebackIdle: '写回 Zotero',
      writebackDone: '已写回 Zotero',
      saveIdeaBottom: '转存 Idea',
    },
    macroScholar: {
      searchQuery: '骨关节炎 · 8 源学者雷达',
      extraSourcesPill: '+5 源',
      q1Badge: '1区 Top',
      orcidBadge: 'ORCID ✓',
      actionIdle: '译为中文',
      actionDone: '已译',
      citationsLabel: 'Citations 142',
      abstractAfter:
        '单细胞图谱揭示骨关节炎软骨细胞衰老关键调控轴，MMP13 高表达亚群直接驱动关节软骨基质降解。',
      heatmapTitle: '近 12 月发文热力图',
      journalsBadge: '22,462 期刊离线字典',
      months: ['5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月', '1月', '2月', '3月', '4月'],
    },
    macroLab: {
      sopTitle: 'SOP · qPCR 标准流程',
      steps: [
        'RNA 提取与纯度质检',
        '逆转录合成 cDNA',
        'qPCR 退火温度 60°C · 30s',
      ],
      dailyTitle: '随手记 · 04-28',
      qcIdle: 'AI 质控审阅',
      qcDone: '质控通过',
      noteLinePrefix: 'OA 软骨细胞 ',
      noteLineMid: ' 扩增曲线收敛良好，复孔 ',
      noteLineEnd: '。',
      linkedLabel: '关联',
      chipLog: '@实验记录 #042',
      chipSop: '@SOP · qPCR',
      popoverLog: '实验记录 #042',
      popoverSop: 'SOP · qPCR 标准流程',
      popoverWetLab: '湿实验',
      popoverFooter: '双向联动引用',
      pasteTag: 'Ctrl+V · 随手记贴图',
      pasteTitle: 'Gel_MMP13.png · 灯箱预览',
      exportSubtitle: 'ΔΔCt 2.84× · 一键导出',
      exportTitle: 'ZIP · PDF · JSON',
    },
    act4: {
      floatingPill: '三引擎 AI · Google Drive 跨端同步已就绪',
      versionBadge: 'v1.6',
      statusPill: 'Tri-Engine · Drive Synced',
      kpis: ['追踪学者', 'Zotero 文献', '实验随手记', '实验 SOP'],
      card1Title: 'Zotero 7 · 三引擎伴读',
      card1Synced: '✓ 安全回写',
      card1Model: 'Codex · Gemini · API',
      card1Writeback: '✓ 已写回 Zotero 笔记',
      card1Insight: 'MMP13 显著上调，关联 NF-κB 软骨基质降解通路',
      card1Tags: ['Zotero SQLite', '三引擎 AI', '本地 MCP 可选'],
      card2Title: '学者雷达 · 8 源检索',
      card2Q1: 'Nature · 1区 Top',
      card2Meta: 'L. Zhang · ORCID ✓ · ✓ 已译为中文',
      card3Title: 'Google Drive 跨端同步',
      card3Badge: 'Win · macOS',
      card3Row1: '随手记贴图 · ZIP/PDF 导出',
      card3Chip1: '@记录 #042',
      card3Row2: '180 天投稿时间轴',
      preflight: [
        '三引擎 AI · Zotero 安全回写',
        '随手记贴图 · ZIP/PDF 一键导出',
        'Google Drive 跨端 · Win & Mac',
      ],
      timelineHeader: 'Timeline · 180d',
      dayPrefix: 'Day',
      acceptedHeader: '已录用 · Accepted',
      acceptedCenter: '已录用',
      acceptedNodeBadge: '✓ 已录用',
      lanes: ['实验验证', '论文投稿', '关键节点'],
      nodes: [
        '样本采集',
        '组会定题',
        'qPCR 复核',
        '初稿投稿',
        '审稿意见',
        '补充实验',
        '大修返修',
        '终版校样',
        '已录用',
      ],
    },
    act5: {
      pill: 'v1.6 · Windows & macOS Apple Silicon · MIT 开源',
      repoUrl: 'github.com/BowenXiao1229/orion-studio',
    },
    poster: {
      badge: 'Orion Studio v1.6 · 官方宣传片',
      headline: 'AI 科研，一屏闭环。',
      cta: '点击观看 33 秒宣传片 · 1080p 60fps',
    },
  },
  en: {
    locale: 'en',
    fontSans: '"Segoe UI", -apple-system, BlinkMacSystemFont, "Noto Sans SC", system-ui, sans-serif',
    act1: {
      headlineLines: ['Research in', 'the AI Era.'],
      headlineFontSize: 68,
      promptTop: 404,
      promptText: '“Break down this Nature paper”',
      chaosProps: [
        'Chrome · 23 tabs left open',
        'Pasted to web AI: Summarize…',
        "Can't read cropped PDF figures",
        'Zotero notes unsynced · 3d ago',
        'Papers_Summary_v14_FINAL.xlsx',
        'Context limit exceeded',
        'Scratchpad (47 unfiled ideas)',
        'Reviewer R2 · Due in 3 days',
        'Re-upload PDF — context lost',
        'Lab_Notes_2026_Untitled(6).docx',
        'Missed 12 PubMed / arXiv papers',
        'Screenshot → Paste → Re-prompt',
        'SOP conflict · qPCR_final2',
        'Switched to Mac · Out of sync',
      ],
      freezeHeadline: 'Ten tools open. Still fragmented.',
      freezeFontSize: 68,
    },
    act2: {
      revealText: 'AI Research. One Unified Studio.',
      revealFontSize: 72,
    },
    macroZotero: {
      askBtn: 'Ask AI',
      saveIdeaToolbar: 'Save Idea',
      engineTitle: 'Tri-Engine AI',
      engineBadge: 'Codex · Gemini · API',
      contextPrefix: 'Active Paper · Chondrocyte OA Atlas',
      linkedBadge: 'Zotero Linked',
      starterPrompts: [
        'Explain figure & key takeaways',
        'Analyze stats & significance',
        'Break down assay controls',
      ],
      userPrompt: 'Explain figure & key takeaways',
      analysisHeader: 'AI Vision Analysis',
      statusDone: 'Done · 0.8s',
      statusAnalyzing: 'Analyzing...',
      line1Prefix: 'MMP13',
      line1Mid: ' upregulated in OA chondrocytes by ',
      line2Text: 'C4–C5 senescent clusters enriched ',
      line3Prefix: 'Validate downstream ',
      line3Suffix: ' signaling pathway',
      writebackIdle: 'Write to Zotero',
      writebackDone: 'Saved to Zotero',
      saveIdeaBottom: 'Save Idea',
    },
    macroScholar: {
      searchQuery: 'Osteoarthritis · 8-Source Scholar Radar',
      extraSourcesPill: '+5 Sources',
      q1Badge: 'CAS Q1 Top',
      orcidBadge: 'ORCID ✓',
      actionIdle: 'AI TL;DR',
      actionDone: 'Distilled',
      citationsLabel: 'Citations 142',
      abstractAfter:
        'Key Finding: MMP13-high senescent chondrocytes (C4–C5) drive OA cartilage matrix breakdown via NF-κB.',
      heatmapTitle: '12-Month Publication Radar',
      journalsBadge: '22,462 Journals Indexed',
      months: ['May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar', 'Apr'],
    },
    macroLab: {
      sopTitle: 'SOP · qPCR Protocol',
      steps: [
        'RNA Extraction & Purity QC',
        'cDNA Reverse Transcription',
        'qPCR Annealing 60°C · 30s',
      ],
      dailyTitle: 'Lab Notes · 04-28',
      qcIdle: 'AI QC Review',
      qcDone: 'QC Passed',
      noteLinePrefix: 'OA chondrocyte ',
      noteLineMid: ' curve converged cleanly, replicate ',
      noteLineEnd: '.',
      linkedLabel: 'Linked',
      chipLog: '@Log #042',
      chipSop: '@SOP · qPCR',
      popoverLog: 'Lab Log #042',
      popoverSop: 'SOP · qPCR Protocol',
      popoverWetLab: 'Wet Lab',
      popoverFooter: 'Bi-directional @ Link',
      pasteTag: 'Ctrl+V · Image Paste',
      pasteTitle: 'Gel_MMP13.png · Lightbox',
      exportSubtitle: 'ΔΔCt 2.84× · Full Export',
      exportTitle: 'ZIP · PDF · JSON',
    },
    act4: {
      floatingPill: 'Tri-Engine AI · Google Drive Sync Ready',
      versionBadge: 'v1.6',
      statusPill: 'Tri-Engine · Drive Synced',
      kpis: ['Scholars', 'Zotero Papers', 'Lab Notes', 'Lab SOPs'],
      card1Title: 'Zotero 7 · Tri-Engine AI',
      card1Synced: '✓ Safe Sync',
      card1Model: 'Codex · Gemini · API',
      card1Writeback: '✓ Saved to Zotero Note',
      card1Insight: 'MMP13 upregulated 2.8×, driving NF-κB cartilage breakdown',
      card1Tags: ['Zotero SQLite', 'Tri-Engine AI', 'Optional MCP'],
      card2Title: 'Scholar Radar · 8 Sources',
      card2Q1: 'Nature · Q1 Top',
      card2Meta: 'L. Zhang · ORCID ✓ · ✓ AI Distilled',
      card3Title: 'Google Drive Sync',
      card3Badge: 'Win · macOS',
      card3Row1: 'Lab Paste · ZIP/PDF Export',
      card3Chip1: '@Log #042',
      card3Row2: '180-Day Submission Timeline',
      preflight: [
        'Tri-Engine AI & Zotero Sync',
        'Lab Notes Paste & ZIP/PDF Export',
        'Google Drive · Windows & macOS',
      ],
      timelineHeader: 'Timeline · 180d',
      dayPrefix: 'Day',
      acceptedHeader: 'Accepted',
      acceptedCenter: 'Accepted',
      acceptedNodeBadge: '✓ Accepted',
      lanes: ['Lab Work', 'Submission', 'Milestones'],
      nodes: [
        'Sampling',
        'Kickoff',
        'qPCR QC',
        'Submit',
        'Reviews',
        'Revision',
        'Resubmit',
        'Proofs',
        'Accepted',
      ],
    },
    act5: {
      pill: 'v1.6 · Windows & macOS Apple Silicon · MIT Open Source',
      repoUrl: 'github.com/BowenXiao1229/orion-studio',
    },
    poster: {
      badge: 'Orion Studio v1.6 · Launch Film',
      headline: 'AI Research. One Unified Studio.',
      cta: 'Watch 33s Product Film · 1080p 60fps',
    },
  },
};
