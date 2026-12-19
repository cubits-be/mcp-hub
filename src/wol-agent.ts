#!/usr/bin/env node
import "dotenv/config";
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { wake, wolTargetFromEnv } from "./wol.js";
import { logger } from "./logger.js";

// ---------------------------------------------------------------------------
// wol-agent — tiny HTTP service that sends Wake-on-LAN magic packets.
//
// Runs with host networking (UDP broadcasts must reach the physical LAN) so
// the hub itself doesn't have to. The target is fixed by WOL_* env vars;
// callers can only trigger it:
//
//   POST /wake    Authorization: Bearer <WOL_AGENT_TOKEN>
//   GET  /health
// ---------------------------------------------------------------------------

const BIND = process.env.WOL_AGENT_BIND ?? "172.17.0.1";
const PORT = Number(process.env.WOL_AGENT_PORT ?? "50509");
const TOKEN = process.env.WOL_AGENT_TOKEN;

const target = wolTargetFromEnv();

if (!TOKEN) {
  logger.error("WOL_AGENT_TOKEN is not set — refusing to start an unauthenticated wol-agent");
  process.exit(1);
}
if (!target) {
  logger.error("WOL_MAC is not set — nothing to wake");
  process.exit(1);
}

function isAuthorized(header: string | undefined): boolean {
  const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(TOKEN!);
  return a.length === b.length && timingSafeEqual(a, b);
}

function reply(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const ip = req.socket.remoteAddress ?? "unknown";

  if (req.method === "GET" && req.url === "/health") {
    reply(res, 200, { status: "ok", name: target.name });
    return;
  }

  if (req.method === "POST" && req.url === "/wake") {
    if (!isAuthorized(req.headers.authorization)) {
      logger.warn({ event: "auth_failure", clientIp: ip }, `wol-agent: unauthorized wake request ← ${ip}`);
      reply(res, 401, { error: "Unauthorized" });
      return;
    }
    wake(target)
      .then((message) => {
        logger.info({ event: "wol_sent", clientIp: ip, name: target.name }, `wol-agent: woke ${target.name} ← ${ip}`);
        reply(res, 200, { message });
      })
      .catch((err: unknown) => {
        logger.error({ event: "wol_failed", clientIp: ip, err }, `wol-agent: failed to send magic packet`);
        reply(res, 500, { error: `Failed to send magic packet: ${(err as Error).message}` });
      });
    return;
  }

  reply(res, 404, { error: "Not found" });
});

server.listen(PORT, BIND, () => {
  logger.info({ event: "listening", bind: BIND, port: PORT }, `wol-agent listening on http://${BIND}:${PORT} (target: ${target.name})`);
});

function shutdown(signal: string) {
  logger.info({ event: "shutdown", signal }, `Received ${signal}, shutting down…`);
  server.close(() => process.exit(0));
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
