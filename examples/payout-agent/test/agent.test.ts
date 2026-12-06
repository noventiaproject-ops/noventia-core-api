// npm test
// The agent's rules with a chain and a check that are test doubles: no network, no key.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCheckClient, type RecipientCheck } from '@noventia/core-api';
import { PublicKey } from '@solana/web3.js';

import { type Deps, firstAction, pay, secondAction } from '../src/agent.js';
import { createData, vaultAddress } from '../src/chain.js';

const TO = 'BGy5mzbnWqZXGfSeNnfbdE38sYhHzhXKW7RhE1yjw8cu';
const START = 1_800_000_000;

const verdict = (decision: 'allow' | 'review' | 'block', complete = true): RecipientCheck => {
  const reasons = [{ code: 'example_reason', decision, messageCode: 'verdict.example', text: 'Example.', params: {}, factIds: [], proofs: [] }];
  return { kind: 'recipient', decision, complete, reasons, verdict: { decision, complete, reasons }, response: null, unavailable: null, ms: 1 };
};
const unavailable = (kind: 'timeout' | 'network' | 'http' | 'malformed'): RecipientCheck => ({ kind: 'recipient', decision: 'unavailable', complete: false, reasons: [], verdict: null, response: null, unavailable: { kind, status: null, code: null, retryAfter: null }, ms: 1 });

/** A chain double with a clock that moves only when the agent sleeps. */
function world(answers: readonly RecipientCheck[]) {
  const calls: string[] = [];
  const events: unknown[] = [];
  let now = START;
  let n = 0;
  const ok = (name: string) => {
    calls.push(name);
    return { result: 'success' as const, signature: `sig-${name}` };
  };
  const deps: Deps = {
    chain: {
      payer: 'PAYER',
      nowUnix: () => Promise.resolve(now),
      transfer: () => Promise.resolve(ok('transfer')),
      vaultCreate: (_to, _lamports, delay) => Promise.resolve({ ...ok('create'), vault: 'VAULT', releaseAt: now + delay }),
      vaultCancel: () => Promise.resolve(ok(`cancel@${String(now - START)}`)),
      vaultRelease: () => Promise.resolve(ok(`release@${String(now - START)}`)),
    },
    check: () => {
      const a = answers[Math.min(n, answers.length - 1)];
      n += 1;
      if (a === undefined) throw new Error('no answer prepared');
      return Promise.resolve(a);
    },
    log: { text: () => undefined, event: (e) => void events.push(e) },
    sleep: (ms) => {
      now += Math.ceil(ms / 1000);
      return Promise.resolve();
    },
    settings: { reviewDelaySeconds: 60, secondCheckLeadSeconds: 20 },
  };
  return { calls, events, deps };
}
const secondsOf = (call: string | undefined): number => Number((call ?? '').split('@')[1]);

test('the rules: what a first and a second verdict lead to', () => {
  assert.equal(firstAction(verdict('allow')).action, 'direct');
  assert.equal(firstAction(verdict('allow', false)).action, 'vault');
  assert.equal(firstAction(verdict('review')).action, 'vault');
  assert.equal(firstAction(verdict('block')).action, 'none');
  assert.equal(firstAction(unavailable('timeout')).action, 'none');
  assert.equal(secondAction(verdict('allow')).action, 'release');
  assert.equal(secondAction(verdict('allow', false)).action, 'cancel');
  assert.equal(secondAction(verdict('review')).action, 'cancel');
  assert.equal(secondAction(verdict('block')).action, 'cancel');
  assert.equal(secondAction(unavailable('http')).action, 'cancel');
});

test('allow: one direct transfer, no vault', async () => {
  const w = world([verdict('allow')]);
  assert.equal((await pay({ to: TO, lamports: 1_000_000n, label: 'known' }, w.deps)).outcome, 'paid_direct');
  assert.deepEqual(w.calls, ['transfer']);
});

test('block, and a check that gives no answer: nothing is sent', async () => {
  for (const [answer, outcome] of [[verdict('block'), 'blocked'], [unavailable('timeout'), 'not_sent'], [unavailable('network'), 'not_sent']] as const) {
    const w = world([answer]);
    assert.equal((await pay({ to: TO, lamports: 1_000_000n }, w.deps)).outcome, outcome);
    assert.deepEqual(w.calls, []);
  }
});

test('review, and the second check still says review: the vault is cancelled before the timer ends', async () => {
  const w = world([verdict('review'), verdict('review')]);
  const r = await pay({ to: TO, lamports: 1_000_000n }, w.deps);
  assert.equal(r.outcome, 'cancelled');
  assert.equal(w.calls[0], 'create');
  const at = secondsOf(w.calls[1]);
  assert.ok(w.calls[1]?.startsWith('cancel@') === true && at >= 40 && at < 60, `cancel at ${String(at)} s of a 60 s timer`);
  assert.deepEqual(r.steps.map((s) => s.step), ['check', 'vault_create', 'second_check', 'vault_cancel']);
});

test('review, then block, no answer or an incomplete allow on the second check: cancelled as well', async () => {
  for (const second of [verdict('block'), unavailable('timeout'), verdict('allow', false)]) {
    const w = world([verdict('review'), second]);
    assert.equal((await pay({ to: TO, lamports: 1_000_000n }, w.deps)).outcome, 'cancelled');
  }
});

test('review, and the second check says allow: released only after the timer', async () => {
  const w = world([verdict('review'), verdict('allow')]);
  assert.equal((await pay({ to: TO, lamports: 1_000_000n }, w.deps)).outcome, 'paid_through_vault');
  const at = secondsOf(w.calls[1]);
  assert.ok(w.calls[1]?.startsWith('release@') === true && at >= 60, `release at ${String(at)} s of a 60 s timer`);
});

test('a chain error is recorded and does not throw', async () => {
  const w = world([verdict('allow')]);
  const deps: Deps = { ...w.deps, chain: { ...w.deps.chain, transfer: () => Promise.reject(new Error('rpc down')) } };
  const r = await pay({ to: TO, lamports: 1_000_000n }, deps);
  assert.equal(r.outcome, 'error');
  assert.equal(w.events.length, 1);
});

test('the check client: a slow core gives "unavailable" inside the timeout, and the agent sends nothing', async () => {
  const slow = ((_url: string, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'));
      });
    })) as typeof fetch;
  const client = createCheckClient({ apiKey: 'example-key', baseUrl: 'https://example.invalid', timeoutMs: 30, fetch: slow });
  const w = world([]);
  const deps: Deps = { ...w.deps, check: (to, lamports) => client.recipient({ from: 'PAYER', to, amount: String(lamports) }) };
  const r = await pay({ to: TO, lamports: 1_000_000n }, deps);
  assert.equal(r.outcome, 'not_sent');
  assert.deepEqual(w.calls, []);
});

test('the create bytes and the vault address match the program layout', () => {
  const program = new PublicKey('98nkVrG2a1agCdsSVQxGjJDZsn5kVrjU7paHbUrkpR5D');
  const sender = new PublicKey('6FswgyFaF2CisNk97caToQZeRyqzHj9qqufSkZL2yu3H');
  const [, bump] = vaultAddress(program, sender, 7);
  const d = createData(7, bump, 1_000_000n, 60, 576_800n);
  assert.equal(d.length, 32);
  assert.deepEqual([d[0], d.readUInt32LE(1), d[5], d.readBigUInt64LE(8), d.readBigUInt64LE(16), d.readBigUInt64LE(24)], [0, 7, bump, 1_000_000n, 60n, 576_800n]);
});
