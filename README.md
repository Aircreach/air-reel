# AirReel

通用视频制作平台：人、Agent、程序共用同一套项目模型、命令层与渲染图。
代码镜头、生成/导入画面、配音、字幕在同一条动作图里生产；Agent 的改动
永远是可审查、可部分接受、可回滚的提案，而不是直接改文件。

一句话架构：**视频 = 时间的纯函数；编辑 = 意见层栈；生产 = 内容寻址的
动作图；改动 = 带 revision 的命令日志。**

## 快速开始

环境：Node ≥ 24、pnpm 10.15、系统 FFmpeg（子进程调用）。配音走
Edge Read Aloud 端点，需要能访问该端点的网络（企业代理环境自动读
`https_proxy` 与 `SSL_CERT_FILE`）。

```bash
pnpm install
pnpm check            # 边界执法 + 类型构建 + 全部测试

bash examples/dogfood/make-placeholders.sh   # 程序生成占位图/视频素材（不进仓）
# 狗粮讲解视频：协商真 TTS 配音（主时钟定镜头时长）+ 代码/图片/视频镜头混排
node packages/cli/dist/main.js demo .air-reel-demo examples/dogfood/manifest.json
node packages/cli/dist/main.js render .air-reel-demo dogfood examples/dogfood/out/dogfood.mp4
node packages/cli/dist/main.js replay .air-reel-demo dogfood
```

渲染产出 MP4 + `.qa.json`（时长/分辨率/LUFS 响度/字幕覆盖/出处逐项判定）
+ `.contact.jpg` 联系表。响度经 loudnorm 两遍归一化到 -14 LUFS / -1 dBTP。

工具面（同一份工具定义，三个传输面）：

```bash
node packages/cli/dist/main.js serve .air-reel-demo 8730   # HTTP
node packages/cli/dist/main.js mcp .air-reel-demo          # MCP (stdio JSON-RPC)
curl localhost:8730/projects/dogfood/status
curl -X POST localhost:8730/projects/dogfood/render \
  -d '{"outputName":"out.mp4","idempotencyKey":"r1","expectedRevision":1}'
```

读工具 `status/preview/qa/cost`；写工具
`create_project/propose/approve/apply/render/cancel` 一律带幂等键 +
前置 revision，重复调用不重复花钱。`apply` 带 `acceptedCommandIds`
即部分接受：剩余命令自动重验，冲突标记失效。

## 架构

```
        cli / HTTP / MCP / 未来 Studio / Agent 适配层（都是客户端）
                              │ 工具面（幂等键 + 前置 revision）
        platform   命令总线 · 提案审批/部分接受 · store · runner · host
                              │
        engine     compose F(t) · 动作图 plan · caps 协商（含权利过滤）· QA 判定
           ┌──────────────────┼───────────────────┐
   providers-hyperframes   providers-edge-tts   （插件环，只依赖契约）
        domain     项目 · 意见层栈 · 命令/提案 · 素材出处 · 时间轴/字幕投影
        core       tick 时间 · Signal · DAG · Schema 抽象 · 能力 · 规范编码哈希
```

依赖是 DAG，工具强制（`tools/check-boundaries.mjs` 进 CI）：下层不知道
上层存在，新 Provider 只实现契约并在组合根注册一行，零核心改动。

关键模型（详见 `docs/00-essential-model.md`）：

- **整数 tick 时间**（120000/s）：标准帧率全整除，对齐不漂移；音频采样
  是另一整数域，有理换算、唯一量化点。
- **意见层栈**：撤销=撤层、分支=分叉层栈、提案=未合并的层、锁定=
  禁止加意见，四个功能一个机制；命令日志是历史，快照只是缓存。
- **内容寻址动作图**：缓存键=输入哈希，改一个镜头只重跑受影响子图。
- **出处即数据**：素材无来源/许可/生成参数不许进成片，内核校验。
- **权利状态进 caps**：Provider 显式声明 `commercial-confirmed /
  commercial-unconfirmed / noncommercial-only`；商用导出在协商层硬过滤
  未明示通道（edge-tts 配音即 `commercial-unconfirmed`，个人可用、
  商用须换清白通道，不靠人记得）。

## 状态与边界（诚实版）

已落地并验收（证据见 `docs/productization-2026-12-28.md`）：

- 七包 monorepo（core/domain/engine/platform/providers-hyperframes/
  providers-edge-tts/cli），边界执法 + 全测试进 CI。
- 真 TTS 配音（词级边界、重试、错误分类、代理/CA）、代码/图片/视频
  镜头混排、LUFS 测量与 loudnorm 归一化进 QA、增量渲染、日志回放。
- HTTP + MCP 工具面、提案部分接受、渲染任务取消。

尚未做 / 已知边界：

- 无 Studio UI（二期）；无第二渲染 Provider（Remotion 二期评估）。
- 成本只有素材出处向量汇总，完整成本账本待第一个付费 Provider。
- 插件同进程运行，host 能力发放是品牌类型而非真沙箱。
- edge-tts 为非官方端点，可能限流/变更；协商降级机制已就绪，
  但目前只有一个配音通道，商用清白通道（Azure S0 等）未接入。
- 开发期零兼容：格式变更直接作废旧数据（ADR-006），尚无稳定格式承诺。

## 文档地图

- `docs/00-essential-model.md` 本质模型：概念从物理/数学事实推导。
- `docs/01-architecture.md` 分层 DAG、沉淀规则、稳定性分级。
- `docs/02-modules.md` 模块职责/边界/禁止事项、新 Provider 接入清单。
- `docs/03-type-and-patterns.md` 类型与模式：每处炫技标注消灭的错误类别。
- `docs/04-research-synthesis.md` 集百家之长 + 依赖许可证登记表。
- `docs/05-roadmap.md` 分期与验收门。`docs/06-decisions.md` ADR。
- `docs/07-ui-product.md` UI 产品设计。`docs/08-muse-adapter.md` Agent 薄适配层。
- `docs/09-risks-open-questions.md` 风险信号与触发动作。
- `docs/spike-2026-12-28.md` 探针实测；`docs/phase1-acceptance.md` 一期骨架验收；
  `docs/productization-2026-12-28.md` 产品化补齐验收与自审。
- `AGENTS.md` 开发铁律，任何在此仓库工作的 Agent 先读它。

## 许可证

Apache-2.0，Copyright 2026 Aircreach（见 `LICENSE`）。
第三方依赖与生成素材的权利状态分别登记在 `docs/04-research-synthesis.md`
与素材出处记录中；FFmpeg 以子进程调用系统构建，不随本仓库分发。
