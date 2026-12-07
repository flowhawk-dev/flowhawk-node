import { test } from "node:test";
import assert from "node:assert/strict";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, logs, propagation, trace, type Context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { DEFAULT_REDACT_ATTRIBUTES, defaultPolicy, type BusinessMap, type CollectionPolicy, type SdkRemoteConfig } from "@flowhawk/schema";
import { decide, finalize, spanDecision, traceHash, TailSampler } from "./tail";
import { BusinessBaggagePropagator, FlowTagger, SAMPLER, appFrames, pickFrame, setCodeSkip } from "./tagging";
import { setApplied } from "./state";
import { logger } from "./logger";

const map: BusinessMap = {
  flows: [
    {
      id: "checkout",
      name: "Checkout",
      criticality: "critical",
      steps: [
        { id: "place-order", name: "Place order", match: [{ route: "POST /checkout" }] },
        { id: "create-order", name: "Create order", match: [{ service: "orders", route: "POST /orders" }] },
      ],
    },
  ],
};
const policy: CollectionPolicy = { ...defaultPolicy("checkout", "critical"), traces: { enabled: true, sampleRate: 0.25, keepErrors: true, keepSlowerThanMs: 1000 } };
const cfg: SdkRemoteConfig = { map, policies: { checkout: policy }, defaultPolicy: defaultPolicy("default", "background"), boosts: {} };

