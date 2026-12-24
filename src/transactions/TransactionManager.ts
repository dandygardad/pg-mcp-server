import type { Db, WritableTransaction } from "../db/Db.js";
import { ToolError } from "../errors.js";

interface ActiveTransaction {
  tx: WritableTransaction;
  operations: number;
  timer: NodeJS.Timeout;
}

/** One open transaction per environment, rolled back automatically when it is left open. */
export class TransactionManager {
  private readonly active = new Map<string, ActiveTransaction>();
  private readonly opening = new Set<string>();

  constructor(private readonly timeoutMs = 5 * 60 * 1000) {}

  get(environment: string): ActiveTransaction | undefined {
    return this.active.get(environment);
  }

  async begin(environment: string, db: Db): Promise<void> {
    if (this.active.has(environment) || this.opening.has(environment)) {
      throw new ToolError("TRANSACTION_ACTIVE", `A transaction is already open in '${environment}'. Commit or roll it back first.`);
    }
    this.opening.add(environment);
    try {
      const tx = await db.beginWritable();
      const timer = setTimeout(() => {
        console.error(`Rolling back the transaction left open in '${environment}'.`);
        this.take(environment).tx.rollback().catch((error) => console.error(`Rollback failed: ${error}`));
      }, this.timeoutMs);
      timer.unref();
      this.active.set(environment, { tx, operations: 0, timer });
    } finally {
      this.opening.delete(environment);
    }
  }

  async commit(environment: string): Promise<number> {
    const { tx, operations } = this.take(environment);
    await tx.commit();
    return operations;
  }

  async rollback(environment: string): Promise<number> {
    const { tx, operations } = this.take(environment);
    await tx.rollback();
    return operations;
  }

  private take(environment: string): ActiveTransaction {
    const transaction = this.active.get(environment);
    if (!transaction) throw new ToolError("NO_TRANSACTION", `No transaction is open in '${environment}'. It may have timed out and been rolled back.`);
    clearTimeout(transaction.timer);
    this.active.delete(environment);
    return transaction;
  }
}
