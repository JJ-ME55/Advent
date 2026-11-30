// Solana: a connection with fallback endpoints, memo and SOL-transfer transactions, memo lookup, and the coin's
// balance history from Helius (per-transaction net deltas per owner, which is what the drum replays).
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import bs58 from "bs58";

export { LAMPORTS_PER_SOL, PublicKey, Keypair };
export const MEMO_PROGRAM = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** The fee of a one-signer transaction (no priority fee is set): what a wallet being emptied must keep back. */
export const TX_FEE_LAMPORTS = 5_000n;

/** RPC_URL may list several endpoints, comma-separated; each call tries them in order. */
export function rpcs(env = process.env) {
  return (env.RPC_URL ?? "https://api.mainnet-beta.solana.com").split(",").map((s) => s.trim()).filter(Boolean);
}
export function connections(env = process.env) {
  return rpcs(env).map((u) => new Connection(u, { commitment: "confirmed" }));
}
/** Runs fn(connection) against each endpoint until one succeeds. */
export async function withRpc(conns, fn) {
  let last;
  for (const c of conns) { try { return await fn(c); } catch (e) { last = e; } }
  throw last ?? new Error("no RPC endpoints");
}

export function loadKeypair(path = process.env.KEYPAIR_FILE) {
  if (!path) throw new Error("KEYPAIR_FILE is not set");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
}

export const memoInstruction = (text, signer) => new TransactionInstruction({ keys: signer ? [{ pubkey: signer, isSigner: true, isWritable: false }] : [], programId: MEMO_PROGRAM, data: Buffer.from(text, "utf8") });

/**
 * Signs ONCE and sends the same bytes; the other endpoints are only ever given the identical signed transaction
 * (same signature, so a repeat is a no-op) or asked to confirm it. Nothing is re-signed with a fresh blockhash, so a
 * payout cannot land twice. `onSigned(signature, lastValidBlockHeight)` runs before the send, to persist the
 * signature: a crash after the send must not pay again. A send that went out but couldn't be confirmed throws an
 * error carrying `.signature` and `.lastValidBlockHeight`: settle it with signatureStatus(), never by resending.
 */
async function sendAndConfirm(conns, tx, signers, { onSigned } = {}) {
  let sent = null, last, wentOut = false, refused = null;
  const t0 = Date.now();
  for (const c of conns) {
    try {
      if (!sent) {
        const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
        tx.recentBlockhash = blockhash; tx.feePayer = signers[0].publicKey;
        tx.sign(...signers);
        sent = { raw: tx.serialize(), signature: bs58.encode(tx.signature), blockhash, lastValidBlockHeight };
        if (onSigned) await onSigned(sent.signature, sent.lastValidBlockHeight);
      }
      await c.sendRawTransaction(sent.raw, { skipPreflight: false, maxRetries: 3 });
      wentOut = true;
      // Confirmed by polling every endpoint for the signature (no websocket: a relay whose subscription never fires
      // would otherwise look like a drop), until it lands or its blockhash expires.
      const st = await waitForSignature(conns, sent.signature, sent.lastValidBlockHeight);
      if (st === "confirmed") {
        const t = await withRpc(conns, (cc) => cc.getTransaction(sent.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })).catch(() => null);
        return { signature: sent.signature, slot: t?.slot ?? null, blockTime: t?.blockTime ?? null };
      }
      throw new Error(`${sent.signature} ${st === "failed" ? "expired or errored on chain" : "still pending"} after ${Date.now() - t0} ms (lastValidBlockHeight ${sent.lastValidBlockHeight})`);
    } catch (e) {
      last = e;
      if (/simulation failed/i.test(e.message)) {
        // Preflight refused it. web3.js drops the RPC's reason, so ask the same node to simulate the same bytes and
        // keep the reason; a node that lags (Blockhash not found) is no verdict, so the next endpoint is offered the
        // identical signed transaction (same signature: it can never land twice).
        refused = `${await rawSimulate(c, sent.raw)} on ${c.rpcEndpoint.replace(/\?.*/, "")}`;
      }
    }
  }
  if (wentOut) {
    // It was accepted somewhere but never seen: say why the last node refused it (or what a fresh simulation says).
    if (!refused) refused = await rawSimulate(conns[0], sent.raw);
    const e = new Error(`sent ${sent.signature} but couldn't confirm it after ${Date.now() - t0} ms: ${last?.message.split("\n")[0]} (simulation: ${refused})`);
    e.signature = sent.signature; e.lastValidBlockHeight = sent.lastValidBlockHeight; throw e;
  }
  if (refused) throw new Error(`simulation failed on every endpoint: ${refused}`);
  throw last ?? new Error("no RPC endpoints");
}

