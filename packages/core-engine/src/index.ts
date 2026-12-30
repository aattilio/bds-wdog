export type { DiffStrategy } from "./diff/diff-strategy.js";
export {
  computeLineDelta,
  DomTextDiffStrategy,
  type DomTextDiffOptions,
} from "./diff/dom-text.strategy.js";
export { HtmlHashDiffStrategy } from "./diff/html-hash.strategy.js";
export { MetadataDiffStrategy, type MetadataDiffOptions } from "./diff/metadata.strategy.js";
export { PdfLinksDiffStrategy } from "./diff/pdf-links.strategy.js";
export { createDiffStrategies } from "./diff/strategy.factory.js";
export { InMemoryEventBus } from "./events/event-bus.js";
export { canonicalJson, hashJson, sha256Hex, type HashOptions } from "./hash.js";
export {
  isNotificationChannel,
  NotificationRouter,
  type NotificationRouterOptions,
} from "./notifications/notification-router.js";
export {
  buildPageChangedEvent,
  createEventId,
  WatchPageUseCase,
  type WatchPageDependencies,
  type WatchPageOptions,
} from "./usecase/watch-page.usecase.js";
