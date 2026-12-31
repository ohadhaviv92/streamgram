import { PlaybackPeer } from "../../modules/telegram/types";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class MediaSearchResultDto {
  @ApiProperty({
    description: "Complete Telegram peer used to build the playback URL",
    oneOf: [
      { type: "object", required: ["kind", "id"], properties: { kind: { type: "string", enum: ["chat"] }, id: { type: "string" } } },
      { type: "object", required: ["kind", "id", "accessHash"], properties: { kind: { type: "string", enum: ["channel", "user"] }, id: { type: "string" }, accessHash: { type: "string" } } },
    ],
  })
  peer: PlaybackPeer;

  @ApiProperty()
  chatId: string;

  @ApiProperty()
  messageId: number;

  @ApiPropertyOptional()
  fileName: string | null;

  @ApiProperty()
  fileSize: number;

  @ApiPropertyOptional()
  mimeType: string | null;

  @ApiPropertyOptional()
  caption?: string | null;

  @ApiPropertyOptional()
  hasSubtitles?: boolean;

  @ApiPropertyOptional()
  isDubbed?: boolean;

  @ApiPropertyOptional()
  season?: number;

  @ApiPropertyOptional()
  episode?: number;

  @ApiPropertyOptional()
  score?: number;
}

export class SearchResponseDto {
  @ApiProperty()
  imdb_id: string;

  @ApiProperty()
  title: string;

  @ApiPropertyOptional({ nullable: true })
  localized_title?: string | null;

  @ApiProperty({ enum: ["movie", "series"] })
  type: "movie" | "series";

  @ApiPropertyOptional({ nullable: true })
  year?: number | null;

  @ApiPropertyOptional({ nullable: true })
  seasons?: number | null;

  @ApiPropertyOptional({ nullable: true })
  episodes?: number | null;

  @ApiPropertyOptional()
  season?: number;

  @ApiPropertyOptional()
  episode?: number;

  @ApiProperty({ type: [MediaSearchResultDto] })
  results: MediaSearchResultDto[];

  @ApiPropertyOptional()
  error?: string;
}

export class StreamDto {
  @ApiPropertyOptional()
  name?: string;

  @ApiProperty()
  url: string;

  @ApiPropertyOptional()
  title?: string;

  @ApiPropertyOptional()
  behaviorHints?: {
    bingeGroup?: string;
    notWebReady?: boolean;
    filename?: string;
    videoSize?: number;
  };
}

export class StreamsResponseDto {
  @ApiProperty({ type: [StreamDto] })
  streams: StreamDto[];
}

export class TelegramLibraryItemDto {
  @ApiProperty({ description: "Signed account-scoped Telegram file ID" })
  id: string;

  @ApiProperty({ enum: ["movie"] })
  type: string;

  @ApiProperty({ description: "First nonempty caption line, or the filename" })
  name: string;

  @ApiProperty()
  description: string;

  @ApiProperty({ description: "Private URL that fetches the thumbnail on demand" })
  poster: string;

  @ApiProperty({ enum: ["landscape"] })
  posterShape: string;
}

export class TelegramLibraryCatalogDto {
  @ApiProperty({ type: [TelegramLibraryItemDto], description: "Up to 100 matching video messages" })
  metas: TelegramLibraryItemDto[];
}

export class TelegramLibraryMetaDto {
  @ApiProperty({ type: TelegramLibraryItemDto, nullable: true })
  meta: TelegramLibraryItemDto | null;
}

export class ManifestResponseDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  version: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  description: string;

  @ApiProperty()
  logo: string;

  @ApiProperty({ type: [String] })
  resources: string[];

  @ApiProperty({ type: [String] })
  types: string[];

  @ApiProperty({ type: [String] })
  catalogs: any[];

  @ApiProperty({ type: [String] })
  idPrefixes: string[];

  @ApiProperty()
  behaviorHints: {
    adult: boolean;
    p2p: boolean;
    configurable: boolean;
    configurationRequired: boolean;
  };

  @ApiProperty({ required: false })
  config?: Array<{
    key: string;
    type: string;
    title?: string;
    default?: string;
    required?: boolean;
  }>;
}

export class HealthResponseDto {
  @ApiProperty()
  status: string;

  @ApiProperty()
  telegram_connected: boolean;

  @ApiPropertyOptional()
  active_clients?: number;
}

export class CacheStatsResponseDto {
  @ApiProperty()
  keys: number;

  @ApiProperty()
  hits: number;

  @ApiProperty()
  misses: number;

  @ApiProperty()
  ksize: number;

  @ApiProperty()
  vsize: number;
}
