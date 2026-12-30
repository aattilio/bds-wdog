import { createHmac, timingSafeEqual } from "node:crypto";

const HEX_SHA256_PATTERN = /^[0-9a-f]{64}$/i;

export function signPayload(secret: string, rawBody: Buffer, prefix: string): string {
  const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `${prefix}${digest}`;
}

/**
 * Verifies GitHub's `X-Hub-Signature-256` header with a constant-time compare.
 * The raw request bytes must be used, never a re-serialized JSON object.
 */
export function verifyGitHubSignature(
  secret: string,
  rawBody: Buffer,
  headerValue: string | null,
  prefix: string,
): boolean {
  if (!headerValue?.startsWith(prefix)) {
    return false;
  }
  const providedHex = headerValue.slice(prefix.length);
  if (!HEX_SHA256_PATTERN.test(providedHex)) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const provided = Buffer.from(providedHex, "hex");
  return provided.length === expected.length && timingSafeEqual(expected, provided);
}
