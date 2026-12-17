import "reflect-metadata";
import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { NestFactory } from "@nestjs/core";
import { RequestValidationPipe } from "./common/pipes/request-validation.pipe";
import { SwaggerModule, DocumentBuilder } from "@nestjs/swagger";
import { securityHeaders } from "./common/middleware/security-headers";
import { AppModule } from "./app.module";
import { logger } from "./logger";
import { InstanceConfigService } from "./modules/user/instance-config.service";

export async function startStreamGram(options: { embedded?: boolean } = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    abortOnError: false,
    cors: {
      origin: "*",
      credentials: false,
    },
    logger: ["error", "warn", "log"],
  });
  try {
    // Embedded hosts own process signals and close the returned application.
    if (!options.embedded) app.enableShutdownHooks();
    app.use(securityHeaders);

    // Enable validation globally
    app.useGlobalPipes(new RequestValidationPipe());

    // Setup Swagger
    const config = new DocumentBuilder()
      .setTitle("StreamGram API")
      .setDescription("Search and stream movies/series directly from Telegram")
      .setVersion("1.0.0")
      .addTag("Stream", "Stream operations for movies and series")
      .addTag("Health & Cache", "Health checks and cache management")
      .addTag("Channels", "Telegram channel management")
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup("api", app, document);

    const configService = app.get(ConfigService);
    const host = configService.get<string>("server.host", "0.0.0.0");
    const port = configService.get<number>("server.port", 3000);

    await app.listen(port, host);

    const dashboardUrl = (
      app.get(InstanceConfigService).getConfig().publicUrl ||
      `http://localhost:${port}`
    ).replace(/\/+$/, "");

    logger.info(
      {
        port,
        host,
        dashboard: `${dashboardUrl}/`,
        swagger: `http://${host === "0.0.0.0" ? "localhost" : host}:${port}/api`,
      },
      "NestJS server started",
    );
    return app;
  } catch (error) {
    try {
      await app.close();
    } catch (cleanupError) {
      logger.error({ err: cleanupError }, "Failed to close application after startup failure");
    }
    throw error;
  }
}

