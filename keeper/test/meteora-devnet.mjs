// Devnet only (run from keeper/): the whole Meteora life of the coin in miniature, with the treasury as partner and
// the rehearsal buyers trading. Launch > trades > claim > split > graduate > trade > claim again. Checks along the way:
//   - the partner fee on the curve is 5% of volume less Meteora's 20% (so 4%), and the claim lands in the treasury;
//   - the coin's balance history lists only the buyers once the keeper's exclusions are applied (the DBC pool authority
//     owns the curve's vault; the DAMM v2 authority the graduated pool's);
//   - after graduation the partner's DAMM v2 position is permanently locked and still earns: a trade on the pool, then
//     claimCreatorFees() pays the treasury again; the pool's protocol share is read back (Meteora keeps 20%).
// Needs threshold + ~0.15 SOL on the devnet treasury (../keys/treasury.json). Prints addresses and amounts, never keys.
//   node test/meteora-devnet.mjs [--threshold 0.1]
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { connections, loadKeypair, balanceOf, sendSol, sendTransaction, withRpc, rpcDeltas } from "../src/solana.mjs";
import { dbc, cp, BN, NATIVE_MINT, configParameters, feeStatus, claimCreatorFees, LAUNCH_EXCLUSIONS, DBC_POOL_AUTHORITY, DAMM_V2_POOL_AUTHORITY } from "../src/claim.mjs";
import { replay } from "../src/drum.mjs";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";

process.env.RPC_URL = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const conns = connections();
const treasury = loadKeypair("../keys/treasury.json");
const args = process.argv.slice(2); const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const THRESHOLD = Number(opt("threshold", 0.1));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sol = (l) => `${Number(l) / LAMPORTS_PER_SOL} SOL`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retry = async (fn, n = 5) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= n || /simulation failed/i.test(e.message)) throw e; log(`retry: ${e.message.slice(0, 100)}`); await sleep(4000); } } };
let failed = false; const check = (ok, msg) => { log(`${ok ? "ok  " : "FAIL"} ${msg}`); if (!ok) failed = true; };

const t0 = await balanceOf(conns, treasury.publicKey);
log(`treasury ${treasury.publicKey.toBase58()} holds ${sol(t0)}; graduation at ${THRESHOLD} SOL`);
const NEED = BigInt(Math.round(THRESHOLD * LAMPORTS_PER_SOL)) + 150_000_000n;
const stranded = existsSync("scratch/devnet-buyers.json") ? (await Promise.all(JSON.parse(readFileSync("scratch/devnet-buyers.json", "utf8")).map((k) => balanceOf(conns, Keypair.fromSecretKey(Uint8Array.from(k)).publicKey)))).reduce((x, y) => x + y, 0n) : 0n;
if (t0 + stranded < NEED) { log(`not enough devnet SOL (need ~${sol(NEED)}): ask faucet.solana.com for the treasury address above`); process.exit(1); }

// 1. launch: config, then the coin and its pool, exactly as scripts/meteora.mjs does
const client = (c) => new dbc.DynamicBondingCurveClient(c, "confirmed");
const config = Keypair.generate(), mint = Keypair.generate();
const params = configParameters({ migrationQuoteThreshold: THRESHOLD });
let tx = await withRpc(conns, (c) => client(c).partner.createConfig2({ payer: treasury.publicKey, config: config.publicKey, feeClaimer: treasury.publicKey, leftoverReceiver: treasury.publicKey, quoteMint: NATIVE_MINT, ...params, transferFeeParameters: null }));
let r = await retry(() => sendTransaction(conns, tx, [treasury, config]));
log(`config ${config.publicKey.toBase58()} created, tx ${r.signature}`);
tx = await withRpc(conns, (c) => client(c).creator.createPool({ baseMint: mint.publicKey, config: config.publicKey, name: "ADVENT rehearsal", symbol: "ADVTEST", uri: "https://adventcoin.lol/", payer: treasury.publicKey, poolCreator: treasury.publicKey }));
r = await retry(() => sendTransaction(conns, tx, [treasury, mint]));
process.env.METEORA_CONFIG = config.publicKey.toBase58();
const MINT = mint.publicKey.toBase58();
log(`coin ${MINT} and its pool created, tx ${r.signature}`);
const { pool, state: st0 } = await (await import("../src/claim.mjs")).findPool(conns, MINT);
const vault = await withRpc(conns, (c) => c.getParsedAccountInfo(st0.baseVault));
check(vault.value?.data?.parsed?.info?.owner === DBC_POOL_AUTHORITY, `the curve's token vault is owned by the DBC pool authority ${DBC_POOL_AUTHORITY}`);

