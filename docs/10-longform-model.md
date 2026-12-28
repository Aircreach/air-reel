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
节拍（对白/旁白/动作判别联合）。镜头 id 全剧唯一。解析期拒绝：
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
- 编译：入/出姿态与切点写入生成提示词（首帧=入姿态、尾帧=
  出姿态），关键帧订单按首帧锚点生成、相邻镜关键帧同姿态
  不同场景成对审批。换选/重抽失效沿匹配边传播（姿态链依赖，
  与 tail-head 同口径）。
- 边界：姿态一致性仍靠生成通道与人工审批，模型只保证结构
  成对与提示词携带，不假装视觉判定（同 10.5）。

## 10.8 视频生成质感检查表（ADR-021）

教训（《东京闪景·夜》镜1 首版）：提示词写「缓缓回眸、温柔微笑、
镜头缓推」，模型产出魅惑慢舞而非优雅轻盈的宅舞——质感靠形容词
自觉必漂移。质感升为模型：生成镜必填 `quality` 规格，编译自动
注入正/负面词，QA 记录逐项判定，不再靠人记性。

检查表十项（domain/quality，单一事实源，QA 与编译共用）：
1. `action-vocabulary` 动作词表具体化：舞步/动作名+方向+速度+
   节拍数结构化声明（movement），禁「优雅地舞动」类空词。
2. `expression-tone` 表情基调：tone 枚举（如 elegant-demure 优雅
   含蓄：低头浅笑偶抬眼，ADR-022），编译注入对应负面词
   （魅惑/扭胯/身体波浪/慢动作/回眸凝视/摸发/弹跳/手势舞）。
3. `full-body-framing` 全身构图头脚完整：bodyFraming 声明，
   full-body 与特写景别组合解析期拒绝。
4. `subject-scale-position` 人物位置大小一致：subjectHeightPermille
   （画面高占比千分比）+ 姿态锚点 screenPosition，相邻镜可比对。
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
10. `cut-on-apex` 动作顶点切点：cutBeat 节拍顶点（ADR-020），
    movement.beats 声明动作落拍。

- 模型：`ShotSpec.quality` 生成镜必填、非生成镜禁止（无生成
  提示词可约束 = 非法状态）；`quality{movement{name,direction,
  speed,beats,description}, tone, bodyFraming,
  subjectHeightPermille, lighting{description,colorTempK?},
  negativeTerms[]}`。解析期校验枚举/范围/组合，指出位置。
- 编译：quality 正面描述（动作词表/基调/构图/光线）与标准
  负面词表（按 tone 与通用项合成）自动进提示词；每镜
  negativeTerms 追加。负面词单一事实源在 domain/quality。
- QA：连续性检查记录增 `qualityItems[{item,verdict}]` 必填
  非空、item 必须在检查表内、不得重复；任一项 drift/fail
  即 needsRetake。工具面 `continuity_record` 以
  `qualityItems: ["item:verdict", …]` 传入，domain 解析校验。
- 边界：检查表保证规格声明与提示词携带、QA 逐项留痕；画面
  是否真达标仍靠人工/视觉 reviewer 判定，不假装自动质检。
