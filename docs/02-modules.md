# 02 模块清单与边界

每模块：职责（一句）/ 禁止。新增模块先在此登记，再写代码。
领域层内分**模型**（有状态真相）与**投影**（只读模型、生成命令，无自己的状态）两级。
领域层零 IO：接口在领域、实现（解析/落盘）在 L3。

## L0 core（S 级，零依赖）
- `time`：tick、有理帧率、区间代数、音频采样域有理换算（唯一量化点）。禁止：浮点秒、Date。
- `signal`：时间函数组合子（map/zip/sample/warp/窗函数）、关键帧与缓动曲线代数。禁止：具体媒体类型。
- `graph`：通用 DAG、拓扑、增量失效传播算法。禁止：执行副作用、领域概念。
- `schema`：Schema 抽象接口与派生规则（类型/校验/JSON Schema/表单/MCP 工具）。
  具体实现（Zod 等）在 L1 边缘。禁止：手写第二份类型、内核引入实现依赖。
- `capability`：能力类型与组合代数（并/交/收窄）。禁止：发放与执行（归 L3 host）。
- `kernel`：品牌类型、Result、错误分类学、穷尽断言。禁止：抛裸异常跨模块。

## L1 domain（S/A 级）
模型：
- `project`：项目、意见层栈、解析（强意见胜出）、变体。禁止：渲染知识。
- `command`：命令（加/撤意见）、提案、作用域、锁定、日志折叠。禁止：直接改状态、落盘。
- `asset`：内容寻址模型、出处/许可/结构化权利状态（rights 必填枚举）/成本记录；渲染权利门查场景实际引用集。禁止：路径作为身份、引用解析 IO。
投影（只读，无状态）：
- `timeline`：画面/配音/字幕三轨、片段 tick 布局、意见来源与锁定状态的
  只读投影；选中/播放头是投影参数（`resolveSelection` 纯函数解析，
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
  投影（`characters`：参考素材哈希/提示词模板/负面约束）、关键帧审批
  意见投影（`keyframes`）与放行判定、生成动作缓存键（角色意见只失效
  引用它的生成动作）。确定性分级 generative：结果冻结为内容寻址素材
  靠哈希引用，不承诺重跑一致。禁止：写死任何具体生成服务、墙钟
  （时刻由调用方注入）、把履约状态写进意见层冒充项目真相。
- `ledger`：成本账本模型（预估/实际三维向量、偏差、区间估计、预算判定），
  纯函数零 IO；落盘在 platform/store。禁止：预设汇率折算三维向量。

## L2 engine（A/B 级）
- `compose`：F(t, canvas, seed) 求值、场景图、确定性保证。禁止：墙钟/未播种随机。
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
  create/propose/approve/apply/reject/render/cancel 写；生成履约：
  generation_request 发请求单（关键帧未批不放行视频生成、超预算显式
  拒绝）、fulfillment_deliver 回填冻结素材+出处+账本（幂等交付不
  重复记账）、fulfillment_reject/cancel、keyframe_propose 把已交付
  关键帧做成提案待审批）。审批记录绑定提案哈希+审批人+时间。写工具一律带幂等键 +
  前置 revision；渲染经注入的 RenderPort 执行（平台不认识具体 Provider），
  任务登记可取消并带进度。render 可带 variant / providerId / proposalId
  （提案预览渲染：模拟折叠后渲染，不落日志）；项目意见层锁定的 runtime
  （`runtime.providerId`）与显式 providerId 冲突时拒绝，不静默切换（ADR-005/012）。
  cost_report 读成本账本：实际消耗、预估偏差、预算判定。service 是
  全部客户端共用的唯一工具面：HTTP/MCP/Studio/CLI 都只是它的传输面/
  客户端，无任一客户端独占功能（便捷路由与 toolDefs 全覆盖一致，
  一致性测试执法）；新功能先进 service+tools，再谈呈现。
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
技术选型见 ADR-011。禁止：界面状态成为真相、studio 独占功能。

## recipes（B 级）
讲解视频配方：脚本→分镜→配音（主时钟）→渲染→QA 一条命令；
生成混排配方：脚本→配音主时钟→分镜+角色意见→关键帧请求→履约→
关键帧提案审批→生成镜头+代码镜头混排→多规格→QA。聊天中介通道无
驱动注入时返回 awaiting-fulfillment 待外部交付后 resume，不假装自动；关键帧默认不自批，返回 awaiting-approval 待外部审批后 resume（显式异名 approver 或 autoApprove 才代批）。
被 cli 与 studio 消费；TTS/渲染以端口注入（组合根组装），配方只组合
公开能力（bus/engine 协商/账本），不加新原语、不认识具体 Provider 包。
禁止：配方内藏第二份项目模型、绕过命令日志直接改状态。

## providers-*（B 级，插件环，各自独立包）
hyperframes / remotion / ffmpeg / tts-* / gen-* / stock-*。
已落地：providers-hyperframes（代码镜头）、providers-edge-tts（配音，
caps.rights=commercial-unconfirmed 显式声明，商用协商可过滤）、
providers-remotion（代码镜头第二解释器，caps.license.class=
source-available-restricted 显式声明，permissive-only 协商可过滤；
产出物权利与工具许可分开声明，见 ADR-012）。
统一契约（唯一接入面）：caps（含权利状态 rights 与许可类别 license）、能力需求、成本向量
（货币/配额/墙钟）、确定性等级、履约方式（自动API/聊天中介/人工上传）、
健康检查、错误分类映射、重试语义（Provider 内，分类错误标 retryable）。
禁止：Provider 之间互相调用；禁止为新 Provider 改 core/domain/engine/platform。

### 新 Provider 接入清单（零核心改动）
1. 新建 `packages/providers-<name>`，只依赖 core + engine 契约。
2. 用 `defineProvider` 实现契约（泛型门面）或动态对象经 `validateProviderContract`
   校验后入 `ProviderRegistry`（运行时注册表双轨，docs/03）。
3. 许可证登记 docs/04（名称/版本/许可证/用途/替代），未登记不许进仓库。
4. 契约测试：caps 声明、健康检查、错误映射、成本声明齐全（参考 engine 假 TTS 测试）。
5. 组合根（cli）注册一行；协商策略（省钱/质量/速度）自动纳入，失败自动降级并留痕。

## 预留模块（登记触发条件，触发前不许提前实现）
- `ledger` 成本账本：原触发=第一个付费 Provider 接入。二期评估（ADR-013）：
  付费 Provider 尚未接入，但 Studio 成本区间/预算需要实测偏差、墙钟与配额
  实际消耗需要留痕，触发条件更新为「Studio 成本呈现或第一个付费 Provider
  任一成立」，二期已落地（domain/ledger + store 落盘 + cost_report 读）。
- `color` 色彩管理：触发=第一个 HDR/广色域交付需求；先定色域是 canvas 参数还是意见。
- `mix` 音频混音模型：触发=闪避/响度目标进入配方。
- `publish` 发布：触发=第一次真实发布；含平台规格与 AI 标识校验。
