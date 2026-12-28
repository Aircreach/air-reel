# 06 决策记录（ADR）

模板：状态 / 背景 / 决策 / 备选与否决理由 / 后果 / 复审触发。
状态只有四种：提议、已接受、已推翻、待确认。未确认的事不许写成已接受。

## ADR-001 名称与定位（2026-12-28）
- 状态：**已接受**（Air 于 2026-12-28 确认 AirReel 定名、公开仓
  `Aircreach/air-reel`）
- 背景：需要通用视频平台 + Muse 薄适配层，不想被现成编辑器绑架。
- 决策：定名 AirReel，目录 `programs/air-reel`，包 `@aircreach/air-reel-*`；
  自研内核，不 fork 现成编辑器。
- 备选：fork OpenChatCut（否决：AGPL + Electron + 内置 Agent 与适配层重复）；
  fork OpenCut（否决：重写未完成）；纯 Muse 专用工作流（否决：Air 明确要通用平台）。
- 后果：前期投入大，换来模型自主权。
- 复审：品牌或定位变更时。

## ADR-002 语言与单仓
- 状态：已接受
- 决策：TypeScript + pnpm monorepo。schema 单一事实源派生类型/校验/表单/MCP；
  渲染器生态与 UI 同语言；与 FlowWeave 栈一致。性能段外包 FFmpeg/Provider。
- 备选：Rust（否决：UI 与渲染器生态割裂、开发速度）；Go（否决：类型表达力不足以承载
  本项目的泛型/判别联合设计）；Python（否决：同 Go，且与前端双语言）。
- schema 实现定版（2026-12-28 一期骨架）：自研零依赖组合子（domain/schema-impl），
  不引入 Zod——组合子足够且内核零依赖优先；复杂派生需求出现时复审。
- 复审：出现 TS 无法表达的核心抽象或性能瓶颈实测成立时。

## ADR-003 时间模型
- 状态：已接受
- 决策：整数 tick（120000/s）+ 有理帧率；音频采样为另一整数域，
  有理换算、唯一量化点（docs/00.2）。浮点秒禁止进内核。
- 备选：浮点秒（否决：漂移）；毫秒整数（否决：帧率不可整除）。
- 复审：出现 tick 无法表达的标准帧率时。

## ADR-004 编辑模型
- 状态：已接受
- 决策：命令只加/撤意见；日志是历史，层栈解析当前状态，快照是缓存（docs/00.3/0.7）。
  提案、撤销、分支、锁定同一机制。
- 备选：直接改状态 + undo 栈（否决：提案/分支要另建机制）；CRDT 为地基
  （否决：多人协作明确不做，CRDT 降为可选合并策略）。
- 复审：多人协作立项时。

## ADR-005 渲染双通道
- 状态：已接受（2026-12-28 零期探针实测确认，见 docs/spike-2026-12-28.md）
- 决策：HyperFrames 与 Remotion 都是计划 AST 的解释器；提案时锁定 runtime 不静默切换，
  理由是同一提案多次渲染结果可比、成本可预估。**一期 HyperFrames 先行**：
  Apache-2.0、30 秒 720p30 样片本机渲染墙钟 68 秒、预览/导出 PSNR >43 dB。
  Remotion 二期补（个人免费，但大组织付费门槛不适合做默认通道）。
- 许可证已查清并登记 docs/04。
- 复审：1080p 实测或 HyperFrames 重大版本变更时。

## ADR-006 开发期零兼容与退出条件
- 状态：已接受
- 决策：含隐性兼容一并禁止（AGENTS 第 1 条），格式变更作废旧数据。
- 退出条件：二期验收通过且 Air 明确宣布进入稳定期后，本 ADR 转已推翻，
  届时另写兼容策略 ADR（版本化格式、迁移工具）。在此之前不许以"快稳定了"为由
  提前写兼容代码。
- 复审：二期验收时。

## ADR-007 许可证
- 状态：**已接受**（Air 于 2026-12-28 确认公开仓 Apache-2.0）
- 决策：全仓 Apache-2.0，LICENSE 全文 copyright 2026 Aircreach
  （与 air-kit 等核心仓一致）。第三方依赖许可证逐项登记 docs/04；
  生成素材的权利状态（如 edge-tts 商用未明示）是素材出处问题，
  不改变代码许可证，靠 caps.rights + 协商过滤拦截商用导出。

## ADR-008 确定性分级
- 状态：已接受。内容见 docs/00.9；Provider 必须声明等级，协商与缓存据此决策。

## ADR-009 依赖 DAG 与总线客户端
- 状态：已接受。内容见 docs/01；CLI/MCP/studio/适配层同为命令总线客户端，
  平台不为任何客户端开后门。

## ADR-010 存储形态
- 状态：已接受（2026-12-28 一期骨架落地并通过回放哈希验收）。
  日志与快照本地文件（追加写 JSONL 日志 + 规范编码快照 + 内容寻址 blob），
  接口在 domain、实现 platform/FileStore 可替换。
- 复审：远程 worker 或多机渲染立项时。

## ADR-011 Studio 技术选型（二期）
- 状态：已接受（二期实现决策）
- 背景：Studio 需要 Storyboard + 提案 diff + 审批；本机 4 核 7.8GiB 无 GPU；
  界面状态不是真相，写经总线、读直达读模型。
