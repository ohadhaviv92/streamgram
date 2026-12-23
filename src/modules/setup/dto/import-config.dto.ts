import { NotificationSettingsDto, validateNotificationSettings } from "../../notifications/dto/notification-settings.dto";
import { plainToInstance, Type } from "class-transformer";
import { BadRequestException } from "@nestjs/common";
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  MaxLength,
  Max,
  Min,
  Validate,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  validateSync,
} from "class-validator";
import {
  CustomSeriesEntry,
  PersistedInstanceConfig,
  SupportedLanguage,
  UserEntry,
} from "../../user/instance-profile";

class ImportCustomSeriesDto implements CustomSeriesEntry {
  @IsString() @Matches(/^[A-Za-z0-9_-]{4,48}$/) id: string;
  @IsString() @Matches(/^-?[1-9]\d{0,19}$/) channelId: string;
  @IsString() @IsNotEmpty() @MaxLength(120) title: string;
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(80, { each: true })
  keywords: string[];
}

class ImportUserDto implements UserEntry {
  @IsOptional() @IsInt() @Min(0) @Max(8640000000000000) createdAt?: number;
  @IsString() @MaxLength(80) @IsOptional() name?: string;
  @IsString() @Matches(/^\d+$/) @IsOptional() telegramId?: string;
  @IsString() phone: string;
  @IsString() sessionString: string;
  @IsString() @Matches(/^[A-Za-z0-9_-]{8,128}$/) token: string;
  @IsIn(["en", "he", "ru", "ar", "es"]) @IsOptional() language?: SupportedLanguage;
  @IsArray() @IsInt({ each: true }) @IsOptional() selectedFolders?: number[];
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  selectedChannels?: string[];
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^-100[1-9]\d{0,16}$/, { each: true })
  @IsOptional()
  selectedLiveChannels?: string[];
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^-?[1-9]\d{0,19}$/, { each: true })
  @IsOptional()
  selectedSeriesChannels?: string[];
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ImportCustomSeriesDto)
  @IsOptional()
  customSeries?: CustomSeriesEntry[];
  @IsOptional()
  @IsBoolean()
  tagAssistantEnabled?: boolean;
}
@ValidatorConstraint({ name: "usersMap", async: false })
class UsersMap implements ValidatorConstraintInterface {
  validate(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const identities = new Set<string>();
    return Object.entries(value).every(([token, entry]) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        !/^[A-Za-z0-9_-]{8,128}$/.test(token) ||
        ["__proto__", "constructor", "prototype"].includes(token) ||
        entry.token !== token
      )
        return false;
      const user = plainToInstance(ImportUserDto, entry);
      if (
        validateSync(user, { whitelist: true, forbidNonWhitelisted: true })
          .length
      )
        return false;
      if (
        user.customSeries &&
        (new Set(user.customSeries.map((item) => item.id)).size !== user.customSeries.length ||
          user.customSeries.some(
            (item) => !item.title.trim() || item.keywords.some((kw) => !kw.trim()),
          ))
      )
        return false;
      const identity = user.telegramId || user.phone.replace(/\D/g, "");
      if (!identity || identities.has(identity)) return false;
      identities.add(identity);
      return true;
    });
  }
  defaultMessage(_args: ValidationArguments) {
    return "users must be a valid token-keyed account map with unique Telegram identities";
  }
}
export class ImportTelegramDto {
  @IsOptional() @IsInt() @Min(1) apiId?: number;
  @IsOptional() @IsString() apiHash?: string;
}
export class ImportTmdbDto {
  @IsOptional() @IsString() bearerToken?: string;
}
export class ImportConfigDto {
  @IsOptional() @ValidateNested() @Type(() => NotificationSettingsDto)
  notifications?: NotificationSettingsDto;
  @IsOptional()
  @IsUrl({
    require_tld: false,
    protocols: ["http", "https"],
    require_protocol: true,
  })
  publicUrl?: string;
  @IsOptional()
  @IsIn(["en", "he", "ru", "ar", "es"])
  preferredLanguage?: SupportedLanguage;
  @IsOptional()
  @ValidateNested()
  @Type(() => ImportTelegramDto)
  telegram?: ImportTelegramDto;
  @IsOptional()
  @ValidateNested()
  @Type(() => ImportTmdbDto)
  tmdb?: ImportTmdbDto;
  @IsOptional() @IsObject() @Validate(UsersMap) users?: Record<
    string,
    UserEntry
  >;
  // Backup metadata is accepted but never restores credentials, sessions, or invites for management.
  @IsOptional() @IsString() adminPasswordHash?: string;
  @IsOptional() @IsBoolean() adminProtection?: boolean;
  @IsOptional() @IsBoolean() managementInitialized?: boolean;
  @IsOptional() @IsArray() invitations?: PersistedInstanceConfig["invitations"];
}
export function validateBackup(incoming: unknown): PersistedInstanceConfig {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming))
    throw new BadRequestException("Invalid backup");
  const parsed = plainToInstance(ImportConfigDto, incoming);
  if (
    validateSync(parsed, { whitelist: true, forbidNonWhitelisted: true }).length
  )
    throw new BadRequestException(
      "Invalid backup configuration or account preferences",
    );
  return {
    notifications: parsed.notifications === undefined ? undefined : validateNotificationSettings(parsed.notifications),
    publicUrl: parsed.publicUrl,
    telegram: parsed.telegram,
    tmdb: parsed.tmdb,
    preferredLanguage: parsed.preferredLanguage,
    users: parsed.users ?? {},
  };
}
