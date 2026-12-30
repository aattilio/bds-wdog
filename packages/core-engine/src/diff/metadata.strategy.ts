import type { FieldChange, JsonValue, PageSnapshot, StrategyDiff } from "@parthenope/contracts";
import { canonicalJson } from "../hash.js";
import type { DiffStrategy } from "./diff-strategy.js";

export interface MetadataDiffOptions {
  readonly id: string;
  readonly fields: readonly string[];
}

function serialize(value: JsonValue | undefined): string | null {
  return value === undefined ? null : canonicalJson(value);
}

/** Strategy: field-by-field comparison of curated article metadata. */
export class MetadataDiffStrategy implements DiffStrategy {
  public readonly kind = "metadata" as const;
  public readonly id: string;
  private readonly fields: readonly string[];

  public constructor(options: MetadataDiffOptions) {
    this.id = options.id;
    this.fields = options.fields;
  }

  public diff(previous: PageSnapshot, current: PageSnapshot): StrategyDiff {
    const details: FieldChange[] = [];
    for (const field of this.fields) {
      const before = previous.metadata[field];
      const after = current.metadata[field];
      if (canonicalJson(before ?? null) === canonicalJson(after ?? null)) {
        continue;
      }
      const hadBefore = Object.hasOwn(previous.metadata, field);
      const hasAfter = Object.hasOwn(current.metadata, field);
      details.push({
        field,
        kind: !hadBefore ? "added" : !hasAfter ? "removed" : "modified",
        before: serialize(before),
        after: serialize(after),
      });
    }
    return {
      strategyId: this.id,
      kind: this.kind,
      changed: details.length > 0,
      summary:
        details.length > 0
          ? `Metadata changed in ${details.length} field(s): ${details.map((detail) => detail.field).join(", ")}`
          : "Metadata unchanged",
      details,
    };
  }
}
