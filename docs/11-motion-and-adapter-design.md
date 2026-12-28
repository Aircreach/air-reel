# 11 动作层与适配层优化设计（已批准，批次①②③④⑤已落地）

> 状态：**Air 已批准全做**。批次①（11.1 动作节拍表 + 11.2
> 动态质检）已落地（ADR-023）。批次②（11.3 验证镜+多候选
> takes，ADR-024）、③（11.4 首尾双锚帧，ADR-025）、④（11.5
> 适配层结构化订单/回报/QA 协议，ADR-026）已落地：零兼容改
> 模型与工具面，回写 docs/10.9、docs/08、docs/02。批次②补充（11.8 音乐先行 beat map，ADR-027）已落地。
> 批次⑤（11.6 专用 skill）已落地（ADR-028）：skill v1.0.0
> 绑定平台 v0.1.0，存适配层侧 custom-skills，不进平台仓。
> 拍板项已定：①景别警告带不硬拒；②takesPerShot 默认 3、
> 验证镜 music/舞蹈脚本必填其余可选；③skill 存 Muse
> custom-skills；④cloth-physics 命名采用；⑤东京闪景按新
> 模型重建项目层、验证镜 shot2 先行。
> 触发案例：《东京闪景·夜》36 秒 6 镜 3 场景，生成结果像
> 「提裙小心走路」不像舞蹈。Air 2026-12-28 要求先探讨、
> 结合社区实践设计优化，含 Muse 薄适配层结构化与专用 skill 之问。

## 11.0 审计结论：骨架对，动作层缺三件

已读 docs/00–10、AGENTS.md、movement-study、script.json、
domain/quality.ts、takes.ts、script-ir.ts（ShotSpec/Beat/锚点/
编译）、platform take/continuity 工具面。现状判定：

- **对的部分**：意见层/命令/提案、圣经钉版、剧本 IR、ShotSpec
  结构化运镜、锚点图+match-action 姿态对+cutBeat、音乐主时钟、
  quality 十项静态检查、takes 候选集与连续性 QA 记录模型、
  聊天中介履约状态机、成本账本。骨架不推翻。
- **缺的三件**（本设计主体）：
  1. **动作节拍表**：Beat 只有 dialogue/narration/action 自由
     文本，action beat 无拍位/重音/停顿；quality.movement 是
     单动作 {name,direction,speed,beats,description}，一镜一个
     动作摊满 10 拍——模型只能匀速慢动作。舞蹈的「点」在模型
     里不存在，提示词再怎么写都补不回来。
  2. **动态质检**：quality 十项全是静态项（构图/服装/光线/
     手部/背景），「像走路」查不出来；QA 逐项判定有记录模型，
     但检查项本身没有动作密度/重音/上身参与/裙摆幅度。
  3. **多候选挑片流程**：takes 模型与 take_record/take_select
     工具都在，但生成闭环是单抽交付、首条自动选中
     （recordTake 的 `selectedTakeId ?? take.id`），没有
     「先验证镜、再整批、每镜多候选、挑片才进时间轴」的
     流程约束。社区成品率约 1/4（docs/10.2），单抽必垮。
- **次要问题**：subjectHeightPermille=850 人物太满（参考片
  55–60%，留白让裙摆展开）；全 static 运镜画面死；关键帧是
  静态摆拍，模型从静帧出发倾向慢动作；负面词禁活力
  （elegant-demure 禁弹跳/手势舞后正面只剩走路）；
  「slow graceful」类形容词是慢动作配方，quality 编译的
  SPEED_ZH slow=「缓慢」在推波助澜。

社区证据口径沿 docs/04/10.2：首尾帧是同镜头过渡非转场；
多候选挑一条是常态；锁角色靠参考图；运镜结构化存储按通道
编译。本设计新增的社区实践（动作节拍表、验证镜先行、动态
QA）属「社区实践」级，落地时在 docs/04 登记。

## 11.1 动作节拍表进脚本 IR

### 模型（domain/script-ir，零兼容替换 action beat 与 movement）

Beat 判别联合扩展：action beat 升为结构化动作点，自由文本
action beat 删除（零兼容，旧脚本重写）：

