import { NotificationSettings } from "../notifications/dto/notification-settings.dto";
export type SupportedLanguage = "en" | "he" | "ru" | "ar" | "es";

export interface CustomSeriesEntry {
  /** Short URL-safe identifier (unique per user). */
  id: string;
  /** Canonical Telegram channel or chat ID containing this series. */
  channelId: string;
  /** User-facing series title shown in Stremio and used for TMDB poster lookup. */
  title: string;
  /** One or more keywords matched against video filenames and captions. */
  keywords: string[];
}

/**
 * A single user's persisted entry inside the `users` map.
 */
export interface UserEntry {
  /** Unix timestamp in milliseconds; absent for accounts created before tracking. */
  createdAt?: number;
  /** Optional display name (not used for auth). */
  name?: string;
  telegramId?: string;
  language?: SupportedLanguage;
  /** Telegram phone number (with + prefix). */
  phone: string;
  /** Authenticated Telegram session string. */
  sessionString: string;
  /** Short URL-safe token generated once and stored alongside the entry. */
  token: string;
  /** IDs of selected folders for this user. */
  selectedFolders?: number[];
  /** IDs of selected channels for this user. */
  selectedChannels?: string[];
  /** Channels selected for native Telegram live broadcasts. */
  selectedLiveChannels?: string[];
  /** Channels converted into custom Stremio series catalogs. */
  selectedSeriesChannels?: string[];
  /** Custom series extracted from multi-series Telegram channels by keyword. */
  customSeries?: CustomSeriesEntry[];
  /** Whether to show the instructional file-matching tag video in stream results (default: true). */
  tagAssistantEnabled?: boolean;
}

/**
 * The account profile used by streaming services.
 *
 * Keeps the existing snake_case field names used by streaming code while
 * reflecting the per-user token and session from the users map.
 */
export interface InstanceProfile {
  id: 1;
  phone: string | null;
  session_string: string;
  /** The short per-user URL-safe token (used as route prefix). */
  token: string;
  language: SupportedLanguage;
  tmdb_token: string | null;
  selected_folders: string;
  selected_channels: string;
  tag_assistant_enabled?: boolean;
}

export interface PersistedInstanceConfig {
  notifications?: NotificationSettings;
  adminPasswordHash?: string;
  managementInitialized?: boolean;
  adminProtection?: boolean;
  invitations?: InvitationRecord[];
  publicUrl?: string;
  telegram?: {
    apiId?: number;
    apiHash?: string;
  };
  tmdb?: {
    bearerToken?: string;
  };
  preferredLanguage?: SupportedLanguage;
  /** Map of userToken → UserEntry. */
  users?: Record<string, UserEntry>;
}

export interface EffectiveInstanceConfig {
  publicUrl: string;
  telegram: {
    apiId: number;
    apiHash: string;
  };
  tmdb: {
    bearerToken: string;
  };
  preferredLanguage: SupportedLanguage;
}

export interface InvitationRecord {
  id: string;
  name?: string;
  secretHash: string;
  createdAt: number;
  expiresAt: number;
  revokedAt?: number;
  usedAt?: number;
}

export type AuthOwner =
  | { kind: "admin"; id: string }
  | { kind: "invitation"; id: string }
  | { kind: "user"; id: string };
