import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaims, availablePot, STALE_PENDING_SECONDS } from "../src/claims.mjs";
import { doorTime } from "../src/doors.mjs";

function setup({ pay, status, deadlineSeconds = null, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "advent-claims-"));
  const results = join(dir, "results"); mkdirSync(results);
  writeFileSync(join(results, "door-3.json"), JSON.stringify({ door: 3, hash: "h", round: "9", seed: "s", signature: "sig",
    winners: [{ k: 1, account: "alice", lamports: "700", memo: "ADVENT door door=3 winner=1/2 hash=h" }, { k: 2, account: "bob", lamports: "300", memo: "ADVENT door door=3 winner=2/2 hash=h" }],
    bonus: [{ k: 1, account: "carol", lamports: "50", memo: "ADVENT bonus door=3 winner=1/1 hash=h" }] }));
  const sent = [];
  const claims = createClaims({ file: join(dir, "claims.json"), resultsDir: results, deadlineSeconds, status, now: now ?? (() => doorTime(3) + 60),
    pay: pay === undefined ? async (kind, to, lamports, memo) => { sent.push({ kind, to, lamports, memo }); return { signature: `tx${sent.length}` }; } : pay });
  return { claims, sent, dir, results };
}

test("opening: nothing until the door settles, then the wallet's own answer only, remembered", () => {
  const { claims } = setup();
  assert.equal(claims.open("door", 4, "alice"), null, "door 4 isn't settled");
  assert.deepEqual(claims.open("door", 3, "alice"), { won: true, k: 1, lamports: "700", claimed: false, claimSignature: null, claimedAt: null, claimBy: null, expired: false });
  assert.equal(claims.open("door", 3, "zed").won, false);
  assert.equal(claims.open("bonus", 3, "carol").won, true);
  assert.equal(claims.open("bonus", 3, "alice").won, false, "a door winner isn't a box winner");
  assert.equal(claims.publicView("door", 3).openedCount, 1, "alice opened; bob hasn't");
});

test("a claim pays once with the door's memo; a second claim gets 409 with the earlier tx", async () => {
  const { claims, sent } = setup();
  const [c1, b1] = await claims.claim("door", 3, "alice");
  assert.equal(c1, 200); assert.deepEqual(b1, { ok: true, claimed: true, lamports: "700", signature: "tx1" });
  assert.deepEqual(sent, [{ kind: "door", to: "alice", lamports: 700n, memo: "ADVENT door door=3 winner=1/2 hash=h" }]);
  const [c2, b2] = await claims.claim("door", 3, "alice");
  assert.equal(c2, 409); assert.deepEqual(b2, { claimed: true, signature: "tx1", lamports: "700" });
  assert.equal(sent.length, 1, "paid once");
  assert.equal(claims.open("door", 3, "alice").claimSignature, "tx1", "opening again shows the claim");
  const [c3] = await claims.claim("bonus", 3, "carol");
  assert.equal(c3, 200); assert.equal(sent[1].kind, "bonus");
});

test("two quick clicks never pay twice", async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const sent = [];
  const { claims } = setup({ pay: async (kind, to) => { sent.push(to); await gate; return { signature: "slow" }; } });
  const first = claims.claim("door", 3, "bob");
  const [c2, b2] = await claims.claim("door", 3, "bob");
  assert.equal(c2, 409); assert.equal(b2.pending, true);
  release();
  const [c1, b1] = await first;
  assert.equal(c1, 200); assert.equal(b1.signature, "slow");
  assert.equal(sent.length, 1);
  assert.equal((await claims.claim("door", 3, "bob"))[0], 409);
});

test("a non-winner, an unsettled door and a failed send", async () => {
  const { claims, sent } = setup({ pay: async () => { throw new Error("rpc down"); } });
  assert.equal((await claims.claim("door", 3, "zed"))[0], 403);
  assert.equal((await claims.claim("bonus", 3, "alice"))[0], 403);
  assert.equal((await claims.claim("door", 4, "alice"))[0], 409);
  const [c, b] = await claims.claim("door", 3, "alice");
  assert.equal(c, 502); assert.match(b.error, /rpc down/);
  assert.equal(claims.state.door[3].alice.pending, null, "the mark is cleared so they can try again");
  void sent;
  const { claims: none } = setup({ pay: null });
  assert.equal((await none.claim("door", 3, "alice"))[0], 503);
});

