# 二期验收与自审（2026-12-28）

范围：Studio（Storyboard + 提案 diff + 审批）、Remotion 第二渲染
Provider、多规格 variant 派生、recipes 讲解配方、成本账本。
证据数值汇总在 `examples/phase2/evidence.json`，媒体与 store 在
`.air-reel-phase2/`（gitignore，本地可复核；重跑命令见 evidence）。

## 验收证据（实测，非测试冒充）

环境：本机 4 核 / 7.8 GiB、无 GPU、Node v24.22.1、FFmpeg 9.1。

- **讲解配方一条命令**：`recipe examples/phase2/script.json` 真跑
  （edge-tts 真网络合成 3 句，配音主时钟定长，总长 1880000 tick
  ≈15.67s），阶段日志 `examples/phase2/recipe-stages.txt`。
- **三规格派生样片**（同一项目、同一意见层栈）：
  1280×720 / 720×1280（字幕安全区底 140‰）/ 1080×1080（底 90‰），
  时长均为 15.666667s，QA 5/5 全过（时长/分辨率/LUFS -14.15/
  字幕覆盖/出处），联系表目检竖屏字幕抬升生效。路径与 finalHash
  见 evidence.json。
- **双通道同题渲染**：同一项目基础规格 HyperFrames vs Remotion，
  时长 tick 一致（1880000）、QA 均 5/5；ffmpeg psnr 全片平均
  **27.28 dB**（min 22.09 / max 38.34），抽帧 2.5s/8s/13.5s 为
  22.12/29.95/24.79 dB。目检构图版式一致；差异来自文字抗锯齿、
  字幕盒微偏移与进度条动画实现——这是跨引擎可比性口径，不与
  一期同引擎预览/导出 PSNR（43–47dB）混谈。Remotion 首次渲染
  103.5s（含 bundle/浏览器启动），稳态单镜头约 3.4x realtime。
- **许可过滤实证**：`render --provider remotion --license
  permissive-only` 被拒绝并说明许可类别，不静默切换（exit=1）。
- **runtime 锁定实证**（副本 store）：意见层锁定 remotion 后
  `--provider hyperframes` 被拒绝；不指定通道时以 remotion 渲染，
  QA 全过。
- **Studio 启动证据**：`studio` 命令起服于 127.0.0.1:8731，
  `examples/phase2/studio-screenshot.png` 为本机 Chrome Headless
  Shell 无头截图（1280×2400，SSR 页面）：Storyboard 卡片、规格
  tabs 与安全区示意、渲染通道/许可选择、提案 diff（命令逐条
  复选、改前/改后联系表、审批/部分接受/全部应用/拒绝）、成本
  面板（预估/实际/偏差、区间带来源）、QA 面板。改后联系表由
  提案模拟折叠渲染生成，未落日志。
- **部分接受实证**：经 Studio 工具转发审批后只接受
  `cmd-agent-fix`，剩余 `cmd-agent-budget` 自动重验保留，
  revision 3→4，回放哈希相等。
- **增量渲染复验**：只改 scene-3 字幕后 executed =
  `render:scene-3, concat, qa`，cached = `render:scene-1/2`，
  QA 全过，revision 5 回放哈希相等。
- **成本账本实证**：48 条账本（narration/render-scene/concat/qa
  × 成功/缓存），预估墙钟 245771ms / 实际 584667ms（偏差
  137.9%），配额 70/70，货币 0（无付费 Provider）；预算
  900000ms 未超；下次渲染区间 20607–391535ms，来源
  `ledger-deviation`。偏差主因是估计未计 2 并发争用与首次
  bundle，已按实测校准估计系数（见 evidence.json calibration），
  账本偏差机制本身按设计暴露了问题。
- **工程门**：`pnpm lint`（含 Studio→domain 只读白名单执法）、
  `pnpm typecheck`、`pnpm build` 全过；测试 **59 个全绿**
  （一期 38 + 二期新增 21）。

## 自审：整体 → 层级 → 模块 → 子模块

### 整体

二期五项范围全部落地且有实测证据，无占位。架构原则逐条：
零兼容（旧 `demo` 命令、`cost` 工具名、旧 SceneRenderInput 形状
直接删除，无迁移/shim）；层级沉淀（layout、ledger、variant 进
domain/engine 被双通道与 Studio 共用）；Provider 契约唯一接入面
（Remotion 只加包 + 组合根一行，核心零改动——契约只新增
`license` 维度与共享 `CodeSceneInput`，属契约演进而非为某
Provider 开后门）；非法状态不可表示（variant 未声明直接报错、
安全区千分比校验、账本条目跨边界解析）；确定性（内核无墙钟，
账本时间戳在 platform 边界注入）；预览即导出（提案预览渲染与
正式渲染共用动作图缓存）；Agent 改动永远是提案（Studio 审批
语义与总线一致，部分接受同粒度）；出处即数据（QA 出处项在
三规格/双通道均判定）；文档先行（docs/01/02/04/05/06/07 先改
后码，ADR-011/012/013 登记选型与触发条件评估）。

