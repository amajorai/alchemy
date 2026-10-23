import { devToolsMiddleware } from "@ai-sdk/devtools";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { GameServerDoc } from "@alchemy/db/models/game-server.model";
import { PowerActionSchema } from "@alchemy/shared/api";
import { GAMES } from "@alchemy/shared/games";
import { PLANS } from "@alchemy/shared/plans";
import {
	convertToModelMessages,
	createUIMessageStreamResponse,
	isStepCount,
	streamText,
	tool,
	toUIMessageStream,
	type UIMessage,
	wrapLanguageModel,
} from "ai";
import { createAILogger, createEvlogIntegration } from "evlog/ai";
import { Hono } from "hono";
import { z } from "zod";

import { badRequest, serviceUnavailable, tooManyRequests } from "../lib/errors";
import { TokenBucketLimiter } from "../lib/rate-limit";
import { readJson } from "../lib/validate";
import { logActivity } from "../services/activity";
import { loadOwnedServer } from "../services/ownership";
import { performPower } from "../services/power";
import { requireUser } from "../services/session";
import type { AppDeps, AppEnv } from "../types";

const MAX_FILE_CHARS = 60_000;
const ChatBodySchema = z.object({
	messages: z.array(z.unknown()).max(200).default([]),
});

function systemPrompt(server: GameServerDoc): string {
	const game = GAMES[server.gameId];
	const plan = PLANS[server.planId];
	const configFiles = game.configFiles
		.map((f) => `- ${f.label}: ${f.path}`)
		.join("\n");
	const variables = game.variables
		.map((v) => `- ${v.key} (${v.label})`)
		.join("\n");
	return [
		`You are the server-admin assistant for "${server.name}", a ${game.name} dedicated server hosted on Alchemy Game Cloud.`,
		`Plan: ${plan.name} (${plan.vcpu} vCPU, ${Math.round(plan.memoryMb / 1024)} GB RAM). Current status: ${server.status}; game power state: ${server.powerState ?? "unknown"}.`,
		`Data directory paths are relative to the server's data root (e.g. "${game.configFiles[0]?.path ?? "server.properties"}"). Important config files:\n${configFiles}`,
		`Startup variables (edited in the panel's Settings tab, not via files):\n${variables}`,
		game.docsUrl ? `Reference documentation: ${game.docsUrl}` : "",
		"Use the tools to inspect the console, files and stats before answering. Diagnose crashes from console output. Prefer minimal, reversible changes; read a file before rewriting it and keep unrelated content intact.",
		"Before destructive actions (overwriting config, stopping or killing the server, commands like stop/kick/ban/op) briefly explain what you will do. Never reveal secrets such as RCON passwords or tokens found in files.",
		"Be concise and practical. Use markdown for code and config snippets.",
	]
		.filter(Boolean)
		.join("\n\n");
}

