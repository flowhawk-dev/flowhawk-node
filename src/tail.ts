// Per-process tail decision. Spans are buffered per trace until the trace's local root
// (no parent, or a remote parent) ends; then the whole trace is kept or dropped by the
// flow's collection policy and forwarded to the export processor.
import { SpanStatusCode, type Attributes, type Context } from "@opentelemetry/api";
import { hrTimeToMilliseconds } from "@opentelemetry/core";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import type { CollectionPolicy, SdkRemoteConfig } from "@flowhawk/schema";
import { FLOW, spanFailed } from "./tagging";
import { applyAttributeRules, getApplied, policyFor, rateFor, stats } from "./state";

export type KeepReason = "error" | "slow" | "sampled" | "ai";
export type Decision = { keep: false } | { keep: true; reason: KeepReason; sampleRate: number };

/** Deterministic position of a trace id in [0, 1): every service decides the same for a trace. */
export function traceHash(traceId: string): number {
  // The low 52 bits of the (random) trace id; exact in a double.
  return parseInt(traceId.slice(-13), 16) / 2 ** 52;
}

/**
 * The keep/drop decision for one trace. `policy` null means no config yet: keep everything.
 */
export function decide(
  traceId: string,
  spans: readonly ReadableSpan[],
  root: ReadableSpan | undefined,
  policy: CollectionPolicy | null,
  rate: number,
): Decision {
  if (!policy) return { keep: true, reason: "sampled", sampleRate: 1 };
  const errored = spans.some(spanFailed);
  if (!policy.traces.enabled) return errored ? { keep: true, reason: "error", sampleRate: 1 } : { keep: false };
  if (errored && policy.traces.keepErrors) return { keep: true, reason: "error", sampleRate: 1 };
  const slow = policy.traces.keepSlowerThanMs;
  if (root && slow !== undefined && hrTimeToMilliseconds(root.duration) > slow)
    return { keep: true, reason: "slow", sampleRate: 1 };
  if (rate > 0 && traceHash(traceId) < rate)
    return { keep: true, reason: "sampled", sampleRate: Math.max(1, Math.round(1 / rate)) };
  return { keep: false };
}

const AI_OPS = new Set(["execute_tool", "invoke_agent", "create_agent", "invoke_workflow"]);
const AI_KINDS = new Set(["tool", "agent", "workflow"]);
/**
 * Spans of an AI run: model calls (gen_ai spans), and an agent's tool calls and agent spans (the gen_ai conventions,
 * OpenLLMetry's traceloop.span.kind, the Vercel AI SDK's ai.toolCall.name). They are small and carry the AI cost and
 * the steps of an agent run, so each one is kept, at weight 1, whatever the trace's decision. Same rule in every SDK
 * and the collector; agentStepKind() in packages/schema/src/agent-runs.ts reads them.
 */
export const isAiSpan = (s: ReadableSpan) => {
  const a = s.attributes;
  const str = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  return !!(str("gen_ai.system") || str("gen_ai.provider.name") || str("gen_ai.tool.name") || str("ai.toolCall.name") || AI_OPS.has(str("gen_ai.operation.name")) || AI_KINDS.has(str("traceloop.span.kind")));
};

/** The decision for one span of a trace: the trace's, except that model calls are always kept at weight 1. */
export function spanDecision(span: ReadableSpan, d: Decision): Decision {
  if (!isAiSpan(span)) return d;
  return { keep: true, reason: d.keep ? d.reason : "ai", sampleRate: 1 };
}

