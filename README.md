# agy-nextword — Next Prompt Predictor for Antigravity

[![CI](https://github.com/zsgwsjj/agy-nextword/actions/workflows/ci.yml/badge.svg)](https://github.com/zsgwsjj/agy-nextword/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

> 为 Google Antigravity 打造的「下一句提示词即时预测」插件：每轮回复结束自动在**对话最底部（紧贴输入框上方）**渲染 1 条极简可点击胶囊，点一下即可直接发送，也支持行内微调与侧边栏后台预测。
>
> An Antigravity plugin that predicts **1 crisp, natural follow-up prompt** at the bottom of every turn—rendered as a lightweight one-click inline pill right above the composer, backed by a warm **Gemini Helium (Low)** side-pane engine.

| Light Mode / 浅色模式 | Dark Mode / 深色模式 |
| :---: | :---: |
| ![Light mode preview](./assets/preview.png) | ![Dark mode preview](./assets/preview-dark.png) |

---

## Features / 核心特性

- **Inline One-Click Pill（对话底部单行胶囊）**：通过 `suggest_next_prompt` 内联 MCP App 紧贴每条回复下方渲染，点击即调用 `app.sendMessage()` 直接发送；支持**行内编辑（`⌘/Ctrl + Enter`）**与**一键复制**。
- **Zero Extra Turn Overhead（无多余尾轮）**：内置 `PostInvocation` 钩子，在正文与胶囊输出完成后干净收尾，胶囊稳稳停在最底部且不浪费额外一轮模型调用。
- **Warm Gemini Helium Side Pane（侧边栏常驻热进程兜底）**：`Stop` Hook（`< 40ms` 非阻塞）配合后台常驻 `agy --model gemini-helium-low --input-format stream-json` 热进程（消除 CLI 冷启动、命中提示词缓存、带防递归保护），支持在侧边栏随时**重测（`R`）**、**快捷键发送（`1`）**、**暂停/恢复**、以及切换模型（`Helium Low/Med`、`Hydrogen Low`、`Neon Low/High`）。
- **Adaptive Light & Dark Theme**：完全使用 Antigravity MCP Apps 宿主主题变量，自动适配浅色/深色模式。

---

## Quick Install / 快速安装

### Prerequisites / 环境要求

- [Google Antigravity](https://antigravity.google)（及 `agy` CLI 已登录，用于侧边栏后台预测引擎）
- Node.js `>= 20`

### One-Command Setup / 一键安装

```bash
git clone https://github.com/zsgwsjj/agy-nextword.git
cd agy-nextword
./install.sh
```

`install.sh` 会自动安装依赖、打包单文件 MCP App UI（`dist/app.html` & `dist/inline.html`），并将插件软链安装到 `~/.gemini/config/plugins/agy-nextword`。

安装完成后：
1. 如未立即生效，刷新或重启一次 Antigravity 即可加载插件；
2. 正常对话即可在每条回复最底部看到单行预测胶囊；
3. 如需使用侧边栏控制面板，点击右侧辅助面板顶部的 **`+`** → 选择 **Next Prompt**。

---

## Architecture / 架构概览

```text
agy-nextword/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # MCP Server 启动配置
├── hooks.json                   # Stop + PostInvocation 生命周期钩子
├── rules/AGENTS.md              # 内联下一句预测常驻规则
├── bin/                         # 兼容 macOS GUI PATH 的启动脚本
├── hooks/
│   ├── on-stop.mjs              # 轻量截取 transcript 写入 trigger.json (< 40ms)
│   └── on-post-invocation.mjs   # 渲染完内联胶囊后干净结束本轮
├── server/
│   ├── index.mjs                # MCP Server（inline + aux_pane + 状态同步）
│   └── predictor.mjs            # 常驻热进程 agy stream-json 预测引擎
├── ui/                          # 侧边栏与内联胶囊前端源码（esbuild 单文件打包）
└── scripts/
    ├── build-ui.mjs             # 打包 dist/app.html 与 dist/inline.html
    └── test-e2e.mjs             # 端到端集成测试
```

---

## Development / 本地开发

```bash
npm install
npm run build   # 构建 dist/app.html 与 dist/inline.html
npm test        # 运行 Hook / MCP Server / 真实 Helium 预测端到端测试
```

---

## License

[MIT](./LICENSE)
