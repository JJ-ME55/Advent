// Devnet only (run from keeper/): rehearses door 25's Christmas pour with a throwaway wallet. The richest rehearsal wallet funds it
// with 0.01 SOL; it is then emptied into the door wallet exactly as pourXmas does (balance less TX_FEE_LAMPORTS) and must end
// at 0 lamports with the transfer confirmed. Prints balances and signatures, never keys.   node test/pour-devnet.mjs
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import bs58 from "bs58";
import { connections, loadKeypair, balanceOf, sendSol, signatureStatus, TX_FEE_LAMPORTS } from "../src/solana.mjs";
process.env.RPC_URL = "https://api.devnet.solana.com";
const conns = connections();
const door = loadKeypair("../keys/door.json");
const xmas = Keypair.generate();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retry = async (fn, n = 6) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= n) throw e; log(`retry: ${e.message.slice(0, 80)}`); await sleep(4000); } } };

// the devnet faucet is closed: fund the throwaway from whichever rehearsal wallet has the most left
const funders = await Promise.all(["treasury", "door", "bonus"].map(async (n) => { const kp = loadKeypair(`../keys/${n}.json`); return { n, kp, bal: await balanceOf(conns, kp.publicKey) }; }));
const funder = funders.sort((a, b) => (a.bal > b.bal ? -1 : 1))[0];
log(funders.map((f) => `${f.n} ${Number(f.bal) / LAMPORTS_PER_SOL} SOL`).join(", "), `; funding from ${funder.n}; throwaway xmas wallet ${xmas.publicKey.toBase58()}`);
if (funder.bal < 12_000_000n) { log("FAIL: no devnet wallet has 0.012 SOL to spare"); process.exit(1); }
await retry(() => sendSol(conns, funder.kp, xmas.publicKey, 10_000_000n, "ADVENT devnet: xmas rehearsal funding"));
const bal = await balanceOf(conns, xmas.publicKey);
const doorBefore = await balanceOf(conns, door.publicKey);
log(`xmas wallet holds ${bal} lamports; door wallet ${doorBefore}`);

// the pour, as keeper.mjs pourXmas does it: everything but the fee, signature persisted before the send
const amt = bal - TX_FEE_LAMPORTS;
let signedAs = null;
const r = await retry(() => sendSol(conns, xmas, door.publicKey, amt, "ADVENT xmas pot -> door 25 (devnet rehearsal)", { onSigned: (sig, lvbh) => { signedAs = { sig, lvbh }; log(`signed ${sig} (valid to block ${lvbh}) before the send`); } }), 2);
log(`xmas(${amt} lamports) -> door wallet tx ${r.signature}`);
if (signedAs?.sig !== r.signature) { log("FAIL: the confirmed signature differs from the one signed (something was re-signed)"); process.exit(1); }
await sleep(2000);
const after = await balanceOf(conns, xmas.publicKey), doorAfter = await balanceOf(conns, door.publicKey);
const st = await signatureStatus(conns, r.signature, signedAs.lvbh);
log(`xmas wallet now ${after} lamports (expect 0); door wallet ${doorAfter} (expect +${amt} = ${doorBefore + amt}); status ${st}`);
let failed = false;
if (after !== 0n) { log("FAIL: the Christmas wallet wasn't emptied"); failed = true; }
if (doorAfter !== doorBefore + amt) { log("FAIL: the door wallet didn't receive the pour"); failed = true; }
if (st !== "confirmed") { log("FAIL: signatureStatus should say confirmed"); failed = true; }
// a signature that was never sent, with an expired block height, must read as failed; a live one as pending
const fake = await signatureStatus(conns, bs58.encode(Buffer.alloc(64, 7)), 1);
log(`a never-sent signature past its block height -> ${fake} (expect failed)`); if (fake !== "failed") failed = true;
if (failed) process.exit(1);
log("all good: the pour leaves exactly 0 and lands once");
