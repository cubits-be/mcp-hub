import type { CustomTool } from "../types.js";
import { wake, wolTargetFromEnv } from "../wol.js";

// ---------------------------------------------------------------------------
// Config
//
// With WOL_AGENT_URL set, the magic packet is sent by the wol-agent service
// (which has host networking), so the hub can run on a bridge network.
// Without it, the hub sends the packet itself and must be on the LAN.
// ---------------------------------------------------------------------------

const WOL_AGENT_URL = process.env.WOL_AGENT_URL?.replace(/\/$/, "");
const WOL_AGENT_TOKEN = process.env.WOL_AGENT_TOKEN;
const WOL_NAME = process.env.WOL_NAME ?? "pc";
const AGENT_TIMEOUT_MS = 5000;

async function wakeViaAgent(): Promise<string> {
  const res = await fetch(`${WOL_AGENT_URL}/wake`, {
    method: "POST",
    headers: { Authorization: `Bearer ${WOL_AGENT_TOKEN ?? ""}` },
    signal: AbortSignal.timeout(AGENT_TIMEOUT_MS),
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) throw new Error(`wol-agent HTTP ${res.status}: ${body.error ?? res.statusText}`);
  return body.message ?? "Magic packet sent.";
}

// ---------------------------------------------------------------------------
// Tool: wake
// ---------------------------------------------------------------------------

const wakeTool: CustomTool = {
  definition: {
    name: "wol__wake",
    description:
      `Sends a Wake-on-LAN magic packet to power on the configured PC ("${WOL_NAME}"). ` +
      "Fire-and-forget: the packet is sent over UDP broadcast and there is no confirmation that the PC actually booted. " +
      "Only works if the PC is wired, has WoL enabled in BIOS/OS, and is on the same LAN as the hub.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  handler: async () => {
    const target = wolTargetFromEnv();
    if (!WOL_AGENT_URL && !target) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: "Wake-on-LAN is not configured: set WOL_AGENT_URL (or WOL_MAC) in the hub's environment." }],
      };
    }
    try {
      const message = WOL_AGENT_URL ? await wakeViaAgent() : await wake(target!);
      return { content: [{ type: "text" as const, text: message }] };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: `Failed to send magic packet: ${(err as Error).message}` }],
      };
    }
  },
};

export const wolTools: CustomTool[] = [wakeTool];
