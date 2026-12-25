import { createServer, type IncomingMessage } from "node:http";
import { check } from "./operations.ts";
import { killAll } from "./proc.ts";

const BODY_BYTES = 4 * 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<string | null> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size <= BODY_BYTES) parts.push(part);
  }
  return size > BODY_BYTES ? null : Buffer.concat(parts).toString("utf8");
}

const server = createServer((request, response) => {
  const send = (status: number, value: unknown) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(value));
  };
  const handle = async () => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method === "GET" && path === "/health") return send(200, { status: "ok" });
    if (request.method !== "POST" || path !== "/check") return send(404, { error: "NOT_FOUND" });
    const text = await readBody(request);
    if (text === null) return send(200, { error: "INPUT_LIMIT" });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return send(400, { error: "INVALID_JSON" });
    }
    send(200, await check(body));
  };
  handle().catch((error: unknown) => {
    console.error(error);
    if (!response.headersSent) send(500, { error: "INTERNAL_ERROR" });
  });
});

const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || "0.0.0.0";
server.listen(port, host, () => {
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  console.log(JSON.stringify({ listening: `${host}:${bound}` }));
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    killAll();
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
