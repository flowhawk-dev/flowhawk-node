// Continues traces started by Sentry's SDKs (the mobile SDKs, or a web app on @sentry/browser), which send
// `sentry-trace: <trace id>-<span id>[-<sampled>]` instead of W3C traceparent. The trace ids are the same
// 32-hex ids the server stores for Sentry events, so the phone's transaction and this service's spans join.
import { trace, TraceFlags, type Context, type TextMapGetter, type TextMapPropagator } from "@opentelemetry/api";

const SENTRY_TRACE = /^([0-9a-f]{32})-([0-9a-f]{16})(?:-([01]))?$/;

/**
 * The trace and span id of a sentry-trace header, or null when it isn't one (pinned by
 * packages/schema/sentry-trace-vectors.json in every SDK).
 */
export function parseSentryTrace(header: string | undefined): { traceId: string; spanId: string } | null {
  const m = SENTRY_TRACE.exec((header ?? "").trim().toLowerCase());
  if (!m || /^0+$/.test(m[1]!) || /^0+$/.test(m[2]!)) return null;
  return { traceId: m[1]!, spanId: m[2]! };
}

/**
 * Extracts sentry-trace as the remote parent. Listed before the W3C propagator, so a traceparent sent too wins.
 * The parent always counts as sampled: Flowhawk's sampling decides what is kept, not the app's tracesSampleRate.
 * Injects nothing (outgoing calls carry traceparent). Sentry's `baggage` entries pass through the baggage propagator.
 */
export class SentryTracePropagator implements TextMapPropagator {
  inject(): void {}

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    const raw = getter.get(carrier, "sentry-trace");
    const ids = parseSentryTrace(Array.isArray(raw) ? raw[0] : raw);
    if (!ids) return ctx;
    return trace.setSpanContext(ctx, { ...ids, traceFlags: TraceFlags.SAMPLED, isRemote: true });
  }

  fields(): string[] {
    return [];
  }
}
