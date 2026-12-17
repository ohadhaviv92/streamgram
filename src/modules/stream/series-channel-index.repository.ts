import { OnModuleDestroy } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import { join, resolve } from "path";
import { logger } from "../../logger";
import { PlaybackPeer } from "../telegram/types";
import { ParsedSeriesEpisodeItem, SeriesNumberingMode } from "./series-channel-parser";

export interface IndexedSeriesChannel {
  userToken: string;
  channelId: string;
  peer: PlaybackPeer;
  title: string;
  username?: string;
  numberingMode: SeriesNumberingMode;
  lastMessageId: number;
  seasonCount: number;
  episodeCount: number;
  videoCount: number;
  truncated: boolean;
  scannedAt: number;
  checkedAt: number;
}

export interface IndexedSeriesEpisode extends ParsedSeriesEpisodeItem {
  channelId: string;
}

export abstract class SeriesChannelIndexRepository implements OnModuleDestroy {
  onModuleDestroy(): void {
    this.close();
  }

  abstract close(): void;
  abstract getChannel(userToken: string, channelId: string): IndexedSeriesChannel | null;
  abstract getChannelsForUser(userToken: string): Map<string, IndexedSeriesChannel>;
  abstract getEpisodes(userToken: string, channelId: string): IndexedSeriesEpisode[];
  abstract getEpisodeFiles(
    userToken: string,
    channelId: string,
    season: number,
    episode: number,
  ): IndexedSeriesEpisode[];
  abstract getMaxEpisodeNumber(userToken: string, channelId: string): number;
  abstract replaceChannelIndex(
    meta: Omit<IndexedSeriesChannel, "seasonCount" | "episodeCount" | "videoCount">,
    items: ParsedSeriesEpisodeItem[],
  ): IndexedSeriesChannel;
  abstract appendChannelVideos(
    userToken: string,
    channelId: string,
    updates: {
      peer: PlaybackPeer;
      title: string;
      username?: string;
      lastMessageId: number;
      scannedAt: number;
      checkedAt: number;
      truncated?: boolean;
    },
    newItems: ParsedSeriesEpisodeItem[],
  ): IndexedSeriesChannel | null;
  abstract touchCheckedAt(
    userToken: string,
    channelId: string,
    checkedAt: number,
    meta?: { title?: string; username?: string; peer?: PlaybackPeer; lastMessageId?: number },
  ): void;
  abstract deleteChannel(userToken: string, channelId: string): void;
  abstract pruneUserChannels(userToken: string, keepChannelIds: string[]): void;
  abstract deleteUser(userToken: string): void;
  abstract clearAll(): void;
}

const MAX_CAPTION_CHARS = 500;

function trimCaption(caption: string | null | undefined): string | null {
  if (!caption) return null;
  return caption.length > MAX_CAPTION_CHARS ? caption.slice(0, MAX_CAPTION_CHARS) : caption;
}

function computeStats(items: Array<{ season: number; episode: number }>) {
  const seasons = new Set<number>();
  const uniqueEpisodes = new Set<string>();
  for (const item of items) {
    seasons.add(item.season);
    uniqueEpisodes.add(`${item.season}:${item.episode}`);
  }
  return {
    seasonCount: seasons.size,
    episodeCount: uniqueEpisodes.size,
    videoCount: items.length,
  };
}

function sortEpisodes(items: IndexedSeriesEpisode[]): IndexedSeriesEpisode[] {
  return [...items].sort(
    (a, b) => a.season - b.season || a.episode - b.episode || a.messageId - b.messageId,
  );
}

// ---------------------------------------------------------------------------
// JSON storage implementation -> data/series-index.json
// ---------------------------------------------------------------------------

interface JsonChannelRecord {
  meta: IndexedSeriesChannel;
  episodes: IndexedSeriesEpisode[];
}

interface JsonSeriesIndexFile {
  version: 1;
  users: Record<string, Record<string, JsonChannelRecord>>;
}

export class JsonSeriesChannelIndexRepository extends SeriesChannelIndexRepository {
  private data: JsonSeriesIndexFile = { version: 1, users: {} };

  constructor(private readonly filePath: string) {
    super();
    if (fs.existsSync(filePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<JsonSeriesIndexFile>;
        if (parsed && parsed.users && typeof parsed.users === "object" && !Array.isArray(parsed.users)) {
          this.data = { version: 1, users: parsed.users };
        }
      } catch (error) {
        logger.warn(
          { filePath, error: (error as Error).message },
          "Unable to read series-index.json; starting with an empty series index",
        );
      }
    }
  }

  close(): void {
    // Nothing to close for file-backed JSON storage.
  }

