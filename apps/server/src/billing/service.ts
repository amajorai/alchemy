import type { PolarWebhookHandlers } from "@alchemy/auth";
import type { PolarClient } from "@alchemy/auth/lib/payments";
import {
	GameServer,
	type GameServerDoc,
} from "@alchemy/db/models/game-server.model";
import { getPlan } from "@alchemy/shared/plans";

import type { BillingMode } from "../config";
import { ApiHttpError, serviceUnavailable } from "../lib/errors";
import { createLogger, errorMessage } from "../lib/logger";
import type { JobQueue } from "../provisioner/queue";
import { logActivity } from "../services/activity";
import type { ServerStore } from "../services/server-store";

const log = createLogger("billing");

/** Subscription statuses that lock the server (suspend + hibernate). */
const LAPSED_STATUSES = new Set([
	"past_due",
	"unpaid",
	"canceled",
	"incomplete_expired",
]);

export interface BillingServiceOptions {
	mode: BillingMode;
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

type MetadataValue = string | number | boolean | Date | null | undefined;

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

/** Polar checkout, subscription lifecycle webhooks and cancellation. */
export class BillingService {
	readonly mode: BillingMode;
	private readonly options: BillingServiceOptions;

	constructor(options: BillingServiceOptions) {
		this.mode = options.mode;
		this.options = options;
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

	/** Create a Polar checkout for a pending server. */
	async createCheckout(
		server: GameServerDoc,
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

	/** Revoke the server's subscription immediately (on delete). Never throws. */
	async cancel(server: GameServerDoc): Promise<void> {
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
	async markPaid(input: {
		checkoutId?: string | null;
		currentPeriodEnd?: Date | null;
		customerId?: string | null;
		serverId: string | null;
		subscriptionId?: string | null;
	}): Promise<void> {
		const server = await this.findServer(
			input.serverId,
			input.subscriptionId ?? null
		);
		if (
			!server ||
			server.status === "deleted" ||
			server.status === "deleting"
		) {
			log.warn("payment for unknown or deleted server", {
				serverId: input.serverId,
				subscriptionId: input.subscriptionId,
			});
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
				metadata: input,
				serverId,
				type: "billing.paid",
			});
			return;
		}
		if (server.suspendedAt) {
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

	/** Subscription lapsed (revoked / past due): suspend and hibernate. */
	async suspend(
		serverIdHint: string | null,
		subscriptionId: string | null,
		reason: string
	): Promise<void> {
		const server = await this.findServer(serverIdHint, subscriptionId);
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
			metadata: { subscriptionId },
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
					serverId: metadataServerId(sub.metadata),
					subscriptionId: sub.id,
				});
			},
			onSubscriptionCanceled: async (payload) => {
				const sub = payload.data;
				const server = await this.findServer(
					metadataServerId(sub.metadata),
					sub.id
				);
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
				const server = await this.findServer(
					metadataServerId(sub.metadata),
					sub.id
				);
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
						`subscription ${sub.status.replace("_", " ")}`
					);
					return;
				}
				if (sub.status === "active") {
					await this.markPaid({
						currentPeriodEnd: sub.currentPeriodEnd,
						customerId: sub.customerId,
						serverId,
						subscriptionId: sub.id,
					});
				}
			},
		};
	}

	private async findServer(
		serverId: string | null,
		subscriptionId: string | null
	): Promise<GameServerDoc | null> {
		if (serverId) {
			const byId = await this.options.store.findById(serverId);
			if (byId) {
				return byId;
			}
		}
		if (subscriptionId) {
			return GameServer.findOne({
				"billing.subscriptionId": subscriptionId,
			}).exec();
		}
		return null;
	}
}
