import type { FieldChange, PageChangedEvent } from "@parthenope/contracts";
import type { TemplateVariables } from "../template.js";

function displayValue(value: string | null): string {
  return value === null ? "∅" : JSON.stringify(value);
}

function formatDetail(detail: FieldChange): string {
  return `  - \`${detail.field}\` (${detail.kind}): ${displayValue(detail.before)} → ${displayValue(detail.after)}`;
}

/** Deterministic Markdown summary consumed by the templates in config-data. */
export function buildChangesMarkdown(event: PageChangedEvent): string {
  const lines: string[] = [];
  for (const diff of event.diffs) {
    lines.push(`- **${diff.strategyId}** (\`${diff.kind}\`): ${diff.summary}`);
    for (const detail of diff.details) {
      lines.push(formatDetail(detail));
    }
  }
  return lines.length > 0 ? lines.join("\n") : "- Nessuna modifica dettagliata";
}

export function buildTemplateVariables(event: PageChangedEvent): TemplateVariables {
  return {
    eventId: event.eventId,
    sourceId: event.sourceId,
    sourceName: event.sourceName,
    targetUrl: event.targetUrl,
    title: event.title,
    detectedAt: event.detectedAt,
    previousSnapshotId: event.previousSnapshotId,
    currentSnapshotId: event.currentSnapshotId,
    changesMarkdown: buildChangesMarkdown(event),
  };
}
