import { z } from "zod";

/**
 * Legal documents and consent (v5 B6, user decision 2). The four pages
 * are rendered from placeholder templates in `apps/web` (`/legal/<id>`),
 * filled from env/config with {@link renderLegalTemplate}. The texts are
 * templates that counsel must review; until then (and in every
 * non-production build) the pages show {@link LEGAL_TEMPLATE_BANNER}.
 *
 *   GET    /api/legal                            -> LegalIndexDto                   (public)
 *   POST   /api/account/consent  AcceptTermsInput -> AccountDto                    (session)
 *
 * Sign-up sends {@link SignUpConsentSchema} fields with Better Auth's
 * `signUp.email` body; the server checks them, strips them and stores the
 * current `termsVersion` with a server-set `termsAcceptedAt` (Better Auth
 * `additionalFields`, neither is client-writable), refusing a missing
 * or outdated version with 400 `consent_required`. When
 * {@link LEGAL_VERSION} changes, `AccountDto.consent.required` turns true
 * and clients show a re-consent prompt; until then create, checkout, plan
 * change and Static IP changes answer 403 `consent_required` (details:
 * `{ version }`). Reads keep working so older clients are not locked out.
 */

export const LEGAL_DOCUMENT_IDS = [
	"terms",
	"privacy",
	"acceptable-use",
	"refunds",
] as const;
export const LegalDocumentIdSchema = z.enum(LEGAL_DOCUMENT_IDS);
export type LegalDocumentId = z.infer<typeof LegalDocumentIdSchema>;

/**
 * Version of the legal bundle (Terms + Privacy + Acceptable Use + Refund
 * policy) a user consents to. Bump it (ISO date, optional `.n` suffix)
 * whenever any document's text changes materially; every user is then
 * asked to consent again.
 */
export const LEGAL_VERSION = "2026-10-24";

const LEGAL_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}(\.\d{1,3})?$/;

/** `YYYY-MM-DD` or `YYYY-MM-DD.n`. */
export const LegalVersionSchema = z.string().regex(LEGAL_VERSION_PATTERN, {
	message: "Must be a legal version (YYYY-MM-DD[.n])",
});

export interface LegalDocumentMeta {
	id: LegalDocumentId;
	/** Web path of the page. */
	path: `/legal/${LegalDocumentId}`;
	title: string;
	/** Version of this document's text (≤ {@link LEGAL_VERSION}). */
	version: string;
}

export const LEGAL_DOCUMENTS: Record<LegalDocumentId, LegalDocumentMeta> = {
	"acceptable-use": {
		id: "acceptable-use",
		path: "/legal/acceptable-use",
		title: "Acceptable Use Policy",
		version: LEGAL_VERSION,
	},
	privacy: {
		id: "privacy",
		path: "/legal/privacy",
		title: "Privacy Policy",
		version: LEGAL_VERSION,
	},
	refunds: {
		id: "refunds",
		path: "/legal/refunds",
		title: "Refund Policy",
		version: LEGAL_VERSION,
	},
	terms: {
		id: "terms",
		path: "/legal/terms",
		title: "Terms of Service",
		version: LEGAL_VERSION,
	},
};

export const LEGAL_DOCUMENT_LIST: LegalDocumentMeta[] = LEGAL_DOCUMENT_IDS.map(
	(id) => LEGAL_DOCUMENTS[id]
);

/**
 * Processors the privacy policy must name (B6), with what they process.
 * The web page renders this list so it cannot drift from the code.
 */
export const LEGAL_PROCESSORS = [
	{ name: "Hetzner", purpose: "Servers, storage, DNS" },
	{ name: "Polar", purpose: "Payments and invoices" },
	{ name: "Resend", purpose: "Transactional email" },
	{ name: "Google (Gemini API)", purpose: "AI server assistant (opt-in use)" },
	{ name: "Modrinth / CurseForge", purpose: "Mod and modpack search" },
	{ name: "Cloudflare Turnstile", purpose: "Bot protection" },
] as const;

/** Placeholders the templates contain, as `{{NAME}}`. */
export const LEGAL_PLACEHOLDERS = [
	"COMPANY_NAME",
	"JURISDICTION",
	"CONTACT_EMAIL",
	"EFFECTIVE_DATE",
] as const;
export type LegalPlaceholder = (typeof LEGAL_PLACEHOLDERS)[number];

/** Env var (web and API) that fills each placeholder. */
export const LEGAL_ENV: Record<LegalPlaceholder, string> = {
	COMPANY_NAME: "LEGAL_COMPANY_NAME",
	CONTACT_EMAIL: "LEGAL_CONTACT_EMAIL",
	EFFECTIVE_DATE: "LEGAL_EFFECTIVE_DATE",
	JURISDICTION: "LEGAL_JURISDICTION",
};

