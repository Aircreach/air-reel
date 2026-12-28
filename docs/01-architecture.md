# 01 分层架构与沉淀规则

## 依赖是 DAG，不是线性栈
层表示大致高度，真实依赖以边为准；每条边必须能说清理由。禁止环，工具强制。

```
studio ──→ platform(命令总线/查询) ──→ engine ──→ domain ──→ core
  │  └────→ recipes ──→ platform/engine/domain/core（只组合公开能力）
  └─只读─→ domain(读模型，白名单执法，见 docs/02)
providers-* ──→ engine 契约 + core（插件环，互不调用）
cli ──→ 全部（唯一组合根）；Muse 适配层（仓外）──→ platform 工具面（HTTP/MCP）
```

- **L0 内核** `core`：Time、图、Schema 抽象接口、品牌类型、Result/错误分类。
  纯函数、零 IO、**零依赖**；Schema 的具体实现（Zod 等）在 L1 边缘，不进内核。
- **L1 领域** `domain`：Project、意见层栈、命令/提案、素材与出处、时间轴语义、字幕/文稿模型。
- **L2 引擎** `engine`：渲染计划 AST（F(t, canvas, seed) 的动作图形态）、缓存键、
  Provider 契约与协商（caps）、QA 检查的定义与判定逻辑（执行在 L3）。不认识具体 Provider。
- **插件环** `providers-*`：实现 L2 契约，被 L3 宿主加载。只依赖契约包，互不调用。
- **L3 平台服务** `platform`：存储后端、动作调度/队列、插件宿主与能力发放、
  命令总线 + HTTP 面。CLI/MCP 不是平台的一部分，是总线的客户端。
- **L4 界面** `studio`：现状只有 Storyboard 视图 + 提案 diff + 状态清单
  （Timeline/Transcript 前端未做，ADR-014 UI 后置，后端投影/工具面已备，
  不冒充三视图）。写操作只经命令总线；
  读操作可直达 domain 读模型（唯一允许的跨层边，只读、类型强制）。
- **配方** `recipes`：pipeline 模板，被 cli 与 studio 消费；只组合公开能力，不加新原语。
  外部世界（TTS 合成、渲染执行）以端口注入，配方不认识具体 Provider 包。
- **适配层**：Muse、其他 Agent、批处理。只消费公开 API，平台不为它开后门。

## 沉淀规则
1. 被两个模块需要的能力下沉一层；被两个层需要的概念进 L0/L1 并写进本质模型。
2. 下层出现上层词汇（"字幕""镜头"出现在 L0）即架构腐败，立即上移或改名抽象。
3. 组合根每个可部署应用一个（server / cli / studio 各一）；层只提供工厂与注册表，
   业务代码不 new 具体实现。
4. 依赖方向与包边界用工具强制（lint/依赖图检查），不靠自觉。

## 稳定性分级（与分层正交，标到模块级）
- **S 级**（L0 原语、命令格式）：变更需 ADR + 全仓同步改，开发期仍零兼容但要慎重。
- **A 级**（L1 领域模型、Provider 契约）：变更需自审 + 测试全绿。
- **B 级**（L2–L3 实现、界面、配方、Provider 实现）：自由重构，零兼容照常。
包的等级 = 其最高模块等级；等级只升不降，除非 ADR 说明降级理由。

## 包划分（pnpm monorepo，`@aircreach/air-reel-*`）
core / domain / engine / platform / studio / recipes / providers-* / cli
（共十一包，含 providers-ffmpeg；MCP 不是独立包，是 platform 内的传输面模块 `platform/src/mcp.ts`，
与 HTTP 共用 tools.ts 工具定义）。
包数宁少勿多：新包必须证明独立发布或独立依赖价值。
