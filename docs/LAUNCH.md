# Launch day (JJ)

Everything here is run by JJ; the keeper never creates the coin or moves money on its own except claims, splits and
payouts from the hot wallets.

## Before
1. **Wallets.** `keys/treasury.json` is the Meteora **partner** (the config's `feeClaimer`): the config and the coin are
   created by it (`scripts/meteora.mjs`), so every fee goes to it. Fund it with ~0.15 SOL (config + coin + pool rent
   ~0.05, its token account for the coin ~0.002 on the first claim, the rest gas). `door.json` and `bonus.json` pay the claims (from the API process, which needs both keys) and
   need ~0.05 SOL each for gas; the keeper's `RESERVE_SOL` keeps that back. `XMAS_WALLET` and `TEAM_WALLET` are cold
   addresses of your choice.
2. **Hetzner.** `deploy/README.md`. Keys copied by hand, `.env` filled, services enabled but the keeper waits: it
   refuses to start without `MINT`.
3. **Fish.** Site pointed at the API; the exclusion list agreed (team wallets); the coin's metadata JSON (name, symbol,
   description, image) hosted at a URL for `--uri`.

## Launch (from `keeper/`, with `KEYPAIR_FILE=../keys/treasury.json RPC_URL=<Helius mainnet url>`)
1. **Config** (once; reusable for any later coin):
   `node scripts/meteora.mjs config --threshold 85 --percent 20 --dry-run` to simulate, then without `--dry-run`.
   Prints `METEORA_CONFIG=…`. Fish's parameters are built in (`claim.mjs configParameters`): 5% fee in SOL, creator 0,
   DAMM v2 graduation with a 5% pool, LP 100% partner and locked. Threshold (SOL raised before graduation) and the share
   of supply that migrates are the two knobs; 85 / 20 copies pump.fun.
2. **Coin + pool:** `node scripts/meteora.mjs pool --config <METEORA_CONFIG> --name "ADVENT" --symbol ADVENT --uri <json url>`
   (`--dry-run` first). Prints `MINT=…` and the pool. The treasury never holds the coin: no opening buy from it (buy
   from another wallet if you want one).
3. Fill `.env`: `MINT`, `METEORA_CONFIG`, `EXCLUDE` = team wallets (the keeper adds the two Meteora vault authorities
   and its own five wallets itself; `node scripts/meteora.mjs exclude` prints them for Fish's list), `XMAS_WALLET`,
   `TEAM_WALLET`, the Helius `RPC_URL`/`HELIUS_API_KEY`.
4. `systemctl restart advent-keeper advent-api advent-poster`. Watch `journalctl -u advent-keeper -f` for the first
   `claim(` and `split(` lines (needs > CLAIM_MIN_SOL of fees first). `node scripts/meteora.mjs status --mint <MINT>`
   shows what is waiting at any time.
5. Post the CA from the X account; the poster's countdown posts start on the next tick (dry-run until the X keys
   are in `.env` and `DRY_RUN=0`). Buy link: Jupiter (`https://jup.ag/swap/SOL-<MINT>`) or Meteora's page for the pool.
6. **Graduation** happens by itself (Meteora's migrator, when the curve holds the threshold). The keeper notices
   (`isMigrated`) and claims the locked position's fees from then on; nothing to do.

## Door 1 (1 Dec, 17:50 snapshot, 18:00 open)
- 17:50: `commit(door 1, …)` in the log; `draws/door-1.json` published; the site shows "locked in".
- 18:00:05: `settle(door 1) -> winner k: … awaiting claim` lines, one per winner; nothing is sent. The poster posts
  "Door 1 is open: X SOL waiting for N winners" within a minute.
- Holders open their doors on the site; winners press Claim: `claim(door 1, 7xKq…3fP, 1234 lamports) -> <sig>` in
  the API's log (`journalctl -u advent-api -f`), and a claim card from the poster.
- `node keeper/src/verify-door.mjs 1` from anywhere with the env set: must end "Verified".

## If
- **drand late / RPC down:** the keeper retries every tick; an alert fires after `LATE_AFTER_SECONDS`. Nothing is
  lost: the round is fixed, the payout just lands late.
- **Keeper down across a door:** on restart it commits the missed door immediately to a round 11 minutes out and
  settles it; the site's countdown shows the new time.
- **A wrong list:** the window between commit and round is the time to stop a door. There is no on-chain cancel;
  the keeper simply doesn't settle and the pot stays in the door wallet for the next door. Say so publicly.
- **Unclaimed prizes** stay in the door/bonus wallets (`unclaimedLamports` in `GET /winners/:d`) and are claimable for
  24 h (`CLAIM_DEADLINE_SECONDS=86400`); the keeper never counts them in a later pot. After 24 h they roll into door
  25's pot (`rolling` in `GET /pot`).
- **Door 25 (25 Dec, 17:50 UTC):** the Christmas wallet must be in the door wallet before the snapshot. Either give the
  box `XMAS_KEYPAIR` (then it does it itself and logs `xmas(... lamports) -> door wallet`) or send it by hand; the keeper
  alerts from 24 h before if the wallet is still full and it has no key. Rehearsed on devnet with `node test/pour-devnet.mjs`
  (the wallet ends at exactly 0).
- **Doors 24 and 25:** their unclaimed prizes never roll (door 24's window closes after door 25's snapshot; door 25 has no
  successor). They stay in the door/bonus wallets; `GET /pot` shows them under `rolling` after 26/27 Dec 18:00. JJ decides
  what to do with them (nothing in the keeper moves them).
