import { z } from "zod";

export class EnvironmentConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "EnvironmentConfigError";
  }
}

const emailSchema = z.string().email();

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

/** Parses explicit opt-in recipients and rejects invalid addresses at startup. */
export function parseRecipientList(raw: string | undefined, sourceName: string): readonly string[] {
  const entries = parseCsvList(raw);
  const invalid = entries.filter((entry) => !emailSchema.safeParse(entry).success);
  if (invalid.length > 0) {
    throw new EnvironmentConfigError(
      `${sourceName} contains invalid email address(es): ${invalid.join(", ")}`,
    );
  }
  return entries;
}
