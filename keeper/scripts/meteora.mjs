// The launch, step by step, for JJ to run from keeper/ with the treasury key (it signs everything and becomes the
// Meteora partner that the fees go to). Nothing here prints a private key.
//
//   KEYPAIR_FILE=../keys/treasury.json RPC_URL=https://... node scripts/meteora.mjs config [--threshold 85] [--percent 20]
//       creates the DBC config (Fish's parameters, claim.mjs configParameters) and prints METEORA_CONFIG=<address>
//   ... node scripts/meteora.mjs pool --config <METEORA_CONFIG> --name "ADVENT" --symbol ADVENT --uri https://.../advent.json
//       creates the coin and its pool on that config; prints MINT=, EXCLUDE= and the pool address
//   ... node scripts/meteora.mjs status --mint <MINT> [--config <METEORA_CONFIG>]
//       the pool: reserves, fee waiting, migrated or not, the partner's DAMM v2 positions and their fees
//   ... node scripts/meteora.mjs claim --mint <MINT>
//       one claim into the treasury, the same code the keeper runs hourly
//   ... node scripts/meteora.mjs exclude
//       the two vault authorities the keeper excludes on its own (for the site's and the bot's lists)
//
// --dry-run on config/pool simulates the transaction and prints the result instead of sending.
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { connections, loadKeypair, balanceOf, sendTransaction, withRpc } from "../src/solana.mjs";
import { dbc, NATIVE_MINT, configParameters, feeStatus, claimCreatorFees, LAUNCH_EXCLUSIONS, DBC_POOL_AUTHORITY, DAMM_V2_POOL_AUTHORITY } from "../src/claim.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const flag = (name) => args.includes(`--${name}`);
const conns = connections();
const sol = (l) => `${Number(l) / LAMPORTS_PER_SOL} SOL`;
const simulate = async (tx, signers) => withRpc(conns, async (c) => {
  tx.recentBlockhash = (await c.getLatestBlockhash()).blockhash; tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const r = await c.simulateTransaction(tx);
  console.log(r.value.err ? `simulation FAILED: ${JSON.stringify(r.value.err)}` : "simulation OK", `(${r.value.unitsConsumed} CU)`);
  for (const l of r.value.logs ?? []) if (/error|Error|failed/.test(l)) console.log(" ", l);
  return !r.value.err;
});

if (cmd === "exclude") {
  console.log(`DBC pool authority (owns the curve's token vault):     ${DBC_POOL_AUTHORITY}`);
  console.log(`DAMM v2 pool authority (owns the graduated pool's):    ${DAMM_V2_POOL_AUTHORITY}`);
  console.log(`the keeper adds both to EXCLUDE itself; EXCLUDE in .env is for team wallets`);
  process.exit(0);
}

const treasury = loadKeypair();
console.log(`treasury ${treasury.publicKey.toBase58()} holds ${sol(await balanceOf(conns, treasury.publicKey))}`);

if (cmd === "config") {
  const threshold = Number(opt("threshold", 85)), percent = Number(opt("percent", 20));
  const params = configParameters({ migrationQuoteThreshold: threshold, percentageSupplyOnMigration: percent });
  const config = Keypair.generate();
  const tx = await withRpc(conns, (c) => new dbc.DynamicBondingCurveClient(c, "confirmed").partner.createConfig2({
    payer: treasury.publicKey, config: config.publicKey, feeClaimer: treasury.publicKey, leftoverReceiver: treasury.publicKey, quoteMint: NATIVE_MINT, ...params, transferFeeParameters: null,
  }));
  console.log(`config ${config.publicKey.toBase58()}: 5% fee in SOL, creator 0%, graduation at ${threshold} SOL with ${percent}% of supply, DAMM v2 5% pool, LP 100% partner locked`);
  if (flag("dry-run")) { await simulate(tx, [treasury, config]); process.exit(0); }
  const r = await sendTransaction(conns, tx, [treasury, config]);
  console.log(`created: tx ${r.signature}`);
  console.log(`\nMETEORA_CONFIG=${config.publicKey.toBase58()}`);
} else if (cmd === "pool") {
  const config = new PublicKey(opt("config") ?? process.env.METEORA_CONFIG ?? (() => { throw new Error("--config"); })());
  const name = opt("name"), symbol = opt("symbol"), uri = opt("uri");
  if (!name || !symbol || !uri) throw new Error("--name, --symbol and --uri (the metadata json) are required");
  const mint = Keypair.generate();
  const tx = await withRpc(conns, (c) => new dbc.DynamicBondingCurveClient(c, "confirmed").creator.createPool({ baseMint: mint.publicKey, config, name, symbol, uri, payer: treasury.publicKey, poolCreator: treasury.publicKey }));
  const pool = dbc.deriveDbcPoolAddress(NATIVE_MINT, mint.publicKey, config);
  console.log(`coin ${symbol} (${name}) mint ${mint.publicKey.toBase58()} on config ${config.toBase58()}; pool ${pool.toBase58()}`);
  if (flag("dry-run")) { await simulate(tx, [treasury, mint]); process.exit(0); }
  const r = await sendTransaction(conns, tx, [treasury, mint]);
  console.log(`created: tx ${r.signature}`);
  console.log(`\nMINT=${mint.publicKey.toBase58()}\nMETEORA_CONFIG=${config.toBase58()}\n# EXCLUDE: team wallets only; the keeper excludes ${LAUNCH_EXCLUSIONS.join(" and ")} itself`);
} else if (cmd === "status") {
  const mint = opt("mint") ?? process.env.MINT; if (opt("config")) process.env.METEORA_CONFIG = opt("config");
  const s = await feeStatus(conns, treasury.publicKey, mint);
  const st = s.state;
  console.log(`pool ${s.pool.toBase58()}: quote reserve ${sol(st.quoteReserve.toString())}, base reserve ${st.baseReserve.toString()}, migrated ${s.migrated} (progress ${st.migrationProgress})`);
  console.log(`fees: partner ${sol(s.curve)} waiting on the curve, protocol so far ${sol(st.protocolQuoteFee.toString())}; trading fees total ${sol(st.metrics.totalTradingQuoteFee.toString())}`);
  for (const p of s.positions) console.log(`DAMM v2 position ${p.position.toBase58()} in pool ${p.pool.toBase58()}: ${sol(p.lamports)} waiting; permanently locked liquidity ${p.positionState.permanentLockedLiquidity.toString()}`);
  console.log(`claimable now: ${sol(s.total)}`);
} else if (cmd === "claim") {
  const mint = opt("mint") ?? process.env.MINT;
  const got = await claimCreatorFees(conns, treasury, mint, 0n);
  console.log(got ? `claimed ${sol(got.lamports)} (curve ${sol(got.curve)}, pool ${sol(got.damm)}) tx ${got.signatures.join(", ")}` : "nothing to claim");
} else {
  console.log("commands: config | pool | status | claim | exclude (see the header)"); process.exit(2);
}
