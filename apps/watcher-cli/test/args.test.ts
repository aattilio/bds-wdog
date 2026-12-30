import { describe, expect, it } from "vitest";
import { DEFAULT_STATE_DIR, parseArgs, USAGE } from "../src/args.js";
import { runCli } from "../src/run-cli.js";

function captureIo(env: Record<string, string | undefined> = {}): {
  readonly env: Record<string, string | undefined>;
  readonly stdout: string[];
  readonly stderr: string[];
  readonly io: {
    readonly env: Record<string, string | undefined>;
    readonly stdout: (line: string) => void;
    readonly stderr: (line: string) => void;
  };
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env,
    stdout,
    stderr,
    io: {
      env,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
  };
}

describe("watcher-cli argument parsing", () => {
  it("uses defaults when no arguments are provided", () => {
    expect(parseArgs([], {})).toEqual({
      configPath: null,
      stateDir: DEFAULT_STATE_DIR,
      dryRun: false,
      testNotification: false,
      help: false,
    });
  });

  it("parses --config, --state-dir, --dry-run and --help", () => {
    expect(
      parseArgs(["--config", "custom.json", "--state-dir", "/tmp/state", "--dry-run"], {}),
    ).toEqual({
      configPath: "custom.json",
      stateDir: "/tmp/state",
      dryRun: true,
      testNotification: false,
      help: false,
    });
    expect(parseArgs(["--test-notification"], {})).toMatchObject({
      dryRun: false,
      testNotification: true,
    });
    expect(parseArgs(["-h"], {})).toMatchObject({ help: true });
    expect(parseArgs([], { WATCHDOG_STATE_DIR: "/var/lib/watchdog" })).toMatchObject({
      stateDir: "/var/lib/watchdog",
    });
  });

  it("tolerates the pnpm argument separator --", () => {
    expect(parseArgs(["--", "--dry-run", "--state-dir", "/tmp/state"], {})).toEqual({
      configPath: null,
      stateDir: "/tmp/state",
      dryRun: true,
      testNotification: false,
      help: false,
    });
  });

  it("rejects unknown options and missing values", () => {
    expect(() => parseArgs(["--unknown"], {})).toThrow(/Unknown argument: --unknown/);
    expect(() => parseArgs(["--config"], {})).toThrow(/--config requires a file path/);
    expect(() => parseArgs(["--config", "--dry-run"], {})).toThrow(/--config requires a file path/);
    expect(() => parseArgs(["--state-dir"], {})).toThrow(/--state-dir requires a directory path/);
  });
});

describe("watcher-cli entrypoint", () => {
  it("prints help and exits 0 on --help", async () => {
    const capture = captureIo();
    const code = await runCli(["--help"], capture.io);
    expect(code).toBe(0);
    expect(capture.stdout.join("\n")).toContain(USAGE);
    expect(capture.stderr).toEqual([]);
  });

  it("prints usage on invalid arguments and exits 1", async () => {
    const capture = captureIo();
    const code = await runCli(["--bogus"], capture.io);
    expect(code).toBe(1);
    expect(capture.stderr.join("\n")).toContain("Unknown argument: --bogus");
    expect(capture.stderr.join("\n")).toContain("Usage:");
  });

  it("sends a synthetic test event through the mock channel without touching state", async () => {
    const capture = captureIo({
      NODE_ENV: "development",
      WATCHDOG_CHANNELS: "mock",
      WATCHDOG_STATE_DIR: "/tmp/opencode/should-not-be-created",
    });
    const code = await runCli(["--test-notification"], capture.io);
    expect(code).toBe(0);
    const report = JSON.parse(capture.stdout.join("\n")) as {
      ok: boolean;
      receipts: { channel: string; status: string }[];
    };
    expect(report.ok).toBe(true);
    expect(report.receipts[0]).toMatchObject({ channel: "mock", status: "delivered" });
    expect(capture.stderr.join("\n")).toContain("test-notification mode");
  });

  it("reports configuration load failures as structured JSON and exits 1", async () => {
    const capture = captureIo();
    const code = await runCli(["--config", "/nonexistent/watchdog.json"], capture.io);
    expect(code).toBe(1);
    const line = capture.stderr.join("\n");
    expect(line).toContain('"event":"watchdog_cli_failed"');
    expect(line).toContain('"name":"ConfigValidationError"');
    expect(capture.stdout).toEqual([]);
  });
});
