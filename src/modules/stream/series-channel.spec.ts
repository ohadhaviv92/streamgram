import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import { join } from "path";
import { ConfigService } from "@nestjs/config";
import { Request } from "express";
import {
  extractDefaultSeasonFromChannelTitle,
  formatEpisodeCode,
  formatSeriesEpisodeTitle,
  matchesCustomSeriesKeywords,
  normalizeSeriesMatchText,
  parseChannelSeriesVideos,
  parseVideoSeasonEpisode,
  RawSeriesVideo,
} from "./series-channel-parser";
import {
  createSeriesChannelIndexRepository,
  SeriesChannelIndexRepository,
} from "./series-channel-index.repository";
import { SeriesChannelService } from "./series-channel.service";
import { SeriesChannelController } from "./series-channel.controller";
import { matchesChannelSearchQuery } from "../telegram/telegram.service";
import { CustomSeriesEntry, InstanceProfile } from "../user/instance-profile";

function makeVideo(overrides: Partial<RawSeriesVideo> & { messageId: number }): RawSeriesVideo {
  return {
    fileName: null,
    caption: null,
    fileSize: 500 * 1024 * 1024,
    mimeType: "video/mp4",
    uploadedAt: 1_700_000_000 + overrides.messageId * 60,
    duration: 2700,
    hasSubtitles: true,
    isDubbed: false,
    ...overrides,
  };
}

