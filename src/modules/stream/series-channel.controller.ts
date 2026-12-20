import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import { Request } from "express";
import { InstanceProfileGuard } from "../../common/guards/instance-profile.guard";
import { PersonalGuard } from "../management/management.guards";
import { InstanceConfigService } from "../user/instance-config.service";
import { UpdateSeriesChannelsDto } from "../user/dto/update-series-channels.dto";
import {
  PreviewCustomSeriesDto,
  SaveCustomSeriesDto,
} from "../user/dto/custom-series.dto";
import { SeriesChannelService } from "./series-channel.service";

const CHANNEL_ID_PATTERN = /^-?[1-9]\d{0,19}$/;
const CUSTOM_SERIES_ID_PATTERN = /^[A-Za-z0-9_-]{4,48}$/;
const SERIES_KEY_PATTERN = /^(?:-?[1-9]\d{0,19}|cs_[A-Za-z0-9_-]{4,48})$/;

function resolveBaseUrl(
  instanceConfig: InstanceConfigService,
  configService: ConfigService,
  req: Request,
  userToken?: string,
): string {
  const configured =
    instanceConfig.getConfig().publicUrl ||
    configService.get<string>("server.publicUrl", "");
  const fallbackHost = req.get?.("host")
    ? `${req.protocol}://${req.get("host")}`
    : `http://localhost:${configService.get<number>("server.port", 3000)}`;
  const raw = configured || fallbackHost;
  const base = (/^https?:\/\//.test(raw) ? raw : `https://${raw}`).replace(/\/$/, "");
  return userToken ? `${base}/${userToken}` : base;
}

@ApiTags("Series Channels")
@UseGuards(InstanceProfileGuard)
@Controller(":userToken")
export class SeriesChannelController {
  constructor(
    private readonly seriesChannels: SeriesChannelService,
    private readonly instanceConfig: InstanceConfigService,
    private readonly configService: ConfigService,
  ) {}

  private base(req: Request): string {
    return resolveBaseUrl(this.instanceConfig, this.configService, req, req.user.token);
  }

  @Get("catalog/series/telegram_series.json")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Browse Telegram channels and custom series in Stremio" })
  @ApiResponse({ status: 200 })
  catalog(@Req() req: Request) {
    return this.seriesChannels.getCatalog(req.user, this.base(req));
  }

  @Get("catalog/series/telegram_series/search=:search.json")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Search selected Telegram series channels and custom series by title" })
  @ApiParam({ name: "search", required: true })
  @ApiResponse({ status: 200 })
  searchCatalog(@Req() req: Request, @Param("search") search: string) {
    return this.seriesChannels.getCatalog(req.user, this.base(req), search);
  }

  @Get("meta/series/tg_series_:seriesId.json")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Get parsed seasons and episodes for a Telegram series channel or custom series" })
  @ApiParam({ name: "seriesId", required: true })
  @ApiResponse({ status: 200 })
  meta(@Req() req: Request, @Param("seriesId") seriesId: string) {
    if (!SERIES_KEY_PATTERN.test(seriesId)) return { meta: null };
    return this.seriesChannels.getMeta(req.user, seriesId, this.base(req));
  }

  @Get("stream/series/tg_series_:idWithEpisode.json")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({ summary: "Get direct video streams for a Telegram series channel or custom series episode" })
  @ApiParam({ name: "idWithEpisode", required: true })
  @ApiResponse({ status: 200 })
  streams(@Req() req: Request, @Param("idWithEpisode") idWithEpisode: string) {
    let decoded = idWithEpisode;
    try {
      decoded = decodeURIComponent(idWithEpisode);
    } catch {
      return { streams: [] };
    }
    const parts = decoded.split(":");
    if (parts.length !== 3) return { streams: [] };
    const [seriesId, seasonStr, episodeStr] = parts;
    const season = Number(seasonStr);
    const episode = Number(episodeStr);
    if (
      !SERIES_KEY_PATTERN.test(seriesId) ||
      !Number.isInteger(season) ||
      season < 1 ||
      !Number.isInteger(episode) ||
      episode < 1
    ) {
      return { streams: [] };
    }
    return this.seriesChannels.getEpisodeStreams(
      req.user,
      seriesId,
      season,
      episode,
      this.base(req),
    );
  }
}

@ApiTags("Series Channels")
@UseGuards(PersonalGuard)
@Controller("series-channels")
export class SeriesChannelManagementController {
  constructor(
    private readonly seriesChannels: SeriesChannelService,
    private readonly instanceConfig: InstanceConfigService,
    private readonly configService: ConfigService,
  ) {}

  private base(req: Request): string {
    return resolveBaseUrl(this.instanceConfig, this.configService, req);
  }

  @Get("selected")
  @ApiOperation({ summary: "List saved catalog channels and series without browsing dialogs" })
  getSelectedCatalogs(@Req() req: Request) {
    return this.seriesChannels.getSelectedCatalogs(req.user);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "List Telegram channels, Series Channels selections, and custom series with scan status" })
  @ApiResponse({ status: 200 })
  getSeriesChannels(
    @Req() req: Request,
    @Query("offset") offsetRaw?: string,
    @Query("limit") limitRaw?: string,
    @Query("q") qRaw?: string,
  ) {
    const parsedOffset = Number(offsetRaw);
    const parsedLimit = Number(limitRaw);
    const offset = Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;
    const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(200, parsedLimit) : 50;
    const query = typeof qRaw === "string" ? qRaw.trim().slice(0, 120) : "";
    const paged = offsetRaw !== undefined || limitRaw !== undefined || query.length > 0;
    return this.seriesChannels.getDashboardChannels(req.user, this.base(req), {
      offset,
      limit,
      query,
      paged,
    });
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Save the account's selected Series Channels and scan new selections in the background" })
  @ApiResponse({ status: 200 })
  updateSeriesChannels(@Body() body: UpdateSeriesChannelsDto, @Req() req: Request) {
    return this.seriesChannels.updateSelectedChannels(req.user, body.channelIds, this.base(req));
  }

  @Post("custom/preview")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Preview keyword matches and parsed episodes for a custom series without saving" })
  @ApiResponse({ status: 200 })
  previewCustomSeries(@Body() body: PreviewCustomSeriesDto, @Req() req: Request) {
    return this.seriesChannels.previewCustomSeries(req.user, body);
  }

  @Post("custom")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Create a custom series extracted from a Telegram channel by keywords" })
  @ApiResponse({ status: 200 })
  createCustomSeries(@Body() body: SaveCustomSeriesDto, @Req() req: Request) {
    return this.seriesChannels.createCustomSeries(req.user, body);
  }

  @Put("custom/:id")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Update a custom series definition" })
  @ApiParam({ name: "id", required: true })
  @ApiResponse({ status: 200 })
  updateCustomSeries(
    @Param("id") id: string,
    @Body() body: SaveCustomSeriesDto,
    @Req() req: Request,
  ) {
    if (!CUSTOM_SERIES_ID_PATTERN.test(id)) {
      throw new BadRequestException("Invalid custom series ID");
    }
    return this.seriesChannels.updateCustomSeries(req.user, id, body);
  }

  @Delete("custom/:id")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Delete a custom series and its cached episode index" })
  @ApiParam({ name: "id", required: true })
  @ApiResponse({ status: 200 })
  deleteCustomSeries(@Param("id") id: string, @Req() req: Request) {
    if (!CUSTOM_SERIES_ID_PATTERN.test(id)) {
      throw new BadRequestException("Invalid custom series ID");
    }
    return this.seriesChannels.deleteCustomSeries(req.user, id);
  }

  @Post("custom/:id/rescan")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Force a full rescan of a saved custom series" })
  @ApiParam({ name: "id", required: true })
  @ApiResponse({ status: 200 })
  rescanCustomSeries(@Param("id") id: string, @Req() req: Request) {
    if (!CUSTOM_SERIES_ID_PATTERN.test(id)) {
      throw new BadRequestException("Invalid custom series ID");
    }
    return this.seriesChannels.rescanCustomSeries(req.user, id);
  }

  @Post(":channelId/rescan")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Force a full rescan of a selected Telegram series channel" })
  @ApiParam({ name: "channelId", required: true })
  @ApiResponse({ status: 200 })
  rescanSeriesChannel(@Param("channelId") channelId: string, @Req() req: Request) {
    if (!CHANNEL_ID_PATTERN.test(channelId)) {
      throw new BadRequestException("Invalid channel ID");
    }
    return this.seriesChannels.rescanChannel(req.user, channelId);
  }
}
