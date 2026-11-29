// Opening doors and claiming prizes. It's an advent calendar: nobody is told they've won until they open their door,
// and nothing is paid until they press Claim. The keeper writes each settled door's full result (winners and amounts)
// to RESULTS_DIR, a private folder; this module reads those, records opens and claims in CLAIMS_FILE, and pays a
// claim once. The keeper reads CLAIMS_FILE to publish only the winners who have opened or claimed.
//
// CLAIMS_FILE: { "door": { "<d>": { "<wallet>": { openedAt, pending, sent, claimedAt, lamports, signature } } }, "bonus": {…} }
//   `pending` is set while a payment is in flight and `sent` { signature, lastValidBlockHeight, at } as soon as it is
//   signed; a payment that went out but wasn't confirmed (RPC blip, crash) is settled from the chain by reconcile(), never resent.
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { doorTime } from "./doors.mjs";

export const KINDS = ["door", "bonus"];
/** Seconds after the door opens during which a prize can be claimed (the rule: 86400); none = forever. Past it the prize
 *  rolls into the last door's (Christmas Day's) pot: see outstanding() and availablePot(). */
export const CLAIM_DEADLINE_SECONDS = process.env.CLAIM_DEADLINE_SECONDS ? Number(process.env.CLAIM_DEADLINE_SECONDS) : null;