// 2. buyers trade on the curve. Their keys live in scratch/ (git-ignored) so a crash never strands devnet SOL: a rerun
// reuses them and their balances.
mkdirSync("scratch", { recursive: true });
const BUYERS_FILE = "scratch/devnet-buyers.json";
const buyers = existsSync(BUYERS_FILE) ? JSON.parse(readFileSync(BUYERS_FILE, "utf8")).map((k) => Keypair.fromSecretKey(Uint8Array.from(k))) : [Keypair.generate(), Keypair.generate()];
writeFileSync(BUYERS_FILE, JSON.stringify(buyers.map((k) => [...k.secretKey])));
for (const b of buyers) log(`buyer ${b.publicKey.toBase58()} holds ${sol(await balanceOf(conns, b.publicKey))}`);
const topUp = async (b, want) => { const have = await balanceOf(conns, b.publicKey); if (have < want) await retry(() => sendSol(conns, treasury, b.publicKey, want - have, "ADVENT devnet: buyer")); };
await topUp(buyers[0], BigInt(Math.round(THRESHOLD * LAMPORTS_PER_SOL)) * 110n / 100n + 40_000_000n); // the graduation buy overshoots by a few percent
await topUp(buyers[1], 40_000_000n);
// swapMode 0 is exact-in (what a wallet does); 1 is partial fill, which lets the final buy overshoot the threshold and
// the program fill only what the curve can take (the SDK's exact-in quote refuses to exceed it, even by a lamport)
const buy = async (b, lamports, swapMode = dbc.SwapMode?.ExactIn ?? 0) => {
  const vp = await withRpc(conns, (c) => client(c).state.getPool(pool));
  const cfgState = await withRpc(conns, (c) => client(c).state.getPoolConfig((vp.poolState ?? vp).config));
  const currentPoint = await withRpc(conns, (c) => dbc.getCurrentPoint(c, cfgState.activationType));
  const amountIn = new BN(lamports.toString());
  const quote = await withRpc(conns, (c) => client(c).pool.swapQuote2({ virtualPool: vp, config: cfgState, swapBaseForQuote: false, amountIn, slippageBps: 500, currentPoint, swapMode }));
  const stx = await withRpc(conns, (c) => client(c).pool.swap2({ owner: b.publicKey, amountIn, minimumAmountOut: quote.minimumAmountOut, swapBaseForQuote: false, pool, referralTokenAccount: null, swapMode }));
  const rr = await retry(() => sendTransaction(conns, stx, [b]), 2);
  log(`buy(${b.publicKey.toBase58().slice(0, 6)}, ${sol(lamports)}${swapMode === 1 ? ", partial fill" : ""}) -> ${(quote.outputAmount ?? quote.amountOut)?.toString()} base (min ${quote.minimumAmountOut.toString()}${quote.includedFeeInputAmount ? `, took ${quote.includedFeeInputAmount.toString()} in` : ""}), tx ${rr.signature}`);
  return quote;
};
await buy(buyers[0], 20_000_000n);
await buy(buyers[1], 10_000_000n);
let s = await feeStatus(conns, treasury.publicKey, MINT);
const expectPartner = (30_000_000n * 500n / 10_000n) * 80n / 100n; // 5% of 0.03 SOL, less Meteora's 20%
log(`partner fee on the curve ${s.curve} lamports (expect ${expectPartner}: 4% of volume); protocol ${s.state.protocolQuoteFee.toString()}; trading fee total ${s.state.metrics.totalTradingQuoteFee.toString()}`);
check(s.curve === expectPartner, "the partner's share is 80% of the 5% fee");
check(BigInt(s.state.protocolQuoteFee.toString()) === (30_000_000n * 500n / 10_000n) * 20n / 100n, "Meteora's share is 20%");

