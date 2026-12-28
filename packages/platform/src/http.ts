// http：工具面的 HTTP 传输面。与 MCP 面共用 tools.ts 定义，无独占功能。
// 路由：GET /health、GET /tools、POST /tools/:name、
// GET /projects/:id/{status,preview,timeline,transcript,qa,cost_report,
// proposal_diff,fulfillments}（可带 ?variant=&sceneId=&playheadTick=&status=）、
// POST /projects（create_project）、POST /projects/:id/{propose,edit_propose,
// approve,apply,reject,render,cancel,generation_request,fulfillment_deliver,
// fulfillment_reject,fulfillment_cancel,keyframe_propose,comic_drama_recipe,clip_recipe,generation_resume}
// 便捷路由与 toolDefs 全覆盖一致（一致性测试执法），无独占功能。
// 传输面防护：Host 只认 loopback 名、Origin 存在须 loopback、
// POST 必须 application/json——防 DNS rebinding / 跨站表单打本地服务。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { CoreError, JsonValue, Result } from "@aircreach/air-reel-core";
import type { AirReelService } from "./service.js";
import { findTool, toolDefs } from "./tools.js";

/** 工具面请求体上限（共享常量：studio 转发同一上限，不各写一份）。 */
export const MAX_BODY_BYTES = 1024 * 1024;
// 履约交付携带生成媒体字节（base64），视频单段可达数十 MB。
export const DELIVER_MAX_BODY_BYTES = 96 * 1024 * 1024;
// 提案携带整层意见（多场景结构层可达数 MB）：propose/edit_propose/
// keyframe_propose 放宽到 16MB，避免 98 场景提案撞 1MB 上限。
export const PROPOSE_MAX_BODY_BYTES = 16 * 1024 * 1024;
export const bodyLimitForTool = (toolName: string): number =>
  toolName === "fulfillment_deliver" || toolName === "music_track_put"
    ? DELIVER_MAX_BODY_BYTES
    : toolName === "propose" || toolName === "edit_propose" || toolName === "keyframe_propose" ||
        toolName === "comic_drama_recipe" || toolName === "clip_recipe" ||
        toolName === "script_validate" || toolName === "shot_compile" ||
        toolName === "bible_put" || toolName === "bible_invalidation"
      ? PROPOSE_MAX_BODY_BYTES
      : MAX_BODY_BYTES;

/** CoreError → HTTP 状态唯一映射（studio 转发共用，provider 一律 502）。 */
export const httpStatusForError = (error: CoreError): number => {
  switch (error.kind) {
    case "validation":
      return 400;
    case "not-found":
      return 404;
    case "conflict":
      return 409;
    case "capability":
      return 403;
    case "provider":
      return 502;
    case "io":
      return 500;
  }
};

function send(res: ServerResponse, status: number, body: JsonValue): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(text);
}
function sendResult(res: ServerResponse, result: Result<JsonValue>): void {
  if (result.ok) send(res, 200, { ok: true, result: result.value });
  else send(res, httpStatusForError(result.error), { ok: false, error: { ...result.error } });
}

async function readJsonBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Result<unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > limit) {
      return { ok: false, error: { kind: "validation", message: `请求体超过 ${Math.round(limit / 1024 / 1024)}MB 上限` } };
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim() === "") return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: { kind: "validation", message: "请求体不是合法 JSON" } };
  }
}

export const HTTP_READ_ROUTES: Readonly<Record<string, string>> = {
  status: "status",
  preview: "preview",
  timeline: "timeline",
  transcript: "transcript",
  qa: "qa",
  cost_report: "cost_report",
  proposal_diff: "proposal_diff",
  fulfillments: "fulfillments",
  generation_queue: "generation_queue",
  bible_get: "bible_get",
  take_list: "take_list",
  continuity_list: "continuity_list",
};
/** 纯查询但输入是大 JSON（剧本/圣经）的读工具：POST 便捷路由，语义只读。 */
export const HTTP_QUERY_ROUTES: Readonly<Record<string, string>> = {
  script_validate: "script_validate",
  shot_compile: "shot_compile",
  bible_invalidation: "bible_invalidation",
};
export const HTTP_WRITE_ROUTES: Readonly<Record<string, string>> = {
  propose: "propose",
  edit_propose: "edit_propose",
  approve: "approve",
  apply: "apply",
  reject: "reject",
  render: "render",
  cancel: "cancel",
  generation_request: "generation_request",
  generation_claim_next: "generation_claim_next",
  generation_report_failure: "generation_report_failure",
  fulfillment_deliver: "fulfillment_deliver",
  fulfillment_reject: "fulfillment_reject",
  fulfillment_cancel: "fulfillment_cancel",
  keyframe_propose: "keyframe_propose",
  comic_drama_recipe: "comic_drama_recipe",
  clip_recipe: "clip_recipe",
  generation_resume: "generation_resume",
  bible_put: "bible_put",
  take_record: "take_record",
  take_select: "take_select",
  continuity_record: "continuity_record",
  music_track_put: "music_track_put",
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const LOOPBACK_ORIGIN_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
]);

/**
 * 传输面防护（本地服务防 DNS rebinding / 跨站请求）：
 * Host 头主机名必须是 127.0.0.1/localhost；Origin 存在时其主机名
 * 必须 loopback；POST 必须 application/json（跨站表单发不出该类型，
 * 预检又会被 Origin 拦下）。返回拒绝状态码，null=放行。
 */
