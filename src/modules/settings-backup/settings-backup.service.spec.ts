import { ConfigService } from "@nestjs/config";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Api, TelegramClient } from "teleproto";
import { StringSession } from "teleproto/sessions";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { RPCError } from "teleproto/errors";
import { logger } from "../../logger";
import bigInt from "big-integer";
import { CustomFile } from "teleproto/client/methods/uploads";
import { CacheService } from "../cache/cache.service";
import { TelegramClientManager } from "../telegram/telegram-client.manager";
import { InstanceConfigService } from "../user/instance-config.service";
import { SettingsBackupService } from "./settings-backup.service";
import { BACKUP_FILENAME, BACKUP_MARKER, MAX_BACKUP_BYTES, validateSettingsBackup } from "./dto/settings-backup.dto";

const preferences = {
  language: "he", selectedFolders: [2], selectedChannels: ["123"],
  selectedLiveChannels: ["-100123"], selectedSeriesChannels: ["-100456"],
  customSeries: [{ id: "abcd1234", channelId: "-100456", title: "Series", keywords: ["Show", "סדרה"] }],
};
const payload = () => ({ version: 1, createdAt: "2026-12-18T10:00:00.000Z", telegramId: "1", settings: structuredClone(preferences) });

function message(id: number, size: number, caption = BACKUP_MARKER, filename = BACKUP_FILENAME) {
  return new Api.Message({ id, peerId: new Api.PeerUser({ userId: bigInt(1) }), date: 1, message: caption,
    media: new Api.MessageMediaDocument({ document: new Api.Document({
      id: bigInt(id), accessHash: bigInt(1), fileReference: Buffer.alloc(0), date: 1,
      mimeType: "application/json", size: bigInt(size), dcId: 1,
      attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
    }) }),
  });
}