export type LegalConfig = Partial<Record<LegalPlaceholder, string>>;

/** Read the placeholder values from an env object (blank = unset). */
export function legalConfigFromEnv(
	env: Record<string, string | undefined>
): LegalConfig {
	const config: LegalConfig = {};
	for (const key of LEGAL_PLACEHOLDERS) {
		const value = env[LEGAL_ENV[key]]?.trim();
		if (value) {
			config[key] = value;
		}
	}
	return config;
}

/** Placeholders without a value. */
export function missingLegalPlaceholders(
	config: LegalConfig
): LegalPlaceholder[] {
	return LEGAL_PLACEHOLDERS.filter((key) => !config[key]?.trim());
}

const PLACEHOLDER = /\{\{([A-Z_]+)\}\}/g;

/**
 * Fill `{{NAME}}` placeholders. Unknown or unset placeholders stay
 * visible as `{{NAME}}` so an incomplete page is obvious.
 */
export function renderLegalTemplate(
	template: string,
	config: LegalConfig
): string {
	return template.replace(PLACEHOLDER, (match, name: string) => {
		const value = (LEGAL_PLACEHOLDERS as readonly string[]).includes(name)
			? config[name as LegalPlaceholder]?.trim()
			: undefined;
		return value ? value : match;
	});
}

/** Banner text shown above every legal page while it is a template. */
export const LEGAL_TEMPLATE_BANNER =
	"Template — review with counsel before relying on this text.";

/**
 * Whether the template banner is shown: always outside production, and in
 * production while any placeholder is unset.
 */
export function showLegalTemplateBanner(input: {
	config: LegalConfig;
	production: boolean;
}): boolean {
	return !input.production || missingLegalPlaceholders(input.config).length > 0;
}

/** `GET /api/legal` (public): versions, pages and whether to show the banner. */
export const LegalIndexDtoSchema = z.object({
	documents: z.array(
		z.object({
			id: LegalDocumentIdSchema,
			path: z.string(),
			title: z.string(),
			version: z.string(),
		})
	),
	/** True while the texts are unreviewed templates (see {@link showLegalTemplateBanner}). */
	templateBanner: z.boolean(),
	version: z.string(),
});
export type LegalIndexDto = z.infer<typeof LegalIndexDtoSchema>;

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

/**
 * Extra `signUp.email` body fields, checked and stripped by the server's
 * sign-up hook (the stored `termsVersion` and `termsAcceptedAt` are
 * server-set). `acceptTerms` must be true: the web form's required checkbox.
 */
export const SignUpConsentSchema = z.object({
	acceptTerms: z.literal(true),
	termsVersion: LegalVersionSchema,
});
export type SignUpConsent = z.infer<typeof SignUpConsentSchema>;

/** `POST /api/account/consent`: accept the current version. */
export const AcceptTermsInputSchema = z.object({
	/** Must equal {@link LEGAL_VERSION}; an older one is 409 `consent_outdated`. */
	version: LegalVersionSchema,
});
export type AcceptTermsInput = z.infer<typeof AcceptTermsInputSchema>;

/** `AccountDto.consent` (v5; absent from older APIs). */
export const ConsentStatusDtoSchema = z.object({
	/** {@link LEGAL_VERSION} of the server. */
	currentVersion: z.string(),
	/** The user must (re-)consent before creating or paying for servers. */
	required: z.boolean(),
	termsAcceptedAt: z.string().nullable(),
	/** The version the user last accepted; null = never (pre-v5 accounts, OAuth sign-ups). */
	termsVersion: z.string().nullable(),
});
export type ConsentStatusDto = z.infer<typeof ConsentStatusDtoSchema>;

/** Whether a user who accepted `accepted` must consent to `current`. */
export function needsConsent(
	accepted: string | null | undefined,
	current: string = LEGAL_VERSION
): boolean {
	return accepted !== current;
}

/** Build `AccountDto.consent` from the stored fields. */
export function consentStatus(user: {
	termsAcceptedAt: Date | string | null | undefined;
	termsVersion: string | null | undefined;
}): ConsentStatusDto {
	const acceptedAt = user.termsAcceptedAt ?? null;
	return {
		currentVersion: LEGAL_VERSION,
		// No timestamp means no auditable acceptance, whatever the version.
		required: needsConsent(user.termsVersion) || acceptedAt === null,
		termsAcceptedAt:
			acceptedAt instanceof Date ? acceptedAt.toISOString() : acceptedAt,
		termsVersion: user.termsVersion ?? null,
	};
}
