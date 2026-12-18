import { Module } from "@nestjs/common";
import { CacheModule } from "../cache/cache.module";
import { TelegramModule } from "../telegram/telegram.module";
import { SettingsBackupController } from "./settings-backup.controller";
import { SettingsBackupService } from "./settings-backup.service";

@Module({
  imports: [TelegramModule, CacheModule],
  controllers: [SettingsBackupController],
  providers: [SettingsBackupService],
})
export class SettingsBackupModule {}
