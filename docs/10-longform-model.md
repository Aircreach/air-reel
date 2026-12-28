# 10 长视频业务模型：圣经 / 剧本 IR / 镜头规格 / 锚点图 / Takes / 连续性 QA

Air 2026-12-28 拍板：稍长的视频需要脚本、关键帧，场景要拆成好几份，
还有运镜、人物复用、已有视频接续生成、续集——写成设计并落地后端。
本文是该业务层的设计真相；前端呈现后置（ADR-014），模型先行。

## 10.1 现状与缺口（落地前）

已有地基：意见层/命令日志/提案、角色意见（模板+参考+音色，指纹进
缓存键）、单张关键帧先批门、生成组（一镜头多句共享履约）、履约状态机、
成本账本、多规格 variant、漫剧/切片配方。
缺口：四配方各写各的脚本 schema，无统一剧本 IR；运镜是提示词自由文本；
关键帧只有一张、无首/尾/中间锚点与镜头间连续性边；人物复用只在单项目
内，无跨集圣经（场景/道具/风格/换装）；已有视频接续与续集无模型；
生成候选无 takes（抽卡废片无处安放）；连续性检查无记录模型。

## 10.2 社区痛点与证据等级

证据等级沿 docs/04：长期验证 / 社区实践 / 单项目宣称 / 自家偏好。

- 分镜表是生产单位：镜头号/时长/景别/运镜/画面/台词先行，边想边
  生图必漂移；两分钟漫剧约 20–30 镜（社区实践）。
- 锁角色靠固定描述词 + 参考图（定妆图）+ 局部修正，脸靠图不靠词；
  续集漂移主因是每集重写提示词、重抽定妆图；解法是定妆/风格串/
  场景参考全固定、上集尾帧做下集首帧锚（社区实践）。
- 首尾帧是各生成通道标配，但它是**同一镜头的运镜过渡不是转场**：
  首尾不同场景会生成 morph 而非切镜（社区实践）——模型层必须拒绝
  跨场景首尾帧误用，而不是靠提示词自觉。
- 生成成品率低（有记录的生产约 164 条用 41 条、每条只取数秒，
  单项目宣称）：多候选 + 挑一条进时间轴是常态，成本须全记账。
- 一致性进阶是约束传播：参考带类型角色（角色/场景/风格/道具/机位），
  同场镜头串行保连续、异场并行（单项目宣称，方向与本模型一致）。
- 运镜各通道表达不同（预设名/分段参数/纯提示词语言，社区实践）：
  结构化存储、按通道编译，写一次不重写。

## 10.3 六件模型（落点 domain，纯函数零 IO）

全部是七原语的组合（docs/00.8），不加第八原语：圣经是跨项目意见
实体，IR 是结构意见的规范形，锚点是素材引用 + 连续性边，takes 是
履约结果的候选集，连续性 QA 是检查记录。生产状态（takes/检查记录）
不进意见层冒充项目真相，与履约单同级（ADR-015 口径）。

