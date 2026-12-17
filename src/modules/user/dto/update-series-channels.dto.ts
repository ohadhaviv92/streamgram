import { ArrayMaxSize, ArrayUnique, IsArray, IsString, Matches } from "class-validator";
import { ApiProperty } from "@nestjs/swagger";

export class UpdateSeriesChannelsDto {
  @ApiProperty({
    description: "Canonical Telegram channel or chat IDs converted into Stremio series",
    type: [String],
    example: ["-1001981952129"],
  })
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^-?[1-9]\d{0,19}$/, { each: true })
  channelIds: string[];
}
