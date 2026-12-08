/**
 * Receipt verification from chain data, never the database. Roadmap M2-06 (tiers 1-2), M2-16 (tier 3).
 * Receipt URL: `/r/{txHash}/{eventIndex}`. Wording: "Payment to verified payee".
 *
 * Tier 1 (`live_rpc`): the transaction is still within RPC retention. Its events are read from RPC
 * and the receipt is valid only if that exact event was emitted by the Kinlock contract in a
 * successful call and is a Released, Refunded or Declined event of a known schema version. Every
 * detail returned comes from that event.
 * Tier 2 (`lock_state`): the transaction is older than RPC retention. The indexer is asked which
 * lock and tranche the event refers to (a lookup aid only), and `get_lock` must confirm it on chain:
 * the tranche released with that amount, or the lock refunded / declined for that amount.
 * Payment is confirmed; transaction details are not.
 * Tier 3 (`archive`): when the transaction has aged out of live RPC and the lock entry is pruned
 * (or no indexer is configured), the SDK queries the configured archive RPC (`config.archiveUrl`)
 * or custom `config.archiveProvider` directly without trusting the indexer DB. If no archive source
 * is configured or the archive is unreachable, it reports `unverifiable`, never valid.
 */
import { rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { z } from "zod";
import { getLock, type KinlockConfig } from "./client.js";
import { KinlockError } from "./errors.js";
import type { Address, RefundReason } from "./types.js";

export type VerificationTier = "live_rpc" | "lock_state" | "archive";

export type ReceiptKind = "Released" | "Refunded" | "Declined";

export interface ReceiptRef {
  txHash: string;
  eventIndex: number;
  /** Optional: fail when the confirmed lock's payee differs (tier 2). */
  payeeId?: string;
  /** Optional: fail when the confirmed lock's or event's payout snapshot differs. */
  payout?: Address;
}

/** What the chain confirms. Fields not confirmed by the tier used are absent. */
export interface VerifiedReceipt {
  lockId: bigint;
  amount: bigint;
  /** Released only. */
  trancheIndex?: number;
  /** Released only: the lock's payout snapshot that received the funds. */
  payout?: Address;
  /** Refunded only. */
  refundReason?: RefundReason;
  /** Tier 1 and Tier 3: when the transaction's ledger closed (ISO 8601 UTC). */
  ledgerTime?: string;
}

export type VerifyReceiptReason =
  | "verified"
  /** No Kinlock receipt event at this transaction and index. */
  | "not_found"
  /** The chain contradicts what the receipt claims (e.g. the tranche isn't released). */
  | "mismatch"
  /** Too old for RPC and no way to confirm on chain (no archive configured, or source unreachable). */
  | "unverifiable";

export interface VerifyReceiptResult {
  valid: boolean;
  tier: VerificationTier | null;
  kind: ReceiptKind | null;
  reason: VerifyReceiptReason;
  receipt: VerifiedReceipt | null;
}

const KINDS: Record<string, ReceiptKind> = {
  released: "Released",
  refunded: "Refunded",
  declined: "Declined",
};
/** Event schema versions this SDK understands (kinlock-contracts `EVENT_SCHEMA_VERSION`). */
const KNOWN_SCHEMA_VERSIONS = new Set([1]);

const outcome = (
  reason: VerifyReceiptReason,
  extra: Partial<VerifyReceiptResult> = {},
): VerifyReceiptResult => ({
  valid: reason === "verified",
  tier: null,
  kind: null,
  receipt: null,
  reason,
  ...extra,
});

function checkRef(ref: ReceiptRef): void {
  if (!/^[0-9a-f]{64}$/.test(ref.txHash)) {
    throw new KinlockError("txHash must be 32 bytes as lowercase hex", "INVALID_INPUT");
  }
  if (!Number.isInteger(ref.eventIndex) || ref.eventIndex < 0) {
    throw new KinlockError("eventIndex must be a non-negative integer", "INVALID_INPUT");
  }
}

const EventFields = z.object({
  schema_version: z.number().int(),
  amount: z.bigint(),
  idx: z.number().int().optional(),
  payout: z.string().optional(),
  reason: z.array(z.string()).length(1).optional(),
});

interface ChainEventLike {
  id: string;
  txHash: string;
  ledgerClosedAt: string;
  inSuccessfulContractCall?: boolean;
  topic: unknown[];
  value: unknown;
}

function verifyContractEvent(
  event: ChainEventLike | undefined | null,
  ref: ReceiptRef,
  tier: "live_rpc" | "archive",
): VerifyReceiptResult {
  if (!event) return outcome("not_found");
  if (event.txHash !== ref.txHash || Number(event.id.split("-")[1]) !== ref.eventIndex) {
    return outcome("not_found");
  }
  // `getTransaction` already confirmed the whole transaction succeeded. Real RPC responses
  // often omit `inSuccessfulContractCall` on an event rather than setting it true, so only
  // reject when the source explicitly marks it false.
  if (event.inSuccessfulContractCall === false) return outcome("not_found");

  const [nameTopic, keyTopic] = event.topic;
  const kind = nameTopic ? KINDS[String(scValToNative(nameTopic as xdr.ScVal))] : undefined;
  const lockId = keyTopic ? scValToNative(keyTopic as xdr.ScVal) : undefined;
  const fields = EventFields.safeParse(scValToNative(event.value as xdr.ScVal));
  if (!kind || typeof lockId !== "bigint" || !fields.success) return outcome("not_found");
  if (!KNOWN_SCHEMA_VERSIONS.has(fields.data.schema_version)) return outcome("not_found");

  const f = fields.data;
  if (ref.payout && kind === "Released" && f.payout && f.payout !== ref.payout) {
    return outcome("mismatch", { kind });
  }

  return outcome("verified", {
    tier,
    kind,
    receipt: {
      lockId,
      amount: f.amount,
      ...(kind === "Released" && f.idx !== undefined ? { trancheIndex: f.idx } : {}),
      ...(kind === "Released" && f.payout ? { payout: f.payout } : {}),
      ...(kind === "Refunded" && f.reason ? { refundReason: f.reason[0] as RefundReason } : {}),
      ledgerTime: new Date(event.ledgerClosedAt).toISOString(),
    },
  });
}

async function queryRpcServer(
  rpcUrl: string,
  config: KinlockConfig,
  ref: ReceiptRef,
  tier: "live_rpc" | "archive",
): Promise<VerifyReceiptResult | null> {
  const server = new rpc.Server(rpcUrl, { allowHttp: config.allowHttp ?? false });
  const tx = await server.getTransaction(ref.txHash);
  if (tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return tier === "archive" ? outcome("not_found") : null;
  }
  if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) return outcome("not_found");

  const { events } = await server.getEvents({
    startLedger: tx.ledger,
    endLedger: tx.ledger + 1,
    filters: [{ type: "contract", contractIds: [config.contractId] }],
    limit: 1000,
  });
  const event = events.find(
    (e) => e.txHash === ref.txHash && Number(e.id.split("-")[1]) === ref.eventIndex,
  );
  return verifyContractEvent(event, ref, tier);
}