test("a payment that went out unconfirmed is never sent again: it is settled from the chain", async () => {
  // the send signs, goes out, then can't be confirmed (RPC timeout): the API answers 202 and keeps the mark
  let sends = 0, chain = "pending";
  const lost = async (kind, to, lamports, memo, onSigned) => { sends++; await onSigned("sig-lost", 1234); const e = new Error("block height exceeded"); e.signature = "sig-lost"; e.lastValidBlockHeight = 1234; throw e; };
  const { claims } = setup({ pay: lost, status: async (sig, lvbh) => { assert.equal(sig, "sig-lost"); assert.equal(lvbh, 1234); return chain; } });
  const [c1, b1] = await claims.claim("door", 3, "alice");
  assert.equal(c1, 202); assert.equal(b1.pending, true); assert.equal(b1.signature, "sig-lost"); assert.equal(sends, 1);
  assert.deepEqual(claims.state.door[3].alice.sent.signature, "sig-lost");
  // while the chain says pending: 409, nothing resent
  const [c2, b2] = await claims.claim("door", 3, "alice");
  assert.equal(c2, 409); assert.equal(b2.pending, true); assert.equal(b2.signature, "sig-lost"); assert.equal(sends, 1);
  assert.equal(claims.open("door", 3, "alice").claimed, false);
  // it landed after all: claimed with that signature, still nothing resent
  chain = "confirmed";
  const [c3, b3] = await claims.claim("door", 3, "alice");
  assert.equal(c3, 409); assert.deepEqual(b3, { claimed: true, signature: "sig-lost", lamports: "700" }); assert.equal(sends, 1);
  assert.equal(claims.open("door", 3, "alice").claimSignature, "sig-lost");
  assert.equal(claims.publicView("door", 3).claimedCount, 1);
  // bob's goes out and dies for good (blockhash expired unseen): the mark clears and he can claim again
  chain = "failed";
  assert.equal((await claims.claim("door", 3, "bob"))[0], 202); assert.equal(sends, 2);
  const r = await claims.reconcile("door", 3, "bob");
  assert.equal(r.pending, null); assert.equal(r.sent, null); assert.equal(r.signature, undefined);
  assert.equal((await claims.claim("door", 3, "bob"))[0], 202, "a fresh send"); assert.equal(sends, 3);
});

test("after a restart, a mark with nothing signed is cleared once it is stale; one with a signature waits for the chain", async () => {
  let t = doorTime(3) + 60;
  const { claims, sent } = setup({ now: () => t, status: async () => "pending" });
  // a crash before the send left a bare mark
  claims.state.door[3] = { alice: { openedAt: t - 5, pending: t - 5 }, bob: { openedAt: t - 5, pending: t - 5, sent: { signature: "sig-x", lastValidBlockHeight: 9, at: t - 5 } } };
  assert.equal((await claims.claim("door", 3, "alice"))[0], 409, "too fresh to be sure it was never sent");
  t += STALE_PENDING_SECONDS + 1;
  assert.equal((await claims.claim("door", 3, "alice"))[0], 200, "stale mark cleared, paid");
  assert.equal(sent.length, 1);
  assert.equal((await claims.claim("door", 3, "bob"))[0], 409, "a signed send is never given up on by age alone");
  assert.equal(sent.length, 1);
});

test("the claim deadline is off by default and enforced when set", async () => {
  const late = () => doorTime(3) + 10 * 86400;
  const { claims: forever } = setup({ now: late });
  assert.equal((await forever.claim("door", 3, "alice"))[0], 200);
  const { claims: strict } = setup({ now: late, deadlineSeconds: 7 * 86400 });
  const [c, b] = await strict.claim("door", 3, "alice");
  assert.equal(c, 410); assert.equal(b.closedAt, doorTime(3) + 7 * 86400);
});

