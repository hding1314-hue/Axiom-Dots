# Axiom-Dots · Axiom 独立 Dots 监督插件

> 围绕会话的**长期目标**审查进展；在明确、低风险且可逆时，自动回答合理默认选项或发一条推进消息，让会话继续下一步。只在 **Axiom** 中使用；不把监督逻辑内置进 Axiom。

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**仓库**：https://github.com/hding1314-hue/Axiom-Dots　·　**Axiom 核心**：https://github.com/hding1314-hue/Axiom

![Dots 监督中心](docs/dots-supervisor-watched.png)

## 它解决什么问题

- 当你不想反复回答 agent 的“下一步怎么做”时，只把你**明确勾选**且有长期目标的会话交给 Dots 监督。
- 监督模型独立读取目标与最近的会话上下文，判断是否已经达到目标：**目标的基本功能完善、没有明显 bug、可正常使用**；不被细枝末节的格式、美化或可选优化阻挡。
- 明确可推进时，写一条带 `source` 标记的 `【Axiom Dots 监督 · 自动推进】` 消息，进入正常的 Axiom Agent 循环；它本身不直接改文件、不直接运行工具。
- 只有 `ask_user` 存在明显合理、低风险的默认选项时才自动选择；**绝不自动批准**工具审批（`pendingApproval`）、不绕过权限、沙盒或只读计划模式。不确定就留给真实用户。
- 满足完成标准时进入「已达成目标」并停止自动推进；**最终验收仍由你确认**。

## 环境要求

- Axiom · Aerospace Special Edition，需包含 **通用 SupervisorHost SPI** 的版本（0.5.5 及以上，建议 Axiom `main`）。Axiom 在未安装或停用本插件时不会显示监督中心。
- 随 Axiom 提供的 Node.js（开发时 Node 26 / Electron 对应 Node 均可）；本插件只依赖 Node 内置 `node:fs` / `node:path`，**没有第三方 npm 依赖**。
- 需要一个在 Axiom 中可用的模型供应商（会话自己的供应商或默认供应商）。监督模型调用会正常消耗该供应商的 token / 费用。

## 安装（独立插件，不是 Axiom 内置）

将本仓库放入 Axiom 的 `plugins/axiom-dots/` 目录（不要把本仓库的 README、LICENSE 等直接复制到 Axiom 根目录）：

```powershell
cd I:\超级AI助手\aeropilot
git clone https://github.com/hding1314-hue/Axiom-Dots.git plugins/axiom-dots
# 已经克隆过则用：git -C plugins/axiom-dots pull --ff-only
```

启动 Axiom（`start.cmd` / `start.ps1`）后，在「插件」页启用 **Dots 项目监督**。升级时不要删除 `data/`。
卸载：先取消观察，退出并关闭 Axiom，删除 `plugins/axiom-dots/` 目录；重启后 Axiom 不显示监督中心，使用说明回到 36 卡。仅停用插件也会在刷新/重新渲染后隐藏入口。

## 使用

1. 打开要监督的会话，在快捷指令 `/` →「目标」写入**长期目标**（没有目标的会话不能设为监督）。
2. 左侧「监督中心」→ 在候选会话里点「设为监督」。也可设置每会话自动推进上限（1–30，默认 8）。
3. 面板显示：状态（观察中 / 推进中 / 等待你 / 已达成目标 / 已暂停 / 达到推进上限）、目标、理由、审查次数、自动推进 n / 上限、最近决策、最近审查时间。可「立即审查」「暂停 / 继续监督」「取消监督」。
4. `ask_user` 有合理默认时，监督器会选择并继续；遇到需要你决定、要做不可逆/花钱/外发/涉及凭据的事情，或模型置信不足时，会停在「等待你」，由你决定。

后台调度由 Axiom 的通用 SupervisorHost 管：默认每 1500ms 轮询一次（受 Axiom 设置 `AXIOM_SUPERVISOR_INTERVAL_MS` 控制），状态持久化在 Axiom 的 `data/supervisors/axiom-dots/state.json`。

## 行为与止损

- 只在会话空闲时审查；同一会话有新用户或助手消息才重新评估，`done` 后无新消息不再调用模型。
- `advance` 需 confidence ≥ 0.6；`done` 需 ≥ 0.75；`ask_user` 回答需 ≥ 0.6 且选项必须逐字来自 options，并遵守单选/多选约束。
- 同一 `nextMessage` 不会重复发送；每会话自动推进上限默认 8，达到后「达到推进上限」等待人工决定。
- 连续 3 次审查失败自动暂停并指数退避；成功清零；缺 Key/供应商/凭据失败或会话上轮有错误时停在「等待你」。
- 监督模型只做审查，不把监督对话写进会话正文；自动推进消息带 `source.type="supervisor"`、`supervisor="axiom-dots"`、`supervisorId="dots"`。
- `pendingApproval` 一律不自动批准。不自动切换 planMode；只读计划模式仍按 Axiom 权限规则拒绝写入/执行工具。

## 截图

| 监督中心（未选择会话） | 已完成一次审查，观察中 | 达成目标 | 手机 390px |
|---|---|---|---|
| ![监督中心](docs/dots-supervisor-center.png) | ![观察中](docs/dots-supervisor-watched.png) | ![已达成目标](docs/dots-supervisor-done.png) | ![手机](docs/dots-supervisor-mobile.png) |

以上来自隔离 E2E 沙盒（合成会话、stub 监督模型，非正式数据，不代表真实模型审查质量）；截图扫描间隔 600000ms 是为测试关闭后台 tick，正式默认 1500ms。

## 与 Axiom 的接口

- 插件 `plugin.json`: `id=axiom-dots`，`builtin=false`；入口 `index.mjs` 只用 Node 标准库。
- 通过 `api.registerSupervisor` 注册 supervisor `id=dots`，实现 `tick` / `command` / `getState` / `dispose`。Axiom 提供 `SupervisorHost`、`/api/supervisor`、`/api/supervisor/command`、`/api/supervisor/tick` 以及监督会话用户消息的 `source` 元数据。**通用接口留在 Axiom；Dots 的逻辑、提示词、状态机全部在这个独立仓库。**
- Dots 通过 `api.callModel` 向当前/默认供应商发独立审查请求（不写入会话正文），会用该供应商 / 模型的 token。
- 只要插件注册了 supervisor 且启用，Axiom 才显示「监督中心」与使用说明 Dots 卡；没安装/停用后，Axiom 仅在已存在的通用监督界面层隐藏入口，不请求本仓库任何文件。

## 许可

Apache License 2.0 — 版权 2026 丁恒树（GitHub: [hding1314-hue](https://github.com/hding1314-hue)）。完整条文见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。本仓库没有捆绑第三方代码或许可证受限数据。

## 相关

- [Axiom · Aerospace Special Edition](https://github.com/hding1314-hue/Axiom)：核心应用、通用 Supervisor API、使用说明、全部官方组件。
- Axiom 中 `tests/dots-supervisor.test.mjs` 包含与本插件配套的 5 项状态机/SPI 回归测试（在本仓库放入 `plugins/axiom-dots` 后运行）。
