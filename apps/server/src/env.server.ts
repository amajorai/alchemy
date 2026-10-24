import "varlock/auto-load";

import { ENV as GENERATED_ENV } from "./env";

/** Validated env (varlock auto-loads .env files on import). */
export const ENV = GENERATED_ENV;