test("the public view and the published scrub never name a winner who hasn't opened", async () => {
  const { claims, dir, results } = setup();
  const res = claims.result(3);
  let pv = claims.publicView("door", 3);
  assert.deepEqual(pv, { winnerCount: 2, totalLamports: "1000", openedCount: 0, claimedCount: 0, claimedLamports: "0", unclaimedLamports: "1000", winners: [] });
  assert.deepEqual(claims.scrub("door", 3, res.winners), [{ k: 1, lamports: "700" }, { k: 2, lamports: "300" }], "prizes public, names not");
  claims.open("door", 3, "bob");
  await claims.claim("door", 3, "alice");
  pv = claims.publicView("door", 3);
  assert.equal(pv.claimedLamports, "700"); assert.equal(pv.unclaimedLamports, "300");
  assert.deepEqual(pv.winners.map((w) => [w.account, w.claimed]), [["alice", true], ["bob", false]]);
  assert.deepEqual(claims.scrub("door", 3, res.winners)[0], { k: 1, lamports: "700", account: "alice", claimed: true, claimSignature: "tx1" });
  // another process (the keeper) reading the same file sees the same
  const reader = createClaims({ file: join(dir, "claims.json"), resultsDir: results });
  assert.deepEqual(reader.scrub("door", 3, res.winners), claims.scrub("door", 3, res.winners));
  assert.ok(readFileSync(join(dir, "claims.json"), "utf8").includes("tx1"));
});

test("unclaimed prizes are reserved while claimable, roll to the last door once the window closes, and the pot excludes them", async () => {
  const t0 = doorTime(3) + 60, clock = { t: t0 };
  const { claims, results } = setup({ deadlineSeconds: 86400, now: () => clock.t });
  // a second settled door, two days earlier: one 100-lamport prize, never claimed, its window long closed
  writeFileSync(join(results, "door-1.json"), JSON.stringify({ door: 1, winners: [{ k: 1, account: "dan", lamports: "100", memo: "m" }], bonus: [] }));
  assert.deepEqual(claims.outstanding("door"), { reserved: 1000n, rolling: 100n }, "door 3's 1000 still claimable, door 1's 100 rolled");
  assert.deepEqual(claims.outstanding("bonus"), { reserved: 50n, rolling: 0n });
  await claims.claim("door", 3, "alice");
  assert.deepEqual(claims.outstanding("door"), { reserved: 300n, rolling: 100n }, "alice's 700 is paid out");
  const o = claims.open("door", 3, "bob");
  assert.equal(o.claimBy, doorTime(3) + 86400); assert.equal(o.expired, false);
  // the day passes: bob is late, his 300 rolls too
  clock.t = doorTime(3) + 86400 + 1;
  const [c, b] = await claims.claim("door", 3, "bob");
  assert.equal(c, 410); assert.equal(b.closedAt, doorTime(3) + 86400);
  assert.equal(claims.open("door", 3, "bob").expired, true);
  assert.deepEqual(claims.outstanding("door"), { reserved: 0n, rolling: 400n });
  // what door 4 may draw from a wallet holding 10000 with 50 kept for gas: not the 400 that goes to door 25
  assert.equal(availablePot(10_000n, 50n, claims.outstanding("door"), { door: 4, lastDoor: 25 }), 9_550n);
  assert.equal(availablePot(10_000n, 50n, claims.outstanding("door"), { door: 25, lastDoor: 25 }), 9_950n, "door 25 draws the rolled-over prizes");
  assert.equal(availablePot(10_000n, 50n, { reserved: 1000n, rolling: 100n }, { door: 4, lastDoor: 25 }), 8_850n, "claimable prizes are never promised twice");
  assert.equal(availablePot(100n, 50n, { reserved: 1000n, rolling: 0n }, { door: 4, lastDoor: 25 }), 0n, "never negative");
  // no deadline: nothing ever rolls
  const forever = createClaims({ file: join(results, "..", "c2.json"), resultsDir: results, now: () => clock.t });
  assert.deepEqual(forever.outstanding("door"), { reserved: 1100n, rolling: 0n }, "its own empty claims file: every prize still owed, none rolling");
});
