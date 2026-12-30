export class EnvironmentConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EnvironmentConfigError";
  }
}

/** Parses a comma-separated list, trimming entries and dropping empty ones. */
export function parseCsvList(raw: string | undefined): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}
