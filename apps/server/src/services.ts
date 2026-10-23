import { createAuth } from "@alchemy/auth";
import { createDb } from "@alchemy/db";

import { ENV } from "./env.server";

export const db = await createDb(ENV);
export const auth = createAuth(ENV, db);
