import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";

const directory = join(__dirname, "../../public/assets/tag-assistant");
const languages = ["en", "he", "ru", "ar", "es"];

describe("Packaged instruction screens", () => {
  it.each(languages)("provides five hours of reusable media in %s", (language) => {
    const playlist = readFileSync(join(directory, `instructions-${language}.m3u8`), "utf8");
    expect(playlist.startsWith("#EXTM3U\n")).toBe(true);
    expect(playlist).toContain("#EXT-X-TARGETDURATION:10\n");
    expect(playlist).toContain("#EXT-X-PLAYLIST-TYPE:VOD\n");
    expect(playlist.endsWith("#EXT-X-ENDLIST\n")).toBe(true);
    const durations = [...playlist.matchAll(/^#EXTINF:([\d.]+),/gm)].map((entry) => Number(entry[1]));
    expect(durations).toHaveLength(1800);
    expect(durations.reduce((sum, duration) => sum + duration, 0)).toBe(18000);
    expect(playlist).not.toContain("#EXT-X-DISCONTINUITY");
    const segments = playlist.split("\n").filter((line) => line && !line.startsWith("#"));
    expect(segments).toHaveLength(durations.length);
    expect(segments).toEqual(Array.from({ length: 1800 }, (_, i) => `hls/${language}/${i}.ts`));
    const segment = readFileSync(join(directory, `instructions-${language}.ts`));
    expect(segment.length).toBeGreaterThan(188);
    expect(segment.length % 188).toBe(0);
    expect(segment[0]).toBe(0x47);
    expect(existsSync(join(directory, `instructions-${language}.png`))).toBe(true);
    expect(existsSync(join(directory, `instructions-${language}.mp4`))).toBe(false);
  });

  it("keeps the combined media and playlists below 5 MB", () => {
    const size = languages.reduce((sum, language) => sum + ["ts", "m3u8"].reduce(
      (total, extension) => total + statSync(join(directory, `instructions-${language}.${extension}`)).size, 0,
    ), 0);
    expect(size).toBeLessThan(5_000_000);
  });
});
