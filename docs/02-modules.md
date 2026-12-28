# 02 模块清单与边界

每模块：职责（一句）/ 禁止。新增模块先在此登记，再写代码。
领域层内分**模型**（有状态真相）与**投影**（只读模型、生成命令，无自己的状态）两级。
领域层零 IO：接口在领域、实现（解析/落盘）在 L3。

## L0 core（S 级，零依赖）
- `time`：tick、有理帧率、区间代数、音频采样域有理换算（唯一量化点）。禁止：浮点秒、Date。
- `graph`：通用 DAG、拓扑、增量失效传播算法。禁止：执行副作用、领域概念。
- `schema`：Schema 抽象接口与派生规则（类型/校验/JSON Schema/表单/MCP 工具）。
  具体实现（Zod 等）在 L1 边缘。禁止：手写第二份类型、内核引入实现依赖。
- `capability`：能力类型与集合判定（覆盖/缺失）。禁止：发放与执行（归 L3 host）。
- `kernel`：品牌类型、Result、错误分类学、规范编码与内容哈希。禁止：抛裸异常跨模块。

## L1 domain（S/A 级）
模型：
- `project`：项目、意见层栈、解析（强意见胜出）、变体。禁止：渲染知识。
- `command`：命令（加/撤意见）、提案、作用域、锁定、日志折叠。禁止：直接改状态、落盘。
- `asset`：内容寻址模型、出处/许可/结构化权利状态（rights 必填枚举）/成本记录；渲染权利门查场景实际引用集。禁止：路径作为身份、引用解析 IO。
投影（只读，无状态）：
- `timeline`：画面/配音/字幕三轨、片段 tick 布局、意见来源与锁定状态的
  只读投影；场景可带结构化说话人 `speaker{id,name}`（对白轨标注，
  字幕文本含说话人前缀供烧录）与源片段 `sourceClip{startTicks,
  audio:source|silent,focusX/YPermille}`（导入长视频选段：裁切起点、
  源音频/静音、重构图焦点；与 narrationAsset/generation 互斥、
  须 visualKind=video，非法组合投影期拒绝）。
  选中/播放头是投影参数（`resolveSelection` 纯函数解析，
  不进状态）。移动/裁剪/分割/删除等编辑意图纯函数生成提案命令。
  禁止：第二份时间轴真相、编辑直接改状态。
- `text`：文稿/字幕/逐句逐词对齐投影，与时间轴互为投影。词级边界随场景
  意见保存（`narrationWords`，tick 偏移）；无词界或配音失效降级句级并标注。
  改字幕/改配音文本/删句/调序生成提案命令；改配音文本标记
  `narrationStale` 待重配音，不静默沿用旧音频与词界。
  禁止：字幕样式进模型（样式是意见）。
- `variant`：多规格派生投影。变体是意见（`variant.<name>.canvas` /
  `variant.<name>.subtitle` 安全区），投影解析出该变体的画布与字幕安全区；
  场景结构可被 `variant.<name>.scenes` 覆盖，默认与基础规格同源。
  禁止：变体成为第二份项目真相、把规格写进 meta。
- `generation`：生成请求单与履约状态机（requested/fulfilled/rejected/
  expired/cancelled，判别联合、非法转移冲突拒绝）、角色/风格参考意见
  投影（`characters`：参考素材哈希/提示词模板/负面约束/可选音色
  voice+rate——音色不进角色指纹，改音色不失效画面生成）、生成组
  （`generation.groupId`：同组场景共享一次履约与关键帧审批，组内
  规格必须一致、请求时长=组总时长，漫剧一镜头多句对白用）、关键帧
  双锚审批意见投影（`keyframes[shot]={first,last}`，ADR-025）与
  放行判定、结构化订单字段（cues/quality/anchors/预算/幂等键/
  candidateIndex，ADR-026）、生成动作缓存键（角色意见只失效
  引用它的生成动作）。确定性分级 generative：结果冻结为内容寻址素材
  靠哈希引用，不承诺重跑一致。禁止：写死任何具体生成服务、墙钟
  （时刻由调用方注入）、把履约状态写进意见层冒充项目真相。
- `bible`：系列圣经（跨项目版本化意见实体：角色含换装/场景/道具/
  风格，内容哈希 + 条目指纹，改版失效范围纯函数；音色独立条目，
  改音色不失效画面）。注册表落盘在 platform/store，项目以意见
  `seriesBible{id,version,hash}` 钉版引用。禁止：圣经内嵌素材字节、
  版本偷换（同版异内容冲突）。
