import { ConfigService } from "@nestjs/config";
import fs from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { AddonManifestExportService } from "./addon-manifest-export.service";
import { InstanceConfigService } from "./instance-config.service";

describe("local addon export", () => {
  let directory: string;
  let output: string;
  let settings: ConfigService;
  let instance: InstanceConfigService;
  let exporter: AddonManifestExportService;
  const read = () => JSON.parse(fs.readFileSync(output, "utf8"));

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(tmpdir(), "sg-addon-export-"));
    output = path.join(directory, "private", "addon.json");
    settings = new ConfigService({
      storage: { dataDir: path.join(directory, "data") },
      integration: { addonExportFile: output },
      server: { port: 8770, publicUrl: "http://127.0.0.1:8770" },
    });
    instance = new InstanceConfigService(settings);
    exporter = new AddonManifestExportService(settings, instance);
  });

  afterEach(() => {
    exporter.onModuleDestroy();
    delete process.env["integration.addonExportFile"];
    delete process.env["integration.addonAccountToken"];
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("is disabled by default", () => {
    settings.set("integration.addonExportFile", "");
    exporter.onModuleInit();
    expect(fs.existsSync(output)).toBe(false);
    expect(instance.events.listenerCount("configChanged")).toBe(0);
  });

  it("tracks connection, URL changes, and deletion without exporting other credentials", async () => {
    exporter.onModuleInit();
    expect(read()).toEqual({ version: 1, status: "no-account", manifestUrl: null });
    const user = await instance.createOrUpdateUser("+11111", "secret-session");
    expect(read()).toEqual({ version: 1, status: "ready", manifestUrl: `http://127.0.0.1:8770/${user.token}/manifest.json` });
    await instance.update({ publicUrl: "https://example.com/prefix/" });
    expect(read().manifestUrl).toBe(`https://example.com/prefix/${user.token}/manifest.json`);
    expect(fs.readFileSync(output, "utf8")).not.toContain("secret-session");
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    instance.deleteUser(user.token);
    expect(read()).toEqual({ version: 1, status: "no-account", manifestUrl: null });
  });

  it("requires selection for multiple accounts and never falls back after selection disappears", async () => {
    const first = await instance.createOrUpdateUser("+11111", "session-one");
    const second = await instance.createOrUpdateUser("+22222", "session-two");
    exporter.onModuleInit();
    expect(read().status).toBe("selection-required");
    expect(read().manifestUrl).toBeNull();
    settings.set("integration.addonAccountToken", second.token);
    await instance.update({ publicUrl: "http://localhost:8770" });
    expect(read().manifestUrl).toContain(`/${second.token}/manifest.json`);
    instance.deleteUser(second.token);
    expect(instance.getUserByToken(first.token)).not.toBeNull();
    expect(read()).toEqual({ version: 1, status: "account-unavailable", manifestUrl: null });
  });

  it("refreshes after session replacement and backup restore", async () => {
    const user = await instance.createOrUpdateUser("+11111", "old-session");
    exporter.onModuleInit();
    await instance.createOrUpdateUser("+11111", "new-session");
    expect(read().manifestUrl).toContain(user.token);
    await instance.importRaw({ users: {} });
    expect(read().status).toBe("no-account");
    expect(read().manifestUrl).toBeNull();
  });

  it("removes the export and listener on shutdown", async () => {
    exporter.onModuleInit();
    exporter.onModuleDestroy();
    expect(fs.existsSync(output)).toBe(false);
    expect(instance.events.listenerCount("configChanged")).toBe(0);
    await instance.createOrUpdateUser("+11111", "session");
    expect(fs.existsSync(output)).toBe(false);
  });

  it("rejects an output path that would overwrite config.json", () => {
    const configPath = path.join(directory, "data", "config.json");
    fs.writeFileSync(configPath, "{}");
    settings.set("integration.addonExportFile", configPath);
    expect(() => exporter.onModuleInit()).toThrow("must not overwrite");
    expect(fs.readFileSync(configPath, "utf8")).toBe("{}");
  });

  it("invalidates stale output on write failure without rejecting committed configuration", async () => {
    exporter.onModuleInit();
    const write = jest.spyOn(fs, "writeFileSync");
    const original = write.getMockImplementation();
    if (!original) throw new Error("Missing original file writer");
    write.mockImplementation((file, ...args) => {
      if (String(file).endsWith("export.json")) throw new Error("disk full");
      return original(file, ...args);
    });
    try {
      await expect(instance.createOrUpdateUser("+11111", "session")).resolves.toBeDefined();
      expect(fs.existsSync(output)).toBe(false);
    } finally {
      write.mockRestore();
    }
  });
});
