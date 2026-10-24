import type { PolarWebhookHandlers } from "@alchemy/auth";
import type { PolarClient } from "@alchemy/auth/lib/payments";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { getPlan, type Plan, STATIC_IP_ADDON } from "@alchemy/shared/plans";

import type { BillingMode } from "../config";
import { ApiHttpError, conflict, serviceUnavailable } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { JobQueue } from "../provisioner/queue";
import { logActivity } from "../services/activity";
import { applyStaticIpToStack } from "../services/network";
import type { ServerStore } from "../services/server-store";

const log = createLogger("billing");

/** Subscription statuses that lock the server (suspend + hibernate). */
const LAPSED_STATUSES = new Set([
	"past_due",
	"unpaid",
	"canceled",
	"incomplete_expired",
]);

/** Lapsed statuses caused by a failed payment (notified as `billing.payment_failed`). */
const PAYMENT_FAILED_STATUSES = new Set(["past_due", "unpaid"]);

export interface BillingServiceOptions {
	mode: BillingMode;
	/**
	 * v4 F10: a trial upgrade checkout was paid: end the trial and move the
	 * server to `planId` (wired to the plan-change service).
	 */
	onTrialUpgradePaid?: (serverId: string, planId: string) => Promise<void>;
	polar: PolarClient | null;
	products: Record<string, string>;
	queue: JobQueue;
	store: ServerStore;
	successUrl: string;
}

export interface CheckoutUser {
	email: string;
	id: string;
	name?: string | null;
}

/** Fields of an order/subscription webhook used to bind a payment to a server. */
interface PaymentEvent {
	checkoutId?: string | null;
	currentPeriodEnd?: Date | null;
	customerId?: string | null;
	/** Polar customer `externalId` (our user id, set at checkout creation). */
	externalCustomerId?: string | null;
	productId?: string | null;
	serverId: string | null;
	subscriptionId?: string | null;
}

type MetadataValue = string | number | boolean | Date | null | undefined;

/** Checkout metadata marking the Static IP add-on (v5 B2). */
export const STATIC_IP_METADATA = { addon: STATIC_IP_ADDON.id } as const;

function metadataServerId(
	metadata: Record<string, MetadataValue> | null | undefined
): string | null {
	const value = metadata?.serverId;
	return typeof value === "string" && value.length > 0 ? value : null;
}

function withServerId(url: string, serverId: string): string {
	try {
		const parsed = new URL(url);
		parsed.searchParams.set("serverId", serverId);
		// Polar substitutes {CHECKOUT_ID}; URLSearchParams would encode the braces.
		return parsed.toString().replaceAll("%7BCHECKOUT_ID%7D", "{CHECKOUT_ID}");
	} catch {
		return `${url}${url.includes("?") ? "&" : "?"}serverId=${encodeURIComponent(serverId)}`;
	}
}

/**
 * v5 B2 (subscription billing): the add-on chosen at create has its own
 * checkout (the DTO's `staticIpPending`; PATCH { staticIp: true } returns
 * its URL). Noted in the activity feed once the plan is paid.
 */
async function logStaticIpPending(
	server: Pick<GameServerDoc, "_id" | "billing" | "staticIp">
): Promise<void> {
	if (!server.billing?.staticIpRequested || server.staticIp) {
		return;
	}
	await logActivity({
		message:
			"Static IP add-on checkout pending: complete it to get the static address",
		serverId: server._id.toString(),
		type: "billing.static_ip_pending",
	});
}

/** Polar checkout, subscription lifecycle webhooks and cancellation. */
export class BillingService {
	readonly mode: BillingMode;
	private readonly options: BillingServiceOptions;

	constructor(options: BillingServiceOptions) {
		this.mode = options.mode;
		this.options = options;
	}

	/** v4 F10: wire the trial upgrade handler (set once the services exist). */
	setTrialUpgradeHandler(
		handler: (serverId: string, planId: string) => Promise<void>
	): void {
		this.options.onTrialUpgradePaid = handler;
	}

	get enabled(): boolean {
		return this.mode !== "disabled";
	}

	get polar(): PolarClient | null {
		return this.options.polar;
	}

	productIdForPlan(planId: string): string | null {
		const plan = getPlan(planId);
		return plan ? (this.options.products[plan.polarSlug] ?? null) : null;
	}