/** A minimal ended span for the decision functions. */
function fake(o: { traceId?: string; ms?: number; error?: boolean; attrs?: Record<string, string>; parent?: string }): ReadableSpan {
  const traceId = o.traceId ?? "0af7651916cd43dd8448eb211c80319c";
  const ms = o.ms ?? 10;
  return {
    name: "x",
    kind: SpanKind.SERVER,
    spanContext: () => ({ traceId, spanId: Math.random().toString(16).slice(2, 18).padEnd(16, "0"), traceFlags: 1 }),
    parentSpanContext: o.parent ? { traceId, spanId: o.parent, traceFlags: 1 } : undefined,
    startTime: [0, 0],
    endTime: [0, ms * 1e6],
    duration: [Math.floor(ms / 1000), (ms % 1000) * 1e6],
    status: { code: o.error ? SpanStatusCode.ERROR : SpanStatusCode.UNSET },
    attributes: { "business.flow": "checkout", ...o.attrs },
    links: [],
    events: [],
    ended: true,
    resource: undefined as never,
    instrumentationScope: { name: "t" },
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

// Trace ids whose hash lands low / high.
const low = "0af7651916cd43dd8000000000000001";
const high = "0af7651916cd43ddffffffffffffffff";

test("errors are kept with SampleRate 1", () => {
  const s = fake({ traceId: high, error: true });
  assert.deepEqual(decide(high, [s], s, policy, 0.25), { keep: true, reason: "error", sampleRate: 1 });
});

test("model calls are kept at weight 1 whatever the trace's decision", () => {
  const ai = fake({ traceId: high, attrs: { "gen_ai.system": "anthropic" } });
  const plain = fake({ traceId: high });
  const dropped = decide(high, [ai, plain], undefined, policy, 0.25);
  assert.equal(dropped.keep, false);
  assert.deepEqual(spanDecision(ai, dropped), { keep: true, reason: "ai", sampleRate: 1 });
  assert.deepEqual(spanDecision(plain, dropped), { keep: false });
  // In a sampled trace the model call still counts once, or it would be counted twice next to the dropped ones.
  const sampled = decide(low, [fake({ traceId: low })], undefined, policy, 0.25);
  assert.deepEqual(spanDecision(fake({ traceId: low, attrs: { "gen_ai.provider.name": "openai" } }), sampled), { keep: true, reason: "sampled", sampleRate: 1 });
});

test("an agent's tool calls and agent spans are kept like model calls", () => {
  const dropped = decide(high, [fake({ traceId: high })], undefined, policy, 0.25);
  const runSpans: Record<string, string>[] = [{ "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order" }, { "gen_ai.operation.name": "invoke_agent" }, { "traceloop.span.kind": "tool" }, { "ai.toolCall.name": "search" }];
  for (const attrs of runSpans)
    assert.deepEqual(spanDecision(fake({ traceId: high, attrs }), dropped), { keep: true, reason: "ai", sampleRate: 1 }, JSON.stringify(attrs));
  assert.deepEqual(spanDecision(fake({ traceId: high, attrs: { "traceloop.span.kind": "task" } }), dropped), { keep: false });
});

test("slow traces are kept", () => {
  const s = fake({ traceId: high, ms: 1500 });
  assert.deepEqual(decide(high, [s], s, policy, 0.25), { keep: true, reason: "slow", sampleRate: 1 });
});

test("ordinary traces are sampled by a deterministic trace id hash", () => {
  assert.equal(traceHash(low), traceHash(low));
  assert.ok(traceHash(low) < 0.01 && traceHash(high) > 0.99);
  const a = fake({ traceId: low });
  const b = fake({ traceId: high });
  assert.deepEqual(decide(low, [a], a, policy, 0.25), { keep: true, reason: "sampled", sampleRate: 4 });
  assert.deepEqual(decide(high, [b], b, policy, 0.25), { keep: false });
  // Same answer on every call (every service decides the same).
  for (let i = 0; i < 5; i++) assert.equal(decide(low, [a], a, policy, 0.25).keep, true);
});

test("SampleRate is round(1/rate)", () => {
  const a = fake({ traceId: low });
  assert.deepEqual(decide(low, [a], a, policy, 0.3), { keep: true, reason: "sampled", sampleRate: 3 });
  assert.deepEqual(decide(low, [a], a, policy, 1), { keep: true, reason: "sampled", sampleRate: 1 });
});

test("no config keeps everything; traces.enabled=false keeps only errors", () => {
  const a = fake({ traceId: high });
  assert.equal(decide(high, [a], a, null, 1).keep, true);
  const off = { ...policy, traces: { ...policy.traces, enabled: false } };
  assert.equal(decide(low, [a], a, off, 1).keep, false);
  const e = fake({ traceId: high, error: true });
  assert.equal(decide(high, [e], e, off, 1).keep, true);
});

test("finalize drops, redacts and tags", () => {
  const p = { ...policy, attributes: { drop: ["secret"], redact: ["user.email"] } };
  const s = finalize(fake({ attrs: { "user.email": "a@b.c", secret: "x", keep: "y" } }), p, { keep: true, reason: "sampled", sampleRate: 4 });
  assert.equal(s.attributes["user.email"], "[redacted]");
  assert.equal(s.attributes.secret, undefined);
  assert.equal(s.attributes.keep, "y");
  assert.equal(s.attributes.SampleRate, "4");
  assert.equal(s.attributes["flowhawk.keep_reason"], "sampled");
  // no config yet: nothing was decided, so no keep reason and a collector applies its rules
  const early = finalize(fake({ attrs: { keep: "y" } }), null, { keep: true, reason: "sampled", sampleRate: 1 });
  assert.equal(early.attributes.SampleRate, "1");
  assert.equal(early.attributes["flowhawk.keep_reason"], undefined);
});

const secrets = { "user.email": "a@b.c", "card.number": "4242424242424242", "http.request.header.authorization": "Bearer s3cret", "http.request.header.cookie": "sid=s3cret", "http.response.header.set-cookie": "sid=s3cret", "http.request.header.x-api-key": "s3cret", keep: "y" };

test("with no policy loaded, spans and logs still get the default redaction", async () => {
  // finalize without a policy
  const s = finalize(fake({ attrs: secrets }), null, { keep: true, reason: "sampled", sampleRate: 1 });
  for (const k of DEFAULT_REDACT_ATTRIBUTES) assert.equal(s.attributes[k], "[redacted]", k);
  assert.equal(s.attributes.keep, "y");

  // the tail sampler with no config (before the first poll, or dropped as stale)
  const out: ReadableSpan[] = [];
  const next = { onStart() {}, onEnd: (x: ReadableSpan) => void out.push(x), forceFlush: async () => {}, shutdown: async () => {} };
  const ts = new TailSampler(next, { config: () => undefined });
  ts.onEnd(fake({ traceId: high, attrs: secrets }));
  assert.equal(out.length, 1);
  for (const k of DEFAULT_REDACT_ATTRIBUTES) assert.equal(out[0]!.attributes[k], "[redacted]", k);
  assert.equal(out[0]!.attributes.keep, "y");
  await ts.shutdown();

  // the logger with no config
  setApplied(null);
  const exp = new InMemoryLogRecordExporter();
  const lp = new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter: exp })] });
  logs.setGlobalLoggerProvider(lp);
  try {
    logger.info("checkout started", secrets);
    const recs = exp.getFinishedLogRecords();
    assert.equal(recs.length, 1);
    for (const k of DEFAULT_REDACT_ATTRIBUTES) assert.equal(recs[0]!.attributes[k], "[redacted]", k);
    assert.equal(recs[0]!.attributes.keep, "y");
  } finally {
    logs.disable();
    await lp.shutdown();
  }
});

