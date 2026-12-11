// Two-tier rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev dataset taught me (offline sweep over the kit's 24h of real
// chain data, with exact fill math and the 2-slot latency modelled):
// - Buying fresh launches loses money: the launch spike is already over by the
//   time a buy fills, and most coins bleed from there.
// - Two pockets stay near breakeven or better, both bought only while the
//   price is rising and several distinct wallets are buying:
//   * Tier A — mature curves holding >= 40 SOL of real reserves: about 40% of
//     them complete, and a 15% take-profit with a short 300-slot hold catches
//     the completion run-up. Bought at the size cap (0.5 SOL), it is solidly
//     positive on dev (+0.39 SOL over 24h) and scales with stake up to the cap.
//   * Tier B — younger curves at 10-20 SOL with at least 8 distinct buyers in
//     the last 15 trades and the price up >= 5% over that tape: near breakeven
//     on dev, but it trades hundreds of coins, which is what clears the
//     competition's minimum bar (a >= 0.01 SOL round trip on >= 20 coins).
//     It is capped at 25 entries per run at the minimum 0.01 SOL size, so it
//     can only fill the bar, never eat tier A's profit.
// - Exits are deliberately simple and latency-robust: a fixed 15% take-profit
//   (it triggers on the way up, so the 2-slot fill delay costs little), an
//   immediate exit when the creator sells, and a short max hold. A trailing
//   stop looked good with instant fills but lost money once the 2-slot delay
//   was modelled, so this bot does not use one.
//
// Deterministic by construction: every decision is a pure function of the
// batches the harness sends (hello, batch, orders, slot). No clock, no
// randomness, no I/O, no environment reads. Iteration is over insertion-ordered
// maps fed by the batch stream, so two runs produce byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters

/** Tier A stake: mature curves (>= 40 SOL real reserves). The 1%-of-real-reserve
 * size cap binds first (0.4 SOL at 40 SOL), so this is effectively "as much as the cap allows". */
const STAKE_A_LAMPORTS = LAMPORTS_PER_SOL / 2n; // 0.50 SOL
/** Tier B stake: younger curves (10-20 SOL real reserves), minimum size. */
const STAKE_B_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
/** Smallest buy worth paying the transaction fee for (also the round-trip bar's floor). */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
/** Tier A needs at least this much real SOL; tier B lives in [MIN_REAL_B, MAX_REAL_B). */
const MIN_REAL_A_LAMPORTS = 40n * LAMPORTS_PER_SOL;
const MIN_REAL_B_LAMPORTS = 10n * LAMPORTS_PER_SOL;
const MAX_REAL_B_LAMPORTS = 20n * LAMPORTS_PER_SOL;
/** Distinct non-creator buyers in the last few trades. */
const MIN_BUYERS_A = 3;
const MIN_BUYERS_B = 8;
/** Trades kept per coin for the flow tape. */
const TAPE_LEN = 15;
/** Tier B needs the price up at least this much over the tape (fraction, in bps). */
const MIN_MOM_B_BPS = 500; // 5%
/** Oldest age (slots since CreateEvent) at which a first buy may still be decided. */
const MAX_AGE_SLOTS = 3000;
/** Take-profit: sell once the position is worth cost * (1 + TAKE_PROFIT). */
const TAKE_PROFIT_BPS = 1500; // 15%
/** Exit after holding this many slots regardless. */
const MAX_HOLD_A_SLOTS = 300;
const MAX_HOLD_B_SLOTS = 450;
/** Slippage tolerance on every order: wide open, the take-profit decides the exit, not the fill. */
const SLIPPAGE_BPS = 10_000;

/** Curve fee fallbacks from hello: protocol 95 bps + creator 30 bps. */
const PROTOCOL_BPS = 95n;
const CREATOR_BPS = 30n;
const BPS = 10_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
/** Fee on a curve amount, ceil(amount * bps / 10000). */
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

/** Net SOL a sale of `tokens` would return at the curve's current reserves, after curve fees and the tx fee. */
function markValue(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const proceeds = q - feeOf(q, PROTOCOL_BPS) - feeOf(q, CREATOR_BPS);
  return proceeds - txFee;
}

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

type Tier = 'A' | 'B';

interface Coin {
  mint: Pubkey;
  createdSlot: number;
  creator: Pubkey;
  /** Last TAPE_LEN trades, oldest first. */
  tape: TapeTrade[];
  /** The creator has sold at least once. */
  devSold: boolean;
  /** True once a buy has been decided for this coin in the tier. */
  enteredA: boolean;
  enteredB: boolean;
  /** Which tier the open position belongs to (null when flat). */
  tier: Tier | null;
  /** Slot the open position's buy filled at. */
  fillSlot: number;
  /** Price (virtual quote per virtual token) after each batch the coin traded in, oldest first. */
  prices: number[];
}

const coins = new Map<Pubkey, Coin>();
/** Mints with a sell already in flight: never send a second sell for the same position. */
const selling = new Set<Pubkey>();
/**
 * Tier B entries are capped at 25 per run: tier B only exists to fill the
 * competition's minimum bar (a >= 0.01 SOL round trip on >= 20 coins) at
 * minimum size, since on its own it loses a little per coin. Tier A carries
 * the profit; tier B must not be allowed to eat it.
 */
