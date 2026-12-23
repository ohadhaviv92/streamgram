import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Request } from "express";
import { ApiOperation, ApiResponse } from "@nestjs/swagger";
import { CacheService } from "../cache/cache.service";
import {
  matchesChannelSearchQuery,
  TelegramNestService,
} from "../telegram/telegram.service";
import { ChannelInfo } from "../telegram/types";
import { AddonManifestExportService } from "./addon-manifest-export.service";
import { InstanceConfigService } from "./instance-config.service";
import { UserService } from "./user.service";
import { UpdateChannelsDto } from "./dto/update-channels.dto";
import { UpdateLiveChannelsDto } from "./dto/update-live-channels.dto";
import { UpdateFoldersDto } from "./dto/update-folders.dto";
import { UpdateSettingsDto } from "./dto/update-settings.dto";
import { ChannelsResponseDto } from "./dto/channels-response.dto";
import { FoldersResponseDto } from "./dto/folders-response.dto";
import { SettingsResponseDto } from "./dto/settings-response.dto";
import { UserSettingsResponseDto } from "./dto/user-settings-response.dto";
import { AdminGuard, PersonalGuard } from "../management/management.guards";
import { ManagementService } from "../management/management.service";
import { UpdateNameDto } from "./dto/update-settings.dto";
import { logger } from "../../logger";