- 决策：零前端框架。studio 包内 Node HTTP 服务 + 服务端渲染 HTML +
  少量原生 JS 增强（fetch 工具面）；无构建步骤、无新依赖。
  理由：二期交互以列表/卡片/表单/轮询为主，框架收益抵不过依赖与构建
  复杂度；SSR 使状态呈现可被无头浏览器截图与快照直接验证。
- 备选：React/Vite（否决：二期用不到组件生态，引入构建链与依赖面；
  Timeline 拖拽编辑立项时复审）；Electron（否决：docs/04 已否）。
- 复审：Timeline/Transcript 交互复杂度实测超出原生 JS 可维护范围时。

## ADR-012 许可类别与产出权利分维、runtime 锁定落地
- 状态：已接受（二期实现决策）
- 背景：Remotion 工具许可受限（个人/≤3 人/非营利免费）但产出物权利
  不因此受限；edge-tts 工具免费但产出商用权利未明示。两件事混在一个
  字段会互相误杀。ADR-005 要求提案时锁定 runtime，此前无机制。
- 决策：caps 分两维——rights（产出物权利）与 license.class（工具许可
  类别：permissive / source-available-restricted / copyleft / proprietary），
  请求侧 rightsRequirement / licenseRequirement 分别硬过滤（机制层）。
  runtime 锁定 = 意见层 `runtime.providerId`（提案命令可携带），渲染时
  与显式 providerId 冲突即拒绝、锁定通道不可行即报错，不静默切换；
  未锁定时协商+降级照常并留痕。
- 后果：下游大组织可用 permissive-only 一键排除 Remotion 通道；
  同一提案多次渲染通道固定、结果可比。
- 复审：出现第三类许可约束（如按渲染计费）时。

## ADR-013 成本账本触发条件更新
- 状态：已接受（二期评估）
- 背景：docs/02 原触发=第一个付费 Provider 接入；二期仍无付费 Provider
  （edge-tts 免费配额、Remotion 个人免费、HyperFrames 免费）。
- 决策：触发条件更新为「Studio 成本呈现（区间+来源+超预算警告）或
  第一个付费 Provider 任一成立」。理由：成本区间必须有实测偏差依据，
  否则只能编造；墙钟/配额实际消耗与预估偏差是协商策略与预算判定的
  输入，越晚记历史越缺。二期落地 domain/ledger + store 追加写 +
  cost_report 读；货币维在付费 Provider 接入前恒为 0，如实呈现。
- 复审：第一个付费 Provider 接入时核对货币维口径（币种/最小单位）。

## ADR-014 UI 后置，后端投影/命令/工具面先行
- 状态：已接受（Air 2026-12-28 决定）
- 背景：Air 对现有 Studio 样子不满意，要求 UI 设计放到最后；
  原计划补 Timeline/Transcript 前端视图，转向只做后端业务能力。
- 决策：停止前端视图工作，不改 Studio 呈现、不做截图验收；先补
  domain timeline/text 只读投影（轨道/逐词对齐/选中与 revision 语义）、
  编辑命令集（移动/裁剪/分割/改字/删句/调序，全部经总线走提案、
  部分接受重验、锁定/冲突拒绝）与 bus 读写工具面
  （timeline/transcript 读、edit_propose 写）。前端将来只是投影呈现，
  届时参考优秀开源产品设计重新设计。
- 备选：继续做前端视图（否决：Air 明确后置）；只做投影不做工具面
  （否决：将来前端仍需第二套编辑语义，违反层级沉淀）。
- 复审：后端业务与产品设计定型、前端立项时。

## ADR-015 生成履约机制：请求单挂起、关键帧提案审批、角色意见
- 状态：已接受（三期实现决策）
- 背景：聊天中介型生成没有可调 API，动作必须挂起等外部交付；生成
  结果不可复现（确定性分级 generative）；角色一致性与关键帧先批是
  产品规则，不能靠提示词自觉。
- 决策：履约是 platform 持久化的请求单状态机（domain 纯转移函数：
  requested→fulfilled/rejected/expired/cancelled，终态不可再转移），
  不进意见层（不是项目真相，是生产状态）；交付结果冻结为内容寻址
  素材并登记出处（提示词/参数/种子/成本），幂等交付不重复记账。
  角色/风格参考是意见层实体（`characters`），生成请求自动携带参考
  哈希与模板合成提示词，生成动作缓存键含角色指纹——改角色只失效
  引用它的生成动作。关键帧审批走既有提案机制：已交付关键帧做成
  提案（`keyframes` 意见），审批绑定哈希+审批人+时间、应用后才
  放行视频生成；提示词变化使旧关键帧审批失效（promptHash 不匹配），
  拒绝后改提示词重提。预算判定在发请求单时做：账本实际+预估超
  预算显式拒绝，不静默排队花钱。
- 备选：履约状态进意见层（否决：生产状态污染项目真相、回放哈希
  被墙钟污染）；关键帧审批另造审批表（否决：第二套审批语义）；
  生成动作进渲染动作图同步执行（否决：聊天中介无法同步，假装自动
  违反 docs/08）。
- 后果：真生成由适配层在聊天里履约，平台零生成 API 依赖；换
  Provider 只换注册与协商，项目文件不变。
