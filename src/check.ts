/**
 * The check before signing, as three calls with one result shape (1.55.0). For a backend or an agent that holds a key
 * of the public check API. Works wherever `fetch` exists; no dependencies.
 *
 *   const noventia = createCheckClient({ apiKey: process.env.NOVENTIA_API_KEY });
 *   const r = await noventia.recipient({ from: payer, to: recipient, amount: '1000000' });
 *   if (r.decision === 'block') return;            // advice: the caller decides what a verdict means for it
 *   if (r.decision === 'allow' && r.complete) pay();
 *
 * Fail-open with a timeout. A check that gives no answer in time does not throw and does not hang the caller: the result
 * comes back with `decision: 'unavailable'` and says why. What to do then is the caller's rule: a wallet may go on
 * and say that nothing was checked, an agent that pays on its own should send nothing. With `failOpen: false` the
 * same cases throw `CheckUnavailableError`.
 *
 * A request the caller got wrong (an address that is no address, a key that is refused) always throws
 * `CheckRequestError`: going on as if nothing was checked would hide the mistake.
 */

import type { PublicRecipientResponse, PublicTokenResponse, PublicWalletResponse } from './public.js';
import type { RecipientCheckRequest, Verdict, VerdictDecision, VerdictReason } from './types.js';

export type CheckKind = 'recipient' | 'token' | 'wallet';
/** A verdict's decision, or `unavailable` when no usable answer came. */
export type CheckDecision = VerdictDecision | 'unavailable';
/** Why a check gave no answer: no reply inside the timeout, no connection, an answer that is not 200, or a 200 with no verdict in it. */
export type UnavailableKind = 'timeout' | 'network' | 'http' | 'malformed';

export interface CheckUnavailable {
  readonly kind: UnavailableKind;
  /** The HTTP status when one came, else null. */
  readonly status: number | null;
  /** The API's error code when one came (`rate_limited`, `busy_today`, `source_unavailable` and so on), else null. */
  readonly code: string | null;
  /** Seconds to wait before asking again, from Retry-After, else null. */
  readonly retryAfter: number | null;
}

export interface CheckResult<T> {
  readonly kind: CheckKind;
  readonly decision: CheckDecision;
  /** Everything the verdict needs was read. False when unavailable. With `complete` false the decision is `review` or `block`. */
  readonly complete: boolean;
  /** The strictest first. Empty when unavailable. */
  readonly reasons: readonly VerdictReason[];
  readonly verdict: Verdict | null;
  /** The whole answer of the API, for the facts and proofs behind the reasons. Null when unavailable. */
  readonly response: T | null;
  /** Set when no usable answer came, with the cause. */
  readonly unavailable: CheckUnavailable | null;
  /** How long the call took, in milliseconds. */
  readonly ms: number;
}

export type RecipientCheck = CheckResult<PublicRecipientResponse>;
export type TokenCheck = CheckResult<PublicTokenResponse>;
export type WalletCheck = CheckResult<PublicWalletResponse>;

