/**
 * The devnet side of the agent: a direct SOL transfer and the three vault instructions of the protected-transfer
 * SOL program (https://github.com/noventiaproject-ops/protected-transfer, devnet deployment, not audited).
 * Devnet only: the cluster's genesis hash is checked before anything is signed.
 */

import { Connection, type Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';

import type { Chain, TxResult, VaultCreated } from './agent.js';

export const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const SOL_PROGRAM = '98nkVrG2a1agCdsSVQxGjJDZsn5kVrjU7paHbUrkpR5D';
const VAULT_SIZE = 96;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 300);

/** vault = PDA([nonce as u32 LE, sender], program) */
export function vaultAddress(program: PublicKey, sender: PublicKey, nonce: number): [PublicKey, number] {
  const n = Buffer.alloc(4);
  n.writeUInt32LE(nonce);
  return PublicKey.findProgramAddressSync([n, sender.toBuffer()], program);
}

/** The pause account of the program, PDA(["PAUS", program], program). It is the last account of every SOL create. */
export function pauseAddress(program: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from('PAUS'), program.toBuffer()], program)[0];
}

/** The 32 bytes of create: [0, nonce u32, bump, 0, 0, amount u64, delay u64, rent u64], little-endian. */
export function createData(nonce: number, bump: number, lamports: bigint, delaySeconds: number, rent: bigint): Buffer {
  const d = Buffer.alloc(32);
  d.writeUInt32LE(nonce, 1);
  d[5] = bump;
  d.writeBigUInt64LE(lamports, 8);
  d.writeBigUInt64LE(BigInt(delaySeconds), 16);
  d.writeBigUInt64LE(rent, 24);
  return d;
}

export type DevnetChain = Chain & { readonly rentLamports: bigint; balance(): Promise<bigint> };

export async function devnetChain(o: { readonly rpcUrl: string; readonly payer: Keypair; readonly programId?: string }): Promise<DevnetChain> {
  const conn = new Connection(o.rpcUrl, { commitment: 'confirmed' });
  if ((await conn.getGenesisHash()) !== DEVNET_GENESIS) throw new Error(`this agent runs on devnet only; the cluster at ${o.rpcUrl} is not devnet`);
  const program = new PublicKey(o.programId ?? SOL_PROGRAM);
  const payer = o.payer;
  const rent = BigInt(await conn.getMinimumBalanceForRentExemption(VAULT_SIZE));

  async function send(ixs: TransactionInstruction[]): Promise<TxResult> {
    const bh = await conn.getLatestBlockhash('confirmed');
    const tx = new Transaction({ feePayer: payer.publicKey, blockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight }).add(...ixs);
    tx.sign(payer);
    const sentAt = Date.now();
    let signature: string;
    try {
      signature = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 5 });
    } catch (e) {
      return { result: 'fail', signature: '', error: message(e) };
    }
    for (;;) {
      await sleep(400);
      const st = await conn.getSignatureStatuses([signature]).then((r) => r.value[0] ?? null, () => null);
      if (st !== null && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized')) {
        return st.err === null ? { result: 'success', signature } : { result: 'fail', signature, error: JSON.stringify(st.err) };
      }
      if (Date.now() - sentAt > 45_000 && (await conn.getBlockHeight('confirmed').catch(() => 0)) > bh.lastValidBlockHeight) return { result: 'fail', signature, error: 'not confirmed before the blockhash expired' };
    }
  }

  return {
    payer: payer.publicKey.toBase58(),
    rentLamports: rent,
    balance: async () => BigInt(await conn.getBalance(payer.publicKey)),
    async nowUnix() {
      const slot = await conn.getSlot('confirmed');
      for (let s = slot; s > slot - 5; s -= 1) {
        const t = await conn.getBlockTime(s).catch(() => null);
        if (t !== null) return t;
      }
      return Math.floor(Date.now() / 1000);
    },
    transfer: (to, lamports) => send([SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: new PublicKey(to), lamports })]),
    async vaultCreate(to, lamports, delaySeconds): Promise<VaultCreated> {
      let found: { vault: PublicKey; bump: number; nonce: number } | null = null;
      for (let i = 0; i < 8 && found === null; i += 1) {
        const nonce = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
        const [vault, bump] = vaultAddress(program, payer.publicKey, nonce);
        if ((await conn.getAccountInfo(vault)) === null) found = { vault, bump, nonce };
      }
      if (found === null) throw new Error('no unused vault nonce found');
      const tx = await send([new TransactionInstruction({ programId: program, data: createData(found.nonce, found.bump, lamports, delaySeconds, rent), keys: [
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
        { pubkey: found.vault, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(to), isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: pauseAddress(program), isSigner: false, isWritable: false },
      ] })]);
      if (tx.result !== 'success') return tx;
      for (let i = 0; i < 8; i += 1) {
        const a = await conn.getAccountInfo(found.vault, 'confirmed');
        if (a !== null && a.data.length === VAULT_SIZE) return { ...tx, vault: found.vault.toBase58(), releaseAt: Number(a.data.readBigUInt64LE(80)) };
        await sleep(600);
      }
      throw new Error(`create confirmed (${tx.signature}) but the vault is not readable`);
    },
    vaultCancel: (vault) => send([new TransactionInstruction({ programId: program, data: Buffer.from([1]), keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: new PublicKey(vault), isSigner: false, isWritable: true },
    ] })]),
    vaultRelease: (vault, to) => send([new TransactionInstruction({ programId: program, data: Buffer.from([2]), keys: [
      { pubkey: new PublicKey(vault), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(to), isSigner: false, isWritable: true },
      { pubkey: payer.publicKey, isSigner: false, isWritable: true },
    ] })]),
  };
}
