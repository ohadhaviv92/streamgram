import "reflect-metadata";
import "dotenv/config";
import { startStreamGram } from "./bootstrap";
import { logger } from "./logger";

const embedded = process.env.STREAMGRAM_EMBEDDED === "1";

/** Await this in embedded hosts; call app.close() when the host stops StreamGram. */
export const startup = startStreamGram({ embedded });

// Handle failures even for legacy hosts that import main.js without awaiting startup.
// The exported promise still rejects, so modern hosts can observe the original error.
void startup.catch((error) => {
  logger.error({ err: error }, "Failed to start server");
  if (!embedded) process.exit(1);
});
