import { SettingsBackupModule } from "./modules/settings-backup/settings-backup.module";
import { NotificationsModule } from "./modules/notifications/notifications.module";
import { ManagementModule } from "./modules/management/management.module";
import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ServeStaticModule } from "@nestjs/serve-static";
import { join } from "path";
import { StreamModule } from "./modules/stream/stream.module";
import { HealthModule } from "./modules/health/health.module";
import { CacheModule } from "./modules/cache/cache.module";
import { TmdbModule } from "./modules/tmdb/tmdb.module";
import { UserModule } from "./modules/user/user.module";
import { AuthModule } from "./modules/auth/auth.module";
import configuration from "./config/configuration";
import { InstanceConfigModule } from "./modules/user/instance-config.module";
import { SetupModule } from "./modules/setup/setup.module";
import { DashboardController } from "./dashboard.controller";

@Module({
  controllers: [DashboardController],
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
    }),
    ServeStaticModule.forRoot({
      rootPath: join(__dirname, "..", "public"),
      renderPath: "/",
      serveStaticOptions: {
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(".m3u8")) {
            res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
          } else if (filePath.endsWith(".ts")) {
            res.setHeader("Content-Type", "video/mp2t");
          }
        },
      },
    }),
    InstanceConfigModule,
    CacheModule,
    TmdbModule,
    StreamModule,
    HealthModule,
    UserModule,
    AuthModule,
    SetupModule,
    ManagementModule,
    NotificationsModule,
    SettingsBackupModule,
  ],
})
export class AppModule {}
