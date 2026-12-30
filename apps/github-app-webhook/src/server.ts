import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { EnvironmentConfigError, type AppConfig } from "@parthenope/config-data";
import type { ClockPort, LoggerPort, MetricsPort } from "@parthenope/contracts";
import { AuditLedger } from "./audit-ledger.js";
import { WebhookEventProcessor } from "./processor.js";
import { verifyGitHubSignature } from "./signature.js";

export interface WebhookRuntimeDependencies {
  readonly config: AppConfig;
  readonly secret: string;
  readonly stateDir: string;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
}

export interface WebhookRuntime {
  readonly server: Server;
  readonly ledger: AuditLedger;
  readonly processor: WebhookEventProcessor;
  close(): Promise<void>;
}

class BodyTooLargeError extends Error {
  public constructor(maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload, "utf8")),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(payload);
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const value = request.headers[name];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0] ?? null;
  }
  return null;
}

async function readRawBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request as AsyncIterable<Buffer | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  deps: WebhookRuntimeDependencies,
  processor: WebhookEventProcessor,
  logger: LoggerPort,
): Promise<void> {
  const webhook = deps.config.webhook;
  const method = request.method ?? "GET";
  const path = new URL(request.url ?? "/", "http://localhost").pathname;

  if (method === "GET" && path === webhook.healthPath) {
    sendJson(response, 200, {
      status: "ok",
      service: deps.config.observability.serviceName,
      timestamp: deps.clock.now().toISOString(),
    });
    return;
  }

  if (path !== webhook.path) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  if (method !== "POST") {
    sendJson(response, 405, { error: "method_not_allowed" }, { Allow: "POST" });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRawBody(request, webhook.maxBodyBytes);
  } catch (error: unknown) {
    if (error instanceof BodyTooLargeError) {
      logger.warn("webhook body rejected: too large", { maxBodyBytes: webhook.maxBodyBytes });
      sendJson(response, 413, { error: "payload_too_large" }, { Connection: "close" });
      request.destroy();
      return;
    }
    throw error;
  }

  const eventName = singleHeader(request, webhook.eventHeader);
  const deliveryId = singleHeader(request, webhook.deliveryHeader);
  const signature = singleHeader(request, webhook.signatureHeader);
  if (!verifyGitHubSignature(deps.secret, rawBody, signature, webhook.signaturePrefix)) {
    logger.warn("webhook rejected: invalid or missing signature", {
      event: eventName,
      deliveryId,
    });
    deps.metrics.increment("watchdog_webhook_rejected_total", 1, { reason: "signature" });
    sendJson(response, 401, { error: "invalid_signature" });
    return;
  }
  if (eventName === null || deliveryId === null) {
    sendJson(response, 400, { error: "missing_github_event_or_delivery_header" });
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "invalid_json" });
    return;
  }

  const result = await processor.process(eventName, deliveryId, rawBody, payload);
  sendJson(response, result.status, result.body);
}

/**
 * Builds the webhook runtime (audit ledger + processor + HTTP server) without
 * binding a port; callers decide the listen address (useful for tests).
 */
export async function createWebhookRuntime(
  deps: WebhookRuntimeDependencies,
): Promise<WebhookRuntime> {
  if (deps.secret.length === 0) {
    throw new EnvironmentConfigError(
      `Webhook secret is missing: set ${deps.config.webhook.secretEnv}`,
    );
  }
  const logger = deps.logger.child({ component: "github-webhook" });
  const auditPath = resolve(deps.stateDir, deps.config.storage.webhookAuditFileTemplate);
  const ledger = new AuditLedger(auditPath, logger);
  await ledger.initialize();
  const processor = new WebhookEventProcessor({
    config: deps.config,
    ledger,
    clock: deps.clock,
    logger,
    metrics: deps.metrics,
  });

  const server = createServer((request, response) => {
    void handleRequest(request, response, deps, processor, logger).catch((error: unknown) => {
      logger.error("unhandled webhook request error", {
        error: error instanceof Error ? error.message : String(error),
      });
      sendJson(response, 500, { error: "internal_error" });
    });
  });

  return {
    server,
    ledger,
    processor,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        if (!server.listening) {
          resolveClose();
          return;
        }
        server.close((error?: Error) => {
          if (error !== undefined) {
            rejectClose(error);
          } else {
            resolveClose();
          }
        });
      }),
  };
}
