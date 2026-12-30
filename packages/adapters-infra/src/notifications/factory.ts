import {
  EnvironmentConfigError,
  parseCsvList,
  parseRecipientList,
  type AppConfig,
  type GithubNativeChannelConfig,
  type MockChannelConfig,
  type NtfyChannelConfig,
  type OptInEmailChannelConfig,
} from "@parthenope/config-data";
import type {
  ClockPort,
  LoggerPort,
  MetricsPort,
  NotificationPort,
} from "@parthenope/contracts";
import { NotificationRouter } from "@parthenope/core-engine";
import type { FetchLike, SleepFn } from "../http/resilient-http-fetcher.js";
import { GithubNativeWatchAdapter } from "./github-native-watch.adapter.js";
import { MockNotificationsGithubMailAdapter } from "./mock-notifications.adapter.js";
import { NtfyAdapter } from "./ntfy.adapter.js";
import { OptInEmailAdapter } from "./optin-email.adapter.js";

export const CHANNEL_KEYS = ["github-native-watch", "optin-email", "ntfy", "mock"] as const;
export type ChannelKey = (typeof CHANNEL_KEYS)[number];

export interface NotificationFactoryOptions {
  readonly config: AppConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly clock: ClockPort;
  readonly logger: LoggerPort;
  readonly metrics: MetricsPort;
  readonly fetchFn?: FetchLike;
  readonly sleep?: SleepFn;
  readonly random?: () => number;
}

export interface NotificationComposition {
  readonly router: NotificationRouter;
  readonly mockAdapter: MockNotificationsGithubMailAdapter | null;
  readonly selectedChannels: readonly ChannelKey[];
}

interface ResolvedRepository {
  readonly owner: string;
  readonly repository: string;
}

function isChannelKey(value: string): value is ChannelKey {
  return (CHANNEL_KEYS as readonly string[]).includes(value);
}

function resolveSelectedChannels(config: AppConfig, env: Readonly<Record<string, string | undefined>>): readonly ChannelKey[] {
  const override = parseCsvList(env[config.source.notification.channelsEnv]);
  if (override.length > 0) {
    const unknown = override.filter((key) => !isChannelKey(key));
    if (unknown.length > 0) {
      throw new EnvironmentConfigError(
        `${config.source.notification.channelsEnv} contains unknown channel(s): ${unknown.join(", ")}`,
      );
    }
    const unique = [...new Set(override)] as ChannelKey[];
    return CHANNEL_KEYS.filter((key) => unique.includes(key));
  }
  return CHANNEL_KEYS.filter((key) => config.source.notification.channels[key].enabled);
}

function resolveRepository(
  config: AppConfig,
  env: Readonly<Record<string, string | undefined>>,
): ResolvedRepository {
  const raw = env[config.github.repositoryEnv]?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parts = raw.split("/");
    const [owner, repository] = parts;
    if (parts.length !== 2 || owner === undefined || repository === undefined || owner.length === 0 || repository.length === 0) {
      throw new EnvironmentConfigError(
        `${config.github.repositoryEnv} must use the "owner/repository" format`,
      );
    }
    return { owner, repository };
  }
  return { owner: config.github.repository.owner, repository: config.github.repository.name };
}

/**
 * GoF Factory: builds the enabled NotificationPort adapters from validated data
 * and injects environment-provided secrets/recipients. In production the mock
 * adapter is refused even if explicitly requested.
 */
export function createNotificationComposition(
  options: NotificationFactoryOptions,
): NotificationComposition {
  const { config, env, clock, logger, metrics } = options;
  const channelConfig = config.source.notification.channels;
  const selectedChannels = resolveSelectedChannels(config, env);
  const ports: NotificationPort[] = [];
  let mockAdapter: MockNotificationsGithubMailAdapter | null = null;

  const githubEnvs = {
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.random === undefined ? {} : { random: options.random }),
  };

  for (const key of selectedChannels) {
    switch (key) {
      case "github-native-watch": {
        const channel: GithubNativeChannelConfig = channelConfig["github-native-watch"];
        const repository = resolveRepository(config, env);
        ports.push(
          new GithubNativeWatchAdapter({
            config: channel,
            github: config.github,
            owner: repository.owner,
            repository: repository.repository,
            token: env[config.github.tokenEnv] ?? "",
            tokenEnvName: config.github.tokenEnv,
            userAgent: config.source.http.userAgent,
            clock,
            logger,
            ...githubEnvs,
          }),
        );
        break;
      }
      case "optin-email": {
        const channel: OptInEmailChannelConfig = channelConfig["optin-email"];
        const envRecipients = parseRecipientList(env[channel.recipientsEnv], channel.recipientsEnv);
        const recipients = envRecipients.length > 0 ? envRecipients : channel.recipients;
        ports.push(
          new OptInEmailAdapter({
            config: channel,
            apiKey: env[channel.apiKeyEnv] ?? "",
            recipients,
            userAgent: config.source.http.userAgent,
            logger,
            ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
          }),
        );
        break;
      }
      case "ntfy": {
        const channel: NtfyChannelConfig = channelConfig.ntfy;
        ports.push(
          new NtfyAdapter({
            config: channel,
            topic: env[channel.topicEnv] ?? "",
            userAgent: config.source.http.userAgent,
            logger,
            ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
          }),
        );
        break;
      }
      case "mock": {
        const channel: MockChannelConfig = channelConfig.mock;
        if (env.NODE_ENV === "production") {
          throw new EnvironmentConfigError(
            "MockNotificationsGithubMailAdapter cannot be enabled when NODE_ENV=production",
          );
        }
        const adapter = new MockNotificationsGithubMailAdapter({
          config: channel,
          logger,
          runtimeEnv: env.NODE_ENV,
        });
        mockAdapter = adapter;
        ports.push(adapter);
        break;
      }
    }
  }

  const router = new NotificationRouter({
    name: config.source.notification.router.name,
    ports,
    logger,
    metrics,
  });
  return { router, mockAdapter, selectedChannels };
}
