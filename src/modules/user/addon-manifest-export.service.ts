import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import * as fs from "fs";
import * as path from "path";
import { logger } from "../../logger";
import { InstanceConfigService } from "./instance-config.service";

export interface AddonManifestSnapshot {
  version: 1;
  status: "ready" | "no-account" | "selection-required" | "account-unavailable";
  manifestUrl: string | null;
}

@Injectable()
export class AddonManifestExportService implements OnModuleInit, OnModuleDestroy {
  private output?: string;
  private readonly onChange = () => {
    try {
      this.refresh();
    } catch {
      // A committed config change must not fail because a local export failed.
      // Remove the previous URL rather than knowingly leave stale credentials.
      try { if (this.output) fs.rmSync(this.output, { force: true }); } catch { /* Report below. */ }
      logger.error("Unable to update private addon export; check output permissions");
    }
  };

  constructor(
    private readonly settings: ConfigService,
    private readonly instance: InstanceConfigService,
  ) {}

  onModuleInit(): void {
    const file = this.settings.get<string>("integration.addonExportFile", "");
    if (!file) return;
    const output = path.resolve(file);
    const data = path.resolve(this.settings.get<string>("storage.dataDir", "data"));
    if ([path.join(data, "config.json"), path.join(data, "config.json.tmp")].includes(output)) {
      throw new Error("Addon export must not overwrite instance configuration");
    }
    // Compare canonical parent paths as well, so a symlinked data directory is safe.
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    const canonical = path.join(fs.realpathSync(path.dirname(output)), path.basename(output));
    const config = path.join(fs.realpathSync(data), "config.json");
    if (canonical === config || canonical === `${config}.tmp`) {
      throw new Error("Addon export must not overwrite instance configuration");
    }
    this.output = output;
    this.refresh();
    this.instance.events.on("configChanged", this.onChange);
  }

  onModuleDestroy(): void {
    this.instance.events.off("configChanged", this.onChange);
    if (this.output) fs.rmSync(this.output, { force: true });
  }

  baseUrl(): string {
    let base = this.instance.getConfig().publicUrl || `http://localhost:${this.settings.get<number>("server.port", 3000)}`;
    if (!base.startsWith("http://") && !base.startsWith("https://")) base = `https://${base}`;
    return base.replace(/\/+$/, "");
  }

  snapshot(): AddonManifestSnapshot {
    const connected = Object.values(this.instance.getUsers()).filter((user) => user.sessionString && user.token);
    const selected = this.settings.get<string>("integration.addonAccountToken", "");
    const user = selected ? connected.find((account) => account.token === selected)
      : connected.length === 1 ? connected[0] : undefined;
    const status = user ? "ready" : selected ? "account-unavailable"
      : connected.length > 1 ? "selection-required" : "no-account";
    const base = this.baseUrl();
    const manifestUrl = user ? `${base}/${encodeURIComponent(user.token)}/manifest.json` : null;
    return { version: 1, status, manifestUrl };
  }

  private refresh(): void {
    if (!this.output) return;
    const snapshot = this.snapshot();
    const temporary = fs.mkdtempSync(path.join(path.dirname(this.output), ".streamgram-addon-"));
    try {
      const file = path.join(temporary, "export.json");
      fs.writeFileSync(file, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      fs.renameSync(file, this.output);
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}