function transportGuard(req: IncomingMessage): { status: number; message: string } | null {
  const hostHeader = req.headers.host;
  const hostname = (hostHeader ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    return { status: 403, message: `Host 不合法: ${hostHeader ?? "(缺失)"}（只认 127.0.0.1/localhost）` };
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch {
      return { status: 403, message: `Origin 不合法: ${origin}` };
    }
    if (!LOOPBACK_ORIGIN_HOSTS.has(originHost)) {
      return { status: 403, message: `Origin 非 loopback，拒绝跨站请求: ${origin}` };
    }
  }
  if (req.method === "POST") {
    const contentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      return {
        status: 415,
        message: `POST 必须 application/json，得到 ${req.headers["content-type"] ?? "(缺失)"}`,
      };
    }
  }
  return null;
}

export function createHttpServer(service: AirReelService): Server {
  return createServer((req, res) => {
    void (async () => {
      try {
        const guard = transportGuard(req);
        if (guard) {
          send(res, guard.status, {
            ok: false,
            error: { kind: "capability", message: guard.message },
          });
          return;
        }
        const url = new URL(req.url ?? "/", "http://localhost");
        const segments = url.pathname.split("/").filter((s) => s !== "");
        if (req.method === "GET" && url.pathname === "/health") {
          send(res, 200, { ok: true, service: "air-reel" });
          return;
        }
        if (req.method === "GET" && url.pathname === "/tools") {
          send(res, 200, {
            ok: true,
            tools: toolDefs.map((t) => ({
              name: t.name,
              description: t.description,
              readOnly: t.readOnly,
              inputSchema: t.inputSchema,
            })),
          });
          return;
        }
        if (req.method === "POST" && segments[0] === "tools" && segments.length === 2) {
          const tool = findTool(decodeURIComponent(segments[1] as string));
          if (!tool) {
            send(res, 404, { ok: false, error: { kind: "not-found", message: "未知工具" } });
            return;
          }
          const body = await readJsonBody(req, bodyLimitForTool(tool.name));
          if (!body.ok) return sendResult(res, body);
          return sendResult(res, await tool.execute(service, body.value));
        }
        if (req.method === "POST" && url.pathname === "/projects") {
          const body = await readJsonBody(req);
          if (!body.ok) return sendResult(res, body);
          const tool = findTool("create_project") as NonNullable<ReturnType<typeof findTool>>;
          return sendResult(res, await tool.execute(service, body.value));
        }
        if (segments[0] === "projects" && segments.length === 3) {
          const projectId = decodeURIComponent(segments[1] as string);
          const action = segments[2] as string;
          if (req.method === "GET" && action in HTTP_READ_ROUTES) {
            const tool = findTool(HTTP_READ_ROUTES[action] as string) as NonNullable<
              ReturnType<typeof findTool>
            >;
            const variant = url.searchParams.get("variant");
            const proposalId = url.searchParams.get("proposalId");
            const sceneId = url.searchParams.get("sceneId");
            const playheadRaw = url.searchParams.get("playheadTick");
            // playheadTick 非法显式 400，不静默丢弃冒充未传。
            if (playheadRaw !== null && !/^\d+$/.test(playheadRaw)) {
              send(res, 400, {
                ok: false,
                error: {
                  kind: "validation",
                  message: `playheadTick 必须是非负整数 tick: ${playheadRaw}`,
                },
              });
              return;
            }
            const statusParam = url.searchParams.get("status");
            const bibleIdParam = url.searchParams.get("bibleId");
            const versionRaw = url.searchParams.get("version");
            if (versionRaw !== null && !/^\d+$/.test(versionRaw)) {
              send(res, 400, { ok: false, error: { kind: "validation", message: `version 必须是非负整数: ${versionRaw}` } });
              return;
            }
            const shotIdParam = url.searchParams.get("shotId");
            return sendResult(
              res,
              await tool.execute(service, {
                projectId,
                ...(variant ? { variant } : {}),
                ...(proposalId ? { proposalId } : {}),
                ...(sceneId ? { sceneId } : {}),
                ...(playheadRaw !== null ? { playheadTick: Number(playheadRaw) } : {}),
                ...(action === "fulfillments" && statusParam ? { status: statusParam } : {}),
                ...(bibleIdParam ? { bibleId: bibleIdParam } : {}),
                ...(versionRaw !== null ? { version: Number(versionRaw) } : {}),
                ...(shotIdParam ? { shotId: shotIdParam } : {}),
              }),
            );
          }
          if (req.method === "POST" && (action in HTTP_WRITE_ROUTES || action in HTTP_QUERY_ROUTES)) {
            const routeTool = (HTTP_WRITE_ROUTES[action] ?? HTTP_QUERY_ROUTES[action]) as string;
            const body = await readJsonBody(req, bodyLimitForTool(routeTool));
            if (!body.ok) return sendResult(res, body);
            const input =
              typeof body.value === "object" && body.value !== null
                ? { ...(body.value as Record<string, unknown>), projectId }
                : body.value;
            const tool = findTool(routeTool) as NonNullable<
              ReturnType<typeof findTool>
            >;
            return sendResult(res, await tool.execute(service, input));
          }
        }
        send(res, 404, { ok: false, error: { kind: "not-found", message: "未知路由" } });
      } catch (e) {
        send(res, 500, {
          ok: false,
          error: { kind: "io", message: e instanceof Error ? e.message : String(e) },
        });
      }
    })();
  });
}

export function startHttpServer(
  service: AirReelService,
  port: number,
  host = "127.0.0.1",
): Promise<{ readonly server: Server; readonly port: number }> {
  const server = createHttpServer(service);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      resolve({ server, port: typeof address === "object" && address ? address.port : port });
    });
  });
}