```ts
type Beat =
  | { kind: "dialogue"; speaker: string; text: string; subtitle?: string }
  | { kind: "narration"; text: string; subtitle?: string }
  | { kind: "action"; cue: ActionCue; subtitle?: string };

interface ActionCue {
  /** 本镜内拍位（主时钟网格，0 起；narration 时钟下为顺序位）。 */
  readonly atBeat: number;
  /** 占拍数 ≥1；同镜 cues 不得重叠、总和 ≤ 镜拍数。 */
  readonly beats: number;
  /** 动作名（舞步/动作词表，禁空词，同 quality 口径）。 */
  readonly name: string;
  /** 重音：accent=落拍定点，flow=流动过渡，hold=停顿定格。 */
  readonly accent: "accent" | "flow" | "hold";
  /** 身体参与：至少一项，消灭「只有脚在动」。 */
  readonly body: readonly ("feet" | "skirt" | "arms" | "shoulders" | "head" | "gaze")[];
  readonly direction: MovementDirection;
  readonly description: string;
}
```

校验（解析期，非法状态不可表示）：
- music 时钟：cues 拍位+占拍不超 beatsPerShot、不重叠、
  atBeat 升序；**舞蹈镜（clock=music 且 visual=generation）
  至少 2 个 cue、至少 1 个 accent、body 并集含 feet 之外
  至少一项**——「一镜一动作、上身冻结」解析期拒绝。
- narration 时钟：action cue 与对白节拍共存，atBeat 为顺序
  位不绑网格（校验放宽为升序不重叠），不假装节拍。
- quality.movement 删除，职责并入 cues（动作词表单一事实源
  迁到 cues）；quality 保留 tone/framing/scale/lighting/
  negativeTerms。qualityPromptText 改为编译 cues 序列：
  「第 1–2 拍提裙起势（重音落拍），第 3–6 拍晃步往返
  （流动），第 9–10 拍定格」+ 节奏词（on the beat / accent
  and hold），**删除 slow=缓慢 的慢动作暗示**，speed 枚举
  改为 tempo 语义：`crisp|flowing|held`（干脆/流动/定格），
  编译词用节奏动词不用优雅形容词。
- cutBeat 与 cues 对齐校验：match-action 边的入点 cue 必须
  是 accent（切点钉重音，不只是节拍顶点）。

### 零兼容改法

- Beat.action 文本形、MovementSpec、quality.movement、
  SPEED_ZH 全仓删除；四配方脚本与 examples 全部重写 cues；
  测试为新行为背书，旧断言删除不保留。
- 圣经 style 串里的动作描述与 cues 分工：圣经管「是什么舞」
  （语汇），cues 管「这一拍做什么」（编排），编译合成不重复。
- 失效范围：改 cue 只失效该镜生成与 QA（指纹含 cues 哈希）。

## 11.2 quality 动态检查项

QUALITY_ITEMS 增五项动态项（单一事实源派生，编译与 QA 共用）：

| id | 查什么 | 编译注入 |
|---|---|---|
| `action-density` | 每镜动作点数达标（cues 数） | cues 序列文本 |
| `beat-accent` | 有重音/停顿、动作卡拍非匀速 | 节奏词 + accent 标注 |
| `upper-body` | 肩/头/眼神参与，非上身冻结 | body 并集编译（肩起伏/头倾/眼神调度） |
| `skirt-physics` | 裙摆惯性/滞后/幅度（泛化为 `cloth-physics`？见下） | 重量/惯性/滞后半拍描述 |
| `anchor-pose-keyframe` | 锚帧姿态正确（首锚开头姿势/动势、尾锚 hold 落点非摆幅顶点，ADR-029） | 关键帧订单提示词带锚语义 |

- `skirt-physics` 是否泛化：裙摆是本例，通用问题是「柔性
  物体物理」（衣摆/发丝/披风）。建议 id 用 `cloth-physics`，
  label 写衣摆/裙摆/发丝惯性，避免模型绑死单一题材。
- QA：continuity_record 的 qualityItems 必须覆盖全部动态项
  （生成镜），缺项解析期拒绝——不能只查静态项交差。
  任一动态项 drift/fail 即 needsRetake（既有口径自动生效）。
- 景别修正：舞蹈全身镜 subjectHeightPermille 推荐 600–700，
  quality 校验加警告带（<500 或 >800 时编译提示词与 QA
  标注风险，不硬拒——特写镜合法）。是否硬拒待 Air 定。
