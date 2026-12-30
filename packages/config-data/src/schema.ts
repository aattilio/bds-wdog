import { z } from "zod";

function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const regexSchema = z
  .string()
  .min(1)
  .refine(isValidRegex, { message: "Must be a valid ECMAScript regular expression" });

const identifierSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "Use lower-case letters, digits and hyphens");

const headerNameSchema = z.string().min(1).regex(/^[a-z0-9-]+$/);

const templateSchema = z.string().min(1);

const observabilitySchema = z.strictObject({
  serviceName: z.string().min(1),
  level: z.enum(["debug", "info", "warn", "error"]),
  redaction: z.strictObject({
    replacement: z.string().min(1),
    sensitiveKeys: z.array(z.string().min(1)).min(1),
    maxDepth: z.number().int().min(1).max(20),
    maxStringLength: z.number().int().min(16).max(100_000),
  }),
});

const storageSchema = z.strictObject({
  snapshotFileTemplate: templateSchema,
  historyFileTemplate: templateSchema,
  reportFileTemplate: templateSchema,
  webhookAuditFileTemplate: templateSchema,
  retention: z.strictObject({
    maxSnapshots: z.number().int().min(1).max(1000),
    keepHistory: z.boolean(),
  }),
});

const retryPolicySchema = z.strictObject({
  maxAttempts: z.number().int().min(1).max(10),
  baseDelayMs: z.number().int().min(0).max(60_000),
  maxDelayMs: z.number().int().min(0).max(300_000),
  jitterRatio: z.number().min(0).max(1),
  retryableStatuses: z.array(z.number().int().min(100).max(599)).min(1),
  retryOnNetworkError: z.boolean(),
  respectRetryAfter: z.boolean(),
  maxRetryAfterMs: z.number().int().min(0).max(300_000),
});

const sourceHttpSchema = z.strictObject({
  timeoutMs: z.number().int().min(100).max(120_000),
  maxResponseBytes: z.number().int().min(1024).max(50_000_000),
  userAgent: z.string().min(1),
  retry: retryPolicySchema,
});

const pageSchema = z.strictObject({
  url: z.string().url(),
  format: z.literal("html"),
  accept: z.string().min(1),
});

const contentSchema = z.strictObject({
  url: z.string().url(),
  format: z.literal("json"),
  accept: z.string().min(1),
  articlePath: z.array(z.string().min(1)).min(1),
  titleField: z.string().min(1),
  contentHtmlField: z.string().min(1),
  metadataFields: z.array(z.string().min(1)).min(1),
  contentSelector: z.string().min(1),
  removeSelectors: z.array(z.string().min(1)).min(1),
  lineBreakSelectors: z.array(z.string().min(1)).min(1),
  blockSelectors: z.array(z.string().min(1)).min(1),
});

const probeSchema = z.strictObject({
  enabled: z.boolean(),
  method: z.literal("HEAD"),
  accept: z.string().min(1),
  timeoutMs: z.number().int().min(100).max(120_000),
  maxResponseBytes: z.number().int().min(1024).max(1_000_000),
  concurrency: z.number().int().min(1).max(10),
  maxAttachments: z.number().int().min(1).max(500),
  reprobeWhenContentUnchanged: z.boolean(),
});

const extractionSchema = z.strictObject({
  attachmentLinkSelector: z.string().min(1),
  attachmentUrlPatterns: z.array(regexSchema).min(1),
  pdfExtensionPattern: regexSchema,
  pdfContentTypePattern: regexSchema,
  probe: probeSchema,
  text: z.strictObject({
    normalizeLineEndingsPattern: regexSchema,
    normalizeHorizontalWhitespacePattern: regexSchema,
  }),
});

const htmlHashStrategySchema = z.strictObject({
  id: identifierSchema,
  kind: z.literal("html-hash"),
  enabled: z.boolean(),
});

const domTextStrategySchema = z.strictObject({
  id: identifierSchema,
  kind: z.literal("dom-text"),
  enabled: z.boolean(),
});

const pdfLinksStrategySchema = z.strictObject({
  id: identifierSchema,
  kind: z.literal("pdf-links"),
  enabled: z.boolean(),
});

const metadataStrategySchema = z.strictObject({
  id: identifierSchema,
  kind: z.literal("metadata"),
  enabled: z.boolean(),
  fields: z.array(z.string().min(1)).min(1),
});

const strategySchema = z.discriminatedUnion("kind", [
  htmlHashStrategySchema,
  domTextStrategySchema,
  pdfLinksStrategySchema,
  metadataStrategySchema,
]);

const diffSchema = z.strictObject({
  hashAlgorithm: z.literal("sha256"),
  onFirstRun: z.literal("record-baseline"),
  textDiff: z.strictObject({
    maxPreviewLines: z.number().int().min(1).max(500),
    maxPreviewChars: z.number().int().min(100).max(20_000),
  }),
  strategies: z
    .array(strategySchema)
    .min(1)
    .superRefine((strategies, ctx) => {
      const seen = new Set<string>();
      strategies.forEach((strategy, index) => {
        if (seen.has(strategy.id)) {
          ctx.addIssue({
            code: "custom",
            message: `Duplicate strategy id: ${strategy.id}`,
            path: [index, "id"],
          });
        }
        seen.add(strategy.id);
      });
    }),
});

