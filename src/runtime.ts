// Process metrics: the "standard" set is CPU, memory, heap and event loop delay; "full" adds heap limit, event
// loop utilization and maximum delay. The level comes from workspace.yaml (metrics.runtime, with per-service
// overrides) through the remote config, and is read on every export, so a change applies without a redeploy.
import { metrics, type BatchObservableResult, type Observable } from "@opentelemetry/api";
import { monitorEventLoopDelay, performance, type EventLoopUtilization } from "node:perf_hooks";
import { getHeapStatistics } from "node:v8";
import { availableParallelism } from "node:os";
import type { MetricLevel, SdkRemoteConfig } from "@flowhawk/schema";
import { getApplied } from "./state";

/** The runtime level for a service. Standard until a config arrives. */
export function runtimeLevel(service: string, cfg: SdkRemoteConfig | undefined): MetricLevel {
  const m = cfg?.metrics;
  return m?.services[service]?.runtime ?? m?.runtime ?? "standard";
}

let stop: (() => void) | undefined;

export function startRuntimeMetrics(service: string): void {
  if (stop) return;
  const meter = metrics.getMeter("flowhawk-runtime");
  const names = new Map<Observable, string>();
  const gauge = (name: string, opts: { unit: string; description: string }) => {
    const g = meter.createObservableGauge(name, opts);
    names.set(g, name);
    return g;
  };
  const cpu = gauge("process.cpu.utilization", { unit: "1", description: "CPU time used by the process per second of wall time, divided by the available cores" });
  const rss = gauge("process.memory.usage", { unit: "By", description: "Resident set size" });
  const heapUsed = gauge("v8js.memory.heap.used", { unit: "By", description: "V8 heap in use" });
  const delayP99 = gauge("nodejs.eventloop.delay.p99", { unit: "s", description: "99th percentile event loop delay since the last export" });
  const heapLimit = gauge("v8js.memory.heap.limit", { unit: "By", description: "V8 heap size limit" });
  const delayMax = gauge("nodejs.eventloop.delay.max", { unit: "s", description: "Maximum event loop delay since the last export" });
  const elu = gauge("nodejs.eventloop.utilization", { unit: "1", description: "Share of time the event loop was busy since the last export" });

  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const cores = availableParallelism();
  let lastCpu = process.cpuUsage();
  let lastAt = performance.now();
  let lastElu: EventLoopUtilization = performance.eventLoopUtilization();

  const cb = (r: BatchObservableResult) => {
    const level = runtimeLevel(service, getApplied()?.config);
    const now = performance.now();
    const usage = process.cpuUsage(lastCpu);
    const wallUs = (now - lastAt) * 1000;
    lastCpu = process.cpuUsage();
    lastAt = now;
    const p99 = loop.percentile(99) / 1e9;
    const max = loop.max / 1e9;
    loop.reset();
    const e = performance.eventLoopUtilization(lastElu);
    lastElu = performance.eventLoopUtilization();
    if (level === "off") return;
    const drop = new Set(getApplied()?.config?.metrics?.drop ?? []);
    const observe = (o: Observable, v: number) => {
      if (!drop.has(names.get(o)!)) r.observe(o, v);
    };
    if (wallUs > 0) observe(cpu, (usage.user + usage.system) / wallUs / cores);
    observe(rss, process.memoryUsage.rss());
    observe(heapUsed, process.memoryUsage().heapUsed);
    if (Number.isFinite(p99) && p99 > 0) observe(delayP99, p99);
    if (level !== "full") return;
    observe(heapLimit, getHeapStatistics().heap_size_limit);
    if (Number.isFinite(max) && max > 0) observe(delayMax, max);
    observe(elu, e.utilization);
  };
  const all: Observable[] = [cpu, rss, heapUsed, delayP99, heapLimit, delayMax, elu];
  meter.addBatchObservableCallback(cb, all);
  stop = () => {
    meter.removeBatchObservableCallback(cb, all);
    loop.disable();
    stop = undefined;
  };
}

export function stopRuntimeMetrics(): void {
  stop?.();
}
