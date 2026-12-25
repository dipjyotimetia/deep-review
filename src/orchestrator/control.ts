import { BudgetExhausted } from "../budget/controller.ts";
import { ModelUnavailable } from "../models/gateway.ts";

/** Turns expected failures into a reason. Anything else is a bug and must not be hidden. */
export function interruption(error: unknown, signal: AbortSignal): string {
  if (signal.aborted) return "the review ran out of time or was cancelled";
  if (error instanceof BudgetExhausted)
    return error.limit === "calls" ? "the model call limit was reached" : "the cost limit was reached";
  if (error instanceof ModelUnavailable) return error.message;
  throw error;
}

/** Runs `size` items at a time. What an item returns comes next, before the rest of the list. */
export async function pool<T>(items: T[], size: number, run: (item: T) => Promise<T[] | void>): Promise<void> {
  const queue = [...items];
  const active = new Set<Promise<void>>();
  while (queue.length + active.size > 0) {
    while (queue.length > 0 && active.size < size) {
      const task: Promise<void> = run(queue.shift()!)
        .then((next) => void (next && queue.unshift(...next)))
        .finally(() => active.delete(task));
      // The first failure ends the pool, and nobody waits for the others then.
      task.catch(() => undefined);
      active.add(task);
    }
    await Promise.race(active);
  }
}
