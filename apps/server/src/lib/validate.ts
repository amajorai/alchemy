import type { Context } from "hono";
import type { z } from "zod";

import { badRequest } from "./errors";

function issues(error: z.ZodError) {
	return error.issues.map((i) => ({
		message: i.message,
		path: i.path.join("."),
	}));
}

/** Parse + validate a JSON body; throws a 400 ApiHttpError on failure. */
export async function readJson<S extends z.ZodType>(
	c: Context,
	schema: S
): Promise<z.infer<S>> {
	let raw: unknown;
	try {
		const text = await c.req.text();
		raw = text.trim() === "" ? {} : JSON.parse(text);
	} catch {
		throw badRequest("Request body must be valid JSON");
	}
	const parsed = schema.safeParse(raw);
	if (!parsed.success) {
		throw badRequest("Invalid request body", issues(parsed.error));
	}
	return parsed.data;
}

/** Validate query parameters. */
export function readQuery<S extends z.ZodType>(
	c: Context,
	schema: S
): z.infer<S> {
	const parsed = schema.safeParse(c.req.query());
	if (!parsed.success) {
		throw badRequest("Invalid query parameters", issues(parsed.error));
	}
	return parsed.data;
}
