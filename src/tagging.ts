// Business-flow tagging: which flow and step every span belongs to.
// A span inherits business.flow/business.step from its parent span (same process) or from
// baggage (another process). A span that inherits nothing and matches a step itself is an entry
// (business.entry="true"), and so is a server request or queue consumer that inherits a flow and matches a later step
// of it (handoffStep: the flow moved on to another service). Entries get the step metrics; an entry that continued a
// flow also records the time since the flow started (business.flow.elapsed), the flow's end-to-end time so far.
import {
  propagation,
  trace,
  SpanKind,
  SpanStatusCode,
  type Context,
  type Counter,
  type Histogram,
  type TextMapGetter,
  type TextMapPropagator,
  type TextMapSetter,
} from "@opentelemetry/api";
import { W3CBaggagePropagator, hrTimeToMilliseconds } from "@opentelemetry/core";
import { AlwaysOnSampler, type ReadableSpan, type Span, type SpanProcessor } from "@opentelemetry/sdk-trace";
import { FLOW_START, entryMatch, flowElapsedMs, handoffStep, matchStep, parseFlowStart, stepFailed, type FlowStep, type SpanFacts, type SpanKindName } from "@flowhawk/schema";
import { getApplied, policyFor } from "./state";

/**
 * Every span records, whatever the caller decided: with OpenTelemetry's default (parent-based) sampler a request whose
 * caller sent `traceparent ...-00` records nothing, so a caller sampling 10% would hide 90% of this service's requests
 * from the flow numbers. The tail sampler decides what is kept; step metrics count every request. Same in every SDK.
 */
export const SAMPLER = new AlwaysOnSampler();

export const FLOW = "business.flow";
export const STEP = "business.step";
export const ENTRY = "business.entry";

// trace id -> the span that stands for the request in this process: its entry span when it has one, else the first
// span this process started for the trace (a server request, a consumer, a job). setCustomer() and recordError()
// write there, because that is the span the customer page and the flow's failure count read. Same in every SDK.
const requests = new Map<string, Span>();
/** The span held for a trace's request in this process, while it is open. */
export const requestSpanOf = (traceId: string): Span | undefined => requests.get(traceId);
function rememberRequest(span: Span, entry: boolean): void {
  const parent = span.parentSpanContext;
  if (entry || !parent || parent.isRemote) requests.set(span.spanContext().traceId, span);
}

/** A span's flow and step, when the flow started (epoch ms, if known) and whether this span continued it into a new step. */
export type SpanFlow = FlowStep & { start?: number; handoff?: boolean };

/** spanId -> flow/step for spans still open in this process. */
const open = new Map<string, SpanFlow>();
/**
 * Recently ended spans. Code keeps running in a span's context after the span ends (an Express handler continues
 * after its middleware span closed, across awaits), and logs and metrics written there still belong to the flow.
 */
const ended = new Map<string, SpanFlow>();
const ENDED_MAX = 10_000;

/**
 * Entry spans that ended without an error status but that their step's `failWhen` rules count as failed (a 402, an
 * outcome the app set). The tail decision keeps them as errors and they are exported with an error status, so traces
 * agree with the step metrics. Bounded like `ended`.
 */
const failedByRule = new Set<string>();

/** A span is failed when marked as an error, or when its step's rules failed it (see failedByRule). */
export function spanFailed(span: Pick<ReadableSpan, "status" | "spanContext">): boolean {
  return span.status.code === SpanStatusCode.ERROR || failedByRule.has(span.spanContext().spanId);
}

export function flowOfSpan(spanId: string | undefined): SpanFlow | undefined {
  return spanId ? (open.get(spanId) ?? ended.get(spanId)) : undefined;
}

/** Flow/step of the active span in a context (used by the logger and the propagator). */
export function flowOfContext(ctx: Context): SpanFlow | undefined {
  return flowOfSpan(trace.getSpanContext(ctx)?.spanId);
}

