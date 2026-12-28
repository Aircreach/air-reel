# TTS 配音主时钟探针报告（2026-12-28）

验证 docs/05 零期第 3 项：TTS 时长驱动镜头时长的最小闭环。
环境：4 核、无 GPU、7.8 GiB 内存（探针开始时 available 约 426 MiB）、/tmp 512 MB、
Python 3.12.3、FFmpeg/ffprobe 9.1。tick = 120000/s，帧网格 30fps（每帧 4000 tick）。

**结论：闭环成立。** 6 句中文配音逐句生成，镜头时长 = 配音时长向上量化到帧网格，
字幕句与镜头一一对应，拼接时间线总采样数与量化总和逐采样相等。

## 1. 本机 TTS 自查与方案对比

本机预装：无。`edge-tts / piper / espeak-ng / espeak / festival / flite / say /
spd-say / pico2wave / gtts-cli` 全部缺失，pip 无 TTS 包，apt 仅有 libflite1 库
（无可执行文件）。以下均为可 pip 安装的免费方案，本次实测第一行，其余未装未测：

| 方案 | 形态 | 中文音质 | 时间戳 | 许可证要点 | 判断 |
|---|---|---|---|---|---|
| **edge-tts 7.4.3**（本次实测） | 在线客户端，调 Microsoft Edge Read Aloud 端点，无需 key | 神经音色，可接受（zh-CN-XiaoxiaoNeural） | WordBoundary 词级（见 §3） | 客户端 LGPL-3.0-only AND MIT；**生成音频商用权利未获微软明示**（见 §4） | 探针/个人默认通道 |
| piper-tts | 本地 ONNX，CPU 离线 | 中文仅 3 个音色（chaowen/huayan/xiao_ya），质量低于神经在线 | 无词级时间戳（需自行对齐） | 引擎已转 GPL-3.0-or-later；音色许可逐个不同，huayan 训练数据许可不明，chaowen 据报 CC0（待核原文） | 离线兜底候选，引入前须核音色许可 |
| gTTS | 在线客户端，调 Google Translate TTS | 一般 | 无 | 非官方端点，条款同 edge-tts 类问题且无时间戳 | 不选 |
| espeak-ng | 本地合成器 | 中文机械音，不可接受 | 音素级可得 | GPL-3.0 | 不选（仅占位音） |
| Azure AI Speech（官方 API） | 在线付费 API，需订阅 key | 同系神经音色，SSML 完整 | 词级边界事件 | 付费层（S0）产品条款明示可商用预置神经音色输出；免费层 F0 无此明示 | **商用清白通道**，一期正式 Provider 候选 |

安装方式（可复现）：探针目录内 venv，`pip install edge-tts==7.4.3`
（依赖 aiohttp/certifi 等，venv 约 29 MB，探针结束已清理，脚本与音频保留）。

环境怪癖（Provider 宿主须知）：本机出口走代理且做 TLS 中间人（CA 在
`SSL_CERT_FILE`）。edge-tts 直连失败（SSL WRONG_VERSION_NUMBER）；传 `proxy`
后仍失败，因为 `edge_tts/network.py` 硬编码 certifi CA、无视 `SSL_CERT_FILE`
（CERTIFICATE_VERIFY_FAILED）。`generate.py` 内将 `edge_tts.communicate.SSL_CTX`
替换为系统 CA 上下文后跑通。含义：企业代理/自定义 CA 环境下 edge-tts 开箱即坏，
一期宿主必须显式处理，不能假设直连。

## 2. 生成实测

脚本 `generate.py`：6 句逐句独立请求（每句一个文件，逐镜头驱动），
voice=`zh-CN-XiaoxiaoNeural`，rate=`+0%`，boundary=`WordBoundary`。
产物 MP3 24 kHz 单声道 48 kbps。首句墙钟 33.3 s（冷启动/重试，未定位到单因），
其余 5 句 1.0–1.5 s/句（约 0.22× 实时），全程 40.9 s。

确定性复测：同文本同音色重跑第 1 句，字节数相同（44352）、18 个词边界
逐项相同，但文件 SHA-256 不同。即时长与时间戳在此样本下稳定、字节不可复现——
与 docs/00 §0.9 一致：生成动作，产物冻结为素材靠哈希引用，不承诺重跑一致。

响度：拼接时间线 integrated −19.74 LUFS、true peak −2.28 dBTP（ffmpeg loudnorm
测量）。低于常见发布目标（−14~−16 LUFS），收尾环节需 loudnorm，不是 TTS 的问题。

## 3. 时长、时间戳与 tick 量化（核心数据）