test("tail sampler buffers until the local root ends and keeps the whole trace", async () => {
  const out: ReadableSpan[] = [];
  const next = { onStart() {}, onEnd: (s: ReadableSpan) => void out.push(s), forceFlush: async () => {}, shutdown: async () => {} };
  const ts = new TailSampler(next, { config: () => cfg });
  ts.onEnd(fake({ traceId: high, parent: "aaaaaaaaaaaaaaaa", error: true })); // local child, errored
  assert.equal(out.length, 0);
  assert.equal(ts.buffered, 1);
  ts.onEnd(fake({ traceId: high })); // root
  assert.equal(out.length, 2);
  assert.ok(out.every((s) => s.attributes["flowhawk.keep_reason"] === "error"));
  await ts.shutdown();
});

test("flow tagging: entry match, inheritance from parent span and from baggage", async () => {
  setApplied({ hash: "h1", config: cfg });
  const exp = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("web", () => undefined), new SimpleSpanProcessor({ exporter: exp })] });
  const tracer = provider.getTracer("t");

  const root = tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/checkout" } }, ROOT_CONTEXT);
  const ctx: Context = trace.setSpan(ROOT_CONTEXT, root);
  const child = tracer.startSpan("db", { kind: SpanKind.CLIENT }, ctx);
  // Propagation: the child's context injects business baggage.
  const carrier: Record<string, string> = {};
  new BusinessBaggagePropagator().inject(trace.setSpan(ROOT_CONTEXT, child), carrier, { set: (c, k, v) => ((c as Record<string, string>)[k] = v) });
  assert.match(carrier.baggage ?? "", /business\.flow=checkout/);
  child.end();
  root.end();

  // Downstream service: a SERVER span inherits checkout via baggage and matches the flow's next step, so it enters
  // create-order and keeps the flow's start time; a gateway that matches the step it inherited stays in it.
  const start = Date.now() - 1500;
  const bag = propagation.createBaggage({ "business.flow": { value: "checkout" }, "business.step": { value: "place-order" }, "business.flow.start": { value: String(start) } });
  const orders = new TracerProvider({ spanProcessors: [new FlowTagger("orders", () => undefined), new SimpleSpanProcessor({ exporter: exp })] });
  const remote = orders.getTracer("t").startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/orders" } }, propagation.setBaggage(ROOT_CONTEXT, bag));
  const out: Record<string, string> = {};
  new BusinessBaggagePropagator().inject(trace.setSpan(ROOT_CONTEXT, remote), out, { set: (c, k, v) => ((c as Record<string, string>)[k] = v) });
  assert.match(out.baggage ?? "", /business\.step=create-order/);
  assert.match(out.baggage ?? "", new RegExp(`business\\.flow\\.start=${start}`));
  remote.end();
  const gateway = tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/checkout" } }, propagation.setBaggage(ROOT_CONTEXT, bag));
  gateway.end();

  const [c, r, d, g] = exp.getFinishedSpans();
  assert.match(carrier.baggage ?? "", /business\.flow\.start=\d+/);
  assert.deepEqual([r!.attributes["business.flow"], r!.attributes["business.step"], r!.attributes["business.entry"]], ["checkout", "place-order", "true"]);
  assert.deepEqual([c!.attributes["business.flow"], c!.attributes["business.step"], c!.attributes["business.entry"]], ["checkout", "place-order", undefined]);
  assert.deepEqual([d!.attributes["business.step"], d!.attributes["business.entry"]], ["create-order", "true"]);
  assert.deepEqual([g!.attributes["business.step"], g!.attributes["business.entry"]], ["place-order", undefined]);
  await orders.shutdown();
  setApplied(null);
  await provider.shutdown();
});

test("end-to-end time: a step entry that continued a flow records the time since the flow started", async () => {
  setApplied({ hash: "h1", config: cfg });
  const recorded: { name: string; value: number; attrs: Record<string, unknown> }[] = [];
  const hist = (name: string) => ({ record: (value: number, attrs?: Record<string, unknown>) => recorded.push({ name, value, attrs: attrs ?? {} }) });
  const ins = { duration: hist("duration"), requests: { add: () => {} }, elapsed: hist("elapsed") } as never;
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("orders", () => ins)] });
  const tracer = provider.getTracer("t");
  // The first step: an entry, but nothing to continue, so no end-to-end time.
  tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/checkout" } }, ROOT_CONTEXT).end();
  assert.deepEqual(recorded.map((r) => r.name), ["duration"]);
  // The next step in this service, 2 s after the flow started upstream.
  const start = Date.now() - 2000;
  const bag = propagation.createBaggage({ "business.flow": { value: "checkout" }, "business.step": { value: "place-order" }, "business.flow.start": { value: String(start) } });
  tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/orders" } }, propagation.setBaggage(ROOT_CONTEXT, bag)).end();
  const e = recorded.find((r) => r.name === "elapsed");
  assert.ok(e && e.value >= 2000 && e.value < 10_000, String(e?.value));
  assert.deepEqual(e.attrs, { "business.flow": "checkout", "business.step": "create-order", status: "ok" });
  // Baggage from an older SDK without a start: the step still moves on, without an end-to-end time.
  recorded.length = 0;
  const old = propagation.createBaggage({ "business.flow": { value: "checkout" }, "business.step": { value: "place-order" } });
  tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/orders" } }, propagation.setBaggage(ROOT_CONTEXT, old)).end();
  assert.deepEqual(recorded.map((r) => r.name), ["duration"]);
  setApplied(null);
  await provider.shutdown();
});

