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
# 讲解配方一条命令：脚本→配音（主时钟）→分镜→渲染→QA
node packages/cli/dist/main.js recipe .air-reel-demo examples/dogfood/script.json dogfood.mp4
node packages/cli/dist/main.js replay .air-reel-demo dogfood
node packages/cli/dist/main.js cost .air-reel-demo dogfood   # 成本账本：预估/实际/偏差

# 漫剧配方：系列圣经+剧本 IR（集/幕/场/镜/节拍）→多音色配音→运镜编译→生成组关键帧先批→竖屏混排
node packages/cli/dist/main.js comic-recipe .air-reel-comic examples/comic-drama/script.json
node packages/cli/dist/main.js comic-resume .air-reel-comic comic-demo   # 交付/审批后继续
# 切片配方：长视频导入（权利声明必填）→tick 选段→每条 variant 裁切/重构图
cp examples/dogfood/out/dogfood.mp4 examples/clip/source.mp4            # 源素材不进仓
node packages/cli/dist/main.js clip-recipe .air-reel-clip examples/clip/script.json

# 二期演示：三规格派生（16:9/9:16/1:1）+ 双渲染通道 + Studio
node packages/cli/dist/main.js recipe .air-reel-phase2 examples/phase2/script.json phase2.mp4
node packages/cli/dist/main.js render .air-reel-phase2 phase2-demo out-remotion.mp4 --provider remotion
node packages/cli/dist/main.js render .air-reel-phase2 phase2-demo out-vertical.mp4 --variant vertical
node packages/cli/dist/main.js studio .air-reel-phase2 8731  # http://127.0.0.1:8731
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

长视频业务（docs/10）：系列圣经跨项目版本化（角色含换装/场景/道具/风格，
项目钉版引用、改版失效范围可查）、剧本 IR 集→幕→场→镜→节拍、ShotSpec
运镜结构化编译为通道提示词方言、锚点图（首/尾/中间关键帧 + 连续性边，
跨场景首尾帧 morph 误用解析期拒绝、已有视频接续/续集锚定）、takes
生成候选集（换选失效沿连续性链）、连续性 QA 记录（人工先行）。
CLI：`bible-put/script-validate/shot-compile`。

读工具 `status/preview/timeline/transcript/fulfillments/qa/cost_report/proposal_diff`、
长视频 `bible_get/script_validate/shot_compile/bible_invalidation/take_list/continuity_list`；写工具
`bible_put/take_record/take_select/continuity_record` 与
`create_project/propose/edit_propose/approve/apply/reject/render/cancel`、生成履约
`generation_request/fulfillment_deliver/fulfillment_reject/fulfillment_cancel/keyframe_propose`
与配方 `comic_drama_recipe/clip_recipe/generation_resume`（经组合根注入的
RecipePort 执行，脚本文件引用限制在 store 根内；新项目配方
`expectedRevision=0`）
一律带幂等键 +
前置 revision：同键同请求重复调用返回既有结果（渲染返回既有 job、
生成返回既有请求单），不重复执行、不重复记账；同键异请求冲突拒绝。
幂等保证的边界：记录落盘后成立，进程在执行中途崩溃的单次副作用
靠各机制自身的恢复语义（账本/履约状态机），不承诺分布式 exactly-once。`apply` 带 `acceptedCommandIds`
即部分接受：剩余命令自动重验，冲突标记失效。`render` 可带
`variant/providerId/proposalId/licenseRequirement/rightsRequirement`
（提案预览渲染不落日志；runtime 锁定冲突拒绝，不静默切换）。

## 架构

```
        cli（唯一组合根）/ Studio / HTTP / MCP / Agent 适配层（都是客户端）
                              │ 工具面（幂等键 + 前置 revision）
        recipes    讲解/生成混排/漫剧/切片配方（组合，端口注入）
        platform   命令总线 · 提案审批/部分接受 · store · runner · host
                              │
        engine     动作图 plan · caps 协商（权利+许可过滤）· QA · 统一 execute 契约
           ┌──────────────────┼───────────────────┐
   providers-hyperframes  providers-remotion  providers-edge-tts  providers-ffmpeg（插件环）
        domain     项目 · 意见层 · variant 派生 · 成本账本 · 时间轴/字幕投影
        core       tick 时间 · DAG · Schema 抽象 · 能力 · 规范编码哈希

Studio 写经总线、读可直达 domain 读投影（唯一跨层边，只读白名单由
边界检查执法，ADR-011）。
```

