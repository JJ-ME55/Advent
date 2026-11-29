// Devnet only (run from keeper/): pulls the rehearsal's leftover SOL from the door and bonus wallets back into the treasury and asks the
// faucet for more. Prints balances, never keys.  node test/devnet-recover.mjs
import { LAMPORTS_PER_SOL, SystemProgram, Transaction } from "@solana/web3.js";
import { connections, withRpc, loadKeypair, balanceOf } from "../src/solana.mjs";
process.env.RPC_URL = "https://api.devnet.solana.com";
const conns = connections();
const treasury = loadKeypair("../keys/treasury.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const name of ["door", "bonus"]) {
  const kp = loadKeypair(`../keys/${name}.json`);
  const bal = await balanceOf(conns, kp.publicKey);
  const amt = bal - 1_000_000n; // keep the account rent-exempt
  if (amt <= 0n) { console.log(`${name}: ${Number(bal) / LAMPORTS_PER_SOL} SOL, nothing to move`); continue; }
  try {
    await withRpc(conns, async (c) => {
      const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: treasury.publicKey, lamports: Number(amt) }));
      const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash("confirmed");
      tx.recentBlockhash = blockhash; tx.feePayer = kp.publicKey; tx.sign(kp);
      const s = await c.sendRawTransaction(tx.serialize()); await c.confirmTransaction({ signature: s, blockhash, lastValidBlockHeight }, "confirmed");
    });
    console.log(`${name}: moved ${Number(amt) / LAMPORTS_PER_SOL} SOL back to the treasury`);
  } catch (e) { console.log(`${name}: move failed: ${e.message.slice(0, 100)}`); }
  await sleep(1000);
}
for (let i = 0; i < 2; i++) {
  try { await withRpc(conns, async (c) => { const s = await c.requestAirdrop(treasury.publicKey, 1 * LAMPORTS_PER_SOL); await c.confirmTransaction(s, "confirmed"); }); console.log("airdrop: +1 SOL"); }
  catch (e) { console.log(`airdrop refused: ${e.message.slice(0, 100)}`); break; }
  await sleep(2000);
}
console.log(`treasury ${Number(await balanceOf(conns, treasury.publicKey)) / LAMPORTS_PER_SOL} SOL on devnet`);
