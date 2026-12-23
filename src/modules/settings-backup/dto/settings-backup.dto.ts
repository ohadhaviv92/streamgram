import { BadRequestException } from "@nestjs/common";
import { ApiProperty } from "@nestjs/swagger";
import { plainToInstance, Type } from "class-transformer";
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsIn, IsInt,
  IsISO8601, IsNotEmpty, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min,
  ValidateIf, ValidateNested, validateSync,
} from "class-validator";
import { SupportedLanguage, CustomSeriesEntry } from "../../user/instance-profile";

export const BACKUP_MARKER = "StreamGramSettingsBackup";
export const BACKUP_FILENAME = "streamgram-settings.json";
export const MAX_BACKUP_BYTES = 1024 * 1024;

class BackupCustomSeriesDto implements CustomSeriesEntry {
  @IsString() @Matches(/^[A-Za-z0-9_-]{4,48}$/) id: string;
  @IsString() @Matches(/^-?[1-9]\d{0,19}$/) channelId: string;
  @IsString() @IsNotEmpty() @MaxLength(120) title: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10)
  @IsString({ each: true }) @IsNotEmpty({ each: true }) @MaxLength(80, { each: true })
  keywords: string[];
}

export class BackupPreferencesDto {
  @ValidateIf((_object, value) => value !== null)
  @IsIn(["en", "he", "ru", "ar", "es"])
  language: SupportedLanguage | null;
  @IsOptional()
  @IsBoolean()
  tagAssistantEnabled?: boolean;
  @IsArray() @IsInt({ each: true }) selectedFolders: number[];
  @IsArray() @IsString({ each: true }) selectedChannels: string[];
  @IsArray() @ArrayMaxSize(100) @ArrayUnique()
  @IsString({ each: true }) @Matches(/^-100[1-9]\d{0,16}$/, { each: true })
  selectedLiveChannels: string[];
  @IsArray() @ArrayMaxSize(100) @ArrayUnique()
  @IsString({ each: true }) @Matches(/^-?[1-9]\d{0,19}$/, { each: true })
  selectedSeriesChannels: string[];
  @IsArray() @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => BackupCustomSeriesDto)
  customSeries: BackupCustomSeriesDto[];
}

export class SettingsBackupDto {
  @IsIn([1]) version: 1;
  @IsISO8601({ strict: true }) createdAt: string;
  @IsString() @Matches(/^[1-9]\d*$/) telegramId: string;
  @IsObject() @ValidateNested() @Type(() => BackupPreferencesDto)
  settings: BackupPreferencesDto;
}

export class RestoreSettingsBackupDto {
  @ApiProperty() @IsInt() @Min(1) @Max(2147483647) messageId: number;
  @ApiProperty() @IsString() @Matches(/^[a-f0-9]{64}$/) contentHash: string;
}

export type BackupStatus = "available" | "missing" | "invalid" | "unsupported" | "oversized" | "identity-mismatch";
export class SettingsBackupResponseDto {
  @ApiProperty() success: true;
  @ApiProperty({ enum: ["available", "missing", "invalid", "unsupported", "oversized", "identity-mismatch"] }) status: BackupStatus;
  @ApiProperty() available: boolean;
  @ApiProperty({ required: false }) messageId?: number;
  @ApiProperty({ required: false }) contentHash?: string;
  @ApiProperty({ required: false }) createdAt?: string;
  @ApiProperty({ required: false, nullable: true, enum: ["en", "he", "ru", "ar", "es"], description: "Saved search language; null uses the instance default" })
  language?: SupportedLanguage | null;
  @ApiProperty({ required: false }) counts?: Record<string, number>;
}

export function validateSettingsBackup(value: unknown): SettingsBackupDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("Invalid settings backup");
  const parsed = plainToInstance(SettingsBackupDto, value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
      validateSync(parsed, { whitelist: true, forbidNonWhitelisted: true }).length ||
      new Set(parsed.settings.customSeries.map((item) => item.id)).size !== parsed.settings.customSeries.length ||
      parsed.settings.customSeries.some((item) => !item.title.trim() || item.keywords.some((word) => !word.trim()))) {
    throw new BadRequestException("Invalid settings backup");
  }
  return parsed;
}