- 复审：第一个自动 API 生成 Provider 真接入时核对成本/配额口径；
  远程 worker 立项时复审履约与 runner 的关系。

## ADR-016 Provider 统一执行口与架构债清偿（审计 P2-5/P3）
- 状态：已接受（Air 2026-12-28 拍板先还架构债）
- 背景：审计发现代码镜头/TTS 执行口在契约外（cli 私有注册表、
  recipes NarrationPort、Provider.generate 仅生成类），每种 Provider
  一套调用约定；service 上帝模块、cli 内藏 ffmpeg、studio 通道列表
  硬编码、defineProvider/defineCheck 恒等门面无收益。
- 决策：契约唯一执行口 `execute(request)`，请求/产出为判别联合
  （code-scene / narration / generation / visual-scene），能力差异
  只由 caps.mediaKinds + 联合变体表达；契约按履约方式判别——
  automatic-api 必须有 execute，chat-mediated/manual-upload
  禁止有 execute（挂起交付不假装自动，非法状态不可表示）。
  协商/降级/成本/权利门同一管线（negotiate + executeWithFallback
  直接调 execute，不再传 run 回调）。ffmpeg 抽 providers-ffmpeg 包
  （visual-scene Provider + 探针/响度/拼接工具函数），cli 只做
  组合根与命令面。service 按职责拆模块（见 docs/02），
  AirReelService 只剩门面组装。studio 通道列表由注册表数据驱动
  （组合根注入），ui.ts 不硬编码 Provider。恒等门面删除：
  静态 Provider 直接写 ProviderContract 字面量，动态入表仍经
  validateProviderContract 运行时校验（双轨保留、门面不保留）。
- 备选：保留 generate + 各加 renderScene/synthesize 可选口
  （否决：可选口组合爆炸、调用方到处判空）；execute 全可选
  （否决：聊天中介假装自动）。
- 后果：新 Provider = 一个包实现契约 + 组合根注册一行，
  零核心改动由契约测试覆盖全部真实 Provider 证明。
- 复审：出现第五种执行变体（音乐/字幕生成）时核对联合扩展方式。

## ADR-017 漫剧/切片配方：通用沉淀而非配方私有模型
- 状态：已接受（2026-12-28 补配方）
- 背景：漫剧（多角色对白剧）与切片（长视频选段）是审计 P2 排期
  大件；两者都需要现有模型没有的概念：一镜头多句对白共享一次
  生成、说话人标注、导入视频选段裁切与源音频。
- 决策：通用能力下沉、配方只组合。domain 场景新增结构化
  `speaker`（对白标注）与 `sourceClip`（选段起点/源音频或静音/
  重构图焦点，与配音/生成互斥的非法组合投影期拒绝）；
  `generation.groupId` 同组共享一次履约+关键帧审批（组内规格
  一致性校验、请求时长=组总时长）；角色意见可选音色 voice/rate
  且不进角色指纹（改音色不失效画面）。漫剧配方把集/幕/镜头/
  对白剧本解析后摊平为生成配方场景（每句一场景、镜头为生成
  组），复用配音协商/履约状态机/关键帧门/账本，不造第二套。
  切片每条一个 variant（variant.scenes 覆盖结构），源素材内容
  寻址单 blob 共享，改一段只失效该 variant 子图；字幕只认
  外挂 cues 对齐或无字幕模式，ASR 未做不假装。配方工具面经
  platform 注入 RecipePort（platform 不依赖 recipes 包，无环），
  HTTP/MCP 同一份 toolDefs。
- 备选：配方私有场景模型（否决：第二份项目真相）；每条切片一
  项目（否决：素材登记与状态分散，variant 已是多规格派生机制）；
  一镜头一场景多音色拼音频（否决：需新混音原语，句级场景与
  主时钟/字幕/增量粒度天然对齐）。
- 后果：真生成仍聊天履约（awaiting + resume），切片源音频经
  渲染管线 mux 保留并 loudnorm；商用权利门对源素材与配音
  通道同样生效。
- 复审：ASR/高光选段立项时核对字幕来源模型；多集漫剧跨项目
  角色库需求出现时核对 characters 意见的项目间共享。

## ADR-018 长视频业务模型：圣经 / 剧本 IR / 锚点图 / Takes
- 状态：已接受（Air 2026-12-28 拍板写设计并落地后端，docs/10）
- 背景：稍长视频需要脚本、关键帧、场景拆分、运镜、人物复用、
  已有视频接续、续集；此前四配方各写脚本 schema、运镜是自由文本、
  关键帧单张无连续性边、人物复用只在单项目内、无 takes 候选。
- 决策：六件下沉 domain 纯函数（docs/10.3）：系列圣经跨项目版本化
  注册表（条目指纹、失效范围纯函数、项目意见钉版）；剧本 IR
  集→幕→场→镜→节拍统一结构真相（漫剧外部语法即 IR 形、旧形零
  兼容删除，讲解/生成/切片入口转 IR 校验）；ShotSpec 结构化
  景别/机位/运镜 + 方言编译纯函数；锚点图首/尾/中间锚 + 连续性
  边显式建模，跨场景首尾帧 morph 误用解析期拒绝，接续/续集锚点
  来源判别联合；takes 候选集（多履约聚合、选中进时间轴、废片
  全记账、换选失效沿 tail-head 链）；连续性 QA 记录（人工先行、
  视觉 reviewer 接口预留、drift 记账触发重抽）。工具面进 service
  longform 模块，HTTP/MCP 同定义；纯查询大 body 工具走 POST
  query 路由（readOnly 语义不变）。全部是七原语组合，不加新原语。
