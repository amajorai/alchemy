import { fileURLToPath } from "node:url";

import { WAKER_BUNDLE_FILE } from "@alchemy/waker/service";
import { Effect } from "effect";

import { buildBunBundle } from "./bun-bundle";

const ENTRY = fileURLToPath(new URL("./waker-entry.ts", import.meta.url));

/**
 * Build the waker daemon into a single Bun-target ESM file
 * (`<dir>/waker.js`) at plan time (see {@link buildBunBundle}). Shipped to
 * every waker VM by the Platform stack.
 */
export const buildWakerBundle: Effect.Effect<string> = Effect.promise(() =>
	buildBunBundle({
		entry: ENTRY,
		fileName: WAKER_BUNDLE_FILE,
		label: "waker",
		tempPrefix: "alchemy-waker-",
	})
);
