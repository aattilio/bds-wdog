export interface RedactionOptions {
  readonly replacement: string;
  readonly sensitiveKeys: readonly string[];
  readonly maxDepth: number;
  readonly maxStringLength: number;
}

const DEPTH_MARKER = "[MaxDepth]";
const CIRCULAR_MARKER = "[Circular]";
const TRUNCATED_SUFFIX = "…[truncated]";

export type Redactor = (value: unknown) => unknown;

export function createRedactor(options: RedactionOptions): Redactor {
  const sensitiveKeys = options.sensitiveKeys.map((key) => key.toLowerCase());

  function isSensitiveKey(key: string): boolean {
    const lower = key.toLowerCase();
    return sensitiveKeys.some((needle) => lower.includes(needle));
  }

  function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
    if (value === null || value === undefined) {
      return value;
    }
    if (typeof value === "string") {
      if (value.length <= options.maxStringLength) {
        return value;
      }
      return `${value.slice(0, options.maxStringLength)}${TRUNCATED_SUFFIX}`;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (typeof value === "bigint") {
      return value.toString();
    }
    if (typeof value === "function" || typeof value === "symbol") {
      return `[${typeof value}]`;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (depth >= options.maxDepth) {
      return DEPTH_MARKER;
    }
    if (value instanceof Error) {
      if (seen.has(value)) {
        return CIRCULAR_MARKER;
      }
      seen.add(value);
      return {
        name: value.name,
        message: walk(value.message, depth + 1, seen),
        stack: walk(value.stack ?? null, depth + 1, seen),
      };
    }
    if (typeof value === "object") {
      if (seen.has(value)) {
        return CIRCULAR_MARKER;
      }
      seen.add(value);
      if (Array.isArray(value)) {
        return value.map((item) => walk(item, depth + 1, seen));
      }
      const output: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        output[key] = isSensitiveKey(key) ? options.replacement : walk(entry, depth + 1, seen);
      }
      return output;
    }
    return "[Unserializable]";
  }

  return (value: unknown) => walk(value, 0, new WeakSet<object>());
}
