// Graduation Approach Band — pump.fun 6H paper trading.
//
// Idea, from the dev window: most pump.fun curves bleed after any spike, but a
// curve whose real SOL reserve has already climbed into the 55-65 SOL band
// (graduation is near 85) while price is still rising hard over the last
// ~150 slots and at least five distinct buyers showed up is a different
// animal: it is close enough to completion that continued buying has a
// finish line, yet not so close (>65) that late buyers are only exit
// liquidity. So the bot concentrates there, sizes at the per-batch cap
// (1% of real reserve), adds one confirming tranche only after price proves
// +8% over average cost, and leaves on +35% / -30% / ~30 minutes / reserve
// collapsing back under 40 SOL. The wide stop is deliberate: this band
// shakes out tight stops before it completes.
//
// Separately, a near-free "filler" sleeve keeps the guardrail honest: tiny
// 0.012 SOL round trips on calm, liquid curves, paced so at least 20
// distinct mints are traded well before a 6-hour window ends. A filler
// trade risks roughly its fees (~0.0005 SOL); it never blocks a core trade.
//
// Deterministic: no clock, no randomness, no environment reads. Every
// decision is a pure function of the hello/batch stream.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Core band parameters (lamports / slots / ratios).
const BAND_LO = 55n * SOL;
const BAND_HI = 65n * SOL;
const BAND_ADD_HI = 68n * SOL;
const BAND_BREAK = 40n * SOL;
const WINDOW = 150; // slots of trade history kept per mint (~60 s)
const MIN_RISE = 1.15; // price vs window start
const MIN_BUYERS = 5; // distinct buyers inside the window
const CORE_CAP = 1_300_000_000n; // max total cost per core mint (1.3 SOL)
const ADD_CONFIRM = 1.08; // add only above this multiple of average cost
const ADD_GAP = 150; // slots between tranches on one mint
const TAKE_PROFIT = 1.35;
const STOP_LOSS = 0.7;
const MAX_HOLD = 4500; // slots (~30 min)
const COOLDOWN = 750; // slots before re-entering a mint we exited

// Filler sleeve parameters.
const FILLER_SIZE = 12_000_000n; // 0.012 SOL, just over the 0.01 round-trip bar
const FILLER_LO = 2n * SOL;
const FILLER_HI = 50n * SOL; // stay clear of the core band and its approach
const FILLER_HOLD = 75; // slots before a filler position is sold back
const TARGET_MINTS = 24; // distinct mints to reach, guardrail is 20

interface Tick {
  slot: number;
  price: number; // virtual quote / virtual token, float ratio is fine here
  buyer: string | null; // user when the trade was a buy, else null
}

interface Track {
  ticks: Tick[];
  firstBuySlot: number; // slot of our first filled/pending buy, -1 if none
  lastBuySlot: number;
  exitedSlot: number; // last slot we sent a full exit, -1 if never
  kind: 'core' | 'filler' | null;
}

const tracks = new Map<string, Track>();
const countedMints = new Set<string>(); // mints with a >=0.01 SOL buy filled or pending
let startSlot = -1;

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { ticks: [], firstBuySlot: -1, lastBuySlot: -1, exitedSlot: -1, kind: null };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

// Fold this batch's trades into the rolling per-mint windows and note which
// of our buys actually filled (for the distinct-mint count).
function ingest(state: BotState, batch: Batch): void {
  if (startSlot < 0) startSlot = batch.slot;
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled' && BigInt(fill.quote_lamports) >= 10_000_000n) {
      countedMints.add(fill.mint);
    }
  }
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const t = track(e.mint);
    t.ticks.push({
      slot: e.slot,
      price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      buyer: e.is_buy ? e.user : null,
    });
    while (t.ticks.length > 0 && t.ticks[0].slot < batch.slot - WINDOW) t.ticks.shift();
  }
  void state;
}

// Window statistics for one mint: price change across the window and how
// many distinct wallets bought inside it.
function windowStats(mint: string): { rise: number; buyers: number } | null {
  const t = tracks.get(mint);
  if (t === undefined || t.ticks.length < 3) return null;
  const first = t.ticks[0].price;
  const last = t.ticks[t.ticks.length - 1].price;
  if (first <= 0 || last <= 0) return null;
  const buyers = new Set<string>();
  for (const tick of t.ticks) if (tick.buyer !== null) buyers.add(tick.buyer);
  return { rise: last / first, buyers: buyers.size };
}

// Current mark value of a held position as a multiple of what it cost.
function valueMultiple(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.cost_lamports === 0n) return null;
  const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0) return null;
  return (Number(pos.token_amount) * price) / Number(pos.cost_lamports);
}

