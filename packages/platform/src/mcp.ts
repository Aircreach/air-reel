// mcp：工具面的 MCP 传输面，手写 stdio JSON-RPC 2.0（不引 SDK，docs/04 登记）。
// 与 HTTP 面共用 tools.ts 定义，无独占功能。协议面只做 initialize/ping/
// tools/list/tools/call 与通知吞没；跨边界输入一律运行时校验。
import { createInterface } from "node:readline";
import type { JsonValue } from "@aircreach/air-reel-core";
import type { AirReelService } from "./service.js";
import { findTool, toolDefs } from "./tools.js";

const PROTOCOL_VERSION = "2025-03-26";

type JsonRpcId = string | number | null;
const response = (id: JsonRpcId, result: JsonValue): JsonValue => ({
  jsonrpc: "2.0",
  id,
  result,
});
const errorResponse = (id: JsonRpcId, code: number, message: string): JsonValue => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

/**
 * 处理一条 JSON-RPC 请求。通知（无 id）返回 null。
 * 函数级可测；stdio 层只是逐行搬运。
 */
export async function handleMcpRequest(
  service: AirReelService,
  raw: unknown,
): Promise<JsonValue | null> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return errorResponse(null, -32600, "Invalid Request: 必须是对象");
  }
  const req = raw as Record<string, unknown>;
  const id: JsonRpcId =
    typeof req["id"] === "string" || typeof req["id"] === "number" ? req["id"] : null;
  const isNotification = !("id" in req);
  if (req["jsonrpc"] !== "2.0" || typeof req["method"] !== "string") {
    return isNotification ? null : errorResponse(id, -32600, "Invalid Request: jsonrpc/method");
  }
  const method = req["method"];
  const params =
    typeof req["params"] === "object" && req["params"] !== null
      ? (req["params"] as Record<string, unknown>)
      : {};
  switch (method) {
    case "initialize": {
      const requested = params["protocolVersion"];
      return response(id, {
        protocolVersion: typeof requested === "string" ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "air-reel", version: "0.1.0" },
      });
    }
    case "ping":
      return isNotification ? null : response(id, {});
    case "tools/list":
      return response(id, {
        tools: toolDefs.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.readOnly },
        })),
      });
    case "tools/call": {
      const name = params["name"];
      if (typeof name !== "string") {
        return errorResponse(id, -32602, "Invalid params: name 必须是字符串");
      }
      const tool = findTool(name);
      if (!tool) return errorResponse(id, -32602, `未知工具: ${name}`);
      const result = await tool.execute(service, params["arguments"] ?? {});
      const payload: JsonValue = result.ok
        ? result.value
        : { error: { ...result.error } };
      return response(id, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: !result.ok,
      });
    }
    default:
      if (method.startsWith("notifications/")) return null;
      return isNotification ? null : errorResponse(id, -32601, `Method not found: ${method}`);
  }
}

/** stdio 服务：逐行读 JSON-RPC，逐行写响应。输入关闭后 resolve。 */
export function serveMcpStdio(
  service: AirReelService,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const lines = createInterface({ input });
  // 串行处理：写工具顺序语义不被并发打乱。
  let chain: Promise<void> = Promise.resolve();
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    chain = chain.then(async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line) as unknown;
      } catch {
        output.write(`${JSON.stringify(errorResponse(null, -32700, "Parse error"))}\n`);
        return;
      }
      const result = await handleMcpRequest(service, parsed);
      if (result !== null) output.write(`${JSON.stringify(result)}\n`);
    });
  });
  return new Promise((resolve) => {
    lines.on("close", () => {
      void chain.then(resolve);
    });
  });
}