时长三口径：ffprobe format duration 与解码采样计数（s16le 单声道）逐句完全一致；
WordBoundary 末词结束比文件时长短约 0.58 s（句尾停顿烘焙在音频里），
首词 offset 恒为 100 ms（句首留白）。**镜头时长必须由解码采样时长驱动，
不能用边界末端**，否则每镜头截掉约 0.58 s 尾音停顿。

时间戳粒度：词级，中文按 1–2 字分词（每句 14–18 个边界），offset 落在
0.5 ms 网格上，远细于一帧（33.3 ms）。分词不完美（例：「生成」被切成
「先生/成」），逐字卡拉 OK 字幕需文本再对齐；句级 1:1 不受影响。

| 镜头 | 句文本 | 解码时长 s（采样@24k） | 边界数 | 末词结束 s | 帧数@30 | 镜头时长 s | 镜头 tick | 量化误差 ms | 时间线区间 s |
|---|---|---|---|---|---|---|---|---|---|
| 1 | AirReel 是通用视频平台，它把视频看作时间的函数，而非剪辑片段的堆叠。 | 7.3920（177408） | 18 | 6.800 | 222 | 7.4000 | 888000 | 8.00 | [0.000, 7.400) |
| 2 | 这里配音先行：先生成每句讲解，再用真实时长决定镜头停留多久。 | 7.1040（170496） | 17 | 6.525 | 214 | 7.1333 | 856000 | 29.33 | [7.400, 14.533) |
| 3 | 内核时间是整数 tick，每秒十二万格，标准帧率都能整除，对齐不漂移。 | 7.3920（177408） | 18 | 6.812 | 222 | 7.4000 | 888000 | 8.00 | [14.533, 21.933) |
| 4 | 每次修改都是一层意见，Agent 改动只是提案，可审查、可回滚。 | 6.4320（154368） | 15 | 5.850 | 193 | 6.4333 | 772000 | 1.33 | [21.933, 28.367) |
| 5 | 所有素材都带出处与许可，没有来源的内容不许进成片。 | 5.6160（134784） | 14 | 5.037 | 169 | 5.6333 | 676000 | 17.33 | [28.367, 34.000) |
| 6 | 预览与导出是同一函数的两次采样，看到的，就是得到的。 | 5.7360（137664） | 14 | 5.175 | 173 | 5.7667 | 692000 | 30.67 | [34.000, 39.767) |
| **合计** | 164 字 | **39.6720** | 96 | — | **1193** | **39.7667** | **4772000** | 均值 15.78，最大 30.67 | — |

量化规则：`frames = ceil(解码时长 × 30)`，`shot_tick = frames × 4000`，
误差恒在 [0, 33.3) ms 内（向上取整，只多不少，音频永不被截）。
注：24000 Hz 采样率恰被 30fps 整除（每帧 800 采样），但这只是本通道的便利；
tick 域与采样域仍是两个整数域（docs/00 §0.2），换 44.1 kHz 通道时量化点不变。

## 4. 闭环验证

`measure.py` 执行并断言（结果 `measure.json`）：

- 每镜头音频补静音到量化时长（`apad,atrim=end_sample=frames×800`）后拼接为
  `audio/narration-timeline.wav`：总采样 **954400 = 期望 954400，逐采样相等**，
  总时长 39.7667 s = 1193 帧 = 4772000 tick。
- 字幕 `audio/subtitles.srt`：6 条 cue 与 6 个镜头一一对应，起止即镜头区间
  （SRT 毫秒取整是适配器层的事，内核区间是 tick 整数）。
- 逐句生成自带 100 ms 句首 + 约 580 ms 句尾停顿，镜头间天然有呼吸间隔，
  本探针未额外加 pad；是否加 pad 应是意见层参数，不是 Provider 行为。

## 5. 许可证与服务条款

- edge-tts 客户端：LGPL-3.0-only AND MIT（`srt.py` 为 MIT，其余 LGPLv3），
  官方仓库 LICENSE：https://github.com/rany2/edge-tts/blob/master/LICENSE
- 生成音频：edge-tts 调的是 Edge 消费级 Read Aloud 端点，非微软官方 API。
  微软未发布明示授权其自动化生成/商用（含变现视频）的条款；Microsoft Q&A
  对同类问题的答复为「不应视为已获商用许可，应改用 Azure AI Speech 或取得
  书面授权」：https://learn.microsoft.com/en-us/answers/questions/6102333/is-microsoft-edge-tts-permitted-for-commercial-use