@UseGuards(PersonalGuard)
@Controller()
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly configService: ConfigService,
    private readonly telegramService: TelegramNestService,
    private readonly cache: CacheService,
    private readonly instanceConfig: InstanceConfigService,
    private readonly management: ManagementService,
    private readonly addon: AddonManifestExportService,
  ) {}

  @Get("settings")
  @HttpCode(HttpStatus.OK)
  async getSettings(@Req() request: Request): Promise<UserSettingsResponseDto> {
    const profile = request.user;
    const baseUrl = this.getBaseUrl(request);
    const telegramConnected =
      await this.telegramService.checkTelegramConnection(
        profile.token,
        profile.session_string,
      );

    return {
      success: true,
      canEditName: this.management.isAuthenticated(request),
      ...(this.management.isAuthenticated(request)
        ? { name: this.instanceConfig.getUserByToken(profile.token)?.name ?? "" }
        : {}),
      language: profile.language,
      instanceLanguage: this.instanceConfig.getConfig().preferredLanguage,
      personalLanguage:
        this.instanceConfig.getUserByToken(profile.token)?.language ?? null,
      tagAssistantEnabled: profile.tag_assistant_enabled !== false,
      tmdbToken: null,
      manifestUrl: `${baseUrl}/${profile.token}/manifest.json`,
      telegramConnected,
      catalogUrl: `${baseUrl}/${profile.token}/catalog/series/telegram_folders.json`,
      channelsCatalogUrl: `${baseUrl}/${profile.token}/catalog/movie/telegram_channels.json`,
    };
  }

  @Get("telegram-status")
  @HttpCode(HttpStatus.OK)
  async checkTelegramStatus(
    @Req() request: Request,
  ): Promise<{ success: boolean; isConnected: boolean }> {
    const profile = request.user;
    const isConnected = await this.telegramService.checkTelegramConnection(
      profile.token,
      profile.session_string,
    );
    return { success: true, isConnected };
  }

  @Put("settings")
  @HttpCode(HttpStatus.OK)
  async updateSettings(
    @Body() body: UpdateSettingsDto,
    @Req() request: Request,
  ): Promise<SettingsResponseDto> {
    const profile = request.user;
    await this.userService.updateSettings(profile.token, body);
    const baseUrl = this.getBaseUrl(request);

    return {
      success: true,
      message: "Settings updated successfully",
      manifestUrl: `${baseUrl}/${profile.token}/manifest.json`,
      catalogUrl: `${baseUrl}/${profile.token}/catalog/series/telegram_folders.json`,
      channelsCatalogUrl: `${baseUrl}/${profile.token}/catalog/movie/telegram_channels.json`,
    };
  }

  @Put("name")
  @UseGuards(AdminGuard)
  @HttpCode(HttpStatus.OK)
  async updateName(
    @Body() body: UpdateNameDto,
    @Req() request: Request,
  ): Promise<{ success: boolean }> {
    const profile = request.user;
    if (profile) {
      await this.userService.updateName(profile.token, body.name);
    }
    return { success: true };
  }

  @Get("folders")
  @HttpCode(HttpStatus.OK)
  async getFolders(@Req() request: Request): Promise<FoldersResponseDto> {
    const profile = request.user;
    try {
      const allFolders = await this.telegramService.getUserFolders(
        profile.token,
        profile.session_string,
      );
      const selectedIds = await this.userService.getSelectedFolders(
        profile.token,
      );
      const baseUrl = this.getBaseUrl(request);

      return {
        success: true,
        folders: allFolders.map((folder) => ({
          id: folder.id,
          title: folder.title,
          channelCount: folder.channelIds.length,
          isSelected: selectedIds.includes(folder.id),
        })),
        catalogUrl: `${baseUrl}/${profile.token}/catalog/series/telegram_folders.json`,
      };
    } catch (error) {
      logger.error(
        { error: (error as Error).message },
        "Failed to get folders",
      );
      return { success: false, folders: [] };
    }
  }

  @Post("folders")
  @HttpCode(HttpStatus.OK)
  async updateFolders(
    @Body() body: UpdateFoldersDto,
    @Req() request: Request,
  ): Promise<SettingsResponseDto> {
    const profile = request.user;
    try {
      await this.userService.updateSelectedFolders(
        profile.token,
        body.folderIds,
      );
      await this.cache.invalidateUserFolders(profile.token);
      return {
        success: true,
        message: "Folders updated successfully",
        catalogUrl: `${this.getBaseUrl(request)}/${profile.token}/catalog/series/telegram_folders.json`,
      };
    } catch (error) {
      logger.error(
        { error: (error as Error).message },
        "Failed to update folders",
      );
      return { success: false, message: "Failed to update folders" };
    }
  }

  private parseChannelQuery(offsetRaw?: string, limitRaw?: string, qRaw?: string) {
    const parsedOffset = Number(offsetRaw);
    const parsedLimit = Number(limitRaw);
    const offset = Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
    const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(200, parsedLimit) : 50;
    const query = typeof qRaw === "string" ? qRaw.trim().slice(0, 120) : "";
    const paged = offsetRaw !== undefined || limitRaw !== undefined || query.length > 0;
    return { offset, limit, query, paged };
  }

  private async loadChannelSlice(
    token: string,
    sessionString: string,
    params: { offset: number; limit: number; query: string; paged: boolean },
    filter?: (channel: ChannelInfo) => boolean,
  ): Promise<{ channels: ChannelInfo[]; hasMore: boolean; nextOffset: number }> {
    const filterFn = filter ?? (() => true);
    if (typeof this.telegramService.getUserChannelsPage === "function") {
      const page = await this.telegramService.getUserChannelsPage(token, sessionString, {
        offset: params.offset,
        limit: params.limit,
        query: params.query,
        filter: filterFn,
        loadAll: !params.paged,
      });
      return {
        channels: page.channels,
        hasMore: page.hasMore,
        nextOffset: params.offset + page.channels.length,
      };
    }
    const all = (await this.telegramService.getUserChannels(token, sessionString)).filter(
      (ch) => filterFn(ch) && (!params.query || matchesChannelSearchQuery(ch, params.query)),
    );
    const slice = params.paged ? all.slice(params.offset, params.offset + params.limit) : all;
    return {
      channels: slice,
      hasMore: params.paged && all.length > params.offset + params.limit,
      nextOffset: params.offset + slice.length,
    };
  }

  @Get("channels")
  @HttpCode(HttpStatus.OK)
  async getChannels(
    @Req() request: Request,
    @Query("offset") offsetRaw?: string,
    @Query("limit") limitRaw?: string,
    @Query("q") qRaw?: string,
  ): Promise<ChannelsResponseDto> {
    const profile = request.user;
    const params = this.parseChannelQuery(offsetRaw, limitRaw, qRaw);
    try {
      const selectedIds = await this.userService.getSelectedChannels(
        profile.token,
      );
      const page = await this.loadChannelSlice(
        profile.token,
        profile.session_string,
        params,
      );
      const list: ChannelInfo[] = [...page.channels];
      if (params.offset === 0 && !params.query) {
        const missingSelected = selectedIds.filter(
          (id) => !list.some((ch) => ch.id === id),
        );
        if (missingSelected.length) {
          const resolved = await Promise.all(
            missingSelected.map(async (id) => {
              const info =
                typeof this.telegramService.getChannelById === "function"
                  ? await this.telegramService.getChannelById(
                      profile.token,
                      profile.session_string,
                      id,
                    )
                  : null;
              return info || { id, title: `Channel ${id}` };
            }),
          );
          list.unshift(...resolved);
        }
      }
      const baseUrl = this.getBaseUrl(request);

      return {
        success: true,
        channels: list.map((channel) => ({
          id: channel.id,
          title: channel.title,
          username: channel.username,
          memberCount: channel.memberCount,
          isSelected: selectedIds.includes(channel.id),
        })),
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
        selectedIds,
        catalogUrl: `${baseUrl}/${profile.token}/catalog/movie/telegram_channels.json`,
      };
    } catch (error) {
      logger.error(
        { error: (error as Error).message },
        "Failed to get channels",
      );
      return { success: false, channels: [] };
    }
  }

  @Post("channels")
  @HttpCode(HttpStatus.OK)
  async updateChannels(
    @Body() body: UpdateChannelsDto,
    @Req() request: Request,
  ): Promise<SettingsResponseDto> {
    const profile = request.user;
    try {
      await this.userService.updateSelectedChannels(
        profile.token,
        body.channelIds,
      );
      await this.cache.invalidateUserFolders(profile.token);
      return {
        success: true,
        message: "Channels updated successfully",
        channelsCatalogUrl: `${this.getBaseUrl(request)}/${profile.token}/catalog/movie/telegram_channels.json`,
      };
    } catch (error) {
      logger.error(
        { error: (error as Error).message },
        "Failed to update channels",
      );
      return { success: false, message: "Failed to update channels" };
    }
  }

  @Get("live-channels")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "List Telegram channels and this account's independent Live TV selections" })
  @ApiResponse({ status: 200, type: ChannelsResponseDto })
  async getLiveChannels(
    @Req() request: Request,
    @Query("offset") offsetRaw?: string,
    @Query("limit") limitRaw?: string,
    @Query("q") qRaw?: string,
  ): Promise<ChannelsResponseDto> {
    const profile = request.user;
    const params = this.parseChannelQuery(offsetRaw, limitRaw, qRaw);
    const selected = this.instanceConfig.getUserByToken(profile.token)?.selectedLiveChannels ?? [];
    const page = await this.loadChannelSlice(
      profile.token,
      profile.session_string,
      params,
      (channel) => /^-100[1-9]\d*$/.test(channel.id),
    );
    const available: ChannelInfo[] = [...page.channels];
    if (params.offset === 0 && !params.query) {
      // Retain inaccessible/offline or older selections so they stay visible and deselectable.
      for (const id of selected) {
        if (!available.some((channel) => channel.id === id)) {
          const info =
            typeof this.telegramService.getChannelById === "function"
              ? await this.telegramService.getChannelById(
                  profile.token,
                  profile.session_string,
                  id,
                )
              : null;
          available.unshift(info || { id, title: `Channel ${id}` });
        }
      }
    }
    return {
      success: true,
      channels: available.map((channel) => ({ ...channel, isSelected: selected.includes(channel.id) })),
      hasMore: page.hasMore,
      nextOffset: page.nextOffset,
      selectedIds: selected,
      catalogUrl: `${this.getBaseUrl(request)}/${profile.token}/catalog/tv/telegram_live.json`,
    };
  }

  @Post("live-channels")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Save the account's selected Live TV channels" })
  @ApiResponse({ status: 200, type: SettingsResponseDto })
  async updateLiveChannels(@Body() body: UpdateLiveChannelsDto, @Req() request: Request): Promise<SettingsResponseDto> {
    const profile = request.user;
    const previous = this.instanceConfig.getUserByToken(profile.token)?.selectedLiveChannels ?? [];
    const newlyAdded = body.channelIds.filter((id) => !previous.includes(id));
    if (newlyAdded.length) {
      if (typeof this.telegramService.hasUserChannelAccess === "function") {
        const checks = await Promise.all(
          newlyAdded.map((id) =>
            this.telegramService.hasUserChannelAccess(
              profile.token,
              profile.session_string,
              id,
            ),
          ),
        );
        if (checks.some((allowed) => !allowed)) {
          throw new BadRequestException("Select channels available to this Telegram account");
        }
      } else {
        const available = await this.telegramService.getUserChannels(profile.token, profile.session_string);
        if (newlyAdded.some((id) => !available.some((channel) => channel.id === id))) {
          throw new BadRequestException("Select channels available to this Telegram account");
        }
      }
    }
    await this.instanceConfig.updateUserSelections(profile.token, { selectedLiveChannels: body.channelIds });
    return { success: true, message: "Live TV channels saved", catalogUrl: `${this.getBaseUrl(request)}/${profile.token}/catalog/tv/telegram_live.json` };
  }

  private getBaseUrl(request: Request): string {
    if (this.instanceConfig.isEmbedded()) return this.addon.baseUrl();
    const configured =
      this.instanceConfig.getConfig().publicUrl ||
      this.configService.get<string>("server.publicUrl", "");
    const host = configured || `${request.protocol}://${request.get("host")}`;
    return host.replace(/\/$/, "");
  }
}
