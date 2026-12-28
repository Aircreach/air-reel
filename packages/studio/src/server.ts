// studio 服务：Storyboard 页面（SSR）+ JSON 读模型 + 工具面转发。
// 写操作全部转发 service 工具面（总线），studio 无独占功能；
// 配方运行经注入端口（组合根组装），与 CLI recipe 同一实现。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import {
  err,
  ok,
  parseProjectId,
  type JsonValue,
  type Result,
} from "@aircreach/air-reel-core";
import {
  bodyLimitForTool,
  findTool,
  httpStatusForError,
  MAX_BODY_BYTES,
  type AirReelService,
  type CommandBus,
  type FileStore,
} from "@aircreach/air-reel-platform";
import {
  parseExplainerScript,
  type ExplainerReport,
  type ExplainerScript,
  type RecipeStage,
} from "@aircreach/air-reel-recipes";
import { buildStoryboard, type RenderChannel } from "./model.js";
import { renderStudioPage } from "./ui.js";

export interface StudioDeps {
  readonly store: FileStore;
  readonly bus: CommandBus;
  readonly service: AirReelService;
  /** 渲染通道列表：组合根从 Provider 注册表派生注入（ADR-016）。 */
  readonly channels: readonly RenderChannel[];
  /** 配方端口：组合根注入（TTS/渲染组装），缺省时配方入口如实报错。 */
  readonly runRecipe?: (
    script: ExplainerScript,
    onStage: (stage: RecipeStage, detail: string) => void,
  ) => Promise<Result<ExplainerReport>>;
}

interface RecipeJob {
  readonly id: string;
  readonly projectId: string;
  status: "running" | "succeeded" | "failed";
  stage: string;
  detail?: string;
  report?: ExplainerReport;
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".mp4": "video/mp4",
};

function sendJson(res: ServerResponse, status: number, body: JsonValue): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function sendResult(res: ServerResponse, result: Result<JsonValue>): void {
  if (result.ok) sendJson(res, 200, { ok: true, result: result.value });
  // 与 platform http 同一映射（provider→502），不各写一份。
  else sendJson(res, httpStatusForError(result.error), { ok: false, error: { ...result.error } });
}

async function readJsonBody(
  req: IncomingMessage,
  limit = MAX_BODY_BYTES,
): Promise<Result<unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > limit) {
      return err({
        kind: "validation",
        message: `请求体超过 ${Math.round(limit / 1024 / 1024)}MB 上限`,
      });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return ok({});
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return err({ kind: "validation", message: "请求体不是合法 JSON" });
  }
}

