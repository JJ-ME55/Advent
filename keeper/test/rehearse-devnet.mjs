// Two doors on devnet, end to end, in about 20 minutes:
//   1. a throwaway mint (6 decimals) whose supply sits in a "curve" wallet; four buyers get tokens from it
//      (one below the minimum, one too late); the door and bonus wallets get gas; the door wallet gets a pot;
//   2. door -2 scheduled SNAPSHOT_LEAD + 2 min from now; the keeper is run with ONCE=1 every 15 s until the door
//      is settled (snapshot → commit memo → drand round → winners fixed, nothing paid);
//   3. every buyer opens the door through the API with a signed message; the first winner claims (and claims again:
//      409), the last winner holds. 90 s later the claim window has closed: the late claim gets 410;
//   4. door -1 (5 min after -2) is snapshotted and settled: its pot must be the wallet less gas LESS the unclaimed prize
//      (which rolls to door 25, not here); everyone opens and claims it;
//   5. verify-door recomputes both doors and checks the claimed payouts.
// Needs keys/treasury.json funded on devnet (faucet.solana.com). Writes to scratch/rehearsal/.
//   node test/rehearse-devnet.mjs
import { Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, transfer } from "@solana/spl-token";
import nacl from "tweetnacl";
import bs58 from "bs58";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { connections, withRpc, loadKeypair, balanceOf } from "../src/solana.mjs";

process.on("unhandledRejection", (e) => console.log("unhandled (ignored):", String(e?.message ?? e).slice(0, 120)));
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
process.env.RPC_URL = RPC;
const conns = connections();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const out = join(root, "scratch", "rehearsal"); rmSync(out, { recursive: true, force: true }); mkdirSync(out, { recursive: true }); // a fresh door every time

const treasury = loadKeypair(join(root, "keys", "treasury.json"));
const door = loadKeypair(join(root, "keys", "door.json"));
const bonus = loadKeypair(join(root, "keys", "bonus.json"));
const curve = Keypair.generate();
const buyers = Array.from({ length: 4 }, () => Keypair.generate());
log("treasury", treasury.publicKey.toBase58(), "balance", Number(await balanceOf(conns, treasury.publicKey)) / LAMPORTS_PER_SOL, "SOL");

async function fund(to, sol) {
  await retry(() => withRpc(conns, async (c) => {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: treasury.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
    const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
    tx.recentBlockhash = blockhash; tx.feePayer = treasury.publicKey; tx.sign(treasury);
    const s = await c.sendRawTransaction(tx.serialize()); await c.confirmTransaction({ signature: s, blockhash, lastValidBlockHeight }, "confirmed");
  }), "fund"); await sleep(1500);
}
const conn = conns[0];
// public devnet rate-limits: retry everything in the setup with backoff
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function retry(fn, what) { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 6) throw e; log(`${what}: ${e.message.slice(0, 80)} (retry ${i + 1})`); await sleep(2500 * 2 ** i); } } }

// 1. the coin and its "buyers"
await fund(curve.publicKey, 0.04);
for (const b of buyers) await fund(b.publicKey, 0.015);
await fund(door.publicKey, 0.25); // door -2's pot (+ gas); 0.15 more arrives before door -1, like a day's fees
await fund(bonus.publicKey, 0.04);
const mint = await retry(() => createMint(conn, treasury, treasury.publicKey, null, 6), "createMint"); await sleep(2000);
log("mint", mint.toBase58());
const curveAta = await retry(() => getOrCreateAssociatedTokenAccount(conn, curve, mint, curve.publicKey), "curve ata");
await retry(() => mintTo(conn, treasury, mint, curveAta.address, treasury, 1_000_000_000n * 1_000_000n), "mintTo");
const buy = async (b, tokens) => { const ata = await retry(() => getOrCreateAssociatedTokenAccount(conn, b, mint, b.publicKey), "buyer ata"); await retry(() => transfer(conn, curve, curveAta.address, ata.address, curve, tokens * 1_000_000n), "buy"); await sleep(2000); };
await buy(buyers[0], 300_000n); await buy(buyers[1], 150_000n); await buy(buyers[2], 50_000n); // 50k is under the 100k minimum
log("buyers", buyers.map((b) => b.publicKey.toBase58()).join(" "));

