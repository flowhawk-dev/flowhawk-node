# @flowhawk/sdk-node

The Flowhawk SDK for Node.js: a thin OpenTelemetry distribution that tags every span, log and metric with the business flow and step it belongs to, samples whole traces by the flow's collection policy, redacts attributes, and takes new settings from the Flowhawk control plane without a redeploy. Standard OpenTelemetry instrumentation keeps working underneath.

```bash
npm install @flowhawk/sdk-node
```

Docs: [flowhawk.dev/docs/sending-data](https://flowhawk.dev/docs/sending-data).

## Where it sends

On the hosted service, set these where the service runs. The key is a **Services** key from Settings > API keys.

```
FLOWHAWK_API_KEY=<ingest key>
FLOWHAWK_CONTROL_URL=https://api.flowhawk.dev
OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.flowhawk.dev
FLOWHAWK_ENVIRONMENT=production
```

Without the two addresses the SDK sends to a Flowhawk on this machine (`http://localhost:4000` and `http://localhost:4318`). Set `FLOWHAWK_ENVIRONMENT` (or `NODE_ENV`) where the service runs in production: flow health, flow alerts and the watcher count `production` and `prod` only, and an SDK with no environment reports `development`.

## Set up

Load it first, before anything else in your entry file:

```js
require("@flowhawk/sdk-node").init({ service: "orders" });
```

| Option | Default | What it is |
| --- | --- | --- |
| `service` | required | `service.name` |
| `version` | | `service.version`; deploy markers come from its changes |
| `environment` | `FLOWHAWK_ENVIRONMENT`, `NODE_ENV` or `development` | `deployment.environment` |
| `endpoint` | `OTEL_EXPORTER_OTLP_ENDPOINT` or `http://localhost:4318` | OTLP HTTP base URL |
| `controlUrl` | `FLOWHAWK_CONTROL_URL` or `http://localhost:4000` | Flowhawk API, polled at `/v1/opamp` |
| `apiKey` | `FLOWHAWK_API_KEY` | Workspace ingest key (Settings > API keys); not needed in local dev mode |
| `codeSkip` | `FLOWHAWK_CODE_SKIP` (comma separated) | Path fragments of your own query helpers, skipped when recording where a database query is called |

Instrumented out of the box, when your app uses them: HTTP in and out (`http`, `fetch`), Express, Fastify, Koa, hapi, NestJS and GraphQL; Postgres (`pg`), MySQL (`mysql2`), MongoDB and Redis (`ioredis`, `redis`); RabbitMQ (`amqplib`) and Kafka (`kafkajs`). Add any other OpenTelemetry instrumentation with `init({ instrumentations: [...] })`.

Errors and logs need no code either. An error a request handler throws (Express, Fastify, Koa, NestJS) is recorded on its request with its stack, so it shows up as an Issue; an uncaught exception goes out as a log with its stack. Lines written with `console`, pino, winston or bunyan are sent as logs, tied to their request and flow, under the flow's log level and redaction, and still printed. `consoleLogs: false` or `FLOWHAWK_CONSOLE_LOGS=off` leaves the console alone. `recordError(err)` records an error you caught yourself on the current request.

## API

```ts
import { withStep, setCustomer, recordError, logger, count, histogram, upDown, gauge, traceLlm } from "@flowhawk/sdk-node";

// A job or queue consumer that no route matches
await withStep("payouts", "settle", async (span) => settle(batch));

// Who the request is for (an id, not an email): their page lists it, and issues count them
setCustomer(account.id);

// An error you caught and handled: it becomes an issue and the request counts as failed
try { await charge(order); } catch (err) { recordError(err); res.status(502).end(); }

// Logs carry the trace, span, flow and step
logger.info("payout settled", { "payout.id": id });

// App metrics: flow and step come from the active request; labels not in the metric's catalog entry are dropped
count("orders.placed", 1, { plan: "team" });
histogram("pdf.render_ms", ms);
gauge("queue.depth", () => queue.size(), { queue: "emails" });

// An LLM call as a gen_ai span; prompts and completions only when the flow captures them
const answer = await traceLlm({ system: "anthropic", model: "claude-haiku-5-5", operation: "chat", input: prompt }, async () => {
  const r = await callModel(prompt);
  return { value: r.text, output: r.text, inputTokens: r.usage.input, outputTokens: r.usage.output };
});
```

`shutdown()` flushes before exit; `currentConfig()` returns the config the control plane last sent.

## Behaviour

Until the first config arrives the SDK keeps everything and tags nothing, and it never throws into your app. Model calls and an agent's tool and agent spans are always kept, so AI cost per flow and agent runs stay complete. The Python SDK (`flowhawk-sdk` on PyPI) behaves the same, and both are tested against the same cases.

Full description: [flowhawk.dev/docs/sending-data](https://flowhawk.dev/docs/sending-data).