- 负面词瘦身：elegant-demure 删除「弹跳/手势舞」这类禁活力
  词，改禁真雷区（魅惑/扭胯/慢动作抒情保留）；活力由 cues
  正面定义，不靠负面词围堵。tone 负面词表逐项复核。

## 11.3 takes 多候选挑片流程跑通（批次②已落地，ADR-024）

落地口径见 docs/10.9：脚本声明 `verificationShotId`（music
必填、其余可选，须为 generation 镜）与 `takesPerShot`（默认
3，1–10）；生成闭环状态机增 `awaiting-verification` /
`awaiting-selection`；visual 交付自动 recordTake、首条自动
选中删除、未挑片渲染拒绝、take_select 须有该 take 的 QA
记录（动态项覆盖）、动态项未全 pass 带警告选（reviewer+
理由落 selection 记录）；预算门按 takesPerShot 预留预估。
以下为原设计。

模型已有，缺流程约束与工具面编排。设计：

1. **验证镜先行**：生成闭环新增阶段——整批关键帧批准后，
   先只发 1 镜（动作最具代表性，如提裙晃步镜）visual 单，
   QA 动态项全过才放行其余镜；不过则改 cues/提示词重抽
   验证镜，不整批陪葬。平台侧：generation 配方状态机加
   `awaiting-verification` 阶段，验证镜 shotId 由脚本声明
   （`verificationShotId`，music/舞蹈脚本必填，其余可选）。
2. **每镜多候选**：visual 单按 `takesPerShot`（脚本/预算
   声明，默认 3）发多单，履约交付自动 recordTake（不再靠
   人工 take_record 补记）；**首条自动选中删除**——
   selectedTakeId 初始 null，未挑片镜头渲染前置检查拒绝
   （不静默用首条冒充成品，同无轨渲染拒绝口径）。
3. **挑片**：take_select 前必须有该 take 的 QA 记录
   （qualityItems 覆盖动态项）；全 fail 时允许带警告选
   （记录 reviewer 与理由，不假装合格）。换选失效沿
   match-action/tail-head 边传播（既有口径）。
4. **成本**：多候选全记账（既有），预算门在发单时按
   takesPerShot 预估，超预算先报不静默降候选数。
5. 聊天中介现实约束：单消息视频生成上限与配额进成本向量，
   协商器据此分批排队（既有机制），skill 负责分批节奏。

## 11.4 首尾双锚帧生成（批次③已落地，ADR-025）

落地口径见 docs/10.9：关键帧每镜双单（anchorRole=
first-frame|last-frame，首=entryPose/首 cue 顶点、尾=
exitPose/末 cue 顶点，提示词带动势禁静态摆拍词）成对提案
审批（keyframe_propose 双单 id）；visual 订单
referenceAssets 带 role 首尾锚哈希；provider caps 必填
`firstLastFrame: boolean`，不支持降级首帧+尾姿态提示词并
在订单 anchorMode/degradationNote 明示，不假装。以下为原
设计。

锚点图已有首/尾/中间锚与来源判别，生成侧未用。设计：

- 关键帧阶段每镜发**双单**：首帧锚（entryPose/首 cue 顶点）
  与尾帧锚（exitPose/末 cue 顶点），成对审批；match-action
  相邻镜的尾/首同 poseId 不同场景，仍是两张图（场景不同），
  审批时并排核对姿态一致。
- visual 生成订单携带首尾锚素材哈希（referenceAssets 带
  role: first-frame/last-frame），通道支持首尾帧时模型在
  两帧间插值动作；不支持的通道降级为首帧+提示词（协商
  caps 声明 `firstLastFrame: boolean`，不假装）。
- 跨场景首尾帧 morph 拒绝口径不变（docs/10.2）：双锚是
  **同镜首尾**，场景切换在镜间切点，不在镜内 morph。
- 关键帧提示词带动势：顶点姿态+裙摆/发丝动态+轻微运动
  模糊感，禁止静态摆拍词（standing still / posing）。
- 锚点抽帧自动化仍后置（docs/10.5），本设计只用生成锚帧。

## 11.5 Muse 薄适配层：结构化协议 vs 自由文本（批次④已落地，ADR-026）

落地口径见 docs/08「结构化订单/回报/QA 协议」：订单结构化
下发 cues/首尾锚/quality/预算/幂等键/revision/candidateIndex/
anchorRole/verification；回报结构化实际提示词/成本向量/
生成参数/firstLastFrameUsed，自由文本只留提示词润色与
note；QA 逐项 verdict 一致性校验补齐（总判定与逐项矛盾
拒绝，takeId 绑定）。以下为原设计。

