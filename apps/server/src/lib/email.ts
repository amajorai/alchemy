import { createLogger, errorMessage } from "./logger";

const log = createLogger("email");

const RESEND_URL = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;

export interface EmailMessage {
	html: string;
	subject: string;
	text: string;
	to: string;
}

export interface EmailTransport {
	send: (message: EmailMessage) => Promise<boolean>;
}

/**
 * Resend transport (plain `fetch`, no SDK). Returns null when not
 * configured; callers then show the link to the user instead.
 */
export function createResendTransport(
	apiKey: string | null,
	from: string | null,
	fetchImpl: typeof fetch = fetch
): EmailTransport | null {
	if (!(apiKey && from)) {
		return null;
	}
	return {
		async send(message) {
			try {
				const response = await fetchImpl(RESEND_URL, {
					body: JSON.stringify({
						from,
						html: message.html,
						subject: message.subject,
						text: message.text,
						to: [message.to],
					}),
					headers: {
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
					},
					method: "POST",
					signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
				});
				if (!response.ok) {
					log.warn("resend rejected email", {
						body: (await response.text()).slice(0, 500),
						status: response.status,
					});
					return false;
				}
				return true;
			} catch (error) {
				log.warn("email send failed", { error: errorMessage(error) });
				return false;
			}
		},
	};
}

/**
 * v5 e2e seam (E2E_MAIL_SINK_URL, refused in production): every email is
 * POSTed as JSON (`{ to, subject, text, html }`) to a local sink the e2e
 * suite reads verification and invite links from.
 */
export function createMailSinkTransport(
	url: string,
	fetchImpl: typeof fetch = fetch
): EmailTransport {
	return {
		async send(message) {
			try {
				const response = await fetchImpl(url, {
					body: JSON.stringify(message),
					headers: { "Content-Type": "application/json" },
					method: "POST",
					signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
				});
				return response.ok;
			} catch (error) {
				log.warn("mail sink unreachable", { error: errorMessage(error) });
				return false;
			}
		},
	};
}

const HTML_ESCAPES: Record<string, string> = {
	"'": "&#39;",
	'"': "&quot;",
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
};
const HTML_SPECIAL = /[&<>"']/g;

export function escapeHtml(text: string): string {
	return text.replace(HTML_SPECIAL, (char) => HTML_ESCAPES[char] ?? char);
}

/** Invitation email body (F5). */
export function inviteEmail(input: {
	inviterName: string;
	serverName: string;
	to: string;
	url: string;
}): EmailMessage {
	const subject = `${input.inviterName} invited you to "${input.serverName}"`;
	const text = `${input.inviterName} invited you to help manage the game server "${input.serverName}" on Alchemy Game Cloud.\n\nAccept the invitation: ${input.url}\n\nThe link expires in 7 days. If you did not expect this email you can ignore it.`;
	const html = `<p>${escapeHtml(input.inviterName)} invited you to help manage the game server <strong>${escapeHtml(input.serverName)}</strong> on Alchemy Game Cloud.</p><p><a href="${escapeHtml(input.url)}">Accept the invitation</a></p><p>The link expires in 7 days. If you did not expect this email you can ignore it.</p>`;
	return { html, subject, text, to: input.to };
}

/** Email address verification body (sign-up, invite acceptance). */
export function verificationEmail(input: {
	name: string;
	to: string;
	url: string;
}): EmailMessage {
	const greeting = input.name ? `Hi ${input.name},` : "Hi,";
	const subject = "Verify your email address for Alchemy Game Cloud";
	const text = `${greeting}\n\nConfirm that this address belongs to you: ${input.url}\n\nIf you did not create an Alchemy Game Cloud account you can ignore this email.`;
	const html = `<p>${escapeHtml(greeting)}</p><p><a href="${escapeHtml(input.url)}">Verify your email address</a></p><p>If you did not create an Alchemy Game Cloud account you can ignore this email.</p>`;
	return { html, subject, text, to: input.to };
}

/**
 * Better Auth verification sender over `transport`. Without a transport,
 * development logs the link (so local sign-ups can be verified) and other
 * environments return null, which leaves email verification off.
 */
export function createVerificationSender(
	transport: EmailTransport | null,
	nodeEnv: "development" | "production" | "test"
):
	| ((email: {
			url: string;
			user: { email: string; name: string };
	  }) => Promise<void>)
	| null {
	if (transport) {
		return async ({ url, user }) => {
			const sent = await transport.send(
				verificationEmail({ name: user.name, to: user.email, url })
			);
			if (!sent) {
				throw new Error("Could not send the verification email");
			}
		};
	}
	if (nodeEnv === "development") {
		return ({ url, user }) => {
			log.info("email verification link (no email transport)", {
				to: user.email,
				url,
			});
			return Promise.resolve();
		};
	}
	return null;
}

/** v6 U6: password reset mail (the link expires after an hour). */
export function passwordResetEmail(input: {
	name: string;
	to: string;
	url: string;
}): EmailMessage {
	const greeting = input.name ? `Hi ${input.name},` : "Hi,";
	const subject = "Reset your Alchemy Game Cloud password";
	const text = `${greeting}\n\nSomeone asked to reset the password of this Alchemy Game Cloud account. Choose a new password: ${input.url}\n\nThe link expires in 1 hour and signs out every device. If you did not ask for this you can ignore this email; your password stays the same.`;
	const html = `<p>${escapeHtml(greeting)}</p><p>Someone asked to reset the password of this Alchemy Game Cloud account.</p><p><a href="${escapeHtml(input.url)}">Reset your password</a></p><p>The link expires in 1 hour and signs out every device. If you did not ask for this you can ignore this email; your password stays the same.</p>`;
	return { html, subject, text, to: input.to };
}

/**
 * v6 U6: Better Auth password reset sender over `transport` (the
 * verification mailer). Without a transport, environments other than
 * production log the link (so local accounts can be recovered); production
 * returns null, which `createAuth` refuses.
 */
export function createPasswordResetSender(
	transport: EmailTransport | null,
	nodeEnv: "development" | "production" | "test"
):
	| ((email: {
			url: string;
			user: { email: string; name: string };
	  }) => Promise<void>)
	| null {
	if (transport) {
		return async ({ url, user }) => {
			const sent = await transport.send(
				passwordResetEmail({ name: user.name, to: user.email, url })
			);
			if (!sent) {
				throw new Error("Could not send the password reset email");
			}
		};
	}
	if (nodeEnv !== "production") {
		return ({ url, user }) => {
			log.info("password reset link (no email transport)", {
				to: user.email,
				url,
			});
			return Promise.resolve();
		};
	}
	return null;
}
