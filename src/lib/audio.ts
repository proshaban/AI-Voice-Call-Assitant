import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

/** Phone audio is mulaw 8 kHz; a browser speaks 16-bit PCM at the same rate. */

function decode(u: number): number {
  u = ~u & 0xff;
  const exp = (u >> 4) & 7;
  const sample = ((((u & 15) << 3) + 0x84) << exp) - 0x84;
  return u & 0x80 ? -sample : sample;
}

function encode(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  const s = Math.min(Math.abs(sample), 32635) + 0x84;
  let exp = 7;
  for (let mask = 0x4000; !(s & mask) && exp > 0; mask >>= 1) exp--;
  return ~(sign | (exp << 4) | ((s >> (exp + 3)) & 15)) & 0xff;
}

const DECODED = Int16Array.from({ length: 256 }, (_, u) => decode(u));

export function mulawToPcm(mulaw: Buffer): Buffer {
  const out = Buffer.alloc(mulaw.length * 2);
  for (let i = 0; i < mulaw.length; i++) out.writeInt16LE(DECODED[mulaw[i]], i * 2);
  return out;
}

export function pcmToMulaw(pcm: Buffer): Buffer {
  const out = Buffer.alloc(pcm.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = encode(pcm.readInt16LE(i * 2));
  return out;
}

/** What a caller hears while a team member's portal rings (mulaw 8 kHz). */
export const RING_TONE = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "assets", "ring-tone.ulaw"),
);
