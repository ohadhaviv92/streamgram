import { Controller, Get, Header, NotFoundException, Req } from "@nestjs/common";
import { ApiOperation, ApiProperty, ApiResponse } from "@nestjs/swagger";
import { Request } from "express";
import { isLoopback } from "../../common/middleware/embedded-access";
import { ManagementService } from "../management/management.service";
import { AddonManifestExportService } from "../user/addon-manifest-export.service";
import { InstanceConfigService } from "../user/instance-config.service";

class EmbeddedAddonResponseDto {
  @ApiProperty({ example: 1 }) version: number;
  @ApiProperty({ enum: ["ready", "no-account", "selection-required", "account-unavailable"] }) status: string;
  @ApiProperty({ nullable: true, example: "http://localhost:3000/private-token/manifest.json" }) manifestUrl: string | null;
}

@Controller("embedded")
export class EmbeddedController {
  constructor(
    private readonly instance: InstanceConfigService,
    private readonly management: ManagementService,
    private readonly addon: AddonManifestExportService,
  ) {}

  @Get("addon")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Discover the embedded host's private addon URL" })
  @ApiResponse({ status: 200, type: EmbeddedAddonResponseDto })
  discover(@Req() request: Request): EmbeddedAddonResponseDto {
    if (!this.instance.isEmbedded()) throw new NotFoundException();
    if (!isLoopback(request.socket.remoteAddress || "")) this.management.requireAdmin(request);
    return this.addon.snapshot();
  }
}
