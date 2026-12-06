/**
 * Runs the agent over the payments in a config file.
 *
 *   NOVENTIA_API_KEY=<your key> npm start -- config.json
 *
 * The key comes from the environment only and is not printed or written. The keypair file is a devnet wallet made
 * for this agent.
 */

import fs from 'node:fs';
import path from 'node:path';

import { createCheckClient } from '@noventia/core-api';
import { Keypair } from '@solana/web3.js';

import { type PaymentRecord, payAll } from './agent.js';
import { devnetChain } from './chain.js';

type Config = {
  readonly rpcUrl?: string;
  readonly apiBaseUrl?: string;
  readonly keypairFile: string;
  readonly outDir?: string;
  readonly checkTimeoutMs?: number;
  readonly reviewDelaySeconds?: number;
  readonly secondCheckLeadSeconds?: number;
  readonly payments: readonly { readonly label?: string; readonly to: string; readonly lamports: number | string }[];
};

const configFile = process.argv[2];
if (configFile === undefined) throw new Error('usage: npm start -- <config.json>');
const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')) as Config;
const apiKey = process.env['NOVENTIA_API_KEY'];
if (apiKey === undefined || apiKey === '') throw new Error('set NOVENTIA_API_KEY');

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(cfg.keypairFile, 'utf8')) as number[]));
const chain = await devnetChain({ rpcUrl: cfg.rpcUrl ?? 'https://api.devnet.solana.com', payer });
const noventia = createCheckClient({ apiKey, ...(cfg.apiBaseUrl === undefined ? {} : { baseUrl: cfg.apiBaseUrl }), timeoutMs: cfg.checkTimeoutMs ?? 5_000 });

const outDir = cfg.outDir ?? 'out';
fs.mkdirSync(outDir, { recursive: true });
const file = (name: string): string => path.join(outDir, name);
fs.writeFileSync(file('decisions.jsonl'), '');
fs.writeFileSync(file('run.log'), '');
const log = {
  text(line: string): void {
    const l = `${new Date().toISOString().slice(11, 19)} ${line}`;
    console.log(l);
    fs.appendFileSync(file('run.log'), `${l}\n`);
  },
  event(rec: PaymentRecord): void {
    fs.appendFileSync(file('decisions.jsonl'), `${JSON.stringify(rec)}\n`);
  },
};

const startBalance = await chain.balance();
log.text(`agent wallet ${chain.payer} on devnet, balance ${String(startBalance)} lamports, ${String(cfg.payments.length)} payments`);
const results = await payAll(
  cfg.payments.map((p) => ({ ...(p.label === undefined ? {} : { label: p.label }), to: p.to, lamports: BigInt(p.lamports) })),
  {
    chain,
    // The check before each payment: the agent's wallet is the sender, the amount is in lamports.
    check: (to, lamports) => noventia.recipient({ from: chain.payer, to, amount: String(lamports) }),
    log,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    settings: { ...(cfg.reviewDelaySeconds === undefined ? {} : { reviewDelaySeconds: cfg.reviewDelaySeconds }), ...(cfg.secondCheckLeadSeconds === undefined ? {} : { secondCheckLeadSeconds: cfg.secondCheckLeadSeconds }) },
  },
);
const endBalance = await chain.balance();
const outcomes: Record<string, number> = {};
for (const r of results) outcomes[r.outcome ?? 'error'] = (outcomes[r.outcome ?? 'error'] ?? 0) + 1;
fs.writeFileSync(file('summary.json'), JSON.stringify({ wallet: chain.payer, cluster: 'devnet', payments: results.length, outcomes, spentLamports: String(startBalance - endBalance) }, null, 2));
log.text(`done: ${JSON.stringify(outcomes)}; spent ${String(startBalance - endBalance)} lamports`);
