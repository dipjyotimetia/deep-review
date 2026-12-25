const SECOND_LOOKS_PER_ESCALATION = 3;

export type Phase = "discovery" | "judgement";

export interface BudgetLimits {
  maxCostMicros: number;
  /** Ceiling for discovery alone, so that candidates can still be judged. */
  discoveryCostMicros: number;
  maxModelCalls: number;
  maxEscalations: number;
  maxConcurrentCalls: number;
}

export class BudgetExhausted extends Error {
  constructor(readonly limit: "cost" | "calls" | "discovery-cost") {
    super(`Review budget exhausted (${limit})`);
  }
}

export interface Reservation {
  readonly micros: number;
  readonly phase: Phase;
}

interface Waiter {
  micros: number;
  /** The least that is still of use. */
  minimum: number;
  phase: Phase;
  resolve: (r: Reservation) => void;
  reject: (e: Error) => void;
}

/**
 * Governs every provider request before it is dispatched.
 *
 * Invariant: spent + reserved <= maxCostMicros whenever a reservation is granted.
 * JavaScript runs each method to completion, so check-and-reserve is atomic as long as nothing in here awaits.
 */
export class BudgetController {
  private spent = 0;
  private spentDiscovery = 0;
  private reserved = 0;
  private reservedDiscovery = 0;
  /** Reservations kept after an ambiguous failure: the provider may have billed them. */
  private unreconciled = 0;
  private calls = 0;
  private active = 0;
  private escalations = 0;
  private secondLooks = 0;
  private overruns = 0;
  private refused = 0;
  private readonly live = new Set<Reservation>();
  private readonly waiters: Waiter[] = [];

  constructor(readonly limits: BudgetLimits) {}

  /**
   * Waits for running requests to settle when the money is only tied up, and
   * rejects as soon as the request could never fit. When a request would accept less, it gets what is left
   * instead of nothing, so the caller has to look at the size of the reservation.
   */
  reserve(micros: number, phase: Phase, signal?: AbortSignal, minimum = micros): Promise<Reservation> {
    if (!Number.isSafeInteger(micros) || micros < 0 || !Number.isSafeInteger(minimum) || minimum < 0)
      throw new Error("A reservation must be whole micro-dollars");
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason as Error);
      const waiter: Waiter = { micros, minimum: Math.min(minimum, micros), phase, resolve, reject };
      signal?.addEventListener(
        "abort",
        () => {
          const at = this.waiters.indexOf(waiter);
          if (at >= 0) {
            this.waiters.splice(at, 1);
            reject(signal.reason as Error);
          }
        },
        { once: true },
      );
      this.waiters.push(waiter);
      this.pump();
    });
  }

  /** The provider reported usage: replace the reservation with what was really spent. */
  settle(r: Reservation, actualMicros: number): void {
    this.release(r);
    if (actualMicros > r.micros) this.overruns++;
    this.charge(r.phase, actualMicros);
    this.pump();
  }

  /** The request certainly was not billed, for example a 429 or a refused connection. */
  cancel(r: Reservation): void {
    this.release(r);
    this.pump();
  }

  /** Nobody knows whether the request was billed, so assume the worst case was. */
  retain(r: Reservation): void {
    this.release(r);
    this.charge(r.phase, r.micros);
    this.unreconciled += r.micros;
    this.pump();
  }

  tryEscalate(): boolean {
    if (this.escalations >= this.limits.maxEscalations) return false;
    this.escalations++;
    return true;
  }

  /**
   * For findings that one judge turned down. They have a limit of their own, so that they do not use up the other. It
   * is higher, because the small model proposes more that is wrong than right.
   */
  trySecondLook(): boolean {
    if (this.secondLooks >= this.limits.maxEscalations * SECOND_LOOKS_PER_ESCALATION) return false;
    this.secondLooks++;
    return true;
  }

  get state() {
    return {
      limitMicros: this.limits.maxCostMicros,
      spentMicros: this.spent,
      reservedMicros: this.reserved,
      unreconciledMicros: this.unreconciled,
      calls: this.calls,
      escalations: this.escalations,
      secondLooks: this.secondLooks,
      /** Requests that cost more than their reservation. Anything but 0 is a bug in the estimate. */
      reservationOverruns: this.overruns,
      refusedRequests: this.refused,
    };
  }

  private charge(phase: Phase, micros: number): void {
    this.spent += micros;
    if (phase === "discovery") this.spentDiscovery += micros;
  }

  private release(r: Reservation): void {
    if (!this.live.delete(r)) throw new Error("Reservation was already closed");
    this.active--;
    this.reserved -= r.micros;
    if (r.phase === "discovery") this.reservedDiscovery -= r.micros;
  }

  private pump(): void {
    for (let i = 0; i < this.waiters.length;) {
      const w = this.waiters[i]!;
      w.micros = Math.max(w.minimum, Math.min(w.micros, this.left(w.phase)));
      const impossible = this.whyImpossible(w);
      if (impossible) {
        this.waiters.splice(i, 1);
        this.refused++;
        w.reject(new BudgetExhausted(impossible));
        continue;
      }
      if (!this.fitsNow(w)) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      const reservation: Reservation = Object.freeze({ micros: w.micros, phase: w.phase });
      this.live.add(reservation);
      this.calls++;
      this.active++;
      this.reserved += w.micros;
      if (w.phase === "discovery") this.reservedDiscovery += w.micros;
      w.resolve(reservation);
    }
  }

  /** What is not spent yet. Other reservations are left out, because most of their money comes back. */
  private left(phase: Phase): number {
    const all = this.limits.maxCostMicros - this.spent;
    return phase === "discovery" ? Math.min(all, this.limits.discoveryCostMicros - this.spentDiscovery) : all;
  }

  private whyImpossible(w: Waiter): BudgetExhausted["limit"] | null {
    if (this.calls >= this.limits.maxModelCalls) return "calls";
    if (this.spent + w.micros > this.limits.maxCostMicros) return "cost";
    if (w.phase === "discovery" && this.spentDiscovery + w.micros > this.limits.discoveryCostMicros) {
      return "discovery-cost";
    }
    return null;
  }

  private fitsNow(w: Waiter): boolean {
    if (this.active >= this.limits.maxConcurrentCalls) return false;
    if (this.spent + this.reserved + w.micros > this.limits.maxCostMicros) return false;
    return (
      w.phase !== "discovery" ||
      this.spentDiscovery + this.reservedDiscovery + w.micros <= this.limits.discoveryCostMicros
    );
  }
}
