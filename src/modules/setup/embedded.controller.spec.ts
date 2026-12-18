import configuration from "../../config/configuration";
import { ConfigService } from "@nestjs/config";
import { Request } from "express";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ManagementService } from "../management/management.service";
import { AddonManifestExportService } from "../user/addon-manifest-export.service";
import { InstanceConfigService } from "../user/instance-config.service";
import { EmbeddedController } from "./embedded.controller";

const request = (peer: string) => ({ headers: {}, socket: { remoteAddress: peer }, get: () => undefined }) as unknown as Request;

describe("embedded credentials and manifest discovery", () => {
  let directory: string;
  let settings: ConfigService;
  let instance: InstanceConfigService;
  let controller: EmbeddedController;
  let addon: AddonManifestExportService;
  const environmentKeys = ["TELEGRAM_API_ID", "TELEGRAM_API_HASH", "TMDB_BEARER_TOKEN", "PUBLIC_URL", "server.embedded", "integration.embeddedShowEnvCredentials", "tmdb.bearerToken", "integration.addonAccountToken", "STREAMGRAM_EMBEDDED_SHOW_ENV_CREDENTIALS"];
  let environment: Record<string, string | undefined>;
  beforeEach(() => {
    environment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
    environmentKeys.forEach((key) => delete process.env[key]);
    directory = mkdtempSync(join(tmpdir(), "streamgram-embedded-"));
    settings = new ConfigService({ storage: { dataDir: directory }, server: { embedded: true, port: 8770 }, telegram: { apiId: 12345, apiHash: "env-hash" }, tmdb: { bearerToken: "env-tmdb" } });
    instance = new InstanceConfigService(settings);
    addon = new AddonManifestExportService(settings, instance);
    controller = new EmbeddedController(instance, new ManagementService(instance), addon);
  });
  afterEach(() => {
    for (const key of environmentKeys) {
      if (environment[key] === undefined) delete process.env[key]; else process.env[key] = environment[key];
    }
    rmSync(directory, { recursive: true, force: true });
  });
  it.each([undefined, "", "0", "true", "1"])("only enables environment credential visibility for flag=1 (%s)", (flag) => {
    if (flag === undefined) delete process.env.STREAMGRAM_EMBEDDED_SHOW_ENV_CREDENTIALS;
    else process.env.STREAMGRAM_EMBEDDED_SHOW_ENV_CREDENTIALS = flag;
    expect(configuration().integration.embeddedShowEnvCredentials).toBe(flag === "1");
  });
  it("hides environment fields by default and permits explicit opt-in or standalone visibility", () => {
    expect(instance.credentialVisibility()).toEqual({ apiId: false, apiHash: false, tmdbBearerToken: false });
    settings.set("integration.embeddedShowEnvCredentials", true);
    delete process.env["integration.embeddedShowEnvCredentials"];
    expect(Object.values(instance.credentialVisibility())).toEqual([true, true, true]);
    settings.set("integration.embeddedShowEnvCredentials", false);
    delete process.env["integration.embeddedShowEnvCredentials"];
    instance.configureEmbeddedMode(false);
    expect(Object.values(instance.credentialVisibility())).toEqual([true, true, true]);
  });
  it("preserves saved-over-env precedence and shows missing or saved fields independently", async () => {
    await instance.update({ apiHash: "saved-hash" });
    settings.set("tmdb.bearerToken", "");
    expect(instance.credentialVisibility()).toEqual({ apiId: false, apiHash: true, tmdbBearerToken: true });
    expect(instance.getConfig().telegram.apiHash).toBe("saved-hash");
    process.env.TELEGRAM_API_ID = "7890";
    expect(instance.getConfig().telegram.apiId).toBe(7890);
    expect(instance.credentialVisibility().apiId).toBe(false);
  });
  it("does not require PUBLIC_URL for embedded completion and retains credentials on unrelated saves", async () => {
    await instance.initialize({ adminProtection: false });
    await instance.createOrUpdateUser("+11111", "session-one");
    expect(instance.isSetupComplete()).toBe(true);
    expect(instance.getMissingFields()).toEqual([]);
    await instance.update({ preferredLanguage: "he" });
    expect(instance.getConfig().telegram.apiHash).toBe("env-hash");
    instance.configureEmbeddedMode(false);
    expect(instance.isSetupComplete()).toBe(false);
    expect(instance.getMissingFields()).toContain("publicUrl");
  });
  it("shares file-export selection, supports URL prefixes, and never picks an arbitrary account", async () => {
    expect(controller.discover(request("::1"))).toEqual({ version: 1, status: "no-account", manifestUrl: null });
    const first = await instance.createOrUpdateUser("+11111", "session-one");
    expect(controller.discover(request("127.0.0.1"))).toEqual(addon.snapshot());
    expect(addon.snapshot().manifestUrl).toBe(`http://localhost:8770/${first.token}/manifest.json`);
    const second = await instance.createOrUpdateUser("+22222", "session-two");
    expect(addon.snapshot().status).toBe("selection-required");
    settings.set("integration.addonAccountToken", second.token);
    await instance.update({ publicUrl: "https://example.test/prefix/" });
    expect(controller.discover(request("::ffff:127.0.0.1")).manifestUrl).toBe(`https://example.test/prefix/${second.token}/manifest.json`);
    instance.deleteUser(second.token);
    expect(addon.snapshot()).toEqual({ version: 1, status: "account-unavailable", manifestUrl: null });
  });
  it("requires authentication for protected LAN discovery but trusts native loopback", async () => {
    await instance.initialize({ adminProtection: true, adminPassword: "long-password" });
    expect(() => controller.discover(request("192.168.1.20"))).toThrow("Admin login required");
    expect(controller.discover(request("127.0.0.1")).status).toBe("no-account");
  });
  it("keeps discovery unavailable in standalone mode", () => {
    instance.configureEmbeddedMode(false);
    expect(() => controller.discover(request("::1"))).toThrow();
  });
});
