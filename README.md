# Orion Studio v1.5

本地优先（Local-First）学术科研桌面工作台，基于 **Tauri v2 + React 19 + TypeScript + Rust + SQLite** 构建。集成学者追踪、多源学术检索、Zotero 7 PDF 伴读与安全回写、灵感库、时间轴与实验中心。

[![Version](https://img.shields.io/badge/version-1.5.0-2f81f7.svg)]()
[![Stack](https://img.shields.io/badge/Tauri%20v2-React%2019%20%2B%20Rust-orange.svg)]()
[![License](https://img.shields.io/badge/license-MIT-green.svg)](./LICENSE)

---

## v1.5 更新内容

- **沉浸式无边框顶栏**：原生风格自定义标题栏（拖动、双击最大化、最小化/最大化/关闭托盘行为一致），点击左上角 `Orion Studio` 可查看版本、环境状态与快捷入口。
- **侧栏导航拖拽排序**：主导航支持鼠标直接拖拽重排并持久化保存，设置页支持一键恢复默认顺序。
- **全局研究线管理**：侧栏、看板、灵感库、时间轴、实验中心与设置页均可直接唤出研究线抽屉，统一维护颜色、关键词与跨模块重命名同步。
- **学者追踪增强**：
  - 论文卡片支持多选、全选、`Shift` 范围选择及批量标为已读/未读/星标。
  - 学者检索新增自然语言模式：输入中文/英文描述（如机构 + 方向 + 姓名）自动拆解并匹配 PubMed / Europe PMC / OpenAlex 候选学者。
  - 学者头像支持多源真实照片解析与本地磁盘缓存（ORCID 主页、Wikidata、公开学术主页等），支持候选切换、本地上传与首字母兜底。
- **Zotero 7 PDF 伴读升级**：
  - 修复新增/修改/删除高亮后滚动条跳回第一页的问题，并全面支持删除高亮（待写队列、Direct SQLite、Web API v3）。
  - 无需切换模式按钮：在图表或空白区域直接鼠标左键框选区域（或 `Alt + 拖动` 覆盖文字区域），即可裁剪高清截图并直接发给视觉模型、存为带图 Idea、复制截图或保存区域高亮。
  - 双击左侧文献进入**高亮大纲侧栏**，按页码和颜色筛选、精准定位并闪烁提示，一键返回文献列表。
- **实验中心默认今日实验日志**：默认打开「今日实验」工作台，支持按日期记录随手记，输入 `@` 即可快速引用今日实验与 SOP 协议并生成可点击跳转标签；「SOP 知识库」保留在顶部切换栏。
- **动效与界面精简**：统一基于 `motion` 的页面转场、浮层工具栏、侧栏切换与状态反馈，精简各页面冗余副标题与提示文案。

---

## 核心模块

### 1. 双 AI 接入模式
- **Codex CLI（ChatGPT / OpenAI API Key）**：内置登录面板（浏览器 OAuth、Device Auth 设备码、API Key 标准输入传递）与本地模型列表读取。
- **自定义 OpenAI 兼容 API**：支持 OpenAI、DeepSeek、OpenRouter、SiliconFlow、Ollama 及自定义端点，支持 `/models` 自动拉取、连接测试、手动填写模型名与多模态识图。

### 2. 多源零登录学术检索、OA PDF 与引用导出
- **8 个公开学术数据源并发检索与去重**：PubMed、Europe PMC、OpenAlex、CrossRef、arXiv、bioRxiv、medRxiv、Semantic Scholar。
- **Native RAG 文献巡检**：先由 Rust 并发抓取真实元数据，再由所选模型完成相关度评分、中文摘要与综述，并对账过滤幻觉条目。
- **OA PDF 解析与校验下载**：按优先级解析 arXiv、Europe PMC、PMC OA、Unpaywall、OpenAlex、CrossRef，校验 `%PDF-` 魔数后原子写入并计算 SHA-256。
- **多格式引用导出**：支持 BibTeX、RIS、EndNote (`.enw`) 及 APA / Nature / IEEE / Vancouver 样式。
- **辅助接口**：MeSH 主题词查询、DOI/PMID/PMCID 互转与按标识符核验。

### 3. 科研工作流模块
- **总看板**：核心指标、研究线统计、近期文献与截止节点概览。
- **学者追踪**：学者指标、发文趋势、论文卡片流、多源检索与摘要翻译。
- **Zotero 7 伴读**：只读快照访问 `zotero.sqlite`（不锁库），内置 `pdf.js` 阅读、高亮/框选与多轮对话；Zotero 运行时自动进入离线回写队列，关闭后备份并原子写回，也支持 Web API v3。
- **灵感库**：全局 `Ctrl+I` 快速记录、带图灵感预览、状态流转与多条合并整理。
- **时间轴**：投稿节点、会议截止与 180 天泳道视图。
- **实验中心**：今日实验日志（`@` 关联实验/SOP）、12 份通用湿/干实验 SOP 模板、步骤勾选记录与打印排版。

---

## 安装与构建

### Windows 安装包
前往 [GitHub Releases](https://github.com/NewYunming/orion-studio/releases) 下载：
- `Orion Studio_1.5.0_x64-setup.exe`（NSIS 安装程序，支持简体中文 / English，当前用户安装无需管理员权限）

### 从源码构建

前置依赖：
- Node.js `>= 20`（含 `npm`）
- Rust `>= 1.78`（含 `cargo`）
- Tauri v2 对应平台构建工具（Windows 需 Edge WebView2 与 Visual Studio C++ Build Tools）
- 可选：`npm install -g @openai/codex`（仅在使用 Codex CLI 模式时需要）

```bash
git clone https://github.com/NewYunming/orion-studio.git
cd orion-studio
npm ci

# 开发模式
npm run tauri:dev

# 前端类型检查与构建
npm run build

# 打包安装包（产物位于 src-tauri/target/release/bundle/nsis/）
npm run tauri:build

# 运行 Rust 单元测试
cd src-tauri && cargo test --lib
```

---

## 本地数据目录与隔离 (`ORION_DATA_DIR`)

默认本地数据库 `orion.db` 与缓存目录 `cache/` 存储位置：
- **Windows**: `%LOCALAPPDATA%\OrionStudio\`
- **macOS**: `~/Library/Application Support/OrionStudio/`
- **Linux**: `~/.local/share/OrionStudio/`

可通过环境变量 `ORION_DATA_DIR` 指定独立数据目录：

```powershell
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

---

## 隐私与安全

- 数据全部保存在本机 SQLite，无遥测上报。
- API Key 采用只写不回显存储；Codex API Key 仅通过标准输入管道传递。
- 读取 Zotero 使用独立快照，直接写回前自动生成时间戳备份。

## 开源许可

基于 [MIT License](./LICENSE) 发布。