/**
 * The RPC's own verdict on signed bytes, as text: web3.js throws away `error.data.err` (BlockhashNotFound,
 * InsufficientFundsForFee, ...) and the program logs, which is exactly what tells a drop from a bug.
 */
async function rawSimulate(c, raw) {
  try {
    const res = await fetch(c.rpcEndpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [Buffer.from(raw).toString("base64"), { encoding: "base64", commitment: "confirmed", replaceRecentBlockhash: false, sigVerify: false }] }) });
    const j = await res.json();
    const v = j.result?.value ?? j.error?.data ?? {};
    const err = v.err ?? j.error?.message ?? null;
    const logs = (v.logs ?? []).filter((l) => /error|Error|failed|insufficient/.test(l)).slice(-3);
    const height = await c.getBlockHeight("confirmed").catch(() => "?");
    return `${err ? JSON.stringify(err) : "ok"}${logs.length ? ` ${logs.join(" | ")}` : ""} [height ${height}]`;
  } catch (e) { return `unavailable: ${e.message}`; }
}

/** Polls every endpoint for `signature` until it is confirmed, failed on chain, or its blockhash has expired. */
async function waitForSignature(conns, signature, lastValidBlockHeight, { every = 2000, max = 120_000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    let st = "pending";
    try { st = await signatureStatus(conns, signature, lastValidBlockHeight); } catch { /* every endpoint blipped: ask again */ }
    if (st !== "pending" || Date.now() - t0 > max) return st;
    await new Promise((r) => setTimeout(r, every));
  }
}

/**
 * Where a sent transaction stands: "confirmed", "failed" (it errored on chain, or its blockhash expired before it
 * landed, so it never will) or "pending" (not seen yet and its blockhash is still valid).
 */
export async function signatureStatus(conns, signature, lastValidBlockHeight = null) {
  return withRpc(conns, async (c) => {
    const st = (await c.getSignatureStatuses([signature], { searchTransactionHistory: true })).value?.[0];
    if (st) return st.err ? "failed" : st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized" ? "confirmed" : "pending";
    if (lastValidBlockHeight !== null && (await c.getBlockHeight("confirmed")) > lastValidBlockHeight) return "failed";
    return "pending";
  });
}

/** Any prepared transaction (an SDK's), signed by `signers`, with the same never-resend guarantee. */
export const sendTransaction = (conns, tx, signers, opts = {}) => sendAndConfirm(conns, tx, signers, opts);

/** A memo-only transaction from `signer`: the door's commitment. */
export function sendMemo(conns, signer, text) {
  return sendAndConfirm(conns, new Transaction().add(memoInstruction(text, signer.publicKey)), [signer]);
}

/** A SOL transfer with a memo: a payout. `opts.onSigned(signature, lastValidBlockHeight)` runs before the send. */
export function sendSol(conns, signer, to, lamports, memo, opts = {}) {
  const tx = new Transaction()
    .add(SystemProgram.transfer({ fromPubkey: signer.publicKey, toPubkey: new PublicKey(to), lamports: BigInt(lamports) }))
    .add(memoInstruction(memo, signer.publicKey));
  return sendAndConfirm(conns, tx, [signer], opts);
}

export const balanceOf = (conns, pubkey) => withRpc(conns, (c) => c.getBalance(new PublicKey(pubkey), "confirmed")).then(BigInt);

/** Memos signed by `address`, newest first: [{signature, slot, blockTime, memo}]. Memo text comes from the log. */
export async function memosOf(conns, address, { limit = 200, filter = () => true } = {}) {
  return withRpc(conns, async (c) => {
    const sigs = await c.getSignaturesForAddress(new PublicKey(address), { limit }, "confirmed");
    const out = [];
    for (const s of sigs) {
      if (!s.memo) continue;
      const memo = s.memo.replace(/^\[\d+\]\s*/, ""); // "[len] text"
      if (filter(memo)) out.push({ signature: s.signature, slot: s.slot, blockTime: s.blockTime, memo });
    }
    return out;
  });
}

/** The commit memo text and its parser. */
export const commitMemo = ({ door, hash, round, total, winners }) => `ADVENT commit door=${door} hash=${hash} round=${round} total=${total} winners=${winners}`;
export function parseCommit(memo) {
  const m = /^ADVENT commit door=(-?\d+) hash=([0-9a-f]{64}) round=(\d+) total=(\d+) winners=(\d+)$/.exec(memo.trim());
  return m ? { door: Number(m[1]), hash: m[2], round: BigInt(m[3]), total: BigInt(m[4]), winners: Number(m[5]) } : null;
}
export const payoutMemo = ({ door, k, n, hash, kind = "door" }) => `ADVENT ${kind} door=${door} winner=${k}/${n} hash=${hash}`;