/** Tier 1. Returns null when the transaction is outside RPC retention (or never existed). */
async function liveRpc(
  config: KinlockConfig,
  ref: ReceiptRef,
): Promise<VerifyReceiptResult | null> {
  return queryRpcServer(config.rpcUrl, config, ref, "live_rpc");
}

/** Tier 3: direct verification against chain archive RPC or pluggable archive provider. */
async function archiveVerify(config: KinlockConfig, ref: ReceiptRef): Promise<VerifyReceiptResult> {
  if (config.archiveProvider) {
    const res = await config.archiveProvider({
      txHash: ref.txHash,
      eventIndex: ref.eventIndex,
      contractId: config.contractId,
    });
    if (res.txStatus !== "SUCCESS") return outcome("not_found");
    return verifyContractEvent(res.event, ref, "archive");
  }
  if (config.archiveUrl) {
    return (
      (await queryRpcServer(config.archiveUrl, config, ref, "archive")) ?? outcome("not_found")
    );
  }
  return outcome("unverifiable");
}

const IndexedEvent = z.object({
  event: z.object({
    type: z.string(),
    txHash: z.string(),
    eventIndex: z.number().int(),
    payload: z.object({
      key: z.string().regex(/^\d+$/),
      amount: z.string().regex(/^\d+$/),
      idx: z.number().int().optional(),
    }),
  }),
});

