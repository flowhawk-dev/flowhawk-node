// What the SDK picks up without app code: a handler's error on its request's span, the framework's route, and the
// app's own log lines with their flow, policy and redaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import diagnostics from "node:diagnostics_channel";
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, context, logs, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { RPCType, setRPCMetadata } from "@opentelemetry/core";
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { defaultPolicy, type SdkRemoteConfig } from "@flowhawk/schema";
import { FlowLogProcessor, captureConsole } from "./applogs";
import { instrumentExpress, instrumentFastify, recordRequestError, setCustomer } from "./errors";
import { defaultInstrumentations } from "./index";
import { FlowTagger } from "./tagging";
import { setApplied } from "./state";

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
const spans = new InMemorySpanExporter();
const tracing = new TracerProvider({ spanProcessors: [new FlowTagger("orders", () => undefined), new SimpleSpanProcessor({ exporter: spans })] });
const tracer = tracing.getTracer("t");

/** Runs fn as a request the way the HTTP instrumentation does: a server span with its RPC metadata in the context. */
function request<T>(fn: () => T, attributes: Record<string, string> = { "http.request.method": "POST", "url.path": "/orders/42" }): T {
  const span = tracer.startSpan("POST", { kind: SpanKind.SERVER, attributes }, ROOT_CONTEXT);
  const ctx = setRPCMetadata(trace.setSpan(ROOT_CONTEXT, span), { type: RPCType.HTTP, span });
  try {
    return context.with(ctx, fn);
  } finally {
    span.end();
  }
}
const last = () => spans.getFinishedSpans().at(-1)!;

test("an error a handler throws is recorded once on the request's span, and fails it", () => {
  const err = new TypeError("carrier rejected: overweight");
  request(() => {
    assert.equal(recordRequestError(err), true);
    assert.equal(recordRequestError(err), false, "the same error passing a second layer");
  });
  const s = last();
  assert.equal(s.events.length, 1);
  assert.equal(s.events[0]!.attributes!["exception.type"], "TypeError");
  assert.equal(s.events[0]!.attributes!["exception.message"], "carrier rejected: overweight");
  assert.equal(s.status.code, SpanStatusCode.ERROR);
});

test("an error with an HTTP status below 500 is recorded but doesn't fail the request", () => {
  request(() => recordRequestError(Object.assign(new Error("not found"), { statusCode: 404 })));
  assert.equal(last().events.length, 1);
  assert.equal(last().status.code, SpanStatusCode.UNSET);
});

test("Express: an error handed from layer to layer reaches the span, with or without the app's own error handler", () => {
  const calls: unknown[] = [];
  class Layer {
    handleError(err: unknown) {
      calls.push(err);
    }
  }
  const req = ((id: string) => {
    if (id === "router/lib/layer") return Layer;
    throw new Error("not installed");
  }) as unknown as NodeRequire;
  assert.equal(instrumentExpress(req), true);
  assert.equal(instrumentExpress(req), true, "patching twice wraps once");
  const err = new Error("db down");
  request(() => {
    new Layer().handleError(err);
    new Layer().handleError(err);
  });
  assert.equal(calls.length, 2, "Express still handles it");
  assert.equal(last().events.length, 1);
  assert.equal(instrumentExpress((() => { throw new Error("none"); }) as unknown as NodeRequire), false);
});

test("Fastify: the route names the request and a handler's error is recorded", () => {
  instrumentFastify();
  const start = diagnostics.channel("tracing:fastify.request.handler:start");
  const error = diagnostics.channel("tracing:fastify.request.handler:error");
  request(() => {
    start.publish({ request: { method: "POST" }, route: { url: "/orders/:id", method: "POST" } });
    error.publish({ error: new Error("boom") });
  });
  const s = last();
  assert.equal(s.name, "POST /orders/:id");
  assert.equal(s.attributes["http.route"], "/orders/:id");
  assert.equal(s.events[0]!.attributes!["exception.message"], "boom");
});

test("the SDK loads frameworks, databases, queues and loggers, each once", () => {
  const names = defaultInstrumentations().map((i) => i.instrumentationName);
  for (const n of ["http", "undici", "express", "koa", "hapi", "nestjs-core", "graphql", "pg", "mysql2", "mongodb", "ioredis", "redis", "amqplib", "kafkajs", "pino", "winston", "bunyan"])
    assert.ok(names.includes(`@opentelemetry/instrumentation-${n}`), n);
  assert.equal(new Set(names).size, names.length);
});