function fromBaggage(ctx: Context): SpanFlow | undefined {
  const b = propagation.getBaggage(ctx);
  const flow = b?.getEntry(FLOW)?.value;
  const step = b?.getEntry(STEP)?.value;
  if (!flow || !step) return undefined;
  const start = parseFlowStart(b?.getEntry(FLOW_START)?.value, Date.now());
  return start === undefined ? { flow, step } : { flow, step, start };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Facts for matchStep from a span's start-time attributes. */
export function spanFacts(span: Pick<ReadableSpan, "name" | "attributes">, service: string): SpanFacts {
  const a = span.attributes;
  const method = str(a["http.request.method"]) ?? str(a["http.method"]);
  const path = (str(a["url.path"]) ?? str(a["http.target"]))?.split("?")[0];
  const queue = str(a["messaging.destination.name"]) ?? str(a["messaging.destination"]);
  return { service, method, path, spanName: span.name, queue, attributes: stringAttributes(a) };
}

/** Start-time attributes as strings for `where` matches: strings as they are, numbers and booleans printed, arrays left out. */
export function stringAttributes(a: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(a)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
  }
  return out;
}

const KIND_NAME: Record<SpanKind, SpanKindName> = {
  [SpanKind.SERVER]: "server",
  [SpanKind.CLIENT]: "client",
  [SpanKind.PRODUCER]: "producer",
  [SpanKind.CONSUMER]: "consumer",
  [SpanKind.INTERNAL]: "internal",
};

/**
 * Spans that may take every kind of match when they inherit no flow: a server request, a queue consumer, or a root
 * internal span (a job, a CLI command, a pipeline run). An internal span inside a request takes spanName / where
 * matches only (entryMatch in @flowhawk/schema). Every SDK and the collector use the same rule.
 */
export function entryKind(kind: SpanKind, hasParent: boolean): boolean {
  return entryMatch(KIND_NAME[kind], hasParent) === "all";
}

type Instruments = { duration: Histogram; requests: Counter; elapsed?: Histogram };

export class FlowTagger implements SpanProcessor {
  constructor(
    private readonly service: string,
    private readonly instruments: () => Instruments | undefined,
  ) {}

  onStart(span: Span, parentContext: Context): void {
    if (span.kind === SpanKind.CLIENT && (span.attributes["db.system"] || span.attributes["db.system.name"]) && !span.attributes["code.file.path"]) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 50; // instrumentation and async frames come first
      const frames = appFrames(new Error().stack);
      Error.stackTraceLimit = limit;
      const at = pickFrame(frames);
      if (at) {
        span.setAttribute("code.file.path", at.file);
        span.setAttribute("code.line.number", at.line);
        span.setAttribute("code.stacktrace", frames.map((f) => `${f.file}:${f.line}`).join("\n"));
      }
    }
    const spanId = span.spanContext().spanId;
    const startMs = hrTimeToMilliseconds(span.startTime);
    const inherited = flowOfSpan(span.parentSpanContext?.spanId) ?? fromBaggage(parentContext);
    const ownFlow = str(span.attributes[FLOW]);
    const ownStep = str(span.attributes[STEP]);
    if (ownFlow && ownStep) {
      // Set explicitly (withStep): already an entry. It continues the flow it runs in when that is the same flow.
      const cont = inherited?.flow === ownFlow && inherited.step !== ownStep && inherited.start !== undefined;
      open.set(spanId, { flow: ownFlow, step: ownStep, start: cont ? inherited.start : startMs, handoff: cont });
      rememberRequest(span, true);
      return;
    }
    // Matching needs the business map; until a config arrives nothing is matched.
    const map = getApplied()?.config.map;
    let fs: SpanFlow | undefined = inherited;
    let entry = false;
    if (inherited) {
      const next = map ? handoffStep(map, inherited, KIND_NAME[span.kind], spanFacts(span, this.service)) : null;
      if (next) {
        fs = { ...next, start: inherited.start, handoff: inherited.start !== undefined };
        entry = true;
      } else fs = { flow: inherited.flow, step: inherited.step, start: inherited.start };
    } else {
      const may = map ? entryMatch(KIND_NAME[span.kind], !!span.parentSpanContext) : "none";
      const m = map && may !== "none" ? matchStep(map, spanFacts(span, this.service), may === "inner") : null;
      if (m) {
        fs = { ...m, start: startMs };
        entry = true;
      }
    }
    rememberRequest(span, entry);
    if (!fs) return;
    span.setAttribute(FLOW, fs.flow);
    span.setAttribute(STEP, fs.step);
    if (entry) span.setAttribute(ENTRY, "true");
    open.set(spanId, fs);
  }

  onEnd(span: ReadableSpan): void {
    const spanId = span.spanContext().spanId;
    const fs = open.get(spanId);
    open.delete(spanId);
    const traceId = span.spanContext().traceId;
    if (requests.get(traceId)?.spanContext().spanId === spanId) requests.delete(traceId);
    if (fs) {
      ended.set(spanId, fs);
      if (ended.size > ENDED_MAX) ended.delete(ended.keys().next().value!);
    }
    if (span.attributes[ENTRY] !== "true") return;
    const flow = String(span.attributes[FLOW]);
    const step = String(span.attributes[STEP]);
    const error = span.status.code === SpanStatusCode.ERROR;
    const map = getApplied()?.config.map;
    const failed = map ? stepFailed(map, { flow, step }, stringAttributes(span.attributes), error) : error;
    if (failed && !error) {
      failedByRule.add(spanId);
      if (failedByRule.size > ENDED_MAX) failedByRule.delete(failedByRule.values().next().value!);
    }
    if (policyFor(flow)?.metrics.enabled === false) return;
    const ins = this.instruments();
    if (!ins) return;
    const attrs = {
      [FLOW]: flow,
      [STEP]: step,
      status: failed ? "error" : "ok",
    };
    ins.duration.record(hrTimeToMilliseconds(span.duration), attrs);
    ins.requests.add(1, attrs);
    if (fs?.handoff && fs.start !== undefined) ins.elapsed?.record(flowElapsedMs(fs.start, hrTimeToMilliseconds(span.endTime)), attrs);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
  shutdown(): Promise<void> {
    open.clear();
    ended.clear();
    failedByRule.clear();
    return Promise.resolve();
  }
}

