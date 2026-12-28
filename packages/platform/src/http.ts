// http：工具面的 HTTP 传输面。与 MCP 面共用 tools.ts 定义，无独占功能。
// 路由：GET /health、GET /tools、POST /tools/:name、
// GET /projects/:id/{status,preview,timeline,transcript,qa,cost_report}
// （可带 ?variant=&sceneId=&playheadTick=）、POST /projects（create_project）、
// POST /projects/:id/{propose,edit_propose,approve,apply,reject,render,cancel}
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { CoreError, JsonValue, Result } from "@aircreach/air-reel-core";
import type { AirReelService } from "./service.js";
import { findTool, toolDefs } from "./tools.js";

const MAX_BODY_BYTES = 1024 * 1024;
// 履约交付携带生成媒体字节（base64），视频单段可达数十 MB；其余工具保持 1MB。
const DELIVER_MAX_BODY_BYTES = 96 * 1024 * 1024;

const statusFor = (error: CoreError): number => {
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
  else send(res, statusFor(result.error), { ok: false, error: { ...result.error } });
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

const READ_ROUTES: Readonly<Record<string, string>> = {
  status: "status",
  preview: "preview",
  timeline: "timeline",
  transcript: "transcript",
  qa: "qa",
  cost_report: "cost_report",
  proposal_diff: "proposal_diff",
};
const WRITE_ROUTES: Readonly<Record<string, string>> = {
  propose: "propose",
  edit_propose: "edit_propose",
  approve: "approve",
  apply: "apply",
  reject: "reject",
  render: "render",
  cancel: "cancel",
};

export function createHttpServer(service: AirReelService): Server {
  return createServer((req, res) => {
    void (async () => {
      try {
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
          const body = await readJsonBody(
            req, tool.name === "fulfillment_deliver" ? DELIVER_MAX_BODY_BYTES : MAX_BODY_BYTES);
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
          if (req.method === "GET" && action in READ_ROUTES) {
            const tool = findTool(READ_ROUTES[action] as string) as NonNullable<
              ReturnType<typeof findTool>
            >;
            const variant = url.searchParams.get("variant");
            const proposalId = url.searchParams.get("proposalId");
            const sceneId = url.searchParams.get("sceneId");
            const playheadRaw = url.searchParams.get("playheadTick");
            const playheadTick = playheadRaw === null ? null : Number(playheadRaw);
            return sendResult(
              res,
              await tool.execute(service, {
                projectId,
                ...(variant ? { variant } : {}),
                ...(proposalId ? { proposalId } : {}),
                ...(sceneId ? { sceneId } : {}),
                ...(playheadTick !== null && Number.isInteger(playheadTick) && playheadTick >= 0
                  ? { playheadTick } : {}),
              }),
            );
          }
          if (req.method === "POST" && action in WRITE_ROUTES) {
            const body = await readJsonBody(req);
            if (!body.ok) return sendResult(res, body);
            const input =
              typeof body.value === "object" && body.value !== null
                ? { ...(body.value as Record<string, unknown>), projectId }
                : body.value;
            const tool = findTool(WRITE_ROUTES[action] as string) as NonNullable<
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
