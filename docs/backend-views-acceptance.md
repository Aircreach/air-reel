# Timeline/Transcript 后端地基验收（2026-12-28）

范围（Air 决定 UI 后置，ADR-014）：只做后端业务能力，不改 Studio
呈现、不做截图验收。前端将来只是投影的呈现。

## 补了什么

- **domain 投影**（`packages/domain/src/projection.ts`，零 IO 无状态）：
  Timeline 三轨（画面/配音/字幕）tick 布局、意见来源层与锁定状态；
  Transcript 逐句对齐，词级边界随场景意见保存（`narrationWords`），
  无词界或配音失效降级句级并标注；`resolveSelection` 共享选中/
  播放头/revision 语义（投影参数不进状态）。
- **编辑命令集**：判别联合意图 move/trim/split/delete/edit-subtitle/
  edit-narration，`generateEditProposal` 纯函数每意图一命令生成提案；
  改配音文本标记 `narrationStale` 待重配音并移除词界；分割两段同标记
  并去掉旧音频，分割点落词内拒绝；裁剪侵入词界拒绝；锁定 scope
  被他人锁定时冲突拒绝并给出路。部分接受/重验/失效沿用总线机制。
- **总线工具面**：读工具 `timeline`/`transcript`（可带 variant/sceneId/
  playheadTick），写工具 `edit_propose`（幂等键 + 前置 revision）；
  HTTP 路由与 MCP 面共用同一工具定义。配方把配音 Provider 的词界
  实数据写入场景意见（越界整组省略、降级句级，不伪造对齐）。

## 实测证据

- 工程门：lint（边界执法）/typecheck/build 全过；测试 **64 个全绿**
  （二期 59 + 新增 5：三投影一致性、命令生成与部分接受、锁定拒绝、
  分割与选中语义、工具面读写）。
- 真实端到端（`examples/views/script.json`，edge-tts 真合成词界落盘）：
  HTTP `timeline` 三轨与选中 scene-2/playhead 676000 tick；
  `transcript` 词级对齐（首词「三个」12000–52500 tick）；
  `edit_propose` 两条意图（改 scene-3 字幕 + 裁剪）→ 审批 → 部分接受
  第一条，剩余 `partially-applied` 重验保留，revision 2→3；
  渲染 QA 5/5 全过，增量 executed=`render:scene-3, concat, qa`、
  cached=`render:scene-1, render:scene-2`。证据
  `examples/views/evidence.json`，媒体与 store 在 `.air-reel-views/`
  （gitignore）。日志回放哈希相等（见验收记录）。

## 仍存边界（如实）

- 前端三视图未做（UI 后置，ADR-014）；Studio 仍只有 Storyboard，
  样子未改。吸附/关键帧/转场/拖拽/逐帧预览/播放跟随高亮均未做。
- 分割/改配音后需重配音才恢复词级对齐；重配音动作本身未自动化，
  `narrationStale` 只是显式标记与降级。
- Studio/HTTP 无鉴权，默认绑 127.0.0.1，不可直接暴露公网。
- edge-tts 非官方端点、商用权利未明示；插件同进程非真沙箱；
  开发期零兼容仍生效。