// 2. the door: snapshot in 2 min, door SNAPSHOT_LEAD later; eligibility needs ELIGIBLE_AFTER (60 s here)
const lead = 180, elig = 60;
const now = Math.floor(Date.now() / 1000);
const doorAt = now + 120 + lead;
const DEADLINE = 90, doorAt2 = doorAt + lead + 120; // door -1's snapshot lands after door -2's claim window has closed
const env = {
  ...process.env, RPC_URL: RPC, MINT: mint.toBase58(), TREASURY_KEYPAIR: join(root, "keys", "treasury.json"), DOOR_KEYPAIR: join(root, "keys", "door.json"), BONUS_KEYPAIR: join(root, "keys", "bonus.json"),
  XMAS_WALLET: Keypair.generate().publicKey.toBase58(), TEAM_WALLET: Keypair.generate().publicKey.toBase58(), EXCLUDE: curve.publicKey.toBase58(),
  DRAWS_DIR: join(out, "draws"), STATE_FILE: join(out, "keeper-state.json"), BONUS_ENTRANTS_FILE: join(out, "bonus-entrants.json"),
  RESULTS_DIR: join(out, "results"), CLAIMS_FILE: join(out, "claims.json"), VILLAGE_STATE_FILE: join(out, "village.json"),
  CLAIM: "0", ONCE: "1", FIRST_DOOR: "-2", LAST_DOOR: "25", DOOR_TIMES: JSON.stringify({ "-2": doorAt, "-1": doorAt2 }), CLAIM_DEADLINE_SECONDS: String(DEADLINE), SNAPSHOT_LEAD_SECONDS: String(lead), ELIGIBLE_AFTER_SECONDS: String(elig), FLOOR_SOL: "0.01", RESERVE_SOL: "0.01",
};
const entrants = [buyers[0].publicKey.toBase58(), buyers[1].publicKey.toBase58()];
writeFileSync(join(out, "bonus-entrants.json"), JSON.stringify({ "-2": entrants, "-1": entrants }));
writeFileSync(join(out, "env.json"), JSON.stringify({ mint: mint.toBase58(), curve: curve.publicKey.toBase58(), doorAt, doorAt2, buyers: buyers.map((b) => b.publicKey.toBase58()) }, null, 1));
log(`door -2 at ${new Date(doorAt * 1000).toISOString()}, door -1 at ${new Date(doorAt2 * 1000).toISOString()} (snapshots ${lead} s before). Late buyer joins after the first snapshot.`);

const keeper = () => { const r = spawnSync(process.execPath, [join(here, "..", "src", "keeper.mjs")], { env, stdio: "inherit" }); if (r.status !== 0) log(`keeper exited ${r.status}`); };
let lateDone = false;
const settled = (id) => { const f = join(out, "draws", `door-${id}.json`); return existsSync(f) && JSON.parse(readFileSync(f, "utf8")).result ? JSON.parse(readFileSync(f, "utf8")) : null; };
async function waitSettled(id, openAt) {
  for (;;) {
    const t = Math.floor(Date.now() / 1000);
    if (!lateDone && t >= doorAt - lead + 5) { await buy(buyers[3], 400_000n); lateDone = true; log("late buyer bought after the snapshot (must not be in the list)"); }
    keeper();
    const doc = settled(id); if (doc) return doc;
    try { const st = JSON.parse(readFileSync(join(out, "keeper-state.json"), "utf8")); if (st.doors?.[id]?.skipped) { log(`FAIL: door ${id} was skipped: ${JSON.stringify(st.doors[id].skipped)}`); process.exit(1); } } catch { /* no state yet */ }
    if (t > openAt + 2400) { log(`gave up: door ${id} never settled`); process.exit(1); }
    await new Promise((r) => setTimeout(r, 15_000));
  }
}
const doc = await waitSettled(-2, doorAt);
log("door -2 settled: prizes", doc.result.winners.map((w) => `#${w.k} ${w.lamports}${w.account ? " " + w.account : " (unopened)"}`).join(" | "), "bonus", doc.result.bonus.length);
if (doc.result.winners.some((w) => w.account)) { log("FAIL: the published door names a winner before anyone opened"); process.exit(1); }

