// Meteora Dynamic Bonding Curve (DBC) fees. The coin lives on a DBC pool whose config names the treasury as the
// partner (feeClaimer): 5% of every trade is taken in SOL (collectFeeMode quote), Meteora keeps 20% of that, the
// rest sits in the pool as partnerQuoteFee until claimed. At the migration threshold Meteora's migrator moves the
// pool to DAMM v2 (migrationFeeOption 6: a 5% pool, fees in SOL); 100% of the LP goes to the partner, permanently
// locked, and that locked position keeps earning the DAMM v2 trading fee, claimable with claimPositionFee. Both are
// claimed here into the treasury. The SDKs are CommonJS, loaded with createRequire.
import { createRequire } from "node:module";
import { PublicKey } from "@solana/web3.js";
import { withRpc, sendTransaction, balanceOf } from "./solana.mjs";

const require = createRequire(import.meta.url);
const dbc = require("@meteora-ag/dynamic-bonding-curve-sdk");
const cp = require("@meteora-ag/cp-amm-sdk");
const BN = require("bn.js");
const { NATIVE_MINT } = require("@solana/spl-token");

export { dbc, cp, BN, NATIVE_MINT };
export const DBC_PROGRAM = dbc.DYNAMIC_BONDING_CURVE_PROGRAM_ID.toBase58();
export const DAMM_V2_PROGRAM = dbc.DAMM_V2_PROGRAM_ID.toBase58();
/** The PDAs that own the coin's token vaults on the curve and in the graduated pool: the market's stock, never holders. */
export const DBC_POOL_AUTHORITY = dbc.deriveDbcPoolAuthority().toBase58();
export const DAMM_V2_POOL_AUTHORITY = cp.derivePoolAuthority().toBase58();
export const LAUNCH_EXCLUSIONS = [DBC_POOL_AUTHORITY, DAMM_V2_POOL_AUTHORITY];
const U64_MAX = new BN("18446744073709551615");

/**
 * Fish's config (passed a mainnet simulation of createConfig2 on 29 Nov): a flat 5% fee in SOL from the first trade,
 * no dynamic fee, creator share 0 so the partner (treasury) takes the whole 80% Meteora leaves; graduation to a
 * DAMM v2 pool with the same 5% fee in SOL, the LP 100% the partner's and permanently locked; 1B supply, 6 decimals,
 * immutable metadata, nothing vested, no leftover. The threshold and the share of supply that migrates are ours
 * to pick (pump.fun's are ~85 SOL and ~20%).
 */
export function configParameters({ migrationQuoteThreshold = 85, percentageSupplyOnMigration = 20, totalTokenSupply = 1_000_000_000 } = {}) {
  return dbc.buildCurve({
    token: { tokenType: dbc.TokenType.SPLToken, tokenBaseDecimal: dbc.TokenDecimal.SIX, tokenQuoteDecimal: 9, tokenAuthorityOption: 1 /* Immutable */, totalTokenSupply, leftover: 0 },
    fee: { baseFeeParams: { baseFeeMode: dbc.BaseFeeMode.FeeSchedulerLinear, feeSchedulerParam: { startingFeeBps: 500, endingFeeBps: 500, numberOfPeriod: 0, totalDuration: 0 } }, dynamicFeeEnabled: false, collectFeeMode: 0 /* quote token */, creatorTradingFeePercentage: 0, poolCreationFee: 0, enableFirstSwapWithMinFee: false },
    migration: { migrationOption: dbc.MigrationOption.MET_DAMM_V2, migrationFeeOption: dbc.MigrationFeeOption.Customizable, migrationFee: { feePercentage: 0, creatorFeePercentage: 0 }, migratedPoolFee: { collectFeeMode: dbc.MigratedCollectFeeMode.QuoteToken, dynamicFee: 0, poolFeeBps: 500 } },
    liquidityDistribution: { partnerLiquidityPercentage: 0, partnerPermanentLockedLiquidityPercentage: 100, creatorLiquidityPercentage: 0, creatorPermanentLockedLiquidityPercentage: 0 },
    lockedVesting: { totalLockedVestingAmount: 0, numberOfVestingPeriod: 0, cliffUnlockAmount: 0, totalVestingDuration: 0, cliffDurationFromMigrationTime: 0 },
    activationType: dbc.ActivationType.Timestamp,
    percentageSupplyOnMigration, migrationQuoteThreshold,
  });
}

const client = (c) => new dbc.DynamicBondingCurveClient(c, "confirmed");
const unwrap = (v) => v?.poolState ?? v; // getPool returns { poolState }, program accounts the state itself