- 备选：配方各自扩脚本字段（否决：四份结构真相继续漂移）；运镜
  继续自由文本靠提示词模板（否决：换通道重写、不可校验）；圣经
  做成项目意见复制（否决：续集靠复制粘贴必漂移，注册表钉版才是
  复用）；takes 只留选中素材删废片（否决：成本审计与换选都需要）。
- 后果：漫剧脚本形变更（旧脚本作废重写，零兼容）；生成提示词由
  ShotSpec 编译，角色意见模板在漫剧路径置空防二次拼接（负面/
  参考/指纹仍同管线）；纯动作静默镜仍未支持（无配音主时钟，
  解析期明拒）；锚点抽帧与视觉连续性判定未自动化（接口预留）。
- 复审：第一个自动 API 生成 Provider 接入时核对方言编译与锚点
  字段映射；视觉 QA 通道立项时核对 reviewer 口径；下一配方
  立项时评估统一外部脚本语法。

## ADR-019 音乐节拍主时钟：无对白片的时长来源
- 状态：已接受（Air 2026-12-28 批准《东京闪景·夜》舞蹈片进平台，
  docs/10.6）
- 背景：平台镜头时长只由配音主时钟驱动，纯动作/舞蹈镜解析期
  明拒；舞蹈片需要 BPM 网格定镜长 + 音乐轨对齐，且关键帧订单
  逐镜挂起使聊天履约往返次数 = 镜头数。
- 决策：主时钟判别联合（narration|music），music 以 bpm×拍数
  精确换算 tick 并要求帧对齐（domain/music-clock 纯函数）；
  音乐轨是项目意见引用的登记素材（出处/权利同管线、进引用集），
  concat 混音 + loudnorm，换轨只失效 concat+qa；无轨不渲染
  （前置检查拒绝，不出静音片）；轨经 music_track_put 工具面
  后到交付。生成闭环关键帧整批发单后挂起。
- 备选：给舞蹈镜塞假旁白凑主时钟（否决：假装有对白、字幕污染）；
  镜头时长写死秒数浮点（否决：tick 整数铁律、节拍对齐不可验）；
  音乐只在成片后外部贴（否决：出处/响度/QA 脱离平台）。
- 后果：漫剧配方双主时钟；动作节拍在 music 时钟下合法；
  音乐生成仍聊天履约/导入，不假装自动作曲通道。
- 复审：自动音乐 Provider 接入时核对轨交付口径；多轨混音
  （对白+音乐 ducking）立项时核对 gain 模型。

## ADR-020 动作匹配剪辑：姿态锚点对 + 匹配边
- 状态：已接受（Air 2026-12-28 批准《东京闪景·夜》分镜 v3：
  一条动作链、场景瞬间切换动作连贯，docs/10.7）
- 背景：v2 分镜每镜独立姿势，室内→夜巷→路口→塔下硬切跳变；
  社区手法是动作匹配剪辑（上镜出姿态=下镜入姿态、切点在动作
  顶点与节拍顶点、画面位置/方向一致），模型无接缝表达。
- 决策：ShotSpec 增 entryPose/exitPose 姿态锚点对；连续性边
  增 match-action / occlusion-wipe，跨场景合法；cutBeat 绑
  节拍顶点；danceMove 必填标注接缝舞步（转场与舞蹈动作融合，
  非额外特效）；解析期校验成对（poseId/位置/方向一致）、非匹配边
  姿态/cutBeat 拒绝；提示词编译携带姿态与切点；失效沿匹配边
  传播。全部七原语组合，不加新原语。
- 备选：全片统一单场景回避接缝（否决：丢掉瞬间换景的表现力，
  Air 明确要此手法）；姿态只写进 action 自由文本（否决：不可
  校验、相邻镜漂移无从发现）。
- 后果：旧脚本无姿态字段仍合法（cut/same-scene 不变）；匹配边
  脚本必须成对声明，缺一解析期拒绝并指出位置。
- 复审：视觉连续性判定接入时核对姿态对自动比对口径。

## ADR-021 视频生成质感检查表进模型
- 状态：已接受（Air 2026-12-28 指出镜1 魅惑慢舞≠优雅宅舞、
  要求注意视频质感关键点，docs/10.8）
- 背景：质感靠提示词形容词自觉，首版即漂移（缓缓回眸+缓推=
  魅惑）；后续镜头同病风险，且 QA 记录只有总 verdict、无逐项
  判定，漂移项不可定位。
- 决策：domain/quality 检查表十项单一事实源；生成镜必填
  quality 规格（动作词表/表情基调/全身构图/人物占比/光线色温/
  负面词），非生成镜禁止；编译自动注入正负面词；连续性 QA
  记录必填 qualityItems 逐项 verdict，任一 drift/fail 触发重抽。
  零兼容：旧脚本/旧 QA 记录无 quality 直接作废重建。
