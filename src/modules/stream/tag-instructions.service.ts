import { Injectable, NotFoundException } from "@nestjs/common";
import { readFileSync } from "fs";
import { join } from "path";

const PACKET_SIZE = 188;
const CLOCK_WRAP = 2 ** 33;
const LANGUAGES = new Set(["en", "he", "ru", "ar", "es"]);

/** Reuse encoded packets while giving each HLS segment a continuous media clock. */
export function retimeInstructionSegment(source: Buffer, sequence: number): Buffer {
  const output = Buffer.from(source);
  const counts = new Map<number, number>();
  for (let start = 0; start < source.length; start += PACKET_SIZE) {
    const pid = ((source[start + 1] & 0x1f) << 8) | source[start + 2];
    if (source[start + 3] & 0x10) counts.set(pid, (counts.get(pid) || 0) + 1);
  }
  const offset = sequence * 10 * 90000;
  const shiftPts = (position: number) => {
    const value = ((output[position] & 0x0e) * 2 ** 29)
      + output[position + 1] * 2 ** 22 + (output[position + 2] & 0xfe) * 2 ** 14
      + output[position + 3] * 2 ** 7 + (output[position + 4] >> 1);
    const shifted = (value + offset) % CLOCK_WRAP;
    output[position] = (output[position] & 0xf1) | ((Math.floor(shifted / 2 ** 30) & 7) << 1);
    output[position + 1] = Math.floor(shifted / 2 ** 22) & 0xff;
    output[position + 2] = ((Math.floor(shifted / 2 ** 15) & 0x7f) << 1) | 1;
    output[position + 3] = Math.floor(shifted / 2 ** 7) & 0xff;
    output[position + 4] = ((shifted & 0x7f) << 1) | 1;
  };
  const shiftPcr = (position: number) => {
    const value = output.readUIntBE(position, 6);
    const base = (Math.floor(value / 2 ** 15) + offset) % CLOCK_WRAP;
    output.writeUIntBE(base * 2 ** 15 + (value % 2 ** 15), position, 6);
  };
  for (let start = 0; start < output.length; start += PACKET_SIZE) {
    const pid = ((output[start + 1] & 0x1f) << 8) | output[start + 2];
    output[start + 3] = (output[start + 3] & 0xf0)
      | ((output[start + 3] + sequence * (counts.get(pid) || 0)) & 0x0f);
    const adaptation = Boolean(output[start + 3] & 0x20);
    let payload = start + 4;
    if (adaptation) {
      const length = output[start + 4];
      if (length > 0) {
        const flags = output[start + 5];
        let position = start + 6;
        if (flags & 0x10) { shiftPcr(position); position += 6; }
        if (flags & 0x08) shiftPcr(position);
      }
      payload += 1 + length;
    }
    if (!(output[start + 3] & 0x10) || !(output[start + 1] & 0x40)) continue;
    // Only PES starts carry timestamps; PAT/PMT payloads remain unchanged.
    if (payload + 14 > start + PACKET_SIZE || output.readUIntBE(payload, 3) !== 1) continue;
    const flags = output[payload + 7];
    if (flags & 0x80) shiftPts(payload + 9);
    if ((flags & 0x40) && payload + 19 <= start + PACKET_SIZE) shiftPts(payload + 14);
  }
  return output;
}

@Injectable()
export class TagInstructionsService {
  private readonly segments = new Map<string, Buffer>();

  getSegment(language: string, sequence: number): Buffer {
    if (!LANGUAGES.has(language) || !Number.isInteger(sequence) || sequence < 0 || sequence >= 1800) {
      throw new NotFoundException();
    }
    let source = this.segments.get(language);
    if (!source) {
      source = readFileSync(join(__dirname, "../../../public/assets/tag-assistant", `instructions-${language}.ts`));
      this.segments.set(language, source);
    }
    return retimeInstructionSegment(source, sequence);
  }
}
