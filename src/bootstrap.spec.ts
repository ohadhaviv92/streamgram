import { NestFactory } from "@nestjs/core";
import { startStreamGram } from "./bootstrap";
import { InstanceConfigService } from "./modules/user/instance-config.service";

jest.mock("./app.module", () => ({ AppModule: class {} }));
jest.mock("@nestjs/core", () => ({ NestFactory: { create: jest.fn() } }));
jest.mock("@nestjs/swagger", () => ({
  ...jest.requireActual("@nestjs/swagger"),
  DocumentBuilder: class {
    setTitle() { return this; }
    setDescription() { return this; }
    setVersion() { return this; }
    addTag() { return this; }
    build() { return {}; }
  },
  SwaggerModule: { createDocument: jest.fn(), setup: jest.fn() },
}));
jest.mock("./logger", () => ({ logger: { info: jest.fn(), error: jest.fn() } }));

describe("application lifecycle", () => {
  function application() {
    let embedded = false;
    const instance = { getConfig: () => ({ publicUrl: "" }), isEmbedded: () => embedded, configureEmbeddedMode: (value: boolean) => { embedded = value; } };
    return {
      enableShutdownHooks: jest.fn(),
      use: jest.fn(),
      useGlobalPipes: jest.fn(),
      get: jest.fn((type) => {
        if (type === InstanceConfigService) return instance;
        return { get: (_key: string, fallback: unknown) => fallback };
      }),
      listen: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(undefined),
    };
  }

  it.each([false, true])("sets signal ownership for embedded=%s", async (embedded) => {
    const app = application();
    (NestFactory.create as jest.Mock).mockResolvedValue(app);
    expect(await startStreamGram({ embedded })).toBe(app);
    expect(NestFactory.create).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ abortOnError: false }));
    expect(app.enableShutdownHooks).toHaveBeenCalledTimes(embedded ? 0 : 1);
    expect(app.close).not.toHaveBeenCalled();
  });

  it("closes partial startup and preserves the failure even if cleanup fails", async () => {
    const app = application();
    const failure = new Error("address in use");
    app.listen.mockRejectedValue(failure);
    app.close.mockRejectedValue(new Error("cleanup failed"));
    (NestFactory.create as jest.Mock).mockResolvedValue(app);
    await expect(startStreamGram({ embedded: true })).rejects.toBe(failure);
    expect(app.close).toHaveBeenCalledTimes(1);
  });
});
