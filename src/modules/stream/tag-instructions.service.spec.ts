import assert from "assert/strict";
import { readFileSync } from "fs";
import { join } from "path";
import { NotFoundException } from "@nestjs/common";
import { retimeInstructionSegment, TagInstructionsService } from "./tag-instructions.service";

function timestamp(bytes: Buffer, position: number): number {
  const bits = Array.from(bytes.subarray(position, position + 5), (value) => value.toString(2).padStart(8, "0")).join("");
  return parseInt(bits.slice(4, 7) + bits.slice(8, 23) + bits.slice(24, 39), 2);
}

describe("Instruction media timeline", () => {
  it.each(["en", "he", "ru", "ar", "es"])("offsets %s clocks without changing encoded media or the source", (language) => {
    const original = readFileSync(join(__dirname, "../../../public/assets/tag-assistant", `instructions-${language}.ts`));
    const untouched = Buffer.from(original);
    for (const sequence of [0, 1, 900, 1799]) {
      const shifted = retimeInstructionSegment(original, sequence);
      expect(shifted.length).toBe(original.length);
      let ptsCount = 0;
      let pcrCount = 0;
      for (let start = 0; start < original.length; start += 188) {
        assert.equal(shifted[start], 0x47);
        let payload = start + 4;
        if (original[start + 3] & 0x20) {
          if (original[start + 4] > 0 && (original[start + 5] & 0x10)) {
            const before = Math.floor(original.readUIntBE(start + 6, 6) / 32768);
            const after = Math.floor(shifted.readUIntBE(start + 6, 6) / 32768);
            assert.equal(after, (before + sequence * 900000) % 2 ** 33);
            assert.equal(shifted.readUIntBE(start + 6, 6) % 32768, original.readUIntBE(start + 6, 6) % 32768);
            pcrCount++;
          }
          payload += 1 + original[start + 4];
        }
        if (!(original[start + 3] & 0x10)) continue;
        let media = payload;
        if ((original[start + 1] & 0x40) && payload + 14 <= start + 188 && original.readUIntBE(payload, 3) === 1) {
          if (original[payload + 7] & 0x80) {
            assert.equal(timestamp(shifted, payload + 9), (timestamp(original, payload + 9) + sequence * 900000) % 2 ** 33);
            ptsCount++;
          }
          if (original[payload + 7] & 0x40) {
            assert.equal(timestamp(shifted, payload + 14), (timestamp(original, payload + 14) + sequence * 900000) % 2 ** 33);
          }
          media = payload + 9 + original[payload + 8];
        }
        assert.deepEqual(shifted.subarray(media, start + 188), original.subarray(media, start + 188));
      }
      expect(ptsCount).toBeGreaterThan(0);
      expect(pcrCount).toBeGreaterThan(0);
    }
    expect(original).toEqual(untouched);
  });

  it("continues transport continuity counters between successive segments", () => {
    const service = new TagInstructionsService();
    const last = new Map<number, number>();
    for (const sequence of [0, 1, 2]) {
      const segment = service.getSegment("en", sequence);
      for (let start = 0; start < segment.length; start += 188) {
        const pid = ((segment[start + 1] & 0x1f) << 8) | segment[start + 2];
        const counter = segment[start + 3] & 0xf;
        if (last.has(pid)) {
          const increment = segment[start + 3] & 0x10 ? 1 : 0;
          assert.equal(counter, ((last.get(pid) || 0) + increment) % 16);
        }
        last.set(pid, counter);
      }
    }
  });

  it.each([
    ["../en", 0], ["fr", 0], ["en", -1], ["en", 1800], ["en", 0.5], ["en", NaN],
  ])("rejects invalid language or sequence %s %s", (language, sequence) => {
    expect(() => new TagInstructionsService().getSegment(language as string, sequence as number)).toThrow(NotFoundException);
  });
});