依赖是 DAG，工具强制（`tools/check-boundaries.mjs` 进 CI）：下层不知道
上层存在，新 Provider 只实现契约并在组合根注册一行，零核心改动。

关键模型（详见 `docs/00-essential-model.md`）：

- **整数 tick 时间**（120000/s）：标准帧率全整除，对齐不漂移；音频采样
  是另一整数域，有理换算、唯一量化点。
- **意见层栈**：撤销=撤层、分支=分叉层栈、提案=未合并的层、锁定=
  禁止加意见，四个功能一个机制；命令日志是历史，快照只是缓存。
- **内容寻址动作图**：缓存键=输入哈希，改一个镜头只重跑受影响子图。
- **出处即数据**：场景实际引用素材必须已登记且出处/许可/权利状态
  齐全、blob 存在，渲染前硬门逐项校验，缺一拒绝并给出路；交付回填
  时 mediaType 须与请求 mediaKind 同族、params 不许覆盖 provenance
  系统字段。登记内容本身的真实性由登记方负责，平台校验形状与一致性，
  不背书素材权利的法律结论。
- **权利状态进 caps**：Provider 显式声明 `commercial-confirmed /
  commercial-unconfirmed / noncommercial-only`；商用导出在协商层硬过滤
  未明示通道（edge-tts 配音即 `commercial-unconfirmed`，个人可用、
  商用须换清白通道，不靠人记得）。
- **许可类别与产出权利分维**（ADR-012）：caps 另声明工具许可类别，
  Remotion 为 `source-available-restricted`（个人/≤3 人/非营利免费、
  更大营利组织付费）；`licenseRequirement=permissive-only` 硬过滤，
  默认协商偏好宽松许可通道，项目可经意见层锁定 runtime。
- **多规格同源派生**：`variant.<name>.canvas/subtitle` 意见层派生
  16:9/9:16/1:1，字幕安全区随规格，缓存子图互不失效。
- **成本账本**：渲染/配音/生成动作记预估/实际/偏差（货币/配额/墙钟
  三维），缓存命中记 cached 条目（实际执行者如实），预估抛错降级零
  估计并留痕不击穿；`cost_report` 与 Studio 成本区间读账本，区间带
  来源。货币维尚无付费 Provider 实测（恒 0 如实呈现，见下）。

## 状态与边界（诚实版）

已落地并验收（证据见 `docs/phase2-acceptance.md`、
`examples/phase2/evidence.json`）：

- 十包 monorepo（core/domain/engine/platform/providers-hyperframes/
  providers-remotion/providers-edge-tts/recipes/studio/cli），
  边界执法 + 全测试进 CI。
- Studio：Storyboard + 提案 diff（命令逐条、改前/改后联系表、
  部分接受）+ 状态清单 + 成本区间；零前端框架 SSR（ADR-011）。
- Timeline/Transcript 后端地基：三轨 tick 投影、逐句逐词对齐、
  编辑命令集（移动/裁剪/分割/改字/删句/调序经提案）与总线工具面
  （`timeline`/`transcript`/`edit_propose`），证据
  `docs/backend-views-acceptance.md`。
- 双渲染通道：同一项目 HyperFrames vs Remotion 同题渲染可比
  （全片 PSNR 27.28dB、时长/QA 一致）；许可过滤与 runtime 锁定实证。
- 多规格派生样片（1280×720 / 720×1280 / 1080×1080，QA 全过）、
  讲解配方一条命令、成本账本（预估/实际/偏差/预算/区间来源）。
- 真 TTS 配音（词级边界、重试、错误分类、代理/CA）、代码/图片/视频
  镜头混排、LUFS 测量与 loudnorm 归一化进 QA、增量渲染、日志回放。
