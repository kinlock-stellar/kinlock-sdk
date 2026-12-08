/**
 * Bounded retention pruning for `chain_events`. Roadmap M2-12 / H-09.
 *
 * Deletes raw historical rows older than `retentionDays` in bounded batches so the table
 * does not grow unboundedly and raw event logs are not retained indefinitely.
 * Never touches `locks`, `tranches`, `payees`, or `indexer_cursor`.
 */
import { asc, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { chainEvents } from "../db/schema.js";

const MS_PER_DAY = 86_400_000;
const DEFAULT_BATCH_SIZE = 1_000;

export interface PruneOptions {
  /** Number of days to retain `chain_events`. `0` disables pruning. */
  retentionDays: number;
  /** Reference timestamp for cutoff computation (defaults to `new Date()`). */
  now?: Date;
  /** Maximum rows deleted per statement to avoid long table locks. */
  batchSize?: number;
}

export interface PruneResult {
  deleted: number;
  batches: number;
  cutoff: Date | null;
}

/**
 * Delete `chain_events` rows with `ledger_time < cutoff` in bounded batches.
 * Safe to run repeatedly (idempotent) and never modifies materialized tables or `indexer_cursor`.
 */
export async function pruneExpiredChainEvents(db: Db, options: PruneOptions): Promise<PruneResult> {
  const { retentionDays } = options;
  if (!Number.isInteger(retentionDays) || retentionDays < 0) {
    throw new RangeError(`retentionDays must be a non-negative integer, got ${retentionDays}`);
  }
  if (retentionDays === 0) {
    return { deleted: 0, batches: 0, cutoff: null };
  }

  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new RangeError(`batchSize must be a positive integer, got ${batchSize}`);
  }

  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * MS_PER_DAY);

  let deleted = 0;
  let batches = 0;

  while (true) {
    const expired = await db
      .select({ id: chainEvents.id })
      .from(chainEvents)
      .where(lt(chainEvents.ledgerTime, cutoff))
      .orderBy(asc(chainEvents.ledgerTime), asc(chainEvents.id))
      .limit(batchSize);

    if (expired.length === 0) {
      break;
    }

    const ids = expired.map((row) => row.id);
    const removed = await db
      .delete(chainEvents)
      .where(inArray(chainEvents.id, ids))
      .returning({ id: chainEvents.id });

    deleted += removed.length;
    batches += 1;

    if (expired.length < batchSize) {
      break;
    }
  }

  return { deleted, batches, cutoff };
}
