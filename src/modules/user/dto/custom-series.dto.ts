import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

function normalizeKeywords(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return value;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function trimString(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

export class PreviewCustomSeriesDto {
  @ApiProperty({
    description: "Canonical Telegram channel or chat ID to scan",
    example: "-1001981952129",
  })
  @IsString()
  @Matches(/^-?[1-9]\d{0,19}$/)
  channelId: string;

  @ApiPropertyOptional({
    description: "Display name for the series (used to infer default season if omitted in episodes)",
    example: "הכבוד של אשרף",
  })
  @IsOptional()
  @Transform(({ value }) => trimString(value))
  @IsString()
  @MaxLength(120)
  title?: string;

  @ApiProperty({
    description: "One or more keywords to match against filenames and captions",
    type: [String],
    example: ["הכבוד של אשרף", "Eşref"],
  })
  @Transform(({ value }) => normalizeKeywords(value))
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(80, { each: true })
  keywords: string[];
}

export class SaveCustomSeriesDto {
  @ApiProperty({
    description: "Canonical Telegram channel or chat ID containing the series",
    example: "-1001981952129",
  })
  @IsString()
  @Matches(/^-?[1-9]\d{0,19}$/)
  channelId: string;

  @ApiProperty({
    description: "Display name shown in Stremio and used for TMDB poster lookup",
    example: "הכבוד של אשרף",
  })
  @Transform(({ value }) => trimString(value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  title: string;

  @ApiProperty({
    description: "One or more keywords to match against filenames and captions",
    type: [String],
    example: ["הכבוד של אשרף", "Eşref"],
  })
  @Transform(({ value }) => normalizeKeywords(value))
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(80, { each: true })
  keywords: string[];
}