// Same cases in every SDK and the collector: a consumer and a root internal span enter steps; a nested internal span
// enters by span name or attributes (not by route or queue); a client span never does.
const jobsMap: BusinessMap = {
  flows: [
    {
      id: "fulfilment",
      name: "Fulfilment",
      criticality: "important",
      steps: [
        { id: "ship", name: "Ship", match: [{ queue: "orders.paid" }] },
        { id: "export", name: "Export", match: [{ spanName: "export-orders" }] },
      ],
    },
  ],
};

test("flow tagging: queue consumers and root internal spans (jobs) are entries", async () => {
  setApplied({ hash: "h2", config: { ...cfg, map: jobsMap } });
  const exp = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("worker", () => undefined), new SimpleSpanProcessor({ exporter: exp })] });
  const tracer = provider.getTracer("t");
  tracer.startSpan("orders.paid process", { kind: SpanKind.CONSUMER, attributes: { "messaging.destination.name": "orders.paid" } }, ROOT_CONTEXT).end();
  tracer.startSpan("export-orders", { kind: SpanKind.INTERNAL }, ROOT_CONTEXT).end();
  const main = tracer.startSpan("main", { kind: SpanKind.INTERNAL }, ROOT_CONTEXT);
  tracer.startSpan("export-orders", { kind: SpanKind.INTERNAL }, trace.setSpan(ROOT_CONTEXT, main)).end();
  main.end();
  tracer.startSpan("export-orders", { kind: SpanKind.CLIENT }, ROOT_CONTEXT).end();
  const tags = exp.getFinishedSpans().map((s) => [s.name, s.attributes["business.step"], s.attributes["business.entry"]]);
  assert.deepEqual(tags, [
    ["orders.paid process", "ship", "true"],
    ["export-orders", "export", "true"],
    ["export-orders", "export", "true"],
    ["main", undefined, undefined],
    ["export-orders", undefined, undefined],
  ]);
  setApplied(null);
  await provider.shutdown();
});

test("flow tagging: a GraphQL operation inside an unmatched POST /graphql starts the step, by its attributes", async () => {
  const map: BusinessMap = {
    flows: [{ id: "orders", name: "Orders", criticality: "critical", steps: [
      { id: "chemical", name: "Chemical", match: [{ where: { "graphql.operation.name": "createOrder", "load.type": "chemical" } }] },
      { id: "create", name: "Create", match: [{ where: { "graphql.operation.name": "createOrder" } }] },
    ] }],
  };
  setApplied({ hash: "h3", config: { ...cfg, map } });
  const exp = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("api", () => undefined), new SimpleSpanProcessor({ exporter: exp })] });
  const tracer = provider.getTracer("t");
  const http = tracer.startSpan("POST /graphql", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/graphql" } }, ROOT_CONTEXT);
  const op = tracer.startSpan("mutation createOrder", { kind: SpanKind.INTERNAL, attributes: { "graphql.operation.name": "createOrder", "load.type": "chemical" } }, trace.setSpan(ROOT_CONTEXT, http));
  const db = tracer.startSpan("insert", { kind: SpanKind.CLIENT }, trace.setSpan(ROOT_CONTEXT, op));
  db.end();
  op.end();
  http.end();
  const tags = exp.getFinishedSpans().map((s) => [s.name, s.attributes["business.step"], s.attributes["business.entry"]]);
  assert.deepEqual(tags, [
    ["insert", "chemical", undefined],
    ["mutation createOrder", "chemical", "true"],
    ["POST /graphql", undefined, undefined],
  ]);
  setApplied(null);
  await provider.shutdown();
});