export type CheckClientOptions = {
  /** A key of the public check API. Server side only: keep it out of an app bundle and out of a web page. */
  readonly apiKey: string;
  /** Without a trailing slash. The default is https://core.noventia.app. */
  readonly baseUrl?: string;
  /** A call gives up after this many milliseconds; the default is 5,000. */
  readonly timeoutMs?: number;
  /** True (the default): an unavailable check is a result. False: it throws `CheckUnavailableError`. */
  readonly failOpen?: boolean;
  readonly fetch?: typeof fetch;
  /** Extra headers on every call. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Thrown only with `failOpen: false`. */
export class CheckUnavailableError extends Error {
  constructor(readonly kind: CheckKind, readonly unavailable: CheckUnavailable) {
    super(`The ${kind} check gave no answer (${unavailable.kind}${unavailable.status === null ? '' : ` ${String(unavailable.status)}`}${unavailable.code === null ? '' : ` ${unavailable.code}`}).`);
    this.name = 'CheckUnavailableError';
  }
}

/** The API refused the request itself: 400, 401, 403, 404 or 422. Thrown whatever `failOpen` says. */
export class CheckRequestError extends Error {
  constructor(readonly kind: CheckKind, readonly status: number, readonly code: string | null, message: string) {
    super(message);
    this.name = 'CheckRequestError';
  }
}

export const CHECK_DEFAULT_BASE_URL = 'https://core.noventia.app';
export const CHECK_DEFAULT_TIMEOUT_MS = 5_000;

const DECISIONS: ReadonlySet<string> = new Set(['allow', 'review', 'block']);
const REFUSED: ReadonlySet<number> = new Set([400, 401, 403, 404, 422]);

const record = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The verdict of an answer when it has the promised shape, else null. */
function verdictOf(body: unknown): Verdict | null {
  const v = record(record(body)?.['verdict']);
  if (v === null) return null;
  const reasons = v['reasons'];
  if (typeof v['decision'] !== 'string' || !DECISIONS.has(v['decision']) || typeof v['complete'] !== 'boolean' || !Array.isArray(reasons) || reasons.length === 0) return null;
  if (!reasons.every((r) => typeof record(r)?.['code'] === 'string')) return null;
  return v as unknown as Verdict;
}

function retryAfterOf(res: Response): number | null {
  const n = Number(res.headers.get('retry-after'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function createCheckClient(options: CheckClientOptions) {
  if (typeof options.apiKey !== 'string' || options.apiKey.length === 0) throw new Error('createCheckClient needs apiKey: a key of the public check API.');
  const doFetch = options.fetch ?? fetch;
  const base = (options.baseUrl ?? CHECK_DEFAULT_BASE_URL).replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? CHECK_DEFAULT_TIMEOUT_MS;
  const failOpen = options.failOpen !== false;

  async function call<T>(kind: CheckKind, method: 'GET' | 'POST', path: string, body?: unknown): Promise<CheckResult<T>> {
    const started = Date.now();
    const none = (unavailable: CheckUnavailable): CheckResult<T> => {
      if (!failOpen) throw new CheckUnavailableError(kind, unavailable);
      return { kind, decision: 'unavailable', complete: false, reasons: [], verdict: null, response: null, unavailable, ms: Date.now() - started };
    };
    const controller = new AbortController();
    const gaveUp = { timeout: false };
    const timer = setTimeout(() => {
      gaveUp.timeout = true;
      controller.abort();
    }, timeoutMs);
    let res: Response;
    let json: unknown;
    try {
      const headers: Record<string, string> = { ...(options.headers ?? {}), accept: 'application/json', authorization: `Bearer ${options.apiKey}` };
      if (body !== undefined) headers['content-type'] = 'application/json';
      res = await doFetch(`${base}${path}`, { method, headers, signal: controller.signal, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      try {
        json = await res.json();
      } catch {
        json = null;
      }
    } catch {
      return none({ kind: gaveUp.timeout ? 'timeout' : 'network', status: null, code: null, retryAfter: null });
    } finally {
      clearTimeout(timer);
    }
    if (res.status !== 200) {
      const error = record(record(json)?.['error']);
      const code = typeof error?.['code'] === 'string' ? error['code'] : null;
      if (REFUSED.has(res.status)) throw new CheckRequestError(kind, res.status, code, typeof error?.['message'] === 'string' ? error['message'] : `The ${kind} check was refused with HTTP ${String(res.status)}.`);
      return none({ kind: 'http', status: res.status, code, retryAfter: retryAfterOf(res) });
    }
    const verdict = verdictOf(json);
    if (verdict === null) return none({ kind: 'malformed', status: 200, code: null, retryAfter: null });
    return { kind, decision: verdict.decision, complete: verdict.complete, reasons: verdict.reasons, verdict, response: json as T, unavailable: null, ms: Date.now() - started };
  }

  return {
    /**
     * POST /v1/public/recipient: is this the address the sender means to pay. Name the sender (`from`) whenever there
     * is one: without it only the recipient's account is read and a wallet is not answered with `allow`.
     */
    recipient: (request: RecipientCheckRequest): Promise<RecipientCheck> => call<PublicRecipientResponse>('recipient', 'POST', '/v1/public/recipient', request),
    /** GET /v1/public/token/{mint}. `depth` `mint` (the default) reads the mint, its metadata and holders; `full` reads the creator's history too. */
    token: (mint: string, opts: { readonly depth?: 'mint' | 'full' } = {}): Promise<TokenCheck> =>
      call<PublicTokenResponse>('token', 'GET', `/v1/public/token/${encodeURIComponent(mint)}${opts.depth === undefined ? '' : `?depth=${opts.depth}`}`),
    /** GET /v1/public/wallet/{address}: public chain facts about an address. */
    wallet: (address: string): Promise<WalletCheck> => call<PublicWalletResponse>('wallet', 'GET', `/v1/public/wallet/${encodeURIComponent(address)}`),
  };
}

export type CheckClient = ReturnType<typeof createCheckClient>;
