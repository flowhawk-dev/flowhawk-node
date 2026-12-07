// SQL comment tags (sqlcommenter format) for query insights: the flow, step and service that sent a query,
// and the traceparent on sampled traces only, appended as a trailing comment. The Flowhawk collector reads
// them from pg_stat_activity, so database load and lock waits split by flow (docs/spec/product/query-insights.md).
// Databases ignore comments when grouping statements; leaving traceparent off unsampled traces keeps most
// query texts identical, so client-side prepared statement caches still hit.
import { createRequire } from "node:module";
import { context, trace, type Context } from "@opentelemetry/api";
import { flowOfContext } from "./tagging";
import { rateFor } from "./state";
import { traceHash } from "./tail";

let service = "";
let enabled = true;

export function setSqlComments(on: boolean, serviceName: string): void {
  enabled = on;
  service = serviceName;
}

// sqlcommenter: URL-encode the value, escape single quotes, keys in sorted order.
const enc = (v: string) => encodeURIComponent(v).replace(/'/g, "\\'");

/** The comment for the current context, e.g. `/*flow='checkout',service='api',step='pay'*\/`, or "" outside a flow and trace. */
export function sqlComment(ctx: Context = context.active()): string {
  const fs = flowOfContext(ctx);
  const tags: [string, string][] = [];
  if (fs) tags.push(["flow", fs.flow]);
  if (service) tags.push(["service", service]);
  if (fs) tags.push(["step", fs.step]);
  const sc = trace.getSpanContext(ctx);
  if (sc && trace.isSpanContextValid(sc) && traceHash(sc.traceId) < rateFor(fs?.flow))
    tags.push(["traceparent", `00-${sc.traceId}-${sc.spanId}-0${sc.traceFlags & 1}`]);
  if (!fs && tags.length < 2) return ""; // only the service name: not worth changing the query text
  return `/*${tags.map(([k, v]) => `${k}='${enc(v)}'`).join(",")}*/`;
}

/** Appends the comment tags to a query, before a trailing semicolon. Leaves a query that already has tags alone. */
export function tagSql(sql: string, ctx: Context = context.active()): string {
  if (!enabled || /\/\*[^*]*='[^*]*\*\/\s*;?\s*$/.test(sql)) return sql;
  const c = sqlComment(ctx);
  if (!c) return sql;
  const m = /\s*;\s*$/.exec(sql);
  return m ? `${sql.slice(0, m.index)} ${c};` : `${sql} ${c}`;
}

type PgClient = { prototype: { query: (...a: unknown[]) => unknown } };
const PATCHED = Symbol.for("flowhawk.sqlcomment");

/** Tags every query sent through node-postgres (`pg`), when the app uses it. Returns whether it was found. */
export function instrumentPg(req: NodeRequire = createRequire(`${process.cwd()}/`)): boolean {
  let pg: { Client?: PgClient };
  try {
    pg = req("pg") as { Client?: PgClient };
  } catch {
    return false;
  }
  const proto = pg.Client?.prototype as (PgClient["prototype"] & { [PATCHED]?: true }) | undefined;
  if (!proto || proto[PATCHED]) return !!proto;
  const query = proto.query;
  // Pool.query and Pool clients call Client.prototype.query, so this covers them too.
  proto.query = function (this: unknown, q: unknown, ...rest: unknown[]) {
    if (typeof q === "string") q = tagSql(q);
    // A plain config object; a named prepared statement must keep the same text every time, and Query or
    // Cursor objects are left alone.
    else if (q && Object.getPrototypeOf(q) === Object.prototype && typeof (q as { text?: unknown }).text === "string" && !(q as { name?: unknown }).name)
      q = { ...(q as object), text: tagSql((q as { text: string }).text) };
    return query.call(this, q, ...rest);
  };
  proto[PATCHED] = true;
  return true;
}
