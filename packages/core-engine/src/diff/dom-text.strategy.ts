import type { FieldChange, PageSnapshot, StrategyDiff } from "@parthenope/contracts";
import type { DiffStrategy } from "./diff-strategy.js";

export interface DomTextDiffOptions {
  readonly id: string;
  readonly maxPreviewLines: number;
  readonly maxPreviewChars: number;
}

interface LineDelta {
  readonly removed: readonly string[];
  readonly added: readonly string[];
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split("\n");
}

/**
 * Deterministic, linear-time line delta: trims the common prefix and suffix,
 * then reports the changed middle block. It is intentionally not a heuristic
 * diff: the same inputs always produce the same output.
 */
export function computeLineDelta(before: string, after: string): LineDelta {
  const a = splitLines(before);
  const b = splitLines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    removed: a.slice(prefix, a.length - suffix),
    added: b.slice(prefix, b.length - suffix),
  };
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function previewLines(lines: readonly string[], limit: number): string {
  const head = lines.slice(0, limit).join("\n");
  return lines.length > limit ? `${head}\n… (${lines.length - limit} more lines)` : head;
}

/** Strategy: compares normalized DOM text extracted from the article content. */
export class DomTextDiffStrategy implements DiffStrategy {
  public readonly kind = "dom-text" as const;
  public readonly id: string;
  private readonly maxPreviewLines: number;
  private readonly maxPreviewChars: number;

  public constructor(options: DomTextDiffOptions) {
    this.id = options.id;
    this.maxPreviewLines = options.maxPreviewLines;
    this.maxPreviewChars = options.maxPreviewChars;
  }

  public diff(previous: PageSnapshot, current: PageSnapshot): StrategyDiff {
    const changed = previous.domTextSha256 !== current.domTextSha256;
    if (!changed) {
      return {
        strategyId: this.id,
        kind: this.kind,
        changed: false,
        summary: "Normalized DOM text unchanged",
        details: [],
      };
    }
    const delta = computeLineDelta(previous.domText, current.domText);
    const before = clip(previewLines(delta.removed, this.maxPreviewLines), this.maxPreviewChars);
    const after = clip(previewLines(delta.added, this.maxPreviewLines), this.maxPreviewChars);
    const detail: FieldChange = {
      field: "domText",
      kind: "modified",
      before: before.length > 0 ? before : null,
      after: after.length > 0 ? after : null,
    };
    return {
      strategyId: this.id,
      kind: this.kind,
      changed: true,
      summary: `Normalized DOM text changed (+${delta.added.length}/-${delta.removed.length} lines)`,
      details: [detail],
    };
  }
}