- `script-ir`：剧本 IR（集→幕→场→镜→节拍 + 主时钟 clock +
  verificationShotId/takesPerShot 声明，ADR-024，
  场=连续性单位、镜=
  生成/审批最小单位）、ShotSpec（景别/机位/运镜枚举+参数/站位）、
  提示词方言编译纯函数、锚点图（首/尾/中间锚 + 连续性边，跨场景
  首尾帧 morph 误用解析期拒绝，接续/续集锚点来源判别联合）、
  圣经引用校验与失效/依赖范围。禁止：配方私有第二份结构真相、
  运镜自由文本。
- `takes`：生成候选集（多履约聚合、交付自动记 take、首条不
  自动选中、挑片门与带警告选 selection 记录、选中进时间轴、
  换选失效沿 tail-head/match-action 链、验证镜放行判定）与
  连续性 QA 记录（takeId 绑定、逐项 verdict 一致性、人工先行、
  视觉 reviewer 接口预留、drift 触发重抽）。生产状态不进意见
  层。禁止：删废片不记账、假装自动视觉判定、未挑片冒充成品。
- `music-clock`：音乐节拍主时钟（bpm×拍数→tick 精确换算、帧对齐
  校验、项目意见 musicClock/musicTrack 投影；ADR-019）与
  beat map（乐句/重音/呼吸拍结构化声明 + cue 对齐校验，
  ADR-027；平台只验对齐不做音频分析）。音乐轨是
  登记素材引用，出处/权利同管线。禁止：浮点秒定镜长、无轨静默渲染。
- `quality`：视频生成质感检查表十五项单一事实源（静态十项 +
  动态五项 action-density/beat-accent/upper-body/cloth-physics/
  motion-apex-keyframe，ADR-021/023）与 ActionCue 动作节拍点：
  ShotQuality（tempo 节奏语义）解析、cues 序列编译、标准负面词
  表、QA 逐项判定与动态覆盖口径、景别警告带。禁止：质感靠
  形容词自觉、负面词各镜手写漂移、负面词禁活力。
- `ledger`：成本账本模型（预估/实际三维向量、偏差、区间估计、预算判定），
  纯函数零 IO；落盘在 platform/store。禁止：预设汇率折算三维向量。

## L2 engine（A/B 级）
- `plan`：项目→动作图、缓存键；增量子图用 L0 graph 算法。禁止：执行动作、自写失效传播。
- `negotiate`：Provider caps 协商与可行性过滤（机制），含权利状态过滤
  （caps.rights × 请求 rightsRequirement：商用导出可硬过滤未明示通道）与
  许可类别过滤（caps.license.class × 请求 licenseRequirement：
  `permissive-only` 硬过滤 source-available 受限通道，如 Remotion）。
  评分选择是可注入策略对象，不进引擎。禁止：硬编码某个 Provider、把策略写死。
- `layout`：画布 + 字幕安全区意见 → 代码镜头布局数值（标题/字幕字号、
  安全边距、进度条宽）。被全部代码镜头解释器与视觉镜头字幕共用，
  保证双通道同题可比。禁止：某个解释器自带第二份布局常量。
- `qa`：检查定义、判定逻辑、结论数据模型（含 LUFS 集成响度/真峰值判定，
  目标值进计划载荷）。执行（抽帧/测响度等 IO）在 L3 动作。
  禁止：QA 结论只进日志不进数据。

## L3 platform（B 级）
- `store`：blob/日志/快照/成本账本（ledger.jsonl 追加写）存储后端与
  素材引用解析。禁止：业务规则进存储层。
- `runner`：动作调度、并发、取消、资源配额（maxActions 上限，超限
  拒绝并给出路）；动作缓存信封版本 + 结果形状校验，坏缓存 miss 重跑。
  远程 worker 协议未做（预留，触发=多机渲染立项，见 docs/05/06）。
  禁止：绕过动作图直跑。
- `host`：能力声明校验与发放/回收（品牌化凭证，未授予拒绝）。
  不是真沙箱：插件同进程运行，隔离只在子进程层（超时/进程组/env
  白名单）；真沙箱未做（docs/00.6 现状降格）。禁止：环境权限
  （ambient authority）式的默认全开声明。
- `bus`：命令总线（提案/审批/应用/部分接受）。部分接受以命令为粒度：
  接受子集重基后落日志，剩余自动重验，冲突标记 invalidated 不静默合并。