describe("Telegram settings backups", () => {
  let directory: string, config: InstanceConfigService, token: string, other: string, service: SettingsBackupService;
  let messages: Api.Message[], bytes: Map<number, Buffer>;
  const release = jest.fn();
  const cache = { invalidateUserSettings: jest.fn(async (_token: string) => undefined) };
  const client = {
    getMe: jest.fn(), getMessages: jest.fn(), sendFile: jest.fn(), editMessage: jest.fn(),
    downloadMedia: jest.fn(), iterDownload: jest.fn(),
  };
  const clients = { getOrInitializeClient: jest.fn(), retainClient: jest.fn(() => release) };

  function add(id: number, data: unknown = payload(), caption = BACKUP_MARKER, filename = BACKUP_FILENAME) {
    const content = Buffer.from(typeof data === "string" ? data : JSON.stringify(data));
    bytes.set(id, content);
    const entry = message(id, content.length, caption, filename);
    messages.push(entry);
    return entry;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    directory = mkdtempSync(join(tmpdir(), "streamgram-settings-backup-"));
    config = new InstanceConfigService({ get: (key: string, fallback: unknown) => key === "storage.dataDir" ? directory : fallback } as ConfigService);
    token = config.completeAuthentication({ kind: "admin", id: "admin" }, "+11111", "1", "private-session", "Admin name").token;
    other = config.completeAuthentication({ kind: "admin", id: "admin" }, "+22222", "2", "other-session").token;
    messages = []; bytes = new Map();
    client.getMe.mockReset().mockResolvedValue(new Api.User({ id: bigInt(1), phone: "11111" }));
    client.getMessages.mockReset().mockImplementation(async (peer: unknown, options: { ids?: number; offsetId?: number; limit?: number }) => {
      expect(peer).toBeInstanceOf(Api.InputPeerSelf);
      if (options.ids) return messages.filter((item) => item.id === options.ids);
      return messages.filter((item) => !options.offsetId || item.id < options.offsetId).sort((a, b) => b.id - a.id).slice(0, options.limit);
    });
    client.downloadMedia.mockReset().mockImplementation(async (entry: Api.Message) => bytes.get(entry.id) ?? Buffer.alloc(0));
    client.iterDownload.mockReset();
    client.sendFile.mockReset().mockImplementation(async (peer: unknown, options: { file: CustomFile; caption: string }) => {
      expect(peer).toBeInstanceOf(Api.InputPeerSelf);
      const id = Math.max(0, ...messages.map((item) => item.id)) + 1;
      return add(id, options.file.buffer?.toString(), options.caption);
    });
    client.editMessage.mockReset().mockImplementation(async (peer: unknown, options: { message: number; file: CustomFile; text: string }) => {
      expect(peer).toBeInstanceOf(Api.InputPeerSelf);
      messages = messages.filter((item) => item.id !== options.message);
      return add(options.message, options.file.buffer?.toString(), options.text);
    });
    clients.getOrInitializeClient.mockResolvedValue(client);
    service = new SettingsBackupService(clients as unknown as TelegramClientManager, config, cache as unknown as CacheService);
  });
  afterEach(() => { jest.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

  it("creates and replaces one document, excluding every credential and instance field", async () => {
    config.updatePersonal(token, { language: "he" });
    await config.updateUserSelections(token, validateSettingsBackup(payload()).settings);
    const saved = await service.save(token);
    expect(saved).toMatchObject({ available: true, language: "he", counts: { customSeries: 1 } });
    const content = JSON.parse(bytes.get(saved.messageId as number)?.toString() ?? "null");
    expect(content).toEqual({ version: 1, createdAt: expect.any(String), telegramId: "1", settings: preferences });
    for (const secret of [token, other, "private-session", "other-session", "Admin name", "+11111", "sessionString", "session_string", "apiHash", "bearerToken"]) {
      expect(JSON.stringify(content)).not.toContain(secret);
    }
    config.updatePersonal(token, { language: null });
    const updated = await service.save(token);
    expect(updated.language).toBeNull();
    expect(updated.messageId).toBe(saved.messageId);
    expect(messages).toHaveLength(1);
    expect(client.sendFile).toHaveBeenCalledTimes(1);
    expect(client.editMessage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(bytes.get(updated.messageId as number)?.toString() ?? "null").settings.language).toBeNull();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("discovers the newest matching document and leaves unrelated messages untouched", async () => {
    add(1); add(9); add(10, payload(), "Unrelated caption"); add(11, payload(), BACKUP_MARKER, "other.json");
    config.updatePersonal(token, { language: "es" });
    expect(await service.discover(token)).toMatchObject({ messageId: 9, available: true, language: "he", contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await service.save(token);
    expect(messages.map((item) => item.id).sort((a, b) => a - b)).toEqual([1, 9, 10, 11]);
  });

  it("continues searching past a full page of unrelated search matches", async () => {
    add(1);
    for (let id = 2; id <= 101; id++) add(id, payload(), "Other caption containing StreamGramSettingsBackup");
    expect(await service.discover(token)).toMatchObject({ available: true, messageId: 1 });
    expect(client.getMessages).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["invalid", "{bad json"],
    ["invalid", { ...payload(), sessionString: "injected" }],
    ["invalid", { ...payload(), settings: { ...preferences, language: "zz" } }],
    ["invalid", { ...payload(), settings: { ...preferences, customSeries: [...preferences.customSeries, ...preferences.customSeries] } }],
    ["unsupported", { ...payload(), version: 2 }],
    ["identity-mismatch", { ...payload(), telegramId: "2" }],
  ])("reports %s on the latest file without falling back", async (status, data) => {
    add(1); add(2, data);
    expect(await service.discover(token)).toMatchObject({ messageId: 2, available: false, status });
  });

  it("rejects oversized metadata before downloading and bounds actual downloaded bytes", async () => {
    messages.push(message(1, MAX_BACKUP_BYTES + 1));
    expect(await service.discover(token)).toMatchObject({ status: "oversized" });
    expect(client.downloadMedia).not.toHaveBeenCalled();
    messages = [message(2, 1)]; bytes.set(2, Buffer.alloc(MAX_BACKUP_BYTES + 1));
    expect(await service.discover(token)).toMatchObject({ status: "oversized" });
  });

  it.each([0, -1])("rejects invalid %i-byte metadata without starting an unbounded download", async (size) => {
    messages.push(message(1, size));
    expect(await service.discover(token)).toMatchObject({ status: "invalid" });
    expect(client.downloadMedia).not.toHaveBeenCalled();
  });

  it.each([512, 128 * 1024, MAX_BACKUP_BYTES])("downloads a %i-byte backup using the real SDK without requesting past EOF", async (size) => {
    const json = Buffer.from(JSON.stringify(payload()));
    add(1, Buffer.concat([json, Buffer.alloc(size - json.length, 0x20)]).toString());
    const sdk = new TelegramClient(new StringSession(""), 1, "test", { autoReconnect: false, baseLogger: new Logger(LogLevel.NONE) });
    const offsets: number[] = [];
    // Keep the real transfer scheduler and downloader; replace only transport I/O.
    jest.spyOn(sdk._files, "acquireDownload").mockResolvedValue(() => undefined);
    jest.spyOn(sdk._files, "run").mockImplementation(async (_kind, _dcId, build) => {
      const request = build();
      if (!(request instanceof Api.upload.GetFile)) throw new Error("Unexpected RPC");
      const offset = request.offset.toJSNumber();
      offsets.push(offset);
      if (offset >= size) throw new Error("Requested a part beyond the end of the document");
      return new Api.upload.File({ type: new Api.storage.FileUnknown(), mtime: 0,
        bytes: bytes.get(1)?.subarray(offset, offset + request.limit) ?? Buffer.alloc(0),
      }) as never;
    });
    client.downloadMedia.mockImplementation((entry, options) => sdk.downloadMedia(entry, options));
    client.iterDownload.mockImplementation((entry, options) => sdk.iterDownload(entry, options));
    try {
      expect(await service.discover(token)).toMatchObject({ available: true, messageId: 1 });
      expect(offsets.length).toBeGreaterThan(0);
      expect(offsets.every((offset) => offset < size)).toBe(true);
      expect(client.downloadMedia).toHaveBeenCalledWith(expect.any(Api.Message), { requestTimeout: 15_000 });
    } finally {
      await sdk.destroy();
    }
  });

  it("reports missing and recreates a deleted backup, including deletion during edit", async () => {
    expect(await service.discover(token)).toMatchObject({ status: "missing", available: false });
    await service.save(token);
    messages = [];
    await service.save(token);
    client.editMessage.mockRejectedValueOnce({ errorMessage: "MESSAGE_ID_INVALID" });
    const result = await service.save(token);
    expect(result.available).toBe(true);
    expect(client.sendFile).toHaveBeenCalledTimes(3);
  });

  it("replaces preferences atomically, clears empty selections and preserves identities and other accounts", async () => {
    const backup = { ...payload(), settings: { ...payload().settings, language: null } };
    backup.settings.selectedChannels = []; backup.settings.selectedFolders = [];
    add(1, backup);
    await config.updateUserSelections(token, { selectedChannels: ["old"], selectedFolders: [8] });
    const before = config.getUserByToken(token);
    const otherBefore = config.getUserByToken(other);
    const changed = jest.fn(); const restored = jest.fn();
    config.events.on("configChanged", changed); config.events.on("settingsRestored", restored);
    const preview = await service.discover(token);
    await service.restore(token, { messageId: preview.messageId as number, contentHash: preview.contentHash as string });
    const entry = config.getUserByToken(token);
    expect(entry).toMatchObject({ ...before, ...backup.settings, language: undefined });
    expect(config.getUserByToken(other)).toEqual(otherBefore);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(restored).toHaveBeenCalledWith(token);
    expect(cache.invalidateUserSettings).toHaveBeenCalledWith(token);
    expect(JSON.parse(readFileSync(join(directory, "config.json"), "utf8")).users[token].selectedChannels).toEqual([]);
  });

  it.each(["edited", "deleted", "unrelated"])("rejects a %s backup after preview without applying any settings", async (change) => {
    add(1);
    const preview = await service.discover(token);
    const before = config.exportRaw();
    if (change === "edited") bytes.set(1, Buffer.from(JSON.stringify({ ...payload(), createdAt: "2026-12-19T10:00:00Z" })));
    if (change === "deleted") messages = [];
    if (change === "unrelated") messages = [message(1, 1, "Other")];
    await expect(service.restore(token, { messageId: 1, contentHash: preview.contentHash as string })).rejects.toThrow("changed");
    expect(config.exportRaw()).toBe(before);
    expect(cache.invalidateUserSettings).not.toHaveBeenCalled();
  });

  it("rolls back preferences when the configuration write fails", async () => {
    add(1); const preview = await service.discover(token); const before = config.exportRaw();
    jest.spyOn(config as unknown as { writePersistedConfig(): void }, "writePersistedConfig").mockImplementation(() => { throw new Error("disk full"); });
    await expect(service.restore(token, { messageId: 1, contentHash: preview.contentHash as string })).rejects.toThrow();
    expect(config.exportRaw()).toBe(before);
    expect(cache.invalidateUserSettings).not.toHaveBeenCalled();
  });

  it.each(["delete", "replace"])("aborts when the account changes during Telegram I/O: %s", async (change) => {
    add(1);
    client.getMessages.mockImplementationOnce(async () => {
      if (change === "delete") config.deleteUser(token);
      else config.completeAuthentication({ kind: "user", id: token }, "+11111", "1", "replacement-session");
      return messages;
    });
    await expect(service.discover(token)).rejects.toThrow("changed");
    expect(client.downloadMedia).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it("serializes simultaneous saves so they create only one document", async () => {
    const results = await Promise.all([service.save(token), service.save(token), service.save(token)]);
    expect(new Set(results.map((item) => item.messageId)).size).toBe(1);
    expect(client.sendFile).toHaveBeenCalledTimes(1);
    expect(client.editMessage).toHaveBeenCalledTimes(2);
  });

  it("sanitizes Telegram failures, releases the client and allows retry", async () => {
    client.getMessages.mockRejectedValueOnce(new Error("private-session secret payload"));
    await expect(service.discover(token)).rejects.toThrow("Telegram settings backup unavailable");
    expect(release).toHaveBeenCalledTimes(1);
    expect(await service.discover(token)).toMatchObject({ status: "missing" });
  });

  it("also sanitizes connection initialization failures and permits another attempt", async () => {
    clients.getOrInitializeClient.mockRejectedValueOnce(new Error("private-session connection failure"));
    await expect(service.discover(token)).rejects.toThrow("Telegram settings backup unavailable");
    expect(release).not.toHaveBeenCalled();
    expect(await service.discover(token)).toMatchObject({ status: "missing" });
  });

  it.each(["connect", "identity", "search", "download"] as const)("identifies the %s failure without disclosing tokens or error details", async (stage) => {
    add(1);
    const error = new Error(`private-session ${token} raw Telegram payload`);
    if (stage === "connect") clients.getOrInitializeClient.mockRejectedValueOnce(error);
    if (stage === "identity") client.getMe.mockRejectedValueOnce(error);
    if (stage === "search") client.getMessages.mockRejectedValueOnce(error);
    if (stage === "download") client.downloadMedia.mockImplementationOnce(() => { throw error; });
    await expect(service.discover(token)).rejects.toMatchObject({ response: {
      statusCode: 503, operation: "discover", stage, code: "BACKUP_OPERATION_ERROR",
    } });
    expect(logger.warn).toHaveBeenCalledWith({ operation: "discover", stage, code: "BACKUP_OPERATION_ERROR" }, "Telegram settings backup failed");
    const diagnostic = JSON.stringify((logger.warn as jest.Mock).mock.calls);
    expect(diagnostic).not.toContain("private-session");
    expect(diagnostic).not.toContain(token);
    expect(diagnostic).not.toContain("payload");
  });

  it("classifies Telegram file-reference errors without logging the underlying request", async () => {
    add(1);
    client.downloadMedia.mockImplementationOnce(() => {
      throw new RPCError("FILE_REFERENCE_EXPIRED", new Api.messages.GetMessages({ id: [] }), 400);
    });
    await expect(service.discover(token)).rejects.toMatchObject({ response: {
      stage: "download", code: "FILE_REFERENCE_ERROR",
    } });
    expect(logger.warn).toHaveBeenCalledWith({ operation: "discover", stage: "download", code: "FILE_REFERENCE_ERROR", rpcCode: 400 }, "Telegram settings backup failed");
  });

  it("requires the Telegram session identity to match the local account", async () => {
    client.getMe.mockResolvedValueOnce(new Api.User({ id: bigInt(2), phone: "22222" }));
    await expect(service.discover(token)).rejects.toThrow("identity mismatch");
    expect(client.getMessages).not.toHaveBeenCalled();
  });

  it("does not accept backup-shaped documents from other conversations", async () => {
    const entry = add(1);
    entry.peerId = new Api.PeerUser({ userId: bigInt(2) });
    expect(await service.discover(token)).toMatchObject({ status: "missing" });
    await expect(service.restore(token, { messageId: 1, contentHash: "a".repeat(64) })).rejects.toThrow("changed");
    expect(client.downloadMedia).not.toHaveBeenCalled();
  });

  it("handles the SDK's missing-message placeholder as a restore conflict", async () => {
    client.getMessages.mockResolvedValueOnce([undefined]);
    await expect(service.restore(token, { messageId: 1, contentHash: "a".repeat(64) })).rejects.toThrow("changed");
  });

  it("rechecks the session after downloading before applying a restore", async () => {
    add(1);
    const preview = await service.discover(token);
    client.downloadMedia.mockImplementationOnce(async () => {
      config.completeAuthentication({ kind: "user", id: token }, "+11111", "1", "replaced-session");
      return bytes.get(1);
    });
    await expect(service.restore(token, { messageId: 1, contentHash: preview.contentHash as string })).rejects.toThrow("changed");
    expect(config.getUserByToken(token)?.language).toBeUndefined();
    expect(cache.invalidateUserSettings).not.toHaveBeenCalled();
  });

  it.each([null, [], 1, { ...payload(), settings: null }, { ...payload(), settings: { ...preferences, language: undefined } }])("rejects malformed required fields", (data) => {
    expect(() => validateSettingsBackup(data)).toThrow();
  });

  it("saves and restores tagAssistantEnabled while keeping default backups clean", async () => {
    config.updatePersonal(token, { tagAssistantEnabled: false });
    const savedDisabled = await service.save(token);
    expect(savedDisabled.status).toBe("available");

    config.updatePersonal(token, { tagAssistantEnabled: true });
    expect(config.getProfile(token).tag_assistant_enabled).toBe(true);

    await service.restore(token, {
      messageId: savedDisabled.messageId as number,
      contentHash: savedDisabled.contentHash as string,
    });
    expect(config.getProfile(token).tag_assistant_enabled).toBe(false);
  });
});