  private persist(): void {
    const tmpPath = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(this.data)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // Filesystem may not support chmod.
      }
      fs.renameSync(tmpPath, this.filePath);
    } finally {
      if (fs.existsSync(tmpPath)) {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  private record(userToken: string, channelId: string): JsonChannelRecord | undefined {
    return this.data.users[userToken]?.[channelId];
  }

  getChannel(userToken: string, channelId: string): IndexedSeriesChannel | null {
    const entry = this.record(userToken, channelId);
    return entry ? structuredClone(entry.meta) : null;
  }

  getChannelsForUser(userToken: string): Map<string, IndexedSeriesChannel> {
    const userChannels = this.data.users[userToken];
    if (!userChannels) return new Map();
    return new Map(
      Object.entries(userChannels).map(([channelId, entry]) => [
        channelId,
        structuredClone(entry.meta),
      ]),
    );
  }

  getEpisodes(userToken: string, channelId: string): IndexedSeriesEpisode[] {
    const entry = this.record(userToken, channelId);
    return entry ? structuredClone(entry.episodes) : [];
  }

  getEpisodeFiles(
    userToken: string,
    channelId: string,
    season: number,
    episode: number,
  ): IndexedSeriesEpisode[] {
    const entry = this.record(userToken, channelId);
    if (!entry) return [];
    return structuredClone(
      entry.episodes.filter((item) => item.season === season && item.episode === episode),
    );
  }

  getMaxEpisodeNumber(userToken: string, channelId: string): number {
    const entry = this.record(userToken, channelId);
    if (!entry || !entry.episodes.length) return 0;
    let max = 0;
    for (const item of entry.episodes) {
      if (item.episode > max) max = item.episode;
    }
    return max;
  }

  replaceChannelIndex(
    meta: Omit<IndexedSeriesChannel, "seasonCount" | "episodeCount" | "videoCount">,
    items: ParsedSeriesEpisodeItem[],
  ): IndexedSeriesChannel {
    const episodes: IndexedSeriesEpisode[] = sortEpisodes(
      items.map((item) => ({
        ...item,
        channelId: meta.channelId,
        caption: trimCaption(item.caption),
      })),
    );
    const stats = computeStats(episodes);
    const saved: IndexedSeriesChannel = { ...structuredClone(meta), ...stats };
    if (!this.data.users[meta.userToken]) {
      this.data.users[meta.userToken] = {};
    }
    this.data.users[meta.userToken][meta.channelId] = { meta: saved, episodes };
    this.persist();
    return structuredClone(saved);
  }

  appendChannelVideos(
    userToken: string,
    channelId: string,
    updates: {
      peer: PlaybackPeer;
      title: string;
      username?: string;
      lastMessageId: number;
      scannedAt: number;
      checkedAt: number;
      truncated?: boolean;
    },
    newItems: ParsedSeriesEpisodeItem[],
  ): IndexedSeriesChannel | null {
    const entry = this.record(userToken, channelId);
    if (!entry) return null;

    const byMessageId = new Map<number, IndexedSeriesEpisode>(
      entry.episodes.map((ep) => [ep.messageId, ep]),
    );
    for (const item of newItems) {
      byMessageId.set(item.messageId, {
        ...item,
        channelId,
        caption: trimCaption(item.caption),
      });
    }
    const merged = sortEpisodes([...byMessageId.values()]);
    const stats = computeStats(merged);
    const updatedMeta: IndexedSeriesChannel = {
      ...entry.meta,
      peer: structuredClone(updates.peer),
      title: updates.title,
      username: updates.username,
      lastMessageId: Math.max(entry.meta.lastMessageId, updates.lastMessageId),
      scannedAt: updates.scannedAt,
      checkedAt: updates.checkedAt,
      truncated: updates.truncated === undefined ? entry.meta.truncated : updates.truncated,
      ...stats,
    };
    this.data.users[userToken][channelId] = { meta: updatedMeta, episodes: merged };
    this.persist();
    return structuredClone(updatedMeta);
  }

  touchCheckedAt(
    userToken: string,
    channelId: string,
    checkedAt: number,
    meta?: { title?: string; username?: string; peer?: PlaybackPeer; lastMessageId?: number },
  ): void {
    const entry = this.record(userToken, channelId);
    if (!entry) return;
    entry.meta = {
      ...entry.meta,
      checkedAt,
      ...(meta?.title !== undefined ? { title: meta.title } : {}),
      ...(meta?.username !== undefined ? { username: meta.username } : {}),
      ...(meta?.peer !== undefined ? { peer: structuredClone(meta.peer) } : {}),
      ...(meta?.lastMessageId !== undefined
        ? { lastMessageId: Math.max(entry.meta.lastMessageId, meta.lastMessageId) }
        : {}),
    };
    this.persist();
  }

  deleteChannel(userToken: string, channelId: string): void {
    const userChannels = this.data.users[userToken];
    if (!userChannels || !Object.prototype.hasOwnProperty.call(userChannels, channelId)) return;
    delete userChannels[channelId];
    if (Object.keys(userChannels).length === 0) delete this.data.users[userToken];
    this.persist();
  }

  pruneUserChannels(userToken: string, keepChannelIds: string[]): void {
    const userChannels = this.data.users[userToken];
    if (!userChannels) return;
    const keep = new Set(keepChannelIds);
    let changed = false;
    for (const channelId of Object.keys(userChannels)) {
      if (!keep.has(channelId)) {
        delete userChannels[channelId];
        changed = true;
      }
    }
    if (!changed) return;
    if (Object.keys(userChannels).length === 0) delete this.data.users[userToken];
    this.persist();
  }

  deleteUser(userToken: string): void {
    if (!Object.prototype.hasOwnProperty.call(this.data.users, userToken)) return;
    delete this.data.users[userToken];
    this.persist();
  }

  clearAll(): void {
    if (Object.keys(this.data.users).length === 0) return;
    this.data = { version: 1, users: {} };
    this.persist();
  }
}


export function createSeriesChannelIndexRepository(
  configService: ConfigService,
): SeriesChannelIndexRepository {
  const dataDir = resolve(configService.get<string>("storage.dataDir", "data"));
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return new JsonSeriesChannelIndexRepository(join(dataDir, "series-index.json"));
}
