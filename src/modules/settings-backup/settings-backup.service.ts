import {
  BadRequestException, ConflictException, HttpException, Injectable,
  ServiceUnavailableException, UnauthorizedException,
} from "@nestjs/common";
import { createHash } from "crypto";
import { Api, TelegramClient } from "teleproto";
import { RPCError, TypeNotFoundError } from "teleproto/errors";
import { logger } from "../../logger";
import { CustomFile } from "teleproto/client/methods/uploads";
import { TelegramClientManager } from "../telegram/telegram-client.manager";
import { InstanceConfigService } from "../user/instance-config.service";
import { UserEntry } from "../user/instance-profile";
import { CacheService } from "../cache/cache.service";
import {
  BACKUP_FILENAME, BACKUP_MARKER, MAX_BACKUP_BYTES, RestoreSettingsBackupDto,
  SettingsBackupDto, SettingsBackupResponseDto, validateSettingsBackup,
} from "./dto/settings-backup.dto";

type BackupStage = "connect" | "identity" | "search" | "download" | "upload" | "message" | "persist" | "invalidate";
interface BackupOperation {
  operation: "discover" | "save" | "restore";
  stage: BackupStage;
}

/** Only fixed diagnostic labels leave the error boundary; never raw errors or request data. */
function failureCode(error: unknown): string {
  if (error instanceof TypeNotFoundError) return "TELEGRAM_SCHEMA_ERROR";
  if (error instanceof RPCError) {
    const message = error.errorMessage;
    if (/^FILE_REFERENCE_(EXPIRED|EMPTY|INVALID)$/.test(message) || message === "FILEREF_UPGRADE_NEEDED") return "FILE_REFERENCE_ERROR";
    if (/^FLOOD_(PREMIUM_)?WAIT_\d+$/.test(message)) return "TELEGRAM_RATE_LIMIT";
    if (/^(AUTH_KEY_(UNREGISTERED|INVALID|DUPLICATED)|SESSION_(REVOKED|EXPIRED))$/.test(message)) return "TELEGRAM_SESSION_ERROR";
    if (message === "PEER_ID_INVALID") return "PEER_ID_INVALID";
    if (message === "TIMEOUT") return "TELEGRAM_TIMEOUT";
    return "TELEGRAM_RPC_ERROR";
  }
  if (error instanceof TypeError) return "BACKUP_TYPE_ERROR";
  return "BACKUP_OPERATION_ERROR";
}

@Injectable()
export class SettingsBackupService {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly self = new Api.InputPeerSelf();

  constructor(
    private readonly clients: TelegramClientManager,
    private readonly config: InstanceConfigService,
    private readonly cache: CacheService,
  ) {}

  private account(token: string, expected?: UserEntry): UserEntry {
    const account = this.config.getUserByToken(token);
    if (!account || (expected && (account.sessionString !== expected.sessionString ||
        account.telegramId !== expected.telegramId || account.phone !== expected.phone))) {
      throw new UnauthorizedException("Telegram account changed. Reconnect and try again.");
    }
    return account;
  }