	/** v5 B2: Polar product of the Static IP add-on (`POLAR_PRODUCTS["static-ip"]`). */
	staticIpProductId(): string | null {
		return this.options.products[STATIC_IP_ADDON.polarSlug] ?? null;
	}

	/**
	 * v5 B2 (subscription billing): a checkout for the Static IP add-on of
	 * a paid server. Its own subscription; once paid the webhook turns the
	 * add-on on (`staticIp`) and queues the network redeploy.
	 */
	async createStaticIpCheckout(
		server: Pick<GameServerDoc, "_id" | "slug">,
		user: CheckoutUser
	): Promise<{ id: string; url: string }> {
		const { polar } = this.options;
		const productId = this.staticIpProductId();
		if (!(polar && productId)) {
			throw serviceUnavailable(
				`No Polar product is configured for the Static IP add-on (POLAR_PRODUCTS["${STATIC_IP_ADDON.polarSlug}"])`,
				"billing_not_configured"
			);
		}
		const serverId = server._id.toString();
		try {
			const checkout = await polar.checkouts.create({
				customerEmail: user.email,
				externalCustomerId: user.id,
				metadata: { ...STATIC_IP_METADATA, serverId, slug: server.slug },
				products: [productId],
				successUrl: withServerId(this.options.successUrl, serverId),
				...(user.name ? { customerName: user.name } : {}),
			});
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { "billing.staticIpCheckoutId": checkout.id } }
			).exec();
			return { id: checkout.id, url: checkout.url };
		} catch (error) {
			log.error("static ip checkout creation failed", {
				error: errorMessage(error),
				serverId,
			});
			throw new ApiHttpError(
				502,
				"checkout_failed",
				"Could not create the checkout. Please try again."
			);
		}
	}

	/**
	 * v5 B2: revoke the Static IP add-on's subscription (turning the
	 * add-on off, deleting the server). Never throws.
	 */
	async cancelStaticIp(
		server: Pick<GameServerDoc, "_id" | "billing">
	): Promise<void> {
		const subscriptionId = server.billing?.staticIpSubscriptionId;
		const { polar } = this.options;
		if (!(subscriptionId && polar)) {
			return;
		}
		try {
			await polar.subscriptions.revoke({ id: subscriptionId });
			await GameServer.updateOne(
				{ _id: server._id },
				{ $set: { "billing.staticIpSubscriptionId": null } }
			).exec();
			await logActivity({
				message: "Static IP add-on subscription canceled",
				metadata: { subscriptionId },
				serverId: server._id.toString(),
				type: "billing.revoked",
			});
		} catch (error) {
			log.warn("static ip subscription revoke failed", {
				error: errorMessage(error),
				serverId: server._id.toString(),
				subscriptionId,
			});
		}
	}

	/** Create a Polar checkout for a pending server. */
	async createCheckout(
		server: Pick<GameServerDoc, "_id" | "planId" | "slug">,
		user: CheckoutUser
	): Promise<{ id: string; url: string }> {
		const { polar } = this.options;
		if (!polar) {
			throw serviceUnavailable(
				"Billing is not configured",
				"billing_not_configured"
			);
		}
		const productId = this.productIdForPlan(server.planId);
		if (!productId) {
			throw serviceUnavailable(
				`No Polar product is configured for plan "${server.planId}" (POLAR_PRODUCTS)`,
				"billing_not_configured"
			);
		}
		const serverId = server._id.toString();
		try {
			const checkout = await polar.checkouts.create({
				customerEmail: user.email,
				externalCustomerId: user.id,
				metadata: { planId: server.planId, serverId, slug: server.slug },
				products: [productId],
				successUrl: withServerId(this.options.successUrl, serverId),
				...(user.name ? { customerName: user.name } : {}),
			});
			return { id: checkout.id, url: checkout.url };
		} catch (error) {
			log.error("checkout creation failed", {
				error: errorMessage(error),
				serverId,
			});
			throw new ApiHttpError(
				502,
				"checkout_failed",
				"Could not create the checkout. Please try again."
			);
		}
	}

	/**
	 * Whether billing allows the server to run right now (wake-on-connect
	 * gate): never while suspended; subscription servers need a paid
	 * period that has not ended.
	 */
	canRun(
		server: Pick<GameServerDoc, "billing" | "status" | "suspendedAt">,
		now = new Date()
	): boolean {
		if (server.suspendedAt || server.status === "suspended") {
			return false;
		}
		if (server.status === "pending_payment") {
			return false;
		}
		if (
			this.mode !== "subscription" ||
			server.billing?.mode !== "subscription"
		) {
			return true;
		}
		const periodEnd = server.billing?.currentPeriodEnd;
		return Boolean(
			server.billing?.subscriptionId &&
				periodEnd &&
				new Date(periodEnd).getTime() > now.getTime()
		);
	}

	/**
	 * Move the server's Polar subscription to the target plan's product
	 * (F6; Polar's default proration). No-op outside subscription billing.
	 * Throws 503 without a product mapping and 502 `billing_failed` when
	 * Polar rejects the change (nothing is changed then).
	 */
	async changePlan(
		server: GameServerDoc,
		target: Plan
	): Promise<{ updated: boolean }> {
		if (
			this.mode !== "subscription" ||
			server.billing?.mode !== "subscription"
		) {
			return { updated: false };
		}
		const { polar } = this.options;
		const productId = this.options.products[target.polarSlug];
		if (!(polar && productId)) {
			throw serviceUnavailable(
				`No Polar product is configured for plan "${target.id}" (POLAR_PRODUCTS)`,
				"billing_not_configured"
			);
		}
		const { subscriptionId } = server.billing;
		if (!subscriptionId) {
			throw conflict(
				"This server has no active subscription to change",
				"invalid_state"
			);
		}
		try {
			await polar.subscriptions.update({
				id: subscriptionId,
				subscriptionUpdate: { productId },
			});
		} catch (error) {
			log.error("subscription plan change failed", {
				error: errorMessage(error),
				serverId: server._id.toString(),
				subscriptionId,
			});
			throw new ApiHttpError(
				502,
				"billing_failed",
				"The subscription could not be changed. Nothing was changed; please try again."
			);
		}
		return { updated: true };
	}

	/**
	 * Checkout for a server still waiting for its first payment (F7c):
	 * reuse the recorded Polar checkout while it is open, otherwise create
	 * (and record) a new one.
	 */
	async reopenCheckout(
		server: GameServerDoc,
		user: CheckoutUser
	): Promise<{ id: string; url: string }> {
		const { polar } = this.options;
		if (!(this.enabled && polar)) {
			throw conflict("Billing is disabled", "billing_disabled");
		}
		const checkoutId = server.billing?.checkoutId;
		if (checkoutId) {
			try {
				const existing = await polar.checkouts.get({ id: checkoutId });
				const open =
					existing.status === "open" &&
					new Date(existing.expiresAt).getTime() > Date.now() + 60_000;
				if (open) {
					return { id: existing.id, url: existing.url };
				}
				if (
					existing.status === "confirmed" ||
					existing.status === "succeeded"
				) {
					throw conflict(
						"The payment is being processed; the server starts as soon as Polar confirms it",
						"payment_processing"
					);
				}
			} catch (error) {
				if (error instanceof ApiHttpError) {
					throw error;
				}
				log.warn("checkout lookup failed; creating a new one", {
					checkoutId,
					error: errorMessage(error),
					serverId: server._id.toString(),
				});
			}
		}
		const checkout = await this.createCheckout(server, user);
		await GameServer.updateOne(
			{ _id: server._id },
			{ $set: { "billing.checkoutId": checkout.id } }
		).exec();
		return checkout;
	}

	/** Revoke the server's subscription immediately (on delete). Never throws. */
	async cancel(server: GameServerDoc): Promise<void> {
		await this.cancelStaticIp(server);
		const subscriptionId = server.billing?.subscriptionId;
		const { polar } = this.options;
		if (!(subscriptionId && polar)) {
			return;
		}
		try {
			await polar.subscriptions.revoke({ id: subscriptionId });
			await logActivity({
				message: "Subscription canceled",
				metadata: { subscriptionId },
				serverId: server._id.toString(),
				type: "billing.revoked",
			});
		} catch (error) {
			// Already revoked/canceled subscriptions return 4xx; the server is deleted either way.
			log.warn("subscription revoke failed", {
				error: errorMessage(error),
				serverId: server._id.toString(),
				subscriptionId,
			});
		}
	}

	/** Mark a server paid; queue the first deploy (idempotent) or lift a suspension. */
	async markPaid(input: PaymentEvent): Promise<void> {
		const addonProduct = this.staticIpProductId();
		if (addonProduct && input.productId === addonProduct) {
			await this.markStaticIpPaid(input);
			return;
		}
		await this.markPlanPaid(input);
	}

	/** The plan's own subscription was paid (`markPaid`). */
	private async markPlanPaid(input: PaymentEvent): Promise<void> {
		const server = await this.findServer(
			input.serverId,
			input.subscriptionId ?? null
		);
		if (!server) {
			log.warn("payment for unknown server", {
				serverId: input.serverId,
				subscriptionId: input.subscriptionId,
			});
			return;
		}
		if (!this.verifyBinding(server, input)) {
			return;
		}
		if (server.status === "deleted" || server.status === "deleting") {
			await this.revokeOrphan(server, input.subscriptionId ?? null);
			return;
		}
		const serverId = server._id.toString();
		const set: Record<string, unknown> = {};
		if (input.subscriptionId) {
			set["billing.subscriptionId"] = input.subscriptionId;
		}
		if (input.customerId) {
			set["billing.polarCustomerId"] = input.customerId;
		}
		if (input.checkoutId) {
			set["billing.checkoutId"] = input.checkoutId;
		}
		if (input.currentPeriodEnd) {
			set["billing.currentPeriodEnd"] = input.currentPeriodEnd;
		}
		if (Object.keys(set).length > 0) {
			await GameServer.updateOne({ _id: server._id }, { $set: set }).exec();
		}
		if (await this.completeTrialUpgrade(server, input)) {
			return;
		}
		// First payment: pending_payment -> queued (atomic, so duplicate webhooks deploy once).
		const queued = await this.options.store.update(
			serverId,
			{
				$set: {
					desiredState: "running",
					status: "queued",
					statusMessage: "Payment received, queued for provisioning",
				},
			},
			{ status: "pending_payment" }
		);
		if (queued) {
			await this.options.queue.enqueue(serverId, "deploy");
			await logActivity({
				message: "Payment received; server queued",
				metadata: { ...input },
				serverId,
				type: "billing.paid",
			});
			await logStaticIpPending(server);
			return;
		}
		if (server.suspendedAt) {
			// Webhooks may arrive late or out of order (retries); only lift a
			// suspension when Polar says the subscription is active right now.
			if (!(await this.subscriptionIsLive(server, input.subscriptionId))) {
				return;
			}
			const lifted = await this.options.store.update(
				serverId,
				{
					$set: {
						desiredState: "running",
						statusMessage: "Payment received, waking up",
						suspendedAt: null,
						...(server.status === "suspended" ? { status: "hibernated" } : {}),
					},
				},
				{ suspendedAt: { $ne: null } }
			);
			if (lifted) {
				await this.options.queue.enqueue(serverId, "wake");
				await logActivity({
					message: "Payment received; suspension lifted",
					serverId,
					type: "billing.reactivated",
				});
			}
		}
	}

	/**
	 * v4 F10: the paid checkout of a trial upgrade ends the trial and applies
	 * the plan. Returns whether the payment was such an upgrade.
	 */
	private async completeTrialUpgrade(
		server: GameServerDoc,
		input: PaymentEvent
	): Promise<boolean> {
		const planId = server.trial?.active ? server.trial.upgradePlanId : null;
		// Subscription billing needs the new subscription; usage billing only
		// the Polar customer the usage is reported against.
		const paid =
			this.mode === "usage"
				? Boolean(input.customerId ?? server.billing?.polarCustomerId)
				: Boolean(input.subscriptionId);
		if (!(planId && paid)) {
			return false;
		}
		await this.options.onTrialUpgradePaid?.(server._id.toString(), planId);
		return true;
	}

	/**
	 * v5 B2: the Static IP add-on was paid. Binds the add-on subscription
	 * (owner and checkout must match), turns `staticIp` on and queues the
	 * network redeploy that creates the Floating IP. Idempotent.
	 */
	private async markStaticIpPaid(input: PaymentEvent): Promise<void> {
		const bound = input.subscriptionId
			? await GameServer.findOne({
					"billing.staticIpSubscriptionId": input.subscriptionId,
				}).exec()
			: null;
		const server =
			bound ??
			(input.serverId
				? await this.options.store.findById(input.serverId)
				: null);
		if (!server) {
			log.warn("static ip payment for unknown server", {
				serverId: input.serverId,
				subscriptionId: input.subscriptionId,
			});
			return;
		}
		const serverId = server._id.toString();
		const recordedSub = server.billing?.staticIpSubscriptionId ?? null;
		const recordedCheckout = server.billing?.staticIpCheckoutId ?? null;
		const mismatch =
			input.externalCustomerId !== server.userId.toString() ||
			(recordedSub &&
				input.subscriptionId &&
				recordedSub !== input.subscriptionId) ||
			(recordedCheckout &&
				input.checkoutId &&
				recordedCheckout !== input.checkoutId);
		if (mismatch) {
			log.warn("static ip payment does not match server", {
				checkoutId: input.checkoutId,
				serverId,
				subscriptionId: input.subscriptionId,
			});
			return;
		}
		if (
			server.status === "deleted" ||
			server.status === "deleting" ||
			server.trial?.active
		) {
			await this.revokeOrphan(server, input.subscriptionId ?? null);
			return;
		}
		const alreadyOn =
			server.staticIp === true &&
			recordedSub === (input.subscriptionId ?? null);
		const updated = await this.options.store.update(serverId, {
			$set: {
				"billing.staticIpCheckoutId": null,
				"billing.staticIpRequested": false,
				...(input.subscriptionId
					? { "billing.staticIpSubscriptionId": input.subscriptionId }
					: {}),
				staticIp: true,
			},
		});
		if (alreadyOn || !updated) {
			return;
		}
		const applied = await applyStaticIpToStack(
			{ queue: this.options.queue, store: this.options.store },
			updated,
			"static IP enabled"
		);
		const restart = applied.apply === "restart";
		await logActivity({
			message: restart
				? "Static IP add-on enabled; the server restarts (hibernate + wake) to apply it"
				: "Static IP add-on enabled",
			metadata: { restart, subscriptionId: input.subscriptionId ?? null },
			serverId,
			type: "server.static_ip_enabled",
		});
	}

	/**
	 * v5 B2: the add-on subscription lapsed: turn the Static IP (and
	 * auto-wake) off and apply it (`applyStaticIpToStack`: a running server
	 * restarts once to release the Floating IP, which is no longer paid).
	 * Returns false when `subscriptionId` is not an add-on's.
	 */
	private async lapseStaticIp(
		subscriptionId: string | null,
		reason: string
	): Promise<boolean> {
		if (!subscriptionId) {
			return false;
		}
		const server = await GameServer.findOne({
			"billing.staticIpSubscriptionId": subscriptionId,
		}).exec();
		if (!server) {
			return false;
		}
		const serverId = server._id.toString();
		const updated = await this.options.store.update(serverId, {
			$set: {
				"autoWake.enabled": false,
				"billing.staticIpSubscriptionId": null,
				staticIp: false,
			},
		});
		const applied = updated
			? await applyStaticIpToStack(
					{ queue: this.options.queue, store: this.options.store },
					updated,
					"static IP disabled"
				)
			: null;
		const restart = applied?.apply === "restart";
		await logActivity({
			message: restart
				? `Static IP add-on ended (${reason}); the server restarts (hibernate + wake) to release it, and the address may change on every wake`
				: `Static IP add-on ended (${reason}); the address may change on the next wake`,
			metadata: { restart, subscriptionId },
			serverId,
			type: "server.static_ip_disabled",
		});
		return true;
	}

	/** Subscription lapsed (revoked / past due): suspend and hibernate. */
	async suspend(
		serverIdHint: string | null,
		subscriptionId: string | null,
		reason: string,
		/** The lapse is a failed payment (past due / unpaid), notified as such (v3 F1). */
		paymentFailed = false
	): Promise<void> {
		if (await this.lapseStaticIp(subscriptionId, reason)) {
			return;
		}
		const server = await this.findServer(serverIdHint, subscriptionId);
		if (server && server.billing?.subscriptionId !== subscriptionId) {
			// Only the subscription recorded for this server may suspend it.
			log.warn("lapse event does not match the server's subscription", {
				serverId: server._id.toString(),
				subscriptionId,
			});
			return;
		}
		if (
			!server ||
			["deleted", "deleting", "suspended"].includes(server.status) ||
			server.suspendedAt
		) {
			return;
		}
		const serverId = server._id.toString();
		if (server.status === "pending_payment") {
			return;
		}
		const alreadyHibernated = server.status === "hibernated";
		await this.options.store.update(serverId, {
			$set: {
				desiredState: "hibernated",
				statusMessage: `Suspended: ${reason}`,
				suspendedAt: new Date(),
				...(alreadyHibernated ? { status: "suspended" } : {}),
			},
		});
		if (!alreadyHibernated) {
			await this.options.queue.cancelQueued(
				serverId,
				"Superseded by billing suspension"
			);
			await this.options.queue.enqueue(serverId, "hibernate");
		}
		await logActivity({
			message: `Server suspended: ${reason}`,
			metadata: { paymentFailed, subscriptionId },
			serverId,
			type: "billing.suspended",
		});
	}

	/** Better Auth Polar `webhooks` plugin handlers. */
	webhookHandlers(): PolarWebhookHandlers {
		return {
			onOrderPaid: async (payload) => {
				const order = payload.data;
				await this.markPaid({
					checkoutId: order.checkoutId,
					currentPeriodEnd: order.subscription?.currentPeriodEnd ?? null,
					customerId: order.customerId,
					externalCustomerId: order.customer?.externalId ?? null,
					productId: order.productId,
					serverId:
						metadataServerId(order.metadata) ??
						metadataServerId(order.subscription?.metadata),
					subscriptionId: order.subscriptionId,
				});
			},
			onSubscriptionActive: async (payload) => {
				const sub = payload.data;
				await this.markPaid({
					checkoutId: sub.checkoutId,
					currentPeriodEnd: sub.currentPeriodEnd,
					customerId: sub.customerId,
					externalCustomerId: sub.customer?.externalId ?? null,
					productId: sub.productId,
					serverId: metadataServerId(sub.metadata),
					subscriptionId: sub.id,
				});
			},
			onSubscriptionCanceled: async (payload) => {
				const sub = payload.data;
				const server = await this.findBoundServer(sub.id);
				if (!server) {
					return;
				}
				await GameServer.updateOne(
					{ _id: server._id },
					{ $set: { "billing.currentPeriodEnd": sub.currentPeriodEnd } }
				).exec();
				await logActivity({
					message: sub.cancelAtPeriodEnd
						? `Subscription canceled; the server stays online until ${sub.currentPeriodEnd.toISOString()}`
						: "Subscription canceled",
					metadata: { subscriptionId: sub.id },
					serverId: server._id.toString(),
					type: "billing.canceled",
				});
			},
			onSubscriptionRevoked: async (payload) => {
				const sub = payload.data;
				await this.suspend(
					metadataServerId(sub.metadata),
					sub.id,
					"subscription ended"
				);
			},
			onSubscriptionUncanceled: async (payload) => {
				const sub = payload.data;
				const server = await this.findBoundServer(sub.id);
				if (server) {
					await logActivity({
						message: "Subscription renewed",
						serverId: server._id.toString(),
						type: "billing.uncanceled",
					});
				}
			},
			onSubscriptionUpdated: async (payload) => {
				const sub = payload.data;
				const serverId = metadataServerId(sub.metadata);
				if (LAPSED_STATUSES.has(sub.status)) {
					await this.suspend(
						serverId,
						sub.id,
						`subscription ${sub.status.replace("_", " ")}`,
						PAYMENT_FAILED_STATUSES.has(sub.status)
					);
					return;
				}
				if (sub.status === "active") {
					await this.markPaid({
						checkoutId: sub.checkoutId,
						currentPeriodEnd: sub.currentPeriodEnd,
						customerId: sub.customerId,
						externalCustomerId: sub.customer?.externalId ?? null,
						productId: sub.productId,
						serverId,
						subscriptionId: sub.id,
					});
				}
			},
		};
	}

	/**
	 * Check that a payment event really belongs to this server: the product must
	 * be the server's plan product, the paying customer its owner, and the
	 * subscription/checkout the ones recorded for it. Metadata alone never binds.
	 */
	private verifyBinding(server: GameServerDoc, ev: PaymentEvent): boolean {
		// After a plan change (F6) the subscription carries the new product;
		// accept the plan's and the pending plan's product, and (v4 F10) the
		// product of a trial upgrade's target plan.
		const upgradePlanId = server.trial?.active
			? (server.trial.upgradePlanId ?? null)
			: null;
		const expected = [server.planId, server.pendingPlanId, upgradePlanId]
			.map((planId) => (planId ? this.productIdForPlan(planId) : null))
			.filter((id): id is string => Boolean(id));
		const recordedSub = server.billing?.subscriptionId ?? null;
		const recordedCheckout = server.billing?.checkoutId ?? null;
		let reason: string | null = null;
		if (!(ev.productId && expected.includes(ev.productId))) {
			reason = "product does not match the server's plan";
		} else if (ev.externalCustomerId !== server.userId.toString()) {
			reason = "customer is not the server owner";
		} else if (
			recordedSub &&
			ev.subscriptionId &&
			recordedSub !== ev.subscriptionId
		) {
			reason = "subscription does not match";
		} else if (
			recordedCheckout &&
			ev.checkoutId &&
			recordedCheckout !== ev.checkoutId
		) {
			reason = "checkout does not match";
		}
		if (reason) {
			log.warn("billing event does not match server", {
				checkoutId: ev.checkoutId,
				productId: ev.productId,
				reason,
				serverId: server._id.toString(),
				subscriptionId: ev.subscriptionId,
			});
			return false;
		}
		return true;
	}

	/** Re-fetch the subscription from Polar; true only when it is currently active. */
	private async subscriptionIsLive(
		server: GameServerDoc,
		eventSubscriptionId: string | null | undefined
	): Promise<boolean> {
		const subscriptionId =
			eventSubscriptionId ?? server.billing?.subscriptionId ?? null;
		const { polar } = this.options;
		if (!(polar && subscriptionId)) {
			return false;
		}
		try {
			const live = await polar.subscriptions.get({ id: subscriptionId });
			if (live.status === "active" || live.status === "trialing") {
				return true;
			}
			log.warn("ignoring stale payment event for suspended server", {
				serverId: server._id.toString(),
				status: live.status,
				subscriptionId,
			});
			return false;
		} catch (error) {
			// Fail closed and let Polar retry the webhook rather than wake an unpaid server.
			log.error("subscription lookup failed", {
				error: errorMessage(error),
				serverId: server._id.toString(),
				subscriptionId,
			});
			throw error;
		}
	}

	/** A paid checkout for a server deleted before payment: revoke the orphan subscription. */
	private async revokeOrphan(
		server: GameServerDoc,
		subscriptionId: string | null
	): Promise<void> {
		log.warn("payment for deleted server", {
			serverId: server._id.toString(),
			subscriptionId,
		});
		const { polar } = this.options;
		if (!(polar && subscriptionId)) {
			return;
		}
		try {
			await polar.subscriptions.revoke({ id: subscriptionId });
			await logActivity({
				message: "Subscription revoked: server was deleted before payment",
				metadata: { subscriptionId },
				serverId: server._id.toString(),
				type: "billing.revoked",
			});
		} catch (error) {
			// Duplicate webhooks revoke again; Polar answers 4xx, which is fine.
			log.warn("orphan subscription revoke failed", {
				error: errorMessage(error),
				serverId: server._id.toString(),
				subscriptionId,
			});
		}
	}

	/** The server whose recorded subscription is `subscriptionId` (no metadata fallback). */
	private findBoundServer(
		subscriptionId: string
	): Promise<GameServerDoc | null> {
		return GameServer.findOne({
			"billing.subscriptionId": subscriptionId,
		}).exec();
	}

	private async findServer(
		serverId: string | null,
		subscriptionId: string | null
	): Promise<GameServerDoc | null> {
		// A stored subscription binding always wins over the metadata hint.
		if (subscriptionId) {
			const bySubscription = await this.findBoundServer(subscriptionId);
			if (bySubscription) {
				return bySubscription;
			}
		}
		if (serverId) {
			return this.options.store.findById(serverId);
		}
		return null;
	}
}