- HTTP + MCP 工具面、提案部分接受、渲染任务取消。
- 漫剧配方（角色表音色/模板/参考 + 集/幕/镜头/对白剧本解析、多音色
  配音主时钟、镜头生成组单履约、关键帧先批、说话人字幕、竖屏多规格）
  与切片配方（长视频内容寻址导入+权利必填、tick 选段越界拒绝、每条
  variant 裁切/重构图焦点/安全区、外挂字幕 cues 或无字幕、标题镜头、
  源音频保留、共享单 blob、改一段只重跑该条），证据
  `examples/comic-drama/evidence.json`、`examples/clip/evidence.json`；
  工具面 `comic_drama_recipe/clip_recipe/generation_resume` HTTP/MCP 同定义。
- 音乐节拍主时钟（ADR-019，docs/10.6）：无对白/舞蹈片 BPM 网格定镜长
  （tick 精确、帧对齐校验）、音乐轨登记素材 concat 混音、无轨拒绝渲染、
  `music_track_put` 后到交付、关键帧整批发单；示例
  `examples/tokyo-flash-night/`（脚本 IR+圣经+10 镜编译 evidence）。
- 三期生成闭环后端（证据 `docs/phase3-generation-acceptance.md`、
  `examples/generated/evidence.json`）：聊天中介履约请求单状态机
  （挂起/交付回填/超时取消/幂等）、角色一致性意见、关键帧先批
  （提案审批绑定哈希+审批人+时间，未批不生成）、生成混排配方
  （`gen-recipe`/`gen-resume`，无驱动挂起 awaiting）、生成成本进
  账本配额维、超预算显式拒绝；双假 Provider 契约证明零核心改动。

尚未做 / 已知边界：

- 聊天中介真履约已跑通一条（关键帧审批→生成交付回填→混排成片
  20.5s 竖屏 QA 过）；自动 API 生成 Provider 未接（需账号/Key），
  三期/漫剧验收的占位素材证据不冒充真生成质量。
- 切片字幕只认外挂 cues 对齐或无字幕模式：ASR/高光自动选段未做，
  不冒充自动字幕。

- UI 后置（Air 决定，ADR-014）：Studio 只有 Storyboard 视图且样子未改，
  Timeline/Transcript 前端未做（后端投影/命令/工具面已备，不冒充三视图）。
- Studio/HTTP 无鉴权，默认绑 127.0.0.1，不可直接暴露公网；
  Studio 配方任务状态为进程内，重启不保留（渲染任务持久化）。
- Remotion 首次渲染需下载 Chrome Headless Shell（或设
  `AIR_REEL_CHROME_EXECUTABLE` 复用已有）；其 composition TSX 已进
  边界检查扫描，但未进 tsc 类型检查，靠 bundler 编译 + props 键集
  契约测试。Remotion 库只认 `process.env.TMPDIR`，其渲染段以串行锁
  保护（并行镜头排队），是已知吞吐边界。
- 成本账本货币维尚无付费 Provider 实测（恒 0 如实呈现）。
- 插件同进程运行，host 能力发放是声明+品牌类型而非真沙箱
  （docs/00.6）；子进程层有超时/进程组终止/env 白名单。
- 规模边界：单次渲染 ≤98 场景（动作上限 100，配方解析期预检）；
  service 渲染并发上限 2、超限排队；动作缓存带信封版本与
  Provider/FFmpeg 版本指纹，升级自动失效、坏缓存 miss 重跑。
  静音成片（无配音）跳过 loudnorm 归一化，QA 响度项按静音通过并标注。
- edge-tts 为非官方端点，可能限流/变更；协商降级机制已就绪，
  但目前只有一个配音通道，商用清白通道（Azure S0 等）未接入。
- 开发期零兼容：格式变更直接作废旧数据（ADR-006），尚无稳定格式承诺；
  旧 `demo` 命令与 `cost` 工具名已删除（零兼容）。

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
  `docs/productization-2026-12-28.md` 产品化补齐验收与自审；
  `docs/phase2-acceptance.md` 二期验收与自审；
  `docs/backend-views-acceptance.md` Timeline/Transcript 后端地基验收；
  `docs/phase3-generation-acceptance.md` 三期生成闭环后端验收。
- `AGENTS.md` 开发铁律，任何在此仓库工作的 Agent 先读它。

## 许可证

Apache-2.0，Copyright 2026 Aircreach（见 `LICENSE`）。
第三方依赖与生成素材的权利状态分别登记在 `docs/04-research-synthesis.md`
与素材出处记录中；FFmpeg 以子进程调用系统构建，不随本仓库分发。
