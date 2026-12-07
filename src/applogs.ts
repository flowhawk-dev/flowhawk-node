// The app's own logs. Lines written with console, pino, winston or bunyan go out as log records without a code
// change; this processor gives each one what logger.ts gives the SDK's own: its flow and step, the flow's log policy
// (off, or a minimum level) and redaction, which still runs with no policy loaded.
import { context, logs, SeverityNumber, type Attributes, type Context } from "@opentelemetry/api";
import type { LogRecordProcessor, ReadWriteLogRecord } from "@opentelemetry/sdk-logs";
import { FLOW, STEP, flowOfContext } from "./tagging";
import { applyAttributeRules, policyFor } from "./state";

const MIN: Record<string, SeverityNumber> = { debug: SeverityNumber.DEBUG, info: SeverityNumber.INFO, warn: SeverityNumber.WARN, error: SeverityNumber.ERROR };

/** Wraps the exporting processor: a record the flow's policy turns away is never handed on. */
export class FlowLogProcessor implements LogRecordProcessor {
  constructor(private readonly next: LogRecordProcessor) {}

  onEmit(record: ReadWriteLogRecord, ctx: Context = context.active()): void {
    // The SDK's logger (logger.ts) already did all of this.
    if (record.instrumentationScope.name !== "flowhawk-sdk") {
      const fs = flowOfContext(ctx);
      const policy = policyFor(fs?.flow);
      if (policy && (!policy.logs.enabled || (record.severityNumber ?? SeverityNumber.INFO) < (MIN[policy.logs.level] ?? SeverityNumber.DEBUG))) return;
      // Drop and redact in place: the record's attributes are the object the exporter reads.
      const attributes = record.attributes as Attributes;
      applyAttributeRules(attributes, policy);
      if (fs) {
        attributes[FLOW] = fs.flow;
        attributes[STEP] = fs.step;
      }
    }
    this.next.onEmit(record, ctx);
  }
  forceFlush(): Promise<void> {
    return this.next.forceFlush();
  }
  shutdown(): Promise<void> {
    return this.next.shutdown();
  }
}

type Method = "log" | "info" | "debug" | "warn" | "error";
const LEVEL: Record<Method, [SeverityNumber, string]> = {
  debug: [SeverityNumber.DEBUG, "DEBUG"],
  log: [SeverityNumber.INFO, "INFO"],
  info: [SeverityNumber.INFO, "INFO"],
  warn: [SeverityNumber.WARN, "WARN"],
  error: [SeverityNumber.ERROR, "ERROR"],
};
const MAX_BODY = 8_192;
let restore: (() => void) | undefined;

function text(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
  try {
    return typeof v === "object" ? JSON.stringify(v) : String(v);
  } catch {
    return String(v);
  }
}

/**
 * Sends console lines as log records, and still prints them. An Error among the arguments goes with its type, message
 * and stack, so console.error(err) becomes an Issue. Off with consoleLogs: false or FLOWHAWK_CONSOLE_LOGS=off.
 */
export function captureConsole(target: Pick<Console, Method> = console): () => void {
  if (restore) return restore;
  const originals = {} as Record<Method, (...a: unknown[]) => void>;
  let inside = false; // a log exporter that itself writes to the console must not loop
  for (const method of Object.keys(LEVEL) as Method[]) {
    const original = target[method] as (...a: unknown[]) => void;
    originals[method] = original;
    target[method] = function (this: unknown, ...args: unknown[]) {
      if (!inside) {
        inside = true;
        try {
          const [severityNumber, severityText] = LEVEL[method];
          const err = args.find((a): a is Error => a instanceof Error);
          const attributes: Attributes = { "log.source": "console" };
          if (err && severityNumber >= SeverityNumber.WARN) {
            attributes["exception.type"] = err.name;
            attributes["exception.message"] = err.message;
            attributes["exception.stacktrace"] = err.stack ?? "";
          }
          const body = args.map((a) => (a instanceof Error && err && attributes["exception.stacktrace"] !== undefined ? `${a.name}: ${a.message}` : text(a))).join(" ");
          logs.getLogger("console").emit({ severityNumber, severityText, body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY)}…` : body, attributes, context: context.active() });
        } catch {
          // never let telemetry break a log line
        } finally {
          inside = false;
        }
      }
      return original.apply(this, args);
    };
  }
  restore = () => {
    for (const method of Object.keys(originals) as Method[]) target[method] = originals[method] as never;
    restore = undefined;
  };
  return restore;
}

export function releaseConsole(): void {
  restore?.();
}