test("traceLlm: gen_ai attributes; prompts only with llm.capturePrompts", async () => {
  const { traceLlm } = await import("./llm");
  const exp = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: exp })] });
  trace.setGlobalTracerProvider(provider);
  const run = () =>
    traceLlm({ system: "anthropic", model: "claude-haiku-5-5", operation: "chat", input: "hi" }, async () => ({
      value: 1, output: "hello", inputTokens: 3, outputTokens: 5,
    }));
  const base = defaultPolicy("default", "background");
  setApplied({ hash: "a", config: { ...cfg, defaultPolicy: { ...base, llm: { capturePrompts: false } } } });
  await run();
  setApplied({ hash: "b", config: { ...cfg, defaultPolicy: { ...base, llm: { capturePrompts: true } } } });
  await run();
  await assert.rejects(traceLlm({ system: "anthropic", model: "m", operation: "chat" }, async () => { throw new TypeError("boom"); }));
  const [off, on, failed] = exp.getFinishedSpans();
  assert.equal(off!.kind, SpanKind.CLIENT);
  assert.equal(off!.attributes["gen_ai.usage.output_tokens"], 5);
  assert.equal(off!.attributes["gen_ai.prompt"], undefined);
  assert.equal(on!.attributes["gen_ai.prompt"], "hi");
  assert.equal(on!.attributes["gen_ai.completion"], "hello");
  assert.equal(failed!.attributes["error.type"], "TypeError");
  assert.equal(failed!.status.code, SpanStatusCode.ERROR);
  setApplied(null);
  trace.disable();
  await provider.shutdown();
});

test("the control client sends the ingest key as the bearer token, and no header without one", async () => {
  const { createServer } = await import("node:http");
  const { ControlClient } = await import("./control");
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ instance_uid: "x", poll_interval_s: 60 }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  for (const apiKey of ["flowhawk_ingest_abc", undefined]) {
    const c = new ControlClient({ url, service: "shop", apiKey });
    const before = seen.length;
    c.start();
    while (seen.length === before) await new Promise((r) => setTimeout(r, 10));
    c.stop();
  }
  server.close();
  assert.deepEqual(seen, ["Bearer flowhawk_ingest_abc", undefined]);
});

