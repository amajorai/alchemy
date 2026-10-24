/** Agent build version reported in the tunnel `hello` frame. */
export const AGENT_VERSION = "0.1.0";

/**
 * Content hash of the agent bundle (v4 F4): `process.env.AGENT_BUILD_ID`
 * is replaced by a constant when packages/infra bundles the agent; unset
 * (undefined) when running from source.
 */
export const AGENT_BUILD_ID: string | undefined =
	process.env.AGENT_BUILD_ID?.trim().slice(0, 64) || undefined;
