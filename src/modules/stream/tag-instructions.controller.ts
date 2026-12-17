import { Controller, Get, Param, ParseIntPipe, Req, Res } from "@nestjs/common";
import { Request, Response } from "express";
import { TagInstructionsService } from "./tag-instructions.service";

/** Public instruction media contains no account data and never sends Telegram messages. */
@Controller("assets/tag-assistant/hls")
export class TagInstructionsController {
  constructor(private readonly instructions: TagInstructionsService) {}

  @Get(":language/:sequence.ts")
  getSegment(
    @Param("language") language: string,
    @Param("sequence", ParseIntPipe) sequence: number,
    @Req() req: Request,
    @Res() res: Response,
  ): void {
    const segment = this.instructions.getSegment(language, sequence);
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Accept-Ranges", "bytes");
    const range = req.range(segment.length);
    if (range === -1 || range === -2) {
      res.setHeader("Content-Range", `bytes */${segment.length}`);
      res.status(416).end();
      return;
    }
    if (range && range.type === "bytes" && range.length === 1) {
      const { start, end } = range[0];
      res.setHeader("Content-Range", `bytes ${start}-${end}/${segment.length}`);
      res.status(206).send(segment.subarray(start, end + 1));
      return;
    }
    res.send(segment);
  }
}
