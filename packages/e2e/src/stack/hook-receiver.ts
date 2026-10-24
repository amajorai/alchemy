import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";

/**
 * HTTPS webhook receiver for notification specs. Webhook targets must be
 * https URLs, so the stack mints a throwaway self-signed certificate for
 * localhost and hands the API a CA bundle that trusts it
 * (NODE_EXTRA_CA_CERTS); NOTIFY_ALLOW_PRIVATE_HOSTS=1 lets the API post to
 * loopback. Deliveries are read back through the mail sink's `GET /hooks`.
 */

export interface HookDelivery {
	body: string;
	headers: Record<string, string>;
	path: string;
	receivedAt: string;
}

export interface HookReceiver {
	/** CA bundle for the API: the host's extra CAs plus this certificate. */
	caBundlePath: string;
	close: () => Promise<void>;
	deliveries: HookDelivery[];
}

const run = promisify(execFile);
const MAX_DELIVERIES = 1000;

async function selfSignedCert(dir: string) {
	const key = join(dir, "hook-key.pem");
	const cert = join(dir, "hook-cert.pem");
	await run("openssl", [
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-days",
		"2",
		"-subj",
		"/CN=localhost",
		"-addext",
		"subjectAltName=DNS:localhost,IP:127.0.0.1",
		"-keyout",
		key,
		"-out",
		cert,
	]);
	return {
		cert: await readFile(cert, "utf8"),
		key: await readFile(key, "utf8"),
	};
}

export async function startHookReceiver(
	port: number,
	dir: string
): Promise<HookReceiver> {
	const { cert, key } = await selfSignedCert(dir);
	const hostCa = process.env.NODE_EXTRA_CA_CERTS;
	const bundle =
		hostCa && existsSync(hostCa)
			? `${await readFile(hostCa, "utf8")}\n${cert}`
			: cert;
	const caBundlePath = join(dir, "e2e-ca-bundle.pem");
	await writeFile(caBundlePath, bundle);

	const deliveries: HookDelivery[] = [];
	const server: Server = createServer({ cert, key }, (request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const headers: Record<string, string> = {};
			for (const [name, value] of Object.entries(request.headers)) {
				headers[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
			}
			deliveries.push({
				body: Buffer.concat(chunks).toString("utf8"),
				headers,
				path: request.url ?? "/",
				receivedAt: new Date().toISOString(),
			});
			if (deliveries.length > MAX_DELIVERIES) {
				deliveries.shift();
			}
			response.writeHead(204);
			response.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve());
	});
	return {
		caBundlePath,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
		deliveries,
	};
}
