# Example: check before payout, vault on review

A small agent that pays SOL to a list of recipients on Solana devnet. Before each payment it asks the Noventia
recipient check through `createCheckClient` of `@noventia/core-api`, and then follows its own rules:

| First check | What the agent does |
|---|---|
| `allow`, read in full | sends the payment directly |
| `review`, or an `allow` that is not read in full | creates a protected transfer in the vault with a short timer. About 20 seconds before the timer ends it checks the recipient again. Still `review` or `block`, or no answer: it cancels and the money returns to the agent. `allow`: it waits for the timer and releases the payment |
| `block` | sends nothing |
| `unavailable` (no answer inside the timeout, a network error, the core busy) | sends nothing |

Nobody presses anything: the second check and the cancel are the agent's own steps.

The check reads what Solana mainnet knows about the recipient's address. The payments are SOL on devnet, through the
devnet deployment of the protected-transfer SOL program
([noventiaproject-ops/protected-transfer](https://github.com/noventiaproject-ops/protected-transfer),
`98nkVrG2a1agCdsSVQxGjJDZsn5kVrjU7paHbUrkpR5D`, not audited). The agent refuses any cluster that is not devnet.

## Files

- `src/agent.ts`: the rules (`firstAction`, `secondAction`) and the order of steps. No network code.
- `src/chain.ts`: the devnet transactions: direct transfer, vault create, cancel, release.
- `src/run.ts`: reads a config, makes the check client, runs the list, writes the log.
- `test/agent.test.ts`: the rules with test doubles for the chain and the check. No network, no key.

## Run

```sh
npm install
npm test
cp config.example.json config.json    # then fill it in
NOVENTIA_API_KEY=<your key> npm start -- config.json
```

- The key is read from the environment and is not written or printed.
- Use a devnet keypair made for the agent, funded from the devnet faucet. Keep wallets that hold anything of value away from it.
- `lamports` is from 1,000,000 to 5,000,000,000 for a payment that may go through the vault: the program's minimum and
  its ceiling of 5 SOL for one vault. While the program's upgrade authority has paused new vaults, a create is refused.
- `reviewDelaySeconds` is 30 or more; the program accepts up to 86,400.
- `checkTimeoutMs` is how long the agent waits for a check (5,000 unless set).

## What you see

One line per step in the terminal and in `out/run.log`, and one JSON line per payment in `out/decisions.jsonl` with
both verdicts, their reasons and every transaction signature. `out/summary.json` holds the outcomes and the SOL spent.

```text
[supplier A] check 1: review: first_transfer, young_recipient -> review: vault with a timer
[supplier A] vault create (60 s timer): success <signature>
[supplier A] check 2: review: first_transfer, young_recipient -> second check still says review: cancel
[supplier A] vault cancel: success <signature>
```

## The check in your own code

```ts
import { createCheckClient } from '@noventia/core-api';

const noventia = createCheckClient({ apiKey: process.env.NOVENTIA_API_KEY ?? '', timeoutMs: 5_000 });
const check = await noventia.recipient({ from: agentWallet, to: recipient, amount: String(lamports) });

if (check.decision === 'allow' && check.complete) await payDirect();
else if (check.decision === 'review' || check.decision === 'allow') await payThroughVault();
// block and unavailable: nothing is sent
```

The client fails open: when no answer comes inside the timeout it returns `decision: 'unavailable'` and the call
does not hang. This agent pays on its own, so its rule for `unavailable` is to send nothing. A wallet with a person
in front of it could go on and say that nothing was checked.

A verdict is advice. Noventia holds no funds and signs nothing. The rules that turn the advice into payments are
yours, and they are in `src/agent.ts` for you to change.

## Status

The rules and the transactions come from Noventia's own test agent, which ran on devnet on 6 December 2026 (a direct
transfer, a vault create and a cancel succeeded; a release was not part of that run). This TypeScript version passes
its tests and starts against devnet; a full paid run of this version has not been made yet.