/**
 * W3C baggage propagator that also writes business.flow/business.step for the current span,
 * so the next service inherits the flow. Use it instead of (not next to) W3CBaggagePropagator.
 */
export class BusinessBaggagePropagator implements TextMapPropagator {
  private readonly inner = new W3CBaggagePropagator();

  inject(ctx: Context, carrier: unknown, setter: TextMapSetter): void {
    const fs = flowOfContext(ctx);
    if (fs) {
      let bag = (propagation.getBaggage(ctx) ?? propagation.createBaggage())
        .setEntry(FLOW, { value: fs.flow })
        .setEntry(STEP, { value: fs.step });
      bag = fs.start !== undefined ? bag.setEntry(FLOW_START, { value: String(Math.round(fs.start)) }) : bag.removeEntry(FLOW_START);
      ctx = propagation.setBaggage(ctx, bag);
    }
    this.inner.inject(ctx, carrier, setter);
  }

  extract(ctx: Context, carrier: unknown, getter: TextMapGetter): Context {
    return this.inner.extract(ctx, carrier, getter);
  }

  fields(): string[] {
    return this.inner.fields();
  }
}

let codeSkip: string[] = [];
/** Path fragments of the app's own query helpers, skipped when picking a query's code location (FLOWHAWK_CODE_SKIP). */
export function setCodeSkip(paths: string[]): void {
  codeSkip = paths.map((p) => p.trim()).filter(Boolean);
}

/** The innermost frame outside the skipped helpers, or the innermost frame when all are skipped. */
export function pickFrame<F extends { file: string }>(frames: F[]): F | undefined {
  return frames.find((f) => !codeSkip.some((p) => f.file.includes(p))) ?? frames[0];
}

/** Up to `max` stack frames in the app's own code (not node internals, dependencies or this SDK), innermost first, relative to the app root. */
export function appFrames(stack: string | undefined, cwd = process.cwd(), max = 3): { file: string; line: number }[] {
  const out: { file: string; line: number }[] = [];
  const root = cwd.replace(/\\/g, "/").replace(/\/$/, "") + "/";
  for (const l of (stack ?? "").split("\n").slice(1)) {
    const m = l.match(/\(?((?:file:\/\/)?[^()\s]+):(\d+):\d+\)?\s*$/);
    if (!m) continue;
    const file = m[1]!.replace(/^file:\/\//, "").replace(/\\/g, "/");
    if (file.startsWith("node:") || file.includes("/node_modules/") || /\/sdk-node\/(?:src|dist)\/(?![^/]*\.test\.)/.test(file) || !file.includes("/")) continue;
    out.push({ file: file.startsWith(root) ? file.slice(root.length) : file, line: Number(m[2]) });
    if (out.length >= max) break;
  }
  return out;
}
