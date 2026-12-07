// Remote-control client: polls the control plane's OpAMP endpoint (JSON over HTTP) and
// applies the returned config. Never throws into the host app; until a config arrives the
// SDK keeps everything and tags nothing, but still applies the default redaction.
import { randomUUID } from "node:crypto";
import { context } from "@opentelemetry/api";
import { suppressTracing } from "@opentelemetry/core";
import { BusinessMap, CollectionPolicy, SdkMetricsConfig, type AgentToServer, type SdkRemoteConfig, type ServerToAgent } from "@flowhawk/schema";
import { getApplied, setApplied, stats } from "./state";

export const SDK_ID = "flowhawk-node/0.1.2";

export type ControlOptions = { url: string; service: string; version?: string; /** Workspace ingest key, sent as the bearer token. */ apiKey?: string };

/** Validates a received config and fills schema defaults; throws on an invalid one. */
export function parseRemoteConfig(raw: SdkRemoteConfig): SdkRemoteConfig {
  const policies: Record<string, CollectionPolicy> = {};
  for (const [flow, p] of Object.entries(raw.policies ?? {})) policies[flow] = CollectionPolicy.parse(p);
  return {
    map: BusinessMap.parse(raw.map),
    policies,
    defaultPolicy: CollectionPolicy.parse(raw.defaultPolicy),
    boosts: raw.boosts ?? {},
    metrics: SdkMetricsConfig.parse(raw.metrics),
  };
}

/** The ingest key as the bearer token, for /v1/opamp and the OTLP exports; nothing without a key (local dev mode). */
export function authHeaders(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

/**
 * Why the ingest key must not go to this control URL, or undefined when it may: plain http sends it in the
 * clear, so it is allowed only to this machine (localhost, 127.x, ::1) or with
 * FLOWHAWK_ALLOW_INSECURE_CONTROL_URL=true (a private network). Without a key nothing secret is sent.
 */
export function insecureControlUrl(url: string, apiKey?: string, allow = process.env.FLOWHAWK_ALLOW_INSECURE_CONTROL_URL === "true"): string | undefined {
  if (!apiKey || allow) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `control URL ${url} is not a URL`;
  }
  if (u.protocol === "https:") return undefined;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (u.protocol === "http:" && (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host))) return undefined;
  return `refusing to send the ingest key to ${u.origin} over plain http: use https, or set FLOWHAWK_ALLOW_INSECURE_CONTROL_URL=true on a private network`;
}

/**
 * A warning when telemetry carries the ingest key over plain http to another machine, or undefined. Unlike the control
 * URL this is not refused: a collector on the team's own network often listens on plain http. The same check as
 * insecureControlUrl, and FLOWHAWK_ALLOW_INSECURE_CONTROL_URL=true silences it.
 */
export function plainHttpKeyWarning(endpoint: string, apiKey?: string, allow = process.env.FLOWHAWK_ALLOW_INSECURE_CONTROL_URL === "true"): string | undefined {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" || !insecureControlUrl(endpoint, apiKey, allow)) return undefined;
  return `sending the ingest key to ${u.origin} over plain http, where anyone on the network can read it: use https, or set FLOWHAWK_ALLOW_INSECURE_CONTROL_URL=true if this is a collector on your private network`;
}

export class ControlClient {
  private readonly uid = randomUUID();
  private seq = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private lastWarn = 0;
  private failures = 0;
  private status?: AgentToServer["remote_config_status"];

  constructor(private readonly opts: ControlOptions) {}

  start(): void {
    const insecure = insecureControlUrl(this.opts.url, this.opts.apiKey);
    if (insecure) return this.warn(`${insecure}; remote config is off`);
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async tick(): Promise<void> {
    let next = 5;
    try {
      next = (await this.poll()) ?? next;
      this.failures = 0;
    } catch (e) {
      // Server gone: the last config stays applied (its redaction with it) until it returns. Dropping it would export
      // what the workspace's own redact and drop rules remove; only the defaults apply without a config.
      this.failures++;
      this.warn(`control plane unreachable at ${this.opts.url}: ${(e as Error).message}`);
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.tick(), Math.max(1, next) * 1000);
    this.timer.unref();
  }

  private async poll(): Promise<number | undefined> {
    const body: AgentToServer = {
      instance_uid: this.uid,
      sequence_num: ++this.seq,
      agent_description: { service: this.opts.service, version: this.opts.version, sdk: SDK_ID },
      remote_config_status: this.status,
      health: { healthy: true, spans_exported: stats.kept, spans_dropped: stats.dropped },
    };
    // The SDK's own traffic must not be traced (undici/http instrumentation).
    const res = await context.with(suppressTracing(context.active()), () =>
      fetch(`${this.opts.url.replace(/\/$/, "")}/v1/opamp`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(this.opts.apiKey) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
      }),
    );
    if (res.status === 401) throw new Error(`HTTP 401: ${this.opts.apiKey ? "the ingest key was rejected" : "set FLOWHAWK_API_KEY to a workspace ingest key"}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const msg = (await res.json()) as ServerToAgent;
    const rc = msg.remote_config;
    if (rc && rc.config_hash !== getApplied()?.hash) {
      try {
        setApplied({ hash: rc.config_hash, config: parseRemoteConfig(rc.config) });
        this.status = { last_remote_config_hash: rc.config_hash, status: "APPLIED" };
      } catch (e) {
        // Keep the previous config; report the failure on the next poll.
        this.status = { last_remote_config_hash: rc.config_hash, status: "FAILED", error_message: String((e as Error).message).slice(0, 500) };
        this.warn(`rejected remote config ${rc.config_hash}: ${(e as Error).message}`);
      }
    }
    return msg.poll_interval_s;
  }

  /** At most one warning per minute. */
  private warn(text: string): void {
    const now = Date.now();
    if (now - this.lastWarn < 60_000) return;
    this.lastWarn = now;
    console.warn(`[flowhawk-sdk] ${text}`);
  }
}
