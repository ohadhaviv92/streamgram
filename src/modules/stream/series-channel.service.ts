import * as crypto from "crypto";
import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnApplicationShutdown,
  Optional,
} from "@nestjs/common";
import {
  matchesChannelSearchQuery,
  TelegramNestService,
} from "../telegram/telegram.service";
import { ChannelInfo, MediaSearchResult } from "../telegram/types";
import { TmdbService } from "../tmdb/tmdb.service";
import { InstanceConfigService } from "../user/instance-config.service";
import {
  CustomSeriesEntry,
  InstanceProfile,
  SupportedLanguage,
} from "../user/instance-profile";
import { formatStreamForStremio } from "../../utils/stremio";
import { logger } from "../../logger";
import {
  extractDefaultSeasonFromChannelTitle,
  formatEpisodeCode,
  formatSeriesEpisodeTitle,
  matchesCustomSeriesKeywords,
  parseChannelSeriesVideos,
} from "./series-channel-parser";
import {
  IndexedSeriesChannel,
  IndexedSeriesEpisode,
  SeriesChannelIndexRepository,
} from "./series-channel-index.repository";

export type SeriesScanStatus = "pending" | "scanning" | "ready" | "error";

export interface SeriesChannelDashboardItem {
  id: string;
  title: string;
  username?: string;
  memberCount?: number;
  isSelected: boolean;
  scanStatus?: SeriesScanStatus;
  seasonCount?: number;
  episodeCount?: number;
  videoCount?: number;
  lastScannedAt?: number;
  truncated?: boolean;
}

export interface CustomSeriesDashboardItem {
  id: string;
  channelId: string;
  channelTitle: string;
  channelUsername?: string;
  title: string;
  keywords: string[];
  scanStatus: SeriesScanStatus;
  seasonCount?: number;
  episodeCount?: number;
  videoCount?: number;
  lastScannedAt?: number;
  truncated?: boolean;
}

export interface CustomSeriesPreviewSample {
  season: number;
  episode: number;
  code: string;
  fileName: string | null;
  caption: string | null;
  title: string;
}

export interface CustomSeriesPreviewResult {
  success: boolean;
  channelId: string;
  channelTitle: string;
  matchedVideos: number;
  seasonCount: number;
  episodeCount: number;
  truncated: boolean;
  samples: CustomSeriesPreviewSample[];
}

export const CUSTOM_SERIES_INDEX_PREFIX = "cs_";
const MEMORY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_SCAN_VIDEOS = 2000;
const PREVIEW_MAX_VIDEOS = 1000;
const PREVIEW_SAMPLE_LIMIT = 5;
const MAX_CUSTOM_SERIES = 100;
const BACKGROUND_SCAN_CONCURRENCY = 2;

const SERIES_CATALOG_LABELS: Record<
  SupportedLanguage,
  {
    subtitle: string;
    seasons: (count: number) => string;
    episodes: (count: number) => string;
  }
> = {
  en: {
    subtitle: "Telegram series channel",
    seasons: (n) => `${n} ${n === 1 ? "season" : "seasons"}`,
    episodes: (n) => `${n} ${n === 1 ? "episode" : "episodes"}`,
  },
  he: {
    subtitle: "ערוץ סדרות מטלגרם",
    seasons: (n) => (n === 1 ? "עונה 1" : `${n} עונות`),
    episodes: (n) => (n === 1 ? "פרק 1" : `${n} פרקים`),
  },
  ru: {
    subtitle: "Канал сериалов Telegram",
    seasons: (n) => `Сезонов: ${n}`,
    episodes: (n) => `Серий: ${n}`,
  },
  ar: {
    subtitle: "قناة مسلسلات تيليجرام",
    seasons: (n) => `المواسم: ${n}`,
    episodes: (n) => `الحلقات: ${n}`,
  },
  es: {
    subtitle: "Canal de series de Telegram",
    seasons: (n) => `${n} ${n === 1 ? "temporada" : "temporadas"}`,
    episodes: (n) => `${n} ${n === 1 ? "episodio" : "episodios"}`,
  },
};

