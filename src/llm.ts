// LLM calls as OpenTelemetry gen_ai CLIENT spans. Prompts and completions are recorded only
// when the flow's policy turns on llm.capturePrompts (off by default and before any config).
import { context, trace, SpanKind, SpanStatusCode, type Span } from "@opentelemetry/api";
import { flowOfContext } from "./tagging";
import { policyFor } from "./state";

export type LlmRequest = {
  /** gen_ai.system, e.g. "anthropic". */
  system: string;
  /** gen_ai.request.model. */
  model: string;
  /** gen_ai.operation.name, e.g. "chat". */
  operation: string;
  /** The prompt; recorded as gen_ai.prompt only with capturePrompts. */
  input?: string;
  maxTokens?: number;
  temperature?: number;
};

export type LlmResult<T> = {
  value: T;
  /** The completion; recorded as gen_ai.completion only with capturePrompts. */
  output?: string;
  responseModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  finishReason?: string;
};

/** Runs `fn` inside a gen_ai span named "<operation> <model>" and returns its value. */
export function traceLlm<T>(req: LlmRequest, fn: (span: Span) => Promise<LlmResult<T>>): Promise<T> {
  const capture = policyFor(flowOfContext(context.active())?.flow)?.llm?.capturePrompts === true;
  const tracer = trace.getTracer("flowhawk-sdk");
  return tracer.startActiveSpan(
    `${req.operation} ${req.model}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "gen_ai.system": req.system,
        "gen_ai.request.model": req.model,
        "gen_ai.operation.name": req.operation,
        ...(req.maxTokens !== undefined && { "gen_ai.request.max_tokens": req.maxTokens }),
        ...(req.temperature !== undefined && { "gen_ai.request.temperature": req.temperature }),
        ...(capture && req.input !== undefined && { "gen_ai.prompt": req.input }),
      },
    },
    async (span) => {
      try {
        const r = await fn(span);
        span.setAttribute("gen_ai.response.model", r.responseModel ?? req.model);
        if (r.inputTokens !== undefined) span.setAttribute("gen_ai.usage.input_tokens", r.inputTokens);
        if (r.outputTokens !== undefined) span.setAttribute("gen_ai.usage.output_tokens", r.outputTokens);
        if (r.finishReason) span.setAttribute("gen_ai.response.finish_reasons", [r.finishReason]);
        if (capture && r.output !== undefined) span.setAttribute("gen_ai.completion", r.output);
        return r.value;
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e));
        span.setAttribute("error.type", err.name);
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
        throw e;
      } finally {
        span.end();
      }
    },
  );
}
