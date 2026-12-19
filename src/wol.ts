import dgram from "node:dgram";

// ---------------------------------------------------------------------------
// Wake-on-LAN magic packets — shared by the wol__wake tool (direct mode) and
// the standalone wol-agent.
// ---------------------------------------------------------------------------

export const PACKET_COUNT = 3;

export interface WolTarget {
  mac: string;
  name: string;
  broadcast: string;
  port: number;
}

/** Reads the WOL_* env vars. Returns undefined when WOL_MAC is not set. */
export function wolTargetFromEnv(): WolTarget | undefined {
  const mac = process.env.WOL_MAC;
  if (!mac) return undefined;
  return {
    mac,
    name: process.env.WOL_NAME ?? "pc",
    broadcast: process.env.WOL_BROADCAST ?? "255.255.255.255",
    port: Number(process.env.WOL_PORT ?? "9"),
  };
}

/** Magic packet = 6 x 0xFF followed by the target MAC repeated 16 times. */
function buildMagicPacket(mac: string): Buffer {
  const hex = mac.replace(/[:-]/g, "");
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) throw new Error(`Invalid WOL_MAC: "${mac}"`);
  const macBytes = Buffer.from(hex, "hex");
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(macBytes)]);
}

function sendBroadcast(packet: Buffer, address: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.once("error", (err) => {
      socket.close();
      reject(err);
    });
    socket.bind(() => {
      socket.setBroadcast(true);
      let remaining = PACKET_COUNT;
      const sendNext = () => {
        socket.send(packet, port, address, (err) => {
          if (err) {
            socket.close();
            return reject(err);
          }
          if (--remaining > 0) return setTimeout(sendNext, 100);
          socket.close();
          resolve();
        });
      };
      sendNext();
    });
  });
}

/** Sends PACKET_COUNT magic packets and returns a human-readable summary. */
export async function wake(target: WolTarget): Promise<string> {
  await sendBroadcast(buildMagicPacket(target.mac), target.broadcast, target.port);
  return (
    `Sent ${PACKET_COUNT} magic packets for ${target.name} (${target.mac}) to ${target.broadcast}:${target.port}. ` +
    "The PC should start booting within a few seconds if WoL is set up correctly."
  );
}
