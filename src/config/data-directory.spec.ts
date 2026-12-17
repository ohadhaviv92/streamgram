import { ConfigService } from "@nestjs/config";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, relative } from "path";
import configuration from "./configuration";
import { InstanceConfigService } from "../modules/user/instance-config.service";

describe("DATA_DIR persistence", () => {
  const original = process.env.DATA_DIR;
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "streamgram-data-"));
  });

  afterEach(() => {
    if (original === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = original;
    rmSync(directory, { recursive: true, force: true });
  });

  it("keeps the existing default", () => {
    delete process.env.DATA_DIR;
    expect(configuration().storage.dataDir).toBe("data");
  });

  it.each(["absolute", "relative"])("persists and reloads sessions in a custom %s path", async (kind) => {
    const target = join(directory, "private");
    process.env.DATA_DIR = kind === "absolute" ? target : relative(process.cwd(), target);
    const load = () => new InstanceConfigService(new ConfigService(configuration()));
    const instance = load();
    await instance.update({ publicUrl: "http://localhost:8770" });
    const user = await instance.createOrUpdateUser("+11111", "test-session");
    const restarted = load();
    expect(existsSync(join(target, "config.json"))).toBe(true);
    expect(existsSync(join(directory, "config.json"))).toBe(false);
    expect(restarted.getUserByToken(user.token)?.sessionString).toBe("test-session");
    expect(restarted.getConfig().publicUrl).toBe("http://localhost:8770");
  });
});