/** The coin's DBC pool: derived from METEORA_CONFIG when set, else found by base mint. { pool, state } */
export async function findPool(conns, mint, config = process.env.METEORA_CONFIG) {
  const mintPk = new PublicKey(mint);
  return withRpc(conns, async (c) => {
    const cl = client(c);
    if (config) {
      const pool = dbc.deriveDbcPoolAddress(NATIVE_MINT, mintPk, new PublicKey(config));
      const st = await cl.state.getPool(pool);
      if (!st) throw new Error(`no DBC pool for ${mint} under config ${config}`);
      return { pool, state: unwrap(st) };
    }
    const r = await cl.state.getPoolByBaseMint(mintPk);
    if (!r) throw new Error(`no DBC pool for mint ${mint}`);
    return { pool: r.publicKey, state: unwrap(r.account) };
  });
}

/** The partner's (locked) DAMM v2 positions on the graduated pool, with the SOL fee each has waiting. */
export async function dammPositions(conns, owner, mint) {
  const mintPk = new PublicKey(mint);
  return withRpc(conns, async (c) => {
    const amm = new cp.CpAmm(c);
    const positions = await amm.getPositionsByUserAndTokenMint(new PublicKey(owner), mintPk);
    const out = [];
    for (const p of positions) {
      const poolState = await amm.fetchPoolState(p.pool);
      const quoteIsA = poolState.tokenAMint.equals(NATIVE_MINT);
      const pending = cp.getUnClaimLpFee ? cp.getUnClaimLpFee(poolState, p.positionState) : null;
      const sol = pending ? BigInt((quoteIsA ? pending.feeTokenA : pending.feeTokenB).toString()) : BigInt((quoteIsA ? p.positionState.feeAPending : p.positionState.feeBPending).toString());
      out.push({ pool: p.pool, position: p.position, positionNftAccount: p.positionNftAccount, positionState: p.positionState, poolState, quoteIsA, lamports: sol });
    }
    return out;
  });
}

/** Everything claimable for `treasury` on `mint`, in lamports: curve (partnerQuoteFee) plus each DAMM v2 position. */
export async function feeStatus(conns, treasury, mint) {
  const { pool, state } = await findPool(conns, mint);
  const curve = BigInt(state.partnerQuoteFee.toString());
  const migrated = Number(state.isMigrated) !== 0;
  const positions = migrated ? await dammPositions(conns, treasury, mint) : [];
  const damm = positions.reduce((a, p) => a + p.lamports, 0n);
  return { pool, state, curve, migrated, positions, damm, total: curve + damm };
}

/**
 * Claim the curve's partner fee and every DAMM v2 position's fee into the treasury when together they reach
 * `minLamports`. Returns { lamports, signature, signatures } or null when there was nothing worth claiming.
 * `lamports` is the treasury's actual gain (so after transaction fees). The program wants the claimer's token account
 * for the coin even though no coin is taken (maxBaseAmount 0), so the very first claim also pays that account's rent
 * once (~0.002 SOL); it then reports the fee claimed rather than a negative gain.
 */
export async function claimCreatorFees(conns, treasuryKeypair, mint, minLamports = 50_000_000n) {
  const treasury = treasuryKeypair.publicKey;
  const s = await feeStatus(conns, treasury, mint);
  if (s.total < minLamports) return null;
  const before = await balanceOf(conns, treasury);
  const signatures = [];
  if (s.curve > 0n) {
    const tx = await withRpc(conns, (c) => client(c).partner.claimPartnerTradingFee({ pool: s.pool, feeClaimer: treasury, payer: treasury, maxBaseAmount: new BN(0), maxQuoteAmount: U64_MAX }));
    signatures.push((await sendTransaction(conns, tx, [treasuryKeypair])).signature);
  }
  for (const p of s.positions) {
    if (p.lamports <= 0n) continue;
    const tx = await withRpc(conns, (c) => new cp.CpAmm(c).claimPositionFee({
      owner: treasury, position: p.position, pool: p.pool, positionNftAccount: p.positionNftAccount,
      tokenAMint: p.poolState.tokenAMint, tokenBMint: p.poolState.tokenBMint, tokenAVault: p.poolState.tokenAVault, tokenBVault: p.poolState.tokenBVault,
      tokenAProgram: cp.getTokenProgram(p.poolState.tokenAFlag), tokenBProgram: cp.getTokenProgram(p.poolState.tokenBFlag),
    }));
    signatures.push((await sendTransaction(conns, tx, [treasuryKeypair])).signature);
  }
  if (!signatures.length) return null;
  const after = await balanceOf(conns, treasury);
  return { lamports: after > before ? after - before : s.total, signature: signatures[signatures.length - 1], signatures, curve: s.curve, damm: s.damm };
}
