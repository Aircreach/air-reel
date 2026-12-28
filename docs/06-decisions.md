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