- Azure AI Speech：付费层（S0）产品条款明示可将预置神经音色输出用于商业目的，
  免费层 F0 无此明示；须披露合成语音：
  https://learn.microsoft.com/en-us/answers/questions/6085784/commercial-use-of-azure-ai-speech-free-tier-f0-neu

给 docs/04 登记表的一行（协调者整合）：

| edge-tts（+ Edge Read Aloud 端点） | 7.4.3（2026-12-28 实测） | 客户端 LGPL-3.0-only AND MIT（https://github.com/rany2/edge-tts/blob/master/LICENSE ）；端点非官方 API，生成音频商用权利未获微软明示，个人/探针可用，商用成片须换 Azure S0 或取得书面授权 | 一期配音 Provider（开发/个人默认通道） | Azure AI Speech S0（商用清白）/ Piper 本地（离线，音色许可待核） |

## 6. 文件清单（spike/tts-probe/）

- `generate.py` — 逐句生成 + WordBoundary 采集 + 出处落盘（含代理/CA 怪癖处理）
- `measure.py` — ffprobe/解码采样测量、tick 量化、补静音拼接闭环、SRT 生成
- `measure.json` — 全部实测数字（机器可读）
- `audio/shot-01..06.mp3` — 逐句配音（冻结素材，哈希在 provenance.json）
- `audio/provenance.json` — provider/版本/voice/rate/每句文本/哈希/词边界（出处即数据样本）
- `audio/shot-01..06.padded.wav` — 补到量化时长的逐镜头音频
- `audio/narration-timeline.wav` — 拼接时间线（39.7667 s）
- `audio/subtitles.srt` — 句级字幕，与镜头 1:1
- `audio/concat.txt` — ffmpeg concat 清单（measure.py 生成）
- `.venv/`、`.pip-cache/` — 探针结束已清理，按 §1 命令可重建

## 7. 已知边界

1. 商用权利未清（§5）：edge-tts 通道产物进商用成片前必须换通道或获授权；
   出处记录须带许可状态字段，让内核能拦，而不是靠人记。
2. 非官方端点无 SLA：协议/令牌（Sec-MS-GEC 类）随时可变，历史上多次 403；
   失败须显式报错并可换 Provider，不许静默降级成无配音。
3. 首句 33.3 s 冷启动异常未定位（后续稳定 1.0–1.5 s/句）；一期需超时+重试
   策略并记录每次墙钟进成本账本。
4. 词边界中文分词不完美（「先生/成」），逐字字幕需再对齐；句级不受影响。
5. SSML 受限：edge-tts 只接受 Edge 模板形态，rate/pitch/volume 可调，
   情感/风格标签不可用；Azure 通道无此限。
6. 音质未做主观听测（无听音条件）：仅以神经音色规格与响度数字背书，
   一期验收视频须人工听一遍确认发音（尤其 AirReel/tick 等英文词）。
7. 文本出境：讲解稿发送到微软服务器，敏感稿件须走本地通道（Piper）或自有部署。

## 8. 社区免费/白嫖路线评估（Air 补充要求，2026-12-28 核查）

除 edge-tts 已实测跑通主时钟闭环（§2–4）外，其余候选只登记评估：
未注册任何账号、未使用 Air 的 linux.do 账号。数字标注来源与日期，
冲突或查不到官方口径的写「未核实」，以各平台控制台为准。

### 8.1 候选 Provider 对比

