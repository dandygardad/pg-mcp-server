/** Limits how many connections are open at once. Callers beyond the limit wait their turn. */
export class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("MAX_CONNECTIONS must be a positive whole number.");
  }

  /** Resolves to a function that frees the slot. Calling it again does nothing. */
  async acquire(timeoutMs: number): Promise<() => void> {
    if (this.used >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const turn = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          this.waiting.splice(this.waiting.indexOf(turn), 1);
          reject(new Error(`All ${this.limit} database connections are busy. Try again, or raise MAX_CONNECTIONS.`));
        }, timeoutMs);
        this.waiting.push(turn);
      });
    } else {
      this.used++;
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = this.waiting.shift();
      // The slot passes straight to the next caller, so `used` stays the same.
      if (next) next();
      else this.used--;
    };
  }
}

export const connectionSlots = new Slots(Number(process.env.MAX_CONNECTIONS ?? 10));
