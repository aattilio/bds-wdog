import { describe, expect, it } from "vitest";
import { loadAppConfig } from "@parthenope/config-data";
import {
  canonicalJson,
  computeLineDelta,
  createDiffStrategies,
  DomTextDiffStrategy,
  hashJson,
  HtmlHashDiffStrategy,
  MetadataDiffStrategy,
  PdfLinksDiffStrategy,
  sha256Hex,
} from "../src/index.js";
import { makeAttachment, makeSnapshot } from "./fixtures.js";

const textOptions = { id: "content-text", maxPreviewLines: 2, maxPreviewChars: 100 };

describe("hash helpers", () => {
  it("canonicalJson sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: true, c: [2, 1] } })).toBe(
      '{"a":{"c":[2,1],"d":true},"b":1}',
    );
    expect(hashJson({ a: 1, b: 2 })).toBe(hashJson({ b: 2, a: 1 }));
    expect(hashJson({ a: 1, b: 2 })).not.toBe(hashJson({ a: 2, b: 1 }));
    expect(sha256Hex("abc")).toHaveLength(64);
  });
});

describe("HtmlHashDiffStrategy", () => {
  const strategy = new HtmlHashDiffStrategy("page-html");

  it("reports unchanged when the page HTML hash is equal", () => {
    const diff = strategy.diff(makeSnapshot(), makeSnapshot());
    expect(diff).toMatchObject({ strategyId: "page-html", kind: "html-hash", changed: false });
    expect(diff.details).toEqual([]);
  });

  it("reports changed with before/after hashes without any clock dependency", () => {
    const diff = strategy.diff(
      makeSnapshot({ pageHtmlSha256: "aaa" }),
      makeSnapshot({ pageHtmlSha256: "bbb" }),
    );
    expect(diff.changed).toBe(true);
    expect(diff.details).toEqual([
      { field: "pageHtmlSha256", kind: "modified", before: "aaa", after: "bbb" },
    ]);
  });
});

describe("DomTextDiffStrategy", () => {
  const strategy = new DomTextDiffStrategy(textOptions);

  it("ignores differences outside normalized DOM text (hashes equal)", () => {
    const diff = strategy.diff(
      makeSnapshot({ contentHtmlSha256: "html-a", domText: "Stesso testo" }),
      makeSnapshot({ contentHtmlSha256: "html-b", domText: "Stesso testo" }),
    );
    expect(diff.changed).toBe(false);
  });

  it("computes a deterministic prefix/suffix line delta and respects preview limits", () => {
    const before = ["titolo", "riga 1", "riga 2", "riga 3", "coda"].join("\n");
    const after = ["titolo", "riga 1", "nuova A", "nuova B", "nuova C", "coda"].join("\n");
    const delta = computeLineDelta(before, after);
    expect(delta).toEqual({
      removed: ["riga 2", "riga 3"],
      added: ["nuova A", "nuova B", "nuova C"],
    });

    const diff = strategy.diff(makeSnapshot({ domText: before }), makeSnapshot({ domText: after }));
    expect(diff.changed).toBe(true);
    expect(diff.summary).toBe("Normalized DOM text changed (+3/-2 lines)");
    expect(diff.details).toHaveLength(1);
    expect(diff.details[0]?.before).toBe("riga 2\nriga 3");
    expect(diff.details[0]?.after).toBe("nuova A\nnuova B\n… (1 more lines)");
  });

  it("produces the same diff on repeated calls", () => {
    const previous = makeSnapshot({ domText: "uno\ndue" });
    const current = makeSnapshot({ domText: "uno\ntre" });
    expect(strategy.diff(previous, current)).toEqual(strategy.diff(previous, current));
  });

  it("handles pure additions with a null before preview", () => {
    const diff = strategy.diff(makeSnapshot({ domText: "uno" }), makeSnapshot({ domText: "uno\ndue" }));
    expect(diff.details[0]).toMatchObject({ before: null, after: "due" });
  });

  it("clips previews to maxPreviewChars", () => {
    const long = "x".repeat(200);
    const diff = strategy.diff(makeSnapshot({ domText: "a" }), makeSnapshot({ domText: `a\n${long}` }));
    expect(diff.details[0]?.after?.length).toBeLessThanOrEqual(101);
    expect(diff.details[0]?.after?.endsWith("…")).toBe(true);
  });
});