// 3. everyone opens their door through the API; winners claim (the last door winner holds when asked)
const apiProc = spawn(process.execPath, [join(here, "..", "src", "api.mjs")], { env: { ...env, PORT: "0" }, stdio: ["ignore", "pipe", "inherit"] });
const PORT = await new Promise((resolve, reject) => { let buf = ""; apiProc.stdout.on("data", (c) => { buf += c; process.stdout.write(c); const m = /advent api on :(\d+)/.exec(buf); if (m) resolve(Number(m[1])); }); apiProc.on("exit", (c) => reject(new Error(`api exited ${c}`))); });
const call = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return [r.status, await r.json()]; };
const signedBody = async (kp, action) => { const [, { nonce }] = await call("GET", `/nonce/${kp.publicKey.toBase58()}`); const msg = `ADVENT ${action} ${kp.publicKey.toBase58()} ${nonce}`; return { wallet: kp.publicKey.toBase58(), nonce, signature: bs58.encode(nacl.sign.detached(Buffer.from(msg), kp.secretKey)) }; };
let failed = false;
const short = (b) => b.publicKey.toBase58().slice(0, 6);
/** Opens door `id` for everyone; door winners claim (twice: the second gets 409) except `hold` of them, who don't. Bonus winners claim. */
async function playDoor(id, docId, { hold = 0 } = {}) {
  const res = settled(docId).result;
  let claimedDoor = 0, claimedBonus = 0; const held = [];
  for (const b of buyers) {
    const [oc, o] = await call("POST", `/door/${id}/open`, await signedBody(b, `open-${id}`));
    log(`open(door ${id}, ${short(b)}) -> ${oc} won=${o.won} ${o.won ? `${o.lamports} lamports, claimBy ${o.claimBy}` : ""}`);
    if (oc === 200 && o.won) {
      if (held.length < hold && claimedDoor + held.length === res.winners.length - 1) { held.push({ b, lamports: BigInt(o.lamports) }); log(`  ${short(b)} holds (doesn't claim)`); }
      else {
        const [cc, c] = await call("POST", `/door/${id}/claim`, await signedBody(b, `claim-${id}`));
        log(`claim(door ${id}, ${short(b)}) -> ${cc} ${JSON.stringify(c)}`);
        if (cc !== 200) failed = true; else claimedDoor++;
        const [c2c, c2] = await call("POST", `/door/${id}/claim`, await signedBody(b, `claim-${id}`));
        log(`  claim again -> ${c2c} ${JSON.stringify(c2)}`); if (c2c !== 409) failed = true;
      }
    }
    const [bc, bo] = await call("POST", `/bonus/${id}/open`, await signedBody(b, `bonus-${id}`));
    if (bc === 200 && bo.won) { const [cc, c] = await call("POST", `/bonus/${id}/claim`, await signedBody(b, `bonus-claim-${id}`)); log(`claim(bonus ${id}, ${short(b)}) -> ${cc} ${JSON.stringify(c)}`); if (cc !== 200) failed = true; else claimedBonus++; }
  }
  const [, pub] = await call("GET", `/winners/${id}`);
  log(`GET /winners/${id} -> ${pub.winnerCount} prizes, ${pub.claimedCount} claimed, ${pub.unclaimedLamports} lamports unclaimed, named: ${pub.winners.map((w) => w.account.slice(0, 6)).join(" ")}`);
  if (claimedDoor + held.length !== res.winners.length) { log(`FAIL: ${claimedDoor} claimed + ${held.length} held != ${res.winners.length} door prizes`); failed = true; }
  return { claimedDoor, claimedBonus, held, unclaimed: BigInt(pub.unclaimedLamports) };
}
const r2 = await playDoor(-2, -2, { hold: 1 });
if (r2.held.length === 0) log("only one door winner: the hold/late-claim case can't be exercised this run (pot check still runs with 0 unclaimed)");