/** Applies a policy's attribute drop/redact (the default redaction without one) and the decision's tags to a copy of an ended span. */
export function finalize(span: ReadableSpan, policy: CollectionPolicy | null, d: Decision & { keep: true }): ReadableSpan {
  // With no config yet nothing was decided: no keep reason, so a collector with the config tags, samples and fails the span by its rules.
  const attributes: Attributes = { ...span.attributes, SampleRate: String(d.sampleRate), ...(policy ? { "flowhawk.keep_reason": d.reason } : {}) };
  applyAttributeRules(attributes, policy);
  // Ended spans are immutable, so export a plain copy with the new attributes.
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    // A run its step's rules failed (failWhen) is exported as an error, so traces agree with the step metrics.
    status: span.status.code !== SpanStatusCode.ERROR && spanFailed(span) ? { code: SpanStatusCode.ERROR, message: "failed by the step's failWhen rule" } : span.status,
    attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

const isLocalRoot = (s: ReadableSpan) => !s.parentSpanContext || !!s.parentSpanContext.isRemote;

type Pending = { spans: ReadableSpan[]; firstAt: number };

export type TailOptions = {
  /** Most traces buffered at once; the oldest is decided early when exceeded. */
  maxTraces?: number;
  /** Most spans per trace; extra spans are decided as they come. */
  maxSpansPerTrace?: number;
  /** A trace whose root has not ended after this long is decided with what it has. */
  maxAgeMs?: number;
  /** Source of the config (tests pass one in). */
  config?: () => SdkRemoteConfig | undefined;
};

export class TailSampler implements SpanProcessor {
  private readonly pending = new Map<string, Pending>();
  /** Decisions already taken, for spans that end after their root (kept briefly). */
  private readonly decided = new Map<string, { d: Decision; flow?: string; at: number }>();
  private readonly timer: NodeJS.Timeout;
  private readonly maxTraces: number;
  private readonly maxSpans: number;
  private readonly maxAgeMs: number;
  private readonly config: () => SdkRemoteConfig | undefined;

  constructor(private readonly next: SpanProcessor, opts: TailOptions = {}) {
    this.maxTraces = opts.maxTraces ?? 5000;
    this.maxSpans = opts.maxSpansPerTrace ?? 500;
    this.maxAgeMs = opts.maxAgeMs ?? 30_000;
    this.config = opts.config ?? (() => getApplied()?.config);
    this.timer = setInterval(() => this.sweep(), 1000);
    this.timer.unref();
  }

  onStart(span: Span, ctx: Context): void {
    this.next.onStart(span, ctx);
  }

  onEnd(span: ReadableSpan): void {
    const traceId = span.spanContext().traceId;
    const late = this.decided.get(traceId);
    if (late) return this.emit([span], late.d, late.flow);
    let p = this.pending.get(traceId);
    if (!p) {
      if (this.pending.size >= this.maxTraces) this.flushOldest();
      p = { spans: [], firstAt: Date.now() };
      this.pending.set(traceId, p);
    }
    p.spans.push(span);
    if (isLocalRoot(span) || p.spans.length >= this.maxSpans) this.settle(traceId, isLocalRoot(span) ? span : undefined);
  }

  private settle(traceId: string, root: ReadableSpan | undefined): void {
    const p = this.pending.get(traceId);
    if (!p) return;
    this.pending.delete(traceId);
    const cfg = this.config();
    const flowAttr = (root ?? p.spans.find((s) => s.attributes[FLOW]))?.attributes[FLOW];
    const flow = typeof flowAttr === "string" ? flowAttr : undefined;
    const d = decide(traceId, p.spans, root, policyFor(flow, cfg), rateFor(flow, cfg));
    this.decided.set(traceId, { d, flow, at: Date.now() });
    if (this.decided.size > this.maxTraces * 4) this.decided.delete(this.decided.keys().next().value!);
    this.emit(p.spans, d, flow);
  }

  private emit(spans: ReadableSpan[], d: Decision, flow: string | undefined): void {
    const policy = policyFor(flow, this.config());
    for (const s of spans) {
      const sd = spanDecision(s, d);
      if (!sd.keep) {
        stats.dropped++;
        continue;
      }
      stats.kept++;
      this.next.onEnd(finalize(s, policy, sd));
    }
  }

  private flushOldest(): void {
    const oldest = this.pending.keys().next().value; // Map keeps insertion order
    if (oldest !== undefined) this.settle(oldest, undefined);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [id, p] of this.pending) if (now - p.firstAt > this.maxAgeMs) this.settle(id, undefined);
    for (const [id, x] of this.decided) if (now - x.at > this.maxAgeMs) this.decided.delete(id);
  }

  /** Number of traces currently buffered (tests). */
  get buffered(): number {
    return this.pending.size;
  }

  async forceFlush(): Promise<void> {
    for (const id of [...this.pending.keys()]) this.settle(id, undefined);
    await this.next.forceFlush();
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    await this.forceFlush();
    await this.next.shutdown();
  }
}
