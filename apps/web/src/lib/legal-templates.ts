import { ACCOUNT_DELETION_GRACE_DAYS } from "@alchemy/shared/account-deletion";
import type { LegalDocumentId } from "@alchemy/shared/legal";
import { TRIAL } from "@alchemy/shared/plans";

/**
 * Placeholder legal texts (v5 B6). These are TEMPLATES for counsel to
 * review, not legal advice: every page shows the template banner until
 * reviewed (see `showLegalTemplateBanner`). `{{COMPANY_NAME}}`,
 * `{{JURISDICTION}}`, `{{CONTACT_EMAIL}}` and `{{EFFECTIVE_DATE}}` are
 * filled from the `LEGAL_*` env vars by `renderLegalTemplate`; unset ones
 * stay visible. Bump `LEGAL_VERSION` in `@alchemy/shared/legal` whenever a
 * text changes materially, so every user is asked to consent again.
 */

export interface LegalSection {
	heading: string;
	/** Bulleted list after the paragraphs. */
	items?: string[];
	paragraphs?: string[];
	/** Render the `LEGAL_PROCESSORS` table here (privacy policy). */
	processors?: true;
}

export interface LegalTemplate {
	sections: LegalSection[];
	/** One-sentence summary under the title (also the page description). */
	summary: string;
}

const CONTACT =
	"Questions about this document: {{CONTACT_EMAIL}}. {{COMPANY_NAME}}, {{JURISDICTION}}.";

const terms: LegalTemplate = {
	sections: [
		{
			heading: "1. Who we are",
			paragraphs: [
				'These Terms of Service ("Terms") are an agreement between you and {{COMPANY_NAME}} ("we", "us"), the operator of Alchemy Game Cloud (the "Service"). They apply from {{EFFECTIVE_DATE}}.',
				"By creating an account or using the Service you accept these Terms, the Acceptable Use Policy, the Privacy Policy and the Refund Policy. If you use the Service for an organisation, you confirm you may bind it.",
			],
		},
		{
			heading: "2. The Service",
			paragraphs: [
				"We rent you virtual machines that run game servers, with a control panel, backups and related tools. Each server runs on infrastructure from our hosting providers in the region you choose.",
				"Shared-vCPU plans share host CPU time with other machines; performance can vary. Dedicated-vCPU plans reserve virtual CPUs, not physical cores. Start-up and wake times are estimates, not guarantees.",
				"Without the Static IP add-on a server has no fixed IP address: the address may change whenever it wakes from hibernation, and it cannot be woken by players joining.",
			],
		},
		{
			heading: "3. Your account",
			items: [
				"Give accurate information and keep your credentials secret. You are responsible for activity under your account, including members and API keys you create.",
				`One free trial per person. Free trial servers are limited to ${TRIAL.freeHours} running hours and are deleted after ${TRIAL.inactiveDeleteDays} days without use.`,
				"You must be old enough to form a binding contract where you live, and at least 16.",
			],
		},
		{
			heading: "4. Games and third-party licenses",
			paragraphs: [
				"Game software is provided by its publishers under their own licenses. You must accept and follow each game's end user license agreement (for example the Minecraft EULA) and any server rules the publisher sets. We do not start a server whose license you have not accepted.",
				"Steam game servers may need a Game Server Login Token from Valve; obtaining one and following Valve's terms is your responsibility.",
			],
		},
		{
			heading: "5. Payment",
			paragraphs: [
				"Prices are shown in USD excluding tax. Monthly plans renew until cancelled. Usage billing charges each started hour a server's machine runs, plus the hibernated rate and add-ons as listed on the pricing page, with a monthly minimum where stated. Payments are processed by Polar, which acts as the merchant of record.",
				"We may change prices with at least 30 days' notice. Changes apply from your next billing period.",
			],
		},
		{
			heading: "6. Your content and data",
			paragraphs: [
				"You keep all rights to worlds, files, configurations and other content you upload or create. You grant us the rights needed to host, back up and transmit it to provide the Service.",
				"You are responsible for keeping your own copies of important data. Backups are provided on a best-effort basis.",
			],
		},
		{
			heading: "7. Suspension and termination",
			paragraphs: [
				"You may delete servers or your account at any time. Account deletion removes your servers at once and purges your data after the grace period described in the Privacy Policy.",
				"We may suspend or terminate servers that breach the Acceptable Use Policy, put the platform or others at risk, or remain unpaid. Where reasonable we warn you first.",
			],
		},
		{
			heading: "8. Availability and liability",
			paragraphs: [
				'The Service is provided "as is". We aim for high availability but do not guarantee uninterrupted service; capacity at our providers can run out, in which case a plan or region may be temporarily sold out.',
				"To the extent permitted by law, our total liability for any claim is limited to the amount you paid us in the 12 months before the claim. Nothing in these Terms limits liability that cannot be limited by law, including your statutory rights as a consumer.",
			],
		},
		{
			heading: "9. Changes to these Terms",
			paragraphs: [
				"We may update these Terms. Material changes are announced in the dashboard and by email, and you are asked to accept them before you can create or pay for servers again.",
			],
		},
		{
			heading: "10. Law and contact",
			paragraphs: [
				"These Terms are governed by the laws of {{JURISDICTION}}, without prejudice to mandatory consumer protection rules of your country of residence.",
				CONTACT,
			],
		},
	],
	summary:
		"The agreement between you and {{COMPANY_NAME}} for using Alchemy Game Cloud.",
};

