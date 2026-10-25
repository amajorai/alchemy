import { join } from "node:path";

import { REPO_ROOT } from "../stack/config";

/**
 * Fixed addresses of the one-command dev stack (M17). They match the apps'
 * `.env.example` files (API 3000, web 3001), so a contributor can also run
 * the apps by hand against the same database.
 */
export const DEV_API_PORT = 3000;
export const DEV_WEB_PORT = 3001;
export const DEV_MAIL_SINK_PORT = 3999;

export const DEV_API_URL = `http://localhost:${DEV_API_PORT}`;
export const DEV_WEB_URL = `http://localhost:${DEV_WEB_PORT}`;
export const DEV_MAIL_SINK_URL = `http://127.0.0.1:${DEV_MAIL_SINK_PORT}`;

/** Git-ignored state of the dev stack: database, game data, logs, seed credentials. */
export const DEV_DIR = join(REPO_ROOT, ".dev");
export const DEV_MONGO_DIR = join(DEV_DIR, "mongo");
export const DEV_DATA_DIR = join(DEV_DIR, "data");
export const DEV_LOG_DIR = join(DEV_DIR, "logs");
export const DEV_CREDENTIALS_PATH = join(DEV_DIR, "seed-credentials.json");
export const DEV_DATABASE = "alchemy-dev";

/** Seeded accounts (fixed, so `bun run seed` is idempotent). */
export const DEV_ADMIN_EMAIL = "dev@alchemy.localhost";
export const DEV_MEMBER_EMAIL = "member@alchemy.localhost";
export const DEV_WAITLIST_EMAIL = "waitlist@alchemy.localhost";

/** Apps whose `.env.example` `bun run setup` copies to `.env`. */
export const DEV_APPS = ["apps/server", "apps/web", "apps/native"] as const;
