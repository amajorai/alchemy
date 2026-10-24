export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	error: 40,
	info: 20,
	warn: 30,
};

const secrets = new Set<string>();
let threshold: LogLevel = "info";

/** Configure the global log threshold. */
export function setLogLevel(level: LogLevel): void {
	threshold = level;
}

/** Register a value (e.g. the agent token) that must never appear in log output. */
export function registerSecret(secret: string): void {
	if (secret.length >= 4) {
		secrets.add(secret);
	}
}

function redact(text: string): string {
	let out = text;
	for (const secret of secrets) {
		out = out.split(secret).join("[REDACTED]");
	}
	return out;
}

function formatExtra(extra: unknown): string {
	if (extra === undefined) {
		return "";
	}
	if (extra instanceof Error) {
		return ` ${extra.name}: ${extra.message}`;
	}
	try {
		return ` ${JSON.stringify(extra, (_key, value: unknown) =>
			value instanceof Error ? `${value.name}: ${value.message}` : value
		)}`;
	} catch {
		return " [unserializable]";
	}
}

export interface Logger {
	child: (scope: string) => Logger;
	debug: (message: string, extra?: unknown) => void;
	error: (message: string, extra?: unknown) => void;
	info: (message: string, extra?: unknown) => void;
	warn: (message: string, extra?: unknown) => void;
}

function write(
	level: LogLevel,
	scope: string,
	message: string,
	extra: unknown
): void {
	if (LEVEL_ORDER[level] < LEVEL_ORDER[threshold]) {
		return;
	}
	const line = redact(
		`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}${formatExtra(extra)}`
	);
	if (level === "error" || level === "warn") {
		process.stderr.write(`${line}\n`);
	} else {
		process.stdout.write(`${line}\n`);
	}
}

/** Create a scoped logger. */
export function createLogger(scope: string): Logger {
	return {
		child: (sub) => createLogger(`${scope}:${sub}`),
		debug: (message, extra) => write("debug", scope, message, extra),
		error: (message, extra) => write("error", scope, message, extra),
		info: (message, extra) => write("info", scope, message, extra),
		warn: (message, extra) => write("warn", scope, message, extra),
	};
}