/** Tier 2: indexer says which lock/tranche; `get_lock` must confirm it. */
async function lockState(config: KinlockConfig, ref: ReceiptRef): Promise<VerifyReceiptResult> {
  if (!config.indexerUrl) return outcome("unverifiable");
  const response = await fetch(
    new URL(`/events/${ref.txHash}/${ref.eventIndex}`, config.indexerUrl),
    {
      headers: { accept: "application/json" },
    },
  );
  if (response.status === 404) return outcome("not_found");
  if (!response.ok) return outcome("unverifiable");
  const parsed = IndexedEvent.safeParse(await response.json());
  if (!parsed.success) return outcome("unverifiable");
  const { event } = parsed.data;
  const kind = event.type as ReceiptKind;
  if (event.txHash !== ref.txHash || event.eventIndex !== ref.eventIndex)
    return outcome("unverifiable");
  if (!["Released", "Refunded", "Declined"].includes(kind)) return outcome("not_found");

  const lockId = BigInt(event.payload.key);
  const amount = BigInt(event.payload.amount);
  const lock = await getLock(config, lockId);
  // The lock entry has expired from chain state: only an archive could confirm it (tier 3).
  if (!lock) return outcome("unverifiable", { kind });
  // The indexer chose which lock to look at. When the caller names the expected payee or
  // payout, a compromised or buggy indexer cannot point the receipt at another lock that
  // happens to have the same amount.
  if (ref.payeeId && lock.payeeId !== ref.payeeId) return outcome("mismatch", { kind });
  if (ref.payout && lock.payout !== ref.payout) return outcome("mismatch", { kind });

  if (kind === "Released") {
    const idx = event.payload.idx;
    const tranche = idx === undefined ? undefined : lock.tranches[idx];
    if (idx === undefined || !tranche?.released || tranche.amount !== amount) {
      return outcome("mismatch", { kind });
    }
    return outcome("verified", {
      tier: "lock_state",
      kind,
      receipt: { lockId, amount, trancheIndex: idx, payout: lock.payout },
    });
  }
  // A refund or decline returns the whole remainder and ends the lock.
  if (lock.state !== kind || lock.returned !== amount) return outcome("mismatch", { kind });
  return outcome("verified", { tier: "lock_state", kind, receipt: { lockId, amount } });
}

/**
 * Verify a receipt from chain data. Throws only on invalid input; anything the chain can't
 * confirm is `valid: false` with a reason, never an exception the page must interpret.
 */
export async function verifyReceipt(
  config: KinlockConfig,
  ref: ReceiptRef,
): Promise<VerifyReceiptResult> {
  checkRef(ref);
  try {
    const tier1 = await liveRpc(config, ref);
    if (tier1) return tier1;

    const tier2 = await lockState(config, ref);
    if (tier2.valid || tier2.reason === "mismatch") return tier2;

    const hasArchive = Boolean(config.archiveUrl || config.archiveProvider);
    if (hasArchive && tier2.reason === "unverifiable") {
      return await archiveVerify(config, ref);
    }
    return tier2;
  } catch (e) {
    if (e instanceof KinlockError && e.code === "INVALID_INPUT") throw e;
    return outcome("unverifiable");
  }
}