### 1. 系列圣经 Series Bible（domain/bible）
跨项目版本化意见实体库：`{id, version, characters[], locations[],
props[], style}`。角色含音色/模板/负面约束/参考素材哈希/**换装版本**
（outfits[]，每套独立模板与参考，默认套显式）；场景/道具含描述模板
与参考；风格含风格串/负面约束/参考。内容哈希 = 规范编码哈希
（版本身份），每条目独立指纹。注册表在 store 根（跨项目共享），
同 id 新版本必须递增、旧版本保留可引用（续集钉旧版不被新版偷换）；
项目以意见 `seriesBible{id,version,hash}` 引用。改圣经的失效范围 =
引用了指纹变化条目的镜头（纯函数判定，不全片失效）。

### 2. 剧本 IR（domain/script-ir）
集 → 幕 → 场（locationId，连续性单位）→ 镜（生成/审批最小单位）→
节拍（对白/旁白/动作判别联合；动作节拍是结构化 ActionCue
节拍点，见 10.8）。主时钟 `clock` 随 IR 声明（缺省 narration，
见 10.6）。镜头 id 全剧唯一。解析期拒绝：
未定义角色说台词/出镜、未定义场景/道具/换装、重复 id、空集/幕/场/
镜/节拍、非法运镜/景别枚举、锚点边非法（见 4）。四配方脚本降为
IR 入口：漫剧脚本即 IR 形（圣经 + episodes…acts…scenes…shots…beats，
旧 acts→shots→lines 形零兼容删除）；讲解/生成/切片脚本解析后经
适配函数转 IR 校验再执行，内部只认 IR 一份结构真相。

### 3. 镜头规格 ShotSpec 与提示词编译（domain/script-ir）
每镜结构化：景别（extreme-wide…extreme-close-up）、机位角度、运镜
`{move: static|push-in|pull-out|pan|tilt|track|crane|orbit|handheld,
speed: slow|normal|fast, amplitudePermille}`、动作描述、目标时长
tick、出镜角色与站位（blocking）、道具、画面来源判别联合
（generation/file/code）。`compileShotPrompt(shot, bible, dialect)`
纯函数编译为通道方言（camera-first / subject-first 两方言落地，
新通道加方言不改镜头）：圣经模板/场景/风格串/负面约束自动合成，
运镜写一次换通道不重写。编译产物进生成请求单提示词与哈希，
审批绑定随之生效。

### 4. 锚点图 AnchorGraph（domain/script-ir）
每镜锚点：首/尾/中间关键帧，来源判别联合——已登记素材、上一镜
尾帧（previous-tail）、已有视频尾帧（source-video：素材哈希+时刻，
接续生成）、上集尾帧（prior-episode-tail：素材哈希，续集锚定）。
镜头间连续性边显式：`tail-head`（尾帧接续）/ `same-scene`（同场
延续）/ `cut`（切镜）/ `jump-cut`（跳切）/ `match-action`
（动作匹配：上镜出姿态=本镜入姿态，切点在动作顶点，场景可瞬间
切换）/ `occlusion-wipe`（遮挡转场：手/道具遮满画面瞬间换场景）。校验：tail-head 与
首尾帧锚定要求同场景（locationId 相同），跨场景首尾帧 = morph
误用，解析期拒绝并给出路（改 cut + 同圣经参考）；previous-tail
锚点必须与 tail-head 边一致出现；首镜不得声明 previous-tail；
prior-episode-tail 只许出现在全剧首镜（续集入口唯一）。
接续/续集的实际抽帧在平台动作层（ffmpeg 抽尾帧冻结为素材后回填
锚点哈希），模型只认哈希不认路径。

### 5. Takes 候选（domain/takes）
每镜（生成组）候选集：`{shotId, takes[{id, requestId, assetHash,
mediaKind, cost, deliveredBy, deliveredAtMs}], selectedTakeId}`。
一次请求多次履约 = 多条 take（履约单仍一单一交付，takes 聚合
多单结果）；选中一条进时间轴（场景 visualAsset 由选中 take 决定），
未选留档且成本全进账本（废片不免费）。换选失效范围 = 该镜 +
经 tail-head 边依赖它的下游镜（连续性链），不全片失效。

### 6. 连续性 QA（domain/takes）
检查点记录：`{id, shotId, referenceRole: character|location|style|prop,
referenceAsset, frameAsset, verdict: pending|pass|drift|fail,
reviewer: {kind: human|vision-provider, id}, note, checkedAtMs}`。
先人工批记录；视觉模型是 Provider 接口预留（reviewer.kind 判别，
未接通道不假装自动判定）。drift/fail 触发重抽建议并记账本
（actionKind=continuity-qa），重抽走既有生成请求管线。

## 10.4 工具面与 CLI

service 新增 longform 职责模块，工具定义单一事实源（HTTP/MCP 同面，
便捷路由全覆盖）：`bible_put/bible_get`（注册表版本化）、
`script_validate`（IR 解析+圣经引用校验）、`shot_compile`（方言编译）、
`take_list/take_record/take_select`（候选与换选，返回失效范围）、
`continuity_list/continuity_record`（检查记录，drift 记账）。
写工具带幂等键 + 前置 revision（项目域），与既有口径一致。
CLI：`bible-put/script-validate/shot-compile` 三命令（文件入口）。

## 10.5 边界（如实）

- 视觉连续性自动判定未接（接口预留，人工记录先行）。
- 锚点抽帧动作未自动化：接续/续集锚点由调用方抽尾帧登记素材后
  填哈希，模型校验关系不执行抽帧。
- 讲解/生成/切片脚本的外部语法仍是配方入口形，内部转 IR 校验；
  漫剧外部语法已是 IR 形。统一外部语法触发 = 下一配方立项时评估。
- 圣经参考素材文件导入走既有素材登记（哈希引用），圣经不内嵌字节。
- 前端零改动：分镜表/圣经库/连续性链呈现待 UI 期（ADR-014）。

## 10.6 音乐节拍主时钟（ADR-019）

舞蹈/无对白片没有配音主时钟：纯动作镜此前解析期明拒。主时钟是
可替换的时长来源，不是配音的特例——`clock` 判别联合：
`narration`（对白/旁白合成时长定镜长，既有口径）|
`music{bpm, beatsPerShot, musicPrompt?}`（BPM 网格定镜长：
每镜拍数 × 60/bpm 秒，tick 整数且帧网格对齐，解析期校验；
100 BPM × 10 拍 = 6s = 720000 tick）。

- 模型（domain/music-clock，纯函数）：MusicClock 解析、拍→tick
  精确换算（非整数 tick / 非帧对齐拒绝并给出路）、项目意见
  `musicClock{bpm,beatsPerShot}` 与 `musicTrack{assetHash,bpm,
  offsetTicks,gainPermille}` 投影。音乐轨素材与其它素材同口径：
  内容寻址 + 出处/权利登记，进实际引用集受权利门管。
- 配方路径：漫剧脚本声明 `clock.kind=music` 时每镜一场景、
  动作节拍合法（无对白不假装配音）、字幕只烧声明了字幕的节拍；
  音乐轨文件可选随脚本导入登记（trackFile 含出处），未导入时
  项目停在生成履约阶段，渲染前置检查拒绝无轨渲染（不静默出
  静音片冒充成品）。轨后到经 `music_track_put` 工具面交付
  （字节 + 出处 + 权利，幂等 + 前置 revision），再 resume。
- 渲染：concat 动作载荷含音乐轨哈希/BPM/偏移/增益（换轨只
  失效 concat+qa，不重渲镜头）；concat 把音乐轨按偏移裁切
  与场景音频混音后 loudnorm，QA 时长/响度同既有判定；轨时长
  不足覆盖全片在渲染前置检查拒绝。
- 关键帧批量发单：生成闭环先为全部待生成组发关键帧单再挂起
  （组间独立），聊天中介一次拿到整批订单，不逐镜往返。

## 10.7 动作匹配剪辑：姿态锚点对（ADR-020）

舞蹈/短视频常用手法：场景瞬间切换、动作连贯不断。成立条件
（社区实践）：上镜结尾姿态 = 下镜开头姿态、切点钉在动作最快/
顶点瞬间、人物画面位置与运动方向一致、切点落在音乐节拍顶点。
此前模型只有锚点图与连续性边，姿态接缝靠提示词自觉——分镜
各摆各的姿势，硬切必然跳。本节把接缝升为模型：

- 姿态锚点 `PoseAnchor{poseId, description, screenPosition,
  motionDirection?}`：每镜可声明 `entryPose`（入姿态，首帧锚点）
  与 `exitPose`（出姿态，尾帧锚点）。`match-action` /
  `occlusion-wipe` 边要求上镜 exitPose 与本镜 entryPose 成对：
  同 poseId、同 screenPosition、同 motionDirection；跨场景
  合法且正是目的（与 tail-head 跨场景 morph 拒绝相反：这里
  是剪辑切点不是首尾帧生成过渡）。非匹配边声明 entryPose
  拒绝（姿态对无边承载 = 非法状态）。
- 接缝即舞步 `danceMove{name, description}`：匹配边必填——场景
  切换的接缝本身必须是舞步的一部分（转圈/挥手遮镜/提裙/甩头
  回眸/踏步），不是额外转场特效；非匹配边声明拒绝。编译提示词
  写明该舞步跨切点连续完成、场景在动作中瞬间切换。
- 切点节拍 `cutBeat{kind:"beat-peak", beat}`：匹配边必填，
  beat 为本镜入点在主时钟节拍网格上的拍序（正整数），切点
  绑节拍顶点而非任意时刻；非匹配边声明 cutBeat 拒绝。
  ADR-023 对齐校验：入点 cue（atBeat=0）必须是 accent 重音
  cue（切点钉重音不只是节拍顶点）；music 时钟下 beat 须等于
  镜序×beatsPerShot 的入点全局拍序，不对齐解析期拒绝。
- 编译：入/出姿态与切点写入生成提示词（首帧=入姿态、尾帧=
  出姿态），关键帧订单按首帧锚点生成、相邻镜关键帧同姿态
  不同场景成对审批。换选/重抽失效沿匹配边传播（姿态链依赖，
  与 tail-head 同口径）。
- 边界：姿态一致性仍靠生成通道与人工审批，模型只保证结构
  成对与提示词携带，不假装视觉判定（同 10.5）。

## 10.8 视频生成质感检查表 + 动作节拍表（ADR-021/023）

教训一（《东京闪景·夜》镜1 首版）：提示词写「缓缓回眸、温柔微笑、
镜头缓推」，模型产出魅惑慢舞而非优雅轻盈的宅舞——质感靠形容词
自觉必漂移。教训二（36 秒版）：一镜一个动作摊满 10 拍、负面词
禁弹跳/手势舞，生成结果像「提裙小心走路」不像舞蹈——舞蹈的
「点」（重音/停顿/上身参与）在模型里不存在，提示词补不回来。
质感与动作升为模型：生成镜必填 `quality` 规格，动作是结构化
ActionCue 节拍表，编译自动注入正/负面词，QA 逐项判定。

### 动作节拍表（docs/11.1）

Beat 判别联合：dialogue / narration / action，其中 action 是
`{kind:"action", cue: ActionCue, subtitle?}`，自由文本 action
零兼容删除。`ActionCue{atBeat, beats, name, accent:
accent|flow|hold, body: (feet|skirt|arms|shoulders|head|gaze)[],
direction, description}`：atBeat 本镜内拍位 0 起，beats 占拍
≥1，body 至少一项。校验（解析期）：

- cues 恒升序、不重叠；music 时钟下 atBeat+beats 不超
  beatsPerShot（节拍网格）。
- 舞蹈镜（clock=music 且 visual=generation）至少 2 个 cue、
  至少 1 个 accent、body 并集含 feet 之外至少一项——「一镜一
  动作、上身冻结」解析期拒绝。
- narration 时钟放宽为升序不重叠，atBeat 为顺序位不绑网格，
  action cue 与对白节拍共存，不假装节拍。
- 圣经 style 管「是什么舞」（语汇），cues 管「这一拍做什么」
  （编排），编译合成不重复；改 cue 只失效该镜生成与 QA。

`quality.movement`/MovementSpec 删除、职责并入 cues；speed
枚举改 tempo 节奏语义 `crisp|flowing|held`（干脆落拍/流动
连贯/定格为主），编译用节奏动词（on the beat / accent and
hold），slow=缓慢的慢动作暗示删除。`quality{tempo, tone,
bodyFraming, subjectHeightPermille, lighting{description,
colorTempK?}, negativeTerms[]}`，生成镜必填、非生成镜禁止。

### 检查表十五项（静态十项 + 动态五项）

domain/quality 单一事实源（kind: static|dynamic），QA 与编译
共用：

1. `action-vocabulary` 动作词表具体化：cue 舞步名/方向/节拍表
   结构化声明，禁「优雅地舞动」类空词。
2. `expression-tone` 表情基调：tone 枚举（如 elegant-demure
   优雅含蓄：低头浅笑偶抬眼，ADR-022），编译注入对应负面词。
   ADR-023 负面词瘦身：elegant-demure 只禁真雷区（魅惑/扭胯/
   身体波浪/慢动作抒情/回眸凝视/摸发），弹跳/手势舞等禁活力
   词删除——活力由 cues 正面定义，不靠负面词围堵。
3. `full-body-framing` 全身构图头脚完整：bodyFraming 声明，
   full-body 与特写景别组合解析期拒绝。
4. `subject-scale-position` 人物位置大小一致：
   subjectHeightPermille + 姿态锚点 screenPosition。舞蹈全身
   镜推荐 600–700‰（留白让裙摆展开）；警告带 <500 或 >800
   时编译产物 warnings 与 QA 记录标注景别风险，不硬拒
   （特写镜占比大合法，只对 full-body 标注）。
5. `camera-discipline` 运镜明确：static 即固定机位，编译写明
   禁无意推镜/漂移；非 static 必须声明方向与幅度（既有校验）。
6. `lighting-color` 光线色温统一：lighting 描述 + colorTempK，
   编译注入、跨镜同值可校验。
7. `wardrobe-hair-anchor` 服装发型锚点：圣经角色/换装模板 +
   参考素材（既有），编译负面词含换装/发型变化。
8. `hands-integrity` 手部完整：标准负面词（多余手指/手部畸变/
   手消失）编译自动注入，不靠每镜手写。
9. `background-restraint` 背景不抢戏：标准负面词（乱码文字/
   假招牌/背景喧宾夺主/路人抢镜）自动注入。
10. `cut-on-apex` 动作顶点切点：cutBeat 节拍顶点 + 入点
    accent cue 对齐（ADR-020/023）。
11. `action-density`（动态）每镜动作点数达标（cues 数）；
    编译注入 cues 序列文本。
12. `beat-accent`（动态）有重音/停顿、动作卡拍非匀速；
    编译注入节奏词与 accent 标注。
13. `upper-body`（动态）肩/头/眼神参与、非上身冻结；
    编译注入 body 并集（肩起伏/头倾/眼神调度）。
14. `cloth-physics`（动态）衣摆/裙摆/发丝惯性/滞后/幅度；
    编译注入重量/惯性/滞后半拍描述（裙摆参与时）。
15. `anchor-pose-keyframe`（动态）锚帧姿态正确：首锚=开头
    姿势/动势、尾锚=hold 落点（非摆幅顶点，ADR-029）；
    编译注入锚语义，负面词禁静态摆拍与摆幅顶点夸张帧。

- 编译：`qualityPromptText(quality, cues)` 编译 cues 序列
  （拍位/重音/身体参与）+ 节奏词 + 基调/构图/光线，标准
  负面词表（按 tone 与通用项合成）自动进提示词；每镜
  negativeTerms 追加。负面词单一事实源在 domain/quality。
  编译产物带 `warnings[]`（景别警告带等风险标注）。
- QA：连续性检查记录 `qualityItems[{item,verdict}]` 必填
  非空、item 在检查表内、不得重复；**生成镜必须覆盖全部
  动态五项，缺项拒绝**（剧本意见查不到本镜时按生成镜口径，
  不给绕过口；非生成镜不强制）。任一项 drift/fail 即
  needsRetake。工具面 `continuity_record` 以
  `qualityItems: ["item:verdict", …]` 传入，domain 解析校验；
  记录/列表响应带景别 warnings 标注。
- 边界：检查表保证规格声明与提示词携带、QA 逐项留痕；画面
  是否真达标仍靠人工/视觉 reviewer 判定，不假装自动质检。

## 10.9 验证镜先行 + 多候选挑片 + 首尾双锚（ADR-024/025/026）

批次②③④落地（docs/11.3/11.4/11.5）。骨架不变，流程约束进
模型与状态机，不靠 SOP 自觉：

### 脚本声明（domain/script-ir）

`ScriptIr{clock, verificationShotId?, takesPerShot, episodes}`：
takesPerShot 默认 3（解析期 1–10 整数，脚本/预算声明）；
verificationShotId 在 music 时钟（舞蹈）必填、其余可选，
声明时必须存在且为 generation 镜，解析期校验。生成/漫剧
脚本顶层同名字段经入口进 IR；项目意见 `scriptIr` +
`generationPlan{verificationShotId?, takesPerShot}` 落盘，
resume/渲染门凭此判定，不靠配方内存。

### 验证镜先行 + 多候选（生成闭环状态机）

顺序：整批关键帧双单 → 成对审批 → **只发验证镜 visual
多候选单** → 交付自动 recordTake → QA（takeId 绑定、动态
五项覆盖）→ 挑片 → 验证镜选中 take 的 QA 总判定 pass 且
动态项全 pass 才放行其余镜 visual（service
generation_request 对非验证镜 visual 在未放行时冲突拒绝，
配方停 `awaiting-verification`）→ 其余镜每镜 takesPerShot
候选 → 逐镜 QA+挑片（配方停 `awaiting-selection`）→ 选中
素材回填 → 渲染。无 verificationShotId 的脚本跳过验证段，
多候选+挑片仍强制。

- visual 单以 `candidateIndex`（0 起，< takesPerShot）区分
  候选，幂等/去重按候选位；交付自动记 take（takeId 由
  履约单派生，成本已在交付账本，不重复记账；手工
  take_record 补记仍自记账本）。
- **首条自动选中删除**：selectedTakeId 初始 null；未挑片
  镜头渲染前置拒绝（渲染硬门查 takeSets 与 scriptIr 生成
  镜选中素材一致性），不静默用首条冒充成品。
- 挑片门：take_select 前必须有该 take 的 QA 记录
  （continuity_record 带 takeId，qualityItems 覆盖动态项）；
  最新 QA 动态项未全 pass（含全 fail/pending/drift）允许
  带警告选，须给 reviewer+理由，落 TakeSet.selection
  {takeId, reviewer, reason?, warning, selectedAtMs}，
  不假装合格。换选失效沿 match-action/tail-head 边传播
  （既有口径）。
- 预算门按计划量预留：visual 按 takesPerShot、关键帧按
  双单预估累计（账本实际+待履约预估+剩余计划量×本单
  预估），超预算发单前显式拒绝并报计划量，不静默降候选数。

### 首尾双锚帧

- 关键帧每镜双单：`stage=keyframe` 必须带
  `anchorRole=first-frame|last-frame`。首帧锚 =
  entryPose/首 cue 开头姿势（带起势动势），尾帧锚 =
  exitPose/末 cue hold 落点姿态（动作收住、裙摆沉降，
  不是摆幅/动作顶点——顶点帧裙摆夸张易崩，ADR-029）；
  负面词禁静态摆拍（standing still/posing）。match-action 相邻镜
  尾/首同 poseId 不同场景仍是两张图，成对审批时并排核对。
- 成对审批：`keyframe_propose` 须同时给首/尾两张已交付单
  id（同镜、同提示词哈希口径、anchorRole 一首一尾），
  提案意见 `keyframes[shotId]={first,last}`，场景
  keyframeAsset=首锚、lastKeyframeAsset=尾锚；单张关键帧
  旧形零兼容删除。关键帧门要求双锚齐全且提示词哈希匹配。
- visual 订单携带首尾锚：`anchors{first,last}` 哈希 +
  `referenceAssets[{hash, role: reference|first-frame|
  last-frame}]`。provider caps 必填 `firstLastFrame:
  boolean`（注册表运行时校验同口径）：支持则两锚进
  referenceAssets（anchorMode=first-last）；不支持降级为
  首帧参考 + 尾姿态进提示词（anchorMode=
  first-only-degraded + degradationNote 明示，尾锚哈希仍在
  anchors 留痕，不假装插值）。聊天中介通道能力未声明时
  两锚下发并在 degradationNote 要求回报
  firstLastFrameUsed，回报缺失拒绝。跨场景 morph 拒绝
  口径不变：双锚是同镜首尾，场景切换在镜间切点。

### 结构化订单/回报/QA（docs/08 协议面）

订单（GenerationRequest）结构化字段：shotId、stage、
candidateIndex、anchorRole、verification、cues 节拍表、
quality 规格、anchors/referenceAssets 角色哈希、预算快照、
幂等键、baseRevision、anchorMode/degradationNote；编译
提示词全文为自由文本（可润色）。回报（fulfillment_deliver）
结构化：实际提示词 actualPrompt（进 provenance.prompt，
订单提示词哈希留痕）、成本向量、生成参数 params、
firstLastFrameUsed；自由文本只留 note。QA 逐项 verdict
一致性校验：总判定 pass 与任一 qualityItem
drift/fail/pending 矛盾拒绝；drift/fail 总判定与逐项全
pass 矛盾拒绝。落盘履约单/交付/takeSet/连续性记录解析期
全字段校验，旧形作废重建。

### 边界（如实）

- QA 仍人工/外部 reviewer 记录，平台不假装自动视觉判定；
  验证镜放行只认结构化 QA 记录，不认口头通过。
- 锚点抽帧自动化仍后置（10.5）；双锚只用生成锚帧。
- 配方回填选中素材走作者层命令；take_select 的时间轴提案
  供手工流程，配方 resume 回填后旧提案可能过期需重提。

### 音乐先行 beat map（ADR-027）

`BeatMap{bpm, phrases[{startBeat, beats, accentBeats[],
breathBeats[]}]}` 挂 clock 与 musicTrack（全局时间轴拍
坐标）。有 beatMap 时解析期校验 cue 对齐：accent 入拍∈
重音拍、hold 入拍∈呼吸拍、cue 整段落同一乐句（跨乐句须
`cue.crossPhrase` 显式声明且真实）；无 beatMap 回退均匀
网格并标注（script_validate 状态 + 订单 beatMap:null）。
平台只验对齐不做音频分析；东京闪景每镜 accent+hold 两
动作点、tempo 呼吸感。详见 docs/11.8。

## 10.10 生成单元拆分与生成组缝合（ADR-029）

一个生成单元只承载一个动作乐句：generation 镜 action cue
>3 或 accent cue >2 解析期拒绝并提示拆分（复杂度超限不靠
提示词硬塞，模型一段只执行得了一个乐句）；cue 达上限 3 时
编译 warnings 标注接近拆分线。复杂动作链在脚本层拆成
生成组连续段：`segment{groupId,index}`（index 自 0 升序、
同组连续不被插入）+ `durationBeats`（music 时钟段拍数，
1..beatsPerShot，缺省整镜；段可短于整镜如开头段 5 拍）。
段间缝合条件解析期校验：同场景同构图（location/framing/
camera/subjectHeight 一致）、continuity=`segment-seam`、
锚帧链（上段 exitPose=下段 entryPose 同 poseId/位置/方向）、
cutBeat=累计入拍且入点 accent cue（接缝顶点切）、danceMove
声明接缝动作。全局拍坐标改累计入拍（`shotStartBeats`），
beatMap 对齐/cutBeat 不再假定均匀镜长；配方镜长按
durationBeats 换算。锚帧语义修正（同 ADR）：首锚=开头
姿势/动势、尾锚=hold 落点姿态，动态项
`motion-apex-keyframe` 零兼容改名 `anchor-pose-keyframe`。

## 10.11 救场/参考图组/失败策略/seed（ADR-030）

见 docs/12.1 与 ADR-030：TimeRemap 变速曲线+handle+补帧进
渲染管线；referenceSet 参考图组+caps 子集降级；FailureClass
+重试策略表；seedControl/actualSeed 复现声明。
