# 产品化补齐验收与自审（2026-12-28）

Air 已确认：定名 AirReel、公开仓 `Aircreach/air-reel`、Apache-2.0
（ADR-001/007 转已接受）。本文记录一期骨架边界（phase1-acceptance）
的产品化补齐证据、自审结论与仍存边界。建仓推送由协调者执行。

## 验收证据（实测，非宣称）

- **真 TTS Provider** `packages/providers-edge-tts`
  （`@aircreach/air-reel-providers-edge-tts`）：msedge-tts 2.1.1（MIT）+
  https-proxy-agent 7.0.6（MIT），登记 docs/04。契约完整：caps 含
  `rights: commercial-unconfirmed` 显式声明、成本向量（配额=字符数、
  墙钟实测）、确定性 generative、履约 automatic-api、浅健康检查
  （配置可达性，不烧配额）、错误分类映射（auth/rate-limited/network/
  timeout/invalid-input + retryable）、有界重试指数退避、SSML 转义、
  企业代理 CONNECT + `SSL_CERT_FILE` CA 自动处理。engine negotiate
  支持 rights 硬过滤：`rightsRequirement=commercial-confirmed` 时
  未明示通道被拒并留痕，只有未明示通道时无可行者、不静默放行（测试覆盖）。
- **端到端一条视频**：`demo` 经协商真调用 TTS 生成 6 句配音
  （zh-CN-XiaoxiaoNeural，词边界 14–18/句，全部一次成功），真实时长
  量化到帧网格 +1 帧定镜头时长（总 4,796,000 tick = 39.97 秒）；
  代码镜头 ×4 + 视频素材镜头 ×1 + 图片素材镜头 ×1 混排
  （占位素材为 ffmpeg gradients 程序生成，provenance 如实声明，
  `examples/dogfood/make-placeholders.sh` 可复现）；字幕三类镜头均烧录
  （联系表目检）。产物 `examples/dogfood/out/dogfood.mp4`
  （1280×720@30，40.00 秒容器时长，1.17 MB）+ `.qa.json` + `.contact.jpg`；
  demo store 保留在 `.air-reel-demo/` 可复验（gitignore 不进仓）。
- **QA 全过**（5/5）：时长差 0 tick、分辨率 1280×720、
  **响度 -14.32 LUFS / 真峰值 -1.47 dBTP**（目标 -14.00 ±1.00 LUFS、
  TP ≤ -1.00）、字幕覆盖 6/6、出处 8/8。LUFS 经 loudnorm 两遍
  （测量→归一化）进 concat 动作，QA 独立再测判定；归一化 TP 目标留
  0.5 dB 余量抵 AAC 重编码上冲（首测 -0.95 dBTP 超限后修正复验通过）。
- **增量**：改 scene-4 字幕后重渲染，执行仅
  `render:scene-4, concat, qa`，其余五镜头缓存命中；撤层后重渲染
  全部缓存命中、成片哈希恢复 `5cde0b27…`。改响度目标只失效
  concat+qa（计划层测试覆盖）。
- **回放**：命令日志折叠两次 stateHash 相等（revision 3，
  `6662fbf5…`，含增量验证的加/撤层往返）。
- **bus HTTP + MCP 面**（platform service/tools/http/mcp）：工具定义
  单一事实源（字段规格派生 JSON Schema + 运行时解析），两面共用。
  读 status/preview/qa/cost；写 create_project/propose/approve/apply/
  render/cancel，全部带幂等键 + 前置 revision，同键异请求冲突。
  MCP 手写 stdio JSON-RPC（initialize/tools/list/tools/call，通知吞没，
  错误码 -32600/-32601/-32602），无 SDK 依赖。验证：函数级测试 +
  进程级冒烟（MCP 三请求、HTTP health/preview/cost/render 任务/QA，
  渲染任务 succeeded 且哈希与 CLI 成片一致）；渲染可取消（测试覆盖）。
- **提案部分接受**：命令粒度接受子集，接受集重基落日志，剩余自动
  重验——有效标 `partially-applied` 待重新审批（哈希已变），冲突标
  `invalidated` 并保留命令与原因。领域纯计划 + 总线执行 + 工具面
  三层测试覆盖（含冲突失效、空集/未知/重复拒绝）。
- **1080p 实测**：1920×1080@30 代码镜头 10 秒，HyperFrames 单 worker
  墙钟 43.1 秒（约 4.3 秒墙钟/秒成片；720p 基线 2.3），产物参数
  ffprobe 核对无误。登记 docs/spike-2026-12-28.md §5。
- **执法**：`pnpm check` = 边界检查（依赖 DAG/深路径/any/内核禁令/
  领域零 IO，含新包）+ TS strict 构建 + **38 测试全绿**。
- **仓库形态**：CI `.github/workflows/ci.yml`（pnpm install
  --frozen-lockfile / lint / typecheck / test / build，Node 24）；
  README 产品级重写；LICENSE Apache-2.0 全文 copyright 2026 Aircreach；
  `.gitignore` 覆盖 node_modules/dist/store/out/大媒体（占位小素材例外，
  临时仓实测忽略规则生效）。

## 自审结论（整体→层级→模块）

- 整体：七原语未被突破。新概念（rights 状态、工具面、任务登记、幂等
  记录）都是既有原语的派生组合：rights 是 caps 的一维，工具面是命令
  总线的传输投影，任务是动作图的一次运行登记。
- L0/L1：零改动方向正确——权利过滤落在 engine 机制层而非 domain，
  部分接受的纯计划落在 domain（确定性折叠模拟），执行在 platform。
- L2：契约变更（caps.rights 必填、RenderRequest.rightsRequirement
  必填、QA 响度改 LUFS、plan 响度目标进载荷）全仓同步、零兼容，
  无垫片无别名；旧 demo 预生成音频与 manifest 旧格式直接删除。
- L3：service 只经注入 RenderPort 渲染，平台不认识具体 Provider；
  HTTP/MCP 无独占功能（同一 toolDefs）。组合根仍只有 cli。
- 插件环：providers-edge-tts 只依赖 core+engine，接入未改
  core/domain/engine/platform 的既有逻辑（契约 rights 维度是机制升级，
  非为单个 Provider 开后门）；hyperframes caps 同步声明权利状态。
- 炫技标注：字段规格派生 schema+校验、提案幻影状态、权利硬过滤、
  规范编码幂等哈希均在代码旁写明消灭的错误类别。

## 仍存边界（不夸大）

- edge-tts 是非官方端点：可能限流/变更/全线 403；重试与协商降级
  机制就绪，但目前只有一个配音通道，无备选可降。商用清白通道
  （Azure S0 等）未接入，商用导出会被权利过滤如实拒绝。
- TTS 健康检查是浅探活（代理/CA 配置可达性），不做真合成探活；
  端点故障在执行期以重试失败暴露，协商 attempts 留痕。
- 成本只有素材出处向量汇总（cost 工具），完整成本账本待第一个
  付费 Provider 触发（docs/02 预留模块）。
- HTTP 面无鉴权、默认只绑 127.0.0.1；不要直接暴露到公网。
  渲染任务取消只对本进程任务有效，进程重启后 running 任务需人工核对。
- 插件同进程运行，host 能力发放是品牌类型而非真沙箱。
- 视觉镜头字幕为 drawtext 烧录（系统 CJK 字体探测），无字体环境
  回退默认字体，中文可能缺字；样式不可配（意见层样式是二期事）。
- 无 Studio UI、无第二渲染 Provider、多规格派生未做（二期）。
- 开发期零兼容仍生效（ADR-006）：store/manifest 格式无稳定承诺。