export function createStudioServer(deps: StudioDeps): Server {
  const recipeJobs = new Map<string, RecipeJob>();
  let recipeCounter = 0;
  const runningStageFor = (projectId: string): string | null => {
    for (const job of recipeJobs.values()) {
      if (job.projectId === projectId && job.status === "running") return job.stage;
    }
    return null;
  };

  return createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        const segments = url.pathname.split("/").filter((s) => s !== "");

        if (req.method === "GET" && url.pathname === "/health") {
          return sendJson(res, 200, { ok: true, service: "air-reel-studio" });
        }

        if (req.method === "GET" && url.pathname === "/") {
          const projects = await deps.store.listProjects();
          const projectList = projects.ok ? projects.value : [];
          const requested = url.searchParams.get("project") ?? projectList[0] ?? null;
          const variant = url.searchParams.get("variant");
          if (!requested) {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(
              renderStudioPage({ projects: projectList, projectId: null, board: null }),
            );
          }
          const id = parseProjectId(requested);
          if (!id.ok) return sendResult(res, id);
          const board = await buildStoryboard(
            deps,
            id.value,
            variant,
            runningStageFor(requested),
          );
          res.writeHead(board.ok ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
          return res.end(
            renderStudioPage({
              projects: projectList,
              projectId: requested,
              board: board.ok
                ? (board.value as Record<string, JsonValue>)
                : null,
              ...(board.ok ? {} : { error: board.error.message }),
            }),
          );
        }

        if (req.method === "GET" && url.pathname === "/api/projects") {
          const projects = await deps.store.listProjects();
          return sendResult(
            res,
            projects.ok ? ok({ projects: [...projects.value] }) : projects,
          );
        }

        if (
          req.method === "GET" &&
          segments[0] === "api" &&
          segments[1] === "projects" &&
          segments.length === 4 &&
          segments[3] === "storyboard"
        ) {
          const id = parseProjectId(decodeURIComponent(segments[2] as string));
          if (!id.ok) return sendResult(res, id);
          const board = await buildStoryboard(
            deps,
            id.value,
            url.searchParams.get("variant"),
            runningStageFor(id.value),
          );
          return sendResult(res, board);
        }

        if (
          req.method === "POST" &&
          segments[0] === "api" &&
          segments[1] === "projects" &&
          segments.length === 5 &&
          segments[3] === "tools"
        ) {
          const tool = findTool(decodeURIComponent(segments[4] as string));
          if (!tool) {
            return sendJson(res, 404, {
              ok: false,
              error: { kind: "not-found", message: "未知工具" },
            });
          }
          // 工具转发 body 上限与 platform 一致（deliver 96MB，其余 1MB）。
          const body = await readJsonBody(req, bodyLimitForTool(tool.name));
          if (!body.ok) return sendResult(res, body);
          const input =
            typeof body.value === "object" && body.value !== null
              ? {
                  ...(body.value as Record<string, unknown>),
                  projectId: decodeURIComponent(segments[2] as string),
                }
              : body.value;
          return sendResult(res, await tool.execute(deps.service, input));
        }

        if (req.method === "POST" && url.pathname === "/api/recipe") {
          if (!deps.runRecipe) {
            return sendResult(
              res,
              err({ kind: "capability", message: "本进程未注入配方端口，无法运行讲解配方" }),
            );
          }
          const body = await readJsonBody(req);
          if (!body.ok) return sendResult(res, body);
          const rawScript =
            typeof body.value === "object" && body.value !== null
              ? (body.value as Record<string, unknown>)["script"]
              : undefined;
          const script = parseExplainerScript(rawScript);
          if (!script.ok) return sendResult(res, script);
          recipeCounter++;
          const job: RecipeJob = {
            id: `recipe-${recipeCounter}`,
            projectId: script.value.projectId,
            status: "running",
            stage: "script",
          };
          recipeJobs.set(job.id, job);
          const runRecipe = deps.runRecipe;
          void (async () => {
            const result = await runRecipe(script.value, (stageName, detail) => {
              job.stage = `${stageName}: ${detail}`;
            });
            if (result.ok) {
              job.status = "succeeded";
              job.stage = "done";
              job.report = result.value;
            } else {
              job.status = "failed";
              job.detail = result.error.message;
            }
          })();
          return sendJson(res, 200, {
            ok: true,
            result: { jobId: job.id, projectId: job.projectId, status: job.status },
          });
        }

        if (
          req.method === "GET" &&
          segments[0] === "api" &&
          segments[1] === "recipe" &&
          segments.length === 3
        ) {
          const job = recipeJobs.get(decodeURIComponent(segments[2] as string));
          if (!job) {
            return sendJson(res, 404, {
              ok: false,
              error: { kind: "not-found", message: "配方任务不存在" },
            });
          }
          return sendJson(res, 200, {
            ok: true,
            result: {
              jobId: job.id,
              projectId: job.projectId,
              status: job.status,
              stage: job.stage,
              ...(job.detail ? { detail: job.detail } : {}),
              ...(job.report
                ? {
                    report: JSON.parse(JSON.stringify(job.report)) as JsonValue,
                  }
                : {}),
            },
          });
        }

        if (req.method === "GET" && url.pathname === "/media") {
          const requested = url.searchParams.get("path") ?? "";
          const resolved = resolve(requested);
          const root = resolve(deps.store.root);
          const type = MEDIA_TYPES[extname(resolved).toLowerCase()];
          if (!type || !(resolved === root || resolved.startsWith(root + sep))) {
            return sendJson(res, 403, {
              ok: false,
              error: { kind: "capability", message: "媒体路径不在 store 内或类型不支持" },
            });
          }
          try {
            const bytes = await readFile(resolved);
            res.writeHead(200, { "content-type": type });
            return res.end(bytes);
          } catch {
            return sendJson(res, 404, {
              ok: false,
              error: { kind: "not-found", message: "媒体不存在" },
            });
          }
        }

        return sendJson(res, 404, {
          ok: false,
          error: { kind: "not-found", message: "未知路由" },
        });
      } catch (e) {
        return sendJson(res, 500, {
          ok: false,
          error: { kind: "io", message: e instanceof Error ? e.message : String(e) },
        });
      }
    })();
  });
}

export function startStudioServer(
  deps: StudioDeps,
  port: number,
  host = "127.0.0.1",
): Promise<{ readonly server: Server; readonly port: number }> {
  const server = createStudioServer(deps);
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolvePromise({
        server,
        port: typeof address === "object" && address ? address.port : port,
      });
    });
  });
}