| Provider | 账号需求 | 成本（核查口径） | 时间戳粒度 | 稳定性 | 履约方式 |
|---|---|---|---|---|---|
| edge-tts（实测） | 无账号无 Key | ¥0 | 词级 WordBoundary，0.5 ms 网格（§3 实测；CLI `--write-subtitles` 出 SRT） | 非官方端点，无 SLA；2026-10 微软升级 Sec-MS-GEC v2 令牌，旧版全线 403，升级 edge-tts ≥7.3.0 恢复；版本下限持续上抬、时钟偏差 >5 分钟亦 403 | 自动 API（本机直调） |
| 硅基流动 CosyVoice2-0.5B | 需注册+Key（手机号） | 官方模型页 ¥0.05/千 UTF-8 字符（汉字 3 字节，折合 ≈¥1.5/万汉字；本探针 164 字约 ¥0.025）；注册赠额社区称约 ¥14–16 代金券（未官方核实）；支持音色克隆（上传参考音频） | 无词级（据社区实现如 MoneyPrinterTurbo 需手工拼字幕轴，未官方核实）——句级靠逐句生成+解码时长仍可闭环，逐字字幕需强制对齐后处理 | 正规商业 API，国内直连；赠额政策易变 | 自动 API（OpenAI 兼容 `/v1/audio/speech`） |
| Azure Speech | 需 Azure 账号+订阅 | F0 每月 50 万字符神经音色免费（官方定价页，2026-12 核查；20 请求/60 秒限流）；S0 约 $15–16/百万字符（区域价差，官方页口径不一） | 词级边界事件（官方 SDK 能力） | 正规 SLA 通道；F0 免费层输出商用权利未明示，S0 明示可商用（§5） | 自动 API（Key 以能力注入） |
| Google Cloud TTS | 需 GCP 账号+计费账户 | Standard/WaveNet 每月 400 万字符免费、超出 $4/百万；Neural2/Chirp 3 HD 每月 100 万免费（官方定价页，多源 2026-12 核查一致）；中文 Standard 音质弱于神经音色 | 仅 SSML `<mark>` 时间点，无自动词级（未核实最新 API） | 正规通道；免费额度按音色族计、可能共享 SKU 不叠加 | 自动 API |
| MiniMax（海螺） | 需注册+Key | 国内站 API turbo ¥2/万计费字符、hd ¥3.5/万（汉字算 2 字符，折合 ¥4/¥7 每万汉字；官方定价页 2026-12 核查）；API 无免费额度，网页端每日免费积分（社区称约 4000 积分/日，未官方核实）；克隆 ¥9.9/音色 | 未核实（疑有字幕文件选项，接入前查官方文档） | 正规商业 API，国内直连 | 自动 API |
| 火山引擎豆包语音 | 需注册+实名（企业级流程偏重） | 口径冲突未核实：资源包约 ¥2.8/万字符、按量系统音色约 ¥0.5/千字符、豆包合成 2.0 约 ¥0.3/千字符均有来源；新用户免费额度 2 万/5 万字符两说，以控制台为准 | 未核实 | 正规商业 API，中文自然度社区口碑好 | 自动 API |
| Fish Audio | 需注册+Key | `s3-pro-free` $0（fair-use，限开发/测试，官方文档 2026-12 核查）；付费 $15/百万 UTF-8 字节（汉字折合 $45/百万字）；音色克隆为其主打 | 词级（据第三方评测，未官方核实） | 正规 API；免费模型名已多次更替（s2.1-pro-free→s3-pro-free），免费政策易变 | 自动 API |
| 本地 CosyVoice / GPT-SoVITS / ChatTTS | 无账号，需自备 GPU | 软件免费；推理显存估算 CosyVoice 4–8 GB、GPT-SoVITS 2–6 GB、ChatTTS 2–4 GB（社区估算，未实测）；许可证据报 CosyVoice Apache-2.0、GPT-SoVITS MIT、ChatTTS AGPLv3（待核原文） | 无原生词级，需强制对齐 | 自托管最稳、无封号风险；但本机无 GPU、内存 7.8 GiB 且多为占用，不适合 | 本地进程（远程 GPU worker 时为自动 API） |

来源（2026-12-28 查）：硅基流动官方模型页
https://www.siliconflow.cn/models/FunAudioLLM%2FCosyVoice2-0.5B ；
Azure 官方定价 https://azure.microsoft.com/en-us/pricing/details/speech/ ；
Google 定价经多源核对官方页 cloud.google.com/text-to-speech/pricing
（如 https://ttsnavi.com/blog/google-cloud-tts-pricing-explained-2026/ ，2026-12-23 核）；
MiniMax 官方定价 https://platform.minimax.cn/docs/pricing/overview ；
Fish Audio 官方文档 https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits ；
edge-tts 403 事件 https://feishengtts.space/blog/posts/edge-tts-403-error ；
火山数字来自其开发者社区文章（非官方定价页，故标未核实）。

### 8.2 社区路线存活与风险

- **edge-tts 是社区主流白嫖路线，存活靠上游维护者追赶微软协议**：
  2023 年 Sec-MS-GEC 引入、2026-10 v2 令牌两次大面积 403，均靠
  rany2/edge-tts 发版（7.3.0）恢复；下游打包者（Docker 镜像等）更新
  滞后会继续坏。风险形态不是「封号」（无账号），而是**无预警协议变更
  + IP 级限流（阈值未公开）+ 商用条款不清**（§5）。个人量级（每日
  几十句）社区长期可用；批量商用既踩条款也易触发限流。
- **赠额/免费档路线（硅基流动赠券、MiniMax 网页积分、Fish free 模型）**
  存活周期以政策为准：额度会过期、模型名会更替、fair-use 边界模糊。
  适合验证音色与闭环，不适合做唯一生产通道；多账号薅额度不在本项目
  选项内（连坐与封号风险，且出处记录无法自洽）。
