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

export async function pool<T>(items: T[], size: number, run: (item: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  const worker = async () => {
    for (const item of queue) await run(item);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}