const short = (a) => (a && a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-3)}` : a);
const str = (v) => (typeof v === "bigint" ? v.toString() : v);

/**
 * The pot a door may promise: the wallet's balance less gas, less every unclaimed prize that can still be claimed
 * (`reserved`), less the prizes whose claim window has closed (`rolling`), which only the last door may draw.
 */
export function availablePot(balance, reserve, { reserved = 0n, rolling = 0n } = {}, { door, lastDoor } = {}) {
  const a = balance - reserve - reserved - (door === lastDoor ? 0n : rolling);
  return a > 0n ? a : 0n;
}

export function readResult(resultsDir, d) {
  try { return JSON.parse(readFileSync(join(resultsDir, `door-${d}.json`), "utf8")); } catch { return null; }
}

/** A pending mark this old with nothing signed yet is a crash before the send (signing is local and instant). */
export const STALE_PENDING_SECONDS = 600;

/**
 * @param pay async (kind, to, lamports, memo, onSigned) => { signature } — sends from the door or bonus wallet, calling
 *   onSigned(signature, lastValidBlockHeight) before the send; a send that went out unconfirmed throws with `.signature`.
 *   Absent = claims disabled.
 * @param status async (signature, lastValidBlockHeight) => "confirmed" | "failed" | "pending" — settles such a send.
 */
export function createClaims({ file, resultsDir, pay = null, status = null, now = () => Math.floor(Date.now() / 1000), log = () => {}, deadlineSeconds = CLAIM_DEADLINE_SECONDS } = {}) {
  let state = { door: {}, bonus: {} };
  try { state = { ...state, ...JSON.parse(readFileSync(file, "utf8")) }; } catch { /* nothing opened yet */ }
  const save = () => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, JSON.stringify(state)); renameSync(`${file}.tmp`, file); };
  const rec = (kind, d, wallet) => state[kind]?.[d]?.[wallet] ?? null;
  const put = (kind, d, wallet, patch) => { (state[kind][d] ??= {})[wallet] = { ...(rec(kind, d, wallet) ?? {}), ...patch }; save(); return rec(kind, d, wallet); };
  const result = (d) => readResult(resultsDir, d);
  const list = (res, kind) => (kind === "door" ? res?.winners : res?.bonus) ?? [];
  const inFlight = new Set(); // claims this process is sending right now
  const key = (kind, d, wallet) => `${kind}/${d}/${wallet}`;

  const api = {
    result,
    /** The wallet's view of door d (kind "door") or its Bonus Box ("bonus"): null until the door has settled. */
    open(kind, d, wallet) {
      const res = result(d);
      if (!res?.winners) return null;
      const win = list(res, kind).find((w) => w.account === wallet);
      const r = rec(kind, d, wallet);
      if (!r?.openedAt) put(kind, d, wallet, { openedAt: now() });
      const c = rec(kind, d, wallet);
      const claimBy = deadlineSeconds !== null ? doorTime(d) + deadlineSeconds : null;
      return { won: !!win, k: win?.k ?? null, lamports: str(win?.lamports ?? 0n), claimed: !!c?.signature, claimSignature: c?.signature ?? null, claimedAt: c?.claimedAt ?? null, claimBy, expired: !!win && !c?.signature && claimBy !== null && now() > claimBy };
    },
    /**
     * Settle a claim whose payment went out but wasn't confirmed (an RPC blip, or the server died mid-send): ask the
     * chain. Confirmed -> claimed with that signature; failed (errored, or its blockhash expired unseen) -> the mark is
     * cleared and the holder can claim again; pending -> left alone. A mark with nothing signed, older than
     * STALE_PENDING_SECONDS and not in flight here, is a crash before the send: cleared. Returns the record.
     */
    async reconcile(kind, d, wallet) {
      const r = rec(kind, d, wallet);
      if (!r?.pending || r.signature || inFlight.has(key(kind, d, wallet))) return r;
      if (!r.sent) { if (now() - r.pending > STALE_PENDING_SECONDS) { put(kind, d, wallet, { pending: null }); log(`claim(${kind} ${d}, ${short(wallet)}) stale mark cleared (nothing was signed)`); } return rec(kind, d, wallet); }
      if (!status) return r;
      let st = "pending"; try { st = await status(r.sent.signature, r.sent.lastValidBlockHeight ?? null); } catch { /* ask again next time */ }
      if (st === "confirmed") {
        const win = list(result(d), kind).find((w) => w.account === wallet);
        put(kind, d, wallet, { pending: null, sent: null, claimedAt: now(), lamports: str(win?.lamports ?? r.lamports ?? 0n), signature: r.sent.signature });
        log(`claim(${kind} ${d}, ${short(wallet)}, ${win?.lamports} lamports) -> ${r.sent.signature} (confirmed late)`);
      } else if (st === "failed") {
        put(kind, d, wallet, { pending: null, sent: null });
        log(`claim(${kind} ${d}, ${short(wallet)}) ${r.sent.signature} never landed; the holder can claim again`);
      }
      return rec(kind, d, wallet);
    },
    /**
     * Pay the wallet's prize for door d once. Returns [status, body] like a route. Race-safe: the record is marked
     * pending before the send and carries the signature from the moment it is signed, so a second click gets 409 and
     * never a second payment. A send that fails before going out clears the mark; one that went out unconfirmed is
     * answered 202 and settled by reconcile() from the chain, never resent.
     */
    async claim(kind, d, wallet) {
      const res = result(d);
      if (!res?.winners) return [409, { ok: false, error: "the door hasn't opened yet", opensAt: doorTime(d) }];
      const win = list(res, kind).find((w) => w.account === wallet);
      if (!win) return [403, { ok: false, error: kind === "door" ? "this wallet didn't win this door" : "this wallet didn't win this Bonus Box" }];
      await this.reconcile(kind, d, wallet);
      const r = rec(kind, d, wallet); // read after the await: another click may have marked it meanwhile
      if (r?.signature) return [409, { claimed: true, signature: r.signature, lamports: str(r.lamports) }];
      if (r?.pending) return [409, { claimed: false, ok: false, error: "a claim is already on its way", pending: true, signature: r.sent?.signature ?? null }];
      if (deadlineSeconds !== null && now() > doorTime(d) + deadlineSeconds) return [410, { ok: false, error: "the claim window for this door has closed", closedAt: doorTime(d) + deadlineSeconds }];
      if (!pay) return [503, { ok: false, error: "claims aren't enabled on this server" }];
      const k = key(kind, d, wallet); inFlight.add(k);
      put(kind, d, wallet, { pending: now(), sent: null, openedAt: r?.openedAt ?? now() });
      try {
        const sent = await pay(kind, wallet, BigInt(win.lamports), win.memo, (signature, lastValidBlockHeight) => { put(kind, d, wallet, { sent: { signature, lastValidBlockHeight: lastValidBlockHeight ?? null, at: now() } }); });
        put(kind, d, wallet, { pending: null, sent: null, claimedAt: now(), lamports: str(win.lamports), signature: sent.signature });
        log(`claim(${kind} ${d}, ${short(wallet)}, ${win.lamports} lamports) -> ${sent.signature}`);
        return [200, { ok: true, claimed: true, lamports: str(win.lamports), signature: sent.signature }];
      } catch (e) {
        if (e.signature) { // it went out and may still land: keep the mark, settle it from the chain, never resend
          put(kind, d, wallet, { sent: { ...(rec(kind, d, wallet)?.sent ?? {}), signature: e.signature, lastValidBlockHeight: e.lastValidBlockHeight ?? null, at: now() } });
          log(`claim(${kind} ${d}, ${short(wallet)}, ${win.lamports} lamports) SENT ${e.signature} unconfirmed: ${e.message}`);
          return [202, { ok: true, claimed: false, pending: true, signature: e.signature, error: "payment sent, waiting for confirmation; open the door again in a minute" }];
        }
        put(kind, d, wallet, { pending: null, sent: null });
        log(`claim(${kind} ${d}, ${short(wallet)}, ${win.lamports} lamports) FAILED ${e.message}`);
        return [502, { ok: false, error: `payment failed: ${e.message}` }];
      } finally { inFlight.delete(k); }
    },
    /**
     * Unclaimed prize money across every settled door, in lamports: `reserved` can still be claimed (the wallet must
     * keep it), `rolling` is past its claim window (it goes to the last door's pot). Without a deadline nothing rolls.
     */
    outstanding(kind, t = now()) {
      let reserved = 0n, rolling = 0n;
      let files = []; try { files = readdirSync(resultsDir); } catch { /* nothing settled */ }
      for (const f of files) {
        const m = /^door-(-?\d+)\.json$/.exec(f); if (!m) continue;
        const d = Number(m[1]);
        for (const w of list(result(d), kind)) {
          if (rec(kind, d, w.account)?.signature) continue;
          if (deadlineSeconds !== null && t > doorTime(d) + deadlineSeconds) rolling += BigInt(w.lamports); else reserved += BigInt(w.lamports);
        }
      }
      return { reserved, rolling };
    },
    /** What may be shown publicly for door d: counts and totals, and only the winners who have opened or claimed. */
    publicView(kind, d, res = result(d)) {
      const all = list(res, kind);
      const recs = state[kind]?.[d] ?? {};
      const revealed = all.filter((w) => recs[w.account]?.openedAt || recs[w.account]?.signature).map((w) => ({ k: w.k, account: w.account, lamports: str(w.lamports), opened: true, claimed: !!recs[w.account]?.signature, claimSignature: recs[w.account]?.signature ?? null }));
      const claimed = all.filter((w) => recs[w.account]?.signature);
      return {
        winnerCount: all.length, totalLamports: all.reduce((a, w) => a + BigInt(w.lamports), 0n).toString(),
        openedCount: all.filter((w) => recs[w.account]?.openedAt).length, claimedCount: claimed.length, claimedLamports: claimed.reduce((a, w) => a + BigInt(w.lamports), 0n).toString(),
        unclaimedLamports: all.filter((w) => !recs[w.account]?.signature).reduce((a, w) => a + BigInt(w.lamports), 0n).toString(),
        winners: revealed,
      };
    },
    /** The published shape of a winner list: every prize, but a name only once its holder has opened or claimed. */
    scrub(kind, d, winners) {
      const recs = state[kind]?.[d] ?? {};
      return (winners ?? []).map((w) => { const r = recs[w.account]; const shown = r?.openedAt || r?.signature; return { k: w.k, lamports: str(w.lamports), ...(shown ? { account: w.account, claimed: !!r?.signature, claimSignature: r?.signature ?? null } : {}) }; });
    },
    setPay(fn) { pay = fn; },
    reload() { try { state = { door: {}, bonus: {}, ...JSON.parse(readFileSync(file, "utf8")) }; } catch { /* keep */ } },
    get state() { return state; },
  };
  return api;
}