/**
 * Balance history of a mint from Helius's enhanced transactions API: every transaction touching the mint, newest
 * first, paginated with `before`. Returns per-owner net deltas in raw units with the transaction's time and slot,
 * oldest first. Stops at `untilSignature` (exclusive) when given, so the caller can extend a cached history.
 */
export async function heliusDeltas(mint, { apiKey = process.env.HELIUS_API_KEY, untilSignature = null, fetchFn = fetch, maxPages = 400, pageLimit = 100 } = {}) {
  if (!apiKey) throw new Error("HELIUS_API_KEY is not set");
  const deltas = [];
  let before = null, pages = 0, done = false;
  while (!done && pages++ < maxPages) {
    const url = `${process.env.HELIUS_BASE ?? "https://api.helius.xyz"}/v0/addresses/${mint}/transactions?api-key=${apiKey}&limit=${pageLimit}${before ? `&before=${before}` : ""}`;
    const r = await fetchFn(url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) throw new Error(`helius ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const txs = await r.json();
    if (!txs.length) break;
    for (const tx of txs) {
      if (untilSignature && tx.signature === untilSignature) { done = true; break; }
      if (tx.transactionError) continue;
      const perOwner = new Map();
      for (const a of tx.accountData ?? []) {
        for (const ch of a.tokenBalanceChanges ?? []) {
          if (ch.mint !== mint) continue;
          const v = BigInt(ch.rawTokenAmount.tokenAmount);
          perOwner.set(ch.userAccount, (perOwner.get(ch.userAccount) ?? 0n) + v);
        }
      }
      let i = 0;
      for (const [owner, delta] of perOwner) deltas.push({ owner, delta, time: tx.timestamp, slot: tx.slot, signature: tx.signature, index: i++ });
    }
    before = txs[txs.length - 1].signature;
  }
  return deltas.reverse();
}

/**
 * Balance history from a plain RPC, no indexer: every token account of the mint (getProgramAccounts), each
 * account's signatures, then the transactions' pre/post token balances. Complete for any holder count, but slow
 * past a few thousand transactions: on mainnet Helius is the default and this is the fallback. `seen` skips
 * signatures already in the caller's cache. Returns per-owner net deltas, oldest first.
 */
export async function rpcDeltas(conns, mint, { seen = new Set(), tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } = {}) {
  const mintPk = new PublicKey(mint);
  return withRpc(conns, async (c) => {
    const accounts = await c.getProgramAccounts(new PublicKey(tokenProgram), { dataSlice: { offset: 0, length: 0 }, filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mintPk.toBase58() } }] });
    const sigs = new Map();
    for (const a of accounts) {
      let before;
      for (;;) {
        const page = await c.getSignaturesForAddress(a.pubkey, { limit: 1000, before }, "confirmed");
        for (const s of page) if (!s.err && !seen.has(s.signature)) sigs.set(s.signature, s.slot);
        if (page.length < 1000) break;
        before = page[page.length - 1].signature;
      }
    }
    const list = [...sigs.keys()];
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    // one transaction per call, spaced out: public RPCs cap getParsedTransactions per method and count a batch as
    // many calls. A 429 backs off up to a minute.
    const fetchOne = async (sig) => {
      for (let attempt = 0; ; attempt++) {
        try { return await c.getParsedTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }); }
        catch (e) { if (attempt >= 6 || !/429|Too many/i.test(e.message)) throw e; await sleep(1000 * 2 ** attempt); }
      }
    };
    const deltas = [];
    for (let i = 0; i < list.length; i++) {
      if (i) await sleep(Number(process.env.RPC_TX_SPACING_MS ?? 150));
      const tx = await fetchOne(list[i]);
      if (!tx || tx.meta?.err) continue;
      const per = new Map();
      const add = (b, sign) => { if (b.mint !== mintPk.toBase58() || !b.owner) return; per.set(b.owner, (per.get(b.owner) ?? 0n) + sign * BigInt(b.uiTokenAmount.amount)); };
      for (const b of tx.meta.preTokenBalances ?? []) add(b, -1n);
      for (const b of tx.meta.postTokenBalances ?? []) add(b, 1n);
      let idx = 0;
      const sig = tx.transaction.signatures[0];
      for (const [owner, delta] of per) if (delta !== 0n) deltas.push({ owner, delta, time: tx.blockTime, slot: tx.slot, signature: sig, index: idx++ });
    }
    return deltas.sort((a, b) => a.slot - b.slot || a.index - b.index);
  });
}
