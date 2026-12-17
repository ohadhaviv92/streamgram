import configuration from "../../config/configuration";
import { videoExtension } from "../telegram/video-filename";
import { SupportedLanguage } from "../user/instance-profile";

export interface RawSeriesVideo {
  messageId: number;
  fileName: string | null;
  caption: string | null;
  fileSize: number;
  mimeType: string | null;
  uploadedAt?: number;
  duration?: number;
  hasSubtitles: boolean;
  isDubbed: boolean;
}

export interface ParsedSeriesEpisodeItem extends RawSeriesVideo {
  season: number;
  episode: number;
}

export type SeriesNumberingMode = "parsed" | "chronological";

export interface ParsedChannelSeries {
  numberingMode: SeriesNumberingMode;
  items: ParsedSeriesEpisodeItem[];
  seasonCount: number;
  episodeCount: number;
}

const config = configuration();
const languages = Object.values(config.language.languages);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueTerms(lists: string[][]): string[] {
  return [...new Set(lists.flat().map((term) => term.trim().toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
}

const LONG_SEASON_TERMS = uniqueTerms([
  languages.map((lang) => lang.seasonTerms.long).flat(),
]);
const SHORT_SEASON_TERMS = uniqueTerms([
  languages.map((lang) => lang.seasonTerms.short).flat(),
]);
const LONG_EPISODE_TERMS = uniqueTerms([
  languages.map((lang) => lang.episodeTerms.long).flat(),
  ["ep", "פרק", "حلقة", "cap"],
]);
const SHORT_EPISODE_TERMS = uniqueTerms([
  languages.map((lang) => lang.episodeTerms.short).flat(),
]);

const BOUNDARY_BEFORE = "(?:^|[^\\p{L}\\p{N}])";
const BOUNDARY_AFTER = "(?![\\p{L}\\p{N}])";
const QUOTE_OR_SEP = "[\"'׳״`:.\\s\\-_/]*";

const LONG_S = LONG_SEASON_TERMS.map(escapeRegex).join("|");
const SHORT_S = SHORT_SEASON_TERMS.map(escapeRegex).join("|");
const LONG_E = LONG_EPISODE_TERMS.map(escapeRegex).join("|");
const SHORT_E = SHORT_EPISODE_TERMS.map(escapeRegex).join("|");

const SEASON_EPISODE_PATTERNS: Array<{ regex: RegExp; reversed?: boolean }> = [
  // Standard Latin S01E05 / S1 E05 / S01.E05
  { regex: new RegExp(`${BOUNDARY_BEFORE}s0*([1-9]\\d?)${QUOTE_OR_SEP}e0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`, "iu") },
  // 1x05 / 01x120 (bounded season 1..99 so 1920x1080 never matches)
  { regex: new RegExp(`${BOUNDARY_BEFORE}0*([1-9]\\d?)x0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`, "iu") },
  // Long season + long/short episode across all configured languages (e.g. "עונה 1 פרק 12", "Season 2 Ep 5")
  {
    regex: new RegExp(
      `${BOUNDARY_BEFORE}(?:${LONG_S})[\\s.:\\-_"׳״']*0*([1-9]\\d?)[\\s.,:\\-_/|•–—]*(?:${LONG_E}|${SHORT_E})[\\s.:\\-_"׳״']*0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`,
      "iu",
    ),
  },
  // Short season + short/long episode (e.g. "ע1 פ12", "ע01פ05", "ע'1 פ'5", "т1 с5")
  {
    regex: new RegExp(
      `${BOUNDARY_BEFORE}(?:${SHORT_S})["'׳״.:\\s\\-]*0*([1-9]\\d?)[\\s.,:\\-_/|•–—]*(?:${LONG_E}|${SHORT_E})["'׳״.:\\s\\-]*0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`,
      "iu",
    ),
  },
  // Reversed: "פרק 12 עונה 2" / "Episode 5 Season 1"
  {
    regex: new RegExp(
      `${BOUNDARY_BEFORE}(?:${LONG_E})[\\s.:\\-_"׳״']*0*([1-9]\\d{0,3})[\\s.,:\\-_/|•–—]*(?:${LONG_S})[\\s.:\\-_"׳״']*0*([1-9]\\d?)${BOUNDARY_AFTER}`,
      "iu",
    ),
    reversed: true,
  },
];

const EPISODE_ONLY_PATTERNS: RegExp[] = [
  // Long episode terms ("פרק 120", "Episode 12", "Ep. 5", "серия 4", "الحلقة 7")
  new RegExp(`${BOUNDARY_BEFORE}(?:${LONG_E})[\\s.:\\-_#"׳״']*0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`, "iu"),
  // Short episode terms ("פ12", "פ'12", "פ 12", "E12", "E012")
  new RegExp(`${BOUNDARY_BEFORE}(?:${SHORT_E})["'׳״.:\\-]?\\s*0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`, "iu"),
  // Hash numbering ("#12", "#045")
  new RegExp(`${BOUNDARY_BEFORE}#0*([1-9]\\d{0,3})${BOUNDARY_AFTER}`, "u"),
];

const CHANNEL_SEASON_PATTERNS: RegExp[] = [
  new RegExp(`${BOUNDARY_BEFORE}(?:${LONG_S})[\\s.:\\-_"׳״']*0*([1-9]\\d?)${BOUNDARY_AFTER}`, "iu"),
  new RegExp(`${BOUNDARY_BEFORE}(?:s|ע)["'׳״]?0*([1-9]\\d?)${BOUNDARY_AFTER}`, "iu"),
];

const DISALLOWED_STANDALONE_NUMBERS = new Set([240, 360, 480, 576, 720, 1080, 1440, 2160]);

function stripDiacritics(value: string): string {
  return value.replace(/[\u0591-\u05C7\u064B-\u065F]/g, "");
}

function stripExtension(fileName: string): string {
  const ext = videoExtension(fileName);
  return ext ? fileName.slice(0, -ext.length) : fileName;
}

function cleanLine(value: string): string {
  return stripDiacritics(value).replace(/\s+/g, " ").trim();
}

function isValidSeason(season: number): boolean {
  return Number.isInteger(season) && season >= 1 && season <= 99;
}

function isValidEpisode(episode: number): boolean {
  return Number.isInteger(episode) && episode >= 1 && episode <= 9999;
}

/** Extract an explicit season from the channel title (e.g. "נער הזהב עונה 2" -> 2), else 1. */
export function extractDefaultSeasonFromChannelTitle(channelTitle?: string | null): number {
  if (!channelTitle) return 1;
  const cleaned = cleanLine(channelTitle);
  for (const pattern of CHANNEL_SEASON_PATTERNS) {
    const match = pattern.exec(cleaned);
    if (!match) continue;
    const season = Number(match[1]);
    if (isValidSeason(season)) return season;
  }
  return 1;
}

function extractStandaloneEpisode(line: string): number | null {
  const trimmed = line.replace(/^[-–—•|#\s]+|[-–—•|\s]+$/g, "").trim();
  if (!/^0*[1-9]\d{0,3}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!isValidEpisode(num)) return null;
  if (DISALLOWED_STANDALONE_NUMBERS.has(num)) return null;
  if (num >= 1950 && num <= 2035) return null;
  return num;
}

/**
 * Parse `(season, episode)` from a Telegram video's filename and caption heading lines.
 * Returns null if no episode identifier can be detected.
 */
export function parseVideoSeasonEpisode(
  fileName?: string | null,
  caption?: string | null,
  defaultSeason = 1,
): { season: number; episode: number } | null {
  const candidates: string[] = [];
  const captionLines = (caption || "")
    .split(/\r?\n/u)
    .map(cleanLine)
    .filter(Boolean)
    .slice(0, 3);
  candidates.push(...captionLines);

  if (fileName) {
    const stem = cleanLine(stripExtension(fileName));
    if (stem) candidates.push(stem);
  }

  // Pass 1: explicit season + episode (highest confidence)
  for (const line of candidates) {
    for (const { regex, reversed } of SEASON_EPISODE_PATTERNS) {
      const match = regex.exec(line);
      if (!match) continue;
      const season = Number(reversed ? match[2] : match[1]);
      const episode = Number(reversed ? match[1] : match[2]);
      if (isValidSeason(season) && isValidEpisode(episode)) {
        return { season, episode };
      }
    }
  }

  // Pass 2: explicit episode-only marker
  for (const line of candidates) {
    for (const pattern of EPISODE_ONLY_PATTERNS) {
      const match = pattern.exec(line);
      if (!match) continue;
      const episode = Number(match[1]);
      if (isValidEpisode(episode)) {
        return { season: defaultSeason, episode };
      }
    }
  }

  // Pass 3: standalone numeric filename/caption (e.g. "012.mp4" or caption "12")
  for (const line of candidates) {
    const standalone = extractStandaloneEpisode(line);
    if (standalone !== null) {
      return { season: defaultSeason, episode: standalone };
    }
  }

  return null;
}

/**
 * Parse a channel's scanned videos into seasons & episodes.
 * If at least one video has a detectable episode number, unnumbered promos/teasers are skipped.
 * If no videos have episode numbers at all, videos are numbered chronologically oldest -> newest.
 */
export function parseChannelSeriesVideos(
  videos: RawSeriesVideo[],
  channelTitle?: string | null,
  modeHint?: SeriesNumberingMode,
  chronologicalOffset = 0,
): ParsedChannelSeries {
  const defaultSeason = extractDefaultSeasonFromChannelTitle(channelTitle);
  const parsed: ParsedSeriesEpisodeItem[] = [];

  if (modeHint !== "chronological") {
    for (const video of videos) {
      const match = parseVideoSeasonEpisode(video.fileName, video.caption, defaultSeason);
      if (!match) continue;
      parsed.push({ ...video, season: match.season, episode: match.episode });
    }
  }

  let numberingMode: SeriesNumberingMode = "parsed";
  let items: ParsedSeriesEpisodeItem[] = parsed;

  if (modeHint === "chronological" || (parsed.length === 0 && videos.length > 0)) {
    numberingMode = "chronological";
    const oldestFirst = [...videos].sort((a, b) => a.messageId - b.messageId);
    items = oldestFirst.map((video, index) => ({
      ...video,
      season: defaultSeason,
      episode: chronologicalOffset + index + 1,
    }));
  } else {
    items.sort((a, b) => a.season - b.season || a.episode - b.episode || a.messageId - b.messageId);
  }

  const seasons = new Set<number>();
  const uniqueEpisodes = new Set<string>();
  for (const item of items) {
    seasons.add(item.season);
    uniqueEpisodes.add(`${item.season}:${item.episode}`);
  }

  return {
    numberingMode,
    items,
    seasonCount: seasons.size,
    episodeCount: uniqueEpisodes.size,
  };
}

const EPISODE_LABEL: Record<SupportedLanguage, string> = {
  en: "Episode",
  he: "פרק",
  ru: "Серия",
  ar: "الحلقة",
  es: "Episodio",
};

const GENERIC_STEM = /^(?:index|video|movie|file|vid|document|untitled|\d+)$/i;

/** Build a clean display title for a Stremio episode entry. */
export function formatSeriesEpisodeTitle(
  episode: number,
  sample: Pick<RawSeriesVideo, "fileName" | "caption">,
  language: SupportedLanguage = "en",
): string {
  const firstCaptionLine = (sample.caption || "")
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean);

  if (firstCaptionLine) {
    return firstCaptionLine.length > 120
      ? `${firstCaptionLine.slice(0, 117).trimEnd()}…`
      : firstCaptionLine;
  }

  if (sample.fileName) {
    const stem = stripExtension(sample.fileName).replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
    if (stem && !GENERIC_STEM.test(stem)) {
      return stem.length > 120 ? `${stem.slice(0, 117).trimEnd()}…` : stem;
    }
  }

  const label = EPISODE_LABEL[language] || EPISODE_LABEL.en;
  return `${label} ${episode}`;
}

/**
 * Normalize a filename, caption, or user keyword for tolerant local matching:
 * strips Hebrew/Arabic diacritics, Latin accents (e.g. Eşref -> esref), emojis,
 * and folds underscores/dots/hyphens/punctuation into single spaces.
 */
export function normalizeSeriesMatchText(value: string): string {
  if (!value) return "";
  return value
    .replace(/[\u0591-\u05C7\u064B-\u065F\u0670]/g, "")
    .replace(/[\p{Extended_Pictographic}\uFE0E\uFE0F\u200D]/gu, " ")
    .replace(/[\u00C0-\u024F\u1E00-\u1EFF]/g, (ch) =>
      ch === "\u0131"
        ? "i"
        : ch.normalize("NFD").replace(/[\u0300-\u036f]/g, ""),
    )
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[._\-–—/|•:,;!?()[\]{}"'׳״`~*+#\\]+/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Verify whether a video's filename or caption matches at least one custom series keyword. */
export function matchesCustomSeriesKeywords(
  video: Pick<RawSeriesVideo, "fileName" | "caption">,
  keywords: string[],
): boolean {
  const normalizedKeywords = keywords
    .map((kw) => normalizeSeriesMatchText(kw))
    .filter(Boolean);
  if (!normalizedKeywords.length) return false;

  const fileStem = video.fileName ? stripExtension(video.fileName) : "";
  const normFileName = normalizeSeriesMatchText(fileStem);
  const normCaption = normalizeSeriesMatchText(video.caption || "");
  if (!normFileName && !normCaption) return false;

  return normalizedKeywords.some(
    (kw) =>
      (normFileName.length > 0 && normFileName.includes(kw)) ||
      (normCaption.length > 0 && normCaption.includes(kw)),
  );
}

/** Format a compact episode code such as S01E01. */
export function formatEpisodeCode(season: number, episode: number): string {
  return `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}
