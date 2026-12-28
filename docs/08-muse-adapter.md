# 08 Muse 薄适配层

定位：平台的第一个消费者，不是平台的一部分。
"薄"的可测判据：删掉适配层平台测试全绿；适配层不含平台模型定义；
平台代码不出现 Muse 字样。三条全过才叫薄，CI 检查。

## 组成
1. **Skill（SOP）**：阶段顺序、审批门、QA 必查项、交付格式。知识在 skill，不在平台。
   skill 与平台版本绑定声明，漂移时适配层先报错不静默跑。
   已落地（ADR-028）：`airreel-production` v1.0.0 绑定平台
   v0.1.0，存适配层侧 `~/workspace/custom-skills/airreel-production/`，
   不进平台仓；调研/音乐先行、双锚审批、验证镜、多候选挑片、
   词表与复盘回写均在 skill，平台代码不出现 SOP。
2. **MCP 语义工具**（与 HTTP 共用 platform/tools.ts 同一份定义，
   工具名以实际为准）：写：`create_project` / `propose` / `edit_propose` /
   `approve` / `apply` / `reject` / `render` / `cancel` /
   `generation_request` / `fulfillment_deliver` / `fulfillment_reject` /
   `fulfillment_cancel` / `keyframe_propose` / `comic_drama_recipe` /
   `clip_recipe` / `generation_resume`（配方经组合根注入的
   RecipePort 执行，脚本文件引用限制在 store 根内；漫剧生成仍
   聊天履约挂起 awaiting，外部交付+审批后 generation_resume
   继续）；读：`status` / `preview` /
   `timeline` / `transcript` / `fulfillments` / `qa` / `cost_report` /
   `proposal_diff`。`publish` 不是现有工具：发布流水线未做（预留，
   触发=第一次真实发布，docs/02），适配层不许假装可发布。
   每个写工具带幂等键 + 前置 revision，重复调用不重复花钱。
   底层全部翻译成平台命令与动作，平台不为 Muse 开后门。
3. **原生生成 = 聊天中介型 Provider**：Provider 契约含履约方式维度
   （自动 API / 聊天中介 / 人工上传）。Muse 的图片/视频/TTS 生成不是平台可调 API，
   动作挂起等聊天交付，含超时与取消语义；协商器据此排队或降级，不假装自动。
   平台侧机制已落地（三期）：`generation_request` 发请求单（提示词/
   时长 tick/画幅/参考素材哈希/种子尽力而为）、`fulfillments` 列待履约、
   `fulfillment_deliver` 回填（结果冻结为内容寻址素材，出处含提示词/
   参数/成本，幂等交付不重复记账）、`fulfillment_reject/cancel`；
   关键帧先批：每镜首尾双锚关键帧交付后 `keyframe_propose`
   双单成对做成提案，审批绑定哈希+审批人+时间并应用后才
   放行视频生成请求；验证镜 visual 先行、QA 动态项全过才
   放行整批（docs/10.9）。适配层只做聊天里生成与回填，
   不含平台模型定义。
4. **上下文注入**：品牌、记忆、调研以意见层注入，可查可撤；
   注入层打隐私标记，项目导出默认剥离，剥离动作进日志。
5. **聊天审批**：审批记录绑定提案哈希 + 审批人 + 时间，哈希对不上审批无效；
   结果写回命令日志，UI 与聊天状态一致。

## 成本是多维向量
货币 / 生成配额 / 墙钟三维分开记，策略对象负责折算，平台不预设汇率。

## Muse 的特殊约束（适配层消化，不污染平台）
- 不能播放视频 → QA 返回抽帧联系表（`.contact.jpg`）与转写，
  `preview`/`transcript`/`qa` 读工具是一等公民。
- 生成配额有限 → 成本向量如实声明，协商自动降级或排队。
- 无 GPU、CPU 有限 → 渲染走动作图调度（service 并发上限 2 排队）；
  远程 worker 未做，需要时先立项（docs/05）。

## 结构化订单/回报/QA 协议（ADR-026，docs/11.5）

只结构化订单与回报的骨架，创意内容保持自由文本。任何消费者
（人/其它 Agent/自动 API）同面使用，平台不为适配层开专属
工具、不解析聊天自然语言：

| 层 | 结构化 | 自由文本 |
|---|---|---|
| 订单（平台→履约方，`generation_request`/`fulfillments` 返回） | 订单 id、sceneId/shotId、stage、candidateIndex、anchorRole、verification、cues 节拍表、quality 规格、anchors 首尾锚哈希、referenceAssets 角色哈希、预算快照、estimate、幂等键、baseRevision、anchorMode/degradationNote | 编译后提示词/负面词全文（可润色，须回报实际用词） |
| 回报（履约方→平台，`fulfillment_deliver`） | fulfillmentId、素材字节/哈希、actualPrompt 实际提示词、成本向量 cost*、生成参数 params（`key=value` 数组）、firstLastFrameUsed、license/rights/deliveredBy | note 创作说明/自检叙述（进交付记录，不进模型判定） |
| QA 判定（`continuity_record`/`take_select`） | shotId、takeId、qualityItems 逐项 verdict、reviewer、frameAsset/referenceAsset 哈希；带警告选的 reviewer+warningReason | note 自由文本说明理由 |

校验口径：生成镜 QA qualityItems 须覆盖动态五项；总判定与
逐项 verdict 矛盾拒绝；take_select 无该 take 的 QA 记录
拒绝，动态项未全 pass 须带警告（reviewer+理由）；
聊天中介首尾锚订单回报缺 firstLastFrameUsed 拒绝。
协议随工具面版本演进，skill 声明绑定版本、漂移先报错。
