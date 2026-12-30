import type { PageSnapshot, StrategyDiff } from "@parthenope/contracts";
import type { DiffStrategy } from "./diff-strategy.js";

/** Strategy: deterministic change detection on the SHA-256 of the public HTML shell. */
export class HtmlHashDiffStrategy implements DiffStrategy {
  public readonly kind = "html-hash" as const;
  public readonly id: string;

  public constructor(id: string) {
    this.id = id;
  }

  public diff(previous: PageSnapshot, current: PageSnapshot): StrategyDiff {
    const changed = previous.pageHtmlSha256 !== current.pageHtmlSha256;
    return {
      strategyId: this.id,
      kind: this.kind,
      changed,
      summary: changed ? "Public page HTML hash changed" : "Public page HTML hash unchanged",
      details: changed
        ? [
            {
              field: "pageHtmlSha256",
              kind: "modified",
              before: previous.pageHtmlSha256,
              after: current.pageHtmlSha256,
            },
          ]
        : [],
    };
  }
}