- `service`：总线之上的工具面（status/preview/timeline/transcript/fulfillments/qa/
  cost_report/proposal_diff 读；edit_propose 把编辑意图经 domain 生成提案后
  走 propose，界面将来只是投影呈现；
  create/propose/approve/apply/reject/render/cancel 写；配方写：
  comic_drama_recipe/clip_recipe/generation_resume 经注入的
  RecipePort 执行（platform 不认识配方包，组合根组装；新项目配方
  expectedRevision=0、幂等记录落盘后同键同脚本返回原报告，
  项目已存在且无幂等命中冲突拒绝不覆盖）；生成履约：
  generation_request 发结构化请求单（双锚关键帧未成对批不放行
  visual、验证镜未过不放行整批、预算按 takesPerShot 预留超限
  显式拒绝）、fulfillment_deliver 结构化回报回填冻结素材+出处+
  账本并自动记 take（幂等交付不重复记账）、fulfillment_reject/
  cancel、keyframe_propose 把已交付首尾双锚关键帧成对做成提案
  待审批）。审批记录绑定提案哈希+审批人+时间。写工具一律带幂等键 +
  前置 revision；渲染经注入的 RenderPort 执行（平台不认识具体 Provider），
  任务登记可取消并带进度。render 可带 variant / providerId / proposalId
  （提案预览渲染：模拟折叠后渲染，不落日志）；项目意见层锁定的 runtime
  （`runtime.providerId`）与显式 providerId 冲突时拒绝，不静默切换（ADR-005/012）。
  cost_report 读成本账本：实际消耗、预估偏差、预算判定。service 是
  全部客户端共用的唯一工具面：HTTP/MCP/Studio/CLI 都只是它的传输面/
  客户端，无任一客户端独占功能（便捷路由与 toolDefs 全覆盖一致，
  一致性测试执法）；新功能先进 service+tools，再谈呈现。
  拆分（ADR-016）：`service/` 目录按职责分模块——`queries`
  （status/preview/timeline/transcript/qa/cost/proposalDiff 只读）、
  `proposals`（create/propose/approve/apply/reject/editPropose）、
  `render-jobs`（render/cancel/任务登记/并发槽）、`generation`
  （履约请求单/交付/拒绝/取消/关键帧提案）、`recipes`
  （配方工具面语义：revision/幂等/冲突，执行经 RecipePort）、
  `longform`（长视频业务：bible_put/get 注册表、script_validate/
  shot_compile/bible_invalidation 纯查询、take_record/select/list、
  continuity_record/list、music_track_put 音乐轨交付；模型判定全在 domain，本模块只编排
  store/账本）、`shared`
  （幂等/revision 校验/摘要形状）；`service.ts` 只剩
  AirReelService 门面组装与 RenderPort 类型。模块间只经
  shared 与构造注入协作，禁止互相 import 形成环。
- `tools`：工具定义单一事实源（名称/JSON Schema/运行时解析/执行），
  HTTP 面与 MCP 面共用同一份定义，禁止两面各写一份。
- `http` / `mcp`：总线工具面的两个传输面。MCP 为手写 stdio JSON-RPC
  （initialize/tools/list/tools/call），不引 SDK；跨边界输入运行时校验。

## L4 studio（B 级）
Storyboard 视图 + 提案 diff + 审批（二期先行；Timeline/Transcript 后续各自验收）。
写经总线（service 工具面），读可直达 domain 读模型——唯一跨层边，
只读白名单由边界检查执法：studio 对 domain 只许 `import type` 或白名单
读投影函数（projectTimeline/projectSubtitles/projectScenes/projectVariant/
listVariants/resolveOpinions），其余值 import 即违规。
状态清单齐全（空项目/生成中/渲染进度与取消/Provider 失败/QA 不通过/
提案冲突/超预算），每种有呈现与出路；成本带区间与来源（docs/07）。
渲染通道列表由组合根注入的注册表数据驱动（id/名称/许可说明），
ui.ts 禁止硬编码具体 Provider（ADR-016，前端呈现本身不变）。
技术选型见 ADR-011。禁止：界面状态成为真相、studio 独占功能。

