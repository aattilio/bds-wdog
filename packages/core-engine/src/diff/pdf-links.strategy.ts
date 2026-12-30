import type { AttachmentSnapshot, FieldChange, PageSnapshot, StrategyDiff } from "@parthenope/contracts";
import type { DiffStrategy } from "./diff-strategy.js";

function indexByUrl(attachments: readonly AttachmentSnapshot[]): Map<string, AttachmentSnapshot> {
  return new Map(attachments.map((attachment) => [attachment.url, attachment]));
}

function describe(attachment: AttachmentSnapshot): string {
  const metadata = [
    `label=${attachment.label}`,
    `contentType=${attachment.contentType ?? "unknown"}`,
    `contentLength=${attachment.contentLength === null ? "unknown" : String(attachment.contentLength)}`,
    `fingerprint=${attachment.fingerprint}`,
  ].join("; ");
  return `${attachment.url} (${metadata})`;
}

function hasChanged(previous: AttachmentSnapshot, current: AttachmentSnapshot): boolean {
  return describe(previous) !== describe(current);
}

/** Strategy: compares the PDF attachment list (URLs, labels and probe fingerprints). */
export class PdfLinksDiffStrategy implements DiffStrategy {
  public readonly kind = "pdf-links" as const;
  public readonly id: string;

  public constructor(id: string) {
    this.id = id;
  }

  public diff(previous: PageSnapshot, current: PageSnapshot): StrategyDiff {
    const before = indexByUrl(previous.attachments);
    const after = indexByUrl(current.attachments);
    const details: FieldChange[] = [];
    let added = 0;
    let removed = 0;
    let modified = 0;

    for (const url of [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a.localeCompare(b))) {
      const oldAttachment = before.get(url);
      const newAttachment = after.get(url);
      if (oldAttachment === undefined && newAttachment !== undefined) {
        added += 1;
        details.push({ field: "attachment", kind: "added", before: null, after: describe(newAttachment) });
      } else if (oldAttachment !== undefined && newAttachment === undefined) {
        removed += 1;
        details.push({ field: "attachment", kind: "removed", before: describe(oldAttachment), after: null });
      } else if (oldAttachment !== undefined && newAttachment !== undefined && hasChanged(oldAttachment, newAttachment)) {
        modified += 1;
        details.push({
          field: "attachment",
          kind: "modified",
          before: describe(oldAttachment),
          after: describe(newAttachment),
        });
      }
    }

    const changed = details.length > 0;
    return {
      strategyId: this.id,
      kind: this.kind,
      changed,
      summary: changed
        ? `PDF attachments changed (+${added} added, -${removed} removed, ~${modified} modified)`
        : "PDF attachments unchanged",
      details,
    };
  }
}