test("the control plane being unreachable keeps the last config, so the workspace's own redaction still applies", async () => {
  const { createServer } = await import("node:http");
  const { ControlClient } = await import("./control");
  const { getApplied, setApplied } = await import("./state");
  const server = createServer((req, res) => {
    req.resume();
    res.statusCode = 503;
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const kept = { hash: "h1", config: { defaultPolicy: { attributes: { redact: ["patient.ssn"], drop: [] } } } } as unknown as NonNullable<ReturnType<typeof getApplied>>;
  setApplied(kept);
  const c = new ControlClient({ url, service: "shop" });
  const tick = (c as unknown as { tick(): Promise<void> }).tick.bind(c);
  for (let i = 0; i < 5; i++) await tick();
  c.stop();
  server.close();
  assert.equal(getApplied(), kept, "five failed polls later the config is still applied");
  setApplied(null);
});

test("the OTLP exporters send the ingest key as the bearer token, and no header without one", async () => {
  const { createServer } = await import("node:http");
  const { OTLPTraceExporter } = await import("@opentelemetry/exporter-trace-otlp-proto");
  const { authHeaders } = await import("./control");
  assert.deepEqual(authHeaders(undefined), {});
  assert.deepEqual(authHeaders(""), {});
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    req.on("end", () => res.end("{}"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/traces`;
  const { resourceFromAttributes } = await import("@opentelemetry/resources");
  const span = { ...fake({}), resource: resourceFromAttributes({ "service.name": "shop" }) };
  for (const apiKey of ["flowhawk_ingest_abc", undefined]) {
    const exporter = new OTLPTraceExporter({ url, headers: authHeaders(apiKey) });
    await new Promise<void>((r) => exporter.export([span], () => r()));
    await exporter.shutdown();
  }
  server.close();
  assert.deepEqual(seen, ["Bearer flowhawk_ingest_abc", undefined]);
});

test("appFrames skips node internals, dependencies and the SDK, relative to the app root", () => {
  const stack = [
    "Error",
    "    at FlowTagger.onStart (/app/packages/sdk-node/src/tagging.ts:64:17)",
    "    at Tracer.startSpan (/app/node_modules/@opentelemetry/sdk-trace-base/build/src/Tracer.js:90:30)",
    "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
    "    at db (/app/lib/db.ts:42:11)",
    "    at loadItems (/app/services/orders/repo.ts:12:3)",
    "    at /app/services/orders/handler.ts:10:3",
    "    at /app/server.ts:5:1",
  ].join("\n");
  assert.deepEqual(appFrames(stack, "/app"), [
    { file: "lib/db.ts", line: 42 },
    { file: "services/orders/repo.ts", line: 12 },
    { file: "services/orders/handler.ts", line: 10 },
  ]);
  assert.deepEqual(appFrames("Error\n    at node:internal/x:1:1", "/app"), []);
});

test("database spans get a code location and the app frames; FLOWHAWK_CODE_SKIP skips query helpers", () => {
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("svc", () => undefined)] });
  const span = provider.getTracer("t").startSpan("SELECT", { kind: SpanKind.CLIENT, attributes: { "db.system": "postgresql" } }) as unknown as ReadableSpan;
  assert.match(String(span.attributes["code.file.path"]), /sdk\.test\.ts$/);
  assert.match(String(span.attributes["code.stacktrace"]), /sdk\.test\.ts:\d+/);
  const frames = [{ file: "lib/db.ts", line: 42 }, { file: "services/orders/repo.ts", line: 12 }];
  setCodeSkip(["lib/db.ts"]);
  assert.deepEqual(pickFrame(frames), frames[1]);
  setCodeSkip(["lib/", "services/"]);
  assert.deepEqual(pickFrame(frames), frames[0]);
  setCodeSkip([]);
});

test("app metrics carry the request's flow and step and keep only the declared labels", async () => {
  const { pointLabels } = await import("./metrics");
  const withKeep: SdkRemoteConfig = { ...cfg, metrics: { runtime: "standard", services: {}, keep: { "orders.placed": ["plan"] } } };
  const fs = { flow: "checkout", step: "place-order" };
  assert.deepEqual(pointLabels("orders.placed", { plan: "team", user_id: "u1" }, fs, withKeep), { plan: "team", "business.flow": "checkout", "business.step": "place-order" });
  // Undeclared metrics keep every label; outside a request there is no flow.
  assert.deepEqual(pointLabels("queue.depth", { queue: "emails" }, undefined, withKeep), { queue: "emails" });
  // A flow named in the labels wins over the active one.
  assert.deepEqual(pointLabels("x", { "business.flow": "payouts" }, fs, withKeep), { "business.flow": "payouts" });
  // The flow's policy can turn custom metrics off.
  const off: SdkRemoteConfig = { ...withKeep, policies: { checkout: { ...policy, metrics: { enabled: true, custom: false } } } };
  assert.equal(pointLabels("orders.placed", { plan: "team" }, fs, off), null);
  // A metric turned off in the catalog is never recorded.
  const dropped: SdkRemoteConfig = { ...withKeep, metrics: { ...withKeep.metrics!, drop: ["queue.depth"] } };
  assert.equal(pointLabels("queue.depth", { queue: "emails" }, undefined, dropped), null);
});

test("runtime metrics follow the workspace level with per-service overrides", async () => {
  const { runtimeLevel } = await import("./runtime");
  assert.equal(runtimeLevel("orders", undefined), "standard");
  const c: SdkRemoteConfig = { ...cfg, metrics: { runtime: "off", services: { orders: { runtime: "full" } }, keep: {} } };
  assert.equal(runtimeLevel("orders", c), "full");
  assert.equal(runtimeLevel("web", c), "off");
});

test("a span keeps its flow after it ends, for logs and metrics written later in its context", async () => {
  const { flowOfSpan } = await import("./tagging");
  const tp = new TracerProvider({ spanProcessors: [new FlowTagger("orders", () => undefined)] });
  const span = tp.getTracer("t").startSpan("handler", { attributes: { "business.flow": "checkout", "business.step": "create-order" } });
  const id = span.spanContext().spanId;
  span.end();
  assert.deepEqual({ flow: flowOfSpan(id)?.flow, step: flowOfSpan(id)?.step }, { flow: "checkout", step: "create-order" });
});

test("the remote config keeps the metrics block, with defaults for older servers", async () => {
  const { parseRemoteConfig } = await import("./control");
  assert.deepEqual(parseRemoteConfig(cfg).metrics, { runtime: "standard", services: {}, keep: {}, resource: "standard", resourceMetrics: [], drop: [] });
  const m = { runtime: "full" as const, services: {}, keep: { "orders.placed": ["plan"] } };
  assert.deepEqual(parseRemoteConfig({ ...cfg, metrics: m }).metrics, { ...m, resource: "standard", resourceMetrics: [], drop: [] });
});

test("SQL comment tags: flow, step, service, and traceparent only on sampled traces", async () => {
  const { setSqlComments, sqlComment, tagSql, instrumentPg } = await import("./sqlcomment");
  setSqlComments(true, "orders");
  const tp = new TracerProvider({ spanProcessors: [new FlowTagger("orders", () => undefined)] });
  const span = tp.getTracer("t").startSpan("handler", { attributes: { "business.flow": "checkout", "business.step": "pay it" } });
  const spanId = span.spanContext().spanId;
  const at = (traceId: string) => trace.setSpanContext(ROOT_CONTEXT, { traceId, spanId, traceFlags: 1 });
  // No config yet: every trace is kept, so every query carries its traceparent.
  assert.equal(sqlComment(at(high)), `/*flow='checkout',service='orders',step='pay%20it',traceparent='00-${high}-${spanId}-01'*/`);
  setApplied({ hash: "h1", config: cfg }); // checkout keeps 25% of traces
  assert.equal(sqlComment(at(high)), "/*flow='checkout',service='orders',step='pay%20it'*/");
  assert.match(sqlComment(at(low)), /traceparent='00-0af7651916cd43dd8000000000000001-/);
  assert.equal(tagSql("SELECT 1;", at(high)), "SELECT 1 /*flow='checkout',service='orders',step='pay%20it'*/;");
  assert.equal(tagSql("SELECT 1 /*flow='x'*/", at(high)), "SELECT 1 /*flow='x'*/", "already tagged");
  assert.equal(tagSql("SELECT 1", ROOT_CONTEXT), "SELECT 1", "outside a flow and trace");

  // node-postgres: strings and plain config objects are tagged; named prepared statements are not.
  const sent: unknown[] = [];
  class Client {
    query(q: unknown) {
      sent.push(q);
    }
  }
  assert.equal(instrumentPg(((id: string) => (id === "pg" ? { Client } : undefined)) as unknown as NodeRequire), true);
  const cm = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(cm);
  await context.with(at(high), async () => {
    const c = new Client();
    c.query("SELECT 2");
    c.query({ text: "SELECT 3", values: [1] });
    c.query({ name: "s", text: "SELECT 4" });
  });
  context.disable();
  assert.deepEqual(sent, ["SELECT 2 /*flow='checkout',service='orders',step='pay%20it'*/", { text: "SELECT 3 /*flow='checkout',service='orders',step='pay%20it'*/", values: [1] }, { name: "s", text: "SELECT 4" }]);
  setSqlComments(false, "orders");
  assert.equal(tagSql("SELECT 1", at(high)), "SELECT 1", "turned off");
  setApplied(null);
  span.end();
});

test("the ingest key goes only to https or this machine, unless plain http is allowed (same rule in every SDK)", async () => {
  const { insecureControlUrl } = await import("./control");
  const key = "flowhawk_ingest_abc";
  for (const ok of ["https://api.flowhawk.dev", "http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000", "http://api.localhost"]) assert.equal(insecureControlUrl(ok, key, false), undefined, ok);
  assert.match(insecureControlUrl("http://api.flowhawk.dev", key, false)!, /refusing to send the ingest key to http:\/\/api.flowhawk.dev/);
  assert.equal(insecureControlUrl("http://api:4000", key, true), undefined, "allowed on a private network");
  assert.equal(insecureControlUrl("http://api:4000", undefined, false), undefined, "no key, nothing secret");
});

test("sentry-trace from a mobile or Sentry browser app continues the trace; a traceparent sent too wins", async () => {
  const { readFileSync } = await import("node:fs");
  const { CompositePropagator, W3CTraceContextPropagator } = await import("@opentelemetry/core");
  const { SentryTracePropagator, parseSentryTrace } = await import("./sentry");
  const { vectors } = JSON.parse(readFileSync(new URL("../../schema/sentry-trace-vectors.json", import.meta.url), "utf8")) as {
    vectors: { header: string; traceId: string | null; spanId: string | null }[];
  };
  for (const v of vectors) {
    const got = parseSentryTrace(v.header);
    assert.deepEqual(got, v.traceId ? { traceId: v.traceId, spanId: v.spanId } : null, v.header);
  }
  const p = new CompositePropagator({ propagators: [new SentryTracePropagator(), new W3CTraceContextPropagator(), new BusinessBaggagePropagator()] });
  const getter = { get: (c: Record<string, string>, k: string) => c[k], keys: (c: Record<string, string>) => Object.keys(c) };
  const sc = trace.getSpanContext(p.extract(ROOT_CONTEXT, { "sentry-trace": vectors[1]!.header, baggage: "sentry-trace_id=771a43a4192642f0b136d5159a501700" }, getter))!;
  assert.equal(sc.traceId, vectors[1]!.traceId);
  assert.equal(sc.spanId, vectors[1]!.spanId);
  assert.equal(sc.traceFlags, 1); // sampled although the app sent -0: our sampling decides
  assert.equal(sc.isRemote, true);
  const both = trace.getSpanContext(p.extract(ROOT_CONTEXT, { "sentry-trace": vectors[0]!.header, traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }, getter))!;
  assert.equal(both.traceId, "0af7651916cd43dd8448eb211c80319c");
  assert.equal(trace.getSpanContext(p.extract(ROOT_CONTEXT, { "sentry-trace": "nope" }, getter)), undefined);
});

test("a step's failWhen rules fail a run with no error status: metric, tail decision and exported status agree", async () => {
  const failMap: BusinessMap = { flows: [{ id: "shop", name: "Shop", criticality: "critical", steps: [{ id: "pay", name: "Pay", match: [{ route: "POST /pay" }], failWhen: [{ "http.response.status_code": "4*" }] }] }] };
  setApplied({ hash: "fail", config: { ...cfg, map: failMap, policies: {}, defaultPolicy: { ...defaultPolicy("default", "background"), traces: { enabled: true, sampleRate: 0, keepErrors: true } } } });
  const recorded: { status: string }[] = [];
  const hist = { record: (_v: number, a: Record<string, string>) => void recorded.push({ status: a.status! }) };
  const out: ReadableSpan[] = [];
  const next = { onStart() {}, onEnd: (x: ReadableSpan) => void out.push(x), forceFlush: async () => {}, shutdown: async () => {} };
  const provider = new TracerProvider({ spanProcessors: [new FlowTagger("api", () => ({ duration: hist, requests: { add() {} } }) as never), new TailSampler(next)] });
  const tracer = provider.getTracer("t");
  const declined = tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/pay" } }, ROOT_CONTEXT);
  declined.setAttribute("http.response.status_code", 402);
  declined.end();
  const fine = tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes: { "http.request.method": "POST", "url.path": "/pay" } }, ROOT_CONTEXT);
  fine.setAttribute("http.response.status_code", 200);
  fine.end();
  assert.deepEqual(recorded.map((r) => r.status), ["error", "ok"]);
  assert.equal(out.length, 1, "the failed run is kept as an error; the fine one falls to the 0% sample");
  assert.equal(out[0]!.status.code, SpanStatusCode.ERROR);
  assert.equal(out[0]!.attributes["flowhawk.keep_reason"], "error");
  setApplied(null);
  await provider.shutdown();
});

test("a request whose caller didn't sample it still counts: step metric recorded and the tail sampler decides", async () => {
  setApplied({ hash: "h1", config: { ...cfg, policies: {}, defaultPolicy: { ...defaultPolicy("default", "background"), traces: { enabled: true, sampleRate: 1, keepErrors: true } } } });
  const recorded: string[] = [];
  const hist = { record: (_v: number, a: Record<string, string>) => void recorded.push(`${a["business.flow"]}/${a["business.step"]}`) };
  const out: ReadableSpan[] = [];
  const next = { onStart() {}, onEnd: (x: ReadableSpan) => void out.push(x), forceFlush: async () => {}, shutdown: async () => {} };
  const provider = new TracerProvider({ sampler: SAMPLER, spanProcessors: [new FlowTagger("web", () => ({ duration: hist, requests: { add() {} } }) as never), new TailSampler(next)] });
  const getter = { get: (c: Record<string, string>, k: string) => c[k], keys: (c: Record<string, string>) => Object.keys(c) };
  const unsampled = new W3CTraceContextPropagator().extract(ROOT_CONTEXT, { traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00" }, getter);
  const s = provider.getTracer("t").startSpan("POST /checkout", { kind: SpanKind.SERVER, attributes: { "http.method": "POST", "http.target": "/checkout" } }, unsampled);
  assert.ok(s.isRecording());
  s.end();
  assert.deepEqual(recorded, ["checkout/place-order"]);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.spanContext().traceId, "0af7651916cd43dd8448eb211c80319c");
  setApplied(null);
  await provider.shutdown();
});

test("telemetry over plain http to another host warns, but is still sent", async () => {
  const { plainHttpKeyWarning } = await import("./control");
  const key = "flowhawk_ingest_x";
  for (const ok of ["https://ingest.flowhawk.dev", "http://localhost:4318", "http://127.0.0.1:4318", "http://[::1]:4318"]) assert.equal(plainHttpKeyWarning(ok, key, false), undefined, ok);
  assert.equal(plainHttpKeyWarning("http://otel-collector:4318", undefined, false), undefined, "no key, nothing secret");
  assert.equal(plainHttpKeyWarning("http://otel-collector:4318", key, true), undefined, "silenced on a private network");
  assert.match(plainHttpKeyWarning("http://otel-collector:4318/", key, false)!, /^sending the ingest key to http:\/\/otel-collector:4318 over plain http/);
});
