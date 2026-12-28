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
  parseEditIntent,
  type Command,
  type EditIntent,
  type ProjectMeta,
  type Proposal,
} from "@aircreach/air-reel-domain";
import type { AirReelService } from "./service.js";

type FieldType = "string" | "integer" | "string[]" | "commands" | "intents";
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
const int = (input: ParsedInput, name: string): number => input[name] as number;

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
      if (width === 0 || height === 0) {
        return err({ kind: "validation", message: "画布尺寸必须为正" });
      }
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
      const outputName = (input["outputName"] as string | undefined) ?? "render.mp4";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/.test(outputName) || outputName.includes("..")) {
        return err({ kind: "validation", message: `outputName 不合法: ${outputName}` });
      }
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
];

export const findTool = (name: string): ToolDef | null =>
  toolDefs.find((t) => t.name === name) ?? null;
