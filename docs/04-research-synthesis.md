# 04 集百家之长（借/不借/为什么/落点）

详细调研见 `research-2026-12-28.md`（2026-12-28 快照，结论会过时，引用前复查）。
证据等级：**长期验证**（十年以上生产使用）/ **社区实践**（多项目采用）/
**单项目宣称**（未独立验证，借鉴须实测后才可进 S/A 级模型）/ **自家偏好**（非外部证据）。

| 来源 | 借 | 不借 | 证据 | 落点 |
|---|---|---|---|---|
| OpenUSD | 意见层栈、强意见胜出、变体、引用 | 3D 场景语义本身 | 长期验证 | 00.3 / project |
| Bazel | 动作图、内容寻址缓存、声明式输入输出 | Starlark 与构建领域概念 | 长期验证 | 00.5 / plan |
| GStreamer | caps 协商（下游提议上游决定） | C 插件 ABI | 长期验证 | 00.6 / negotiate |
| WASI 组件模型 | 能力默认拒绝、最小权限注入 | 现阶段不引入 WASM 运行时，先类型层模拟 | 社区实践 | 00.6 / capability, host |
| OpenChatCut | 不可变时间轴、命令层、提案式编辑 | AGPL 代码、Electron、内置 Agent | 单项目宣称 | 00.7 / command |
| OpenCut | CapCut 式时间轴 UX、整数 tick | 未完成的重写代码 | 单项目宣称 | 00.2 / time, studio |
| Concat/Kerf | Agent 抽帧看画面、MCP 与 GUI 同命令集 | 桌面 beta、AGPL | 单项目宣称 | qa / bus |
| OpenMontage | pipeline manifest、阶段检查点、活分镜审批板 | 700+ skill 膨胀、无时间轴 | 单项目宣称 | recipes / studio |
| MoneyPrinterTurbo | 配音先行主时钟、stop_at 断点、Provider 注册表 | 素材关键词拼接、无可编辑模型 | 社区实践 | recipes / runner |
| Toonflow/ViMax | 分镜画布、角色一致性资产、单镜头返修缓存 | 短剧垂直绑定、抽卡成本模型 | 单项目宣称 | asset / recipes |
| HyperFrames/Remotion | 双渲染解释器，提案时锁定 runtime | 任一家的项目格式当内部模型 | 社区实践 | compose / providers-* |
| Descript/CapCut/Runway | 文稿即剪辑、字幕产品化、关键帧先审批 | 闭源模板市场模式 | 社区实践 | text / studio |
| OpenTimelineIO | 导入/导出互换 | 当内部模型（装不下动效与生成参数） | 长期验证 | 预留互换模块 |
| 社区舞蹈/生成视频实践（动作节拍表、动态 QA、顶点关键帧） | 动作按拍编排（重音/停顿/身体参与）、动态检查项、关键帧取动作顶点帧、景别留白让裙摆展开 | 负面词禁活力（正面只剩走路）、slow graceful 类形容词配方 | 社区实践 | 11.1/11.2、10.8 / quality、script-ir（ADR-023） |
| FlowWeave（自家） | 分层、schema 单一事实源、零兼容、审计方法 | 工作流领域概念不硬套 | 自家偏好 | 01 / 03 / AGENTS |

## 反面教材（失败原因 → 我们的禁令）
- 开源编辑器死于格式兼容包袱 → 开发期零兼容，互换只经 OTIO 边界。
- 插件 ABI 一旦发布即被锁死 → Provider 只依赖契约包，契约 A 级、变更走自审。
- 一键成片工具无可编辑模型 → 配方只组合公开能力，项目永远可编辑。
- 一镜一动作摊满全拍 + 负面词禁活力 → 生成像走路不像舞蹈（东京闪景
  实测）→ 动作升 ActionCue 节拍表、舞蹈镜解析期强校验、负面词瘦身
  只禁真雷区（ADR-023）。
- skill/模板数量膨胀掩盖内核缺失 → 新原语要 ADR，配方不加原语。
- 预览与导出两套实现 → 预览即导出，同一 F 不同采样。

## 许可证纪律
只借思想与公开设计，不复制 AGPL/GPL 代码。引入任何依赖前在下表登记，
未登记者不许进仓库。特别注意：Remotion 为特殊许可证、FFmpeg 分 LGPL/GPL
构建变体、HyperFrames 许可证须实查——一期渲染通道定版前三家查清。