- **正规免费额度（Azure F0 50 万/月、Google 400 万/月）**最稳：
  本探针一条 40 秒视频仅 164 字，50 万字符约够 3000 条同类视频，
  个人量级实际等于免费；代价是账号/计费账户门槛与 F0 商用权利未明示。
- **协商器必须支持降级切换**（一期设计要求）：Provider 声明能力
  （词级时间戳有无、许可状态、成本、账号需求），协商按「许可合规 >
  时间戳粒度 > 成本」排序；主通道 403/限流/超时时自动切备选并在
  出处记录里写明实际履约通道，**不许静默换音色**——音色变更改变
  成片听感，须作为提案让用户知晓（或预先声明可接受的降级音色对）。
  已冻结的音频素材靠哈希复用，通道全挂时旧镜头不受影响，只有新句
  需要等通道恢复或人工投递。

### 8.3 给 docs/04 登记表的行（多行，协调者整合）

| edge-tts（+ Edge Read Aloud 端点） | 7.4.3（2026-12-28 实测） | 客户端 LGPL-3.0-only AND MIT；端点非官方 API，生成音频商用权利未获微软明示，个人/探针可用 | 一期配音默认通道（零账号、词级时间戳） | Azure S0 / 硅基流动 CosyVoice2 |
| 硅基流动 CosyVoice2-0.5B API | 2026-12-28 查官方模型页 | 商业 API 条款；¥0.05/千 UTF-8 字符，赠额政策易变；无词级时间戳（未官方核实） | 低价中文/克隆音色通道候选（需 Air 注册供 Key） | MiniMax / 火山豆包 |
| Azure AI Speech | 2026-12-28 查官方定价页 | F0 50 万字符/月免费（输出商用未明示）；S0 付费层明示可商用预置神经音色输出 | 商用清白通道、词级边界 | Google Cloud TTS |
| Google Cloud TTS | 2026-12-28 多源核官方定价页 | Standard/WaveNet 400 万字符/月免费；无自动词级时间戳（未核实） | 免费额度兜底 | Azure F0 |
| MiniMax 语音合成 | 2026-12-28 查官方定价页 | 国内站 turbo ¥2/万计费字符（汉字×2）；API 无免费额度 | 中文情感/克隆候选 | 火山豆包 / Fish Audio |
| 火山引擎豆包语音 | 数字未核实（社区文章口径冲突） | 商业 API 条款，以控制台为准 | 中文自然度候选，接入前核价 | MiniMax |
| Fish Audio | 2026-12-28 查官方文档 | s3-pro-free $0 fair-use（限开发测试）；付费 $15/百万 UTF-8 字节 | 克隆音色候选 | MiniMax / 本地 GPT-SoVITS |
| 本地 CosyVoice/GPT-SoVITS/ChatTTS | 未装未测（本机无 GPU） | 据报 Apache-2.0 / MIT / AGPLv3，引入前核原文 | 远程 GPU worker 时的离线通道 | Piper（CPU，音色许可待核） |

## 9. 一期建议

- **做 providers-tts 包，但做薄**：接口只承诺「文本+voice 参数 → 冻结音频素材
  + 词边界 + 出处记录（provider/版本/参数/哈希/许可状态/墙钟成本）」，
  确定性等级声明为生成类。镜头时长推导（解码采样→帧量化）是内核/投影的事，
  不进 Provider——Provider 不知道 tick。
- **履约方式：自动 API 为主**。TTS 与生图不同：延迟秒级、边界数据必须随音频
  一起回来、逐句重试便宜，聊天中介没有收益。保留「人工投递素材」作为同一
  出处 schema 的兜底入口（录真人配音时用），不为它单建通道。
- 通道次序（结合 §8）：edge-tts 作开发/个人默认（零账号、词边界齐全，
  但非官方端点须有降级切换）；Azure（F0 免费量级足够个人用、S0 商用
  清白）与硅基流动 CosyVoice2（低价、克隆、无词级）作需账号的备选，
  注册与供 Key 由 Air 决定；Piper/本地大模型待许可与 GPU 条件成熟再评估。
  全部共用同一接口，换通道不改项目文件；协商器按 §8.2 做能力排序与
  显式降级，不静默换音色。
- 默认不加额外 pad（逐句生成已含约 0.68 s 头尾停顿）；pad 做成意见层参数。
- QA 增加两项可测检查：配音总时长与镜头总 tick 的量化误差 ≤1 帧/镜头；
  出处许可状态为未清时，商用导出门拦截。