结论：**指定结构化，但只结构化「订单与回报的骨架」，
创意内容保持自由文本**。边界三层：

| 层 | 结构化 | 自由文本 |
|---|---|---|
| 订单（平台→Muse） | 订单 id、shotId、stage、cues 节拍表、首尾锚哈希、quality 规格、预算、幂等键、revision | 编译后提示词全文（平台编译产物，Muse 可润色但须回报实际用词） |
| 回报（Muse→平台） | fulfillmentId、素材字节、实际提示词、成本向量、生成参数 | 创作说明/自检叙述（进 note，不进模型） |
| QA 判定 | qualityItems 逐项 verdict、reviewer、frameAsset 哈希 | note 自由文本说明理由 |

理由：
- 现状已半结构化（工具面全结构化），缺的是**订单内容结构化
  下发**：现在 generation_request 只给提示词文本，Muse 在
  聊天里凭记忆复述动作，漂移无从校验。cues/锚/quality 以
  结构化字段进订单，Muse 生成时逐拍对照，回报时逐项判定，
  平台可机器校验覆盖度（动态项缺项拒绝，见 11.2）。
- 自由文本保留在提示词润色与创作判断：模型方言、审美取舍
  不是平台能枚举的，硬结构化会把适配层做厚、把 Muse 降格
  成填表员。实际用词回报保证可追溯（出处即数据）。
- 薄判据不变（docs/08 三条）：结构化协议是平台工具面的一
  部分，任何消费者（人/其它 Agent/自动 API）同面使用，
  平台代码仍不出现 Muse 字样。协议版本随工具面版本，
  skill 声明绑定版本、漂移先报错（既有口径）。
- 不做的：不给 Muse 专属工具、不把 SOP 写进平台、不让
  平台解析聊天自然语言。

## 11.6 产品级专用 skill：需要，与平台/适配层分工

结论：**需要**。docs/08 已预留 skill（SOP）为适配层组成
第一项，但一直没写——这次翻车一半是流程没人管：没验证镜、
整批齐发、单抽交付、QA 只查静态。平台管「非法状态不可
表示」，skill 管「正确顺序与判断标准」，两者不重叠。

落地口径（ADR-028）：skill `airreel-production` v1.0.0 存
适配层侧 `~/workspace/custom-skills/airreel-production/`
（SKILL.md + skill.yaml），绑定平台 v0.1.0 与 ADR-023–028，
开工核对版本与实际工具面、漂移先报错；内容为调研先行→
音乐先行→脚本→双锚关键帧审批→验证镜→多候选分批→挑片→
音乐渲染自检→翻车复盘回写，含提示词词表（节奏动词/上身
三件套/裙摆物理/负面词瘦身/i2v 只写动作分时段/motion
reference 优先）、结构化协议用法与东京闪景复盘。以下为
原设计内容清单：
1. **调研先行**：题材先查社区实践/参考片逐帧拆动作，
   不凭想象编舞；参考只借风格结构，权利边界先声明。
2. **脚本**：动作链先于时长；cues 节拍表逐拍写；
   验证镜指定；景别/构图按题材（舞蹈 600–700‰）。
3. **关键帧**：双锚成对（首锚开头姿势、尾锚 hold 落点）、Air 审批门。
4. **验证镜**：先抽 1 镜，动态 QA 全过才整批；
   不过改 cues/词表，不整批陪葬。
5. **整批生成**：多候选分批（配额节奏）、逐段抽帧自检
   （联系表）、不合格不交付给 Air 先重抽。
6. **挑片**：QA 记录齐全才 select；全 fail 带警告说明。
7. **音乐/渲染/QA**：节拍网格对齐、切点微调、成片自检
   清单（动作/裙摆/节拍/转场）后才给 Air 审。
8. **翻车复盘**：每部片的问题回写 skill 词表与检查项
   （如本次「优雅≠慢」），skill 版本与平台版本绑定声明。

分工一句话：**平台保证做不错（模型/校验/账本），skill
保证做得对（顺序/标准/品味），适配层协议保证传得准
（结构化订单/回报/QA）**。skill 不含平台模型定义，
平台不含 SOP；删 skill 平台测试全绿（薄判据）。

## 11.7 推荐顺序（批准后）

