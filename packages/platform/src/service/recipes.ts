// service/recipes：配方工具面——comic_drama_recipe / clip_recipe /
// generation_resume。执行经组合根注入的 RecipePort（platform 不依赖
// recipes 包，配方脚本解析在配方包）；本模块只做工具面语义：
// 前置 revision、幂等记录、项目已存在冲突。禁止 import 兄弟模块。
// 幂等边界：记录在配方成功后落盘，同键同脚本重复调用返回原报告
// 不重复花钱；执行中途崩溃靠配方/履约自身恢复语义（同 README 口径）。
import {
  err,
  hashBytes,
  hashJson,
  ok,
  parseProjectId,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import type { RecipeKind, RecipePortOptions, ServiceContext } from "./shared.js";

const scriptProjectId = (script: JsonValue): Result<string> => {
  if (typeof script !== "object" || script === null || Array.isArray(script)) {
    return err({ kind: "validation", message: "script 必须是对象" });
  }
  const projectId = (script as Record<string, JsonValue>)["projectId"];
  return typeof projectId === "string" && projectId !== ""
    ? ok(projectId)
    : err({ kind: "validation", message: "script.projectId 必须是非空字符串" });
};

export class RecipesModule {
  constructor(private readonly ctx: ServiceContext) {}

  /**
   * 运行配方。comic-drama/clip 创建新项目（expectedRevision 必须 0，
   * 同 create_project 口径）；generation-resume 对既有项目续跑
   * （expectedRevision 须等于当前 revision，script={projectId}）。
   */
  async runRecipe(
    kind: RecipeKind,
    script: JsonValue,
    idempotencyKey: string,
    expectedRevision: number,
    options: RecipePortOptions = {},
  ): Promise<Result<JsonValue>> {
    const port = this.ctx.ports.recipe;
    if (!port) {
      return err({
        kind: "capability",
        message:
          "本进程未注入配方端口（RecipePort）：请由组合根（cli serve/mcp）启动，" +
          "或用 CLI comic-recipe/clip-recipe/gen-resume",
      });
    }
    if (idempotencyKey.trim() === "") {
      return err({ kind: "validation", message: "写工具必须带 idempotencyKey" });
    }
    const rawProjectId = scriptProjectId(script);
    if (!rawProjectId.ok) return rawProjectId;
    const projectId = parseProjectId(rawProjectId.value);
    if (!projectId.ok) return projectId;
    const id = projectId.value;
    // 脚本哈希用字节哈希：脚本含非整数数值时规范编码会抛错，
    // 工具面先哈希原文，形状校验交给配方解析器报 validation。
    const scriptHash = hashBytes(new TextEncoder().encode(JSON.stringify(script)));
    const request: JsonValue = {
      tool: `${kind}_recipe`,
      kind,
      scriptHash,
      expectedRevision,
      outputName: options.outputName ?? null,
      approver: options.approver ?? null,
      autoApprove: options.autoApprove ?? false,
      author: options.author ?? null,
    };
    const exists = await this.ctx.store.projectExists(id);
    if (kind === "generation-resume") {
      if (!exists) return err({ kind: "not-found", message: `项目不存在: ${id}` });
      const records = await this.ctx.store.readIdempotency(id);
      if (!records.ok) return records;
      const hit = records.value.find((r) => r.key === idempotencyKey);
      if (hit) {
        return hit.requestHash === hashJson(request)
          ? ok(hit.result)
          : err({ kind: "conflict", message: `幂等键 ${idempotencyKey} 已用于不同请求` });
      }
      const revision = await this.ctx.checkRevision(id, expectedRevision);
      if (!revision.ok) return revision;
    } else {
      if (expectedRevision !== 0) {
        return err({
          kind: "validation",
          message: `${kind} 配方创建新项目，expectedRevision 必须为 0`,
        });
      }
      if (exists) {
        const records = await this.ctx.store.readIdempotency(id);
        if (!records.ok) return records;
        const hit = records.value.find((r) => r.key === idempotencyKey);
        if (hit && hit.requestHash === hashJson(request)) return ok(hit.result);
        return err({
          kind: "conflict",
          message:
            `项目已存在: ${id}（配方不覆盖既有项目；同键同脚本重试返回原报告，` +
            `生成闭环续跑用 generation_resume）`,
        });
      }
    }
    const result = await port(kind, script, options);
    if (!result.ok) return result;
    // 成功后记幂等（项目此时必存在）；记账失败上抛，不假装可重试。
    return this.ctx.idempotent(id, idempotencyKey, request, async () => ok(result.value));
  }
}