describe("Series channel episode parser", () => {
  it("parses Hebrew, English, Russian, Arabic, Spanish, and Viva episode formats", () => {
    expect(parseVideoSeasonEpisode("show.mp4", "נער הזהב עונה 2 פרק 15 תרגום מובנה")).toEqual({
      season: 2,
      episode: 15,
    });
    expect(parseVideoSeasonEpisode(null, "ע1 פ104")).toEqual({ season: 1, episode: 104 });
    expect(parseVideoSeasonEpisode(null, "ע'2 פ'5")).toEqual({ season: 2, episode: 5 });
    expect(parseVideoSeasonEpisode(null, "פרק 8 עונה 3")).toEqual({ season: 3, episode: 8 });
    expect(parseVideoSeasonEpisode("Yali.Capkini.S01E120.1080p.mp4", null)).toEqual({
      season: 1,
      episode: 120,
    });
    expect(parseVideoSeasonEpisode("Series.2x45.WEB-DL.mkv", null)).toEqual({
      season: 2,
      episode: 45,
    });
    expect(parseVideoSeasonEpisode(null, "Сезон 1 Серия 14")).toEqual({ season: 1, episode: 14 });
    expect(parseVideoSeasonEpisode(null, "الموسم 2 الحلقة 9")).toEqual({ season: 2, episode: 9 });
    expect(parseVideoSeasonEpisode(null, "Temporada 1 Capítulo 22")).toEqual({
      season: 1,
      episode: 22,
    });
  });

  it("assigns episode-only Turkish/Viva uploads to defaultSeason from channel title", () => {
    expect(extractDefaultSeasonFromChannelTitle("נער הזהב עונה 2")).toBe(2);
    expect(extractDefaultSeasonFromChannelTitle("הכלה מאיסטנבול")).toBe(1);
    expect(parseVideoSeasonEpisode(null, "פרק 242 תרגום מובנה", 1)).toEqual({
      season: 1,
      episode: 242,
    });
    expect(parseVideoSeasonEpisode("Ep 18.mp4", null, 2)).toEqual({
      season: 2,
      episode: 18,
    });
    expect(parseVideoSeasonEpisode("012.mp4", null, 1)).toEqual({ season: 1, episode: 12 });
  });

  it("ignores resolution/year numbers and skips unnumbered promos when numbered episodes exist", () => {
    expect(parseVideoSeasonEpisode("Trailer.1920x1080.2024.mp4", "פרומו חדש!")).toBeNull();
    expect(parseVideoSeasonEpisode("1080.mp4", null)).toBeNull();

    const parsed = parseChannelSeriesVideos(
      [
        makeVideo({ messageId: 10, caption: "פרומו לעונה החדשה" }),
        makeVideo({ messageId: 20, caption: "פרק 2" }),
        makeVideo({ messageId: 15, caption: "פרק 1 - 720p" }),
        makeVideo({ messageId: 16, caption: "פרק 1 - 1080p" }),
      ],
      "הכלה מאיסטנבול",
    );

    expect(parsed.numberingMode).toBe("parsed");
    expect(parsed.seasonCount).toBe(1);
    expect(parsed.episodeCount).toBe(2);
    expect(parsed.items.map((item) => [item.season, item.episode, item.messageId])).toEqual([
      [1, 1, 15],
      [1, 1, 16],
      [1, 2, 20],
    ]);
  });

  it("falls back to chronological numbering oldest->newest when no videos have episode numbers", () => {
    const parsed = parseChannelSeriesVideos(
      [
        makeVideo({ messageId: 300, fileName: "video.mp4" }),
        makeVideo({ messageId: 100, fileName: "video.mp4" }),
        makeVideo({ messageId: 200, fileName: "video.mp4" }),
      ],
      "סדרה טורקית עונה 2",
    );

    expect(parsed.numberingMode).toBe("chronological");
    expect(parsed.seasonCount).toBe(1);
    expect(parsed.episodeCount).toBe(3);
    expect(parsed.items.map((item) => [item.season, item.episode, item.messageId])).toEqual([
      [2, 1, 100],
      [2, 2, 200],
      [2, 3, 300],
    ]);
  });

  it("formats clean episode titles with language fallback for generic filenames", () => {
    expect(formatSeriesEpisodeTitle(5, { fileName: "video.mp4", caption: null }, "he")).toBe("פרק 5");
    expect(formatSeriesEpisodeTitle(5, { fileName: "video.mp4", caption: "פרק 5 - הפרק המלא\nהירשמו לערוץ" }, "he")).toBe(
      "פרק 5 - הפרק המלא",
    );
  });

  it("normalizes and matches custom series keywords across Hebrew diacritics, Turkish accents, punctuation, emojis, filenames, and captions", () => {
    expect(normalizeSeriesMatchText("Eşref.Rüya_S01E01-1080p.mp4")).toBe("esref ruya s01e01 1080p mp4");
    expect(normalizeSeriesMatchText("הַכָּבוֹד 🎬 שֶׁל-אַשְׁרַף")).toBe("הכבוד של אשרף");
    expect(formatEpisodeCode(1, 5)).toBe("S01E05");

    const esrefVideo = {
      fileName: "Eşref.Rüya.S01E01.1080p.mp4",
      caption: "הכבוד של אשרף עונה 1 פרק 1",
    };
    const gomorrahVideo = {
      fileName: "1080p BluRay זירה מדיה גומורה ע2 פ1.mp4",
      caption: "עונה 2 פרק 1",
    };

    expect(matchesCustomSeriesKeywords(esrefVideo, ["הכבוד של אשרף", "Eşref"])).toBe(true);
    expect(matchesCustomSeriesKeywords(esrefVideo, ["Esref"])).toBe(true);
    expect(matchesCustomSeriesKeywords(esrefVideo, ["גומורה"])).toBe(false);

    // Gomorrah only has its show name in the filename, not the caption.
    expect(matchesCustomSeriesKeywords(gomorrahVideo, ["גומורה"])).toBe(true);
    expect(matchesCustomSeriesKeywords(gomorrahVideo, ["הכבוד של אשרף", "Eşref"])).toBe(false);
  });
});

