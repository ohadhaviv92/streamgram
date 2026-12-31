import { Injectable, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Buffer } from "buffer";
import { TelegramClient } from "teleproto";
import { Api } from "teleproto";
import { TypeNotFoundError } from "teleproto/errors";
import { StringSession } from "teleproto/sessions";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { CustomMessage as Message } from "teleproto/tl/custom/message";
import { EntityLike } from "teleproto/define";
import bigInt from "big-integer";
import { getInputPeer, strippedPhotoToJpg } from "teleproto/Utils";
import { computeCheck } from "teleproto/Password";
import { CacheService } from "../cache/cache.service";
import { MediaDetails } from "../tmdb/types";
import { TmdbService } from "../tmdb/tmdb.service";
import { EpisodeMatcher } from "./episode-matcher";
import { videoExtension } from "./video-filename";
import { containsTitle, foldArabic, matchMediaIndicators, normalizeSearchText } from "../../utils/search-text";
import { MediaSearchResult, EpisodeInfo, PlaybackPeer } from "./types";
import { logger } from "../../logger";
import { TelegramClientManager } from "./telegram-client.manager";
import { InstanceConfigService } from "../user/instance-config.service";
import { InstanceProfile } from "../user/instance-profile";
import { inSearchPhase, measureGlobalSearch, measureSearch, recordSearchCacheHit } from "./search-measurement";

export class TelegramClientUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramClientUnavailableError";
  }
}

export class PasswordRequiredError extends Error {
  constructor(message: string, public readonly sessionString?: string) {
    super(message);
    this.name = "PasswordRequiredError";
  }
}

// Symbols used to split titles (e.g., "Avengers: Endgame" -> "Avengers")
const TITLE_SPLIT_SYMBOLS = [":", "-"];

// Keep ambiguous episode hits in the ordinary cache so a live tag can supersede them.
type OrdinarySearchHit = MediaSearchResult | { ambiguous: MediaSearchResult };

interface UserChannelsCursorState {
  expiresAt: number;
  sessionKey: string;
  channels: import("./types").ChannelInfo[];
  seenIds: Set<string>;
  seenCursors: Set<string>;
  stage: "main" | "archived" | "done";
  offsetDate: number;
  offsetId: number;
  offsetPeer: Api.TypeInputPeer;
  pagesFetched: number;
  inFlight: Promise<void>;
}

const USER_CHANNELS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_DIALOG_PAGES = 50;