const githubNativeChannelSchema = z.strictObject({
  enabled: z.boolean(),
  kind: z.literal("github-native"),
  provider: z.string().min(1),
  delivery: z.literal("issue"),
  labels: z.array(z.string().min(1)).min(1),
  dedupeLabel: z.string().min(1),
  assignees: z.array(z.string().regex(/^[A-Za-z0-9-]+$/)).max(10),
  searchState: z.literal("all"),
  searchPerPage: z.number().int().min(1).max(100),
  dedupeMarkerTemplate: templateSchema,
  titleTemplate: templateSchema,
  bodyTemplate: templateSchema,
});

const optInEmailChannelSchema = z.strictObject({
  enabled: z.boolean(),
  kind: z.literal("optin-email"),
  provider: z.literal("resend-api"),
  apiKeyEnv: z.string().min(1),
  recipientsEnv: z.string().min(1),
  endpoint: z.string().url(),
  from: z.string().min(1),
  replyTo: z.string().email().nullable(),
  recipients: z.array(z.string().email()).max(500),
  timeoutMs: z.number().int().min(100).max(120_000),
  maxResponseBytes: z.number().int().min(1024).max(1_000_000),
  idempotencyKeyTemplate: templateSchema,
  subjectTemplate: templateSchema,
  textTemplate: templateSchema,
});

const ntfyChannelSchema = z.strictObject({
  enabled: z.boolean(),
  kind: z.literal("ntfy"),
  provider: z.string().min(1),
  endpoint: z.string().url(),
  topicEnv: z.string().min(1),
  priority: z.number().int().min(1).max(5),
  tags: z.array(z.string().min(1)).max(10),
  clickTemplate: templateSchema,
  titleTemplate: templateSchema,
  textTemplate: templateSchema,
  timeoutMs: z.number().int().min(100).max(120_000),
  maxResponseBytes: z.number().int().min(1024).max(1_000_000),
});

const mockChannelSchema = z.strictObject({
  enabled: z.boolean(),
  kind: z.literal("mock"),
  allowInProduction: z.literal(false),
  provider: z.string().min(1),
});

const notificationSchema = z
  .strictObject({
    router: z.strictObject({
      name: z.string().min(1),
    }),
    channelsEnv: z.string().min(1),
    channels: z.strictObject({
      "github-native-watch": githubNativeChannelSchema,
      "optin-email": optInEmailChannelSchema,
      ntfy: ntfyChannelSchema,
      mock: mockChannelSchema,
    }),
  })
  .superRefine((notification, ctx) => {
    const channels = Object.values(notification.channels);
    if (!channels.some((channel) => channel.enabled)) {
      ctx.addIssue({
        code: "custom",
        message: "At least one notification channel must be enabled in config-data",
        path: ["channels"],
      });
    }
  });

const sourceSchema = z.strictObject({
  id: identifierSchema,
  name: z.string().min(1),
  targetUrl: z.string().url(),
  timezone: z.string().min(1),
  http: sourceHttpSchema,
  page: pageSchema,
  content: contentSchema,
  extraction: extractionSchema,
  diff: diffSchema,
  notification: notificationSchema,
});

const githubRepositorySchema = z.strictObject({
  owner: z.string().min(1),
  name: z.string().min(1),
});

const githubSchema = z.strictObject({
  apiBaseUrl: z.string().url(),
  apiVersion: z.string().min(1),
  repository: githubRepositorySchema,
  repositoryEnv: z.string().min(1),
  tokenEnv: z.string().min(1),
  request: z.strictObject({
    timeoutMs: z.number().int().min(100).max(120_000),
    maxResponseBytes: z.number().int().min(1024).max(5_000_000),
    retry: retryPolicySchema,
  }),
});

const auditPolicySchema = z.strictObject({
  mode: z.literal("audit-only"),
});

const webhookSchema = z.strictObject({
  host: z.string().min(1),
  port: z.number().int().min(1).max(65_535),
  path: z.string().min(1).startsWith("/"),
  healthPath: z.string().min(1).startsWith("/"),
  maxBodyBytes: z.number().int().min(1024).max(10_000_000),
  secretEnv: z.string().min(1),
  signatureHeader: headerNameSchema,
  signaturePrefix: z.string().min(1),
  eventHeader: headerNameSchema,
  deliveryHeader: headerNameSchema,
  handledEvents: z.array(z.enum(["ping", "star", "watch", "repository_dispatch"])).min(1),
  starPolicy: auditPolicySchema,
  watchPolicy: auditPolicySchema,
  dispatchPolicy: z.strictObject({
    mode: z.literal("audit-only"),
    allowedEventTypes: z.array(z.string().min(1)).min(1),
  }),
});

export const appConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  observability: observabilitySchema,
  storage: storageSchema,
  source: sourceSchema,
  github: githubSchema,
  webhook: webhookSchema,
});

export type AppConfig = z.infer<typeof appConfigSchema>;
export type SourceConfig = AppConfig["source"];
export type NotificationConfig = SourceConfig["notification"];
export type StorageConfig = AppConfig["storage"];
export type ObservabilityConfig = AppConfig["observability"];
export type GithubConfig = AppConfig["github"];
export type WebhookConfig = AppConfig["webhook"];
export type ExtractionConfig = SourceConfig["extraction"];
export type DiffConfig = SourceConfig["diff"];
export type RetryPolicyConfig = z.infer<typeof retryPolicySchema>;
export type GithubNativeChannelConfig = z.infer<typeof githubNativeChannelSchema>;
export type OptInEmailChannelConfig = z.infer<typeof optInEmailChannelSchema>;
export type NtfyChannelConfig = z.infer<typeof ntfyChannelSchema>;
export type MockChannelConfig = z.infer<typeof mockChannelSchema>;
export type StrategyConfig = z.infer<typeof strategySchema>;
export type MetadataStrategyConfig = z.infer<typeof metadataStrategySchema>;
