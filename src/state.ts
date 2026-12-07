// The remote config currently applied in this process. Replaced atomically (one reference swap)
// by the control client; everything else reads it through these helpers.
import type { Attributes } from "@opentelemetry/api";
import { DEFAULT_REDACT_ATTRIBUTES, type CollectionPolicy, type SdkRemoteConfig } from "@flowhawk/schema";

export type Applied = { hash: string; config: SdkRemoteConfig };

let applied: Applied | null = null;

export function setApplied(next: Applied | null): void {
  applied = next;
}

export function getApplied(): Applied | null {
  return applied;
}

/** Policy for a flow, or the default policy for unmatched spans. Null until a config arrives. */
export function policyFor(flow: string | undefined, cfg: SdkRemoteConfig | undefined = applied?.config): CollectionPolicy | null {
  if (!cfg) return null;
  return (flow && cfg.policies[flow]) || cfg.defaultPolicy;
}

/**
 * Applies a policy's attribute drop/redact in place. With no policy (no config yet, or the control
 * plane unreachable) the built-in default redaction still applies: redaction fails closed.
 */
export function applyAttributeRules(attributes: Attributes, policy: CollectionPolicy | null): void {
  for (const k of policy?.attributes.drop ?? []) delete attributes[k];
  for (const k of policy ? policy.attributes.redact : DEFAULT_REDACT_ATTRIBUTES) if (k in attributes) attributes[k] = "[redacted]";
}

/** Effective trace sample rate: the policy's rate or an active boost, whichever is higher. */
export function rateFor(flow: string | undefined, cfg: SdkRemoteConfig | undefined = applied?.config, now = Date.now()): number {
  const p = policyFor(flow, cfg);
  if (!p || !cfg) return 1; // no config yet: keep everything
  const boost = flow ? cfg.boosts[flow] : undefined;
  const boosted = boost && Date.parse(boost.until) > now ? boost.rate : 0;
  return Math.min(1, Math.max(p.traces.sampleRate, boosted));
}

/** Counters reported in the control-plane health message. */
export const stats = { kept: 0, dropped: 0 };
