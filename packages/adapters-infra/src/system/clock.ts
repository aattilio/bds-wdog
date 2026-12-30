import type { ClockPort } from "@parthenope/contracts";

export function systemClock(): ClockPort {
  return { now: () => new Date() };
}

export function fixedClock(isoTimestamp: string): ClockPort {
  const fixed = new Date(isoTimestamp);
  return { now: () => new Date(fixed.getTime()) };
}
