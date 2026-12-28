# Gemini Think Translate（思考翻译）

一款面向 **Google Antigravity** 的原生插件（Sidecar 辅助面板 + `PostInvocation` Hook + Skill），**零第三方 npm 依赖、零侵入客户端安装包**，实时将 Gemini 等推理模型在对话过程中产生的英文思考摘要（`thought_summary`）翻译为流畅的简体中文。

---

## 核心特性

- **零侵入、跨平台**：纯 Node.js ESM 实现，不修改客户端 `app.asar`、不开启调试端口，客户端自动更新不失效，支持 Windows / macOS / Linux。
- **双通道展示，按需切换**：
  - **主聊天流内联折叠块（`PostInvocation` Hook）**：工具调用间隙自动以带首句预览的 `<details>` 折叠块（或一键切为展开引用块）内联展示中文思考；`systemMessage` 置空，**绝不污染模型上下文、不额外消耗输入 Token**；与侧边栏 0ms 共享译文缓存。
  - **右侧辅助面板（Sidecar UI）**：原生继承 Antigravity `theme-change` CSS 变量自动适配你的主题；支持 **译文 / 双语 / 原文** 三模式切换、关键词筛选、单条复制/重译、**最新↑ / 最新↓** 排序切换，以及自动识别当前会话关联的 **Subagents（子代理）** 与 **支线提问（`/btw`）**。
- **四引擎自由切换 + 零明文存 Key**：
  - **Bing 免 Key（默认推荐）**：无需配置 API Key，5 并发直连，延迟约 0.4–0.9 秒；
  - **Google 免 Key**：备用免 Key 机翻，遇公共接口 `429 / 503` 限流自动无缝回退 Bing 不断流；
  - **Gemini Flash Lite 流式**：实时读取系统环境变量 `GEMINI_API_KEY`，**绝不将密钥明文写入任何配置文件**；支持 SSE 逐字流式渲染、命中式技术术语表，侧边栏每张卡片亦支持一键「**精译**」；
  - **OpenAI 兼容接口**：支持 DeepSeek、本地 Ollama / `llama-server` 或任意 OpenAI 兼容网关，支持流式输出与命中式术语表。
- **技术文本高保真与智能调度**：
  - 机翻模式使用高保真占位符保护围栏代码块、行内代码、URL、Windows/POSIX 路径、`@mention` 与 CLI 参数；
  - 增量只读 `transcript.jsonl`，仅在 `truncated_fields` 包含 `thinking` 时按需回源 `transcript_full.jsonl` 补全长思考；
  - 严格按步骤号**从最新往旧倒序翻译**，自动翻译聚焦最新 12 步，不让历史旧步骤拖慢当前推理（历史步骤可点「译」或「全译」补齐）。

---

## 环境要求

- **Google Antigravity**（支持原生 Plugins、Sidecar 与 Lifecycle Hooks）
- **Node.js `>= 20`**（已在 Node `v24` 上完整验证，零 `npm install` 步骤）

---

## 快速安装

> 建议将仓库克隆为 `think-translate` 目录，以确保内建 `/think-translate` Skill 胶囊链接与插件名称一致。

### Windows (PowerShell)

```powershell
git clone https://github.com/ouonx/gemini-think-translate.git "$env:USERPROFILE\.gemini\config\plugins\think-translate"
```

### macOS / Linux

```bash
git clone https://github.com/ouonx/gemini-think-translate.git "$HOME/.gemini/config/plugins/think-translate"
```

### 启用插件

1. 打开 Antigravity 的 **Plugins** 管理页，确认 **「思考翻译 (`think-translate`)」** 已启用；
2. 重启一次 Antigravity 客户端，完成 Sidecar 辅助面板与 Hook 加载；
3. 在右上角辅助面板打开 **「思考翻译」**，或在对话中输入 `/think-translate` 唤出侧边栏。

---

## 引擎与环境变量配置（可选）

插件默认开箱即用 **Bing 免 Key** 翻译，无需任何 API Key。若希望使用 **Gemini Flash 流式精译** 或 **OpenAI 兼容接口**：

- **Gemini Flash 流式（零明文落盘）**：在系统环境变量中设置 `GEMINI_API_KEY` 后重启客户端，打开侧边栏 ⚙️ 设置即可看到环境变量就绪提示，支持切换为默认引擎或点击单条卡片上的「**精译**」按需调用。
- **OpenAI 兼容 / 本地模型**：在设置中填写 Base URL（如 `http://127.0.0.1:11434/v1`）与模型名即可；本地模型 API Key 可留空，云端接口也可通过环境变量 `OPENAI_API_KEY` 注入。

---

## 数据与隐私说明

- 本插件**绝不修改**任何原始会话日志文件（`transcript.jsonl` / `transcript_full.jsonl`），仅做只读解析；
- 运行时设置、共享缓存与游标仅保存在本地 `~/.gemini/antigravity/sidecar_data/think-translate/` 目录；
- 译文默认仅缓存在内存中（可在设置中按需开启持久化磁盘缓存，随时一键清空）；
- 绝不向任何第三方统计或遥测服务器上报数据，外网请求仅指向你主动选用的翻译引擎。

---

## 目录结构

```text
think-translate/
├── plugin.json                  # 插件清单
├── hooks.json                   # PostInvocation 生命周期钩子注册
├── hooks/
│   └── post_invocation.mjs      # 工具调用间隙主聊天流内联折叠块/引用块注入
├── skills/think-translate/
│   └── SKILL.md                 # /think-translate 侧边栏快捷入口
└── sidecars/think_panel/
    ├── sidecar.json             # 辅助面板（AUX_PANE）声明
    ├── package.json             # ESM 模块声明
    ├── config.mjs               # 设置校验、路径解析、术语表与原子读写
    ├── transcript.mjs           # 增量日志解析、截断回源与子代理/支线发现
    ├── translator.mjs           # 四引擎翻译、占位保护、命中术语表与缓存快照
    ├── main.mjs                 # Sidecar HTTP 服务与倒序并发翻译队列
    ├── index.html               # 侧边栏页面与设置弹窗
    ├── styles.css               # 自适应宿主主题样式
    └── app.js                   # 差量渲染、防跳动锚点滚动与交互逻辑
```

---

## 卸载

在 Antigravity 中关闭插件后，直接删除插件目录（及可选的数据目录）即可完全卸载，零残留：

- 插件目录：`~/.gemini/config/plugins/think-translate`
- 数据目录（可选）：`~/.gemini/antigravity/sidecar_data/think-translate`

---

## License

[MIT](./LICENSE)
