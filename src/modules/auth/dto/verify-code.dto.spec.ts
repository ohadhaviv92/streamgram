import { BadRequestException } from "@nestjs/common";
import { RequestValidationPipe } from "../../../common/pipes/request-validation.pipe";
import { VerifyCodeDto } from "./verify-code.dto";

describe("VerifyCodeDto", () => {
  const pipe = new RequestValidationPipe();
  const metadata = {
    type: "body" as const,
    metatype: VerifyCodeDto,
  };

  it.each([
    ["12345", "12345"],
    ["123456", "123456"],
    [" 654321 ", "654321"],
    ["12345678", "12345678"],
  ])(
    "accepts valid 5-to-8 digit code %j and normalizes to %j",
    async (input, expected) => {
      const result = (await pipe.transform(
        { phone: "+15551234567", code: input },
        metadata,
      )) as VerifyCodeDto;

      expect(result).toBeInstanceOf(VerifyCodeDto);
      expect(result.code).toBe(expected);
    },
  );

  it.each(["", "1234", "123456789", "12345a", "123 456"])(
    "rejects invalid code %j",
    async (input) => {
      await expect(
        pipe.transform({ phone: "+15551234567", code: input }, metadata),
      ).rejects.toThrow(BadRequestException);
    },
  );
});
