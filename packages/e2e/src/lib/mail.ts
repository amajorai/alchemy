import { expect } from "@playwright/test";
import { z } from "zod";

import { MAIL_SINK_URL } from "../stack/config";
import { SinkMessageSchema } from "../stack/mail-sink";

const MessagesSchema = z.array(
	SinkMessageSchema.extend({ receivedAt: z.string() })
);
export type Mail = z.infer<typeof MessagesSchema>[number];

const URL_PATTERN = /https?:\/\/[^\s"<>]+/g;
const MAIL_TIMEOUT_MS = 20_000;

/** Every link in a plain-text email body. */
export function linksIn(text: string): string[] {
	return text.match(URL_PATTERN) ?? [];
}

/** Emails the API sent to `to` so far (the stack's JSON mail sink). */
export async function mailsTo(to: string): Promise<Mail[]> {
	const response = await fetch(
		`${MAIL_SINK_URL}/messages?to=${encodeURIComponent(to)}`
	);
	if (!response.ok) {
		throw new Error(`mail sink answered ${response.status}`);
	}
	return MessagesSchema.parse(await response.json());
}

/** Wait for an email to `to` containing a link that matches `pattern`; returns the newest such link. */
export async function waitForLink(
	to: string,
	pattern: RegExp
): Promise<string> {
	let link: string | undefined;
	await expect
		.poll(
			async () => {
				const mails = await mailsTo(to);
				link = mails
					.flatMap((mail) => linksIn(mail.text ?? ""))
					.filter((candidate) => pattern.test(candidate))
					.at(-1);
				return link;
			},
			{
				message: `an email to ${to} with a link matching ${pattern}`,
				timeout: MAIL_TIMEOUT_MS,
			}
		)
		.toBeTruthy();
	return link as string;
}

export const VERIFY_LINK = /\/api\/auth\/verify-email\?/;
export const INVITE_LINK = /\/invite\//;