- 备选：提示词模板里加一段通用质感词（否决：不可校验、每镜
  漂移、QA 无逐项口径）；只写文档检查表靠人执行（否决：正是
  本次失败模式）。
- 后果：所有生成镜脚本必须补 quality；配方入口（ir-entry）
  显式给默认质感规格；东京闪景动作改轻盈弹跳宅舞+手势舞。
- 复审：视觉 QA 通道接入时核对逐项自动判定口径。

## ADR-022 优雅含蓄基调与提裙舞步词表
- 状态：已接受（Air 2026-12-28 提供参考视频逐帧研究
  examples/tokyo-flash-night/movement-study.md；批准 36 秒
  6 镜 3 场景改版）
- 背景：东京闪景真动作是提裙左右晃步的大小姐舞，不是弹跳
  宅舞/手势舞；ADR-021 的 elegant-bright（直视镜头自然微笑）
  与低头浅笑偶抬眼的含蓄基调不符，且负面词未禁弹跳/手势舞。
- 决策：tone 枚举 elegant-bright 零兼容改名 elegant-demure
  （优雅含蓄：低头浅笑、眼神按拍调度偶抬眼），负面词增
  弹跳/手势舞/直臂僵硬/抓团裙布/提裙不等高/平掌落地/锁膝；
  旧值解析期拒绝，不留别名。
- 后果：东京闪景圣经升 v4、脚本改 6 镜提裙动作链；引用旧
  tone 的脚本/测试同步改名。

## ADR-023 动作节拍表 + 动态质检（批次①）
- 状态：已接受（Air 2026-12-28 批准 docs/11 全做；本 ADR 落
  11.1 动作节拍表 + 11.2 动态质检，11.3–11.6 后续批次）
- 背景：《东京闪景·夜》36 秒版生成像「提裙小心走路」不像舞蹈。
  审计（docs/11.0）：Beat.action 自由文本无拍位/重音/停顿，
  quality.movement 单动作摊满 10 拍只能匀速慢动作；quality
  十项全静态查不出「像走路」；850‰ 人物太满；elegant-demure
  负面词禁弹跳/手势舞后正面只剩走路；SPEED_ZH slow=缓慢
  推波助澜。骨架（意见层/圣经/IR/锚点/音乐时钟/takes）不推翻。
- 决策：零兼容改到底——
  1. Beat.action 自由文本删除，升结构化 ActionCue{atBeat,
     beats,name,accent:accent|flow|hold,body:(feet|skirt|arms|
     shoulders|head|gaze)[],direction,description}（定义在
     domain/quality 避免与 script-ir 循环依赖）。主时钟 clock
     进 ScriptIr（缺省 narration）；music 时 cues 升序不重叠、
     不超 beatsPerShot，舞蹈镜（music+generation）≥2 cue、
     ≥1 accent、body 并集含 feet 外至少一项，解析期拒绝；
     narration 放宽升序不重叠（atBeat 顺序位）。
  2. quality.movement/MovementSpec/SPEED_ZH 删除并入 cues；
     speed 改 tempo:crisp|flowing|held 节奏语义；
     qualityPromptText(quality,cues) 编译 cues 序列+节奏词
     （on the beat / accent and hold）+上身参与+衣摆物理，
     删 slow=缓慢。
  3. cutBeat 对齐 accent cue：match-action/occlusion-wipe 入点
     cue（atBeat=0）须 accent；music 时 cutBeat.beat 须等于
     镜序×beatsPerShot 入点全局拍序。
  4. QUALITY_ITEMS 增动态五项 action-density/beat-accent/
     upper-body/cloth-physics/anchor-pose-keyframe（kind 派生
     单一事实源）；continuity QA 生成镜须覆盖全部动态项、
     缺项拒绝（查不到本镜按生成镜口径）；关键帧镜编译注入
     动作顶点帧、负面禁静态摆拍。
  5. 景别：舞蹈全身镜 subjectHeightPermille 推荐 600–700，
     警告带 <500 或 >800 编译 warnings + QA 标注，不硬拒
     （Air 定：警告不硬拒，特写镜合法）。
  6. elegant-demure 负面词瘦身：删弹跳/跳跃/手势舞禁活力词，
     保留魅惑/扭胯/慢动作抒情等真雷区；活力由 cues 正面定义。
  7. 全仓调用方同步：四配方（生成配方场景增 actionCues 作者
     面、music 生成场景经 IR 入口复验舞蹈镜校验；漫剧时钟
     并入 script.clock）、examples 重写（东京闪景 36 秒 6 镜
     3 场景 cues 带重音上身参与、650‰、圣经升 v5、evidence
     重生成）、测试为新行为背书。批次②字段（verificationShotId
     等）不预留。
- 备选：提示词里手写节拍表文本（否决：不可校验、漂移无从
  发现，正是本次失败模式）；景别警告带硬拒（否决：特写镜
  合法，Air 定警告标注）；tempo 放 cue 级（否决：accent 已
  表达单点节奏，tempo 是整镜语义）；clock 留在配方层校验
  （否决：舞蹈镜判定需 clock+visual 同处解析期，IR 是单一
  结构真相）。
- 后果：旧脚本（action 文本/quality.movement）解析期明拒并
  给出路；music 生成镜无 cues 不再能蒙混过关；QA 只查静态
  项交差被拒。东京闪景按新模型重编待重跑验证（批次②流程）。