const policy = defaultPolicy("checkout", "critical");
const cfg: SdkRemoteConfig = {
  map: { flows: [{ id: "checkout", name: "Checkout", criticality: "critical", steps: [{ id: "place-order", name: "Place order", match: [{ route: "POST /orders/42" }] }] }] },
  policies: { checkout: { ...policy, logs: { enabled: true, level: "warn" }, attributes: { drop: ["debug.dump"], redact: ["user.email"] } } },
  defaultPolicy: defaultPolicy("default", "background"),
  boosts: {},
};

test("app logs get their flow, the flow's log level and redaction; console lines still print", () => {
  const out = new InMemoryLogRecordExporter();
  logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new FlowLogProcessor(new SimpleLogRecordProcessor({ exporter: out }))] }));
  const printed: unknown[][] = [];
  const fake = { log: (...a: unknown[]) => void printed.push(a), info() {}, debug() {}, warn() {}, error: (...a: unknown[]) => void printed.push(a) };
  const release = captureConsole(fake);

  // No config yet: everything goes out, with the default redaction.
  setApplied(null);
  logs.getLogger("pino").emit({ severityNumber: 9, body: "paid", attributes: { "user.email": "a@b.c" } });
  assert.equal(out.getFinishedLogRecords().at(-1)!.attributes["user.email"], "[redacted]");

  setApplied({ hash: "h", config: cfg });
  request(() => {
    fake.log("booked", { lane: "GHENT-LYON" });
    fake.error("request failed", new RangeError("too heavy"));
    logs.getLogger("winston").emit({ severityNumber: 13, body: "slow carrier", attributes: { "user.email": "a@b.c", "debug.dump": "x", carrier: "dhl" } });
  });
  release();
  assert.equal(printed.length, 2, "both console lines were still printed");
  const got = out.getFinishedLogRecords().slice(1);
  assert.deepEqual(got.map((r) => r.body), ["request failed RangeError: too heavy", "slow carrier"], "the info line is under the flow's level");
  const [failed, slow] = got;
  assert.equal(failed!.attributes["business.flow"], "checkout");
  assert.equal(failed!.attributes["business.step"], "place-order");
  assert.equal(failed!.attributes["exception.type"], "RangeError");
  assert.match(String(failed!.attributes["exception.stacktrace"]), /RangeError: too heavy/);
  assert.equal(failed!.attributes["log.source"], "console");
  assert.ok(failed!.spanContext?.traceId, "tied to the request's trace");
  assert.deepEqual({ ...slow!.attributes }, { "user.email": "[redacted]", carrier: "dhl", "business.flow": "checkout", "business.step": "place-order" });
  setApplied(null);
});

test("setCustomer names the customer on the request's span from a child span, and outside a request does nothing", () => {
  assert.equal(setCustomer("u1"), false);
  request(() => {
    tracer.startActiveSpan("handler", (child) => {
      assert.equal(setCustomer("  "), false);
      assert.equal(setCustomer(42), true);
      assert.equal(recordRequestError(new Error("card declined")), true);
      child.end();
    });
  });
  const done = spans.getFinishedSpans().slice(-2);
  assert.deepEqual(done.map((s) => [s.name, s.attributes["user.id"]]), [["handler", "42"], ["POST", "42"]]);
  assert.equal(done[1]!.events[0]!.attributes!["exception.message"], "card declined");
});

test("a job that is no HTTP request is named and failed on its own first span", () => {
  const job = tracer.startSpan("nightly-export", {}, ROOT_CONTEXT);
  context.with(trace.setSpan(ROOT_CONTEXT, job), () => {
    tracer.startActiveSpan("write", (child) => {
      assert.equal(setCustomer("acct-7"), true);
      assert.equal(recordRequestError(new Error("disk full")), true);
      child.end();
    });
  });
  job.end();
  const s = last();
  assert.equal(s.name, "nightly-export");
  assert.equal(s.attributes["user.id"], "acct-7");
  assert.equal(s.status.code, SpanStatusCode.ERROR);
});