describe("MetadataDiffStrategy", () => {
  const strategy = new MetadataDiffStrategy({ id: "metadata", fields: ["titolo", "dataModifica", "autore", "nuovo"] });

  it("reports modified, added and removed fields in configured order", () => {
    const previous = makeSnapshot({ metadata: { titolo: "Vecchio", dataModifica: 1, autore: "A" } });
    const current = makeSnapshot({ metadata: { titolo: "Nuovo", dataModifica: 1, nuovo: true } });
    const diff = strategy.diff(previous, current);
    expect(diff.changed).toBe(true);
    expect(diff.details).toEqual([
      { field: "titolo", kind: "modified", before: '"Vecchio"', after: '"Nuovo"' },
      { field: "autore", kind: "removed", before: '"A"', after: null },
      { field: "nuovo", kind: "added", before: null, after: "true" },
    ]);
    expect(diff.summary).toContain("titolo, autore, nuovo");
  });

  it("is key-order independent inside nested JSON values", () => {
    const diff = strategy.diff(
      makeSnapshot({ metadata: { titolo: { a: 1, b: 2 } } }),
      makeSnapshot({ metadata: { titolo: { b: 2, a: 1 } } }),
    );
    expect(diff.changed).toBe(false);
  });
});

describe("PdfLinksDiffStrategy", () => {
  const strategy = new PdfLinksDiffStrategy("pdf-attachments");

  it("detects added, removed and modified PDF attachments sorted by URL", () => {
    const previous = makeSnapshot({
      attachments: [
        makeAttachment({ url: "https://example.test/b.pdf", label: "B" }),
        makeAttachment({ url: "https://example.test/a.pdf", label: "A" }),
      ],
    });
    const current = makeSnapshot({
      attachments: [
        makeAttachment({ url: "https://example.test/a.pdf", label: "A aggiornato" }),
        makeAttachment({ url: "https://example.test/c.pdf", label: "C", fingerprint: "fp-c" }),
      ],
    });
    const diff = strategy.diff(previous, current);
    expect(diff.changed).toBe(true);
    expect(diff.summary).toBe("PDF attachments changed (+1 added, -1 removed, ~1 modified)");
    expect(diff.details.map((detail) => [detail.kind, detail.after?.split(" ")[0] ?? detail.before?.split(" ")[0]])).toEqual([
      ["modified", "https://example.test/a.pdf"],
      ["removed", "https://example.test/b.pdf"],
      ["added", "https://example.test/c.pdf"],
    ]);
    expect(diff.details[0]?.after).toContain("label=A aggiornato");
  });

  it("detects a fingerprint-only change (same URL and label)", () => {
    const diff = strategy.diff(
      makeSnapshot({ attachments: [makeAttachment({ fingerprint: "old" })] }),
      makeSnapshot({ attachments: [makeAttachment({ fingerprint: "new" })] }),
    );
    expect(diff.changed).toBe(true);
    expect(diff.details[0]?.kind).toBe("modified");
  });

  it("is unchanged for equal attachment lists", () => {
    expect(strategy.diff(makeSnapshot(), makeSnapshot()).changed).toBe(false);
  });
});

describe("createDiffStrategies factory", () => {
  it("builds only enabled strategies from config-data in declared order", () => {
    const config = loadAppConfig();
    const all = createDiffStrategies(config.source.diff);
    expect(all.map((strategy) => strategy.kind)).toEqual([
      "html-hash",
      "dom-text",
      "metadata",
      "pdf-links",
    ]);

    const partial = {
      ...config.source.diff,
      strategies: config.source.diff.strategies.map((strategy) =>
        strategy.kind === "dom-text" ? { ...strategy, enabled: false } : strategy,
      ),
    };
    const filtered = createDiffStrategies(partial);
    expect(filtered.map((strategy) => strategy.kind)).toEqual(["html-hash", "metadata", "pdf-links"]);
  });
});