- 复审：批次②验证镜/多候选落地后，用东京闪景重跑结果核对
  cues 密度下限（≥2）与景别推荐带是否需收紧。

## ADR-024 验证镜先行 + 多候选 takes 挑片流程（批次②）
- 状态：已接受（Air 2026-12-28 批准 docs/11 全做；本 ADR
  落 11.3）
- 背景：takes 模型与工具在，但生成闭环单抽交付、首条自动
  选中（recordTake `selectedTakeId ?? take.id`），无验证镜
  先行与挑片门；社区成品率约 1/4（docs/10.2），单抽必垮，
  整批齐发则整批陪葬。
- 决策：零兼容——
  1. ScriptIr 增 verificationShotId（music/舞蹈必填、其余
     可选，须存在且为 generation 镜）与 takesPerShot
     （默认 3，1–10）；生成/漫剧脚本顶层同名字段进 IR，
     项目意见 scriptIr+generationPlan 落盘供 resume/渲染门。
  2. 闭环顺序：整批关键帧成对审批 → 只发验证镜 visual
     多候选 → QA 动态项全过+挑片才放行其余镜（service
     冲突拒绝非验证镜 visual，配方 awaiting-verification）
     → 逐镜多候选 QA+挑片（awaiting-selection）→ 回填渲染。
  3. visual 单 candidateIndex 区分候选；交付自动
     recordTake（成本已在交付账本不重复记）；首条自动选中
     删除，selectedTakeId 初始 null，未挑片渲染硬门拒绝。
  4. take_select 前须有该 take 的 QA 记录（takeId 绑定、
     动态项覆盖）；动态项未全 pass 允许带警告选，reviewer+
     理由落 TakeSet.selection{warning}，不假装合格。
  5. 预算门按计划量预留（visual=takesPerShot、关键帧=双
     单），超预算发单前报计划量拒绝，不静默降候选数。
- 备选：验证镜只写 skill SOP（否决：流程没人管正是翻车
  原因，须状态机执法）；takesPerShot 只对 music 强制多候选
  （否决：单抽问题与题材无关，默认 3 全生成镜适用，脚本可
  声明 1 显式单抽）；全 fail 禁选（否决：配额现实下带警告
  选+留痕优于卡死，Air 可见警告）。
- 后果：生成配方不再单抽直达 completed，须外部 QA+挑片
  后 resume；旧项目/旧 takeSet 形作废重建。东京闪景脚本补
  verificationShotId=shot2、takesPerShot=3。
- 复审：东京闪景验证镜重跑后核对默认 3 候选与配额节奏。

## ADR-025 首尾双锚帧生成（批次③）
- 状态：已接受（Air 2026-12-28 批准 docs/11 全做；本 ADR
  落 11.4）
- 背景：锚点图有首/尾锚与姿态对，生成侧只有单张关键帧；
  静态摆拍关键帧使模型从静帧出发倾向慢动作；通道首尾帧
  能力无声明，降级无从明示。
- 决策：零兼容——
  1. 关键帧每镜双单（anchorRole=first-frame|last-frame）：
     首=entryPose/首 cue 顶点、尾=exitPose/末 cue 顶点，
     提示词带动势+运动模糊感，负面禁静态摆拍词；成对提案
     审批（keyframe_propose 双单 id），意见
     keyframes[shot]={first,last}，场景 keyframeAsset/
     lastKeyframeAsset 双锚，单张旧形删除。
  2. visual 订单 anchors{first,last} +
     referenceAssets[{hash,role}] 角色哈希；provider caps
     必填 firstLastFrame:boolean（类型+注册表运行时校验，
     全部 provider 显式声明，渲染/TTS 为 false）。
  3. 不支持首尾帧降级首帧参考+尾姿态提示词，订单
     anchorMode=first-only-degraded+degradationNote 明示；
     聊天中介能力未声明两锚下发、回报须声明
     firstLastFrameUsed。同镜首尾非转场，跨场景 morph
     拒绝口径不变。
- 备选：caps 缺省 false（否决：缺省掩盖决策，docs/03 禁
  默认；必填显式声明）；不支持直接拒单（否决：降级可用且
  明示优于整批卡死）；尾锚只进提示词不发单（否决：尾姿态
  须图锚定才可审批核对）。
- 后果：关键帧成本翻倍进预算预留；全部 provider/测试
  caps 补字段；旧 keyframes 意见形作废。
- 复审：首个真实首尾帧通道接入时核对 anchorMode 语义。

## ADR-026 适配层结构化订单/回报/QA 协议（批次④）
- 状态：已接受（Air 2026-12-28 批准 docs/11 全做；本 ADR
  落 11.5）
- 背景：工具面已结构化，但订单内容只有提示词文本，履约方
  凭记忆复述 cues/锚/quality，漂移无从校验；回报实际用词
  与生成参数无结构化口径（params 工具面未暴露）。
- 决策：只结构化骨架——订单下发 cues 节拍表/quality 规格/
  首尾锚哈希/预算快照/幂等键/baseRevision/candidateIndex/
  anchorRole/verification/anchorMode；回报结构化
  actualPrompt（进 provenance，订单哈希留痕）/成本向量/
  params 生成参数/firstLastFrameUsed；QA 逐项 verdict
  一致性校验补齐（总判定与逐项矛盾拒绝、takeId 绑定）。
  自由文本只留提示词润色与 note。协议是平台工具面一部分，
  任何消费者同面，平台不出现适配层专属工具/自然语言解析。
