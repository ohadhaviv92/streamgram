import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Request } from "express";
import { PersonalGuard } from "../management/management.guards";
import { RestoreSettingsBackupDto, SettingsBackupResponseDto } from "./dto/settings-backup.dto";
import { SettingsBackupService } from "./settings-backup.service";

@ApiTags("Settings backup")
@UseGuards(PersonalGuard)
@Controller("settings/backup")
export class SettingsBackupController {
  constructor(private readonly backups: SettingsBackupService) {}

  @Get()
  @ApiOperation({ summary: "Find this account's settings backup in Telegram Saved Messages" })
  @ApiResponse({ status: 200, type: SettingsBackupResponseDto })
  discover(@Req() request: Request) {
    return this.backups.discover(request.user.token);
  }

  @Post() @HttpCode(200)
  @ApiOperation({ summary: "Manually save persisted account preferences to Telegram Saved Messages" })
  @ApiResponse({ status: 200, type: SettingsBackupResponseDto })
  save(@Req() request: Request) {
    return this.backups.save(request.user.token);
  }

  @Post("restore") @HttpCode(200)
  @ApiOperation({ summary: "Replace account preferences with the previewed Telegram backup" })
  restore(@Body() body: RestoreSettingsBackupDto, @Req() request: Request) {
    return this.backups.restore(request.user.token, body);
  }
}