### 层级

- **core**：未改动。二期能力全部在既有原语上组合，证明原语集
  足够（无新原语）。
- **domain**：新增 variant 投影与 ledger 纯函数（零 IO），
  规格派生不产生第二份项目真相；账本不预设汇率，货币维为 0
  如实呈现。
- **engine**：layout 沉淀双通道共用排版数值（消除两解释器各写
  常量）；negotiate 新增许可类别硬过滤，与 rights 分维；
  plan 的 variant 缓存隔离经测试锁定（加 variant 不失效基础
  规格缓存键）；executeWithFallback 捕获 Provider 抛错归为
  失败尝试（Remotion 浏览器下载失败实测暴露后修复）。
- **platform**：store 追加 ledger.jsonl、jobs 富集
  progress/variant/provider/proposal；service 工具面新增
  proposal_diff/reject、cost→cost_report、render 选项透传；
  提案预览模拟折叠不落日志，runtime 锁定冲突拒绝。
- **recipes**：组合而非原语，端口注入不认识具体 Provider；
  CLI 与 Studio 共用同一配方与组合端口。
- **studio**：零框架 SSR（ADR-011）；写经总线，读直达 domain
  只读投影白名单，边界检查解析 import 并执法；状态清单八种
  （空项目/生成中/渲染中含进度与取消/Provider 失败/QA 不通过/
  提案冲突/超预算/就绪）每种有呈现与出路，纯函数派生有测试。
- **providers-remotion**：caps 声明受限许可；composition 镜像
  HyperFrames 场景语义，props 键集与 engine 契约测试锁定；
  bundle 串行化防并发打包竞态（账本实测暴露后修复）；支持
  `AIR_REEL_CHROME_EXECUTABLE` 复用已有 Chrome 跳过下载。
- **cli**：唯一组合根，注册双渲染解释器；默认协商策略偏好
  宽松许可通道（受限通道只在锁定/指定/降级时用）；输出路径
  入口绝对化（bundler 改 cwd 实测坑）；配方渲染登记任务使
  Studio 联系表与工具面渲染同呈现。

### 模块与子模块要点

- domain/variant：安全区千分比整数，基础规格复现一期排版数值
  （标题 76 / 字幕 34 / 底距 52）经 layout 测试锁定。
- domain/ledger：偏差率在预估为 0 的维度返回 null 不编造；
  estimateRange 有历史按实测偏差展宽、无历史 ±50%，来源字段
  随区间输出，Studio 与 cost_report 同源。
- engine/layout：标题按短边、字幕按安全区意见缩放，视觉镜头
  字幕与代码镜头共用同一数值源。
- platform/service：proposal_diff 的 after 由纯折叠模拟，
  冲突返回 conflict 而非假 diff；改后联系表来自提案预览
  渲染 job。
- studio/model 与 ui 分离：状态派生与读模型组装可测，SSR
  渲染纯字符串；客户端写操作全部走工具面并带幂等键与
  revision，服务端执法不依赖前端禁用状态。
- recipes/explainer：脚本运行时校验（缺出处/坏许可/坏 variant
  拒绝），TTS 经协商硬过滤，配音逐句入账本（成功/失败都记）。

## 仍存边界（如实）

- Studio 只有 Storyboard 视图；Timeline/Transcript 未做，
  不冒充三视图完成（docs/07）。
- Studio/HTTP 无鉴权，默认绑 127.0.0.1，不可直接暴露公网。
- Studio 配方任务状态为进程内 Map，重启不保留；渲染任务
  持久化于 jobs.json。
- Studio 配方以内存脚本提交时，视觉素材相对路径以 store
  上级目录为基准；文件脚本走 CLI 时以脚本目录为基准。
- Remotion composition TSX 不在包 tsconfig 内，未经 tsc 类型
  检查；靠 bundler 编译 + props 键集契约测试锁定。首次渲染
  需下载 Chrome Headless Shell（网络受限环境设
  `AIR_REEL_CHROME_EXECUTABLE`）；healthCheck 为浅探活。
- Remotion 受限许可：个人/≤3 人/非营利免费，更大营利组织
  付费，下游使用者须自行合规；`permissive-only` 可硬过滤。
- 成本账本货币维无付费 Provider 实测；concat/qa/视觉镜头
  估计为固定粗估，偏差由账本暴露。
- edge-tts 非官方端点、商用权利未明示；商用清白 TTS 未接入。
- 插件同进程，host 非真沙箱；视觉字幕字体依赖系统 CJK 字体。
- 开发期零兼容仍生效：旧 store/cache 格式无稳定承诺。
- 双通道 PSNR 27.28dB 为跨引擎口径；若未来要求跨引擎像素级
  一致，需统一字体栅格与动画曲线，不在本期范围。