const privacy: LegalTemplate = {
	sections: [
		{
			heading: "1. Controller",
			paragraphs: [
				"{{COMPANY_NAME}} ({{JURISDICTION}}) is the controller of the personal data described here. Contact: {{CONTACT_EMAIL}}. This policy applies from {{EFFECTIVE_DATE}}.",
			],
		},
		{
			heading: "2. What we collect",
			items: [
				"Account data: name, email address, password hash, sign-in sessions, the version of these terms you accepted and when.",
				"Server data: game, plan, region, settings, startup variables (secrets are stored encrypted or hashed where possible), files and worlds you store, backups, logs and metrics.",
				"Billing data: subscriptions, usage records and invoices. Card details are handled by our payment processor and never reach us.",
				"Technical data: IP addresses and request logs for security, abuse prevention and rate limiting; player connection metadata your game server reports (for example online players).",
				"Waitlist entries: email address, region and plan you asked to be notified about.",
			],
		},
		{
			heading: "3. Why we use it",
			items: [
				"To provide the Service you signed up for (contract).",
				"To bill you and meet tax and accounting duties (contract, legal obligation).",
				"To keep the platform secure and prevent abuse, including trial abuse (legitimate interest).",
				"To send service emails such as verification, alerts you configured and important changes (contract, legitimate interest).",
				"To notify you when a waitlisted plan or region opens (consent; unsubscribe at any time).",
			],
		},
		{
			heading: "4. Processors",
			paragraphs: [
				"We share data only with providers that process it on our behalf to run the Service:",
			],
			processors: true,
		},
		{
			heading: "5. Retention",
			items: [
				"Account and server data: for as long as your account exists.",
				`After you request account deletion: servers are removed at once; remaining account data is purged after ${ACCOUNT_DELETION_GRACE_DAYS} days, and activity logs are anonymised.`,
				"Billing records: as long as tax law requires.",
				`Free trial servers: deleted after ${TRIAL.inactiveDeleteDays} days without use.`,
				"Waitlist entries: deleted after notification, after 12 months without renewal, or on request.",
			],
		},
		{
			heading: "6. Your rights",
			paragraphs: [
				"You can access, correct, export and delete your data. Download a copy of your data or delete your account under Account → Data. You may also object to processing, restrict it, withdraw consent and complain to a data protection authority.",
			],
		},
		{
			heading: "7. Transfers and security",
			paragraphs: [
				"Some processors are located outside your country. Where required we rely on adequacy decisions or standard contractual clauses. We use encryption in transit, isolated machines per server and least-privilege access.",
			],
		},
		{ heading: "8. Contact", paragraphs: [CONTACT] },
	],
	summary:
		"What personal data Alchemy Game Cloud processes, why, for how long, and your rights.",
};

const acceptableUse: LegalTemplate = {
	sections: [
		{
			heading: "1. Scope",
			paragraphs: [
				"This policy applies to every server, account and API key on Alchemy Game Cloud, operated by {{COMPANY_NAME}}, from {{EFFECTIVE_DATE}}. Servers are meant for hosting multiplayer games and their tooling.",
			],
		},
		{
			heading: "2. Not allowed",
			items: [
				"Cryptocurrency mining or other compute unrelated to running a game server.",
				"Attacks of any kind: denial of service, scanning, brute forcing, exploiting vulnerabilities, or hosting tools for them.",
				"Open proxies, VPN exits, traffic relays or anonymisation services.",
				"Sending spam or bulk unsolicited messages.",
				"Illegal content, content that infringes intellectual property, child sexual abuse material, or content that incites violence or hatred.",
				"Creating several accounts to obtain more free trials, or otherwise circumventing limits and billing.",
				"Breaking a game's end user license agreement or the publisher's server rules (for example the Minecraft EULA or Valve's server operator rules).",
			],
		},
		{
			heading: "3. Enforcement",
			paragraphs: [
				"We may investigate suspected violations, suspend affected servers or accounts and cooperate with authorities. Serious or repeated violations lead to termination without refund.",
			],
		},
		{
			heading: "4. Reporting abuse",
			paragraphs: [
				"Report abuse to {{CONTACT_EMAIL}} with the server address, time and evidence.",
			],
		},
	],
	summary: "What you may and may not do with servers on Alchemy Game Cloud.",
};

const refunds: LegalTemplate = {
	sections: [
		{
			heading: "1. Free trial first",
			paragraphs: [
				`Eligible games can be tried for free (${TRIAL.freeHours} running hours, no card). We encourage you to test before paying.`,
			],
		},
		{
			heading: "2. Monthly plans",
			paragraphs: [
				"You can cancel any time; the plan runs until the end of the paid period and is not renewed. If a server could not be provisioned or was unusable because of a fault on our side, contact us within 14 days for a full or pro-rata refund.",
			],
		},
		{
			heading: "3. Usage billing",
			paragraphs: [
				"Usage is charged for hours your server's machine actually existed, per started hour, plus add-ons and any stated monthly minimum. Usage already consumed is not refundable, except where it was caused by a fault on our side.",
			],
		},
		{
			heading: "4. Statutory rights",
			paragraphs: [
				"If you are a consumer, you may have a statutory right to withdraw from the contract. Because the Service starts immediately at your request, the withdrawal right may expire once the server is provisioned, to the extent the law of {{JURISDICTION}} allows. Nothing here limits rights you have by law.",
			],
		},
		{
			heading: "5. How to ask",
			paragraphs: [
				"Email {{CONTACT_EMAIL}} with your account email and the server concerned. Refunds are paid to the original payment method through our payment processor.",
			],
		},
	],
	summary: "When and how {{COMPANY_NAME}} refunds payments.",
};

export const LEGAL_TEMPLATES: Record<LegalDocumentId, LegalTemplate> = {
	"acceptable-use": acceptableUse,
	privacy,
	refunds,
	terms,
};
