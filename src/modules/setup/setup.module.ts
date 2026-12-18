import { ConfigurationChecksService } from "./configuration-checks.service";
import { Module } from "@nestjs/common";
import { EmbeddedController } from "./embedded.controller";
import { SetupController } from "./setup.controller";
import { InstanceConfigModule } from "../user/instance-config.module";
import { TelegramModule } from "../telegram/telegram.module";

@Module({
  imports: [InstanceConfigModule, TelegramModule],
  controllers: [SetupController, EmbeddedController],
  providers: [ConfigurationChecksService],
})
export class SetupModule {}
