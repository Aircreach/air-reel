// tools：工具定义单一事实源。字段规格同时派生 JSON Schema（MCP/HTTP 声明）
// 与运行时解析（跨边界校验），HTTP 面与 MCP 面共用同一份定义。
// 【炫技标注】规格派生消灭"schema 一份、校验一份、两面各一份"的漂移类别。
import {
  err,
  frameRate,
  ok,
  parseCommandId,
  parseProjectId,
  parseProposalId,
  parseSeed,
  type CommandId,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import {
  commandSchema,
  isAssetRights,
  parseEditIntent,
  validateCanvasDimensions,
  type Command,
  type EditIntent,
  type ProjectMeta,
  type Proposal,
} from "@aircreach/air-reel-domain";
import type { AirReelService } from "./service.js";

type FieldType = "string" | "integer" | "boolean" | "string[]" | "commands" | "intents" | "script";
interface FieldSpec {
  readonly type: FieldType;
  readonly required: boolean;
  readonly description: string;
}
type FieldSpecs = Readonly<Record<string, FieldSpec>>;
type ParsedInput = Readonly<Record<string, unknown>>;

export interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly inputSchema: JsonValue;
  readonly execute: (service: AirReelService, rawInput: unknown) => Promise<Result<JsonValue>>;
}

const fieldJsonSchema = (spec: FieldSpec): JsonValue => {
  switch (spec.type) {
    case "string":
      return { type: "string", description: spec.description };
    case "integer":
      return { type: "integer", description: spec.description };
    case "boolean":
      return { type: "boolean", description: spec.description };
    case "script":
      return {
        type: "object",
        description: spec.description,
      };
    case "string[]":
      return { type: "array", items: { type: "string" }, description: spec.description };
    case "commands":
      return {
        type: "array",
        description: spec.description,
        items: {
          type: "object",
          description: "命令（add-layer/remove-layer，见 domain commandSchema）",
        },
      };
    case "intents":
      return {
        type: "array",
        description: spec.description,
        items: {
          type: "object",
          description: "编辑意图（move-scene/trim-scene/split-scene/delete-scene/edit-subtitle/edit-narration）",
        },
      };
  }
};

function parseInput(fields: FieldSpecs, raw: unknown): Result<ParsedInput> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return err({ kind: "validation", message: "工具输入必须是对象" });
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(key in fields)) {
      return err({ kind: "validation", message: `未知字段: ${key}` });
    }
  }
  const out: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(fields)) {
    const value = record[name];
    if (value === undefined) {
      if (spec.required) return err({ kind: "validation", message: `缺必填字段: ${name}` });
      continue;
    }
    switch (spec.type) {
      case "string":
        if (typeof value !== "string" || value === "") {
          return err({ kind: "validation", message: `${name} 必须是非空字符串` });
        }
        out[name] = value;
        break;
      case "integer":
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
          return err({ kind: "validation", message: `${name} 必须是非负整数` });
        }
        out[name] = value;
        break;
      case "boolean":
        if (typeof value !== "boolean") {
          return err({ kind: "validation", message: `${name} 必须是布尔` });
        }
        out[name] = value;
        break;
      case "script":
        // 脚本深校验在配方包运行时解析；工具面只保证 JSON 对象信封。
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return err({ kind: "validation", message: `${name} 必须是脚本对象` });
        }
        out[name] = value;
        break;
      case "string[]":
        if (!Array.isArray(value) || !value.every((v) => typeof v === "string" && v !== "")) {
          return err({ kind: "validation", message: `${name} 必须是非空字符串数组` });
        }
        out[name] = value;
        break;
      case "commands": {
        if (!Array.isArray(value) || value.length === 0) {
          return err({ kind: "validation", message: `${name} 必须是非空命令数组` });
        }
        const commands: Command[] = [];
        for (const item of value) {
          const parsed = commandSchema.parse(item);
          if (!parsed.ok) return parsed;
          commands.push(parsed.value);
        }
        out[name] = commands;
        break;
      }
      case "intents": {
        if (!Array.isArray(value) || value.length === 0) {
          return err({ kind: "validation", message: `${name} 必须是非空编辑意图数组` });
        }
        const intents: EditIntent[] = [];
        for (const item of value) {
          const parsed = parseEditIntent(item);
          if (!parsed.ok) return parsed;
          intents.push(parsed.value);
        }
        out[name] = intents;
        break;
      }
    }
  }
  return ok(out);
}

function defineTool(
  name: string,
  description: string,
  readOnly: boolean,
  fields: FieldSpecs,
  run: (service: AirReelService, input: ParsedInput) => Promise<Result<JsonValue>>,
): ToolDef {
  return {
    name,
    description,
    readOnly,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(fields).map(([k, spec]) => [k, fieldJsonSchema(spec)]),
      ),
      required: Object.entries(fields)
        .filter(([, spec]) => spec.required)
        .map(([k]) => k),
      additionalProperties: false,
    },
    execute: async (service, rawInput) => {
      const parsed = parseInput(fields, rawInput);
      return parsed.ok ? run(service, parsed.value) : parsed;
    },
  };
}

const projectField: FieldSpec = { type: "string", required: true, description: "项目 id" };
const writeFields = {
  idempotencyKey: {
    type: "string",
    required: true,
    description: "幂等键：同键同请求返回原结果，不重复执行",
  },
  expectedRevision: {
    type: "integer",
    required: true,
    description: "前置 revision：与当前不一致则冲突拒绝",
  },
} as const satisfies FieldSpecs;

const str = (input: ParsedInput, name: string): string => input[name] as string;