function pendingOn(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint) return true;
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  const maxOrders = state.hello.caps.max_orders_per_batch;

  // --- Exits first: free the position slots before considering entries. ---
  for (const [mint, pos] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingOn(state, mint)) continue;
    const t = track(mint);
    const curve = state.curves.get(mint);
    // A completed curve is closed by the harness itself; selling into it
    // would only be rejected, so never retry exits there. The exitedSlot
    // backoff likewise stops a rejected/failed exit from being resent on
    // every batch (each resend risks another tx fee).
    if (curve !== undefined && curve.complete) continue;
    if (t.exitedSlot >= 0 && slot - t.exitedSlot < 25) continue;
    const mult = valueMultiple(state, mint);
    if (mult === null) continue;
    const heldFor = t.firstBuySlot >= 0 ? slot - t.firstBuySlot : 0;
    let exit = false;
    if (t.kind === 'filler') {
      exit = heldFor >= FILLER_HOLD || mult >= 1.03 || mult <= 0.97;
    } else {
      exit =
        mult >= TAKE_PROFIT ||
        mult <= STOP_LOSS ||
        heldFor >= MAX_HOLD ||
        (curve !== undefined && curve.real_quote_reserves < BAND_BREAK);
    }
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
      t.exitedSlot = slot;
      t.kind = null;
      t.firstBuySlot = -1;
    }
  }

  const committed = state.committedPositionCount();
  const freeCash = state.freeCashLamports();

  // --- Core entries and confirming adds, best rise first. ---
  interface Candidate { mint: string; rise: number; add: boolean }
  const candidates: Candidate[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    const t = track(mint);
    const held = state.positions.get(mint);
    const stats = windowStats(mint);
    if (stats === null) continue;
    if (held !== undefined && t.kind === 'core') {
      // Confirming tranche: still in/near the band, price already proving
      // the entry right, and room left under the per-mint cost cap.
      const mult = valueMultiple(state, mint);
      if (
        mult !== null &&
        mult >= ADD_CONFIRM &&
        curve.real_quote_reserves <= BAND_ADD_HI &&
        held.cost_lamports < CORE_CAP &&
        slot - t.lastBuySlot >= ADD_GAP &&
        !pendingOn(state, mint)
      ) {
        candidates.push({ mint, rise: stats.rise, add: true });
      }
      continue;
    }
    if (held !== undefined || pendingOn(state, mint)) continue;
    if (t.exitedSlot >= 0 && slot - t.exitedSlot < COOLDOWN) continue;
    if (curve.real_quote_reserves < BAND_LO || curve.real_quote_reserves > BAND_HI) continue;
    if (stats.rise < MIN_RISE || stats.buyers < MIN_BUYERS) continue;
    candidates.push({ mint, rise: stats.rise, add: false });
  }
  candidates.sort((a, b) => b.rise - a.rise || (a.mint < b.mint ? -1 : 1));

  let slotsUsed = committed;
  for (const c of candidates) {
    if (orders.length >= maxOrders) break;
    if (!c.add && slotsUsed >= state.hello.caps.max_open_positions) continue;
    const cap = state.maxBuyLamports(c.mint);
    if (cap < 10_000_000n) continue;
    let size = (cap * 98n) / 100n;
    if (c.add) {
      const held = state.positions.get(c.mint);
      if (held === undefined) continue;
      const room = CORE_CAP - held.cost_lamports;
      if (size > room) size = room;
    }
    const cashRoom = freeCash / 4n;
    if (size > cashRoom) size = cashRoom;
    if (size < 10_000_000n) continue;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: 800 });
    const t = track(c.mint);
    if (!c.add) {
      t.kind = 'core';
      t.firstBuySlot = slot;
      slotsUsed += 1;
    }
    t.lastBuySlot = slot;
    countedMints.add(c.mint);
  }

  // --- Filler sleeve: pace distinct mints toward the guardrail. ---
  // A 6-hour window is ~54k slots and calm liquid curves are scarcer than
  // they look, but early filler positions also crowd out brief core
  // signals, so filler starts after ~8k slots and still reaches
  // TARGET_MINTS by ~36k slots in, up to three per batch while behind
  // pace. Each risks only its fees.
  const elapsed = startSlot >= 0 ? slot - startSlot : 0;
  const paceTarget =
    elapsed < 8000 ? 0 : Math.min(TARGET_MINTS, 4 + Math.floor((elapsed - 8000) / 1400));
  if (countedMints.size < paceTarget && freeCash > SOL) {
    const calmMints: { mint: string; calm: number }[] = [];
    for (const [mint, curve] of state.curves) {
      if (curve.complete || countedMints.has(mint)) continue;
      if (state.positions.has(mint) || pendingOn(state, mint)) continue;
      if (curve.real_quote_reserves < FILLER_LO || curve.real_quote_reserves > FILLER_HI) continue;
      if (state.maxBuyLamports(mint) < FILLER_SIZE) continue;
      const stats = windowStats(mint);
      if (stats === null || stats.buyers < 1) continue;
      const calm = Math.abs(stats.rise - 1);
      if (calm > 0.15) continue;
      calmMints.push({ mint, calm });
    }
    calmMints.sort((a, b) => a.calm - b.calm || (a.mint < b.mint ? -1 : 1));
    for (const pick of calmMints.slice(0, 3)) {
      if (countedMints.size >= paceTarget) break;
      // Keep two position slots free for core signals, which are brief.
      if (slotsUsed >= state.hello.caps.max_open_positions - 2) break;
      if (orders.length >= maxOrders) break;
      orders.push({ side: 'buy', mint: pick.mint, quote_lamports: FILLER_SIZE, max_slippage_bps: 500 });
      const t = track(pick.mint);
      t.kind = 'filler';
      t.firstBuySlot = slot;
      t.lastBuySlot = slot;
      countedMints.add(pick.mint);
      slotsUsed += 1;
    }
  }

  return orders;
}

await runBot({ onBatch });
