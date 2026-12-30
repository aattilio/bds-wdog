import type { DiffConfig, StrategyConfig } from "@parthenope/config-data";
import type { DiffStrategy } from "./diff-strategy.js";
import { DomTextDiffStrategy } from "./dom-text.strategy.js";
import { HtmlHashDiffStrategy } from "./html-hash.strategy.js";
import { MetadataDiffStrategy } from "./metadata.strategy.js";
import { PdfLinksDiffStrategy } from "./pdf-links.strategy.js";

function buildStrategy(strategy: StrategyConfig, diffConfig: DiffConfig): DiffStrategy {
  switch (strategy.kind) {
    case "html-hash":
      return new HtmlHashDiffStrategy(strategy.id);
    case "dom-text":
      return new DomTextDiffStrategy({
        id: strategy.id,
        maxPreviewLines: diffConfig.textDiff.maxPreviewLines,
        maxPreviewChars: diffConfig.textDiff.maxPreviewChars,
      });
    case "metadata":
      return new MetadataDiffStrategy({ id: strategy.id, fields: strategy.fields });
    case "pdf-links":
      return new PdfLinksDiffStrategy(strategy.id);
  }
}

/**
 * GoF Factory: materializes the enabled Strategy objects from validated data.
 * Adding a new policy means adding a data variant + one switch branch, never
 * touching the watcher use case.
 */
export function createDiffStrategies(diffConfig: DiffConfig): readonly DiffStrategy[] {
  return diffConfig.strategies
    .filter((strategy) => strategy.enabled)
    .map((strategy) => buildStrategy(strategy, diffConfig));
}