- 备选：全结构化含提示词模板枚举（否决：模型方言/审美
  不可枚举，适配层变厚）；维持自由文本订单（否决：漂移
  不可校验，正是本次失败模式）。
- 后果：GenerationRequest/Delivery 落盘形零兼容变更，旧
  履约单作废；fulfillment_deliver 工具增 actualPrompt/
  params/note/firstLastFrameUsed 字段。
- 复审：专用 skill（11.6）落地时核对协议版本绑定口径。

## ADR-027 音乐先行 beat map（批次②补充）
- 状态：已接受（Air 2026-12-28 补充：节拍表从音乐轨分析
  派生，cue 对齐乐句与重音而非均匀网格）
- 背景：批次① cues 绑均匀节拍网格，舞蹈点与音乐乐句/重音/
  呼吸无关，编舞贴合音乐靠自觉；东京闪景每镜 4–5 cue 塞满
  无呼吸。
- 决策：BeatMap{bpm,phrases[{startBeat,beats,accentBeats,
  breathBeats}]} 进 clock 与 musicTrack（全局时间轴拍坐标，
  bpm 与主时钟一致、乐句升序不重叠、重音/呼吸拍在乐句内）。
  解析期校验：accent cue 入拍∈重音拍、hold cue 入拍∈呼吸
  拍、cue 整段落同一乐句（跨乐句须 cue.crossPhrase 显式
  声明且声明须真实）。无 beatMap 回退均匀网格并标注
  （script_validate beatMap 状态 + 订单 beatMap:null）。
  music_track_put 带 beatMap 时校验与脚本 cues 对齐。
  东京闪景 cues 重编：3×20 拍乐句、每镜 accent+hold 两个
  动作点、tempo 呼吸感。
- 备选：beatMap 只挂音乐轨（否决：脚本解析期无轨可验，
  编舞先行需要脚本侧声明）；跨乐句硬拒无声明口（否决：
  长动作跨句合法，显式声明保留表达力）；平台做 onset
  分析（否决：分析是适配层/外部工具职责，平台只验对齐）。
- 后果：ActionCue 增 crossPhrase 可选字段；旧 music 脚本
  无 beatMap 仍可解析但被标注回退；东京闪景 evidence 重生。
- 复审：真实音乐轨分析接入时核对乐句/呼吸拍标注口径。

## ADR-028 产品级专用 skill（批次⑤）
- 状态：已接受（Air 2026-12-28 批准 docs/11 全做；本 ADR
  落 11.6，skill 存 custom-skills 为拍板项③结论）
- 背景：docs/08 预留 skill（SOP）为适配层组成第一项但一直
  没写；东京闪景翻车一半是流程没人管（没验证镜、整批
  齐发、单抽交付、QA 只查静态）。批次①–④机制已落地，
  手册最后写，避免写空气。
- 决策：专用 skill `airreel-production` v1.0.0 存适配层侧
  `~/workspace/custom-skills/airreel-production/`（SKILL.md +
  skill.yaml），不进平台仓；版本头绑定平台 v0.1.0 与
  ADR-023–028，开工核对版本/实际工具面，漂移先报错。
  内容：调研先行（参考片逐帧拆动作/权利边界）→音乐先行
  （beatMap 乐句重音呼吸、每镜 2 动作点 accent 后 hold、
  tempo held）→脚本（动作链先于时长/verificationShotId/
  takesPerShot/景别 650‰）→双锚关键帧顶点帧审批→验证镜
  先行（动态 QA 全过才整批）→多候选分批（配额节奏/抽帧
  联系表/不合格不交付）→挑片（QA 齐全才 select）→音乐
  渲染成片自检→翻车复盘回写（版本绑定/词表/检查项更新
  流程）；含提示词词表、结构化订单/回报/QA 协议用法与
  东京闪景复盘（优雅≠慢/纯文字编舞最弱/单抽必垮）。
- 备选：skill 进平台仓 adapter 目录（否决：SOP 是适配层
  知识，进仓污染薄判据且平台测试会被 SOP 绑架）；不写
  skill 靠聊天自觉（否决：正是本次失败模式）。
- 后果：平台代码零改动、测试不受 skill 影响（薄判据）；
  东京闪景 store 按新模型重建项目层、圣经 v5 登记、音乐
  轨带 beatMap 交付、验证镜 shot2 双锚关键帧单挂起待
  履约/审批（不代批）。
- 复审：首部按新 SOP 跑完的片子收尾时核对词表与检查项，
  复盘回写 skill 并升版。


## ADR-029 生成单元拆分 + 锚帧语义修正
- 状态：已接受（Air 2026-12-28：先优化后台再生成；首帧做
  开头姿势、踮脚磕响指再摇晃裙摆一堆太复杂，拆解多个）
- 背景：验证镜尾锚摆幅顶点帧裙摆夸张；五动作塞一段生成
  模型只执行前段。均匀镜长假定也挡住 3 秒开头段。