describe("SeriesChannelService & JSON index", () => {
  let tmpDir: string;
  let repo: SeriesChannelIndexRepository;
  let events: EventEmitter;
  let selectedByUser: Record<string, string[]>;
  let customByUser: Record<string, CustomSeriesEntry[]>;
  let telegram: {
    getUserChannels: jest.Mock;
    getChannelById: jest.Mock;
    scanChannelVideos: jest.Mock;
  };
  let tmdb: {
    findSeriesPoster: jest.Mock;
  };
  let instanceConfig: {
    events: EventEmitter;
    getUserByToken: jest.Mock;
    updateUserSelections: jest.Mock;
    getConfig: jest.Mock;
  };
  let service: SeriesChannelService;

  const user: InstanceProfile = {
    id: 1,
    phone: "+972501234567",
    session_string: "session-a",
    token: "user-a",
    language: "he",
    tmdb_token: null,
    selected_folders: "[]",
    selected_channels: "[]",
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), "streamgram-series-"));
    repo = createSeriesChannelIndexRepository(
      new ConfigService({ storage: { dataDir: tmpDir } }),
    );
    events = new EventEmitter();
    selectedByUser = { "user-a": ["-100555"] };
    customByUser = { "user-a": [] };
    telegram = {
      getUserChannels: jest.fn(async () => [
        { id: "-100555", title: "הכבוד של אשרף לצפייה ישירה עונה 1 2", username: "esref_il", memberCount: 5000 },
        { id: "-100666", title: "נער הזהב", username: "golden_boy_il", memberCount: 3000 },
      ]),
      getChannelById: jest.fn(async (_t: string, _s: string, id: string) => ({
        id,
        title: id === "-100555" ? "הכלה מאיסטנבול" : "נער הזהב",
      })),
      scanChannelVideos: jest.fn(async () => ({
        peer: { kind: "channel" as const, id: "555", accessHash: "999" },
        title: "הכלה מאיסטנבול",
        username: "bride_il",
        highestMessageId: 20,
        truncated: false,
        videos: [
          makeVideo({ messageId: 10, fileName: "ep1_720p.mp4", caption: "פרק 1 720p" }),
          makeVideo({ messageId: 11, fileName: "ep1_1080p.mp4", caption: "פרק 1 1080p" }),
          makeVideo({ messageId: 20, fileName: "ep2.mp4", caption: "פרק 2" }),
        ],
      })),
    };
    tmdb = {
      findSeriesPoster: jest.fn(async () => null),
    };
    instanceConfig = {
      events,
      getUserByToken: jest.fn((token: string) => ({
        token,
        phone: "+972501234567",
        sessionString: "session-a",
        selectedSeriesChannels: selectedByUser[token] ?? [],
        customSeries: customByUser[token] ?? [],
      })),
      updateUserSelections: jest.fn(
        async (
          token: string,
          sel: { selectedSeriesChannels?: string[]; customSeries?: CustomSeriesEntry[] },
        ) => {
          if (sel.selectedSeriesChannels !== undefined) {
            selectedByUser[token] = [...sel.selectedSeriesChannels];
          }
          if (sel.customSeries !== undefined) {
            customByUser[token] = sel.customSeries.map((item) => ({
              ...item,
              keywords: [...item.keywords],
            }));
          }
        },
      ),
      getConfig: jest.fn(() => ({ publicUrl: "https://stream.example" })),
    };

    service = new SeriesChannelService(
      telegram as any,
      instanceConfig as any,
      repo,
      tmdb as any,
    );
  });

  afterEach(() => {
    service.onApplicationShutdown();
    repo.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("rebuilds restored custom definitions with the same ID without clearing another account's indexes", async () => {
    customByUser["user-a"] = [{ id: "sameid", channelId: "-100555", title: "Old title", keywords: ["ep"] }];
    await service.getMeta(user, "cs_sameid", "https://stream.example/user-a");
    expect(repo.getChannel("user-a", "cs_sameid")?.title).toBe("Old title");
    selectedByUser["user-b"] = ["-100555"];
    await service.getMeta({ ...user, token: "user-b" }, "-100555", "https://stream.example/user-b");
    customByUser["user-a"] = [{ id: "sameid", channelId: "-100555", title: "Restored title", keywords: ["ep2"] }];
    events.emit("settingsRestored", "user-a");
    expect(repo.getChannel("user-a", "cs_sameid")).toBeNull();
    expect(repo.getChannel("user-b", "-100555")).not.toBeNull();
    await service.getMeta(user, "cs_sameid", "https://stream.example/user-a");
    expect(repo.getChannel("user-a", "cs_sameid")?.title).toBe("Restored title");
    expect(repo.getEpisodes("user-a", "cs_sameid")).toHaveLength(1);
    expect(telegram.scanChannelVideos.mock.calls[telegram.scanChannelVideos.mock.calls.length - 1]?.[3]).toMatchObject({ minId: 0, queries: ["ep2"] });
  });

  it("discards scans started before restore without replacing fresh indexes or sharing stale work", async () => {
    let finish: (value: unknown) => void = () => undefined;
    telegram.scanChannelVideos.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const stale = service.rescanChannel(user, "-100555");
    const rejection = expect(stale).rejects.toThrow("Unable to scan");
    events.emit("settingsRestored", "user-a");
    await service.rescanChannel(user, "-100555");
    expect(repo.getChannel("user-a", "-100555")?.lastMessageId).toBe(20);
    finish({ peer: { kind: "channel", id: "555", accessHash: "999" }, title: "Stale", highestMessageId: 999, truncated: false, videos: [] });
    await rejection;
    expect(repo.getChannel("user-a", "-100555")?.lastMessageId).toBe(20);
  });

  it("scans once, caches for 10 min, and serves meta & direct streams with 0 extra RPCs", async () => {
    const meta1 = await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect(telegram.scanChannelVideos).toHaveBeenCalledTimes(1);
    expect(telegram.scanChannelVideos).toHaveBeenCalledWith("user-a", "session-a", "-100555", {
      minId: 0,
      maxVideos: 2000,
      language: "he",
    });

    const videos = (meta1.meta as any).videos;
    expect(videos).toHaveLength(2);
    expect(videos[0]).toMatchObject({ id: "tg_series_-100555:1:1", season: 1, episode: 1 });
    expect(videos[1]).toMatchObject({ id: "tg_series_-100555:1:2", season: 1, episode: 2 });

    // Second meta call hits 10-minute cache -> 0 RPCs
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect(telegram.scanChannelVideos).toHaveBeenCalledTimes(1);

    // Stream lookup for episode 1 returns BOTH 720p & 1080p direct /watch links with 0 RPCs
    const streamRes = await service.getEpisodeStreams(
      user,
      "-100555",
      1,
      1,
      "https://stream.example/user-a",
    );
    expect(telegram.scanChannelVideos).toHaveBeenCalledTimes(1);
    expect(streamRes.streams).toHaveLength(2);
    expect(streamRes.streams[0]?.url).toBe("https://stream.example/user-a/watch/channel/555/999/10");
    expect(streamRes.streams[1]?.url).toBe("https://stream.example/user-a/watch/channel/555/999/11");
  });

  it("runs incremental minId check after 10 minutes: skips DB rewrite when complete, appends when new episode arrives", async () => {
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    const firstScannedAt = repo.getChannel("user-a", "-100555")!.scannedAt;

    // Simulate 11 minutes passing & memory cache eviction (e.g. restart or expiry)
    repo.touchCheckedAt("user-a", "-100555", Date.now() - 11 * 60 * 1000);
    (service as any).memoryCache.clear();

    // Case 1: Completed series (0 new videos)
    telegram.scanChannelVideos.mockResolvedValueOnce({
      peer: { kind: "channel", id: "555", accessHash: "999" },
      title: "הכלה מאיסטנבול",
      username: "bride_il",
      highestMessageId: 20,
      truncated: false,
      videos: [],
    });

    const metaNoChange = await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect(telegram.scanChannelVideos).toHaveBeenLastCalledWith("user-a", "session-a", "-100555", {
      minId: 20,
      maxVideos: 2000,
      language: "he",
    });
    expect((metaNoChange.meta as any).videos).toHaveLength(2);
    // scannedAt did not change because no index rewrite occurred
    expect(repo.getChannel("user-a", "-100555")!.scannedAt).toBe(firstScannedAt);

    // Case 2: Another 11 minutes pass and Episode 3 is uploaded
    repo.touchCheckedAt("user-a", "-100555", Date.now() - 11 * 60 * 1000);
    (service as any).memoryCache.clear();
    telegram.scanChannelVideos.mockResolvedValueOnce({
      peer: { kind: "channel", id: "555", accessHash: "999" },
      title: "הכלה מאיסטנבול",
      username: "bride_il",
      highestMessageId: 30,
      truncated: false,
      videos: [makeVideo({ messageId: 30, fileName: "ep3.mp4", caption: "פרק 3" })],
    });

    const metaUpdated = await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect((metaUpdated.meta as any).videos).toHaveLength(3);
    expect((metaUpdated.meta as any).videos[2]).toMatchObject({
      id: "tg_series_-100555:1:3",
      season: 1,
      episode: 3,
    });
    expect(repo.getChannel("user-a", "-100555")!.lastMessageId).toBe(30);
  });

  it("supports Stremio catalog browsing and title search without scanning messages", async () => {
    selectedByUser["user-a"] = ["-100555", "-100666"];
    const all = await service.getCatalog(user, "https://stream.example/user-a");
    expect(all.metas).toHaveLength(2);
    expect(telegram.scanChannelVideos).not.toHaveBeenCalled();

    const filtered = await service.getCatalog(user, "https://stream.example/user-a", "נער הזהב");
    expect(filtered.metas).toHaveLength(1);
    expect(filtered.metas[0]).toMatchObject({
      id: "tg_series_-100666",
      type: "series",
      name: "נער הזהב",
      poster: "https://stream.example/user-a/channel/-100666/poster.jpg",
    });
  });

  it("prunes removed channels and isolates/cleans up per user account", async () => {
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect(repo.getChannel("user-a", "-100555")).not.toBeNull();
    expect(repo.getChannel("user-b", "-100555")).toBeNull();

    // Unselect channel -> pruned from index
    await service.updateSelectedChannels(user, [], "https://stream.example");
    expect(repo.getChannel("user-a", "-100555")).toBeNull();

    // Re-select and delete account -> cleaned up via event
    selectedByUser["user-a"] = ["-100555"];
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    expect(repo.getChannel("user-a", "-100555")).not.toBeNull();
    events.emit("accountDeleted", "user-a");
    expect(repo.getChannel("user-a", "-100555")).toBeNull();
  });

  it("controller decodes URL-encoded Stremio stream IDs and rejects invalid ones", async () => {
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    const controller = new SeriesChannelController(
      service,
      instanceConfig as any,
      new ConfigService({ server: { port: 3000 } }),
    );
    const req = { user, protocol: "https", get: () => "stream.example" } as unknown as Request;

    const valid = await controller.streams(req, "-100555%3A1%3A2");
    expect(valid.streams).toHaveLength(1);
    expect(valid.streams[0]?.url).toBe("https://stream.example/user-a/watch/channel/555/999/20");

    const invalid = await controller.streams(req, "not-an-id:1:2");
    expect(invalid).toEqual({ streams: [] });
  });

  it("matches channel search queries by words across emojis, punctuation, and usernames", () => {
    const ch = { id: "-1001709192078", title: "פסק דין 🇹🇷 IL", username: undefined };
    expect(matchesChannelSearchQuery(ch, "פסק דין il")).toBe(true);
    expect(matchesChannelSearchQuery(ch, "IL פסק")).toBe(true);
    expect(matchesChannelSearchQuery(ch, "פסק דין 2")).toBe(false);
    expect(
      matchesChannelSearchQuery(
        { id: "-1002456095888", title: "פסק דין - עונות 1+2+3" },
        "פסק דין עונות",
      ),
    ).toBe(true);
  });

  it("opens empty catalog selections without any Telegram channel requests", async () => {
    selectedByUser[user.token] = [];
    const result = await service.getSelectedCatalogs(user);
    expect(result).toEqual({
      success: true, channels: [], pinnedIds: [], liveIds: [], seriesIds: [], customSeries: [],
    });
    expect(telegram.getChannelById).not.toHaveBeenCalled();
    expect(telegram.getUserChannels).not.toHaveBeenCalled();
  });

  it("merges only the current account's saved sources without browsing dialogs", async () => {
    instanceConfig.getUserByToken.mockReturnValueOnce({
      selectedChannels: ["-100555"],
      selectedLiveChannels: ["-100555", "-100777"],
      selectedSeriesChannels: ["-100555"],
      customSeries: [{ id: "show1", title: "Drama", keywords: ["Drama"], channelId: "-100666" }],
    });
    const browse = jest.fn();
    Object.assign(telegram, { getUserChannelsPage: browse });
    telegram.getChannelById.mockRejectedValueOnce(new Error("Unavailable"));
    const result = await service.getSelectedCatalogs(user);
    expect(instanceConfig.getUserByToken).toHaveBeenCalledWith(user.token);
    expect(result.channels.map((ch) => ch.id)).toEqual(["-100555", "-100777", "-100666"]);
    expect(result.channels[0]).toMatchObject({ title: "Channel -100555", isSelected: true });
    expect(result.customSeries[0]?.channelId).toBe("-100666");
    expect(telegram.getChannelById).toHaveBeenCalledTimes(3);
    expect(browse).not.toHaveBeenCalled();
    expect(telegram.getUserChannels).not.toHaveBeenCalled();
  });

  it("paginates dashboard channels and keeps off-page selected channels visible on page 1", async () => {
    selectedByUser["user-a"] = ["-100999"];
    const getUserChannelsPage = jest.fn(async (_t: string, _s: string, opts: { offset?: number; query?: string }) => {
      if (opts.query) {
        return {
          channels: [{ id: "-1001709192078", title: "פסק דין 🇹🇷 IL" }],
          hasMore: false,
          totalLoaded: 751,
        };
      }
      return {
        channels: [{ id: "-100555", title: "הכלה מאיסטנבול" }],
        hasMore: true,
        totalLoaded: 50,
      };
    });
    (telegram as any).getUserChannelsPage = getUserChannelsPage;
    (telegram as any).hasUserChannelAccess = jest.fn(async () => true);

    const page1 = await service.getDashboardChannels(user, "https://stream.example", {
      offset: 0,
      limit: 50,
      paged: true,
    });
    expect(page1.hasMore).toBe(true);
    expect(page1.selectedIds).toEqual(["-100999"]);
    // Off-page selected channel is prepended on page 1
    expect(page1.channels[0]).toMatchObject({ id: "-100999", isSelected: true });
    expect(page1.channels[1]).toMatchObject({ id: "-100555", isSelected: false });

    const searched = await service.getDashboardChannels(user, "https://stream.example", {
      offset: 0,
      limit: 50,
      query: "פסק דין il",
      paged: true,
    });
    expect(searched.hasMore).toBe(false);
    expect(searched.channels).toEqual([
      { id: "-1001709192078", title: "פסק דין 🇹🇷 IL", isSelected: false },
    ]);
  });

  it("persists scanned index to the configured storage file across repository restarts", async () => {
    await service.getMeta(user, "-100555", "https://stream.example/user-a");
    const expectedFile = join(tmpDir, "series-index.json");
    expect(fs.existsSync(expectedFile)).toBe(true);
    repo.close();

    const reopened = createSeriesChannelIndexRepository(
      new ConfigService({ storage: { dataDir: tmpDir } }),
    );
    try {
      expect(reopened.getChannel("user-a", "-100555")).toMatchObject({
        title: "הכלה מאיסטנבול",
        seasonCount: 1,
        episodeCount: 2,
        videoCount: 3,
      });
      expect(reopened.getEpisodeFiles("user-a", "-100555", 1, 1)).toHaveLength(2);
    } finally {
      reopened.close();
    }
  });

  it("previews custom series without saving, filters mixed mega-channel videos locally, and caps samples at 5", async () => {
    const mixedChannelVideos = [
      makeVideo({ messageId: 101, fileName: "Eşref.Rüya.S01E01.mp4", caption: "הכבוד של אשרף עונה 1 פרק 1" }),
      makeVideo({ messageId: 102, fileName: "Eşref.Rüya.S01E02.mp4", caption: "הכבוד של אשרף עונה 1 פרק 2" }),
      makeVideo({ messageId: 201, fileName: "1080p BluRay זירה מדיה גומורה ע2 פ1.mp4", caption: "עונה 2 פרק 1" }),
      makeVideo({ messageId: 202, fileName: "1080p BluRay זירה מדיה גומורה ע2 פ2.mp4", caption: "עונה 2 פרק 2" }),
      makeVideo({ messageId: 203, fileName: "1080p BluRay זירה מדיה גומורה ע3 פ1.mp4", caption: "עונה 3 פרק 1" }),
      makeVideo({ messageId: 204, fileName: "1080p BluRay זירה מדיה גומורה ע3 פ2.mp4", caption: "עונה 3 פרק 2" }),
      makeVideo({ messageId: 205, fileName: "1080p BluRay זירה מדיה גומורה ע4 פ1.mp4", caption: "עונה 4 פרק 1" }),
      makeVideo({ messageId: 206, fileName: "1080p BluRay זירה מדיה גומורה ע5 פ1.mp4", caption: "עונה 5 פרק 1" }),
    ];
    telegram.scanChannelVideos.mockResolvedValueOnce({
      peer: { kind: "channel", id: "555", accessHash: "999" },
      title: "הכבוד של אשרף לצפייה ישירה עונה 1 2",
      highestMessageId: 206,
      truncated: false,
      videos: mixedChannelVideos,
    });

    const preview = await service.previewCustomSeries(user, {
      channelId: "-100555",
      title: "גומורה",
      keywords: ["גומורה"],
    });

    expect(telegram.scanChannelVideos).toHaveBeenCalledWith("user-a", "session-a", "-100555", {
      minId: 0,
      maxVideos: 1000,
      language: "he",
      queries: ["גומורה"],
    });
    expect(preview.seasonCount).toBe(4);
    expect(preview.episodeCount).toBe(6);
    expect(preview.matchedVideos).toBe(6);
    expect(preview.samples).toHaveLength(5);
    expect(preview.samples[0]).toMatchObject({
      season: 2,
      episode: 1,
      code: "S02E01",
      fileName: "1080p BluRay זירה מדיה גומורה ע2 פ1.mp4",
    });
    // Preview never writes to config or index storage
    expect(customByUser["user-a"]).toHaveLength(0);
    expect(repo.getChannelsForUser("user-a").size).toBe(0);
  });

  it("extracts multiple custom series from the same channel with distinct TMDB posters, channel fallback, and isolated streams", async () => {
    selectedByUser["user-a"] = [];
    const mixedChannelVideos = [
      makeVideo({ messageId: 101, fileName: "Eşref.Rüya.S01E01.mp4", caption: "הכבוד של אשרף פרק 1" }),
      makeVideo({ messageId: 102, fileName: "Eşref.Rüya.S01E02.mp4", caption: "הכבוד של אשרף פרק 2" }),
      makeVideo({ messageId: 201, fileName: "1080p BluRay זירה מדיה גומורה ע2 פ1.mp4", caption: "עונה 2 פרק 1" }),
    ];
    telegram.scanChannelVideos.mockImplementation(async () => ({
      peer: { kind: "channel", id: "555", accessHash: "999" },
      // Notice mega-channel says "עונה 2" — custom series must use its OWN title ("הכבוד של אשרף" -> season 1), not the channel title!
      title: "מגה ערוץ עונה 2",
      highestMessageId: 201,
      truncated: false,
      videos: mixedChannelVideos,
    }));
    tmdb.findSeriesPoster.mockImplementation(async (title: string) =>
      title === "גומורה" ? "https://image.tmdb.org/t/p/w500/gomorrah.jpg" : null,
    );

    const createdEsref = await service.createCustomSeries(user, {
      channelId: "-100555",
      title: "הכבוד של אשרף",
      keywords: ["הכבוד של אשרף", "Eşref"],
    });
    const createdGomorrah = await service.createCustomSeries(user, {
      channelId: "-100555",
      title: "גומורה",
      keywords: ["גומורה"],
    });

    // Wait for background scans to settle
    await new Promise((resolve) => setImmediate(resolve));

    const esrefSeriesId = `cs_${createdEsref.series.id}`;
    const gomorrahSeriesId = `cs_${createdGomorrah.series.id}`;

    const catalog = await service.getCatalog(user, "https://stream.example/user-a");
    expect(catalog.metas).toHaveLength(2);
    expect(catalog.metas).toContainEqual(
      expect.objectContaining({
        id: `tg_series_${esrefSeriesId}`,
        name: "הכבוד של אשרף",
        // TMDB returned null -> instant fallback to Telegram channel photo (still uniform poster shape)
        poster: "https://stream.example/user-a/channel/-100555/poster.jpg",
        posterShape: "poster",
      }),
    );
    expect(catalog.metas).toContainEqual(
      expect.objectContaining({
        id: `tg_series_${gomorrahSeriesId}`,
        name: "גומורה",
        // Distinct HD poster from TMDB
        poster: "https://image.tmdb.org/t/p/w500/gomorrah.jpg",
        posterShape: "poster",
      }),
    );

    // Search catalog by keyword finds the right custom series
    const searched = await service.getCatalog(user, "https://stream.example/user-a", "Eşref");
    expect(searched.metas.map((m) => m.name)).toEqual(["הכבוד של אשרף"]);

    // Verify zero mixing & custom title default season (season 1 for Eşref despite channel title "עונה 2")
    const esrefMeta = await service.getMeta(user, esrefSeriesId, "https://stream.example/user-a");
    expect((esrefMeta.meta as any).videos).toHaveLength(2);
    expect((esrefMeta.meta as any).videos[0]).toMatchObject({
      id: `tg_series_${esrefSeriesId}:1:1`,
      season: 1,
      episode: 1,
    });

    const gomorrahMeta = await service.getMeta(user, gomorrahSeriesId, "https://stream.example/user-a");
    expect((gomorrahMeta.meta as any).poster).toBe("https://image.tmdb.org/t/p/w500/gomorrah.jpg");
    expect((gomorrahMeta.meta as any).videos).toHaveLength(1);
    expect((gomorrahMeta.meta as any).videos[0]).toMatchObject({
      id: `tg_series_${gomorrahSeriesId}:2:1`,
      season: 2,
      episode: 1,
    });

    // Stremio controller decodes tg_series_cs_<id>:season:episode and streams directly from channel peer
    const controller = new SeriesChannelController(
      service,
      instanceConfig as any,
      new ConfigService({ server: { port: 3000 } }),
    );
    const req = { user, protocol: "https", get: () => "stream.example" } as unknown as Request;
    const streamsRes = await controller.streams(req, `${gomorrahSeriesId}%3A2%3A1`);
    expect(streamsRes.streams).toHaveLength(1);
    expect(streamsRes.streams[0]?.url).toBe("https://stream.example/user-a/watch/channel/555/999/201");

    // Updating dedicated selectedSeriesChannels must NOT prune custom series indexes
    await service.updateSelectedChannels(user, [], "https://stream.example");
    expect(repo.getChannel("user-a", gomorrahSeriesId)).not.toBeNull();

    // Incremental minId sync appends only new matching episodes and preserves custom title
    repo.touchCheckedAt("user-a", gomorrahSeriesId, Date.now() - 11 * 60 * 1000);
    (service as any).memoryCache.clear();
    telegram.scanChannelVideos.mockResolvedValueOnce({
      peer: { kind: "channel", id: "555", accessHash: "999" },
      title: "מגה ערוץ עונה 2",
      highestMessageId: 305,
      truncated: false,
      videos: [
        makeVideo({ messageId: 304, fileName: "Eşref.Rüya.S01E03.mp4", caption: "הכבוד של אשרף פרק 3" }),
        makeVideo({ messageId: 305, fileName: "גומורה ע2 פ2.mp4", caption: "עונה 2 פרק 2" }),
      ],
    });
    const updatedGomorrah = await service.getMeta(user, gomorrahSeriesId, "https://stream.example/user-a");
    expect((updatedGomorrah.meta as any).name).toBe("גומורה");
    expect((updatedGomorrah.meta as any).videos).toHaveLength(2);
    expect((updatedGomorrah.meta as any).videos[1]).toMatchObject({
      id: `tg_series_${gomorrahSeriesId}:2:2`,
      season: 2,
      episode: 2,
    });

    // Update, rescan, and delete custom series
    const edited = await service.updateCustomSeries(user, createdGomorrah.series.id, {
      channelId: "-100555",
      title: "גומורה HD",
      keywords: ["גומורה"],
    });
    expect(edited.series.title).toBe("גומורה HD");
    expect(repo.getChannel("user-a", gomorrahSeriesId)?.title).toBe("גומורה HD");

    const rescanned = await service.rescanCustomSeries(user, createdGomorrah.series.id);
    expect(rescanned.success).toBe(true);

    await service.deleteCustomSeries(user, createdGomorrah.series.id);
    expect(repo.getChannel("user-a", gomorrahSeriesId)).toBeNull();
    expect(customByUser["user-a"]).toHaveLength(1);
  });
});