// 3. claim into the treasury (the keeper's hourly step), then the split is the keeper's ordinary code path
// the program wants the claimer's token account for the coin even with maxBaseAmount 0: the first claim pays its rent once
const baseAta = getAssociatedTokenAddressSync(mint.publicKey, treasury.publicKey);
const ataBefore = await withRpc(conns, (c) => c.getAccountInfo(baseAta, "confirmed"));
const before = await balanceOf(conns, treasury.publicKey);
const got = await claimCreatorFees(conns, treasury, MINT, 0n);
const after = await balanceOf(conns, treasury.publicKey);
const ataRent = ataBefore ? 0n : BigInt((await withRpc(conns, (c) => c.getAccountInfo(baseAta, "confirmed")))?.lamports ?? 0);
log(`claim(${got?.lamports} lamports) tx ${got?.signature}; treasury ${sol(before)} -> ${sol(after)}${ataRent ? ` after paying ${ataRent} lamports rent for its token account (once)` : ""}`);
check(got && after - before + ataRent >= expectPartner - 10_000n, "the claim landed in the treasury (less the tx fee and the one-off token account rent)");
s = await feeStatus(conns, treasury.publicKey, MINT);
check(s.curve === 0n, "nothing left on the curve after the claim");

// 4. the balance history the drum replays: only buyers, once the exclusions are applied
await sleep(3000);
const deltas = await rpcDeltas(conns, MINT);
const owners = new Set(deltas.map((d) => d.owner));
log(`owners in the coin's history: ${[...owners].map((o) => o.slice(0, 6)).join(" ")}`);
check(owners.has(DBC_POOL_AUTHORITY), "the DBC pool authority shows up as an owner (so it must be excluded)");
const holders = replay(deltas, Math.floor(Date.now() / 1000) + 60, { exclude: new Set([...LAUNCH_EXCLUSIONS, treasury.publicKey.toBase58()]) });
const held = [...holders.keys()].sort();
check(held.length === 2 && buyers.every((b) => held.includes(b.publicKey.toBase58())), `after the exclusions the holders are exactly the two buyers (${held.length})`);

// 5. graduate: buy past the threshold, then run the migration ourselves (Meteora's migrator does this on mainnet)
// the SDK's quote refuses an input the curve can't absorb, so size each buy to what the curve still needs: the 5% fee
// comes off the input first, so remaining / 0.95, trying a little over and then less until the quote accepts it
const THRESHOLD_LAMPORTS = BigInt(Math.round(THRESHOLD * LAMPORTS_PER_SOL));
const poolState = async () => { const v = await withRpc(conns, (c) => client(c).state.getPool(pool)); return v.poolState ?? v; };
const buyRemainder = async (b) => {
  const need = THRESHOLD_LAMPORTS - BigInt((await poolState()).quoteReserve.toString());
  if (need <= 0n) return;
  await buy(b, (need * 10_000n / 9_500n) * 102n / 100n, 1 /* PartialFill */); // 2% over what the curve needs; the program keeps the rest
};
let vp;
for (let round = 0; round < 6; round++) {
  vp = await poolState();
  log(`quote reserve ${sol(vp.quoteReserve.toString())}, threshold ${THRESHOLD} SOL, migration progress ${vp.migrationProgress}`);
  if (BigInt(vp.quoteReserve.toString()) >= THRESHOLD_LAMPORTS || Number(vp.migrationProgress) > 0) break;
  await buyRemainder(buyers[round === 0 ? 0 : 1]);
}
const mig = await withRpc(conns, (c) => client(c).migration.migrateToDammV2({ payer: treasury.publicKey, pool }));
r = await retry(() => sendTransaction(conns, mig.transaction, [treasury, mig.firstPositionNftKeypair, mig.secondPositionNftKeypair]), 2);
log(`migrated to DAMM v2, tx ${r.signature}`);
s = await feeStatus(conns, treasury.publicKey, MINT);
check(s.migrated, "the DBC pool says migrated");
check(s.positions.length >= 1, `the treasury holds ${s.positions.length} DAMM v2 position(s)`);
const pos = s.positions[0];
check(pos && BigInt(pos.positionState.permanentLockedLiquidity.toString()) > 0n && BigInt(pos.positionState.unlockedLiquidity.toString()) === 0n, "the position is permanently locked (no unlocked liquidity)");
log(`DAMM v2 pool ${pos?.pool.toBase58()}: protocol fee percent ${pos?.poolState.poolFees.protocolFeePercent}, base fee ${JSON.stringify(pos?.poolState.poolFees.baseFee.cliffFeeNumerator?.toString?.())}, collect mode ${pos?.poolState.collectFeeMode}`);
check(pos?.poolState.poolFees.protocolFeePercent === 20, "Meteora keeps 20% on the graduated pool");
const dammVault = await withRpc(conns, (c) => c.getParsedAccountInfo(pos.quoteIsA ? pos.poolState.tokenBVault : pos.poolState.tokenAVault));
check(dammVault.value?.data?.parsed?.info?.owner === DAMM_V2_POOL_AUTHORITY, `the graduated pool's coin vault is owned by the DAMM v2 authority ${DAMM_V2_POOL_AUTHORITY}`);