- 决策：①复杂度上限进解析：generation 镜 cue>3 或 accent>2
  拒绝并提示拆生成组；cue=3 编译警告。②生成组段
  segment{groupId,index}+durationBeats（1..beatsPerShot）+
  continuity=segment-seam，缝合校验同场景同构图/锚帧链/
  cutBeat 累计入拍/接缝顶点切/danceMove。③全局拍坐标改
  累计入拍 shotStartBeats，beatMap/cutBeat/配方镜长同步。
  ④锚语义：首锚=开头姿势/动势、尾锚=hold 落点（非摆幅
  顶点），动态项 motion-apex-keyframe 改名
  anchor-pose-keyframe，订单/编译提示词同步。⑤东京闪景
  验证段拆 shot2a 5 拍开头+shot2b 晃步，全片 65 拍 39 秒，
  beatMap 重排，verificationShotId=shot2a。
- 备选：只警告不拒绝（否决：警告会被整批齐发淹没，解析
  拒绝才逼拆分）；段长用 targetDurationTicks（否决：音乐
  网格下拍是真相源，tick 是派生）。
- 后果：旧脚本含 motion-apex-keyframe QA 记录/均匀拍坐标
  假设零兼容作废，store 重建；skill SOP 同步拆分规则。
- 复审：段缝合真片接缝观感与 cue 上限 3 是否合适。

## ADR-030 docs/12 现在做四件：救场/参考图组/失败策略/seed
- 状态：已接受（Air 2026-12-28：全部一起弄）
- 决策：①剪辑救场算子 domain/mechanisms TimeRemap 分段线性
  tick→tick（斜率 500–2000‰ 界）、handleBefore/AfterTicks
  （订单默认前后 0.5 秒）、interpolate none|minterpolate；
  ShotSpec.rescue→场景意见 timeRemap→计划载荷→ffmpeg
  setpts+minterpolate，预览即导出。②参考图组一等公民：
  圣经/角色 referenceAssets 零兼容改 referenceSet[{hash,
  role,angle?,primary}]，非空恰一主图、组指纹进条目指纹；
  caps.maxReferenceImages 订单主图优先选子集超限降级明示。
  ③失败分类 FailureClass 判别联合（transport/quota/policy/
  quality 带 failedItems/continuity/unknown）+可注入重试
  策略表（退避/等配额/改词/救场/上报，超限上报人）；
  拒绝记录带 failure 分类。④seed 复现声明 caps.seedControl
  none|declared|enforced 进订单，回报 actualSeed 有则记
  无则 null，不承诺跨通道复现。
- 后果：旧 referenceAssets/旧履约单/旧 caps 零兼容作废；
  聊天中介 seedControl=none 如实标注。
- 复审：救场真片观感、参考子集降级是否够用。

## ADR-031 串行生成队列 + 有理拍长
- 状态：已接受（Air 2026-12-28：生成不能一次多个，适配层做队列一次一个；转场生硬不如单场景；音乐按原曲 tempo）
- 决策：①聊天中介履约单入串行队列：请求单带 queueAttempts/
  queueNextAttemptAtMs/queueClaimedBy/queueClaimedAtMs/
  queueLastFailure（非聊天中介恒 0/null，旧单零兼容作废）。
  队列状态由单字段派生不另落盘（generationQueue FIFO 队头
  阻塞）；工具面 generation_queue（状态可见：位置/in-flight/
  退避等待/失败次数）、generation_claim_next（领取队头，
  已有 in-flight 或队头退避中冲突拒绝，空队 claimed=null）、
  generation_report_failure（503 transport/quota 指数退避
  5s×2^attempts 回队头重试，超 maxAttempts=3 或 policy/
  quality/continuity/unknown 转 rejected 上报人）。适配层
  协议：claim→生成一个→deliver 或 report_failure，未领取
  不得生成。②有理拍长：真实 BPM 任意（原曲 98），拍长
  7200000/bpm 有理数，单拍/累计拍位量化到 tick，镜长量化
  到帧网格（误差≤半帧）；删除「BPM 须整除 tick」拒绝——
  旧口径逼人改 tempo 凑网格，与音乐先行相悖。
- 后果：东京闪景脚本改单场景室内一镜到底（segment-seam
  同场景缝合、无跨场景转场）、98 BPM 4/4 乐句 beatMap
  （只借 tempo/乐句结构，不复制原曲旋律音频）。
- 复审：队列领取超时回收（claimed 长时间无回报）触发再做。

## ADR-032 通用标注/参考输入/接缝签名/并发能力
- 状态：已接受（Air 2026-12-28：注意抽象、好好设计）
- 决策：①ProviderCaps.maxConcurrency 必填，队列按能力领取（聊天中介=1，自动通道可声明更高），不写死串行。②参考输入角色 pose/motion 与 character/scene 同级进圣经 referenceSet 与订单 referenceAssets，姿势/动作参考一等公民。③匹配接缝成对 entryFrame/exitFrame 签名（位置/尺度/色温/运动相位）容差校验，poseId 文字对齐不再 sufficient。④音频分析纯函数 analyzeAudioBeatMap（包络 onset 自相关估 BPM、强弱拍分重音/呼吸、16 拍乐句），beatMap 是分析产物非手填网格。⑤skill v2 七道门。
- 后果：旧 caps/旧匹配边脚本零兼容作废，须补 maxConcurrency 与接缝签名。