function normalizeChannelSearch(text: string): string {
  return text
    .replace(/[\u0591-\u05C7\u064B-\u065F]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function matchesChannelSearchQuery(
  channel: Pick<import("./types").ChannelInfo, "id" | "title" | "username">,
  query: string,
): boolean {
  const tokens = normalizeChannelSearch(query).split(" ").filter(Boolean);
  if (!tokens.length) return true;
  const textHaystack = normalizeChannelSearch(
    `${channel.title || ""} ${channel.username ? `@${channel.username} ${channel.username}` : ""}`,
  );
  const idStr = String(channel.id).toLowerCase();
  return tokens.every(
    (token) =>
      textHaystack.includes(token) ||
      ((token.startsWith("-") || /^\d{4,}$/.test(token)) && idStr.includes(token)),
  );
}

@Injectable()
export class TelegramNestService {
  private activeLibraryThumbnails = 0;
  private readonly activeControllers = new Set<AbortController>();
  private readonly downloadCooldowns = new WeakMap<TelegramClient, number>();
  private readonly userChannelsCache = new Map<string, UserChannelsCursorState>();
  private readonly seriesChatSearchCache = new WeakMap<TelegramClient, Map<string, {
    expiresAt: number;
    channels: Promise<Array<Api.Channel | Api.Chat>>;
  }>>();

  private TELEGRAM_CONFIG: any;
  private LANGUAGE_CONFIG: any;
  private SEARCH_RESULTS: any;
  private SEARCH_CONFIG: any;
  private STREAMING_CONFIG: any;

  constructor(
    private readonly cache: CacheService,
    private readonly configService: ConfigService,
    private readonly clientManager: TelegramClientManager,
    @Optional() private readonly instanceConfig?: InstanceConfigService,
    @Optional() private readonly tmdb?: TmdbService,
  ) {
    this.TELEGRAM_CONFIG = {
      apiId: this.configService.get<number>("telegram.apiId", 0),
      apiHash: this.configService.get<string>("telegram.apiHash", ""),
    };
    this.LANGUAGE_CONFIG = this.configService.get("language", {});
    this.SEARCH_RESULTS = this.configService.get("searchResults", {});
    this.SEARCH_CONFIG = this.configService.get("search", {});
    this.STREAMING_CONFIG = this.configService.get("streaming", {});
  }

  /**
   * Get the Telegram client for a specific user
   * @param _instanceKey - Compatibility parameter for the local instance
   * @param sessionString - The local instance's session string
   */
  async getClientForUser(
    userToken: string,
    sessionString: string,
  ): Promise<TelegramClient> {
    return this.clientManager.getOrInitializeClient(userToken, sessionString);
  }

  /**
   * Check if the Telegram client is connected and session is valid
   * @param _instanceKey - Compatibility parameter for the local instance
   * @param sessionString - The local instance's session string
   */
  async checkTelegramConnection(
    userToken: string,
    sessionString: string,
  ): Promise<boolean> {
    try {
      const client = await this.getClientForUser(userToken, sessionString);
      if (!client.connected) return false;

      // Perform a small request to verify the session is really active
      await client.getMe();
      return true;
    } catch (error) {
      logger.error(
        { userToken, error: (error as Error).message },
        "Telegram active connection check failed",
      );
      return false;
    }
  }

  /**
   * Get the phone number associated with the authenticated Telegram session.
   * The caller is responsible for masking the value before returning it.
   */
  async getTelegramPhone(
    userToken: string,
    sessionString: string,
  ): Promise<string | null> {
    try {
      const client = await this.getClientForUser(userToken, sessionString);
      if (!client.connected) return null;

      const me = await client.getMe();
      if (!me || !("phone" in me) || !me.phone) return null;

      return String(me.phone);
    } catch (error) {
      logger.warn(
        { error: (error as Error).message },
        "Failed to retrieve Telegram account phone number",
      );
      return null;
    }
  }

  /**
   * Send authentication code to a phone number
   * Creates a temporary Telegram client to send the code
   * Returns the phoneCodeHash and temporary session string that must be used for verification
   */
  async sendAuthCode(phone: string): Promise<{
    phoneCodeHash: string;
    isCodeViaApp: boolean;
    tempSessionString: string;
  }> {
    const telegramConfig = this.getTelegramConfig();
    const tempClient = new TelegramClient(
      new StringSession(""),
      telegramConfig.apiId,
      telegramConfig.apiHash,
      {
        connectionRetries: 5,
      },
    );

    try {
      await tempClient.connect();

      const result = await tempClient.invoke(
        new Api.auth.SendCode({
          phoneNumber: phone,
          apiId: telegramConfig.apiId,
          apiHash: telegramConfig.apiHash,
          settings: new Api.CodeSettings({
            allowFlashcall: false,
            currentNumber: false,
            allowAppHash: false,
            allowMissedCall: false,
          }),
        }),
      );

      // Save the session string BEFORE disconnecting
      // This session must be used later to verify the code
      const sessionRaw = tempClient.session.save();
      const tempSessionString =
        typeof sessionRaw === "string" ? sessionRaw : "";

      // Disconnect the temporary client
      await tempClient.disconnect();
      await tempClient.destroy();

      // Handle the result properly based on its type
      let phoneCodeHash = "";
      let isCodeViaApp = false;

      if ("phoneCodeHash" in result) {
        phoneCodeHash = result.phoneCodeHash;
      }

      if ("type" in result) {
        isCodeViaApp = result.type instanceof Api.auth.SentCodeTypeApp;
      }

      if (!phoneCodeHash || !tempSessionString) {
        throw new Error("Failed to get phoneCodeHash or session string");
      }

      return {
        phoneCodeHash,
        isCodeViaApp,
        tempSessionString,
      };
    } catch (error) {
      try {
        await tempClient.disconnect();
        await tempClient.destroy();
      } catch (disconnectError) {
        logger.warn(
          { error: disconnectError },
          "Failed to disconnect temporary client",
        );
      }
      logger.error({ error, phone }, "Failed to send authentication code");
      throw error;
    }
  }

  /**
   * Verify the authentication code and return a session string
   * IMPORTANT: Must use the same tempSessionString from sendAuthCode
   * Supports optional 2FA password for accounts with two-factor authentication enabled
   */
  async verifyAuthCode(
    phone: string,
    code: string,
    phoneCodeHash: string,
    tempSessionString: string,
    password?: string,
    passwordRequired = false,
  ): Promise<string> {
    const telegramConfig = this.getTelegramConfig();
    const tempClient = new TelegramClient(
      new StringSession(tempSessionString),
      telegramConfig.apiId,
      telegramConfig.apiHash,
      { connectionRetries: 5 },
    );

    try {
      await tempClient.connect();
      // Once Telegram accepts the code, retries must continue with the saved
      // session and CheckPassword rather than submitting the one-time code again.
      if (!passwordRequired) {
        try {
          await tempClient.invoke(
            new Api.auth.SignIn({
              phoneNumber: phone,
              phoneCodeHash,
              phoneCode: code,
            }),
          );
        } catch (error) {
          if (
            (error as { errorMessage?: string }).errorMessage !==
            "SESSION_PASSWORD_NEEDED"
          )
            throw error;
          passwordRequired = true;
        }
      }

      if (passwordRequired) {
        if (!password) {
          throw new PasswordRequiredError(
            "Enter your Telegram two-step verification password.",
            String(tempClient.session.save()),
          );
        }
        try {
          const passwordSrpResult = await tempClient.invoke(
            new Api.account.GetPassword(),
          );
          const passwordHash = await computeCheck(passwordSrpResult, password);
          await tempClient.invoke(
            new Api.auth.CheckPassword({ password: passwordHash }),
          );
        } catch (error) {
          throw new PasswordRequiredError(
            (error as { errorMessage?: string }).errorMessage ===
            "PASSWORD_HASH_INVALID"
              ? "Incorrect Telegram password. Try again."
              : "Could not verify your Telegram password. Try again.",
            String(tempClient.session.save()),
          );
        }
      }

      const sessionRaw = tempClient.session.save();
      const sessionString = typeof sessionRaw === "string" ? sessionRaw : "";
      if (!sessionString) throw new Error("Failed to generate session string");
      logger.info("Successfully verified authentication code");
      return sessionString;
    } catch (error) {
      if (!(error instanceof PasswordRequiredError)) {
        logger.error({ error }, "Failed to verify authentication code");
      }
      throw error;
    } finally {
      try {
        await tempClient.disconnect();
        await tempClient.destroy();
      } catch (error) {
        logger.warn({ error }, "Failed to disconnect temporary client");
      }
    }
  }

  /**
   * Export a login token for QR code authentication
   * Creates a temporary Telegram client and generates a QR code token
   * Returns the token data and temporary session string for status checking
   */
  async exportLoginToken(): Promise<{
    token: Buffer;
    expires: number;
    tempSessionString: string;
  }> {
    const telegramConfig = this.getTelegramConfig();
    const tempClient = new TelegramClient(
      new StringSession(""),
      telegramConfig.apiId,
      telegramConfig.apiHash,
      {
        connectionRetries: 5,
        baseLogger: new Logger(LogLevel.NONE),
      },
    );

    try {
      await tempClient.connect();

      const result = await tempClient.invoke(
        new Api.auth.ExportLoginToken({
          apiId: telegramConfig.apiId,
          apiHash: telegramConfig.apiHash,
          exceptIds: [], // No DC exceptions
        }),
      );

      // Save the session string BEFORE disconnecting
      // This session must be used later to check login token status
      const sessionRaw = tempClient.session.save();
      const tempSessionString =
        typeof sessionRaw === "string" ? sessionRaw : "";

      // Disconnect the temporary client
      await tempClient.disconnect();
      await tempClient.destroy();

      // Check result type
      if (result instanceof Api.auth.LoginToken) {
        // QR code token generated successfully
        if (!tempSessionString) {
          throw new Error("Failed to get session string");
        }

        return {
          token: Buffer.from(result.token),
          expires: result.expires,
          tempSessionString,
        };
      } else if (result instanceof Api.auth.LoginTokenMigrateTo) {
        // Need to migrate to another DC - not implemented yet
        throw new Error(
          "Login token migration required. Please contact support.",
        );
      } else if (result instanceof Api.auth.LoginTokenSuccess) {
        // Already authorized (shouldn't happen on export)
        throw new Error("Unexpected authorization state during QR generation");
      }

      throw new Error("Unknown login token response type");
    } catch (error) {
      try {
        await tempClient.disconnect();
        await tempClient.destroy();
      } catch (disconnectError) {
        logger.warn(
          { error: disconnectError },
          "Failed to disconnect temporary client during QR export",
        );
      }
      logger.error({ error }, "Failed to export login token for QR code");
      throw error;
    }
  }

  /**
   * Check the status of a QR code login token
   * Uses the temporary session from exportLoginToken to check if user has scanned/authorized
   * Returns null if still pending, or sessionString if authorized
   */
  async checkLoginToken(
    _token: Buffer,
    tempSessionString: string,
    password?: string,
  ): Promise<string | null> {
    const config = this.getTelegramConfig();
    const client = new TelegramClient(
      new StringSession(tempSessionString),
      config.apiId,
      config.apiHash,
      {
        connectionRetries: 5,
        baseLogger: new Logger(LogLevel.NONE),
      },
    );
    try {
      await client.connect();
      try {
        let result = await client.invoke(
          new Api.auth.ExportLoginToken({
            apiId: config.apiId,
            apiHash: config.apiHash,
            exceptIds: [],
          }),
        );
        if (result instanceof Api.auth.LoginTokenMigrateTo) {
          await client._switchDC(result.dcId);
          result = await client.invoke(
            new Api.auth.ImportLoginToken({ token: result.token }),
          );
        }
        if (!(result instanceof Api.auth.LoginTokenSuccess)) return null;
      } catch (error: any) {
        if (error.errorMessage !== "SESSION_PASSWORD_NEEDED") throw error;
        if (!password)
          throw new PasswordRequiredError(
            "Enter your Telegram two-step verification password",
            String(client.session.save()),
          );
        const settings = await client.invoke(new Api.account.GetPassword());
        await client.invoke(
          new Api.auth.CheckPassword({
            password: await computeCheck(settings, password),
          }),
        );
      }
      const session = client.session.save();
      if (typeof session !== "string" || !session)
        throw new Error("Telegram session unavailable");
      return session;
    } finally {
      await client.disconnect();
      await client.destroy();
    }
  }

  private isVideoMessage(message: Message): boolean {
    const context = this.getDownloadContext(message);
    if (!context) {
      return false;
    }

    const { document } = context;
    if (this.isVideoDocument(document)) {
      return true;
    }

    return Boolean(videoExtension(message.file?.name || ""));
  }

  private isVideoFromSearchResult(rawMessage: Api.Message): boolean {
    // Check if message has media document
    if (
      rawMessage.media instanceof Api.MessageMediaDocument &&
      rawMessage.media.document instanceof Api.Document
    ) {
      const document = rawMessage.media.document;

      // Check MIME type
      if (document.mimeType && document.mimeType.startsWith("video/")) {
        return true;
      }

      // Check document attributes for video
      const attributes = document.attributes || [];
      if (
        attributes.some((attr) => attr instanceof Api.DocumentAttributeVideo)
      ) {
        return true;
      }

      // Check filename extension
      const fileName = this.extractFileNameFromSearchResult(rawMessage);
      return Boolean(videoExtension(fileName || ""));
    }

    return false;
  }

  private extractFileNameFromSearchResult(
    rawMessage: Api.Message,
  ): string | null {
    if (
      rawMessage.media instanceof Api.MessageMediaDocument &&
      rawMessage.media.document instanceof Api.Document
    ) {
      const document = rawMessage.media.document;
      const attributes = document.attributes || [];

      // Look for filename in document attributes
      for (const attr of attributes) {
        if (attr instanceof Api.DocumentAttributeFilename) {
          return attr.fileName;
        }
      }
    }

    return null;
  }

  private extractFileSizeFromSearchResult(rawMessage: Api.Message): number {
    if (
      rawMessage.media instanceof Api.MessageMediaDocument &&
      rawMessage.media.document instanceof Api.Document
    ) {
      const size = rawMessage.media.document.size;
      return typeof size === "number" ? size : Number(size) || 0;
    }

    return 0;
  }

  private extractUploadDateFromSearchResult(message: Api.Message): number | undefined {
    if (
      message.media instanceof Api.MessageMediaDocument &&
      message.media.document instanceof Api.Document
    ) {
      const date = message.media.document.date;
      if (Number.isInteger(date) && date > 0 && Number.isFinite(new Date(date * 1000).getTime())) {
        return date;
      }
    }
    return undefined;
  }

  private extractMimeTypeFromSearchResult(
    rawMessage: Api.Message,
  ): string | null {
    if (
      rawMessage.media instanceof Api.MessageMediaDocument &&
      rawMessage.media.document instanceof Api.Document
    ) {
      return rawMessage.media.document.mimeType || null;
    }

    return null;
  }

  private extractDurationFromSearchResult(
    rawMessage: Api.Message,
  ): number | undefined {
    if (
      rawMessage.media instanceof Api.MessageMediaDocument &&
      rawMessage.media.document instanceof Api.Document
    ) {
      for (const attr of rawMessage.media.document.attributes || []) {
        if (attr instanceof Api.DocumentAttributeVideo) {
          const duration = Number(attr.duration);
          if (Number.isFinite(duration) && duration > 0) {
            return Math.round(duration);
          }
        }
      }
    }
    return undefined;
  }

  private getContentTypeFromMessage(message: Message): string {
    const context = this.getDownloadContext(message);
    const mimeType = context?.document.mimeType || message.video?.mimeType;
    if (mimeType) {
      return mimeType;
    }

    const fileName = message.file?.name?.toLowerCase();
    if (!fileName) return "video/mp4";

    if (fileName.endsWith(".mkv")) return "video/x-matroska";
    if (fileName.endsWith(".webm")) return "video/webm";
    if (fileName.endsWith(".mov")) return "video/quicktime";
    if (fileName.endsWith(".avi")) return "video/x-msvideo";
    return "video/mp4";
  }

  private buildMovieCacheKey(
    imdbId: string,
    queries: string[],
    userId: number,
    language: string,
  ): string {
    const normalized = queries.join("|").toLowerCase();
    const hash = Buffer.from(normalized).toString("base64").slice(0, 12);
    return `${imdbId}_${language}_${hash}_${userId}`;
  }

  private buildEpisodeCacheKey(
    imdbId: string,
    episodeInfo: EpisodeInfo,
    userId: number,
    language: string,
  ): string {
    return `${imdbId}:${language}:${episodeInfo.season}:${episodeInfo.episode}:${userId}`;
  }

  private parseComplexTitlePattern(title: string): string[] | null {
    const pattern = /^(?<base>.+?)\s+(?<number>\d+):\s*(?<suffix>.+)$/;
    const match = title.match(pattern);
    if (!match || !match.groups) {
      return null;
    }

    const base = match.groups.base.trim();
    const number = match.groups.number.trim();
    const suffix = match.groups.suffix.trim();

    return [base, `${base} ${number}`, `${base} ${number} ${suffix}`].filter(
      Boolean,
    );
  }

  /**
   * Extract the first part of a title if it contains any split symbols
   * e.g., "Avengers: Endgame" -> "Avengers", "Spider-Man - No Way Home" -> "Spider-Man"
   * Returns null if no split symbol is found or if the first part is empty
   */
  private extractTitleFirstPart(title: string): string | null {
    const withoutSubtitle = this.prepareSearchTitle(title);
    if (/\s+-/.test(title) && withoutSubtitle) return withoutSubtitle;
    for (const symbol of TITLE_SPLIT_SYMBOLS) {
      if (title.includes(symbol)) {
        const firstPart = title.split(symbol)[0].trim();
        if (firstPart && firstPart !== title) {
          return firstPart;
        }
      }
    }
    return null;
  }

  /**
   * Parse a tag command from a message text
   * @param messageText - The message text to parse
   * @returns The tag name if message starts with /tag, null otherwise
   * @example parseTagCommand("/tag Tarzan") => "Tarzan"
   * @example parseTagCommand("/TAG Friends S01E01") => "Friends S01E01"
   */
  private parseTagCommand(
    messageText: string | undefined | null,
  ): string | null {
    if (!messageText) return null;

    const trimmed = messageText.trim();
    const tagPattern = /^\/tag\s+(.+)$/i; // Case-insensitive /tag followed by space and tag name
    const match = trimmed.match(tagPattern);

    return match ? match[1].trim() : null;
  }

  /**
   * Fetch the original message that was replied to
   * @param client - Telegram client
   * @param rawMessage - The reply message
   * @returns The original message or null if not found/not a reply
   */
  private async fetchRepliedMessage(
    client: TelegramClient,
    rawMessage: Api.Message,
  ): Promise<Api.Message | null> {
    try {
      // Check if this message is a reply
      if (!rawMessage.replyTo?.replyToMsgId || !rawMessage.peerId) {
        return null;
      }

      const replyToMsgId = rawMessage.replyTo.replyToMsgId;

      // Get the entity (chat/channel) where the original message is
      const entity = await client.getInputEntity(rawMessage.peerId);

      // Fetch the original message
      const result = await client.getMessages(entity as EntityLike, {
        ids: replyToMsgId,
      });

      const originalMessage = Array.isArray(result) ? result[0] : result;

      return originalMessage instanceof Api.Message ? originalMessage : null;
    } catch (error) {
      logger.debug(
        { messageId: rawMessage.id, error },
        "Failed to fetch replied message",
      );
      return null;
    }
  }

  private generateEpisodeSearchQueries(
    baseTitle: string,
    media: MediaDetails,
    episodeInfo: EpisodeInfo,
    catalogId?: string,
    language: string = this.LANGUAGE_CONFIG.preferredLanguage,
  ): string[] {
    baseTitle = this.prepareSearchTitle(baseTitle);
    const englishTitle = this.prepareSearchTitle(media.title);
    const queries = new Set<string>();
    const langConfig = this.LANGUAGE_CONFIG.languages[language];
    const season = episodeInfo.season;
    const episode = episodeInfo.episode;
    const seasonPadded = season.toString().padStart(2, "0");
    const episodePadded = episode.toString().padStart(2, "0");

    const add = (value?: string | null) => {
      if (value) {
        const cleaned = this.removeTitleColons(value);
        if (cleaned) queries.add(cleaned);
      }
    };

    // Use catalog ID tag only if provided (no title-based tags)
    if (catalogId) {
      queries.add(`/tag ${catalogId}`);
    }

    const seasonLong = langConfig?.seasonTerms.long[0];
    const episodeLong = langConfig?.episodeTerms.long[0];
    const seasonShort = langConfig?.seasonTerms.short[0];
    const episodeShort = langConfig?.episodeTerms.short[0];

    add(baseTitle);
    // Uploaders often simplify Arabic letters (باب الحارة / باب الحاره).
    const foldedTitle = foldArabic(baseTitle);
    if (foldedTitle !== baseTitle) {
      add(foldedTitle);
      if (seasonLong && episodeLong) add(`${foldedTitle} ${seasonLong} ${season} ${episodeLong} ${episode}`);
    }

    if (seasonLong && episodeLong) {
      const longFormat = `${baseTitle} ${seasonLong} ${season} ${episodeLong} ${episode}`;
      add(longFormat);
    }

    if (seasonShort && episodeShort) {
      const shortFormat = `${baseTitle} ${seasonShort}${season} ${episodeShort}${episode}`;
      add(shortFormat);
      const paddedFormat = `${baseTitle} ${seasonShort}${seasonPadded} ${episodeShort}${episodePadded}`;
      add(paddedFormat);
    }

    // Release filenames often use the English title even for localized accounts.
    add(`${englishTitle} s${seasonPadded}e${episodePadded}`);
    add(`${englishTitle} s${season}e${episode}`);

    // Only add title-based tag query if no catalog ID was provided
    if (!catalogId) {
      if (baseTitle === englishTitle) {
        // English title - use English format (s/e)
        add(`/tag ${baseTitle} s${seasonPadded}e${episodePadded}`);
      } else if (seasonShort && episodeShort) {
        // Localized title - use localized format
        add(
          `/tag ${baseTitle} ${seasonShort}${seasonPadded}${episodeShort}${episodePadded}`,
        );
      }
    }

    return Array.from(queries);
  }

  private generateShortTitleEpisodeSearchQueries(
    baseTitle: string,
    media: MediaDetails,
    { season, episode }: EpisodeInfo,
    language: string,
  ): string[] {
    const queries = new Set<string>();
    const config = this.LANGUAGE_CONFIG.languages[language];
    const seasonPadded = String(season).padStart(2, "0");
    const episodePadded = String(episode).padStart(2, "0");
    const firstPart = this.extractTitleFirstPart(baseTitle);
    if (firstPart) {
      queries.add(firstPart);
      const seasonLong = config?.seasonTerms.long[0];
      const episodeLong = config?.episodeTerms.long[0];
      const seasonShort = config?.seasonTerms.short[0];
      const episodeShort = config?.episodeTerms.short[0];
      if (seasonLong && episodeLong) {
        queries.add(`${firstPart} ${seasonLong} ${season} ${episodeLong} ${episode}`);
      }
      if (seasonShort && episodeShort) {
        queries.add(`${firstPart} ${seasonShort}${season} ${episodeShort}${episode}`);
        queries.add(`${firstPart} ${seasonShort}${seasonPadded} ${episodeShort}${episodePadded}`);
      }
    }

    const englishFirstPart = this.extractTitleFirstPart(media.title);
    if (englishFirstPart) {
      queries.add(`${englishFirstPart} s${seasonPadded}e${episodePadded}`);
      queries.add(`${englishFirstPart} s${season}e${episode}`);
    }
    return [...new Set([...queries].map((query) => this.removeTitleColons(query)))];
  }

  private removeTitleColons(title: string): string {
    return title.replace(/:/g, " ").replace(/\s+/g, " ").trim();
  }

  private prepareSearchTitle(title: string): string {
    // A spaced hyphen introduces a subtitle; keep names like Spider-Man intact.
    return this.removeTitleColons(title.split(/\s+-/)[0]);
  }

  private generateSearchQueries(
    localizedTitle: string | null | undefined,
    media: MediaDetails,
    catalogId?: string,
    language: string = this.LANGUAGE_CONFIG.preferredLanguage,
  ): string[] {
    const queries: string[] = [];
    const addUnique = (value?: string | null) => {
      const cleaned = value ? this.removeTitleColons(value) : "";
      if (cleaned && !queries.includes(cleaned)) {
        queries.push(cleaned);
      }
    };

    if (media.type === "series" && media.episodeInfo) {
      const base = localizedTitle || media.title;
      if (base) {
        return this.generateEpisodeSearchQueries(
          base,
          media,
          media.episodeInfo,
          catalogId,
          language,
        );
      }
    }

    // Use catalog ID tag only if provided (no title-based tags)
    if (catalogId) {
      queries.push(`/tag ${catalogId}`);
    }

    const processTitle = (title?: string | null) => {
      if (!title) return;
      const parsed = this.parseComplexTitlePattern(title);
      title = this.prepareSearchTitle(title);
      if (parsed) {
        parsed.map((part) => this.prepareSearchTitle(part)).forEach(addUnique);
      } else {
        addUnique(title);
      }

      if (media.year) {
        const titleWithYear = `${title} ${media.year}`;
        addUnique(titleWithYear);
      }
    };

    // Process first part of localized title if it contains split symbols
    if (localizedTitle) {
      const firstPart = this.extractTitleFirstPart(localizedTitle);
      if (firstPart) {
        processTitle(firstPart);
      }
    }

    // Process localized title first
    processTitle(localizedTitle || undefined);

    // Always include English title searches
    processTitle(media.title);

    // Include original title if different
    processTitle(media.originalTitle || undefined);

    // Uploaders often simplify Arabic letters (الفيل الأزرق / الفيل الازرق).
    const arabicTitle = this.prepareSearchTitle(localizedTitle || media.title);
    const foldedTitle = foldArabic(arabicTitle);
    if (foldedTitle !== arabicTitle) addUnique(foldedTitle);

    // Only add title-based tag query if no catalog ID was provided
    if (!catalogId) {
      const mainTitle = this.prepareSearchTitle(localizedTitle || media.title);
      if (mainTitle && media.year) {
        addUnique(`/tag ${mainTitle} ${media.year}`);
      } else if (mainTitle) {
        addUnique(`/tag ${mainTitle}`);
      }
    }

    return queries.slice(0, 8); // Increased limit to accommodate more language variants
  }

  private evaluateResultScore(
    result: MediaSearchResult,
    media: MediaDetails,
  ): number {
    let score = 0;

    // Tagged results get highest priority
    if (result.customName) {
      return 999; // Ensure tagged results appear first, no additional bonuses
    }

    const targetYear = media.year;

    // Year matching for movies - check if 4-digit year appears in filename
    if (media.type === "movie" && targetYear && result.fileName) {
      // Match 4-digit year surrounded by non-digits (or at start/end of string)
      const yearPattern = /(?:^|[^\d])(\d{4})(?:[^\d]|$)/g;
      let yearMatch;
      while ((yearMatch = yearPattern.exec(result.fileName)) !== null) {
        if (yearMatch[1] === String(targetYear)) {
          score += 400; // High priority for exact year match in filename
          break;
        }
      }
    }

    const localized = normalizeSearchText(media.localizedTitle || "");
    if (localized && localized !== normalizeSearchText(media.title) &&
      [result.fileName, result.caption].some((text) => containsTitle(normalizeSearchText(text || ""), localized))) {
      score += 75;
    }

    // Quality indicators
    if (result.hasSubtitles) score += 100;
    if (result.isDubbed) score += 170;
    if (result.fileSize > 1.5 * 1024 * 1024 * 1024) score += 50; // Even better for large files

    return score;
  }

  private removeDuplicates(
    results: MediaSearchResult[],
    media: MediaDetails,
    options: { preserveOrder?: boolean; matcher?: EpisodeMatcher | null } = {},
  ): MediaSearchResult[] {
    const ranked = results.map((result) => ({ ...result, score: this.evaluateResultScore(result, media) }));
    if (!options.preserveOrder) {
      const titles = new Set(results.map((result) => result.channelTitle));
      const dedicated = new Set([...titles].filter((title) => title && options.matcher?.isSeriesChannel(title)));
      ranked.sort((a, b) => b.score - a.score || Number(dedicated.has(b.channelTitle)) - Number(dedicated.has(a.channelTitle)));
    }

    const messages = new Set<string>();
    const files = new Set<string>();
    return ranked.filter((result) => {
      const message = `${result.peer.kind}:${result.peer.id}:${result.messageId}`;
      const name = result.fileName?.replace(/^🏷️\s*/u, "");
      const file = name && `${name}:${result.fileSize}`;
      if (messages.has(message) || (file && files.has(file))) return false;
      messages.add(message);
      if (file) files.add(file);
      return true;
    });
  }

  private balanceEditions(ranked: MediaSearchResult[]): MediaSearchResult[] {
    const subtitled = ranked.find((result) => result.hasSubtitles && !result.isDubbed)
      || ranked.find((result) => result.hasSubtitles);
    const dubbed = ranked.find((result) => result.isDubbed && result !== subtitled)
      || ranked.find((result) => result.isDubbed);
    if (!dubbed || !subtitled) return ranked;
    const first = new Set([subtitled, dubbed]);
    return [...first, ...ranked.filter((result) => !first.has(result))];
  }

  private rankOrdinary(results: MediaSearchResult[], media: MediaDetails, limit: number, matcher: EpisodeMatcher | null): MediaSearchResult[] {
    const ranked = this.balanceEditions(this.removeDuplicates(results, media, { matcher }));
    if (ranked.length <= limit) return ranked;
    const dubbedSlots = Math.ceil(limit * 0.6);
    const reserved = new Set([
      ...ranked.filter((r) => r.isDubbed).slice(0, dubbedSlots),
      ...ranked.filter((r) => !r.isDubbed).slice(0, limit - dubbedSlots),
    ]);
    for (const result of ranked) {
      if (reserved.size >= limit) break;
      reserved.add(result);
    }
    return ranked.filter((result) => reserved.has(result));
  }

  private parseMediaIndicators(text: string, language: string) {
    const languages = this.LANGUAGE_CONFIG.languages;
    return matchMediaIndicators(text, [languages[language] || languages.en]);
  }

  private async performGlobalSearch(
    client: TelegramClient,
    query: string,
    media: MediaDetails,
    catalogId?: string,
    language: string = this.LANGUAGE_CONFIG.preferredLanguage,
    filesOnly = false,
  ): Promise<MediaSearchResult[]> {
    const filters = filesOnly
      ? [new Api.InputMessagesFilterVideo(), new Api.InputMessagesFilterDocument()]
      : [new Api.InputMessagesFilterEmpty()];

    const results: MediaSearchResult[] = [];
    const entityCache = new Map<string, EntityLike>();
    let filterIndex = 0;

    for (const filter of filters) {
      filterIndex++;
      // Check if client is still alive before each filter attempt
      if (!client.connected) {
        logger.warn(
          { query, filterIndex, totalFilters: filters.length },
          "Client disconnected during search, stopping",
        );
        break;
      }

      let searchResult: Api.messages.TypeMessages;
      let measuredCall: Awaited<ReturnType<typeof measureGlobalSearch>>["call"];
      try {
        const request = new Api.messages.SearchGlobal({
          q: query,
          filter,
          minDate: 0,
          maxDate: 0,
          offsetRate: 0,
          offsetPeer: new Api.InputPeerEmpty(),
          limit: this.SEARCH_CONFIG.globalSearchLimit,
        });
        const measured = await measureGlobalSearch(request, () => client.invoke(request), (message) => this.isVideoFromSearchResult(message));
        searchResult = measured.response;
        measuredCall = measured.call;
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        // Check for timeout/connection errors
        if (
          errorMsg.includes("TIMEOUT") ||
          errorMsg.includes("Connection") ||
          errorMsg.includes("ERR_")
        ) {
          logger.warn(
            { query, filterIndex, error: errorMsg },
            "Search encountered timeout/connection error, skipping this filter",
          );
          // Continue to next filter instead of failing completely
          continue;
        }
        logger.warn({ query, error }, "Global search failed");
        continue;
      }

      if (
        !(searchResult instanceof Api.messages.Messages) &&
        !(searchResult instanceof Api.messages.MessagesSlice)
      ) {
        continue;
      }

      const channelTitles = new Map<string, string>();
      for (const chat of searchResult.chats) {
        if (!("title" in chat)) continue;
        const kind =
          chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden
            ? "channel"
            : "chat";
        channelTitles.set(`${kind}:${chat.id}`, chat.title);
      }
      for (const user of searchResult.users) {
        if (user instanceof Api.User && user.self) {
          channelTitles.set(`user:${user.id}`, "Saved Messages");
        }
      }

      const rawMessages = (searchResult.messages as Api.TypeMessage[]).filter(
        (msg): msg is Api.Message => msg instanceof Api.Message,
      );
      const previousResultCount = results.length;

      // Group messages by peer for batch processing
      const messagesByPeer = new Map<string, Api.Message[]>();
      for (const rawMessage of rawMessages) {
        if (!rawMessage.peerId) continue;
        const peerKey = this.peerKey(rawMessage.peerId);

        if (!messagesByPeer.has(peerKey)) {
          messagesByPeer.set(peerKey, []);
        }
        messagesByPeer.get(peerKey)!.push(rawMessage);
      }

      // Batch resolve entities first
      const peerToEntity = new Map<string, EntityLike>();
      const entityPromises: Promise<void>[] = [];

      for (const [peerKey, messages] of messagesByPeer.entries()) {
        const rawMessage = messages[0];
        if (!entityCache.has(peerKey)) {
          entityPromises.push(
            client
              .getInputEntity(rawMessage.peerId!)
              .then((entity) => {
                entityCache.set(peerKey, entity);
                peerToEntity.set(peerKey, entity);
                if (entity instanceof Api.InputPeerSelf) {
                  channelTitles.set(peerKey, "Saved Messages");
                }
              })
              .catch((error) => {
                logger.debug(
                  { peerKey, error },
                  "Failed to resolve entity for messages batch",
                );
              }),
          );
        } else {
          peerToEntity.set(peerKey, entityCache.get(peerKey)!);
        }
      }

      // Wait for all entity resolutions to complete
      await Promise.allSettled(entityPromises);

      // Process raw messages directly without fetching full message objects
      for (const [peerKey, rawMessages] of messagesByPeer.entries()) {
        const entity = peerToEntity.get(peerKey) || entityCache.get(peerKey);
        if (!entity) continue;

        for (const rawMessage of rawMessages) {
          // Check if this is a tag command (e.g., "/tag Tarzan")
          const tagName = this.parseTagCommand(rawMessage.message);

          if (tagName) {
            // Check if this tag matches the catalogId we're searching for
            // Only include tags that match the exact catalogId
            if (catalogId && tagName !== catalogId) {
              continue; // Skip tags that don't match our search
            }

            // This is a tag message - fetch the original video message it replies to
            const originalMessage = await this.fetchRepliedMessage(
              client,
              rawMessage,
            );

            if (
              originalMessage &&
              this.isVideoFromSearchResult(originalMessage)
            ) {
              // Found a tagged video! Process the original video message
              const fileName =
                this.extractFileNameFromSearchResult(originalMessage);
              const fileSize =
                this.extractFileSizeFromSearchResult(originalMessage);
              const caption = originalMessage.message || null;
              const mimeType =
                this.extractMimeTypeFromSearchResult(originalMessage);

              const indicators = this.parseMediaIndicators(
                `${fileName ?? ""} ${caption ?? ""}`, language,
              );

              // For tagged results, show the actual file name or caption with tag emoji
              // Don't show catalog ID (e.g., tt5574490:3:7) as it's not user-friendly
              let displayName: string;
              if (fileName) {
                displayName = `🏷️ ${fileName}`;
              } else if (caption) {
                displayName = `🏷️ ${caption}`;
              } else {
                displayName = "🏷️ Tagged Video";
              }

              if (!originalMessage.peerId) continue;
              let originalEntity: EntityLike;
              try {
                originalEntity = this.peerKey(originalMessage.peerId) === peerKey
                  ? entity
                  : await client.getInputEntity(originalMessage.peerId);
              } catch (error) {
                if (error instanceof TypeNotFoundError) throw error;
                continue;
              }
              const peer = this.playbackPeer(originalEntity, originalMessage.peerId);
              if (!peer) continue;
              results.push({
                peer,
                chatId: peer.id,
                channelTitle: originalMessage.peerId
                  ? channelTitles.get(this.peerKey(originalMessage.peerId))
                  : undefined,
                messageId: originalMessage.id,
                uploadedAt: this.extractUploadDateFromSearchResult(originalMessage),
                fileName: displayName,
                fileSize,
                mimeType,
                caption,
                hasSubtitles: indicators.hasSubtitles,
                isDubbed: indicators.isDubbed,
                season: media.episodeInfo?.season,
                episode: media.episodeInfo?.episode,
                customName: tagName, // Mark this as a tagged result
              });

              logger.info(
                {
                  tagName,
                  originalMessageId: originalMessage.id,
                  chatId: peer.id,
                },
                "Found tagged video via /tag command",
              );

              continue; // Skip normal processing for this tag message
            }
          }

          // Normal video message processing (not a tag)
          if (!this.isVideoFromSearchResult(rawMessage)) continue;

          const fileName = this.extractFileNameFromSearchResult(rawMessage);
          const fileSize = this.extractFileSizeFromSearchResult(rawMessage);
          const caption = rawMessage.message || null;
          const mimeType = this.extractMimeTypeFromSearchResult(rawMessage);

          const indicators = this.parseMediaIndicators(
            `${fileName ?? ""} ${caption ?? ""}`, language,
          );

          const peer = this.playbackPeer(entity, rawMessage.peerId);
          if (!peer) continue;
          results.push({
            peer,
            chatId: peer.id,
            channelTitle: channelTitles.get(peerKey),
            messageId: rawMessage.id,
            uploadedAt: this.extractUploadDateFromSearchResult(rawMessage),
            fileName,
            fileSize,
            mimeType,
            caption,
            hasSubtitles: indicators.hasSubtitles,
            isDubbed: indicators.isDubbed,
            season: media.episodeInfo?.season,
            episode: media.episodeInfo?.episode,
          });
        }
      }
      measuredCall.acceptedVideoCount = results.length - previousResultCount;
    }

    return results;
  }

  /** Raw account search: preserve the user's query and Telegram's result order. */
  async searchLibrary(user: InstanceProfile, query: string): Promise<MediaSearchResult[]> {
    if (!query.trim()) return [];
    return this.cache.remember(`u:${user.token}:library:${query}`, 60, async () => {
      const client = await this.getClientForUser(user.token, user.session_string);
      const release = this.clientManager.retainClient(client);
      const results: MediaSearchResult[] = [];
      const seen = new Set<string>();
      const cursors = new Set<string>();
      let offsetRate = 0;
      let offsetId = 0;
      let offsetPeer: Api.TypeInputPeer = new Api.InputPeerEmpty();
      try {
        for (let page = 0; page < 5 && results.length < 100; page++) {
          let response: Api.messages.TypeMessages;
          try {
            response = await client.invoke(new Api.messages.SearchGlobal({
              q: query, filter: new Api.InputMessagesFilterEmpty(),
              minDate: 0, maxDate: 0, offsetRate, offsetPeer, offsetId, limit: 100,
            }));
          } catch (error) {
            if (!results.length) throw error;
            break;
          }
          if (!(response instanceof Api.messages.Messages || response instanceof Api.messages.MessagesSlice)) break;
          const entities = new Map<string, EntityLike>();
          for (const chat of response.chats) {
            const kind = chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden ? "channel" : "chat";
            entities.set(`${kind}:${chat.id}`, chat);
          }
          for (const user of response.users) entities.set(`user:${user.id}`, user);
          const messages = response.messages.filter((m): m is Api.Message => m instanceof Api.Message);
          const resolvePeer = async (message: Api.Message): Promise<PlaybackPeer | undefined> => {
            if (!message.peerId) return undefined;
            const entity = entities.get(this.peerKey(message.peerId));
            const peer = entity && this.playbackPeer(entity, message.peerId);
            if (peer) return peer;
            try {
              return this.playbackPeer(await client.getInputEntity(message.peerId), message.peerId);
            } catch {
              return undefined;
            }
          };
          for (const message of messages) {
            if (!this.isVideoFromSearchResult(message)) continue;
            const peer = await resolvePeer(message);
            if (!peer) continue;
            const key = `${peer.kind}:${peer.id}:${message.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const entity = message.peerId ? entities.get(this.peerKey(message.peerId)) : undefined;
            results.push(this.libraryResult(message, peer, this.librarySourceTitle(entity)));
            if (results.length === 100) break;
          }
          if (response instanceof Api.messages.Messages || response.messages.length < 100) break;
          const last = messages[messages.length - 1];
          if (!last) break;
          const peer = await resolvePeer(last);
          if (!peer) break;
          const rate = response.nextRate ?? last.date;
          const cursor = `${peer.kind}:${peer.id}:${last.id}:${rate}`;
          if (cursors.has(cursor)) break;
          cursors.add(cursor);
          offsetId = last.id;
          offsetRate = rate;
          offsetPeer = this.inputPeer(peer);
        }
        return results;
      } finally {
        release();
      }
    });
  }

  private librarySourceTitle(entity: unknown): string | undefined {
    if (entity instanceof Api.Channel || entity instanceof Api.ChannelForbidden ||
      entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) return entity.title;
    if (entity instanceof Api.User) {
      return entity.self ? "Saved Messages" : [entity.firstName, entity.lastName].filter(Boolean).join(" ") || undefined;
    }
    return undefined;
  }

  private libraryResult(message: Api.Message, peer: PlaybackPeer, channelTitle?: string): MediaSearchResult {
    return {
      peer, chatId: peer.id, messageId: message.id,
      uploadedAt: this.extractUploadDateFromSearchResult(message),
      fileName: this.extractFileNameFromSearchResult(message),
      fileSize: this.extractFileSizeFromSearchResult(message),
      mimeType: this.extractMimeTypeFromSearchResult(message),
      caption: message.message || null,
      channelTitle,
    };
  }

  private async readLibraryMessage<T>(
    user: InstanceProfile, peer: PlaybackPeer, messageId: number,
    read: (client: TelegramClient, message: Api.Message) => Promise<T>,
  ): Promise<T | null> {
    const client = await this.getClientForUser(user.token, user.session_string);
    const release = this.clientManager.retainClient(client);
    try {
      const messages = await client.getMessages(this.inputPeer(peer), { ids: messageId });
      const message = messages[0];
      if (!(message instanceof Api.Message) || !this.isVideoFromSearchResult(message)) return null;
      return await read(client, message);
    } catch (error) {
      const code = (error as { errorMessage?: string }).errorMessage;
      if (code && ["MESSAGE_ID_INVALID", "CHANNEL_PRIVATE", "CHANNEL_INVALID", "CHAT_ID_INVALID", "PEER_ID_INVALID", "USER_ID_INVALID"].includes(code)) return null;
      throw error;
    } finally {
      release();
    }
  }

  async getLibraryFile(user: InstanceProfile, peer: PlaybackPeer, messageId: number): Promise<MediaSearchResult | null> {
    return this.readLibraryMessage(user, peer, messageId, async (_client, message) => {
      let channelTitle: string | undefined;
      try {
        channelTitle = this.librarySourceTitle(await message.getChat());
      } catch {
        // Source labels are optional; a failed lookup must not prevent playback.
      }
      return this.libraryResult(message, peer, channelTitle);
    });
  }

  /** No image cache: retain at most four small thumbnails during active requests. */
  async getLibraryThumbnail(user: InstanceProfile, peer: PlaybackPeer, messageId: number, signal: AbortSignal): Promise<Buffer | null> {
    if (signal.aborted || this.activeLibraryThumbnails >= 4) return null;
    this.activeLibraryThumbnails++;
    const maximum = 2 * 1024 * 1024;
    try {
      return await this.readLibraryMessage(user, peer, messageId, async (client, message) => {
        if (signal.aborted || !(message.media instanceof Api.MessageMediaDocument) || !(message.media.document instanceof Api.Document)) return null;
        const document = message.media.document;
        const sizeOf = (thumb: Api.TypePhotoSize): number => {
          if (thumb instanceof Api.PhotoSize) return thumb.size;
          if (thumb instanceof Api.PhotoSizeProgressive) return Math.max(0, ...thumb.sizes);
          if (thumb instanceof Api.PhotoCachedSize || thumb instanceof Api.PhotoStrippedSize) return thumb.bytes.length + 1024;
          return 0;
        };
        const thumbs = (document.thumbs || []).filter(t => sizeOf(t) > 0 && sizeOf(t) <= maximum);
        thumbs.sort((a, b) => sizeOf(b) - sizeOf(a));
        const thumb = thumbs[0];
        if (!thumb) return null;
        if (thumb instanceof Api.PhotoStrippedSize) return strippedPhotoToJpg(thumb.bytes);
        if (thumb instanceof Api.PhotoCachedSize) return Buffer.from(thumb.bytes);
        const location = new Api.InputDocumentFileLocation({
          id: document.id, accessHash: document.accessHash,
          fileReference: document.fileReference, thumbSize: thumb.type,
        });
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of client.iterDownload(location, {
          dcId: document.dcId, requestSize: 64 * 1024, limit: maximum + 64 * 1024,
          signal, requestTimeout: 10000,
        })) {
          size += chunk.length;
          if (size > maximum || signal.aborted) return null;
          chunks.push(chunk);
        }
        return size ? Buffer.concat(chunks, size) : null;
      });
    } catch {
      return null;
    } finally {
      this.activeLibraryThumbnails--;
    }
  }

  private peerKey(peer: Api.TypePeer): string {
    if (peer instanceof Api.PeerChannel) {
      return `channel:${peer.channelId}`;
    }
    if (peer instanceof Api.PeerChat) {
      return `chat:${peer.chatId}`;
    }
    if (peer instanceof Api.PeerUser) {
      return `user:${peer.userId}`;
    }
    return `unknown:${JSON.stringify(peer)}`;
  }

  private createEpisodeMatcher(media: MediaDetails, baseTitle: string, language: string, token?: string) {
    if (!media.episodeInfo) return null;
    const titles = [baseTitle, media.localizedTitle, media.title, media.originalTitle]
      .filter((title): title is string => Boolean(title));
    const shortTitles = titles.flatMap((title) => [
      this.prepareSearchTitle(title),
      /:|\s+-/.test(title) ? this.extractTitleFirstPart(title) : null,
    ]).filter((title): title is string => Boolean(title));
    const languages = this.LANGUAGE_CONFIG.languages;
    return new EpisodeMatcher(titles, shortTitles, media.episodeInfo,
      [...new Set([languages.en, languages[language]].filter(Boolean))],
      () => this.tmdb?.getCompetingSeriesTitles(media, language, token) ?? Promise.resolve([]));
  }

  private matchesMovieTitle(result: MediaSearchResult, media: MediaDetails, baseTitle: string): boolean {
    baseTitle = baseTitle.replace(/[\u0591-\u05C7]/g, "").toLowerCase();
    const normalizedTitle = media.title.replace(/[\u0591-\u05C7]/g, "").toLowerCase();
    // For movies, just check if title is mentioned
    const fullText = `${result.fileName || ""} ${result.caption || ""}`
      .toLowerCase()
      .replace(/_/g, " ");

    // Check full titles
    if (fullText.includes(baseTitle) || fullText.includes(normalizedTitle)) {
      return true;
    }

    // Check first part of titles if they contain split symbols
    const baseTitleFirstPart = this.extractTitleFirstPart(baseTitle);
    if (baseTitleFirstPart && fullText.includes(baseTitleFirstPart)) {
      return true;
    }

    const mediaTitleFirstPart = this.extractTitleFirstPart(normalizedTitle);
    if (mediaTitleFirstPart && fullText.includes(mediaTitleFirstPart)) {
      return true;
    }

    const normalizedText = ` ${normalizeSearchText(fullText)} `;
    return [baseTitle, normalizedTitle].some((title) => {
      const prepared = normalizeSearchText(this.prepareSearchTitle(title));
      return Boolean(prepared && normalizedText.includes(` ${prepared} `)) ||
        this.matchesMovieTitleWithPartNumber(normalizedText, normalizeSearchText(title));
    });
  }

  private matchesMovieTitleWithPartNumber(text: string, title: string): boolean {
    const words = title.split(" ").filter(Boolean);
    // Require meaningful context on both sides of the inserted number. Keep
    // every original title word and number, in order; never drop a subtitle.
    for (let split = 2; split <= words.length - 2; split++) {
      if (!/\p{L}/u.test(words[split - 1]) || !/\p{L}/u.test(words[split])) continue;
      const before = words.slice(0, split).map((word) => this.escapeRegex(word)).join(" ");
      const after = words.slice(split).map((word) => this.escapeRegex(word)).join(" ");
      // A single standalone part number (1-99), not a release year or arbitrary text.
      if (new RegExp(`(?:^| )${before} [1-9][0-9]? ${after}(?: |$)`, "u").test(text)) {
        return true;
      }
    }
    return false;
  }

  private async getSeriesChatMatches(
    client: TelegramClient,
    title: string,
  ): Promise<Array<Api.Channel | Api.Chat>> {
    let cache = this.seriesChatSearchCache.get(client);
    if (!cache) {
      cache = new Map();
      this.seriesChatSearchCache.set(client, cache);
    }
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= Date.now()) cache.delete(key);
    }
    const cached = cache.get(title);
    if (cached) return cached.channels;

    // A title-only message search discovers joined private chats that contacts.Search omits.
    const request = new Api.messages.SearchGlobal({
      q: title,
      filter: new Api.InputMessagesFilterEmpty(),
      minDate: 0,
      maxDate: 0,
      offsetRate: 0,
      offsetPeer: new Api.InputPeerEmpty(),
      offsetId: 0,
      limit: this.SEARCH_CONFIG.globalSearchLimit,
    });
    const entry = {
      expiresAt: Infinity,
      channels: measureGlobalSearch(request, () => client.invoke(request), (message) => this.isVideoFromSearchResult(message))
        .then(({ response: found }) => {
        if (!("chats" in found)) return [];
        const channels = found.chats.filter((entity): entity is Api.Channel | Api.Chat => {
          if (!(entity instanceof Api.Channel || entity instanceof Api.Chat) || entity.left) return false;
          if (entity instanceof Api.Chat && entity.deactivated) return false;
          // Min entities do not reliably carry membership.
          return !(entity instanceof Api.Channel && entity.min);
        });
        logger.info({
          query: title,
          returnedMessageCount: "messages" in found ? found.messages.length : 0,
          returnedChatCount: found.chats.length,
          joinedMatchCount: channels.length,
        }, "Series chat name search completed");
        return channels;
      }),
    };
    cache.set(title, entry);
    try {
      const channels = await entry.channels;
      entry.expiresAt = Date.now() + 5 * 60 * 1000;
      return channels;
    } catch (error) {
      cache.delete(title);
      throw error;
    }
  }

  private async searchSeriesChannelFallback(
    client: TelegramClient,
    media: MediaDetails,
    language: string,
    matcher: EpisodeMatcher,
  ): Promise<{ clear: MediaSearchResult[]; ambiguous: MediaSearchResult[] }> {
    const titles = matcher.titles;
    const episodeInfo = matcher.episode;
    const { season, episode } = episodeInfo;
    const seasonPadded = String(season).padStart(2, "0");
    const episodePadded = String(episode).padStart(2, "0");
    const languageConfigs = [
      this.LANGUAGE_CONFIG.languages.en,
      this.LANGUAGE_CONFIG.languages[language],
    ].filter(Boolean);
    const queries = new Set<string>();
    for (const config of languageConfigs) {
      for (const seasonTerm of config.seasonTerms.long) {
        for (const episodeTerm of config.episodeTerms.long) {
          queries.add(`${seasonTerm} ${season} ${episodeTerm} ${episode}`);
          queries.add(
            `${seasonTerm} ${seasonPadded} ${episodeTerm} ${episodePadded}`,
          );
        }
      }
      for (const seasonTerm of config.seasonTerms.short) {
        for (const episodeTerm of config.episodeTerms.short) {
          for (const [s, e] of [
            [String(season), String(episode)],
            [seasonPadded, episodePadded],
          ]) {
            queries.add(`${seasonTerm}${s}${episodeTerm}${e}`);
            queries.add(`${seasonTerm}${s} ${episodeTerm}${e}`);
          }
        }
      }
    }

    const episodeQueries = new Set<string>();
    for (const config of languageConfigs) {
      for (const term of config.episodeTerms.long) {
        episodeQueries.add(`${term} ${episode}`);
        episodeQueries.add(`${term} ${episodePadded}`);
      }
      for (const term of config.episodeTerms.short) {
        episodeQueries.add(`${term}${episode}`);
        episodeQueries.add(`${term}${episodePadded}`);
      }
    }

    // Workers share a queue so at most two Telegram requests are in flight.
    const runWorkers = async <T>(items: T[], task: (item: T) => Promise<void>) => {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(2, items.length) }, async () => {
        while (next < items.length && client.connected) {
          await task(items[next++]);
        }
      }));
    };
    const channels = new Map<string, Api.Channel | Api.Chat>();
    await runWorkers([...matcher.searchTitles], async (title) => {
      try {
        for (const entity of await this.getSeriesChatMatches(client, title)) {
          const normalized = ` ${normalizeSearchText(entity.title)} `;
          if (!titles.some((candidate) => normalized.includes(` ${candidate} `))) continue;
          if (await matcher.match({ fileName: null }, entity.title) === "none") continue;
          const kind = entity instanceof Api.Channel ? "channel" : "chat";
          channels.set(`${kind}:${entity.id}`, entity);
        }
      } catch (error) {
        logger.warn({ title, error }, "Series title chat discovery failed");
      }
    });

    let clear: MediaSearchResult[] = [];
    let ambiguous: MediaSearchResult[] = [];
    const target = this.SEARCH_RESULTS.series.totalResults;
    const failedChannels = new Set<Api.Channel | Api.Chat>();
    const searchPhase = async (phaseQueries: Set<string>, episodeOnly: boolean) => {
      await runWorkers([...channels.values()], async (entity) => {
        if (failedChannels.has(entity)) return;
        const peer = this.playbackPeer(entity);
        if (!peer) return;
        const channelTitle = entity.title;
        for (const query of phaseQueries) {
          if (!client.connected || clear.length >= target) return;
          try {
            const messages = await client.getMessages(entity, {
              search: query,
              limit: this.SEARCH_CONFIG.globalSearchLimit,
              filter: new Api.InputMessagesFilterEmpty(),
            });
            for (const message of messages) {
              if (!(message instanceof Api.Message) || !this.isVideoFromSearchResult(message)) continue;
              const fileName = this.extractFileNameFromSearchResult(message);
              const caption = message.message || null;
              const text = `${fileName || ""} ${caption || ""}`;
              if (!this.matchesSeriesChannelEpisode(
                text, channelTitle, episodeInfo, language, episodeOnly, matcher,
              )) continue;
              const match = await matcher.match({ fileName, caption }, channelTitle);
              if (match === "none") continue;
              const bucket = match === "clear" ? clear : ambiguous;
              bucket.push({
                peer,
                chatId: peer.id,
                channelTitle,
                messageId: message.id,
                uploadedAt: this.extractUploadDateFromSearchResult(message),
                fileName,
                fileSize: this.extractFileSizeFromSearchResult(message),
                mimeType: this.extractMimeTypeFromSearchResult(message),
                caption,
                ...this.parseMediaIndicators(text, language),
                season,
                episode,
              });
            }
            clear = this.removeDuplicates(clear, media, { matcher });
            ambiguous = this.removeDuplicates(ambiguous, media, { matcher });
          } catch (error) {
            logger.warn({ channelTitle, query, error }, "Series channel fallback search failed");
            failedChannels.add(entity);
            return;
          }
        }
      });
    };
    await searchPhase(queries, false);
    if (clear.length === 0 && client.connected) {
      await searchPhase(episodeQueries, true);
    }
    return { clear, ambiguous };
  }

  private matchesSeriesChannelEpisode(
    text: string,
    channelTitle: string,
    episodeInfo: EpisodeInfo,
    language: string,
    episodeOnly: boolean,
    matcher: EpisodeMatcher,
  ): boolean {
    const configs = [
      this.LANGUAGE_CONFIG.languages.en,
      this.LANGUAGE_CONFIG.languages[language],
    ].filter(Boolean);
    const normalizedText = normalizeSearchText(text);
    const normalizedChannel = normalizeSearchText(channelTitle);
    // Explicit conflicting seasons in either the message or channel take precedence.
    const seasonsIn = (value: string): number[] => configs.flatMap((config) => {
      const long = config.seasonTerms.long.map((term: string) => `${this.escapeRegex(normalizeSearchText(term))}\\s+`);
      const short = config.seasonTerms.short.map((term: string) => `${this.escapeRegex(normalizeSearchText(term))}\\s*`);
      const pattern = new RegExp(
        `(?:^|[^\\p{L}\\p{N}])(?:${[...long, ...short].join("|")})([0-9]+)(?![0-9])`, "gu",
      );
      return [...value.matchAll(pattern)].map((match) => Number(match[1]));
    });
    const messageSeasons = seasonsIn(normalizedText);
    const channelSeasons = seasonsIn(normalizedChannel);
    if ([...messageSeasons, ...channelSeasons].some((value) => value !== episodeInfo.season)) return false;
    if (matcher.matchesEpisode(text)) return true;
    if (!episodeOnly) return false;
    if (episodeInfo.season !== 1 && !channelSeasons.includes(episodeInfo.season)) return false;
    return configs.some((config) => {
      const long = config.episodeTerms.long.map((term: string) => `${this.escapeRegex(normalizeSearchText(term))}\\s+`);
      const short = config.episodeTerms.short.map((term: string) => `${this.escapeRegex(normalizeSearchText(term))}\\s*`);
      return new RegExp(
        `(?:^|[^\\p{L}\\p{N}])(?:${[...long, ...short].join("|")})0*${episodeInfo.episode}(?![\\p{L}\\p{N}])`, "u",
      ).test(normalizedText);
    });
  }

  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  async searchMedia(
    client: TelegramClient,
    query: string,
    media: MediaDetails,
    user: InstanceProfile,
    catalogId?: string,
  ): Promise<MediaSearchResult[]> {
    const release = this.clientManager.retainClient(client);
    try {
      return await measureSearch(() => this.searchMediaWithClient(client, query, media, user, catalogId));
    } finally {
      release();
    }
  }

  private async searchMediaWithClient(
    client: TelegramClient,
    query: string,
    media: MediaDetails,
    user: InstanceProfile,
    catalogId?: string,
  ): Promise<MediaSearchResult[]> {
    const language = user.language || this.instanceConfig?.getConfig().preferredLanguage || this.LANGUAGE_CONFIG.preferredLanguage || "en";
    const queries = this.generateSearchQueries(query, media, catalogId, language);
    const tagQueries = queries.filter((value) => this.parseTagCommand(value) !== null);
    const regularQueries = queries.filter((value) => this.parseTagCommand(value) === null);

    if (!client.connected) {
      throw new TelegramClientUnavailableError("Telegram client is not connected");
    }

    // Tags live in Telegram: additions, edits and deletions must be visible on
    // every request, independently of the longer-lived ordinary search cache.
    const [tagResults, regularResults] = await Promise.all([
      inSearchPhase("tags", () => Promise.all(tagQueries.map(async (tagQuery) => {
        try {
          return (await this.performGlobalSearch(client, tagQuery, media, catalogId, language))
            .filter((result) => Boolean(result.customName));
        } catch (error) {
          logger.warn({ query: tagQuery, error }, "Tag search failed");
          return [];
        }
      }))),
      this.searchUntaggedMediaWithClient(
        client, query, media, user, catalogId, language, regularQueries,
      ),
    ]);
    this.clientManager.assertClientUsable(client);
    const limit = media.type === "movie"
      ? this.SEARCH_RESULTS.movie.totalResults
      : this.SEARCH_RESULTS.series.totalResults;
    const liveTags = tagResults.flat();
    const visible: MediaSearchResult[] = [];
    for (const hit of regularResults) {
      if ("ambiguous" in hit) {
        if (!liveTags.length) visible.push(hit.ambiguous);
      } else {
        visible.push(hit);
      }
    }
    const merged = this.removeDuplicates([...liveTags, ...visible], media, { preserveOrder: true });
    const tagged = merged.filter((result) => result.customName);
    const ordinary = this.balanceEditions(merged.filter((result) => !result.customName));
    return [...tagged, ...ordinary].slice(0, limit);
  }

  private async searchUntaggedMediaWithClient(
    client: TelegramClient,
    query: string,
    media: MediaDetails,
    user: InstanceProfile,
    catalogId: string | undefined,
    language: string,
    queries: string[],
  ): Promise<OrdinarySearchHit[]> {
    const episodeInfo = media.episodeInfo || null;

    // Use simplified cache key with catalog ID when available
    let cacheKey: string;
    if (catalogId) {
      cacheKey = `catalog:${user.token}_${language}_${catalogId}`;
    } else if (episodeInfo) {
      cacheKey = this.buildEpisodeCacheKey(
        media.imdbId,
        episodeInfo,
        user.id,
        language,
      );
    } else {
      cacheKey = this.buildMovieCacheKey(
        media.imdbId,
        queries,
        user.id,
        language,
      );
    }

    // Do not reuse older cache entries that mixed ordinary and tagged results.
    cacheKey = `untagged:${cacheKey}`;
    const cached = await this.cache.getSearchResults<OrdinarySearchHit[]>(
      user.token,
      cacheKey,
    );
    if (cached) {
      recordSearchCacheHit();
      logger.info(
        { count: cached.length },
        "Search results cache hit",
      );
      return cached;
    }

    // Check if client is connected before searching
    if (!client.connected) {
      logger.error({}, "Client disconnected, cannot perform search");
      throw new TelegramClientUnavailableError(
        "Telegram client is not connected",
      );
    }

    logger.info({ query, queries }, "Cache miss, performing Telegram searches");

    const targetResultCount =
      media.type === "movie"
        ? this.SEARCH_RESULTS.movie.totalResults
        : this.SEARCH_RESULTS.series.totalResults;

    const baseTitle = query || media.title;
    const matcher = this.createEpisodeMatcher(media, baseTitle, language, user.tmdb_token || undefined);
    // Telegram indexes videos and files sent as documents separately. Search both
    // for every precise episode query, even when another query already found a dub.
    const searchQueries = async (phaseQueries: string[]) => Promise.all(
      phaseQueries.map((searchQuery) =>
        this.performGlobalSearch(client, searchQuery, media, catalogId, language, matcher?.matchesEpisode(searchQuery)).catch(
          (error) => {
            const errorMsg = error instanceof Error ? error.message : String(error);
            if (
              !errorMsg.includes("TIMEOUT") &&
              !errorMsg.includes("Connection") &&
              !errorMsg.includes("ERR_")
            ) {
              logger.warn({ query: searchQuery, error }, "Search query failed");
            }
            return [];
          },
        ),
      ),
    );
    const exact: MediaSearchResult[] = [];
    const partial: MediaSearchResult[] = [];
    const searchTitles = async (phaseQueries: string[]) => {
      // A copied file may have a more informative caption. Compare identity before deduplication.
      const candidates = (await searchQueries(phaseQueries)).flat().filter((result) => !result.customName);
      for (const result of candidates) {
        if (matcher) {
          const match = await matcher.match(result);
          if (match === "clear") exact.push(result);
          if (match === "ambiguous") partial.push(result);
        } else if (this.matchesMovieTitle(result, media, baseTitle)) {
          exact.push(result);
        } else {
          partial.push(result);
        }
      }
    };
    await inSearchPhase("primary", () => searchTitles(queries));
    if (matcher && episodeInfo && !exact.length) {
      const shortQueries = this.generateShortTitleEpisodeSearchQueries(baseTitle, media, episodeInfo, language)
        .filter((shortQuery) => !queries.includes(shortQuery));
      await inSearchPhase("short-title", () => searchTitles(shortQueries));
      if (!exact.length) {
        const fallback = await inSearchPhase("channel-fallback", () => this.searchSeriesChannelFallback(client, media, language, matcher));
        exact.push(...fallback.clear);
        partial.push(...fallback.ambiguous);
      }
    }

    const ranked = this.rankOrdinary(exact, media, targetResultCount, matcher);
    if ((!matcher || !ranked.length) && ranked.length < targetResultCount) {
      ranked.push(...this.rankOrdinary(partial, media, targetResultCount, matcher));
    }
    const sources = this.removeDuplicates(ranked, media, { preserveOrder: true }).slice(0, targetResultCount);
    const limited = matcher && !exact.length ? sources.map((ambiguous) => ({ ambiguous })) : sources;

    // Searches can swallow individual failures; never cache their incomplete
    // output if the shared client was invalidated during the search.
    this.clientManager.assertClientUsable(client);
    await this.cache.setSearchResults(user.token, cacheKey, limited);
    logger.info(
      {
        exactMatches: exact.length,
        partialMatches: partial.length,
        finalCount: limited.length,
      },
      "Cached search results with smart filtering",
    );

    return limited;
  }

  private getTelegramConfig(): { apiId: number; apiHash: string } {
    if (this.instanceConfig) {
      const telegram = this.instanceConfig.getConfig().telegram;
      return { apiId: telegram.apiId, apiHash: telegram.apiHash };
    }

    return this.TELEGRAM_CONFIG;
  }

  /** Capture a complete peer while search still has the typed Telegram entity. */
  private playbackPeer(entity: EntityLike, messagePeer?: Api.TypePeer): PlaybackPeer | undefined {
    try {
      if (entity instanceof Api.User && entity.self) {
        return { kind: "self", id: entity.id.toString() };
      }
      const input = getInputPeer(entity, false);
      if (input instanceof Api.InputPeerSelf && messagePeer instanceof Api.PeerUser) {
        return { kind: "self", id: messagePeer.userId.toString() };
      }
      if (input instanceof Api.InputPeerChat) {
        return { kind: "chat", id: input.chatId.toString() };
      }
      if (input instanceof Api.InputPeerChannel && !input.accessHash.isZero()) {
        return { kind: "channel", id: input.channelId.toString(), accessHash: input.accessHash.toString() };
      }
      if (input instanceof Api.InputPeerUser && !input.accessHash.isZero()) {
        return { kind: "user", id: input.userId.toString(), accessHash: input.accessHash.toString() };
      }
    } catch {
      // Incomplete/min entities cannot produce a self-contained playback URL.
    }
    return undefined;
  }

  private inputPeer(reference: PlaybackPeer): Api.TypeInputPeer {
    if (reference.kind === "self") return new Api.InputPeerSelf();
    if (reference.kind === "chat") return new Api.InputPeerChat({ chatId: bigInt(reference.id) });
    if (reference.kind === "channel") return new Api.InputPeerChannel({
      channelId: bigInt(reference.id), accessHash: bigInt(reference.accessHash),
    });
    return new Api.InputPeerUser({ userId: bigInt(reference.id), accessHash: bigInt(reference.accessHash) });
  }

  /** Retry read-only playback preparation once, preserving the resolved peer. */
  async preparePlayback(
    userToken: string,
    sessionString: string,
    reference: PlaybackPeer,
    messageId: number,
    signal: AbortSignal,
  ): Promise<{ client: TelegramClient; message: Message; release: () => void }> {
    const entity = this.inputPeer(reference);
    const chatId = reference.id;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal.aborted) throw new Error("Playback preparation cancelled");
      const client = await this.getClientForUser(userToken, sessionString);
      const release = this.clientManager.retainClient(client);
      try {
        if (signal.aborted) throw new Error("Playback preparation cancelled");
        const message = await this.getPlaybackMessage(client, chatId, messageId, entity);
        return { client, message, release };
      } catch (error) {
        release();
        if (!(error instanceof TypeNotFoundError) || attempt === 1 || signal.aborted) throw error;
        logger.warn({ chatId, messageId, constructorId: error.invalidConstructorId },
          "Retrying playback preparation after Telegram decoding failure");
      }
    }
    throw new Error("Playback preparation failed");
  }

  private async getPlaybackMessage(
    client: TelegramClient,
    chatId: string,
    messageId: number,
    resolvedEntity: Api.TypeInputPeer,
  ): Promise<Message> {
    let message: Message | undefined;
    try {
      const result = await client.getMessages(resolvedEntity, {
        ids: messageId,
      });
      message = Array.isArray(result) ? result[0] : result;
    } catch (error) {
      // Preserve the type for bounded recovery, without logging raw response bytes.
      if (error instanceof TypeNotFoundError) throw error;
      logger.error(
        { chatId, messageId, error },
        "Failed to fetch message from Telegram",
      );
      throw new Error(
        `Failed to fetch message ${messageId} from chat ${chatId} error: ${error}`,
      );
    }

    if (!message) {
      throw new Error(`Message ${messageId} not found in chat ${chatId}`);
    }

    return message;
  }

  createStreamSession(): AbortController {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    return controller;
  }

  hasStreamableMedia(message: Message): boolean {
    return this.isVideoMessage(message);
  }

  async getCacheStats() {
    return this.cache.getStats();
  }

  async clearCache(): Promise<boolean> {
    return this.cache.clearAll();
  }

  async releaseStreamSession(controller: AbortController): Promise<void> {
    if (this.activeControllers.has(controller)) {
      controller.abort();
      this.activeControllers.delete(controller);
    }
  }

  async *streamMessageRange(
    client: TelegramClient,
    message: Message,
    start: number,
    end: number,
    controller: AbortController,
  ): AsyncGenerator<Buffer> {
    const context = this.getDownloadContext(message);

    if (!context) {
      throw new Error("Message has no downloadable media");
    }

    const totalBytesToSend = end - start + 1;
    const maxRequestSize = this.STREAMING_CONFIG.maxRequestSize;
    // Avoid fetching a whole megabyte for small header/tail probes. Powers of
    // two preserve Telegram's alignment and 1MB boundary requirements.
    let requestSize = 4096;
    while (requestSize < totalBytesToSend && requestSize < maxRequestSize) {
      requestSize *= 2;
    }

    // Telegram's upload.getFile forbids a request from crossing a 1MB boundary,
    // so with full-size (max) chunks the offset must be aligned to requestSize,
    // not just to 4KB.
    const alignedOffset = Math.floor(start / requestSize) * requestSize;

    // Calculate the extra bytes we fetched due to alignment (to be discarded later)
    const alignmentPadding = start - alignedOffset;

    // Total size we actually need to request from Telegram (including padding)
    const downloadSize = totalBytesToSend + alignmentPadding;

    // teleproto's `limit` is expressed in bytes (rounded up to whole chunks)
    const byteLimit = Math.max(1, downloadSize);

    // Define the exact file location payload
    const fileLocation = new Api.InputDocumentFileLocation({
      id: context.document.id,
      accessHash: context.document.accessHash,
      fileReference: context.document.fileReference,
      thumbSize: "",
    });

    const iterator = this.downloadStreamChunks(
      client, fileLocation, context.document.dcId, alignedOffset,
      byteLimit, requestSize, controller.signal,
    );

    let bytesSent = 0;
    let paddingRemaining = alignmentPadding;

    for await (const chunk of iterator as AsyncIterable<Buffer | Uint8Array>) {
      // Stop processing if the user disconnected or skipped forward/backward in the video
      if (controller.signal.aborted) {
        logger.info({ messageId: message.id }, "Stream aborted by client");
        break;
      }

      if (!chunk || ("length" in chunk && chunk.length === 0)) continue;

      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      // Discard alignment padding even if an iterator yields smaller chunks.
      if (paddingRemaining > 0) {
        const skipped = Math.min(paddingRemaining, buffer.length);
        buffer = buffer.subarray(skipped);
        paddingRemaining -= skipped;
      }

      // Calculate how many bytes we still need to send to satisfy the requested range
      const remainingBytesNeeded = totalBytesToSend - bytesSent;
      const bytesToTake = Math.min(buffer.length, remainingBytesNeeded);

      if (bytesToTake > 0) {
        // Slice the buffer if we received more bytes than needed (usually happens on the final chunk)
        const finalBuffer =
          bytesToTake < buffer.length
            ? buffer.subarray(0, bytesToTake)
            : buffer;

        yield finalBuffer; // Stream directly to the client without retaining in memory
        bytesSent += finalBuffer.length;
      }

      // Break the loop once we've fulfilled the user's exact byte range request
      if (bytesSent >= totalBytesToSend) {
        break;
      }
    }
    if (!controller.signal.aborted && bytesSent !== totalBytesToSend) {
      throw new Error(`Telegram stream ended early: expected ${totalBytesToSend} bytes, received ${bytesSent}`);
    }
  }

  private async waitForDownloadCooldown(
    client: TelegramClient,
    signal: AbortSignal,
  ): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      const delay = (this.downloadCooldowns.get(client) ?? 0) - Date.now();
      if (delay <= 0) return;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      // Another playback request may have extended the account's cooldown.
    }
  }

  private async *downloadStreamChunks(
    client: TelegramClient,
    location: Api.InputDocumentFileLocation,
    dcId: number,
    offset: number,
    limit: number,
    requestSize: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    let downloaded = 0;
    while (downloaded < limit) {
      let result: Api.upload.TypeFile | undefined;
      for (let attempt = 0; ; attempt++) {
        await this.waitForDownloadCooldown(client, signal);
        try {
          // Keep managed RPCs explicit so cancellation and per-request flood
          // cooldown remain under this streaming session's control.
          result = await client.invoke(new Api.upload.GetFile({
            location, offset: bigInt(offset + downloaded),
            limit: requestSize, precise: true,
          }), dcId, { abortSignal: signal, floodSleepThreshold: 0 });
          break;
        } catch (error) {
          signal.throwIfAborted();
          const rpcError = error as { errorMessage?: string; seconds?: number; newDc?: number };
          const flood = /^FLOOD_(?:PREMIUM_)?WAIT_\d+$/.test(rpcError.errorMessage ?? "");
          const seconds = rpcError.seconds;
          if (flood && typeof seconds === "number" && seconds > 0 && seconds <= 60) {
            this.downloadCooldowns.set(client, Math.max(
              this.downloadCooldowns.get(client) ?? 0, Date.now() + seconds * 1000,
            ));
            if (attempt >= 5) throw error;
            logger.warn({ seconds }, "Telegram download rate limited; pausing account downloads");
            continue;
          }
          if (rpcError.errorMessage?.startsWith("FILE_MIGRATE_") &&
              typeof rpcError.newDc === "number" && attempt < 5) {
            dcId = rpcError.newDc;
            continue;
          }
          throw error;
        }
      }
      signal.throwIfAborted();
      if (!(result instanceof Api.upload.File)) {
        throw new Error("CDN redirects are not supported by streaming downloads");
      }
      if (!result.bytes.length) return;
      downloaded += result.bytes.length;
      yield result.bytes;
      if (result.bytes.length < requestSize) return;
    }
  }

  getContentType(message: Message): string {
    return this.getContentTypeFromMessage(message);
  }

  getFileSize(message: Message): number {
    const context = this.getDownloadContext(message);
    if (context?.document?.size) {
      const size = Number(context.document.size);
      if (Number.isFinite(size) && size > 0) {
        return size;
      }
    }

    const fallback = Number(message.file?.size || 0);
    return Number.isFinite(fallback) ? fallback : 0;
  }

  async cleanup(): Promise<void> {
    try {
      for (const controller of this.activeControllers) {
        controller.abort();
      }
      this.activeControllers.clear();

      await this.cache.cleanup();
      await this.clientManager.disconnectAll();
    } catch (error) {
      logger.error({ err: error }, "Error during TelegramService cleanup");
    }
  }

  private getDownloadContext(message: Message): {
    media: Api.MessageMediaDocument;
    document: Api.Document;
  } | null {
    if (
      message.media instanceof Api.MessageMediaDocument &&
      message.media.document instanceof Api.Document
    ) {
      return {
        media: message.media,
        document: message.media.document,
      };
    }

    return null;
  }

  private isVideoDocument(document: Api.Document): boolean {
    const mimeType = document.mimeType;
    if (mimeType && mimeType.startsWith("video/")) {
      return true;
    }

    const attributes = document.attributes || [];
    return attributes.some(
      (attr) => attr instanceof Api.DocumentAttributeVideo,
    );
  }

  /**
   * Get user's Telegram folders (DialogFilters) with their included channels
   * @param _instanceKey - Compatibility parameter for the local instance
   * @param sessionString - The local instance's session string
   * @returns Array of TelegramFolder objects with channel IDs
   */
  async getUserFolders(
    userToken: string,
    sessionString: string,
  ): Promise<import("./types").TelegramFolder[]> {
    try {
      const client = await this.getClientForUser(userToken, sessionString);

      // Fetch the current user once to handle "Saved Messages" (self user) in folders
      let me: Api.User | null = null;
      try {
        const self = await client.getMe();
        if (self instanceof Api.User) {
          me = self;
        }
      } catch {
        logger.warn(
          { userToken },
          "Failed to fetch self user entity for folders",
        );
      }

      // Fetch dialog filters from Telegram API
      const result = await client.invoke(new Api.messages.GetDialogFilters());

      const folders: import("./types").TelegramFolder[] = [];

      if (!result || !Array.isArray(result.filters)) {
        logger.info({ userToken }, "No dialog filters found for user");
        return folders;
      }

      // Process each filter
      for (const filter of result.filters) {
        // Only process DialogFilter (not DialogFilterDefault or DialogFilterChatlist)
        if (filter instanceof Api.DialogFilter) {
          const channelIds: string[] = [];

          logger.info(
            {
              userToken,
              filterId: filter.id,
              filterTitle: filter.title,
              includePeersCount: filter.includePeers?.length || 0,
            },
            "Processing dialog filter",
          );

          // Extract channel/supergroup IDs from includePeers
          if (filter.includePeers && Array.isArray(filter.includePeers)) {
            for (const peer of filter.includePeers) {
              let peerId: string | null = null;

              if (
                peer instanceof Api.InputPeerChannel ||
                peer instanceof Api.InputPeerChannelFromMessage
              ) {
                peerId = `-100${(peer as any).channelId.toString()}`;
              } else if (peer instanceof Api.InputPeerChat) {
                peerId = `-${peer.chatId.toString()}`;
              } else if (peer instanceof Api.InputPeerSelf && me) {
                peerId = me.id.toString();
              } else if (
                (peer instanceof Api.InputPeerUser ||
                  peer instanceof Api.InputPeerUserFromMessage) &&
                me
              ) {
                if (me.id.toString() === (peer as any).userId.toString()) {
                  peerId = me.id.toString();
                }
              }

              if (peerId) {
                logger.debug(
                  {
                    userToken,
                    filterId: filter.id,
                    peerId,
                    peerType: peer.constructor.name,
                  },
                  "Found target peer in folder",
                );
                channelIds.push(peerId);
              } else {
                logger.debug(
                  {
                    userToken,
                    filterId: filter.id,
                    peerType: peer.constructor.name,
                  },
                  "Skipping non-target peer",
                );
              }
            }
          }

          // Only include folders that have channels
          if (channelIds.length > 0) {
            logger.info(
              {
                userToken,
                filterId: filter.id,
                channelCount: channelIds.length,
              },
              "Adding folder with channels",
            );
            folders.push({
              id: filter.id,
              title:
                typeof filter.title === "string"
                  ? filter.title
                  : filter.title.text,
              channelIds,
            });
          } else {
            logger.info(
              { userToken, filterId: filter.id, filterTitle: filter.title },
              "Skipping folder with no channels",
            );
          }
        }
      }

      logger.info(
        { userToken, folderCount: folders.length },
        "Retrieved user folders",
      );

      return folders;
    } catch (error) {
      logger.error(
        { userToken, error: (error as Error).message },
        "Failed to retrieve user folders",
      );
      throw error;
    }
  }

  /**
   * Get user's joined channels and supergroups
   * @param _instanceKey - Compatibility parameter for the local instance
   * @param sessionString - The local instance's session string
   * @returns Array of ChannelInfo objects
   */
  private getOrCreateChannelsState(
    userToken: string,
    sessionString: string,
  ): UserChannelsCursorState {
    const now = Date.now();
    const existing = this.userChannelsCache.get(userToken);
    if (
      existing &&
      existing.expiresAt > now &&
      existing.sessionKey === sessionString
    ) {
      return existing;
    }
    const fresh: UserChannelsCursorState = {
      expiresAt: now + USER_CHANNELS_CACHE_TTL_MS,
      sessionKey: sessionString,
      channels: [],
      seenIds: new Set<string>(),
      seenCursors: new Set<string>(),
      stage: "main",
      offsetDate: 0,
      offsetId: 0,
      offsetPeer: new Api.InputPeerEmpty(),
      pagesFetched: 0,
      inFlight: Promise.resolve(),
    };
    this.userChannelsCache.set(userToken, fresh);
    return fresh;
  }

  private advanceDialogStage(state: UserChannelsCursorState): void {
    if (state.stage === "main") {
      state.stage = "archived";
      state.offsetDate = 0;
      state.offsetId = 0;
      state.offsetPeer = new Api.InputPeerEmpty();
    } else {
      state.stage = "done";
    }
  }

  private async fetchNextDialogPage(
    client: TelegramClient,
    state: UserChannelsCursorState,
  ): Promise<void> {
    if (state.stage === "done") return;
    if (state.pagesFetched >= MAX_DIALOG_PAGES) {
      state.stage = "done";
      return;
    }
    const folderId = state.stage === "main" ? 0 : 1;
    state.pagesFetched++;

    const response = await client.invoke(
      new Api.messages.GetDialogs({
        excludePinned: false,
        folderId,
        offsetDate: state.offsetDate,
        offsetId: state.offsetId,
        offsetPeer: state.offsetPeer,
        limit: 100,
        hash: bigInt.zero,
      }),
    );

    if (
      !(
        response instanceof Api.messages.Dialogs ||
        response instanceof Api.messages.DialogsSlice
      )
    ) {
      this.advanceDialogStage(state);
      return;
    }

    const chatsByKey = new Map<string, Api.TypeChat>();
    for (const chat of response.chats) {
      const kind =
        chat instanceof Api.Channel || chat instanceof Api.ChannelForbidden
          ? "channel"
          : "chat";
      chatsByKey.set(`${kind}:${chat.id}`, chat);
    }
    const usersById = new Map<string, Api.TypeUser>();
    for (const user of response.users) {
      usersById.set(user.id.toString(), user);
    }
    const messageDates = new Map<string, number>();
    for (const msg of response.messages) {
      if (msg instanceof Api.Message || msg instanceof Api.MessageService) {
        if (msg.peerId) {
          messageDates.set(`${this.peerKey(msg.peerId)}:${msg.id}`, msg.date);
        }
      }
    }

    let lastDialog: Api.Dialog | undefined;
    let lastInputPeer: Api.TypeInputPeer | undefined;
    let lastDate = 0;

    for (const dialog of response.dialogs) {
      if (!(dialog instanceof Api.Dialog)) continue;
      lastDialog = dialog;

      const peer = dialog.peer;
      let entity: Api.TypeChat | Api.TypeUser | undefined;
      if (peer instanceof Api.PeerChannel) {
        entity = chatsByKey.get(`channel:${peer.channelId}`);
      } else if (peer instanceof Api.PeerChat) {
        entity = chatsByKey.get(`chat:${peer.chatId}`);
      } else if (peer instanceof Api.PeerUser) {
        entity = usersById.get(peer.userId.toString());
      }

      if (entity) {
        const playback = this.playbackPeer(entity, peer);
        if (playback) {
          lastInputPeer = this.inputPeer(playback);
          const msgDate = messageDates.get(
            `${this.peerKey(peer)}:${dialog.topMessage}`,
          );
          if (msgDate) lastDate = msgDate;
        }
      }

      if (entity instanceof Api.Channel && !entity.left) {
        const rawId = entity.id.toString();
        const id = rawId.startsWith("-100") ? rawId : `-100${rawId}`;
        if (!state.seenIds.has(id)) {
          state.seenIds.add(id);
          state.channels.push({
            id,
            title: entity.title || "Unknown Channel",
            username: entity.username || undefined,
            memberCount: entity.participantsCount || undefined,
          });
        }
      } else if (entity instanceof Api.Chat && !entity.deactivated && !entity.left) {
        const rawId = entity.id.toString();
        const id = rawId.startsWith("-") ? rawId : `-${rawId}`;
        if (!state.seenIds.has(id)) {
          state.seenIds.add(id);
          state.channels.push({
            id,
            title: entity.title || "Unknown Chat",
            memberCount: entity.participantsCount || undefined,
          });
        }
      } else if (entity instanceof Api.User && entity.self) {
        const id = entity.id.toString();
        if (!state.seenIds.has(id)) {
          state.seenIds.add(id);
          state.channels.push({
            id,
            title: "Saved Messages",
          });
        }
      }
    }

    if (
      response instanceof Api.messages.Dialogs ||
      response.dialogs.length < 100 ||
      !lastDialog ||
      !lastInputPeer
    ) {
      this.advanceDialogStage(state);
      return;
    }

    const cursorKey = `${state.stage}:${lastDate}:${lastDialog.topMessage}:${this.peerKey(lastDialog.peer)}`;
    if (state.seenCursors.has(cursorKey)) {
      this.advanceDialogStage(state);
      return;
    }
    state.seenCursors.add(cursorKey);
    state.offsetDate = lastDate;
    state.offsetId = lastDialog.topMessage;
    state.offsetPeer = lastInputPeer;
  }

  /**
   * Fetch a paginated/searchable slice of the user's joined Telegram channels & groups
   * (including archived chats) using a 5-minute resumable per-user cursor cache.
   */
  async getUserChannelsPage(
    userToken: string,
    sessionString: string,
    options: {
      offset?: number;
      limit?: number;
      query?: string;
      filter?: (channel: import("./types").ChannelInfo) => boolean;
      refresh?: boolean;
      loadAll?: boolean;
    } = {},
  ): Promise<{
    channels: import("./types").ChannelInfo[];
    hasMore: boolean;
    totalLoaded: number;
  }> {
    const offset = Math.max(0, options.offset ?? 0);
    const limit = options.loadAll
      ? Number.MAX_SAFE_INTEGER
      : Math.min(200, Math.max(1, options.limit ?? 50));
    const query = (options.query ?? "").trim();
    const filterFn = options.filter ?? (() => true);

    if (options.refresh) {
      this.userChannelsCache.delete(userToken);
    }

    const state = this.getOrCreateChannelsState(userToken, sessionString);
    const countMatches = () =>
      state.channels.filter(
        (ch) => filterFn(ch) && (!query || matchesChannelSearchQuery(ch, query)),
      ).length;

    const needsMore = () => {
      if (state.stage === "done") return false;
      if (options.loadAll || query) return true;
      return countMatches() < offset + limit + 1;
    };

    if (needsMore()) {
      const prev = state.inFlight;
      let releaseLock!: () => void;
      state.inFlight = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });

      try {
        await prev;
        if (needsMore()) {
          const client = await this.getClientForUser(userToken, sessionString);
          const release = this.clientManager.retainClient(client);
          try {
            while (needsMore() && client.connected) {
              await this.fetchNextDialogPage(client, state);
            }
            state.expiresAt = Date.now() + USER_CHANNELS_CACHE_TTL_MS;
          } finally {
            release();
          }
        }
      } catch (error) {
        if (state.channels.length === 0) {
          this.userChannelsCache.delete(userToken);
        }
        throw error;
      } finally {
        releaseLock();
      }
    }

    const matched = state.channels.filter(
      (ch) => filterFn(ch) && (!query || matchesChannelSearchQuery(ch, query)),
    );
    const slice = options.loadAll ? matched : matched.slice(offset, offset + limit);
    const hasMore = options.loadAll
      ? false
      : matched.length > offset + limit || state.stage !== "done";

    return {
      channels: slice,
      hasMore,
      totalLoaded: state.channels.length,
    };
  }

  /** Fast membership verification for a channel ID using the dialog cache or direct entity lookup. */
  async hasUserChannelAccess(
    userToken: string,
    sessionString: string,
    channelId: string,
  ): Promise<boolean> {
    const cached = this.userChannelsCache.get(userToken);
    if (cached && cached.expiresAt > Date.now() && cached.seenIds.has(channelId)) {
      return true;
    }
    const info = await this.getChannelById(userToken, sessionString, channelId);
    return info !== null;
  }

  /**
   * Fetch all joined Telegram channels/groups for a user (main + archived).
   * Shares the 5-minute resumable dialog cache with `getUserChannelsPage`.
   */
  async getUserChannels(
    userToken: string,
    sessionString: string,
  ): Promise<import("./types").ChannelInfo[]> {
    try {
      const { channels } = await this.getUserChannelsPage(
        userToken,
        sessionString,
        { loadAll: true },
      );
      logger.info(
        { userToken, channelCount: channels.length },
        "Retrieved user channels",
      );
      return channels;
    } catch (error) {
      logger.error(
        { userToken, error: (error as Error).message },
        "Failed to retrieve user channels",
      );
      throw error;
    }
  }

  /**
   * Get channel information by ID
   * @param _instanceKey - Compatibility parameter for the local instance
   * @param sessionString - The local instance's session string
   * @param channelId - The channel ID (format: "-100123456789")
   * @returns ChannelInfo object or null if not found
   */
  async getChannelById(
    userToken: string,
    sessionString: string,
    channelId: string,
  ): Promise<import("./types").ChannelInfo | null> {
    try {
      const client = await this.getClientForUser(userToken, sessionString);

      // Get channel entity
      const channel = await client.getEntity(channelId);

      if (!channel) {
        logger.warn({ userToken, channelId }, "Channel not found");
        return null;
      }

      // Extract channel info
      let title = "Unknown Chat";
      if (channel instanceof Api.User) {
        title = (channel as any).self
          ? "Saved Messages"
          : `${(channel as any).firstName || ""} ${(channel as any).lastName || ""}`.trim() ||
            "Unknown User";
      } else {
        title = (channel as any).title || "Unknown Channel";
      }

      const channelInfo: import("./types").ChannelInfo = {
        id: channelId,
        title,
      };

      // Add username if available
      if ((channel as any).username) {
        channelInfo.username = (channel as any).username;
      }

      // Add member count if available
      if ((channel as any).participantsCount) {
        channelInfo.memberCount = (channel as any).participantsCount;
      }

      return channelInfo;
    } catch (error) {
      logger.error(
        { userToken, channelId, error: (error as Error).message },
        "Failed to get channel by ID",
      );
      return null;
    }
  }

  /**
   * Get channel profile photo as a buffer
   * @param userToken - The user's authentication token
   * @param sessionString - The user's session string from database
   * @param channelId - The channel ID (format: "-100123456789")
   * @returns Buffer containing the photo or null if not found
   */
  async getChannelPhoto(
    userToken: string,
    sessionString: string,
    channelId: string,
  ): Promise<Buffer | null> {
    try {
      const client = await this.getClientForUser(userToken, sessionString);

      // Get channel entity
      const channel = await client.getEntity(channelId);

      if (!channel) {
        logger.warn({ userToken, channelId }, "Channel not found for photo");
        return null;
      }

      // Download profile photo
      const buffer = await client.downloadProfilePhoto(channel);

      if (!buffer) {
        return null;
      }

      return buffer as Buffer;
    } catch (error) {
      logger.error(
        { userToken, channelId, error: (error as Error).message },
        "Failed to download channel photo",
      );
      return null;
    }
  }

  /**
   * Get video messages from a specific channel
   * @param userToken - The user's authentication token
   * @param sessionString - The user's session string from database
   * @param channelId - The channel ID (format: "-100123456789")
   * @param limit - Maximum number of messages to fetch (default: 50)
   * @param offsetId - Message ID to start from for pagination
   * @returns Array of MediaSearchResult objects
   */
  async getChannelMessages(
    userToken: string,
    sessionString: string,
    channelId: string,
    limit: number = 50,
    offsetId: number = 0,
  ): Promise<import("./types").MediaSearchResult[]> {
    const client = await this.getClientForUser(userToken, sessionString);
    try {

      // Get channel entity
      const channel = await client.getEntity(channelId);

      if (!channel) {
        logger.warn(
          { userToken, channelId },
          "Channel not found for message retrieval",
        );
        return [];
      }

      const peer = this.playbackPeer(channel);
      if (!peer) return [];

      // Fetch messages from channel
      const messages = await client.invoke(
        new Api.messages.GetHistory({
          peer: channel,
          limit,
          offsetId,
          addOffset: 0,
          maxId: 0,
          minId: 0,
          hash: bigInt.zero,
        }),
      );

      const results: import("./types").MediaSearchResult[] = [];

      if (
        !messages ||
        !(
          messages instanceof Api.messages.Messages ||
          messages instanceof Api.messages.MessagesSlice ||
          messages instanceof Api.messages.ChannelMessages
        )
      ) {
        return results;
      }

      // Process each message
      for (const message of messages.messages) {
        if (!(message instanceof Api.Message)) continue;

        // Check if message has video media
        if (
          message.media &&
          message.media instanceof Api.MessageMediaDocument &&
          message.media.document instanceof Api.Document
        ) {
          const document = message.media.document;

          // Check if it's a video document
          if (this.isVideoDocument(document)) {
            const fileName = this.extractFileNameFromSearchResult(message);
            const fileSize = document.size.toJSNumber();
            const mimeType = document.mimeType;

            // Extract subtitle and dubbing info from filename and caption
            let hasSubtitles = false;
            let isDubbed = false;

            const textToCheck =
              `${fileName || ""} ${message.message || ""}`.toLowerCase();

            // Check for subtitles
            const subtitleIndicators = ["sub", "תרגום", "ترجمة", "subtitle"];
            hasSubtitles = subtitleIndicators.some((indicator) =>
              textToCheck.includes(indicator.toLowerCase()),
            );

            // Check for dubbing
            const dubbedIndicators = ["dub", "dubbed", "מדובב", "مدبلج"];
            isDubbed = dubbedIndicators.some((indicator) =>
              textToCheck.includes(indicator.toLowerCase()),
            );

            results.push({
              peer,
              chatId: peer.id,
              channelTitle: "title" in channel ? channel.title : undefined,
              messageId: message.id,
              uploadedAt: this.extractUploadDateFromSearchResult(message),
              fileName: fileName || null,
              fileSize,
              mimeType: mimeType || null,
              caption: message.message || null,
              hasSubtitles,
              isDubbed,
            });
          }
        }
      }

      logger.info(
        { userToken, channelId, videoCount: results.length, limit },
        "Retrieved channel video messages",
      );

      return results;
    } catch (error) {
      if (error instanceof TypeNotFoundError) throw error;
      logger.error(
        { userToken, channelId, error: (error as Error).message },
        "Failed to retrieve channel messages",
      );
      return [];
    } finally {
      // Even early/empty results must not be cached after a client failure.
      this.clientManager.assertClientUsable(client);
    }
  }

  /**
   * Scan video messages in a Telegram channel using video/document filters.
   * Supports optional server-side search queries (`queries`), incremental sync via `minId`,
   * and caps total videos to protect against FloodWait.
   */
  async scanChannelVideos(
    userToken: string,
    sessionString: string,
    channelId: string,
    options: {
      minId?: number;
      maxVideos?: number;
      language?: string;
      queries?: string[];
    } = {},
  ): Promise<{
    peer: PlaybackPeer;
    title: string;
    username?: string;
    videos: Array<{
      messageId: number;
      fileName: string | null;
      caption: string | null;
      fileSize: number;
      mimeType: string | null;
      uploadedAt?: number;
      duration?: number;
      hasSubtitles: boolean;
      isDubbed: boolean;
    }>;
    highestMessageId: number;
    truncated: boolean;
  } | null> {
    const minId = Math.max(0, options.minId ?? 0);
    const maxVideos = Math.max(1, options.maxVideos ?? 2000);
    const language = options.language || this.LANGUAGE_CONFIG.preferredLanguage || "en";
    const normalizedQueries: string[] = [];
    if (Array.isArray(options.queries) && options.queries.length > 0) {
      const seenQueries = new Set<string>();
      for (const raw of options.queries) {
        const cleaned = String(raw ?? "")
          .replace(/[._]+/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (seenQueries.has(key)) continue;
        seenQueries.add(key);
        normalizedQueries.push(cleaned);
      }
    }
    const searchQueries = normalizedQueries.length > 0 ? normalizedQueries : [""];
    const client = await this.getClientForUser(userToken, sessionString);
    const release = this.clientManager.retainClient(client);

    try {
      const channel = await client.getEntity(channelId);
      if (!channel) return null;

      const peer = this.playbackPeer(channel);
      if (!peer) return null;

      const inputPeer = this.inputPeer(peer);
      let title = "Unknown Channel";
      if (channel instanceof Api.User) {
        title = channel.self
          ? "Saved Messages"
          : `${channel.firstName || ""} ${channel.lastName || ""}`.trim() || "Unknown User";
      } else if ("title" in channel && typeof channel.title === "string") {
        title = channel.title;
      }
      const username = "username" in channel && typeof channel.username === "string"
        ? channel.username
        : undefined;

      const seen = new Set<number>();
      const videos: Array<{
        messageId: number;
        fileName: string | null;
        caption: string | null;
        fileSize: number;
        mimeType: string | null;
        uploadedAt?: number;
        duration?: number;
        hasSubtitles: boolean;
        isDubbed: boolean;
      }> = [];
      let highestMessageId = minId;
      let truncated = false;

      const filters = [
        new Api.InputMessagesFilterVideo(),
        new Api.InputMessagesFilterDocument(),
      ];
      const maxPagesPerFilter = Math.ceil(maxVideos / 100) + 5;

      for (const searchQuery of searchQueries) {
        if (!client.connected || videos.length >= maxVideos) break;
        for (const filter of filters) {
          if (!client.connected || videos.length >= maxVideos) break;
          let offsetId = 0;

          for (let page = 0; page < maxPagesPerFilter; page++) {
            if (!client.connected || videos.length >= maxVideos) break;

            const response = await client.invoke(
              new Api.messages.Search({
                peer: inputPeer,
                q: searchQuery,
                filter,
                minDate: 0,
                maxDate: 0,
                offsetId,
                addOffset: 0,
                limit: 100,
                maxId: 0,
                minId,
                hash: bigInt.zero,
              }),
            );

            if (
              !(
                response instanceof Api.messages.Messages ||
                response instanceof Api.messages.MessagesSlice ||
                response instanceof Api.messages.ChannelMessages
              )
            ) {
              break;
            }

            const rawMessages = response.messages.filter(
              (msg): msg is Api.Message => msg instanceof Api.Message,
            );
            if (!rawMessages.length) break;

            let minPageId = Infinity;
            for (const msg of rawMessages) {
              if (msg.id < minPageId) minPageId = msg.id;
              if (msg.id <= minId) continue;
              if (!this.isVideoFromSearchResult(msg)) continue;
              if (msg.id > highestMessageId) highestMessageId = msg.id;
              if (seen.has(msg.id)) continue;
              seen.add(msg.id);

              const fileName = this.extractFileNameFromSearchResult(msg);
              const caption = msg.message || null;
              const indicators = this.parseMediaIndicators(
                `${fileName ?? ""} ${caption ?? ""}`,
                language,
              );

              videos.push({
                messageId: msg.id,
                fileName,
                caption,
                fileSize: this.extractFileSizeFromSearchResult(msg),
                mimeType: this.extractMimeTypeFromSearchResult(msg),
                uploadedAt: this.extractUploadDateFromSearchResult(msg),
                duration: this.extractDurationFromSearchResult(msg),
                hasSubtitles: indicators.hasSubtitles,
                isDubbed: indicators.isDubbed,
              });

              if (videos.length >= maxVideos) {
                truncated = true;
                break;
              }
            }

            if (rawMessages.length < 100 || !Number.isFinite(minPageId) || minPageId <= minId || (offsetId > 0 && minPageId >= offsetId)) {
              break;
            }
            if (page === maxPagesPerFilter - 1) {
              truncated = true;
              break;
            }
            offsetId = minPageId;
          }
        }
      }

      logger.info(
        {
          userToken,
          channelId,
          minId,
          queryCount: normalizedQueries.length,
          videoCount: videos.length,
          highestMessageId,
          truncated,
        },
        "Scanned Telegram channel videos for series index",
      );

      return { peer, title, username, videos, highestMessageId, truncated };
    } finally {
      release();
      this.clientManager.assertClientUsable(client);
    }
  }

  /**
   * Send a message to a Telegram chat (defaults to Saved Messages if no channelId provided)
   * @param client - Telegram client
   * @param message - Message text to send
   * @param channelId - Optional channel ID (defaults to Saved Messages)
   * @returns Promise<boolean> - True if message was sent successfully
   */
  async sendMessage(
    client: TelegramClient,
    message: string,
    channelId?: string,
  ): Promise<boolean> {
    try {
      let entity: EntityLike;

      if (channelId) {
        // Send to specific channel
        entity = await client.getEntity(channelId);
      } else {
        // Send to Saved Messages (user's own chat)
        entity = await client.getMe();
      }

      await client.sendMessage(entity, { message });

      logger.info(
        {
          channelId: channelId || "Saved Messages",
          messagePreview: message.substring(0, 50),
        },
        "Successfully sent message to Telegram",
      );

      return true;
    } catch (error) {
      logger.error(
        { channelId, message, error: (error as Error).message },
        "Failed to send message to Telegram",
      );
      throw new Error(`Failed to send message: ${(error as Error).message}`);
    }
  }
}
