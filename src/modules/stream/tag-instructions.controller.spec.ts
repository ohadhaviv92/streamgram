import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { AddressInfo } from "net";
import { TagInstructionsController } from "./tag-instructions.controller";
import { TagInstructionsService } from "./tag-instructions.service";

describe("Instruction media HTTP responses", () => {
  let app: INestApplication;
  let baseUrl: string;
  const instructions = new TagInstructionsService();

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TagInstructionsController],
      providers: [{ provide: TagInstructionsService, useValue: instructions }],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix("prefix");
    await app.listen(0, "127.0.0.1");
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}/prefix/assets/tag-assistant/hls`;
  });

  afterAll(async () => { await app.close(); });

  it.each([0, 900, 1799])("serves segment %i under a deployment prefix without an account token", async (sequence) => {
    const response = await fetch(`${baseUrl}/en/${sequence}.ts`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/mp2t");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(instructions.getSegment("en", sequence));
  });

  it("serves a requested byte range from the generated segment", async () => {
    const response = await fetch(`${baseUrl}/he/1799.ts`, { headers: { Range: "bytes=0-187" } });
    const segment = instructions.getSegment("he", 1799);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes 0-187/${segment.length}`);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(segment.subarray(0, 188));
  });

  it("rejects an unsatisfiable byte range", async () => {
    const response = await fetch(`${baseUrl}/en/0.ts`, { headers: { Range: "bytes=999999999-" } });
    expect(response.status).toBe(416);
    expect(response.headers.get("content-range")).toBe(`bytes */${instructions.getSegment("en", 0).length}`);
    expect(await response.text()).toBe("");
  });

  it.each(["fr/0.ts", "en/1800.ts", "en/-1.ts"])("rejects an unavailable segment %s", async (path) => {
    const response = await fetch(`${baseUrl}/${path}`);
    expect(response.status).toBe(404);
    await response.arrayBuffer();
  });
});
