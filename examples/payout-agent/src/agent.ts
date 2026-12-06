/**
 * The decisions of the payout agent: check before each payment, then act on the verdict.
 *
 *   allow, read in full  -> a direct transfer
 *   review               -> a protected transfer through the vault with a short timer; shortly before the timer
 *                           ends the recipient is checked again: still review, block or no answer -> cancel;
 *                           allow -> release after the timer
 *   block                -> nothing is sent
 *   no answer            -> nothing is sent
 *
 * This file holds the rules only. The chain and the check are passed in, so the same code runs against devnet
 * and in the tests. Change `firstAction` and `secondAction` to make the rules your own.
 */

import type { RecipientCheck } from '@noventia/core-api';

export const DEFAULTS = { reviewDelaySeconds: 60, secondCheckLeadSeconds: 20 };

export type TxResult = { readonly result: 'success' | 'fail'; readonly signature: string; readonly error?: string };
export type VaultCreated = TxResult & { readonly vault?: string; readonly releaseAt?: number };

export interface Chain {
  readonly payer: string;
  /** The cluster's clock, in Unix seconds: the vault's timer runs on it. */
  nowUnix(): Promise<number>;
  transfer(to: string, lamports: bigint): Promise<TxResult>;
  vaultCreate(to: string, lamports: bigint, delaySeconds: number): Promise<VaultCreated>;
  vaultCancel(vault: string): Promise<TxResult>;
  vaultRelease(vault: string, to: string): Promise<TxResult>;
}

export type Payment = { readonly label?: string; readonly to: string; readonly lamports: bigint };
export type Outcome = 'paid_direct' | 'paid_through_vault' | 'cancelled' | 'blocked' | 'not_sent' | 'failed' | 'cancel_failed' | 'release_failed' | 'error';
export type Step = { readonly step: string; readonly at: string } & Record<string, unknown>;
export type PaymentRecord = { label: string; to: string; lamports: string; steps: Step[]; outcome?: Outcome; error?: string };

export interface Deps {
  readonly chain: Chain;
  /** The recipient check for one payment. It returns a result in every case: `unavailable` when no answer came. */
  readonly check: (to: string, lamports: bigint) => Promise<RecipientCheck>;
  readonly log: { text(line: string): void; event(record: PaymentRecord): void };
  readonly sleep: (ms: number) => Promise<void>;
  readonly settings?: Partial<typeof DEFAULTS>;
}

type First = { readonly action: 'direct' | 'vault' | 'none'; readonly why: string };
type Second = { readonly action: 'release' | 'cancel'; readonly why: string };

const noAnswer = (c: RecipientCheck): string => `no answer (${c.unavailable?.kind ?? 'unknown'}${c.unavailable?.code == null ? '' : ` ${c.unavailable.code}`})`;

/** What to do with a first verdict. An allow that is not read in full is treated as review. */
export function firstAction(check: RecipientCheck): First {
  if (check.decision === 'unavailable') return { action: 'none', why: `${noAnswer(check)}: nothing is sent` };
  if (check.decision === 'block') return { action: 'none', why: 'block: nothing is sent' };
  if (check.decision === 'allow' && check.complete) return { action: 'direct', why: 'allow with a complete read: direct transfer' };
  if (check.decision === 'allow') return { action: 'vault', why: 'allow without a complete read is treated as review: vault' };
  return { action: 'vault', why: 'review: vault with a timer' };
}

/** What to do with the vault after the second verdict. Only an allow read in full lets the payment through. */
export function secondAction(check: RecipientCheck): Second {
  if (check.decision === 'allow' && check.complete) return { action: 'release', why: 'second check says allow: release after the timer' };
  if (check.decision === 'unavailable') return { action: 'cancel', why: `second check: ${noAnswer(check)}: cancel` };
  return { action: 'cancel', why: `second check still says ${check.decision}: cancel` };
}

