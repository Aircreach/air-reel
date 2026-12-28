# 三期生成闭环后端验收（2026-12-28）

范围（UI 后置 ADR-014，前端零改动）：聊天中介型 Provider 履约机制、
角色一致性、关键帧先批、生成混排配方、生成成本账本。真生成由适配层
在聊天里履约；本期验收用假 Provider/假驱动 + 程序生成占位素材交付，
不调用任何生成 API、不注册账号。

## 补了什么

- **domain/generation**（零 IO 无状态机副作用）：生成请求单（提示词/
  负面约束/时长 tick/画幅/参考素材哈希/角色指纹/种子尽力而为/预估
  成本/过期时刻）、履约状态机判别联合
  requested→fulfilled/rejected/expired/cancelled（终态不可再转移、
  幂等交付同键同素材返回原记录、过期交付拒绝）、角色意见投影
  （`characters`：参考素材/提示词模板/负面约束）与合成提示词、
  生成动作缓存键（改角色只失效引用它的场景）、关键帧门判定
  （未批/提示词变化旧审批失效均冲突拒绝并给出路）。
- **engine 契约**：`generate` 执行口仅 automatic-api 生成 Provider
  实现，聊天中介/人工上传缺省即挂起交付；协商新增履约方式过滤；
  动态契约校验拒绝非生成类 Provider 声明生成口。双假 Provider
  （聊天中介 + 自动 API）契约测试证明零核心改动与协商降级留痕。
- **platform 履约**：`fulfillments.json` 持久化（读回逐条校验）、
  懒过期扫；service 工具面新增 `fulfillments` 读、
  `generation_request`（协商+健康降级/关键帧门/预算门：账本实际+
  待履约预估+本单超预算显式拒绝/同单去重）、`fulfillment_deliver`
  （字节或已登记素材回填，冻结内容寻址+出处含提示词/参数/成本，
  幂等不重复记账）、`fulfillment_reject/cancel`、`keyframe_propose`
  （已交付关键帧做成提案）；审批记录绑定哈希+审批人+时间
  （`approve` 新增 approver/approvedAtMs，旧客户端可选）。HTTP/MCP
  同一工具定义。生成账本 `generation-keyframe/generation-visual`，
  配额维记图片张数/视频段数。
- **recipes/generated**：脚本→配音主时钟→分镜+角色意见→关键帧
  请求→履约→关键帧提案审批→生成+代码混排回填→多规格→QA。
  聊天中介无驱动注入返回 `awaiting-fulfillment`，外部交付/审批后
  `continueGeneratedRecipe` resume（已完成阶段凭状态跳过、请求单
  复用）；自动 API 通道直达。CLI 新增 `gen-recipe` / `gen-resume`
  （组合根不注册真生成 Provider，脚本指定 providerId 按聊天中介挂起，
  指定值存 config 意见供 resume 读回）。

## 实测证据

- 工程门：边界执法/typecheck/build 全过；测试 **74 全绿**（64 + 新增
  10：状态机/角色失效范围/关键帧门、双假 Provider 契约与降级、
  服务全链路与预算门、配方假驱动端到端/awaiting-resume/自动直达）。
- 真实端到端（`examples/generated/script.json`，证据
  `examples/generated/evidence.json`）：真 edge-tts 配音主时钟 →
  gen-recipe 挂起关键帧单 → 占位素材交付 → 提案审批（air）→
  resume 挂起 visual 单（携带关键帧参考）→ 交付 → scene-3 图片单
  → 交付 → resume 混排回填 + base/vertical 双规格渲染 **QA 均 5/5**
  （时长差 0 tick、-14.44 LUFS、出处 6/6）；账本 25 条含
  generation-keyframe/visual 配额维；改 scene-3 字幕增量只重跑
  `render:scene-3, concat, qa`；回放哈希相等（revision 7）。
- 实测修复一坑：竖屏 variant 混排 visual 镜头 SAR 不一致致 concat
  失败，ffmpeg 视觉滤镜补 `setsar=1`。

## 仍存边界（如实）

- 真生成未跑：交付素材为 ffmpeg 程序生成占位，非模型生成；聊天中介
  真履约待适配层在聊天里生成后回填。自动 API 生成 Provider 未接
  （需账号/Key），只有假 Provider 契约证明。
- 前端未做、Studio 样子未改（ADR-014）；关键帧审批在 Studio 无呈现，
  走工具面/聊天。
- 履约单无并发锁（单进程假设同现有 store）；交付字节 base64 经工具面，
  大视频文件宜用已登记素材哈希交付。
- 分割/改配音后重配音未自动化；Studio/HTTP 无鉴权默认 127.0.0.1；
  edge-tts 商用权利未明示；插件同进程非真沙箱；零兼容仍生效。