## recipes（B 级）
讲解视频配方：脚本→分镜→配音（主时钟）→渲染→QA 一条命令；
生成混排配方：脚本→配音主时钟→分镜+角色意见→关键帧请求→履约→
关键帧提案审批→生成镜头+代码镜头混排→多规格→QA。
漫剧配方（comic-drama，IR 形 docs/10）：系列圣经 + 剧本 IR
（集/幕/场/镜/节拍）运行时解析（未定义角色/场景/道具/换装、锚点
边/morph 误用当场拒；旧 characters/lines 形零兼容删除）→ 圣经登记
注册表钉版 → 每句对白按圣经角色音色配音主时钟 → ShotSpec 编译
提示词 → 镜头生成组（关键帧先批、角色一致性指纹）→ 生成画面
+说话人字幕混排→竖屏多规格→QA；scriptIr/seriesBible 意见落项目。
讲解/生成/切片脚本经 ir-entry 转 IR 校验后执行（入口适配）。
切片配方（clip）：导入长视频（内容寻址+出处+权利声明必填，缺
rights 拒绝）→ tick 精确选段（帧网格对齐、越界拒绝）→ 每条切片
一个 variant（裁切/竖屏重构图焦点/字幕安全区）→ 字幕外挂 cues
对齐分段或无字幕模式（诚实标注，不做 ASR）→ 标题代码镜头可选
→ QA；源素材单 blob 共享，改一段只失效该 variant 动作子图。
聊天中介通道无
驱动注入时返回 awaiting-fulfillment 待外部交付后 resume，不假装自动；关键帧默认不自批，返回 awaiting-approval 待外部审批后 resume（显式异名 approver 或 autoApprove 才代批）；验证镜 QA 未全过停 awaiting-verification、逐镜未挑片停 awaiting-selection，外部 QA+take_select 后 resume（ADR-024）。
被 cli 与 studio 消费；TTS/渲染以端口注入（组合根组装），配方只组合
公开能力（bus/engine 协商/账本），不加新原语、不认识具体 Provider 包。
禁止：配方内藏第二份项目模型、绕过命令日志直接改状态。

## providers-*（B 级，插件环，各自独立包）
hyperframes / remotion / ffmpeg / tts-* / gen-* / stock-*。
已落地：providers-hyperframes（代码镜头）、providers-edge-tts（配音，
caps.rights=commercial-unconfirmed 显式声明，商用协商可过滤）、
providers-remotion（代码镜头第二解释器，caps.license.class=
source-available-restricted 显式声明，permissive-only 协商可过滤；
产出物权利与工具许可分开声明，见 ADR-012）、providers-ffmpeg
（visual-scene 视觉镜头混排 Provider，含源片段裁切起点/重构图
焦点/空字幕不烧录，caps.license.class=copyleft
如实声明本机 GPL 构建；探针/响度测量/拼接归一化等收尾工具函数
同包导出，cli 不再内藏 ffmpeg 实现）。
统一契约（唯一接入面，ADR-016）：caps（含权利状态 rights、许可类别 license 与首尾帧能力 firstLastFrame，ADR-025）、能力需求、成本向量
（货币/配额/墙钟）、确定性等级、履约方式（自动API/聊天中介/人工上传）、
健康检查、错误分类映射、重试语义（Provider 内，分类错误标 retryable）、
唯一执行口 `execute(判别联合请求)`（code-scene/narration/generation/
visual-scene；automatic-api 必须实现，chat-mediated/manual-upload
禁止实现）。协商/降级/成本/权利门同一管线。
禁止：Provider 之间互相调用；禁止为新 Provider 改 core/domain/engine/platform。

### 新 Provider 接入清单（零核心改动）
1. 新建 `packages/providers-<name>`，只依赖 core + engine 契约。
2. 直接写 `ProviderContract` 字面量实现契约（execute 判别联合），
   或动态对象经 `validateProviderContract` 校验后入
   `ProviderRegistry`（运行时注册表双轨，docs/03）。
3. 许可证登记 docs/04（名称/版本/许可证/用途/替代），未登记不许进仓库。
4. 契约测试：caps 声明、健康检查、错误映射、成本声明齐全（参考 engine 假 TTS 测试）。
5. 组合根（cli）注册一行；协商策略（省钱/质量/速度）自动纳入，失败自动降级并留痕。

## cli（B 级，唯一组合根）
命令面 + 组合根：组装 store/bus/service、注册全部 Provider
（hyperframes/remotion/edge-tts/ffmpeg）、渲染管线编排
（动作图 handler 组装、硬门、账本记录——编排在组合根，
执行经契约 execute 口）、配方端口注入。禁止：内藏 Provider
实现、独占功能（工具面与 HTTP/MCP 一致）、业务规则下沉到命令面。

## 预留模块（登记触发条件，触发前不许提前实现）
- `ledger` 成本账本：原触发=第一个付费 Provider 接入。二期评估（ADR-013）：
  付费 Provider 尚未接入，但 Studio 成本区间/预算需要实测偏差、墙钟与配额
  实际消耗需要留痕，触发条件更新为「Studio 成本呈现或第一个付费 Provider
  任一成立」，二期已落地（domain/ledger + store 落盘 + cost_report 读）。
- `color` 色彩管理：触发=第一个 HDR/广色域交付需求；先定色域是 canvas 参数还是意见。
- `mix` 音频混音模型：触发=闪避/响度目标进入配方。
- `publish` 发布：触发=第一次真实发布；含平台规格与 AI 标识校验。