const codes = (c: RecipientCheck): string => (c.decision === 'unavailable' ? noAnswer(c) : `${c.decision}${c.decision === 'allow' && !c.complete ? ' (incomplete)' : ''}: ${c.reasons.map((r) => r.code).join(', ')}`);
const short = (a: string): string => `${a.slice(0, 4)}…${a.slice(-4)}`;
/** What the log keeps of a check: the decision and the reasons' codes and sentences. */
const kept = (c: RecipientCheck) => ({ decision: c.decision, complete: c.complete, reasons: c.reasons.map((r) => ({ code: r.code, decision: r.decision, text: r.text })), unavailable: c.unavailable, ms: c.ms });

/** Pays one entry of the list and returns the record that was logged. A failed payment is in the record. */
export async function pay(entry: Payment, deps: Deps): Promise<PaymentRecord> {
  const { chain, check, log, sleep } = deps;
  const s = { ...DEFAULTS, ...deps.settings };
  const rec: PaymentRecord = { label: entry.label ?? '', to: entry.to, lamports: String(entry.lamports), steps: [] };
  const say = (text: string): void => {
    log.text(`[${rec.label || short(entry.to)}] ${text}`);
  };
  const step = (name: string, data: Record<string, unknown>): void => {
    rec.steps.push({ step: name, at: new Date().toISOString(), ...data });
  };
  /** Sleeps on the cluster's clock until `until`, in steps of at most five seconds. */
  const waitUntil = async (until: number, extraMs = 0): Promise<void> => {
    for (let now = await chain.nowUnix(); now < until; now = await chain.nowUnix()) await sleep(Math.min(5, until - now) * 1000 + extraMs);
  };
  try {
    const first = await check(entry.to, entry.lamports);
    const a = firstAction(first);
    step('check', { verdict: kept(first), action: a.action, why: a.why });
    say(`check 1: ${codes(first)} -> ${a.why}`);
    if (a.action === 'none') rec.outcome = first.decision === 'unavailable' ? 'not_sent' : 'blocked';
    else if (a.action === 'direct') {
      const tx = await chain.transfer(entry.to, entry.lamports);
      step('transfer', tx);
      say(`direct transfer: ${tx.result} ${tx.signature}`);
      rec.outcome = tx.result === 'success' ? 'paid_direct' : 'failed';
    } else {
      const created = await chain.vaultCreate(entry.to, entry.lamports, s.reviewDelaySeconds);
      step('vault_create', created);
      say(`vault create (${String(s.reviewDelaySeconds)} s timer): ${created.result} ${created.signature}`);
      if (created.result !== 'success' || created.vault === undefined || created.releaseAt === undefined) rec.outcome = 'failed';
      else {
        // Wait until shortly before the timer ends, then ask again.
        await waitUntil(created.releaseAt - s.secondCheckLeadSeconds);
        const second = await check(entry.to, entry.lamports);
        const b = secondAction(second);
        step('second_check', { verdict: kept(second), action: b.action, why: b.why });
        say(`check 2: ${codes(second)} -> ${b.why}`);
        if (b.action === 'cancel') {
          const tx = await chain.vaultCancel(created.vault);
          step('vault_cancel', tx);
          say(`vault cancel: ${tx.result} ${tx.signature}`);
          rec.outcome = tx.result === 'success' ? 'cancelled' : 'cancel_failed';
        } else {
          await waitUntil(created.releaseAt, 500);
          const tx = await chain.vaultRelease(created.vault, entry.to);
          step('vault_release', tx);
          say(`vault release: ${tx.result} ${tx.signature}`);
          rec.outcome = tx.result === 'success' ? 'paid_through_vault' : 'release_failed';
        }
      }
    }
  } catch (e) {
    rec.outcome = 'error';
    rec.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    say(`error: ${rec.error}`);
  }
  log.event(rec);
  return rec;
}

/** Pays the list in order, one payment at a time. */
export async function payAll(list: readonly Payment[], deps: Deps): Promise<PaymentRecord[]> {
  const out: PaymentRecord[] = [];
  for (const entry of list) out.push(await pay(entry, deps));
  return out;
}
