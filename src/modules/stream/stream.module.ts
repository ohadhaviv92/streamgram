import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { StreamController } from "./stream.controller";
import { TagInstructionsController } from "./tag-instructions.controller";
import { TagInstructionsService } from "./tag-instructions.service";
import { StreamHandlerService } from "./stream-handler.service";
import { TelegramModule } from "../telegram/telegram.module";
import { TmdbModule } from "../tmdb/tmdb.module";
import { WikidataModule } from "../wikidata/wikidata.module";
import { UserModule } from "../user/user.module";
import { InstanceProfileGuard } from "../../common/guards/instance-profile.guard";
import { LiveController } from "./live.controller";
import { LiveService } from "./live.service";
import {
  SeriesChannelController,
  SeriesChannelManagementController,
} from "./series-channel.controller";
import {
  createSeriesChannelIndexRepository,
  SeriesChannelIndexRepository,
} from "./series-channel-index.repository";
import { SeriesChannelService } from "./series-channel.service";

@Module({
  imports: [
    ConfigModule,
    TelegramModule,
    TmdbModule,
    WikidataModule,
    UserModule,
  ],
  controllers: [
    LiveController,
    SeriesChannelController,
    SeriesChannelManagementController,
    StreamController,
    TagInstructionsController,
  ],
  providers: [
    StreamHandlerService,
    TagInstructionsService,
    InstanceProfileGuard,
    LiveService,
    {
      provide: SeriesChannelIndexRepository,
      inject: [ConfigService],
      useFactory: createSeriesChannelIndexRepository,
    },
    SeriesChannelService,
  ],
  exports: [StreamHandlerService],
})
export class StreamModule {}
