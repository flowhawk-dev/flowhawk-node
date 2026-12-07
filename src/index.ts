// @flowhawk/sdk-node: the OpenTelemetry Node SDK plus business-flow tagging and remote-controlled
// collection. Usage, as the first line of the entry file:
//   require("@flowhawk/sdk-node").init({ service: "orders" });
import { context, metrics, trace, ROOT_CONTEXT, SpanStatusCode, type Counter, type Histogram, type Span } from "@opentelemetry/api";
import { instrumentPg, setSqlComments } from "./sqlcomment";
import { CompositePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import type { Instrumentation } from "@opentelemetry/instrumentation";
import { AmqplibInstrumentation } from "@opentelemetry/instrumentation-amqplib";
import { BunyanInstrumentation } from "@opentelemetry/instrumentation-bunyan";
import { ExpressInstrumentation } from "@opentelemetry/instrumentation-express";
import { GraphQLInstrumentation } from "@opentelemetry/instrumentation-graphql";
import { HapiInstrumentation } from "@opentelemetry/instrumentation-hapi";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { IORedisInstrumentation } from "@opentelemetry/instrumentation-ioredis";
import { KafkaJsInstrumentation } from "@opentelemetry/instrumentation-kafkajs";
import { KoaInstrumentation } from "@opentelemetry/instrumentation-koa";
import { MongoDBInstrumentation } from "@opentelemetry/instrumentation-mongodb";
import { MySQL2Instrumentation } from "@opentelemetry/instrumentation-mysql2";
import { NestInstrumentation } from "@opentelemetry/instrumentation-nestjs-core";
import { PgInstrumentation } from "@opentelemetry/instrumentation-pg";
import { PinoInstrumentation } from "@opentelemetry/instrumentation-pino";
import { RedisInstrumentation } from "@opentelemetry/instrumentation-redis";
import { UndiciInstrumentation } from "@opentelemetry/instrumentation-undici";
import { WinstonInstrumentation } from "@opentelemetry/instrumentation-winston";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor } from "@opentelemetry/sdk-logs";
import { PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace";
import type { SdkRemoteConfig } from "@flowhawk/schema";
import { authHeaders, ControlClient, plainHttpKeyWarning } from "./control";
import { setLoggerService } from "./logger";
import { getApplied } from "./state";
import { BusinessBaggagePropagator, ENTRY, FLOW, FlowTagger, SAMPLER, STEP, setCodeSkip } from "./tagging";
import { TailSampler } from "./tail";
import { SentryTracePropagator } from "./sentry";
import { startRuntimeMetrics, stopRuntimeMetrics } from "./runtime";
import { FlowLogProcessor, captureConsole, releaseConsole } from "./applogs";
import { instrumentExpress, instrumentFastify, instrumentProcess } from "./errors";

export { logger } from "./logger";
export { recordRequestError as recordError, setCustomer } from "./errors";
export { tagSql, sqlComment } from "./sqlcomment";
export { traceLlm, type LlmRequest, type LlmResult } from "./llm";
export { count, histogram, upDown, gauge, type MetricLabels, type MetricOptions, type GaugeReading } from "./metrics";

export type InitOptions = {
  service: string;
  version?: string;
  environment?: string;
  /** OTLP HTTP base URL; default OTEL_EXPORTER_OTLP_ENDPOINT or http://localhost:4318. */
  endpoint?: string;
  /** Control plane base URL; default FLOWHAWK_CONTROL_URL or http://localhost:4000. */
  controlUrl?: string;
  /** Workspace ingest key, sent on the OTLP exports and to the control plane; default FLOWHAWK_API_KEY. Not needed in local dev mode. */
  apiKey?: string;
  /** Path fragments of your own query helpers, skipped when recording where a query is called; default FLOWHAWK_CODE_SKIP (comma separated). */
  codeSkip?: string[];
  /** SQL comment tags (flow, step, service, and traceparent on sampled traces) on queries sent through `pg`, and from tagSql(); default on, FLOWHAWK_SQL_COMMENTS=off turns them off. */
  sqlComments?: boolean;
  /** Console lines sent as logs (and still printed); default on, FLOWHAWK_CONSOLE_LOGS=off turns it off. */
  consoleLogs?: boolean;
  /** More OpenTelemetry instrumentations, next to the ones the SDK loads (see defaultInstrumentations). */
  instrumentations?: Instrumentation[];
};

/**
 * What the SDK instruments without a code change, when the app uses it: HTTP in and out (http, fetch/undici), Express,
 * Koa, hapi, NestJS and GraphQL (Fastify through its own channel, errors.ts), Postgres, MySQL, MongoDB and Redis, RabbitMQ
 * and Kafka, and the pino, winston and bunyan loggers. A library the app doesn't load costs nothing.
 */
export function defaultInstrumentations(): Instrumentation[] {
  return [
    new HttpInstrumentation(),
    new UndiciInstrumentation(),
    new ExpressInstrumentation(),
    new KoaInstrumentation(),
    new HapiInstrumentation(),
    new NestInstrumentation(),
    // Resolver spans only for resolvers that do work: one span per scalar field would bury the request.
    new GraphQLInstrumentation({ ignoreTrivialResolveSpans: true, mergeItems: true }),
    // A query outside any request (a pool's keep-alive, a migration at start) is noise without its caller.
    new PgInstrumentation({ requireParentSpan: true }),
    new MySQL2Instrumentation(),
    new MongoDBInstrumentation(),
    new IORedisInstrumentation({ requireParentSpan: true }),
    new RedisInstrumentation({ requireParentSpan: true }),
    new AmqplibInstrumentation(),
    new KafkaJsInstrumentation(),
    new PinoInstrumentation(),
    new WinstonInstrumentation(),
    new BunyanInstrumentation(),
  ];
}

let sdk: NodeSDK | undefined;
let control: ControlClient | undefined;
let instruments: { duration: Histogram; requests: Counter; elapsed: Histogram } | undefined;

export function init(opts: InitOptions): void {
  if (sdk) return;
  setCodeSkip(opts.codeSkip ?? (process.env.FLOWHAWK_CODE_SKIP ?? "").split(","));
  // Delta temporality: each metric export carries only its interval, so the platform's rollups can sum rows.
  process.env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE ??= "delta";
  const version = opts.version ?? process.env.FLOWHAWK_SERVICE_VERSION ?? "0.0.0";
  const environment = opts.environment ?? process.env.FLOWHAWK_ENVIRONMENT ?? process.env.NODE_ENV ?? "development";
  const endpoint = (opts.endpoint ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://localhost:4318").replace(/\/$/, "");

  setLoggerService(opts.service);
  const apiKey = opts.apiKey ?? process.env.FLOWHAWK_API_KEY;
  const headers = authHeaders(apiKey);
  const plain = plainHttpKeyWarning(endpoint, apiKey);
  if (plain) console.warn(`[flowhawk] ${plain}`);
  const exportSpans = new BatchSpanProcessor({ exporter: new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, headers }) });
  sdk = new NodeSDK({
    serviceName: opts.service,
    resource: resourceFromAttributes({
      "service.name": opts.service,
      "service.version": version,
      "deployment.environment": environment,
    }),
    // Record every request, even when the caller didn't sample it; the tail sampler decides what is kept.
    sampler: SAMPLER,
    // Tagging runs first so the tail decision sees business.flow.
    spanProcessors: [new FlowTagger(opts.service, () => instruments), new TailSampler(exportSpans)],
    // App logs (console, pino, winston, bunyan) get their flow, the flow's log policy and redaction on the way out.
    logRecordProcessors: [new FlowLogProcessor(new BatchLogRecordProcessor({ exporter: new OTLPLogExporter({ url: `${endpoint}/v1/logs`, headers }) }))],
    metricReaders: [
      new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: `${endpoint}/v1/metrics`, headers }),
        exportIntervalMillis: 15_000,
      }),
    ],
    textMapPropagator: new CompositePropagator({
      // Sentry first, so a traceparent sent too wins (mobile apps send sentry-trace).
      propagators: [new SentryTracePropagator(), new W3CTraceContextPropagator(), new BusinessBaggagePropagator()],
    }),
    instrumentations: [...defaultInstrumentations(), ...(opts.instrumentations ?? [])],
  });
  sdk.start();
  // The error a handler threw, on its request's span (Express, Fastify), and what nothing caught.
  instrumentExpress();
  instrumentFastify();
  instrumentProcess();
  if (opts.consoleLogs ?? process.env.FLOWHAWK_CONSOLE_LOGS !== "off") captureConsole();
  const sqlComments = opts.sqlComments ?? process.env.FLOWHAWK_SQL_COMMENTS !== "off";
  setSqlComments(sqlComments, opts.service);
  if (sqlComments) instrumentPg();

  // Instruments come from the global meter provider, which exists only after start().
  const meter = metrics.getMeter("flowhawk-sdk");
  // Fine buckets so the platform's p95 from these histograms is close to the true one.
  const advice = { explicitBucketBoundaries: [2, 5, 10, 15, 25, 40, 60, 80, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 4000, 5000, 7500, 10000, 20000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000, 7200000, 14400000, 43200000, 86400000] };
  instruments = {
    duration: meter.createHistogram("business.step.duration", { unit: "ms", description: "Duration of business step entries", advice }),
    // A step entry that continued a flow from another service or a queue: the time since the flow's first step started.
    elapsed: meter.createHistogram("business.flow.elapsed", { unit: "ms", description: "Time from a flow's start to the end of a later step", advice }),
    requests: meter.createCounter("business.step.requests", { description: "Business step entries" }),
  };

  startRuntimeMetrics(opts.service);

  control = new ControlClient({
    url: opts.controlUrl ?? process.env.FLOWHAWK_CONTROL_URL ?? "http://localhost:4000",
    service: opts.service,
    version,
    apiKey,
  });
  control.start();
}

/** Flushes and stops telemetry. Safe to call more than once. */
export async function shutdown(): Promise<void> {
  control?.stop();
  stopRuntimeMetrics();
  releaseConsole();
  const s = sdk;
  sdk = undefined;
  instruments = undefined;
  await s?.shutdown();
}

/** The remote config currently applied, or null before the first one arrives. */
export function currentConfig(): { hash: string; config: SdkRemoteConfig } | null {
  return getApplied();
}

/**
 * Runs a background job as a business step entry: a new root span with business.* set.
 * The span ends when `fn` settles; a throw marks it as an error and rethrows.
 */
export function withStep<T>(flow: string, step: string, fn: (span: Span) => T | Promise<T>, spanName = step): Promise<T> {
  const tracer = trace.getTracer("flowhawk-sdk");
  return context.with(ROOT_CONTEXT, () =>
    tracer.startActiveSpan(spanName, { attributes: { [FLOW]: flow, [STEP]: step, [ENTRY]: "true" } }, async (span) => {
      try {
        return await fn(span);
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw e;
      } finally {
        span.end();
      }
    }),
  );
}
