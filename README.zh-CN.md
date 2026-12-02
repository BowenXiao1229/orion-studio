# Orion Studio

[![Release](https://img.shields.io/badge/release-v1.5.8-2f75c3.svg)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-64748b.svg)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8)
[![License](https://img.shields.io/badge/license-MIT-2ea043.svg)](./LICENSE)

[English](README.md) | **简体中文**

面向日常科研工作的本地优先（Local-First）桌面工作台。基于 Tauri v2、Rust 与 React 构建，把 Zotero PDF 伴读、学者论文追踪、每日实验记录、实验记账与研究灵感整合在一个原生客户端里，所有数据保存在本机 SQLite。

![Orion Studio Zotero PDF 伴读](docs/screenshots/zotero-reader.png)

## 主要工作流

### Zotero PDF 伴读与安全回写

- **不锁库读取**：从本地 `zotero.sqlite` 创建独立只读快照，Zotero 运行期间照常浏览目录、标签与全文 PDF（内置 `pdf.js`）。
- **高亮大纲与图表框选**：双击文献可切换至高亮大纲侧栏，按页码或颜色筛选并跳转定位；在图表或空白区域直接鼠标左键框选（覆盖文字区域时按住 `Alt` 拖动），即可裁剪高清截图发送给视觉模型或存为带图 Idea。
- **安全回写机制**：新增、编辑或删除高亮时，若 Zotero 正在运行则先进入本地离线待写队列；关闭 Zotero 后自动生成带时间戳的数据库备份再执行原子写回，也支持通过 Zotero Web API v3 同步。

### 学者追踪、期刊分区与多源检索

![学者追踪与论文清单](docs/screenshots/scholars.png)

- **期刊分区与影响因子**：内置离线期刊指标字典（覆盖 22,462 本期刊的中科院 2025 分区 / Top 标识与 JCR 2024 影响因子、NLM/PubMed 期刊缩写映射），并结合 SQLite 缓存与 OpenAlex 兜底，预印本不展示虚假指标。
- **严格学者核验、官网 AI 头像与精准未读管理**：支持自然语言描述检索学者（自动拆解机构、方向与中英文姓名查询 PubMed / Europe PMC / OpenAlex），内置严格作者姓名、ORCID 与机构核验以拦截同名误归入，并自动过滤 Figshare / Zenodo 等非论文数据集与代码条目；头像补全支持学校/医院官网双路径检索（直搜 + AI 辅助定位）与安全尺寸校验；论文清单支持全库准确未读计数、`Shift` 范围选择、筛选外未读提醒与一键「全部已读」。
- **免登录多源检索与 OA PDF**：内置 PubMed、Europe PMC、OpenAlex、CrossRef、arXiv、bioRxiv、medRxiv、Semantic Scholar 8 个公开数据源并发检索与去重，支持 OA PDF 解析校验下载及 BibTeX / RIS / EndNote / APA / Nature / IEEE / Vancouver 引用导出。

### 实验中心：今日实验与 SOP

![实验中心今日实验日志](docs/screenshots/lab-daily.png)

- **按日记录随手记**：默认进入「今日实验」视图，按日期整理实验进展与状态标签；输入 `@` 可直接关联当天实验记录或 SOP 协议，生成可点击跳转的引用标签。
- **SOP 知识库与步骤核对**：内置 12 份通用湿/干实验 SOP 模板，支持本地 Markdown 导入、按步骤勾选与实际参数记录，以及打印排版导出。

### 实验记账与研究线 PDF 报表

- **按研究线归类记账**：将试剂、耗材、抗体、试剂盒、仪器与外包服务支出归类到全局研究线，完整记录货号（Catalog/SKU）、规格、供应商、多币种金额、实验用途，并可关联 SOP 或实验记录，自动记忆表格/卡片视图偏好。
- **商品图片与送货单附件**：粘贴官网链接即可抓取商品信息并缓存本地缩略图，同时支持通过剪贴板粘贴或本地上传附加图片 / PDF 格式送货单，列表与详情页可随时预览或直接打开。
- **按研究线一键导出 PDF 表格与 CSV**：支持勾选单条或多条研究线（或当前筛选结果）一键导出排版清晰、完整支持中文的横向/纵向 PDF 账目表格（可选含缩略图、送货单标记、备注与分币种小计），同时支持 UTF-8 CSV 导出。

### 总看板与全局研究线

![总看板与研究线管理](docs/screenshots/dashboard-lines.png)

- **跨模块研究线**：任意页面均可唤出右侧研究线抽屉，统一管理课题颜色、文献匹配关键词与跨模块统计，重命名时自动同步更新 Idea、时间轴、实验记录、随手记与实验账目。
- **自定义侧栏顺序**：左侧主导航支持直接拖拽重排并持久化保存，设置页或顶栏菜单可一键恢复默认顺序；同时保留时间轴模块管理投稿与会议节点。

### 灵感库、中性纯黑暗色主题与对比度切换

![灵感库与浅色主题](docs/screenshots/ideas-light.png)

- 全局快捷键 `Ctrl+I` 随时记录想法，支持从 PDF 框选直接生成带图灵感，按「新 / 保留 / 已整理 / 丢弃」筛选流转；提供中性纯黑暗色与清爽浅色双主题，并支持「默认 / 增强」对比度一键切换，覆盖全界面与图表。

---

## 下载与安装

前往 [GitHub Releases (v1.5.8)](https://github.com/NewYunming/orion-studio/releases/tag/v1.5.8) 下载最新 Windows 安装包：

- `Orion Studio_1.5.8_x64-setup.exe`（NSIS 安装程序，支持通过 UAC 提权为所有用户安装，也支持普通账户免管理员权限仅为当前用户安装；内置 Microsoft Edge WebView2 引导程序，支持简体中文 / English 界面）
- **Windows SmartScreen 提示**：开源版本未使用商业代码签名证书，首次运行可能弹出“Windows 已保护你的电脑”提示，点击 **更多信息 → 仍要运行** 即可继续安装。

## 配置说明

- **单实例保护与 GitHub 更新检测**：重复启动 Orion Studio 会直接唤起已有窗口，不再产生重复进程或系统托盘图标；开源版内置 GitHub Releases 自动更新检测（也可在顶栏菜单手动触发「检查更新」），检测到新版本后会在顶栏状态栏显示更新按钮与发行说明。
- **界面语言**：首次启动自动根据操作系统语言选择简体中文或 English，支持在「设置」与系统托盘菜单中即时无刷新切换（跟随系统 / 简体中文 / English）。
- **Zotero 数据目录**：首次启动会自动解析 Zotero 配置目录中的 `prefs.js` 定位本地库；如需自定义目录或启用 Web API v3，可在「设置」页面修改。
- **AI 引擎（可选，三模式）**：
  - **自定义 OpenAI 兼容 API**：支持 OpenAI、Google Gemini（AI Studio）、DeepSeek、OpenRouter、SiliconFlow、Ollama 等任意 `/v1` 兼容端点，支持 `/models` 自动拉取、连通性测试与多模态识图。
  - **Codex CLI**：如本机已安装 `@openai/codex`，可在应用内通过浏览器 OAuth、设备码或 API Key 登录使用。
  - **Antigravity CLI（Google 登录 · Gemini）**：如本机已安装官方 `agy` CLI，可通过 `agy acp --login` 使用 Google 账号登录并直接调用 Gemini 模型，无需手动配置 API Key。

不配置 AI 也可正常使用 Zotero 阅读/高亮回写、学者列表管理、8 源公开文献检索、期刊分区/IF 展示、实验中心、实验记账与灵感库。

---

## 从源码构建

前置依赖：

- Node.js `>= 20`
- Rust `>= 1.78`
- Windows：Edge WebView2 与 Visual Studio C++ Build Tools

```bash
git clone https://github.com/NewYunming/orion-studio.git
cd orion-studio
npm ci

# 开发模式运行
npm run tauri:dev

# 仅前端类型检查与打包
npm run build

# 构建 Windows NSIS 安装包（输出位于 src-tauri/target/release/bundle/nsis/）
npm run tauri:build

# 运行 Rust 单元测试
cd src-tauri && cargo test --lib
```

## 本地数据与隐私

本地数据库 `orion.db` 与缓存文件默认存放在：

- **Windows**：`%LOCALAPPDATA%\OrionStudio\`
- **macOS**：`~/Library/Application Support/OrionStudio/`
- **Linux**：`~/.local/share/OrionStudio/`

开发或测试时可通过环境变量 `ORION_DATA_DIR` 指定独立数据目录，避免影响日常数据：

```powershell
$env:ORION_DATA_DIR = "C:\path\to\orion-dev-data"
npm run tauri:dev
```

- 无遥测、无云端账号强制绑定，所有业务数据保存在本地 SQLite。
- API Key 采用只写不回显存储；Codex API Key 仅通过标准输入管道传递。
- Zotero 读写严格分离：读取走快照，直写前自动备份。

---

## 数据致谢与开源许可

离线期刊分区与影响因子索引整理自公开的 MIT 协议中科院期刊分区表（2025）与 Clarivate JCR（2024）数据集、美国国家医学图书馆公有领域 `J_Medline.txt` 期刊缩写表，以及 OpenAlex、PubMed、Europe PMC、CrossRef、arXiv、bioRxiv、medRxiv 与 Semantic Scholar 公开接口。

本项目基于 [MIT License](./LICENSE) 开源。
