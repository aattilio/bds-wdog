import { createHash } from "node:crypto";
import type { JsonValue } from "@parthenope/contracts";

export interface HashOptions {
  readonly algorithm?: "sha256";
}

/** Deterministic JSON serialization: object keys are sorted, array order is preserved. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

export function sha256Hex(input: string, algorithm: NonNullable<HashOptions["algorithm"]> = "sha256"): string {
  return createHash(algorithm).update(input, "utf8").digest("hex");
}

export function hashJson(value: JsonValue, algorithm: NonNullable<HashOptions["algorithm"]> = "sha256"): string {
  return sha256Hex(canonicalJson(value), algorithm);
}
