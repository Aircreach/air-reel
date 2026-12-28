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
- `asset`：内容寻址模型、出处/许可/成本记录。禁止：路径作为身份、引用解析 IO。
投影（只读，无状态）：
- `timeline`：轨/片段/转场/标记的读投影，编辑生成命令。禁止：第二份时间轴真相。
- `text`：文稿/字幕/词级时间戳投影，与时间轴互为投影。禁止：字幕样式进模型（样式是意见）。

## L2 engine（A/B 级）
- `compose`：F(t, canvas, seed) 求值、场景图、确定性保证。禁止：墙钟/未播种随机。
- `plan`：项目→动作图、缓存键；增量子图用 L0 graph 算法。禁止：执行动作、自写失效传播。
- `negotiate`：Provider caps 协商与可行性过滤（机制），含权利状态过滤
  （caps.rights × 请求 rightsRequirement：商用导出可硬过滤未明示通道）。
  评分选择是可注入策略对象，不进引擎。禁止：硬编码某个 Provider、把策略写死。
- `qa`：检查定义、判定逻辑、结论数据模型（含 LUFS 集成响度/真峰值判定，
  目标值进计划载荷）。执行（抽帧/测响度等 IO）在 L3 动作。
  禁止：QA 结论只进日志不进数据。

## L3 platform（B 级）
- `store`：blob/日志/快照存储后端与素材引用解析。禁止：业务规则进存储层。
- `runner`：动作调度、并发、取消、资源配额、远程 worker 协议。禁止：绕过动作图直跑。
- `host`：插件加载、能力发放与回收、沙箱。禁止：环境权限（ambient authority）。
- `bus`：命令总线（提案/审批/应用/部分接受）。部分接受以命令为粒度：
  接受子集重基后落日志，剩余自动重验，冲突标记 invalidated 不静默合并。
- `service`：总线之上的工具面（status/preview/qa/cost 读；
  create/propose/approve/apply/render/cancel 写）。写工具一律带幂等键 +
  前置 revision；渲染经注入的 RenderPort 执行（平台不认识具体 Provider），
  任务登记可取消。禁止：某个客户端有独占功能。
- `tools`：工具定义单一事实源（名称/JSON Schema/运行时解析/执行），
  HTTP 面与 MCP 面共用同一份定义，禁止两面各写一份。
- `http` / `mcp`：总线工具面的两个传输面。MCP 为手写 stdio JSON-RPC
  （initialize/tools/list/tools/call），不引 SDK；跨边界输入运行时校验。

## L4 studio（B 级）
三视图 + Inspector + 提案 diff + 审批。写经总线，读可直达 domain 读模型。
禁止：界面状态成为真相。

## providers-*（B 级，插件环，各自独立包）
hyperframes / remotion / ffmpeg / tts-* / gen-* / stock-*。
已落地：providers-hyperframes（代码镜头）、providers-edge-tts（配音，
caps.rights=commercial-unconfirmed 显式声明，商用协商可过滤）。
统一契约（唯一接入面）：caps（含权利状态 rights）、能力需求、成本向量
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
- `ledger` 成本账本：触发=第一个付费 Provider 接入。
- `color` 色彩管理：触发=第一个 HDR/广色域交付需求；先定色域是 canvas 参数还是意见。
- `mix` 音频混音模型：触发=闪避/响度目标进入配方。
- `publish` 发布：触发=第一次真实发布；含平台规格与 AI 标识校验。