  private run<T>(token: string, name: BackupOperation["operation"], operation: (client: TelegramClient, account: UserEntry, telegramId: string, context: BackupOperation) => Promise<T>): Promise<T> {
    // Capture identity before queueing, so a queued request cannot switch sessions.
    const expected = this.account(token);
    const result = (this.operations.get(token) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      this.account(token, expected);
      let release: (() => void) | undefined;
      const context: BackupOperation = { operation: name, stage: "connect" };
      try {
        const client = await this.clients.getOrInitializeClient(token, expected.sessionString);
        release = this.clients.retainClient(client);
        context.stage = "identity";
        const me = await client.getMe();
        this.account(token, expected);
        if (!(me instanceof Api.User) || !me.phone ||
            (expected.telegramId ? me.id.toString() !== expected.telegramId
              : me.phone.replace(/\D/g, "") !== expected.phone.replace(/\D/g, ""))) {
          throw new UnauthorizedException("Telegram account identity mismatch");
        }
        return await operation(client, expected, me.id.toString(), context);
      } catch (error) {
        if (error instanceof HttpException) throw error;
        const code = failureCode(error);
        logger.warn({ ...context, code,
          ...(error instanceof RPCError && Number.isFinite(error.code) ? { rpcCode: error.code } : {}),
          ...(error instanceof TypeNotFoundError ? { constructorId: error.invalidConstructorId } : {}),
        }, "Telegram settings backup failed");
        throw new ServiceUnavailableException({
          message: "Telegram settings backup unavailable. Try again.",
          error: "Service Unavailable", statusCode: 503, operation: name, stage: context.stage, code,
        });
      } finally {
        release?.();
      }
    });
    this.operations.set(token, result);
    void result.finally(() => {
      if (this.operations.get(token) === result) this.operations.delete(token);
    }).catch(() => undefined);
    return result;
  }

  private matches(message: unknown, telegramId: string): message is Api.Message {
    return message instanceof Api.Message &&
      message.peerId instanceof Api.PeerUser && message.peerId.userId.toString() === telegramId &&
      message.message.split("\n")[0] === BACKUP_MARKER &&
      message.media instanceof Api.MessageMediaDocument &&
      message.media.document instanceof Api.Document &&
      message.media.document.attributes.some((attribute) =>
        attribute instanceof Api.DocumentAttributeFilename && attribute.fileName === BACKUP_FILENAME);
  }

  private async latest(client: TelegramClient, token: string, account: UserEntry, telegramId: string, context: BackupOperation): Promise<Api.Message | undefined> {
    let offsetId = 0;
    for (;;) {
      context.stage = "search";
      const messages = await client.getMessages(this.self, { search: BACKUP_MARKER, limit: 100, offsetId });
      this.account(token, account);
      const match = messages.filter((message) => this.matches(message, telegramId)).sort((a, b) => b.id - a.id)[0];
      if (match) return match;
      if (messages.length < 100) return undefined;
      const next = Math.min(...messages.map((message) => message.id));
      if (next <= 0 || (offsetId && next >= offsetId)) return undefined;
      offsetId = next;
    }
  }

  private async read(client: TelegramClient, token: string, account: UserEntry, telegramId: string, context: BackupOperation, message?: Api.Message): Promise<{
    preview: SettingsBackupResponseDto; payload?: SettingsBackupDto;
  }> {
    const status = (value: SettingsBackupResponseDto["status"]) => ({ preview: {
      success: true as const, status: value, available: value === "available", ...(message ? { messageId: message.id } : {}),
    } });
    if (!message) return status("missing");
    if (!(message.media instanceof Api.MessageMediaDocument) || !(message.media.document instanceof Api.Document)) return status("invalid");
    const declaredSize = BigInt(message.media.document.size.toString());
    if (declaredSize <= BigInt(0)) return status("invalid");
    if (declaredSize > BigInt(MAX_BACKUP_BYTES)) return status("oversized");
    context.stage = "download";
    // Document metadata bounds the transfer before allocating a buffer. Unlike
    // iterDownload with a generic cap, downloadMedia supplies the actual size to
    // the transfer scheduler and refreshes expired message file references.
    const bytes = await client.downloadMedia(message, { requestTimeout: 15_000 });
    this.account(token, account);
    if (!Buffer.isBuffer(bytes)) return status("invalid");
    if (bytes.length > MAX_BACKUP_BYTES) return status("oversized");
    let incoming: unknown;
    try { incoming = JSON.parse(bytes.toString("utf8")); } catch { return status("invalid"); }
    if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return status("invalid");
    if ("version" in incoming && incoming.version !== 1) return status("unsupported");
    let payload: SettingsBackupDto;
    try { payload = validateSettingsBackup(incoming); } catch { return status("invalid"); }
    if (payload.telegramId !== telegramId) return status("identity-mismatch");
    return { payload, preview: this.preview(message.id, bytes, payload) };
  }

  private preview(messageId: number, bytes: Buffer, payload: SettingsBackupDto): SettingsBackupResponseDto {
    const settings = payload.settings;
    return {
      success: true, status: "available", available: true, messageId,
      contentHash: createHash("sha256").update(bytes).digest("hex"), createdAt: payload.createdAt,
      language: settings.language,
      counts: {
        folders: settings.selectedFolders.length, channels: settings.selectedChannels.length,
        liveChannels: settings.selectedLiveChannels.length, seriesChannels: settings.selectedSeriesChannels.length,
        customSeries: settings.customSeries.length,
      },
    };
  }

  discover(token: string): Promise<SettingsBackupResponseDto> {
    return this.run(token, "discover", async (client, account, telegramId, context) =>
      (await this.read(client, token, account, telegramId, context, await this.latest(client, token, account, telegramId, context))).preview);
  }

  save(token: string): Promise<SettingsBackupResponseDto> {
    return this.run(token, "save", async (client, account, telegramId, context) => {
      const current = this.account(token, account);
      // Explicit allowlist: adding a UserEntry field must never add it to this file.
      const payload = validateSettingsBackup({ version: 1, createdAt: new Date().toISOString(), telegramId, settings: {
        language: current.language ?? null,
        ...(current.tagAssistantEnabled === false ? { tagAssistantEnabled: false } : {}),
        selectedFolders: [...(current.selectedFolders ?? [])],
        selectedChannels: [...(current.selectedChannels ?? [])],
        selectedLiveChannels: [...(current.selectedLiveChannels ?? [])],
        selectedSeriesChannels: [...(current.selectedSeriesChannels ?? [])],
        customSeries: (current.customSeries ?? []).map(({ id, channelId, title, keywords }) => ({ id, channelId, title, keywords: [...keywords] })),
      } });
      const bytes = Buffer.from(JSON.stringify(payload, null, 2));
      if (bytes.length > MAX_BACKUP_BYTES) throw new BadRequestException("Settings backup exceeds 1 MiB");
      const existing = await this.latest(client, token, account, telegramId, context);
      const file = new CustomFile(BACKUP_FILENAME, bytes.length, "", bytes);
      const caption = `${BACKUP_MARKER}\nStreamGram settings · ${payload.createdAt}`;
      let saved: Api.Message;
      context.stage = "upload";
      if (existing) {
        try {
          saved = await client.editMessage(this.self, { message: existing.id, text: caption, file, forceDocument: true, parseMode: false });
        } catch (error) {
          if ((error as { errorMessage?: string }).errorMessage !== "MESSAGE_ID_INVALID") throw error;
          this.account(token, account);
          saved = await client.sendFile(this.self, { file, caption, forceDocument: true, parseMode: false });
        }
      } else {
        saved = await client.sendFile(this.self, { file, caption, forceDocument: true, parseMode: false });
      }
      this.account(token, account);
      return this.preview(saved.id, bytes, payload);
    });
  }

  restore(token: string, expected: RestoreSettingsBackupDto): Promise<{ success: true }> {
    return this.run(token, "restore", async (client, account, telegramId, context) => {
      context.stage = "message";
      const messages = await client.getMessages(this.self, { ids: expected.messageId });
      this.account(token, account);
      const message = messages.find((item) => this.matches(item, telegramId) && item.id === expected.messageId);
      if (!message) throw new ConflictException("Settings backup changed. Check the backup again.");
      const { preview, payload } = await this.read(client, token, account, telegramId, context, message);
      if (!payload || preview.contentHash !== expected.contentHash) {
        throw new ConflictException("Settings backup changed or is invalid. Check the backup again.");
      }
      this.account(token, account);
      context.stage = "persist";
      this.config.restorePersonalSettings(token, payload.settings);
      context.stage = "invalidate";
      await this.cache.invalidateUserSettings(token);
      return { success: true };
    });
  }
}
