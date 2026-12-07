// Logger that emits OTel log records correlated with the active span and its business flow,
// filtered by the flow's collection policy.
import { context, logs, SeverityNumber, type Attributes } from "@opentelemetry/api";
import { FLOW, STEP, flowOfContext } from "./tagging";
import { applyAttributeRules, policyFor } from "./state";

type Level = "debug" | "info" | "warn" | "error";
const rank: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const severity: Record<Level, SeverityNumber> = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};

const toConsole = process.env.FLOWHAWK_LOG_CONSOLE === "1";
let serviceName = "unknown";

export function setLoggerService(name: string): void {
  serviceName = name;
}

function emit(level: Level, message: string, attrs: Attributes = {}): void {
  const ctx = context.active();
  const fs = flowOfContext(ctx);
  const policy = policyFor(fs?.flow);
  // No config yet: everything goes out (still with the default redaction).
  if (policy && (!policy.logs.enabled || rank[level] < rank[policy.logs.level])) return;
  const attributes: Attributes = { ...attrs };
  if (fs) {
    attributes[FLOW] = fs.flow;
    attributes[STEP] = fs.step;
  }
  applyAttributeRules(attributes, policy); // the default redaction when there is no policy
  // The SDK takes trace_id/span_id from `context`.
  logs.getLogger("flowhawk-sdk").emit({
    severityNumber: severity[level],
    severityText: level.toUpperCase(),
    body: message,
    attributes,
    context: ctx,
  });
  if (toConsole) console[level === "debug" ? "log" : level](`[${serviceName}] ${level} ${message}`, attributes);
}

export const logger = {
  debug: (message: string, attrs?: Attributes) => emit("debug", message, attrs),
  info: (message: string, attrs?: Attributes) => emit("info", message, attrs),
  warn: (message: string, attrs?: Attributes) => emit("warn", message, attrs),
  error: (message: string, attrs?: Attributes) => emit("error", message, attrs),
};
