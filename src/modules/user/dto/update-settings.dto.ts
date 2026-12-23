import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from "class-validator";
import { SupportedLanguage } from "../instance-profile";
export class UpdateSettingsDto {
  @IsOptional()
  @IsIn(["en", "he", "ru", "ar", "es"])
  language?: SupportedLanguage | null;

  @IsOptional()
  @IsBoolean()
  tagAssistantEnabled?: boolean;
}
export class UpdateNameDto {
  @IsString() @MaxLength(80) name: string;
}
