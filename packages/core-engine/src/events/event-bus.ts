import type { EventBusPort, EventObserver, ObserverOutcome } from "@parthenope/contracts";

/**
 * In-process Observer / Pub-Sub subject. Observers are isolated from each
 * other: a failing observer never prevents the others from receiving the event.
 */
export class InMemoryEventBus<TEvent> implements EventBusPort<TEvent> {
  private observers: EventObserver<TEvent>[] = [];

  public subscribe(observer: EventObserver<TEvent>): () => void {
    this.observers = [...this.observers, observer];
    return () => {
      this.observers = this.observers.filter((candidate) => candidate !== observer);
    };
  }

  public async publish(event: TEvent): Promise<readonly ObserverOutcome[]> {
    const current = [...this.observers];
    return Promise.all(
      current.map(async (observer): Promise<ObserverOutcome> => {
        try {
          const value = await observer.handle(event);
          return { observer: observer.name, ok: true, value };
        } catch (error: unknown) {
          return { observer: observer.name, ok: false, error };
        }
      }),
    );
  }
}