| 依赖 | 版本 | 许可证 | 用途 | 替代方案 |
|---|---|---|---|---|
| HyperFrames | 0.10.79（2026-12-28 实测） | Apache-2.0（npm license 字段；包内未附 LICENSE，一期引入时核仓库原文 https://github.com/heygen-com/hyperframes ） | 一期渲染通道 | Remotion / FFmpeg 直出 |
| Remotion（remotion / @remotion/renderer / @remotion/bundler） | 4.0.551（2026-12-28 npm 实查，三包同版） | 自有 source-available 许可证（SEE LICENSE IN LICENSE.md）：个人/≤3 人/非营利免费，更大营利组织付费（https://www.remotion.dev/docs/license/faq ）；caps.license.class=source-available-restricted，permissive-only 协商硬过滤 | 二期第二渲染解释器（providers-remotion） | HyperFrames |
| React / ReactDOM | 19.3.1（npm 实查；Remotion peer >=16.8.0） | MIT | Remotion composition 运行时（仅 providers-remotion 包内） | — |
| @remotion/bundler 传递依赖（webpack/esbuild/rspack 等） | 随 bundler 4.0.551 锁定（pnpm-lock） | 各自开源许可证（MIT/Apache-2.0 为主） | composition 打包（构建期） | — |
| FFmpeg（系统） | 9.1 | 本机构建 `--enable-gpl` → GPL v2+ 二进制；子进程调用不传染，分发打包需合规（https://ffmpeg.org/legal.html ） | 编码/收尾/QA 抽帧 | LGPL 构建 |
| GSAP | 3.15.1 | Standard No Charge License（免费商用，禁与 Webflow 竞争的工具） | HyperFrames 场景动画 | CSS 动画 |
| TypeScript | 5.7 | Apache-2.0 | 构建/类型检查（dev） | — |
| edge-tts（+ Edge Read Aloud 端点） | Python 7.4.3 探针实测；产品包改用 npm msedge-tts 2.1.1（2026-12-28 实测真合成+词边界） | Python 客户端 LGPL-3.0-only AND MIT；msedge-tts MIT；端点非官方 API，生成音频商用权利未获微软明示，caps.rights 显式声明 commercial-unconfirmed，商用导出协商硬过滤 | 一期配音默认通道（零账号、词级时间戳） | Azure S0 / 硅基流动 CosyVoice2 |
| msedge-tts | 2.1.1（npm，2026-12-28 实测） | MIT | providers-edge-tts 的 Edge Read Aloud 客户端（词边界/超时/代理 agent 注入） | Python edge-tts 子进程 / 自研协议 |
| https-proxy-agent | 7.0.6（npm，2026-12-28 实测经企业代理+自定义 CA 合成成功） | MIT | TTS WebSocket 经 HTTP 代理 CONNECT + SSL_CERT_FILE CA | socks-proxy-agent / 直连 |
| MCP 协议面 | 手写 stdio JSON-RPC 2.0（initialize/tools/list/tools/call） | 无第三方依赖（协议为开放规范） | platform/mcp 工具面 | 官方 SDK（引入前登记） |
| 硅基流动 CosyVoice2-0.5B API | 2026-12-28 查官方模型页 | 商业 API 条款；¥0.05/千 UTF-8 字符，赠额政策易变；无词级时间戳（未官方核实） | 低价中文/克隆音色候选（需 Air 注册供 Key） | MiniMax / 火山豆包 |
| Azure AI Speech | 2026-12-28 查官方定价页 | F0 50 万字符/月免费（输出商用未明示）；S0 付费层明示可商用预置神经音色输出 | 商用清白通道、词级边界 | Google Cloud TTS |
| Google Cloud TTS | 2026-12-28 多源核官方定价页 | Standard/WaveNet 400 万字符/月免费；无自动词级时间戳（未核实） | 免费额度兜底 | Azure F0 |
| MiniMax 语音合成 | 2026-12-28 查官方定价页 | 国内站 turbo ¥2/万计费字符（汉字×2）；API 无免费额度 | 中文情感/克隆候选 | 火山豆包 / Fish Audio |
| 火山引擎豆包语音 | 数字未核实（社区文章口径冲突） | 商业 API 条款，以控制台为准 | 中文自然度候选，接入前核价 | MiniMax |
| Fish Audio | 2026-12-28 查官方文档 | s3-pro-free $0 fair-use（限开发测试）；付费 $15/百万 UTF-8 字节 | 克隆音色候选 | MiniMax / 本地 GPT-SoVITS |
| 本地 CosyVoice/GPT-SoVITS/ChatTTS | 未装未测（本机无 GPU） | 据报 Apache-2.0 / MIT / AGPLv3，引入前核原文 | 远程 GPU worker 时的离线通道 | Piper（CPU，音色许可待核） |

## 待调研盲区（登记触发时机，不假装已集全）
- Natron/OpenFX、Blender 合成器：触发=做动效节点时。
- MLT/Kdenlive 时间轴引擎：触发=Timeline 视图动工时。
- Figma 增量同步/CRDT：触发=多人协作立项时（现明确不做）。
- Nix 纯函数构建与远程缓存：触发=远程 worker 设计时。
