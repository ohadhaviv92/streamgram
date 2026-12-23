import {
  IsString,
  IsNotEmpty,
  Matches,
  Length,
  IsOptional,
} from "class-validator";
import { Transform } from "class-transformer";
import { SendCodeDto } from "./send-code.dto";

export class VerifyCodeDto extends SendCodeDto {
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" ? value.trim() : value,
  )
  @Length(5, 8, { message: "Code must be between 5 and 8 digits" })
  @Matches(/^\d{5,8}$/, { message: "Code must contain only digits" })
  code: string;

  @IsOptional()
  @IsString()
  password?: string;

  @IsOptional()
  @IsString()
  attemptId?: string;
}
