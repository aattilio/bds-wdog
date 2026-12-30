import type { MetricLabels, MetricsPort, MetricsSnapshot } from "@parthenope/contracts";

function metricKey(name: string, labels?: MetricLabels): string {
  if (labels === undefined) {
    return name;
  }
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) {
    return name;
  }
  const rendered = entries.map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(",");
  return `${name}{${rendered}}`;
}

export class InMemoryMetrics implements MetricsPort {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private readonly observations = new Map<string, number[]>();

  public increment(name: string, value = 1, labels?: MetricLabels): void {
    const key = metricKey(name, labels);
    this.counters.set(key, (this.counters.get(key) ?? 0) + value);
  }

  public gauge(name: string, value: number, labels?: MetricLabels): void {
    this.gauges.set(metricKey(name, labels), value);
  }

  public observe(name: string, value: number, labels?: MetricLabels): void {
    const key = metricKey(name, labels);
    const values = this.observations.get(key) ?? [];
    values.push(value);
    this.observations.set(key, values);
  }

  public snapshot(): MetricsSnapshot {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      observations: Object.fromEntries(
        [...this.observations.entries()].map(([key, values]) => [key, [...values]]),
      ),
    };
  }
}