const MAX_TIER_B_ENTRIES = 25;
let tierBEntries = 0;

function coinFor(mint: Pubkey, batch: Batch): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { mint, createdSlot: batch.slot, creator: '', tape: [], devSold: false, enteredA: false, enteredB: false, tier: null, fillSlot: -1, prices: [] };
    coins.set(mint, c);
  }
  return c;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;

    // Fold this batch's fills in first: a buy that landed opens a position,
    // a sell that landed closes one.
    for (const f of batch.fills) {
      const c = coins.get(f.mint);
      if (c === undefined) continue;
      if (f.side === 'buy' && f.status === 'filled') {
        c.fillSlot = f.slot;
      }
      if (f.side === 'buy' && f.status !== 'filled') {
        // A buy that never landed frees the coin for a later try in the same tier.
        if (c.tier === 'A') c.enteredA = false;
        if (c.tier === 'B') {
          c.enteredB = false;
          tierBEntries -= 1;
        }
        c.tier = null;
      }
      if (f.side === 'sell') {
        selling.delete(f.mint);
        if (f.status === 'filled') {
          c.tier = null;
          c.fillSlot = -1;
        }
      }
    }

    // Fold this batch's events into the per-coin tapes.
    for (const e of batch.events) {
      const c = coinFor(e.mint, batch);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        c.tape.push({ slot: e.slot, isBuy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
        if (c.tape.length > TAPE_LEN) c.tape.shift();
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        const curve = state.curves.get(e.mint);
        if (curve !== undefined && curve.virtual_token_reserves > 0n) {
          c.prices.push(Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves));
          if (c.prices.length > TAPE_LEN) c.prices.shift();
        }
      }
    }

    // ---- exits: take-profit, creator sell, max hold. Exits go out before entries.
    // Cash reserved for the sells' tx fees is taken out of `free` up front.
    let free = state.freeCashLamports();
    for (const [mint, held] of state.positions) {
      if (selling.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete) continue;
      const cost = held.cost_lamports + txFee;
      const value = markValue(held.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves, txFee);
      const takeProfit = value >= (cost * (BPS + BigInt(TAKE_PROFIT_BPS))) / BPS;
      const maxHold = c.tier === 'A' ? MAX_HOLD_A_SLOTS : MAX_HOLD_B_SLOTS;
      const heldTooLong = c.fillSlot >= 0 && batch.slot - c.fillSlot > maxHold;
      if (c.devSold || takeProfit || heldTooLong) {
        if (orders.length >= caps.max_orders_per_batch) break;
        orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: SLIPPAGE_BPS });
        selling.add(mint);
        free -= txFee;
      }
    }

    // ---- entries: tier A first (it carries the profit), then tier B (it carries the coin count).
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const tier of ['A', 'B'] as const) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
        if (e.event !== 'TradeEvent') continue;
        const c = coins.get(e.mint);
        const curve = state.curves.get(e.mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (state.positions.has(e.mint) || selling.has(e.mint)) continue;
        if (c.enteredA || c.enteredB) continue; // one entry per coin, in either tier
        if (c.devSold) continue; // never buy a coin whose creator already sold
        if (tier === 'B' && tierBEntries >= MAX_TIER_B_ENTRIES) continue;
        const age = batch.slot - c.createdSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) continue;
        const rq = curve.real_quote_reserves;
        const stake = tier === 'A' ? STAKE_A_LAMPORTS : STAKE_B_LAMPORTS;
        const minBuyers = tier === 'A' ? MIN_BUYERS_A : MIN_BUYERS_B;
        if (tier === 'A') {
          if (rq < MIN_REAL_A_LAMPORTS) continue;
        } else {
          if (rq < MIN_REAL_B_LAMPORTS || rq >= MAX_REAL_B_LAMPORTS) continue;
        }
        // Flow tape: distinct non-creator buyers, net SOL in, price not falling.
        const buyers = new Set<Pubkey>();
        let net = 0n;
        for (const t of c.tape) {
          if (t.user === c.creator) continue;
          if (t.isBuy) {
            buyers.add(t.user);
            net += t.sol;
          } else {
            net -= t.sol;
          }
        }
        if (buyers.size < minBuyers) continue;
        if (net < 0n) continue;
        if (tier === 'A') {
          // Price now at or above the price 15 trades ago (no falling knife).
          if (c.prices.length >= 2 && c.prices[c.prices.length - 1]! < c.prices[0]!) continue;
        } else {
          // Tier B needs a real run over the tape: up at least 5%.
          if (c.prices.length < 2) continue;
          const first = c.prices[0]!;
          const last = c.prices[c.prices.length - 1]!;
          if (last * 10_000 < first * (10_000 + MIN_MOM_B_BPS)) continue;
        }
        const cap = state.maxBuyLamports(e.mint);
        const amount = cap < stake ? cap : stake;
        if (amount < MIN_BUY_LAMPORTS) continue;
        if (free < amount + txFee) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        free -= amount + txFee;
        slots -= 1;
        if (tier === 'A') {
          c.enteredA = true;
          c.tier = 'A';
        } else {
          c.enteredB = true;
          c.tier = 'B';
          tierBEntries += 1;
        }
      }
    }
    return orders;
  },
});