1. **动作节拍表 + quality 动态项**（11.1+11.2）：模型地基，
   一次零兼容改到底，examples 重写，东京闪景脚本按 cues
   重编——先证明模型能表达「舞蹈」。
2. **验证镜 + 多候选挑片流程**（11.3）：流程约束落地，
   东京闪景按新流程重跑验证镜，动作对味再整批。
3. **首尾双锚帧**（11.4）：关键帧双单+订单带锚，
   与第 2 步同批或紧随。
4. **适配层结构化订单**（11.5）：订单字段扩展+回报校验，
   随 1–3 的模型字段自然带出，不单独大改。
5. **专用 skill**（11.6）：最后写，把 1–4 的新流程与本次
   复盘固化成 SOP；先有机制再写手册，避免手册写空气。

待 Air 拍板：① subjectHeightPermille 警告带是否硬拒；
② takesPerShot 默认值（建议 3）与验证镜是否所有生成片
强制；③ skill 存放位置（平台仓 adapter 目录 vs Muse
custom-skills）；④ cloth-physics 命名；⑤ 东京闪景是按新
模型重跑全片，还是先只重跑验证镜看效果。

## 11.8 音乐先行：beat map 派生节拍表（补充，已落地 ADR-027）

Air 补充：舞蹈节拍表应贴合音乐本身，音乐先行——节拍表从
音乐轨分析派生（BPM/乐句/重音/onset），ActionCue 对齐乐句
与重音而非均匀网格。落地口径：

- 模型：`BeatMap{bpm, phrases:[{startBeat, beats,
  accentBeats[], breathBeats[]}]}`（全局拍坐标，时间轴 0
  起；乐句升序不重叠，重音/呼吸拍须在乐句内、升序不重复，
  bpm 须与主时钟一致）。挂在 `clock.beatMap`（脚本声明，
  音乐分析产物）与音乐轨 `musicTrack.beatMap`（交付时
  声明，`music_track_put` 校验 bpm 与脚本 cues 对齐）。
- cue 校验（解析期，clock=music 且有 beatMap）：accent cue
  的全局入拍（镜序×beatsPerShot+atBeat）须落在重音拍；
  hold cue 入拍须落在呼吸停顿拍；cue 拍跨须整段落在同一
  乐句内，跨乐句/落乐句外须显式声明 `cue.crossPhrase:
  true`（声明了却未跨同样拒绝，声明须真实）。flow cue
  不绑重音（流动过渡）。
- 无 beatMap 回退均匀网格校验（既有口径），但标注：
  `script_validate` 返回 `beatMap:"uniform-grid-fallback"`
  + 警告，生成订单 `beatMap:null` 明示未对齐乐句/重音，
  不假装音乐先行。
- 编舞口径（skill SOP 细化）：tempo 呼吸感、accent 后跟
  hold、每镜 2 个动作点不塞满。东京闪景已按此重编：3 个
  20 拍乐句（重音拍=每镜入点、呼吸拍=每镜第 7 拍），每镜
  accent（6 拍动作落点）+ hold（4 拍呼吸定格）。
- 边界：beat map 是音乐分析的结构化声明，平台校验对齐
  不做音频分析本身（onset/乐句检测在适配层/外部工具，
  分析产物以 beatMap 进模型）；offsetTicks 非 0 时分析方
  须把 beatMap 换算到时间轴拍坐标再声明。


## 11.9 生成单元拆分（ADR-029，Air 2026-12-28 批准先优化后台）

验证镜双锚复盘：尾锚选摆幅顶点帧裙摆夸张奇怪；开头姿势→
踮脚磕跟→响指→摇晃裙摆五动作塞一段模型执行不了。落地：
cue>3/accent>2 解析拒绝提示拆生成组段（segment+durationBeats
+segment-seam 缝合校验，docs/10.10）；锚语义首=开头姿势/
动势、尾=hold 落点，动态项改名 anchor-pose-keyframe；
东京闪景验证段拆段 A 3 秒开头+段 B 6 秒提裙晃步，全片 39 秒；
段 A 动作经 Air 2026-12-28 指正为真实链：双臂斜下展开→双手抓裙
两侧提起→交替提腿膝微弯脚尖向下绷脚背、身前微前方轻点地面后
收回（非踢非磕跟）左右重心晃裙摆荡、头低看脚；旧候选作废，
beatMap 按累计入拍重排。
