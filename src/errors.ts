// Errors a request handler throws, recorded on the request's span without a line of app code. OpenTelemetry's HTTP
// and Express instrumentations mark a 500 as failed but don't say why: the exception never reaches the span, so the
// platform has a failing request and no Issue, message or stack. Express errors are read where its router hands them
// on, Fastify's (and its route, which nothing else names) from the channel Fastify publishes, and what escapes every
// handler (an uncaught exception, an unhandled rejection) goes out as an error log with its stack.
import { createRequire } from "node:module";
import diagnostics from "node:diagnostics_channel";
import { context, logs, SeverityNumber, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { getRPCMetadata, RPCType } from "@opentelemetry/core";
import { requestSpanOf } from "./tagging";

const seen = new WeakSet<object>();

/**
 * The span that stands for the request running now: its entry span (a job started with withStep, a queue consumer),
 * the HTTP server span, or the active span when this process started neither.
 */
export function requestSpan(): Span | undefined {
  const active = trace.getActiveSpan();
  const held = active ? requestSpanOf(active.spanContext().traceId) : undefined;
  if (held?.isRecording()) return held;
  const rpc = getRPCMetadata(context.active());
  return (rpc?.type === RPCType.HTTP ? rpc.span : undefined) ?? active;
}

/** The attribute setCustomer writes. */
export const CUSTOMER = "user.id";

/**
 * Names the customer the running request is for (a user, an account, a tenant: whatever your app calls one), as
 * user.id on the request's span. Their page then lists this request, and an issue counts them among the people it
 * hit. Send an id, not an email address or a name. False when no request is running or the id is empty.
 */
export function setCustomer(id: string | number): boolean {
  const cid = String(id ?? "").trim();
  const span = requestSpan();
  if (!span || !span.isRecording() || !cid) return false;
  span.setAttribute(CUSTOMER, cid);
  const active = trace.getActiveSpan();
  if (active && active !== span && active.isRecording()) active.setAttribute(CUSTOMER, cid);
  return true;
}

/** Records an error once on the request's span (the same error passes several layers on its way out). */
export function recordRequestError(err: unknown, span: Span | undefined = requestSpan()): boolean {
  if (!span || !span.isRecording()) return false;
  if (err && typeof err === "object") {
    if (seen.has(err)) return false;
    seen.add(err);
  }
  const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : "non-error thrown");
  span.recordException(e);
  // A handled 4xx stays as the HTTP instrumentation leaves it; the exception is still there to read.
  const status = (err as { status?: unknown; statusCode?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
  if (!(typeof status === "number" && status < 500)) span.setStatus({ code: SpanStatusCode.ERROR, message: e.message });
  return true;
}

/** Names the request after its route ("GET /orders/:id"), for frameworks whose instrumentation doesn't. */
export function setRoute(method: string | undefined, route: string | undefined): void {
  if (!route) return;
  const rpc = getRPCMetadata(context.active());
  if (rpc?.type !== RPCType.HTTP) return;
  rpc.route = route;
  rpc.span.setAttribute("http.route", route);
  if (method) rpc.span.updateName(`${method.toUpperCase()} ${route}`);
}

type Layer = { prototype: Record<string, unknown> };
const PATCHED = Symbol.for("flowhawk.errors");

/**
 * Express hands an error from layer to layer through Layer.handle_error (4) / handleError (5), whether a handler threw
 * or called next(err), and whether or not the app has its own error handler. Returns whether Express was found.
 */
export function instrumentExpress(req: NodeRequire = createRequire(`${process.cwd()}/`)): boolean {
  let found = false;
  for (const id of ["router/lib/layer", "express/lib/router/layer"]) {
    let layer: Layer;
    try {
      layer = req(id) as Layer;
    } catch {
      continue;
    }
    const proto = layer?.prototype as (Record<string, unknown> & { [PATCHED]?: true }) | undefined;
    if (!proto) continue;
    found = true;
    if (proto[PATCHED]) continue;
    for (const name of ["handleError", "handle_error"]) {
      const original = proto[name];
      if (typeof original !== "function") continue;
      proto[name] = function (this: unknown, err: unknown, ...rest: unknown[]) {
        recordRequestError(err);
        return (original as (...a: unknown[]) => unknown).call(this, err, ...rest);
      };
    }
    proto[PATCHED] = true;
  }
  return found;
}

type FastifyMessage = { request?: { method?: string }; route?: { url?: string; method?: string }; error?: unknown };
let fastify = false;

/** Fastify 4.26+ and 5 publish each handler run on a tracing channel: its route at the start, its error when it throws. */
export function instrumentFastify(): void {
  if (fastify) return;
  fastify = true;
  diagnostics.subscribe("tracing:fastify.request.handler:start", (m) => {
    const msg = m as FastifyMessage;
    setRoute(msg.request?.method ?? msg.route?.method, msg.route?.url);
  });
  diagnostics.subscribe("tracing:fastify.request.handler:error", (m) => void recordRequestError((m as FastifyMessage).error));
}

let processHooks = false;

/** What no handler caught. Monitors only: the process ends, or not, exactly as it would without the SDK. */
export function instrumentProcess(): void {
  if (processHooks) return;
  processHooks = true;
  const emit = (err: unknown, how: string): void => {
    const e = err instanceof Error ? err : new Error(String(err));
    recordRequestError(err);
    logs.getLogger("flowhawk-sdk").emit({
      severityNumber: SeverityNumber.FATAL,
      severityText: "FATAL",
      body: `${how}: ${e.message}`,
      attributes: { "exception.type": e.name, "exception.message": e.message, "exception.stacktrace": e.stack ?? "", "error.mechanism": how },
      context: context.active(),
    });
  };
  // Node turns an unhandled rejection into an uncaught exception by default, so this one monitor sees both. A monitor
  // never changes what happens next.
  process.on("uncaughtExceptionMonitor", (err, origin) => emit(err, origin === "unhandledRejection" ? "unhandled rejection" : "uncaught exception"));
}