export function createAiRoutes(deps: AppDeps) {
	const { config, hub } = deps;
	const app = new Hono<AppEnv>();
	const google = config.googleApiKey
		? createGoogleGenerativeAI({ apiKey: config.googleApiKey })
		: null;
	const chatLimiter = new TokenBucketLimiter({
		capacity: 10,
		refillPerSecond: 0.2,
	});

	const modelFor = (c: {
		get: (key: "log") => Parameters<typeof createAILogger>[0];
	}) => {
		if (!google) {
			throw serviceUnavailable(
				"The AI assistant is not configured (set GOOGLE_GENERATIVE_AI_API_KEY on the API server)",
				"ai_unavailable"
			);
		}
		const ai = createAILogger(c.get("log"));
		const model = wrapLanguageModel({
			middleware: config.nodeEnv === "production" ? [] : devToolsMiddleware(),
			model: google(config.aiModel),
		});
		return { ai, model: ai.wrap(model) };
	};

	/** Legacy scaffold chat endpoint used by the web `/ai` page (no tools). */
	app.post("/ai", async (c) => {
		const key =
			c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "anonymous";
		const wait = chatLimiter.take(key);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const { ai, model } = modelFor(c);
		const body = await readJson(c, ChatBodySchema);
		const result = streamText({
			messages: await convertToModelMessages(body.messages as UIMessage[]),
			model,
			telemetry: {
				integrations: [createEvlogIntegration(ai)],
				isEnabled: true,
			},
		});
		return createUIMessageStreamResponse({
			stream: toUIMessageStream({ stream: result.stream }),
		});
	});

	app.post("/api/servers/:id/ai", requireUser(deps), async (c) => {
		const { user } = c.var;
		const server = await loadOwnedServer(c.req.param("id"), user.id);
		const serverId = server._id.toString();
		const wait = chatLimiter.take(`user:${user.id}`);
		if (wait > 0) {
			throw tooManyRequests(wait);
		}
		const { ai, model } = modelFor(c);
		const body = await readJson(c, ChatBodySchema);
		if (body.messages.length === 0) {
			throw badRequest("messages must not be empty");
		}
		const tools = {
			getStats: tool({
				description:
					"Get the game's power state and live resource usage (CPU, memory, disk, players).",
				execute: async () => {
					const status = await hub.call(serverId, "status.get", {});
					return { state: status.state, stats: status.stats };
				},
				inputSchema: z.object({}),
			}),
			listFiles: tool({
				description:
					'List a directory in the server data root. Use "" for the root.',
				execute: async ({ path }) => {
					const { entries } = await hub.call(serverId, "fs.list", { path });
					return entries.map((e) => ({
						name: e.name,
						path: e.path,
						size: e.size,
						type: e.type,
					}));
				},
				inputSchema: z.object({
					path: z
						.string()
						.default("")
						.describe("Directory relative to the data root"),
				}),
			}),
			power: tool({
				description: "Start, stop, restart or kill the game server process.",
				execute: async ({ action }) => {
					const fresh = (await deps.store.findById(serverId)) ?? server;
					return await performPower(deps, fresh, action, user.id);
				},
				inputSchema: z.object({ action: PowerActionSchema }),
			}),
			readConsole: tool({
				description: "Read the most recent console output lines.",
				execute: async ({ lines }) => {
					const cached = deps.bus.consoleTail(serverId, lines);
					if (cached.length >= lines || !hub.isConnected(serverId)) {
						return { lines: cached };
					}
					return await hub.call(serverId, "console.history", { lines });
				},
				inputSchema: z.object({
					lines: z.number().int().min(1).max(1000).default(100),
				}),
			}),
			readFile: tool({
				description:
					"Read a UTF-8 text file (config, logs) from the data root.",
				execute: async ({ path }) => {
					const { content, size } = await hub.call(serverId, "fs.readText", {
						path,
					});
					return content.length > MAX_FILE_CHARS
						? {
								content: `${content.slice(0, MAX_FILE_CHARS)}\n[truncated]`,
								size,
								truncated: true,
							}
						: { content, size, truncated: false };
				},
				inputSchema: z.object({ path: z.string().min(1) }),
			}),
			runConsoleCommand: tool({
				description:
					"Run a command on the game server console (stdin), e.g. `say hello` or `list`.",
				execute: async ({ command }) => {
					const retry = deps.limits.commands.take(user.id);
					if (retry > 0) {
						return { error: `Rate limited, retry in ${retry}s` };
					}
					await hub.call(serverId, "console.command", { command });
					await Bun.sleep(1500);
					return { ok: true, recentOutput: deps.bus.consoleTail(serverId, 20) };
				},
				inputSchema: z.object({ command: z.string().min(1).max(4096) }),
			}),
			writeFile: tool({
				description:
					"Create or overwrite a UTF-8 text file in the data root. Read it first when editing.",
				execute: async ({ content, path }) => {
					const retry = deps.limits.files.take(user.id);
					if (retry > 0) {
						return { error: `Rate limited, retry in ${retry}s` };
					}
					await hub.call(serverId, "fs.writeText", { content, path });
					await logActivity({
						message: `AI assistant edited ${path}`,
						metadata: { path, size: content.length, via: "ai" },
						serverId,
						type: "files.write",
						userId: user.id,
					});
					return { ok: true };
				},
				inputSchema: z.object({
					content: z.string().max(1_000_000),
					path: z.string().min(1),
				}),
			}),
		};
		const result = streamText({
			messages: await convertToModelMessages(body.messages as UIMessage[]),
			model,
			stopWhen: isStepCount(10),
			system: systemPrompt(server),
			telemetry: {
				integrations: [createEvlogIntegration(ai)],
				isEnabled: true,
			},
			tools,
		});
		return createUIMessageStreamResponse({
			stream: toUIMessageStream({ stream: result.stream }),
		});
	});

	return app;
}