function normalizeQuery(text: string): string {
  return text
    .replace(/[\u0591-\u05C7\u064B-\u065F]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

interface CachedChannelBundle {
  expiresAt: number;
  channel: IndexedSeriesChannel;
  episodes: IndexedSeriesEpisode[];
}

type SeriesTarget =
  | {
      kind: "channel";
      indexKey: string;
      telegramChannelId: string;
    }
  | {
      kind: "custom";
      indexKey: string;
      telegramChannelId: string;
      custom: CustomSeriesEntry;
    };

@Injectable()
export class SeriesChannelService implements OnApplicationShutdown {
  private readonly memoryCache = new Map<string, CachedChannelBundle>();
  private readonly inFlight = new Map<string, Promise<CachedChannelBundle | null>>();
  private readonly scanErrors = new Map<string, string>();
  private readonly backgroundQueue: Array<() => Promise<void>> = [];
  private activeBackgroundScans = 0;
  private shuttingDown = false;
  private scanRevision = 0;
  private readonly userScanRevision = new Map<string, number>();

  private readonly onSettingsRestored = (token: string) => {
    this.userScanRevision.set(token, ++this.scanRevision);
    this.onAccountDeleted(token);
    const prefix = `${token}:`;
    // Existing scans may finish, but their generation check prevents stale writes.
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
    }
  };

  private readonly onAccountDeleted = (token: string) => {
    this.evictUserCache(token);
    this.indexRepo.deleteUser(token);
  };

  private readonly onAccountsReset = () => {
    this.memoryCache.clear();
    this.scanErrors.clear();
    this.indexRepo.clearAll();
  };

  private readonly onAccountsChanged = () => {
    for (const [key, entry] of this.memoryCache) {
      const account = this.instanceConfig.getUserByToken(entry.channel.userToken);
      const seriesKey = entry.channel.channelId;
      const customId = this.parseCustomSeriesId(seriesKey);
      const stillActive = customId
        ? Boolean(account?.customSeries?.some((item) => item.id === customId))
        : Boolean(account?.selectedSeriesChannels?.includes(seriesKey));
      if (!account || !stillActive) {
        this.memoryCache.delete(key);
        this.scanErrors.delete(key);
      }
    }
  };

  constructor(
    private readonly telegramService: TelegramNestService,
    private readonly instanceConfig: InstanceConfigService,
    private readonly indexRepo: SeriesChannelIndexRepository,
    @Optional() private readonly tmdbService?: TmdbService,
  ) {
    this.instanceConfig.events.on("accountDeleted", this.onAccountDeleted);
    this.instanceConfig.events.on("accountsReset", this.onAccountsReset);
    this.instanceConfig.events.on("accountsChanged", this.onAccountsChanged);
    this.instanceConfig.events.on("settingsRestored", this.onSettingsRestored);
  }

  onApplicationShutdown(): void {
    this.shuttingDown = true;
    this.backgroundQueue.length = 0;
    this.instanceConfig.events.off("accountDeleted", this.onAccountDeleted);
    this.instanceConfig.events.off("accountsReset", this.onAccountsReset);
    this.instanceConfig.events.off("accountsChanged", this.onAccountsChanged);
    this.instanceConfig.events.off("settingsRestored", this.onSettingsRestored);
  }

  private customIndexKey(id: string): string {
    return `${CUSTOM_SERIES_INDEX_PREFIX}${id}`;
  }

  private parseCustomSeriesId(seriesId: string): string | null {
    return seriesId.startsWith(CUSTOM_SERIES_INDEX_PREFIX)
      ? seriesId.slice(CUSTOM_SERIES_INDEX_PREFIX.length)
      : null;
  }

  private cacheKey(userToken: string, indexKey: string): string {
    return `${userToken}:${indexKey}`;
  }

  private evictUserCache(userToken: string): void {
    const prefix = `${userToken}:`;
    for (const key of this.memoryCache.keys()) {
      if (key.startsWith(prefix)) this.memoryCache.delete(key);
    }
    for (const key of this.scanErrors.keys()) {
      if (key.startsWith(prefix)) this.scanErrors.delete(key);
    }
  }

  private getSelectedIds(userToken: string): string[] {
    return this.instanceConfig.getUserByToken(userToken)?.selectedSeriesChannels ?? [];
  }

  private getCustomSeries(userToken: string): CustomSeriesEntry[] {
    return this.instanceConfig.getUserByToken(userToken)?.customSeries ?? [];
  }

  private isSelected(userToken: string, channelId: string): boolean {
    return this.getSelectedIds(userToken).includes(channelId);
  }

  private resolveTarget(userToken: string, seriesId: string): SeriesTarget | null {
    const customId = this.parseCustomSeriesId(seriesId);
    if (customId !== null) {
      const custom = this.getCustomSeries(userToken).find((item) => item.id === customId);
      if (!custom) return null;
      return {
        kind: "custom",
        indexKey: seriesId,
        telegramChannelId: custom.channelId,
        custom,
      };
    }
    if (!this.isSelected(userToken, seriesId)) return null;
    return {
      kind: "channel",
      indexKey: seriesId,
      telegramChannelId: seriesId,
    };
  }

  private async verifyChannelAccess(
    user: InstanceProfile,
    channelIds: string[],
  ): Promise<void> {
    if (!channelIds.length) return;
    if (typeof this.telegramService.hasUserChannelAccess === "function") {
      const checks = await Promise.all(
        channelIds.map((id) =>
          this.telegramService.hasUserChannelAccess(
            user.token,
            user.session_string,
            id,
          ),
        ),
      );
      if (checks.some((allowed) => !allowed)) {
        throw new BadRequestException(
          "Select channels available to this Telegram account",
        );
      }
      return;
    }
    const available = await this.telegramService.getUserChannels(
      user.token,
      user.session_string,
    );
    if (
      channelIds.some(
        (id) => !available.some((channel) => channel.id === id),
      )
    ) {
      throw new BadRequestException(
        "Select channels available to this Telegram account",
      );
    }
  }

  private async resolveCustomSeriesPoster(
    user: InstanceProfile,
    entry: CustomSeriesEntry,
    baseUrl: string,
  ): Promise<string> {
    const fallback = `${baseUrl}/channel/${entry.channelId}/poster.jpg`;
    if (!this.tmdbService || typeof this.tmdbService.findSeriesPoster !== "function") {
      return fallback;
    }
    try {
      const tmdbPoster = await this.tmdbService.findSeriesPoster(
        entry.title,
        user.language,
        user.tmdb_token ?? undefined,
      );
      if (tmdbPoster) {
        return tmdbPoster;
      }
    } catch {
      // Fall back to channel photo cleanly.
    }
    return fallback;
  }

  private formatDescription(
    language: SupportedLanguage,
    channel?: Pick<IndexedSeriesChannel, "seasonCount" | "episodeCount"> | null,
  ): string {
    const labels = SERIES_CATALOG_LABELS[language] || SERIES_CATALOG_LABELS.en;
    if (!channel || channel.episodeCount <= 0) return labels.subtitle;
    return `${labels.subtitle} · ${labels.seasons(channel.seasonCount)} · ${labels.episodes(channel.episodeCount)}`;
  }

  private enqueueBackgroundScan(task: () => Promise<void>): void {
    if (this.shuttingDown) return;
    this.backgroundQueue.push(task);
    this.drainBackgroundQueue();
  }

  private drainBackgroundQueue(): void {
    while (
      !this.shuttingDown &&
      this.activeBackgroundScans < BACKGROUND_SCAN_CONCURRENCY &&
      this.backgroundQueue.length > 0
    ) {
      const next = this.backgroundQueue.shift();
      if (!next) break;
      this.activeBackgroundScans++;
      void next().finally(() => {
        this.activeBackgroundScans--;
        this.drainBackgroundQueue();
      });
    }
  }

  private buildCustomSeriesDashboardItem(
    userToken: string,
    entry: CustomSeriesEntry,
    indexed: Map<string, IndexedSeriesChannel>,
    channelLookup: Map<string, { title: string; username?: string }>,
  ): CustomSeriesDashboardItem {
    const indexKey = this.customIndexKey(entry.id);
    const key = this.cacheKey(userToken, indexKey);
    const stored = indexed.get(indexKey);
    const channelMeta = channelLookup.get(entry.channelId);

    let scanStatus: SeriesScanStatus = "pending";
    if (this.inFlight.has(key)) scanStatus = "scanning";
    else if (stored) scanStatus = "ready";
    else if (this.scanErrors.has(key)) scanStatus = "error";

    return {
      id: entry.id,
      channelId: entry.channelId,
      channelTitle: channelMeta?.title || `Channel ${entry.channelId}`,
      ...(channelMeta?.username ? { channelUsername: channelMeta.username } : {}),
      title: entry.title,
      keywords: [...entry.keywords],
      scanStatus,
      ...(stored
        ? {
            seasonCount: stored.seasonCount,
            episodeCount: stored.episodeCount,
            videoCount: stored.videoCount,
            lastScannedAt: stored.scannedAt,
            truncated: stored.truncated,
          }
        : {}),
    };
  }

  private async resolveChannelMetaMap(
    user: InstanceProfile,
    channelIds: string[],
    knownChannels: ChannelInfo[],
    indexed: Map<string, IndexedSeriesChannel>,
  ): Promise<Map<string, { title: string; username?: string }>> {
    const map = new Map<string, { title: string; username?: string }>();
    for (const ch of knownChannels) {
      map.set(ch.id, { title: ch.title, username: ch.username });
    }
    const missing: string[] = [];
    for (const channelId of new Set(channelIds)) {
      if (map.has(channelId)) continue;
      const storedChannel = indexed.get(channelId);
      if (storedChannel) {
        map.set(channelId, { title: storedChannel.title, username: storedChannel.username });
      } else {
        missing.push(channelId);
      }
    }
    if (missing.length && typeof this.telegramService.getChannelById === "function") {
      await Promise.all(
        missing.map(async (channelId) => {
          try {
            const info = await this.telegramService.getChannelById(
              user.token,
              user.session_string,
              channelId,
            );
            if (info?.title) {
              map.set(channelId, { title: info.title, username: info.username });
            }
          } catch {
            // Fall back to Channel <id>
          }
        }),
      );
    }
    return map;
  }

  private dashboardItem(
    token: string,
    channel: ChannelInfo,
    selected: string[],
    indexed: Map<string, IndexedSeriesChannel>,
  ): SeriesChannelDashboardItem {
    const isSelected = selected.includes(channel.id);
    if (!isSelected) {
      return { ...channel, isSelected: false };
    }
    const key = this.cacheKey(token, channel.id);
    const stored = indexed.get(channel.id);
    let scanStatus: SeriesScanStatus = "pending";
    if (this.inFlight.has(key)) scanStatus = "scanning";
    else if (stored) scanStatus = "ready";
    else if (this.scanErrors.has(key)) scanStatus = "error";

    return {
      ...channel,
      isSelected: true,
      scanStatus,
      ...(stored
        ? {
            seasonCount: stored.seasonCount,
            episodeCount: stored.episodeCount,
            videoCount: stored.videoCount,
            lastScannedAt: stored.scannedAt,
            truncated: stored.truncated,
          }
        : {}),
    };
  }

  /** Opening setup must not enumerate Telegram dialogs. */
  async getSelectedCatalogs(user: InstanceProfile) {
    const account = this.instanceConfig.getUserByToken(user.token);
    const pinnedIds = account?.selectedChannels ?? [];
    const liveIds = account?.selectedLiveChannels ?? [];
    const seriesIds = account?.selectedSeriesChannels ?? [];
    const custom = account?.customSeries ?? [];
    const ids = [...new Set([
      ...pinnedIds, ...liveIds, ...seriesIds, ...custom.map((item) => item.channelId),
    ])];
    const indexed = this.indexRepo.getChannelsForUser(user.token);
    const names = await this.resolveChannelMetaMap(user, ids, [], indexed);
    return {
      success: true,
      pinnedIds,
      liveIds,
      seriesIds,
      channels: ids.map((id) => this.dashboardItem(
        user.token,
        { id, ...(names.get(id) ?? { title: `Channel ${id}` }) },
        seriesIds,
        indexed,
      )),
      customSeries: custom.map((item) =>
        this.buildCustomSeriesDashboardItem(user.token, item, indexed, names),
      ),
    };
  }

  /** Dashboard list: paginated/searchable Telegram channels + selected state, custom series, and scan status/counts. */
  async getDashboardChannels(
    user: InstanceProfile,
    baseUrl: string,
    options: { offset?: number; limit?: number; query?: string; paged?: boolean } = {},
  ): Promise<{
    success: boolean;
    channels: SeriesChannelDashboardItem[];
    hasMore: boolean;
    nextOffset: number;
    selectedIds: string[];
    customSeries: CustomSeriesDashboardItem[];
    catalogUrl: string;
  }> {
    const offset = Math.max(0, options.offset ?? 0);
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));
    const query = (options.query ?? "").trim();
    const paged = options.paged ?? false;

    const selected = this.getSelectedIds(user.token);
    const customList = this.getCustomSeries(user.token);
    const indexed = this.indexRepo.getChannelsForUser(user.token);
    const validId = (channel: ChannelInfo) => /^-?[1-9]\d{0,19}$/.test(channel.id);

    let slice: ChannelInfo[];
    let hasMore = false;
    if (typeof this.telegramService.getUserChannelsPage === "function") {
      const page = await this.telegramService.getUserChannelsPage(
        user.token,
        user.session_string,
        {
          offset,
          limit,
          query,
          filter: validId,
          loadAll: !paged,
        },
      );
      slice = page.channels;
      hasMore = page.hasMore;
    } else {
      const all = (
        await this.telegramService.getUserChannels(user.token, user.session_string)
      ).filter(
        (ch) => validId(ch) && (!query || matchesChannelSearchQuery(ch, query)),
      );
      slice = paged ? all.slice(offset, offset + limit) : all;
      hasMore = paged && all.length > offset + limit;
    }

    const available: ChannelInfo[] = [...slice];
    if (offset === 0 && !query) {
      // Keep selected channels visible at the top even if they sit past the first 50 dialogs.
      const missingSelected = selected.filter(
        (id) => !available.some((channel) => channel.id === id),
      );
      if (missingSelected.length) {
        const resolved = await Promise.all(
          missingSelected.map(async (id) => {
            const stored = indexed.get(id);
            if (stored) {
              return { id, title: stored.title, username: stored.username };
            }
            const info =
              typeof this.telegramService.getChannelById === "function"
                ? await this.telegramService.getChannelById(
                    user.token,
                    user.session_string,
                    id,
                  )
                : null;
            return info || { id, title: `Channel ${id}` };
          }),
        );
        available.unshift(...resolved);
      }
    }

    const items = available.map((channel) =>
      this.dashboardItem(user.token, channel, selected, indexed),
    );

    const channelLookup =
      offset === 0 && !query && customList.length > 0
        ? await this.resolveChannelMetaMap(
            user,
            customList.map((entry) => entry.channelId),
            available,
            indexed,
          )
        : new Map<string, { title: string; username?: string }>();
    const customSeries = customList.map((entry) =>
      this.buildCustomSeriesDashboardItem(user.token, entry, indexed, channelLookup),
    );

    return {
      success: true,
      channels: items,
      hasMore,
      nextOffset: offset + slice.length,
      selectedIds: selected,
      customSeries,
      catalogUrl: `${baseUrl}/${user.token}/catalog/series/telegram_series.json`,
    };
  }

  /** Save selected dedicated series channels, prune removed indexes, and background-scan new additions. */
  async updateSelectedChannels(
    user: InstanceProfile,
    channelIds: string[],
    baseUrl: string,
  ): Promise<{ success: boolean; message: string; catalogUrl: string }> {
    const previous = this.getSelectedIds(user.token);
    const newlyAdded = channelIds.filter((id) => !previous.includes(id));
    await this.verifyChannelAccess(user, newlyAdded);

    await this.instanceConfig.updateUserSelections(user.token, {
      selectedSeriesChannels: channelIds,
    });
    const keepKeys = [
      ...channelIds,
      ...this.getCustomSeries(user.token).map((entry) => this.customIndexKey(entry.id)),
    ];
    this.indexRepo.pruneUserChannels(user.token, keepKeys);
    for (const oldId of previous) {
      if (!channelIds.includes(oldId)) {
        const key = this.cacheKey(user.token, oldId);
        this.memoryCache.delete(key);
        this.scanErrors.delete(key);
      }
    }

    // Trigger background scans for newly selected (or not-yet-indexed) channels.
    const indexed = this.indexRepo.getChannelsForUser(user.token);
    for (const channelId of channelIds) {
      if (!indexed.has(channelId)) {
        this.enqueueBackgroundScan(async () => {
          if (!this.isSelected(user.token, channelId)) return;
          try {
            await this.scanSeries(user, channelId, true);
          } catch (error) {
            logger.warn(
              { userToken: user.token, channelId, error: (error as Error).message },
              "Background series channel scan failed",
            );
          }
        });
      }
    }

    return {
      success: true,
      message: "Series channels saved",
      catalogUrl: `${baseUrl}/${user.token}/catalog/series/telegram_series.json`,
    };
  }

  /** Force a full rescan of a selected dedicated series channel. */
  async rescanChannel(
    user: InstanceProfile,
    channelId: string,
  ): Promise<{
    success: boolean;
    channelId: string;
    seasonCount: number;
    episodeCount: number;
    videoCount: number;
    lastScannedAt: number;
    truncated: boolean;
  }> {
    if (!this.isSelected(user.token, channelId)) {
      throw new NotFoundException("Series channel is not selected");
    }
    const bundle = await this.scanSeries(user, channelId, true);
    if (!bundle) {
      throw new NotFoundException("Unable to scan Telegram channel");
    }
    return {
      success: true,
      channelId,
      seasonCount: bundle.channel.seasonCount,
      episodeCount: bundle.channel.episodeCount,
      videoCount: bundle.channel.videoCount,
      lastScannedAt: bundle.channel.scannedAt,
      truncated: bundle.channel.truncated,
    };
  }

  /** Run a fast live keyword search & parse preview without saving anything. */
  async previewCustomSeries(
    user: InstanceProfile,
    input: { channelId: string; title?: string; keywords: string[] },
  ): Promise<CustomSeriesPreviewResult> {
    await this.verifyChannelAccess(user, [input.channelId]);

    const scan = await this.telegramService.scanChannelVideos(
      user.token,
      user.session_string,
      input.channelId,
      {
        minId: 0,
        maxVideos: PREVIEW_MAX_VIDEOS,
        language: user.language,
        queries: input.keywords,
      },
    );
    if (!scan) {
      throw new NotFoundException("Unable to scan Telegram channel");
    }

    const matchedVideos = scan.videos.filter((video) =>
      matchesCustomSeriesKeywords(video, input.keywords),
    );
    const effectiveTitle = input.title?.trim() || scan.title;
    const parsed = parseChannelSeriesVideos(matchedVideos, effectiveTitle);

    const samples: CustomSeriesPreviewSample[] = [];
    const seenEpisodes = new Set<string>();
    for (const item of parsed.items) {
      const epKey = `${item.season}:${item.episode}`;
      if (seenEpisodes.has(epKey)) continue;
      seenEpisodes.add(epKey);
      const firstCaptionLine = (item.caption || "")
        .split(/\r?\n/u)
        .map((line) => line.replace(/\s+/g, " ").trim())
        .find(Boolean) ?? null;
      samples.push({
        season: item.season,
        episode: item.episode,
        code: formatEpisodeCode(item.season, item.episode),
        fileName: item.fileName,
        caption: firstCaptionLine,
        title: formatSeriesEpisodeTitle(item.episode, item, user.language),
      });
      if (samples.length >= PREVIEW_SAMPLE_LIMIT) break;
    }

    return {
      success: true,
      channelId: input.channelId,
      channelTitle: scan.title,
      matchedVideos: parsed.items.length,
      seasonCount: parsed.seasonCount,
      episodeCount: parsed.episodeCount,
      truncated: scan.truncated,
      samples,
    };
  }

  /** Create a new custom series extracted from a channel by keyword and trigger a background scan. */
  async createCustomSeries(
    user: InstanceProfile,
    input: { channelId: string; title: string; keywords: string[] },
  ): Promise<{ success: boolean; series: CustomSeriesDashboardItem }> {
    const existing = this.getCustomSeries(user.token);
    if (existing.length >= MAX_CUSTOM_SERIES) {
      throw new BadRequestException("Maximum number of custom series reached");
    }
    await this.verifyChannelAccess(user, [input.channelId]);

    const existingIds = new Set(existing.map((item) => item.id));
    let id = crypto.randomBytes(6).toString("hex");
    while (existingIds.has(id)) {
      id = crypto.randomBytes(6).toString("hex");
    }

    const entry: CustomSeriesEntry = {
      id,
      channelId: input.channelId,
      title: input.title.trim(),
      keywords: [...input.keywords],
    };

    await this.instanceConfig.updateUserSelections(user.token, {
      customSeries: [...existing, entry],
    });

    const indexKey = this.customIndexKey(entry.id);
    this.enqueueBackgroundScan(async () => {
      if (!this.resolveTarget(user.token, indexKey)) return;
      try {
        await this.scanSeries(user, indexKey, true);
      } catch (error) {
        logger.warn(
          { userToken: user.token, seriesId: indexKey, error: (error as Error).message },
          "Background custom series scan failed",
        );
      }
    });

    const indexed = this.indexRepo.getChannelsForUser(user.token);
    const channelLookup = await this.resolveChannelMetaMap(
      user,
      [entry.channelId],
      [],
      indexed,
    );
    const series = this.buildCustomSeriesDashboardItem(
      user.token,
      entry,
      indexed,
      channelLookup,
    );
    if (series.scanStatus === "pending") {
      series.scanStatus = "scanning";
    }
    return { success: true, series };
  }

  /** Update an existing custom series and rescan if its channel, keywords, or default season changed. */
  async updateCustomSeries(
    user: InstanceProfile,
    id: string,
    input: { channelId: string; title: string; keywords: string[] },
  ): Promise<{ success: boolean; series: CustomSeriesDashboardItem }> {
    const existing = this.getCustomSeries(user.token);
    const index = existing.findIndex((item) => item.id === id);
    if (index < 0) {
      throw new NotFoundException("Custom series not found");
    }
    const previous = existing[index];
    if (input.channelId !== previous.channelId) {
      await this.verifyChannelAccess(user, [input.channelId]);
    }

    const updated: CustomSeriesEntry = {
      id,
      channelId: input.channelId,
      title: input.title.trim(),
      keywords: [...input.keywords],
    };
    const nextList = [...existing];
    nextList[index] = updated;

    await this.instanceConfig.updateUserSelections(user.token, {
      customSeries: nextList,
    });

    const indexKey = this.customIndexKey(id);
    const cacheKey = this.cacheKey(user.token, indexKey);
    this.memoryCache.delete(cacheKey);
    this.scanErrors.delete(cacheKey);

    const needsRescan =
      previous.channelId !== updated.channelId ||
      previous.keywords.length !== updated.keywords.length ||
      previous.keywords.some((kw, i) => kw !== updated.keywords[i]) ||
      extractDefaultSeasonFromChannelTitle(previous.title) !==
        extractDefaultSeasonFromChannelTitle(updated.title);

    if (needsRescan) {
      this.indexRepo.deleteChannel(user.token, indexKey);
      this.enqueueBackgroundScan(async () => {
        if (!this.resolveTarget(user.token, indexKey)) return;
        try {
          await this.scanSeries(user, indexKey, true);
        } catch (error) {
          logger.warn(
            { userToken: user.token, seriesId: indexKey, error: (error as Error).message },
            "Background custom series rescan failed",
          );
        }
      });
    } else if (previous.title !== updated.title) {
      const stored = this.indexRepo.getChannel(user.token, indexKey);
      if (stored) {
        this.indexRepo.touchCheckedAt(user.token, indexKey, stored.checkedAt, {
          title: updated.title,
        });
      }
    }

    const indexed = this.indexRepo.getChannelsForUser(user.token);
    const channelLookup = await this.resolveChannelMetaMap(
      user,
      [updated.channelId],
      [],
      indexed,
    );
    const series = this.buildCustomSeriesDashboardItem(
      user.token,
      updated,
      indexed,
      channelLookup,
    );
    if (needsRescan && series.scanStatus === "pending") {
      series.scanStatus = "scanning";
    }
    return { success: true, series };
  }

  /** Delete a custom series and remove its cached/persisted episode index. */
  async deleteCustomSeries(
    user: InstanceProfile,
    id: string,
  ): Promise<{ success: boolean; id: string }> {
    const existing = this.getCustomSeries(user.token);
    if (!existing.some((item) => item.id === id)) {
      throw new NotFoundException("Custom series not found");
    }
    const nextList = existing.filter((item) => item.id !== id);
    await this.instanceConfig.updateUserSelections(user.token, {
      customSeries: nextList,
    });

    const indexKey = this.customIndexKey(id);
    const cacheKey = this.cacheKey(user.token, indexKey);
    this.memoryCache.delete(cacheKey);
    this.scanErrors.delete(cacheKey);
    this.indexRepo.deleteChannel(user.token, indexKey);
    return { success: true, id };
  }

  /** Force a full rescan of a saved custom series. */
  async rescanCustomSeries(
    user: InstanceProfile,
    id: string,
  ): Promise<{
    success: boolean;
    id: string;
    seasonCount: number;
    episodeCount: number;
    videoCount: number;
    lastScannedAt: number;
    truncated: boolean;
  }> {
    const indexKey = this.customIndexKey(id);
    if (!this.resolveTarget(user.token, indexKey)) {
      throw new NotFoundException("Custom series not found");
    }
    const bundle = await this.scanSeries(user, indexKey, true);
    if (!bundle) {
      throw new NotFoundException("Unable to scan Telegram channel");
    }
    return {
      success: true,
      id,
      seasonCount: bundle.channel.seasonCount,
      episodeCount: bundle.channel.episodeCount,
      videoCount: bundle.channel.videoCount,
      lastScannedAt: bundle.channel.scannedAt,
      truncated: bundle.channel.truncated,
    };
  }

  /** Stremio catalog (and optional Stremio search) — never blocks on full message scans. */
  async getCatalog(
    user: InstanceProfile,
    baseUrl: string,
    searchQuery?: string,
  ): Promise<{ metas: Array<Record<string, unknown>> }> {
    const selected = this.getSelectedIds(user.token);
    const customList = this.getCustomSeries(user.token);
    if (!selected.length && !customList.length) return { metas: [] };

    const indexed = this.indexRepo.getChannelsForUser(user.token);
    const normalizedSearch = searchQuery ? normalizeQuery(searchQuery) : "";

    const [channelEntries, customEntries] = await Promise.all([
      Promise.all(
        selected.map(async (channelId) => {
          const stored = indexed.get(channelId);
          let title = stored?.title;
          let username = stored?.username;

          if (!title) {
            try {
              const info = await this.telegramService.getChannelById(
                user.token,
                user.session_string,
                channelId,
              );
              if (info?.title) title = info.title;
              if (info?.username) username = info.username;
            } catch (error) {
              logger.warn(
                { channelId, error: (error as Error).message },
                "Failed to resolve unindexed series channel title for catalog",
              );
            }
          }

          const resolvedTitle = title || `Channel ${channelId}`;
          if (normalizedSearch) {
            const haystack = normalizeQuery(`${resolvedTitle} ${username || ""}`);
            if (!haystack.includes(normalizedSearch)) return null;
          }

          return {
            id: `tg_series_${channelId}`,
            type: "series",
            name: resolvedTitle,
            poster: `${baseUrl}/channel/${channelId}/poster.jpg`,
            posterShape: "poster",
            description: this.formatDescription(user.language, stored),
          };
        }),
      ),
      Promise.all(
        customList.map(async (entry) => {
          if (normalizedSearch) {
            const haystack = normalizeQuery(`${entry.title} ${entry.keywords.join(" ")}`);
            if (!haystack.includes(normalizedSearch)) return null;
          }

          const indexKey = this.customIndexKey(entry.id);
          const stored = indexed.get(indexKey);
          const poster = await this.resolveCustomSeriesPoster(
            user,
            entry,
            baseUrl,
          );

          return {
            id: `tg_series_${indexKey}`,
            type: "series",
            name: entry.title,
            poster,
            posterShape: "poster",
            description: this.formatDescription(user.language, stored),
          };
        }),
      ),
    ]);

    return {
      metas: [...channelEntries, ...customEntries].filter(
        (item): item is NonNullable<typeof item> => item !== null,
      ),
    };
  }

  /** Stremio series meta: seasons & episodes from 10-min cache / storage + incremental sync. */
  async getMeta(
    user: InstanceProfile,
    seriesId: string,
    baseUrl: string,
  ): Promise<{ meta: Record<string, unknown> | null }> {
    const target = this.resolveTarget(user.token, seriesId);
    if (!target) {
      return { meta: null };
    }

    const [bundle, poster] = await Promise.all([
      this.ensureFreshIndex(user, seriesId),
      target.kind === "custom"
        ? this.resolveCustomSeriesPoster(user, target.custom, baseUrl)
        : Promise.resolve(`${baseUrl}/channel/${target.telegramChannelId}/poster.jpg`),
    ]);

    if (!bundle) {
      return {
        meta: {
          id: `tg_series_${seriesId}`,
          type: "series",
          name: target.kind === "custom" ? target.custom.title : `Channel ${seriesId}`,
          poster,
          posterShape: "poster",
          description: this.formatDescription(user.language, null),
          videos: [],
        },
      };
    }

    // Group multiple files for the same (season, episode) into one Stremio episode entry.
    const grouped = new Map<string, IndexedSeriesEpisode[]>();
    for (const item of bundle.episodes) {
      const key = `${item.season}:${item.episode}`;
      const list = grouped.get(key);
      if (list) list.push(item);
      else grouped.set(key, [item]);
    }

    const videos = [...grouped.values()]
      .sort((a, b) => a[0].season - b[0].season || a[0].episode - b[0].episode)
      .map((files) => {
        const primary = files[0];
        const uploadedAt = files
          .map((file) => file.uploadedAt)
          .filter((ts): ts is number => typeof ts === "number" && ts > 0)
          .sort((a, b) => a - b)[0];

        return {
          id: `tg_series_${seriesId}:${primary.season}:${primary.episode}`,
          title: formatSeriesEpisodeTitle(primary.episode, primary, user.language),
          season: primary.season,
          episode: primary.episode,
          released: uploadedAt
            ? new Date(uploadedAt * 1000).toISOString()
            : new Date(0).toISOString(),
        };
      });

    return {
      meta: {
        id: `tg_series_${seriesId}`,
        type: "series",
        name: target.kind === "custom" ? target.custom.title : bundle.channel.title,
        poster,
        posterShape: "poster",
        description: this.formatDescription(user.language, bundle.channel),
        videos,
      },
    };
  }

  /** Stremio stream lookup: instant memory/storage lookup with 0 Telegram RPCs on cache/DB hit. */
  async getEpisodeStreams(
    user: InstanceProfile,
    seriesId: string,
    season: number,
    episode: number,
    baseUrl: string,
  ): Promise<{ streams: Array<ReturnType<typeof formatStreamForStremio>> }> {
    const target = this.resolveTarget(user.token, seriesId);
    if (!target) {
      return { streams: [] };
    }

    const key = this.cacheKey(user.token, seriesId);
    const cached = this.memoryCache.get(key);
    let channel: IndexedSeriesChannel | null = cached?.channel ?? null;
    let files: IndexedSeriesEpisode[] = [];

    if (cached) {
      files = cached.episodes.filter(
        (item) => item.season === season && item.episode === episode,
      );
    } else {
      channel = this.indexRepo.getChannel(user.token, seriesId);
      if (channel) {
        files = this.indexRepo.getEpisodeFiles(user.token, seriesId, season, episode);
      }
    }

    // If never scanned or the requested episode isn't indexed yet, refresh once.
    if (!channel || files.length === 0) {
      const fresh = await this.ensureFreshIndex(user, seriesId);
      if (fresh) {
        channel = fresh.channel;
        files = fresh.episodes.filter(
          (item) => item.season === season && item.episode === episode,
        );
      }
    }

    if (!channel || !files.length) {
      return { streams: [] };
    }

    const resolvedChannel = channel;
    const displayTitle = target.kind === "custom" ? target.custom.title : resolvedChannel.title;
    const streams = files
      .map((file) => {
        const mediaResult: MediaSearchResult = {
          peer: resolvedChannel.peer,
          chatId: resolvedChannel.peer.id,
          channelTitle: displayTitle,
          messageId: file.messageId,
          fileName: file.fileName,
          fileSize: file.fileSize,
          uploadedAt: file.uploadedAt,
          mimeType: file.mimeType,
          caption: file.caption,
          hasSubtitles: file.hasSubtitles,
          isDubbed: file.isDubbed,
          season: file.season,
          episode: file.episode,
        };
        return formatStreamForStremio(
          user.token,
          mediaResult,
          {
            title: displayTitle,
            episodeInfo: { season: file.season, episode: file.episode },
          },
          baseUrl,
          user.language,
        );
      })
      .filter((stream): stream is NonNullable<typeof stream> => Boolean(stream));

    return { streams };
  }

  /**
   * Ensure the series index is loaded and fresh within the 10-minute cache window.
   * When stale, checks Telegram only for newer media (`minId: lastMessageId`).
   */
  async ensureFreshIndex(
    user: InstanceProfile,
    seriesId: string,
  ): Promise<CachedChannelBundle | null> {
    const key = this.cacheKey(user.token, seriesId);
    const now = Date.now();
    const cached = this.memoryCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached;
    }

    const existing = this.indexRepo.getChannel(user.token, seriesId);
    if (existing && now - existing.checkedAt < MEMORY_CACHE_TTL_MS) {
      const episodes = this.indexRepo.getEpisodes(user.token, seriesId);
      const bundle: CachedChannelBundle = {
        expiresAt: existing.checkedAt + MEMORY_CACHE_TTL_MS,
        channel: existing,
        episodes,
      };
      this.memoryCache.set(key, bundle);
      return bundle;
    }

    try {
      return await this.scanSeries(user, seriesId, !existing);
    } catch (error) {
      logger.warn(
        { userToken: user.token, seriesId, error: (error as Error).message },
        "Series channel sync failed; serving persisted index if available",
      );
      if (existing) {
        const episodes = this.indexRepo.getEpisodes(user.token, seriesId);
        return {
          expiresAt: now + 60_000,
          channel: existing,
          episodes,
        };
      }
      return null;
    }
  }

  private scanSeries(
    user: InstanceProfile,
    seriesId: string,
    forceFull: boolean,
  ): Promise<CachedChannelBundle | null> {
    const key = this.cacheKey(user.token, seriesId);
    const running = this.inFlight.get(key);
    if (running) return running;

    const revision = this.userScanRevision.get(user.token);
    const task = this.executeScan(user, seriesId, forceFull)
      .catch((error) => {
        if (revision === this.userScanRevision.get(user.token)) this.scanErrors.set(key, (error as Error).message || "Scan failed");
        throw error;
      })
      .finally(() => {
        if (this.inFlight.get(key) === task) this.inFlight.delete(key);
      });

    this.inFlight.set(key, task);
    return task;
  }

  private async executeScan(
    user: InstanceProfile,
    seriesId: string,
    forceFull: boolean,
  ): Promise<CachedChannelBundle | null> {
    const revision = this.userScanRevision.get(user.token);
    const target = this.resolveTarget(user.token, seriesId);
    if (!target) return null;

    const indexKey = target.indexKey;
    const key = this.cacheKey(user.token, indexKey);
    const existing = forceFull ? null : this.indexRepo.getChannel(user.token, indexKey);
    const minId = existing ? existing.lastMessageId : 0;

    const scan = await this.telegramService.scanChannelVideos(
      user.token,
      user.session_string,
      target.telegramChannelId,
      {
        minId,
        maxVideos: MAX_SCAN_VIDEOS,
        language: user.language,
        ...(target.kind === "custom" ? { queries: target.custom.keywords } : {}),
      },
    );

    if (!scan || revision !== this.userScanRevision.get(user.token)) return null;
    const now = Date.now();
    this.scanErrors.delete(key);

    const effectiveTitle = target.kind === "custom" ? target.custom.title : scan.title;
    const matchedVideos =
      target.kind === "custom"
        ? scan.videos.filter((video) =>
            matchesCustomSeriesKeywords(video, target.custom.keywords),
          )
        : scan.videos;

    // Incremental path: existing index is present
    if (existing) {
      if (matchedVideos.length === 0) {
        // No new matching media messages — skip index rewrite!
        this.indexRepo.touchCheckedAt(user.token, indexKey, now, {
          title: effectiveTitle,
          username: scan.username,
          peer: scan.peer,
          lastMessageId: scan.highestMessageId,
        });
        const refreshedChannel: IndexedSeriesChannel = {
          ...existing,
          title: effectiveTitle,
          username: scan.username,
          peer: scan.peer,
          lastMessageId: Math.max(existing.lastMessageId, scan.highestMessageId),
          checkedAt: now,
        };
        const episodes = this.indexRepo.getEpisodes(user.token, indexKey);
        const bundle: CachedChannelBundle = {
          expiresAt: now + MEMORY_CACHE_TTL_MS,
          channel: refreshedChannel,
          episodes,
        };
        this.memoryCache.set(key, bundle);
        return bundle;
      }

      // New matching video messages arrived! Parse only the new ones and append.
      const chronologicalOffset =
        existing.numberingMode === "chronological"
          ? this.indexRepo.getMaxEpisodeNumber(user.token, indexKey)
          : 0;
      const parsedNew = parseChannelSeriesVideos(
        matchedVideos,
        effectiveTitle,
        existing.numberingMode,
        chronologicalOffset,
      );

      if (parsedNew.items.length === 0) {
        // Only unnumbered promo videos were posted — bump lastMessageId & checkedAt only.
        this.indexRepo.touchCheckedAt(user.token, indexKey, now, {
          title: effectiveTitle,
          username: scan.username,
          peer: scan.peer,
          lastMessageId: scan.highestMessageId,
        });
        const refreshedChannel: IndexedSeriesChannel = {
          ...existing,
          title: effectiveTitle,
          username: scan.username,
          peer: scan.peer,
          lastMessageId: Math.max(existing.lastMessageId, scan.highestMessageId),
          checkedAt: now,
        };
        const episodes = this.indexRepo.getEpisodes(user.token, indexKey);
        const bundle: CachedChannelBundle = {
          expiresAt: now + MEMORY_CACHE_TTL_MS,
          channel: refreshedChannel,
          episodes,
        };
        this.memoryCache.set(key, bundle);
        return bundle;
      }

      const updatedChannel = this.indexRepo.appendChannelVideos(
        user.token,
        indexKey,
        {
          peer: scan.peer,
          title: effectiveTitle,
          username: scan.username,
          lastMessageId: scan.highestMessageId,
          scannedAt: now,
          checkedAt: now,
          truncated: existing.truncated || scan.truncated,
        },
        parsedNew.items,
      );
      if (!updatedChannel) return null;
      const episodes = this.indexRepo.getEpisodes(user.token, indexKey);
      const bundle: CachedChannelBundle = {
        expiresAt: now + MEMORY_CACHE_TTL_MS,
        channel: updatedChannel,
        episodes,
      };
      this.memoryCache.set(key, bundle);
      return bundle;
    }

    // Full scan path
    const parsed = parseChannelSeriesVideos(matchedVideos, effectiveTitle);
    const saved = this.indexRepo.replaceChannelIndex(
      {
        userToken: user.token,
        channelId: indexKey,
        peer: scan.peer,
        title: effectiveTitle,
        username: scan.username,
        numberingMode: parsed.numberingMode,
        lastMessageId: scan.highestMessageId,
        truncated: scan.truncated,
        scannedAt: now,
        checkedAt: now,
      },
      parsed.items,
    );
    const episodes = this.indexRepo.getEpisodes(user.token, indexKey);
    const bundle: CachedChannelBundle = {
      expiresAt: now + MEMORY_CACHE_TTL_MS,
      channel: saved,
      episodes,
    };
    this.memoryCache.set(key, bundle);
    return bundle;
  }
}
