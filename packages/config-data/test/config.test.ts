import { describe, expect, it } from "vitest";
import {
  ConfigValidationError,
  defaultConfigPath,
  EnvironmentConfigError,
  loadAppConfig,
  parseAppConfig,
  parseCsvList,
  parseRecipientList,
} from "../src/index.js";

function rawConfig(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(loadAppConfig())) as Record<string, unknown>;
}

describe("config-data catalog", () => {
  it("loads and validates the shipped Uniparthenope catalog", () => {
    expect(defaultConfigPath()).toMatch(/sources\/uniparthenope\.json$/);
    const config = loadAppConfig();
    expect(config.schemaVersion).toBe(1);
    expect(config.source.targetUrl).toBe(
      "https://www.uniparthenope.it/Portale-Ateneo/articolo/SELEZIONE_PER_TITOLI_COLLABORAZI3b8c2d0cce724c1893e6c311d286c188",
    );
    expect(config.source.targetUrl).toBe(config.source.page.url);
    expect(config.source.page.url).not.toBe(config.source.content.url);
    expect(config.source.diff.strategies.map((strategy) => strategy.kind)).toEqual([
      "html-hash",
      "dom-text",
      "metadata",
      "pdf-links",
    ]);
    expect(config.source.notification.channels["github-native-watch"].enabled).toBe(true);
    expect(config.source.notification.channels.mock.enabled).toBe(false);
    expect(config.source.notification.channels.mock.allowInProduction).toBe(false);
    expect(config.source.notification.channels["optin-email"].recipients).toEqual([]);
  });

  it("keeps URLs, regexes, limits and templates out of source code in one data file", () => {
    const config = loadAppConfig();
    const extraction = config.source.extraction;
    expect(extraction.attachmentUrlPatterns.length).toBeGreaterThan(0);
    expect(() => new RegExp(extraction.pdfExtensionPattern)).not.toThrow();
    expect(() => new RegExp(extraction.pdfContentTypePattern)).not.toThrow();
    expect(config.source.extraction.probe.maxAttachments).toBeGreaterThan(0);
    expect(config.source.http.retry.maxAttempts).toBeGreaterThan(1);
    expect(config.source.notification.channels["github-native-watch"].bodyTemplate).toContain("{targetUrl}");
    expect(config.source.notification.channels["optin-email"].textTemplate).toContain("{targetUrl}");
  });
});

describe("runtime schema validation", () => {
  it("rejects an invalid target URL", () => {
    const raw = rawConfig();
    const source = raw.source as Record<string, unknown>;
    (source.page as Record<string, unknown>).url = "not-a-url";
    expect(() => parseAppConfig(raw)).toThrow(ConfigValidationError);
  });

  it("rejects invalid regular expressions", () => {
    const raw = rawConfig();
    const source = raw.source as Record<string, unknown>;
    const extraction = source.extraction as Record<string, unknown>;
    extraction.pdfExtensionPattern = "([unclosed";
    try {
      parseAppConfig(raw);
      expect.unreachable("expected validation to fail");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ConfigValidationError);
      const issues = (error as ConfigValidationError).issues;
      expect(issues.some((issue) => issue.path.includes("pdfExtensionPattern"))).toBe(true);
    }
  });

  it("rejects duplicate strategy ids", () => {
    const raw = rawConfig();
    const source = raw.source as Record<string, unknown>;
    const diff = source.diff as Record<string, unknown>;
    const strategies = diff.strategies as Record<string, unknown>[];
    const first = strategies[0];
    if (first !== undefined) {
      first.id = "duplicated";
      elseDuplicate(strategies, first);
    }
    const parsed = () => parseAppConfig(raw);
    expect(parsed).toThrow(/Duplicate strategy id/);
  });

  it("rejects enabling the mock channel for production", () => {
    const raw = rawConfig();
    const source = raw.source as Record<string, unknown>;
    const notification = source.notification as Record<string, unknown>;
    const channels = notification.channels as Record<string, Record<string, unknown>>;
    const mock = channels.mock;
    if (mock !== undefined) {
      mock.allowInProduction = true;
    }
    expect(() => parseAppConfig(raw)).toThrow(ConfigValidationError);
  });

  it("requires at least one enabled notification channel", () => {
    const raw = rawConfig();
    const source = raw.source as Record<string, unknown>;
    const notification = source.notification as Record<string, unknown>;
    const channels = notification.channels as Record<string, Record<string, unknown>>;
    for (const channel of Object.values(channels)) {
      channel.enabled = false;
    }
    expect(() => parseAppConfig(raw)).toThrow(/At least one notification channel/);
  });

  it("rejects unknown keys (strict data contract)", () => {
    const raw = rawConfig();
    raw.unexpected = true;
    expect(() => parseAppConfig(raw)).toThrow(ConfigValidationError);
  });
});

function elseDuplicate(strategies: Record<string, unknown>[], first: Record<string, unknown>): void {
  const second = strategies[1];
  if (second !== undefined) {
    second.id = first.id;
  }
}

describe("environment helpers", () => {
  it("parses explicit email lists and ignores empty entries", () => {
    expect(parseCsvList(" a@example.org, ,b@example.org ")).toEqual(["a@example.org", "b@example.org"]);
    expect(parseCsvList(undefined)).toEqual([]);
    expect(parseRecipientList("a@example.org,b@example.org", "TEST")).toEqual([
      "a@example.org",
      "b@example.org",
    ]);
  });

  it("rejects invalid email addresses", () => {
    expect(() => parseRecipientList("ok@example.org,not-an-email", "TEST")).toThrow(
      EnvironmentConfigError,
    );
  });
});