// the window closes: the held winner is late
const closeAt = doorAt + DEADLINE + 2;
log(`waiting ${Math.max(0, closeAt - Math.floor(Date.now() / 1000))} s for door -2's claim window to close`);
while (Math.floor(Date.now() / 1000) < closeAt) await sleep(2000);
for (const { b } of r2.held) {
  const [lc, l] = await call("POST", "/door/-2/claim", await signedBody(b, "claim--2"));
  log(`late claim(door -2, ${short(b)}) -> ${lc} ${JSON.stringify(l)}`); if (lc !== 410) failed = true;
  const [, o] = await call("POST", "/door/-2/open", await signedBody(b, "open--2")); if (!o.expired) { log("FAIL: open() should say expired"); failed = true; }
}
const unclaimed = r2.held.reduce((a, h) => a + h.lamports, 0n);
const [, potView] = await call("GET", "/pot");
log(`GET /pot after the window: rolling.door ${potView.rolling?.door}, reserved.door ${potView.reserved?.door} (expect ${unclaimed} rolling, 0 reserved once the keeper republishes)`);

// 4. door -1: a day's fees arrive; its pot must leave the unclaimed prize alone (it belongs to door 25)
await fund(door.publicKey, 0.15); log("0.15 SOL of 'fees' arrived in the door wallet for door -1");
const doorBalance = await balanceOf(conns, door.publicKey);
const reserve = BigInt(Math.round(Number(env.RESERVE_SOL) * LAMPORTS_PER_SOL));
const doc1 = await waitSettled(-1, doorAt2);
const expectPot = doorBalance - reserve - unclaimed;
log(`door -1 pot ${doc1.pot}; door wallet held ${doorBalance} before it, gas ${reserve}, unclaimed from door -2 ${unclaimed} -> expected ${expectPot}`);
if (BigInt(doc1.pot) !== expectPot) { log(`FAIL: door -1's pot counts the unclaimed prize (or something else moved)`); failed = true; }
const r1 = await playDoor(-1, -1);
const [, pot2] = await call("GET", "/pot");
log(`GET /pot -> rolling.door ${pot2.rolling?.door} (expect ${unclaimed}), reserved.door ${pot2.reserved?.door} (expect 0), lastDoor ${pot2.lastDoor}`);
apiProc.kill();
if (failed) { log("FAIL (see above)"); process.exit(1); }
keeper(); // republish: the keeper picks the claims up so the verifier (and the poster) see them
await sleep(3000);
const [, pot3] = await call("GET", "/pot").catch(() => [0, {}]);

// 5. verify both doors
for (const id of [-2, -1]) {
  const v = spawnSync(process.execPath, [join(here, "..", "src", "verify-door.mjs"), String(id)], { env: { ...env, TREASURY: treasury.publicKey.toBase58(), DOOR_WALLET: door.publicKey.toBase58() }, stdio: "inherit" });
  if (v.status !== 0) { log(`FAIL: verify-door ${id} exited ${v.status}`); process.exit(v.status); }
}
log(`all good: door -2 ${r2.claimedDoor} claimed + ${r2.held.length} held (late claim refused), door -1 ${r1.claimedDoor} claimed with the pot excluding ${unclaimed} lamports; bonus ${r2.claimedBonus + r1.claimedBonus} claimed`);