// 6. trade on the graduated pool, then claim again
const amm = await withRpc(conns, (c) => new cp.CpAmm(c));
const ps = pos.poolState;
const inAmt = new BN(10_000_000);
const q = await withRpc(conns, async (c) => { const slot = await c.getSlot(); const time = await c.getBlockTime(slot); return amm.getQuote({ inAmount: inAmt, inputTokenMint: NATIVE_MINT, slippage: 5, poolState: ps, currentTime: time, currentSlot: slot, tokenADecimal: pos.quoteIsA ? 9 : 6, tokenBDecimal: pos.quoteIsA ? 6 : 9 }); });
const stx = await amm.swap({ payer: buyers[1].publicKey, pool: pos.pool, inputTokenMint: NATIVE_MINT, outputTokenMint: mint.publicKey, amountIn: inAmt, minimumAmountOut: q.minSwapOutAmount ?? new BN(0), tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault, tokenAProgram: cp.getTokenProgram(ps.tokenAFlag), tokenBProgram: cp.getTokenProgram(ps.tokenBFlag), referralTokenAccount: null });
r = await retry(() => sendTransaction(conns, stx, [buyers[1]]), 2);
log(`DAMM v2 buy 0.01 SOL, tx ${r.signature}`);
s = await feeStatus(conns, treasury.publicKey, MINT);
log(`position fee waiting ${s.damm} lamports (expect about ${(10_000_000n * 500n / 10_000n) * 80n / 100n}: 80% of 5%)`);
check(s.damm > 0n, "the locked position earned the trade's fee");
const b2 = await balanceOf(conns, treasury.publicKey);
const got2 = await claimCreatorFees(conns, treasury, MINT, 0n);
const a2 = await balanceOf(conns, treasury.publicKey);
log(`claim(${got2?.lamports} lamports) tx ${got2?.signature}; treasury ${sol(b2)} -> ${sol(a2)}`);
check(got2 && a2 > b2, "the DAMM v2 fee claim landed in the treasury");

// the owners after graduation: still only buyers once excluded
const deltas2 = await rpcDeltas(conns, MINT);
const holders2 = replay(deltas2, Math.floor(Date.now() / 1000) + 60, { exclude: new Set([...LAUNCH_EXCLUSIONS, treasury.publicKey.toBase58()]) });
check([...holders2.keys()].every((h) => buyers.some((b) => b.publicKey.toBase58() === h)), `after graduation the holders are still only buyers (${holders2.size})`);

// tidy: buyers' SOL back
for (const b of buyers) { const bal = await balanceOf(conns, b.publicKey); if (bal > 2_000_000n) await retry(() => sendSol(conns, b, treasury.publicKey, bal - 1_000_000n, "ADVENT devnet: buyer refund"), 2).catch((e) => log(`refund failed: ${e.message.slice(0, 80)}`)); }
log(`treasury now ${sol(await balanceOf(conns, treasury.publicKey))}`);
if (failed) { log("FAIL (see above)"); process.exit(1); }
log(`all good: MINT ${MINT}, config ${config.publicKey.toBase58()}, DBC pool ${pool.toBase58()}, DAMM v2 pool ${pos.pool.toBase58()}`);