/**
 * 输出文件名唯一校验（工具面 render 与 CLI recipe/gen-* 共用）：
 * 单段 *.mp4 文件名，拒路径穿越/分隔符/隐藏文件。
 */
export function validateOutputName(outputName: string): Result<string> {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/.test(outputName) && !outputName.includes("..")
    ? ok(outputName)
    : err({ kind: "validation", message: `outputName 不合法（须为单段 *.mp4 文件名）: ${outputName}` });
}
const int = (input: ParsedInput, name: string): number => input[name] as number;

/** 配方工具便捷路由注入的 projectId 须与 script.projectId 一致（防打错项目）。 */
const recipeProjectMatches = (input: ParsedInput): Result<true> => {
  const projectId = input["projectId"] as string | undefined;
  if (projectId === undefined) return ok(true);
  const script = input["script"] as Record<string, unknown>;
  return script["projectId"] === projectId
    ? ok(true)
    : err({
        kind: "validation",
        message: `projectId ${projectId} 与 script.projectId ${String(script["projectId"])} 不一致`,
      });
};

export const toolDefs: readonly ToolDef[] = [
  defineTool("status", "项目状态：revision/哈希/场景/提案/任务", true, { projectId: projectField },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      return id.ok ? service.status(id.value) : id;
    }),
  defineTool("preview", "预览数据：场景/字幕时间轴与最新联系表路径（可带 variant）", true,
    {
      projectId: projectField,
      variant: { type: "string", required: false, description: "变体名（意见层声明），省略=基础规格" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const variant = input["variant"] as string | undefined;
      return service.preview(id.value, variant ?? null);
    }),
  defineTool("timeline", "Timeline 投影：画面/配音/字幕三轨 tick 布局、来源/锁定、共享选中与 revision",
    true,
    {
      projectId: projectField,
      variant: { type: "string", required: false, description: "变体名，省略=基础规格" },
      sceneId: { type: "string", required: false, description: "选中场景 id" },
      playheadTick: { type: "integer", required: false, description: "播放头 tick" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.timeline(id.value, {
        variant: (input["variant"] as string | undefined) ?? null,
        sceneId: (input["sceneId"] as string | undefined) ?? null,
        playheadTick: (input["playheadTick"] as number | undefined) ?? null,
      });
    }),
  defineTool("transcript", "Transcript 投影：逐句逐词对齐（无词界降级句级标注）、待重配音标记、共享选中",
    true,
    {
      projectId: projectField,
      variant: { type: "string", required: false, description: "变体名，省略=基础规格" },
      sceneId: { type: "string", required: false, description: "选中场景 id" },
      playheadTick: { type: "integer", required: false, description: "播放头 tick" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.transcript(id.value, {
        variant: (input["variant"] as string | undefined) ?? null,
        sceneId: (input["sceneId"] as string | undefined) ?? null,
        playheadTick: (input["playheadTick"] as number | undefined) ?? null,
      });
    }),
  defineTool("qa", "最近一次渲染的 QA 结论（逐项判定与阈值）", true, { projectId: projectField },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      return id.ok ? service.qa(id.value) : id;
    }),
  defineTool("cost_report", "成本报告：素材出处向量 + 账本实际/偏差 + 预算 + 下次渲染区间（带来源）", true, { projectId: projectField },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      return id.ok ? service.costReport(id.value) : id;
    }),
  defineTool("proposal_diff", "提案 diff：命令逐条 + 改前/改后场景与联系表对照", true,
    {
      projectId: projectField,
      proposalId: { type: "string", required: true, description: "提案 id" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const proposalId = parseProposalId(str(input, "proposalId"));
      return proposalId.ok ? service.proposalDiff(id.value, proposalId.value) : proposalId;
    }),
  defineTool(
    "create_project",
    "创建项目（画布/帧率/种子）",
    false,
    {
      projectId: projectField,
      title: { type: "string", required: true, description: "项目标题" },
      seed: { type: "string", required: true, description: "确定性种子" },
      width: { type: "integer", required: true, description: "画布宽" },
      height: { type: "integer", required: true, description: "画布高" },
      fpsNum: { type: "integer", required: true, description: "帧率分子" },
      fpsDen: { type: "integer", required: true, description: "帧率分母" },
      idempotencyKey: writeFields.idempotencyKey,
      expectedRevision: writeFields.expectedRevision,
    },
    async (service, input) => {
      if (int(input, "expectedRevision") !== 0) {
        return err({ kind: "validation", message: "create_project 的 expectedRevision 必须为 0" });
      }
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const seed = parseSeed(str(input, "seed"));
      if (!seed.ok) return seed;
      const rate = frameRate(int(input, "fpsNum"), int(input, "fpsDen"));
      if (!rate.ok) return rate;
      const width = int(input, "width");
      const height = int(input, "height");
      const dims = validateCanvasDimensions(width, height);
      if (!dims.ok) return dims;
      const meta: ProjectMeta = {
        id: id.value,
        title: str(input, "title"),
        seed: seed.value,
        canvas: { width, height, frameRate: rate.value },
      };
      return service.createProject(meta, str(input, "idempotencyKey"));
    },
  ),
  defineTool(
    "propose",
    "提交提案（命令集，待审批）",
    false,
    {
      projectId: projectField,
      proposalId: { type: "string", required: true, description: "提案 id" },
      author: { type: "string", required: true, description: "提案作者" },
      commands: { type: "commands", required: true, description: "命令集（add-layer/remove-layer）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const proposalId = parseProposalId(str(input, "proposalId"));
      if (!proposalId.ok) return proposalId;
      const proposal: Proposal<"proposed"> = {
        id: proposalId.value,
        baseRevision: int(input, "expectedRevision"),
        author: str(input, "author"),
        commands: input["commands"] as readonly Command[],
        acceptedCommandIds: [],
        status: "proposed",
      };
      return service.propose(
        id.value,
        proposal,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    },
  ),
  defineTool(
    "edit_propose",
    "编辑意图生成提案（移动/裁剪/分割/删句/改字幕/改配音，每意图一命令，待审批可部分接受）",
    false,
    {
      projectId: projectField,
      author: { type: "string", required: true, description: "提案作者" },
      intents: { type: "intents", required: true, description: "编辑意图数组" },
      variant: { type: "string", required: false, description: "变体名，省略=基础规格" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.editPropose(
        id.value,
        input["intents"] as readonly EditIntent[],
        str(input, "author"),
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        (input["variant"] as string | undefined) ?? null,
      );
    },
  ),
  defineTool(
    "approve",
    "审批提案（绑定提案哈希）",
    false,
    {
      projectId: projectField,
      proposalId: { type: "string", required: true, description: "提案 id" },
      expectedHash: { type: "string", required: true, description: "提案哈希（status 可查）" },
      approver: { type: "string", required: false, description: "审批人（默认 local-user）" },
      approvedAtMs: { type: "integer", required: false, description: "审批时刻毫秒（默认服务端时钟）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const proposalId = parseProposalId(str(input, "proposalId"));
      if (!proposalId.ok) return proposalId;
      return service.approve(
        id.value,
        proposalId.value,
        str(input, "expectedHash"),
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        (input["approver"] as string | undefined) ?? "local-user",
        input["approvedAtMs"] as number | undefined,
      );
    },
  ),
  defineTool(
    "apply",
    "应用已审批提案；带 acceptedCommandIds 为部分接受（剩余重验，冲突失效）",
    false,
    {
      projectId: projectField,
      proposalId: { type: "string", required: true, description: "提案 id" },
      acceptedCommandIds: {
        type: "string[]",
        required: false,
        description: "部分接受的命令 id 子集；省略=全部应用",
      },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const proposalId = parseProposalId(str(input, "proposalId"));
      if (!proposalId.ok) return proposalId;
      let accepted: readonly CommandId[] | null = null;
      const rawAccepted = input["acceptedCommandIds"];
      if (rawAccepted !== undefined) {
        const parsedIds: CommandId[] = [];
        for (const item of rawAccepted as readonly string[]) {
          const parsed = parseCommandId(item);
          if (!parsed.ok) return parsed;
          parsedIds.push(parsed.value);
        }
        accepted = parsedIds;
      }
      return service.apply(
        id.value,
        proposalId.value,
        accepted,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    },
  ),
  defineTool(
    "reject",
    "拒绝提案（命令保留供审计）",
    false,
    {
      projectId: projectField,
      proposalId: { type: "string", required: true, description: "提案 id" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const proposalId = parseProposalId(str(input, "proposalId"));
      if (!proposalId.ok) return proposalId;
      return service.reject(
        id.value,
        proposalId.value,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    },
  ),
  defineTool(
    "render",
    "启动渲染任务（异步，status 轮询，cancel 可取消）",
    false,
    {
      projectId: projectField,
      outputName: {
        type: "string",
        required: false,
        description: "输出文件名（*.mp4，落在项目 renders 目录）",
      },
      variant: { type: "string", required: false, description: "变体名（多规格派生），省略=基础规格" },
      providerId: {
        type: "string",
        required: false,
        description: "指定渲染 Provider（与项目 runtime 锁定冲突时拒绝）",
      },
      proposalId: {
        type: "string",
        required: false,
        description: "提案预览渲染：模拟应用后渲染改后联系表，不落日志",
      },
      licenseRequirement: {
        type: "string",
        required: false,
        description: "any | permissive-only（硬过滤受限许可通道）",
      },
      rightsRequirement: {
        type: "string",
        required: false,
        description: "any | commercial-confirmed（硬过滤权利未明示通道）",
      },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const outputNameResult = validateOutputName(
        (input["outputName"] as string | undefined) ?? "render.mp4");
      if (!outputNameResult.ok) return outputNameResult;
      const outputName = outputNameResult.value;
      const licenseRequirement = input["licenseRequirement"] as string | undefined;
      if (
        licenseRequirement !== undefined &&
        licenseRequirement !== "any" &&
        licenseRequirement !== "permissive-only"
      ) {
        return err({ kind: "validation", message: `licenseRequirement 不合法: ${licenseRequirement}` });
      }
      const rightsRequirement = input["rightsRequirement"] as string | undefined;
      if (
        rightsRequirement !== undefined &&
        rightsRequirement !== "any" &&
        rightsRequirement !== "commercial-confirmed"
      ) {
        return err({ kind: "validation", message: `rightsRequirement 不合法: ${rightsRequirement}` });
      }
      let proposalId;
      const rawProposalId = input["proposalId"] as string | undefined;
      if (rawProposalId !== undefined) {
        const parsed = parseProposalId(rawProposalId);
        if (!parsed.ok) return parsed;
        proposalId = parsed.value;
      }
      return service.render(
        id.value,
        outputName,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        {
          variant: (input["variant"] as string | undefined) ?? null,
          ...((input["providerId"] as string | undefined)
            ? { providerId: input["providerId"] as string }
            : {}),
          ...(proposalId ? { proposalId } : {}),
          licenseRequirement: (licenseRequirement as "any" | "permissive-only" | undefined) ?? "any",
          rightsRequirement:
            (rightsRequirement as "any" | "commercial-confirmed" | undefined) ?? "any",
        },
      );
    },
  ),
  defineTool(
    "cancel",
    "取消运行中的渲染任务",
    false,
    {
      projectId: projectField,
      jobId: { type: "string", required: true, description: "任务 id（render 返回）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.cancel(
        id.value,
        str(input, "jobId"),
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    },
  ),
  defineTool("fulfillments", "生成履约单列表（待履约/已交付/拒绝/过期/取消，懒过期扫）", true,
    {
      projectId: projectField,
      status: { type: "string", required: false, description: "按状态过滤 requested|fulfilled|rejected|expired|cancelled" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const status = input["status"] as string | undefined;
      if (status !== undefined &&
          !["requested", "fulfilled", "rejected", "expired", "cancelled"].includes(status)) {
        return err({ kind: "validation", message: `status 不合法: ${status}` });
      }
      return service.fulfillments(id.value, status ?? null);
    }),
  defineTool("generation_queue", "串行生成队列状态（ADR-031：队头/位置/in-flight/退避等待/失败次数，聊天中介一次只发一个）", true,
    { projectId: projectField },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.generationQueueStatus(id.value);
    }),
  defineTool("generation_claim_next", "领取串行队列队头单开始生成（ADR-031：已有 in-flight 或队头退避中冲突拒绝；空队 claimed=null；未领取不得生成）", false,
    {
      projectId: projectField,
      claimedBy: { type: "string", required: true, description: "领取者标识（适配层）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.claimNextGeneration(id.value, str(input, "claimedBy"),
        str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
  defineTool("generation_report_failure", "回报生成失败（ADR-031：503/transport 指数退避回队头重试，超上限/policy 等转 rejected 上报人）", false,
    {
      projectId: projectField,
      fulfillmentId: { type: "string", required: true, description: "履约单 id" },
      detail: { type: "string", required: true, description: "失败详情（错误文本）" },
      statusCode: { type: "integer", required: false, description: "HTTP 状态码（如 503/429），供失败分类" },
      reportedBy: { type: "string", required: true, description: "回报者标识" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.reportGenerationFailure(id.value, str(input, "fulfillmentId"),
        str(input, "detail"),
        input["statusCode"] !== undefined ? int(input, "statusCode") : null,
        str(input, "reportedBy"), str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
  defineTool("generation_request",
    "发生成结构化请求单（协商选 Provider、双锚关键帧门、验证镜门、预算按 takesPerShot 预留；订单下发 cues/quality/首尾锚哈希/预算/幂等键/revision；聊天中介挂起等交付）",
    false,
    {
      projectId: projectField,
      sceneId: { type: "string", required: true, description: "场景 id（须有 generation 规格）" },
      stage: { type: "string", required: true, description: "keyframe | visual" },
      candidateIndex: { type: "integer", required: false, description: "visual 候选位 0 起（< takesPerShot，默认 0；keyframe 禁止）" },
      anchorRole: { type: "string", required: false, description: "keyframe 双单锚角色 first-frame|last-frame（stage=keyframe 必填，visual 禁止）" },
      providerId: { type: "string", required: false, description: "指定生成 Provider；省略=协商选择" },
      variant: { type: "string", required: false, description: "变体名（画幅），省略=基础规格" },
      ttlMs: { type: "integer", required: false, description: "履约有效期毫秒（默认 24h）" },
      rightsRequirement: { type: "string", required: false, description: "any | commercial-confirmed" },
      licenseRequirement: { type: "string", required: false, description: "any | permissive-only" },
      fulfillments: { type: "string[]", required: false, description: "允许的履约方式 automatic-api|chat-mediated|manual-upload" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const stage = str(input, "stage");
      if (stage !== "keyframe" && stage !== "visual") {
        return err({ kind: "validation", message: `stage 不合法: ${stage}` });
      }
      const anchorRole = input["anchorRole"] as string | undefined;
      if (anchorRole !== undefined && anchorRole !== "first-frame" && anchorRole !== "last-frame") {
        return err({ kind: "validation", message: `anchorRole 必须是 first-frame|last-frame: ${anchorRole}` });
      }
      const rights = input["rightsRequirement"] as string | undefined;
      if (rights !== undefined && rights !== "any" && rights !== "commercial-confirmed") {
        return err({ kind: "validation", message: `rightsRequirement 不合法: ${rights}` });
      }
      const license = input["licenseRequirement"] as string | undefined;
      if (license !== undefined && license !== "any" && license !== "permissive-only") {
        return err({ kind: "validation", message: `licenseRequirement 不合法: ${license}` });
      }
      const fulfillments = input["fulfillments"] as readonly string[] | undefined;
      if (fulfillments !== undefined &&
          !fulfillments.every((f) => ["automatic-api", "chat-mediated", "manual-upload"].includes(f))) {
        return err({ kind: "validation", message: "fulfillments 含不合法履约方式" });
      }
      return service.requestGeneration(
        id.value,
        {
          sceneId: str(input, "sceneId"),
          stage,
          ...(input["candidateIndex"] !== undefined
            ? { candidateIndex: int(input, "candidateIndex") } : {}),
          ...(anchorRole ? { anchorRole: anchorRole as "first-frame" | "last-frame" } : {}),
          ...((input["providerId"] as string | undefined)
            ? { providerId: input["providerId"] as string } : {}),
          variant: (input["variant"] as string | undefined) ?? null,
          ...(input["ttlMs"] !== undefined ? { ttlMs: int(input, "ttlMs") } : {}),
          rightsRequirement: (rights as "any" | "commercial-confirmed" | undefined) ?? "any",
          licenseRequirement: (license as "any" | "permissive-only" | undefined) ?? "any",
          ...(fulfillments
            ? { fulfillments: fulfillments as readonly ("automatic-api" | "chat-mediated" | "manual-upload")[] }
            : {}),
        },
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    }),
  defineTool("fulfillment_deliver",
    "结构化回报交付生成结果（字节 base64 或已登记素材哈希；实际提示词/成本向量/生成参数/firstLastFrameUsed 结构化，note 自由文本；冻结素材+出处+账本，visual 自动记 take，幂等）",
    false,
    {
      projectId: projectField,
      fulfillmentId: { type: "string", required: true, description: "履约单 id（generation_request 返回）" },
      bytesBase64: { type: "string", required: false, description: "生成结果字节 base64" },
      assetHash: { type: "string", required: false, description: "已登记素材哈希（与 bytesBase64 二选一）" },
      mediaType: { type: "string", required: false, description: "字节交付的媒体类型，如 image/png" },
      license: { type: "string", required: true, description: "产出物许可声明（出处即数据）" },
      rights: {
        type: "string", required: true,
        description: "产出权利状态 commercial-confirmed|unconfirmed|unknown（必填，如实标注）",
      },
      deliveredBy: { type: "string", required: true, description: "交付者标识" },
      costCurrencyMinor: { type: "integer", required: false, description: "实际货币成本（最小单位，默认=预估）" },
      costQuotaUnits: { type: "integer", required: false, description: "实际配额（图片张数/视频段数，默认=预估）" },
      costWallClockMs: { type: "integer", required: false, description: "实际墙钟毫秒（默认=预估）" },
      actualPrompt: { type: "string", required: false, description: "实际使用提示词（润色后用词必填回报；省略=订单提示词未润色）" },
      params: { type: "string[]", required: false, description: "生成参数 key=value 数组（如 model=…/seed=…；系统字段不许覆盖）" },
      firstLastFrameUsed: { type: "boolean", required: false, description: "是否实际使用尾帧锚（聊天中介双锚单必填如实声明）" },
      actualSeed: { type: "string", required: false, description: "实际种子（ADR-030；省略=通道无 seed 明示 null）" },
      note: { type: "string", required: false, description: "自由文本创作说明/自检叙述" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const rights = str(input, "rights");
      if (!isAssetRights(rights)) {
        return err({
          kind: "validation",
          message: `rights 不合法: ${rights}（须为 commercial-confirmed|unconfirmed|unknown）`,
        });
      }
      // 实际成本逐维可选：只传给出的维度，缺省维由 service 回填预估，
      // 不在此把缺省维写成 0 冒充实测。
      const cost: { currencyMinor?: number; quotaUnits?: number; wallClockMs?: number } = {};
      if (input["costCurrencyMinor"] !== undefined) cost.currencyMinor = int(input, "costCurrencyMinor");
      if (input["costQuotaUnits"] !== undefined) cost.quotaUnits = int(input, "costQuotaUnits");
      if (input["costWallClockMs"] !== undefined) cost.wallClockMs = int(input, "costWallClockMs");
      const params: Record<string, string> = {};
      for (const entry of (input["params"] as readonly string[] | undefined) ?? []) {
        const eq = entry.indexOf("=");
        if (eq <= 0) {
          return err({ kind: "validation", message: `params 项须为 key=value: ${entry}` });
        }
        params[entry.slice(0, eq)] = entry.slice(eq + 1);
      }
      return service.deliverFulfillment(
        id.value,
        str(input, "fulfillmentId"),
        {
          ...((input["bytesBase64"] as string | undefined)
            ? { bytesBase64: input["bytesBase64"] as string } : {}),
          ...((input["assetHash"] as string | undefined)
            ? { assetHash: input["assetHash"] as string } : {}),
          ...((input["mediaType"] as string | undefined)
            ? { mediaType: input["mediaType"] as string } : {}),
          license: str(input, "license"),
          rights,
          deliveredBy: str(input, "deliveredBy"),
          ...(Object.keys(cost).length > 0 ? { cost } : {}),
          ...(Object.keys(params).length > 0 ? { params } : {}),
          ...((input["actualPrompt"] as string | undefined)
            ? { actualPrompt: input["actualPrompt"] as string } : {}),
          ...(input["firstLastFrameUsed"] !== undefined
            ? { firstLastFrameUsed: input["firstLastFrameUsed"] as boolean } : {}),
          ...((input["actualSeed"] as string | undefined)
            ? { actualSeed: input["actualSeed"] as string } : {}),
          ...((input["note"] as string | undefined)
            ? { note: input["note"] as string } : {}),
        },
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    }),
  defineTool("fulfillment_reject", "拒绝履约单（终态，保留审计；改提示词后重发新单）", false,
    {
      projectId: projectField,
      fulfillmentId: { type: "string", required: true, description: "履约单 id" },
      reason: { type: "string", required: true, description: "拒绝原因" },
      rejectedBy: { type: "string", required: true, description: "拒绝者" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.rejectFulfillment(
        id.value, str(input, "fulfillmentId"), str(input, "reason"),
        str(input, "rejectedBy"), str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    }),
  defineTool("fulfillment_cancel", "取消待履约单（终态，保留审计）", false,
    {
      projectId: projectField,
      fulfillmentId: { type: "string", required: true, description: "履约单 id" },
      reason: { type: "string", required: true, description: "取消原因" },
      cancelledBy: { type: "string", required: true, description: "取消者" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.cancelFulfillment(
        id.value, str(input, "fulfillmentId"), str(input, "reason"),
        str(input, "cancelledBy"), str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
      );
    }),
  defineTool("keyframe_propose",
    "已交付首尾双锚关键帧成对做成提案待审批（双单同镜一首一尾；approve 绑定哈希+审批人+时间，apply 后放行 visual）",
    false,
    {
      projectId: projectField,
      firstFulfillmentId: { type: "string", required: true, description: "已交付首帧锚关键帧履约单 id（anchorRole=first-frame）" },
      lastFulfillmentId: { type: "string", required: true, description: "已交付尾帧锚关键帧履约单 id（anchorRole=last-frame）" },
      author: { type: "string", required: true, description: "提案作者" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.keyframePropose(
        id.value, str(input, "firstFulfillmentId"), str(input, "lastFulfillmentId"),
        str(input, "author"), str(input, "idempotencyKey"), int(input, "expectedRevision"),
      );
    }),
  defineTool("comic_drama_recipe",
    "漫剧配方：系列圣经+剧本 IR（集/幕/场/镜/节拍）→多音色配音主时钟→镜头规格编译→生成组关键帧先批→混排多规格→QA（创建新项目，expectedRevision=0；生成待履约/待审批/待验证镜/待挑片时返回 awaiting-*，外部交付+审批+QA+挑片后 generation_resume）",
    false,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入，须与 script.projectId 一致）" },
      script: { type: "script", required: true, description: "漫剧剧本 JSON（bible/episodes IR 形，文件引用限制在 store 根内）" },
      outputName: { type: "string", required: false, description: "输出文件名（*.mp4）" },
      approver: { type: "string", required: false, description: "关键帧代批审批人（须与作者不同；省略停待审批）" },
      autoApprove: { type: "boolean", required: false, description: "显式自批关键帧（留痕）" },
      author: { type: "string", required: false, description: "配方作者（默认 recipe）" },
      ...writeFields,
    },
    async (service, input) => {
      const matches = recipeProjectMatches(input);
      if (!matches.ok) return matches;
      const outputName = input["outputName"] as string | undefined;
      if (outputName !== undefined) {
        const checked = validateOutputName(outputName);
        if (!checked.ok) return checked;
      }
      return service.runRecipe(
        "comic-drama",
        input["script"] as JsonValue,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        {
          ...(outputName ? { outputName } : {}),
          ...((input["approver"] as string | undefined)
            ? { approver: input["approver"] as string } : {}),
          ...(input["autoApprove"] !== undefined
            ? { autoApprove: input["autoApprove"] as boolean } : {}),
          ...((input["author"] as string | undefined)
            ? { author: input["author"] as string } : {}),
        },
      );
    }),
  defineTool("clip_recipe",
    "切片配方：导入长视频（权利声明必填）→tick 选段→每条 variant 裁切/竖屏重构图→外挂字幕或无字幕→QA（创建新项目，expectedRevision=0；不做 ASR）",
    false,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入，须与 script.projectId 一致）" },
      script: { type: "script", required: true, description: "切片脚本 JSON（source/clips，源文件限制在 store 根内）" },
      author: { type: "string", required: false, description: "配方作者（默认 recipe）" },
      ...writeFields,
    },
    async (service, input) => {
      const matches = recipeProjectMatches(input);
      if (!matches.ok) return matches;
      return service.runRecipe(
        "clip",
        input["script"] as JsonValue,
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        {
          ...((input["author"] as string | undefined)
            ? { author: input["author"] as string } : {}),
        },
      );
    }),
  defineTool("generation_resume",
    "生成闭环续跑：外部交付/审批/QA/挑片后继续双锚关键帧→验证镜→多候选生成→挑片回填→多规格渲染→QA（漫剧/生成混排共用）",
    false,
    {
      projectId: projectField,
      outputName: { type: "string", required: false, description: "输出文件名（*.mp4）" },
      approver: { type: "string", required: false, description: "关键帧代批审批人（须与作者不同）" },
      autoApprove: { type: "boolean", required: false, description: "显式自批关键帧（留痕）" },
      author: { type: "string", required: false, description: "配方作者（默认 recipe）" },
      ...writeFields,
    },
    async (service, input) => {
      const outputName = input["outputName"] as string | undefined;
      if (outputName !== undefined) {
        const checked = validateOutputName(outputName);
        if (!checked.ok) return checked;
      }
      return service.runRecipe(
        "generation-resume",
        { projectId: str(input, "projectId") },
        str(input, "idempotencyKey"),
        int(input, "expectedRevision"),
        {
          ...(outputName ? { outputName } : {}),
          ...((input["approver"] as string | undefined)
            ? { approver: input["approver"] as string } : {}),
          ...(input["autoApprove"] !== undefined
            ? { autoApprove: input["autoApprove"] as boolean } : {}),
          ...((input["author"] as string | undefined)
            ? { author: input["author"] as string } : {}),
        },
      );
    }),
  // ---- 长视频业务（docs/10）：圣经/IR/编译/takes/连续性 QA ----
  defineTool("bible_put",
    "登记系列圣经版本（角色含换装/场景/道具/风格，跨项目注册表；同版异内容冲突、新版须递增）",
    false,
    {
      projectId: projectField,
      bible: { type: "script", required: true, description: "圣经 JSON（id/version/title/characters/locations/props/style）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.biblePut(id.value, input["bible"], str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
  defineTool("bible_get",
    "读系列圣经（bibleId + 可选 version，缺省最新版；返回内容哈希）",
    true,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入）" },
      bibleId: { type: "string", required: true, description: "圣经 id" },
      version: { type: "integer", required: false, description: "版本号（缺省最新）" },
    },
    async (service, input) =>
      service.bibleGet(str(input, "bibleId"), input["version"] as number | undefined)),
  defineTool("script_validate",
    "剧本 IR 校验（集/幕/场/镜/节拍 + verificationShotId/takesPerShot + 圣经引用 + 锚点边/morph 拒绝；纯查询）",
    true,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入）" },
      script: { type: "script", required: true, description: "剧本 IR JSON（episodes）" },
      bible: { type: "script", required: false, description: "内联圣经 JSON（与 bibleId 二选一）" },
      bibleId: { type: "string", required: false, description: "注册表圣经 id" },
      bibleVersion: { type: "integer", required: false, description: "圣经版本（缺省最新）" },
    },
    async (service, input) => service.scriptValidate({
      script: input["script"],
      ...(input["bible"] !== undefined ? { bible: input["bible"] } : {}),
      ...(input["bibleId"] !== undefined ? { bibleId: str(input, "bibleId") } : {}),
      ...(input["bibleVersion"] !== undefined ? { bibleVersion: int(input, "bibleVersion") } : {}),
    })),
  defineTool("bible_invalidation",
    "圣经改版失效范围（两版指纹差 × 剧本引用：画面镜/配音镜分开报；纯查询）",
    true,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入）" },
      script: { type: "script", required: true, description: "剧本 IR JSON（episodes）" },
      bibleId: { type: "string", required: true, description: "圣经 id" },
      fromVersion: { type: "integer", required: true, description: "旧版本号" },
      toVersion: { type: "integer", required: true, description: "新版本号" },
    },
    async (service, input) => service.bibleInvalidationReport({
      script: input["script"], bibleId: str(input, "bibleId"),
      fromVersion: int(input, "fromVersion"), toVersion: int(input, "toVersion"),
    })),
  defineTool("shot_compile",
    "镜头规格编译为通道提示词方言（camera-first|subject-first，圣经模板合成；纯查询）",
    true,
    {
      projectId: { type: "string", required: false, description: "项目 id（便捷路由注入）" },
      script: { type: "script", required: true, description: "剧本 IR JSON（episodes）" },
      bible: { type: "script", required: false, description: "内联圣经 JSON（与 bibleId 二选一）" },
      bibleId: { type: "string", required: false, description: "注册表圣经 id" },
      bibleVersion: { type: "integer", required: false, description: "圣经版本（缺省最新）" },
      shotId: { type: "string", required: true, description: "镜头 id" },
      dialect: { type: "string", required: true, description: "方言 camera-first|subject-first" },
    },
    async (service, input) => {
      const dialect = str(input, "dialect");
      if (dialect !== "camera-first" && dialect !== "subject-first") {
        return err({ kind: "validation", message: `dialect 必须是 camera-first|subject-first: ${dialect}` });
      }
      return service.shotCompile({
        script: input["script"],
        ...(input["bible"] !== undefined ? { bible: input["bible"] } : {}),
        ...(input["bibleId"] !== undefined ? { bibleId: str(input, "bibleId") } : {}),
        ...(input["bibleVersion"] !== undefined ? { bibleVersion: int(input, "bibleVersion") } : {}),
        shotId: str(input, "shotId"), dialect,
      });
    }),
  defineTool("take_list",
    "生成候选集列表（可选 shotId 过滤；选中 take/素材哈希/selection 挑片记录，未挑片 selectedTakeId=null）",
    true,
    {
      projectId: projectField,
      shotId: { type: "string", required: false, description: "镜头 id 过滤" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.takeList(id.value, input["shotId"] as string | undefined);
    }),
  defineTool("take_record",
    "手工补记一条生成候选 take（成本进账本，不自动选中；visual 交付已自动记 take，此为外部候选补记；废片不免费）",
    false,
    {
      projectId: projectField,
      shotId: { type: "string", required: true, description: "镜头 id" },
      takeId: { type: "string", required: true, description: "take id" },
      requestId: { type: "string", required: true, description: "来源履约单 id" },
      assetHash: { type: "string", required: true, description: "交付素材哈希" },
      mediaKind: { type: "string", required: true, description: "image|video" },
      deliveredBy: { type: "string", required: true, description: "交付方标识" },
      quotaUnits: { type: "integer", required: false, description: "实际配额成本" },
      currencyMinor: { type: "integer", required: false, description: "实际货币成本（最小单位）" },
      wallClockMs: { type: "integer", required: false, description: "实际墙钟毫秒" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const mediaKind = str(input, "mediaKind");
      if (mediaKind !== "image" && mediaKind !== "video") {
        return err({ kind: "validation", message: `mediaKind 必须是 image|video: ${mediaKind}` });
      }
      return service.takeRecord(id.value, {
        shotId: str(input, "shotId"), takeId: str(input, "takeId"),
        requestId: str(input, "requestId"), assetHash: str(input, "assetHash"),
        mediaKind, deliveredBy: str(input, "deliveredBy"),
        ...(input["quotaUnits"] !== undefined ? { quotaUnits: int(input, "quotaUnits") } : {}),
        ...(input["currencyMinor"] !== undefined ? { currencyMinor: int(input, "currencyMinor") } : {}),
        ...(input["wallClockMs"] !== undefined ? { wallClockMs: int(input, "wallClockMs") } : {}),
      }, str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
  defineTool("take_select",
    "挑片/换选候选 take（须有该 take 的 QA 记录且动态项覆盖；动态项未全 pass 带警告选须 reviewer+warningReason；返回失效范围，选中素材经提案门进时间轴）",
    false,
    {
      projectId: projectField,
      shotId: { type: "string", required: true, description: "镜头 id" },
      takeId: { type: "string", required: true, description: "选中 take id" },
      author: { type: "string", required: false, description: "提案作者（默认 local-user）" },
      reviewer: { type: "string", required: false, description: "挑片者（默认 author；带警告选落 selection 记录）" },
      warningReason: { type: "string", required: false, description: "带警告选理由（动态项未全 pass 时必填）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.takeSelect(
        id.value, str(input, "shotId"), str(input, "takeId"),
        str(input, "idempotencyKey"), int(input, "expectedRevision"),
        input["author"] as string | undefined,
        input["reviewer"] as string | undefined,
        input["warningReason"] as string | undefined,
      );
    }),
  defineTool("continuity_list",
    "连续性 QA 记录列表（可选 shotId 过滤；needsRetake 汇总）",
    true,
    {
      projectId: projectField,
      shotId: { type: "string", required: false, description: "镜头 id 过滤" },
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      return service.continuityList(id.value, input["shotId"] as string | undefined);
    }),
  defineTool("continuity_record",
    "记一条连续性 QA（参考 vs 抽帧，takeId 绑定候选，verdict + 质感逐项 qualityItems 须一致；生成镜须覆盖动态五项，缺项拒绝；drift/fail 记账触发重抽）",
    false,
    {
      projectId: projectField,
      checkId: { type: "string", required: true, description: "检查 id（不可改写）" },
      shotId: { type: "string", required: true, description: "镜头 id" },
      takeId: { type: "string", required: false, description: "被查候选 take id（挑片门/验证镜判定须绑定）" },
      referenceRole: { type: "string", required: true, description: "character|location|style|prop" },
      referenceAsset: { type: "string", required: true, description: "圣经参考素材哈希" },
      frameAsset: { type: "string", required: true, description: "被查帧素材哈希" },
      verdict: { type: "string", required: true, description: "pending|pass|drift|fail" },
      qualityItems: { type: "string[]", required: true, description: "质感逐项判定 item:verdict 数组（item 见检查表 docs/10.8/11.2，生成镜动态五项必备）" },
      reviewerKind: { type: "string", required: true, description: "human|vision-provider" },
      reviewerId: { type: "string", required: true, description: "审查者标识" },
      note: { type: "string", required: true, description: "检查备注" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const role = str(input, "referenceRole");
      const verdict = str(input, "verdict");
      const reviewerKind = str(input, "reviewerKind");
      if (!["character", "location", "style", "prop"].includes(role) ||
          !["pending", "pass", "drift", "fail"].includes(verdict) ||
          (reviewerKind !== "human" && reviewerKind !== "vision-provider")) {
        return err({ kind: "validation", message: "referenceRole/verdict/reviewerKind 枚举不合法" });
      }
      return service.continuityRecord(id.value, {
        checkId: str(input, "checkId"), shotId: str(input, "shotId"),
        ...((input["takeId"] as string | undefined)
          ? { takeId: input["takeId"] as string } : {}),
        referenceRole: role as "character" | "location" | "style" | "prop",
        referenceAsset: str(input, "referenceAsset"), frameAsset: str(input, "frameAsset"),
        verdict: verdict as "pending" | "pass" | "drift" | "fail",
        qualityItems: input["qualityItems"] as string[],
        reviewerKind, reviewerId: str(input, "reviewerId"), note: str(input, "note"),
      }, str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
  defineTool("music_track_put",
    "音乐轨交付（ADR-019/027）：字节登记素材（出处/权利必填）+ musicTrack 意见；BPM 须与主时钟一致，可带 beatMap 乐句/重音/呼吸结构校验 cue 对齐，换轨只失效 concat+qa",
    false,
    {
      projectId: projectField,
      bytesBase64: { type: "string", required: true, description: "音乐轨字节 base64" },
      mediaType: { type: "string", required: true, description: "audio/mpeg|audio/wav|audio/mp4|audio/ogg" },
      source: { type: "string", required: true, description: "出处" },
      license: { type: "string", required: true, description: "许可声明" },
      rights: { type: "string", required: true, description: "commercial-confirmed|unconfirmed|unknown" },
      bpm: { type: "integer", required: true, description: "轨 BPM（须与主时钟一致）" },
      offsetTicks: { type: "integer", required: false, description: "轨内对齐偏移 tick" },
      gainPermille: { type: "integer", required: false, description: "混音增益千分比 0..1000" },
      deliveredBy: { type: "string", required: true, description: "交付方标识" },
      beatMap: { type: "script", required: false, description: "音乐结构 {bpm,phrases[{startBeat,beats,accentBeats,breathBeats}]}（声明时校验 cue 对齐）" },
      ...writeFields,
    },
    async (service, input) => {
      const id = parseProjectId(str(input, "projectId"));
      if (!id.ok) return id;
      const rights = str(input, "rights");
      if (rights !== "commercial-confirmed" && rights !== "unconfirmed" && rights !== "unknown") {
        return err({ kind: "validation", message: `rights 不合法: ${rights}` });
      }
      return service.musicTrackPut(id.value, {
        bytesBase64: str(input, "bytesBase64"),
        mediaType: str(input, "mediaType"),
        source: str(input, "source"),
        license: str(input, "license"),
        rights,
        bpm: int(input, "bpm"),
        ...(input["offsetTicks"] !== undefined ? { offsetTicks: int(input, "offsetTicks") } : {}),
        ...(input["gainPermille"] !== undefined ? { gainPermille: int(input, "gainPermille") } : {}),
        deliveredBy: str(input, "deliveredBy"),
        ...(input["beatMap"] !== undefined ? { beatMap: input["beatMap"] } : {}),
      }, str(input, "idempotencyKey"), int(input, "expectedRevision"));
    }),
];

export const findTool = (name: string): ToolDef | null =>
  toolDefs.find((t) => t.name === name) ?? null;
