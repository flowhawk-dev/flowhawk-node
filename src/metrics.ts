// App metrics with flow context: count(), histogram(), upDown() and gauge() over the OpenTelemetry Meter API.
// Recorded inside a request, a point gets business.flow and business.step from the active span, the same way
// spans and logs do. The catalog's label allowlist (metrics/*.yaml) is applied before anything is recorded, so
// labels nobody declared never create series. Plain OpenTelemetry instruments keep working next to these.
import { context, metrics, type Attributes, type Counter, type Histogram, type ObservableGauge, type ObservableResult, type UpDownCounter } from "@opentelemetry/api";
import type { SdkRemoteConfig } from "@flowhawk/schema";
import { getApplied, policyFor } from "./state";
import { FLOW, STEP, flowOfContext } from "./tagging";

export type MetricLabels = Record<string, string | number | boolean>;
export type MetricOptions = { unit?: string; description?: string };

/**
 * The labels a point is recorded with, or null when the metric is turned off in the catalog or the flow's policy
 * has custom metrics off.
 * Pure given the config and flow, so it is tested without an SDK.
 */
export function pointLabels(name: string, labels: MetricLabels | undefined, flow: { flow: string; step: string } | undefined, cfg: SdkRemoteConfig | undefined): Attributes | null {
  if (cfg?.metrics?.drop?.includes(name)) return null;
  const own = labels?.[FLOW] !== undefined ? { flow: String(labels[FLOW]), step: String(labels[STEP] ?? "") } : undefined;
  const fs = own ?? flow;
  if (fs && policyFor(fs.flow, cfg)?.metrics.custom === false) return null;
  const keep = cfg?.metrics?.keep[name];
  const out: Attributes = {};
  for (const [k, v] of Object.entries(labels ?? {})) if (k !== FLOW && k !== STEP && (!keep || keep.includes(k))) out[k] = v;
  if (fs) {
    out[FLOW] = fs.flow;
    if (fs.step) out[STEP] = fs.step;
  }
  return out;
}

const meter = () => metrics.getMeter("flowhawk-app");
const counters = new Map<string, Counter>();
const histograms = new Map<string, Histogram>();
const upDowns = new Map<string, UpDownCounter>();

function labelsNow(name: string, labels?: MetricLabels): Attributes | null {
  return pointLabels(name, labels, flowOfContext(context.active()), getApplied()?.config);
}

/** Adds to a counter (orders placed, emails sent). Inside a request it carries the request's flow and step. */
export function count(name: string, value = 1, labels?: MetricLabels, opts: MetricOptions = {}): void {
  const attrs = labelsNow(name, labels);
  if (!attrs) return;
  let c = counters.get(name);
  if (!c) counters.set(name, (c = meter().createCounter(name, opts)));
  c.add(value, attrs);
}

/** Records a distribution (render time, basket size). */
export function histogram(name: string, value: number, labels?: MetricLabels, opts: MetricOptions = {}): void {
  const attrs = labelsNow(name, labels);
  if (!attrs) return;
  let h = histograms.get(name);
  if (!h) histograms.set(name, (h = meter().createHistogram(name, opts)));
  h.record(value, attrs);
}

/** Moves a value up or down (items in a queue, open connections). */
export function upDown(name: string, delta: number, labels?: MetricLabels, opts: MetricOptions = {}): void {
  const attrs = labelsNow(name, labels);
  if (!attrs) return;
  let u = upDowns.get(name);
  if (!u) upDowns.set(name, (u = meter().createUpDownCounter(name, opts)));
  u.add(delta, attrs);
}

export type GaugeReading = number | { value: number; labels?: MetricLabels }[];

/**
 * Reports a value read on each export (queue depth, pool usage). Read outside any request, so it reaches flows
 * through the service, unless the labels name a flow. Returns a function that stops it.
 */
export function gauge(name: string, read: () => GaugeReading, labels?: MetricLabels, opts: MetricOptions = {}): () => void {
  const g: ObservableGauge = meter().createObservableGauge(name, opts);
  const cb = (r: ObservableResult) => {
    let reading: GaugeReading;
    try {
      reading = read();
    } catch {
      return;
    }
    const points = typeof reading === "number" ? [{ value: reading, labels }] : reading.map((p) => ({ value: p.value, labels: { ...labels, ...p.labels } }));
    for (const p of points) {
      const attrs = pointLabels(name, p.labels, undefined, getApplied()?.config);
      if (attrs && Number.isFinite(p.value)) r.observe(p.value, attrs);
    }
  };
  g.addCallback(cb);
  return () => g.removeCallback(cb);
}
