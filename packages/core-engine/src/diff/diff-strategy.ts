import type { DiffStrategyKind, PageSnapshot, StrategyDiff } from "@parthenope/contracts";

export interface DiffStrategy {
  readonly id: string;
  readonly kind: DiffStrategyKind;
  diff(previous: PageSnapshot, current: PageSnapshot): StrategyDiff;
}
