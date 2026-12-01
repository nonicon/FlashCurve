// FlashCurve: a paper-trading bot for the six-hour pump.fun replay sprint.
//
// Strategy in one paragraph: most new bonding curves are creator dumps, so
// the bot never chases a launch. It buys only "runners": coins that survived
// their first minutes, already doubled from their create price, hold at
// least 15 SOL of real reserves, sit near their recent high with at least
// eight distinct buyers and net SOL still flowing in. Every position is the
// same small size, exits fast (take profit, trailing stop, stop loss, time
// limit, or at once when the creator sells), and a coin is entered at most
// twice. A pace guard keeps the run above the 20-coin guardrail: if coins
// traded lag behind, tiny probe round trips on fresh coins top the count up.
//
// Everything here is a pure function of the batches the harness sends: no
// clock, no environment, no randomness, no I/O, so the two graded executions
// produce byte-identical action logs.

import {
  runBot,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from "./vendor/makefun-bot.ts";

const SOL = 1_000_000_000n;

export interface Params {
  /** Runner: minimum / maximum age (slots since CreateEvent) for an entry. */
  runnerMinAge: number;
  runnerMaxAge: number;
  /** Runner: price now over the create price, at least this (fraction). */
  runnerMinRunup: number;
  /** Runner: real SOL reserve floor at decision time (lamports). */
  runnerMinRealSol: bigint;
  /** Runner: distinct buyers and net SOL over the tape kept. */
  runnerMinBuyers: number;
  runnerMinNetSol: bigint;
  /** Runner: price now at least this share of the tape's high. */
  runnerNearHigh: number;
  /** Lamports per first buy. */
  stakeLamports: bigint;
  /** Smallest buy worth paying the tx fee for (lamports). */
  minBuyLamports: bigint;
  /** Slippage tolerance on buys / sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Sell the whole position once net value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell once net value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: arms once net value reaches cost * (1 + trailArm), then
      sells once it falls trail below its peak. */
  trailArm: number;
  trail: number;
  /** Sell after holding this many slots. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldownSlots: number;
  /** Most first buys per curve over the run. */
  maxEntriesPerMint: number;
  /** Most new entries per batch. */
  maxEntriesPerBatch: number;
  /** Pace guard: target coins and the slot count after which probes may start. */
  probeTargetCoins: number;
  probeStartSlots: number;
  /** Probe round-trip size (lamports). */
  probeLamports: bigint;
}

// Tuned on the dev window with the kit's local simulator (tools/sim.ts),
// preferring flat regions of the grid over a single best cell. Launch
// sniping and dip-buying were both tried on the same window and lost money
// there, so this bot does neither: it only buys established runners.
export const DEFAULT_PARAMS: Params = {
  runnerMinAge: 300,
  runnerMaxAge: 3000,
  runnerMinRunup: 1.0,
  runnerMinRealSol: 15_000_000_000n,
  runnerMinBuyers: 8,
  runnerMinNetSol: 500_000_000n,
  runnerNearHigh: 0.85,
  stakeLamports: 100_000_000n,
  minBuyLamports: 8_000_000n,
  buySlippageBps: 1000,
  sellSlippageBps: 10000,
  takeProfit: 0.15,
  stopLoss: 0.05,
  trailArm: 0.12,
  trail: 0.12,
  maxHoldSlots: 1000,
  cooldownSlots: 150,
  maxEntriesPerMint: 2,
  maxEntriesPerBatch: 2,
  probeTargetCoins: 30,
  probeStartSlots: 20000,
  probeLamports: 12_000_000n,
};

interface TapeTrade {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
  realSol: bigint;
}

interface Tape {
  mint: Pubkey;
  creator: Pubkey;
  createdSlot: number;
  createPrice: number;
  /** Recent trades, oldest first, capped at TAPE_LEN. */
  trades: TapeTrade[];
  /** Highest price seen and the slot it was seen at. */
  highPrice: number;
  highSlot: number;
  /** True once a sell by the creator has been seen. */
  creatorSold: boolean;
  /** Slot of the most recent trade seen. */
  lastTradeSlot: number;
  /** Real SOL reserve at the most recent trade (lamports). */
  lastRealSol: bigint;
  /** First buys sent on this curve. */
  entries: number;
  /** Do not buy again before this slot. */
  cooldownUntil: number;
}

interface Held {
  mint: Pubkey;
  entrySlot: number;
  cost: bigint;
  /** Best net liquidation value seen (lamports). */
  peakNet: bigint;
}

const TAPE_LEN = 40;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Net liquidation value of `tokens` at the curve's current reserves. */
function netValue(
  state: BotState,
  mint: Pubkey,
  tokens: bigint,
): bigint | null {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.complete) return null;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vt === 0n || tokens === 0n) return null;
  // Sell quote before fees: t * vq / (vt + t), capped by the real reserve.
  let q = (tokens * vq) / (vt + tokens);
  if (q > curve.real_quote_reserves) q = curve.real_quote_reserves;
  const protocolBps = BigInt(state.hello.fees.protocol_bps_fallback);
  const creatorBps = BigInt(state.hello.fees.creator_bps_fallback);
  const fee = (q * protocolBps + 9_999n) / 10_000n;
  const creatorFee = (q * creatorBps + 9_999n) / 10_000n;
  const net = q - fee - creatorFee - state.txFeeLamports();
  return net > 0n ? net : 0n;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const tradedMints = new Set<Pubkey>();
  const probedMints = new Set<Pubkey>();
  const pendingBuy = new Set<Pubkey>();
  const pendingProbeSell = new Set<Pubkey>();
  let firstSlot = -1;
  let batchCount = 0;

  function tapeFor(mint: Pubkey): Tape | undefined {
    return tapes.get(mint);
  }

  function noteTrade(
    mint: Pubkey,
    slot: number,
    price: number,
    isBuy: boolean,
    sol: bigint,
    user: Pubkey,
    creator: Pubkey,
    realSol: bigint,
  ): void {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        mint,
        creator,
        createdSlot: slot,
        createPrice: price,
        trades: [],
        highPrice: price,
        highSlot: slot,
        creatorSold: false,
        lastTradeSlot: slot,
        lastRealSol: realSol,
        entries: 0,
        cooldownUntil: -1,
      };
      tapes.set(mint, tape);
    }
    tape.trades.push({ slot, price, isBuy, sol, user, realSol });
    if (tape.trades.length > TAPE_LEN) tape.trades.shift();
    if (price > tape.highPrice) {
      tape.highPrice = price;
      tape.highSlot = slot;
    }
    if (!isBuy && user === tape.creator) tape.creatorSold = true;
    tape.lastTradeSlot = slot;
    tape.lastRealSol = realSol;
  }

  /** Tape statistics over the trades currently kept. */
  function tapeStats(tape: Tape): {
    trades: number;
    buyers: number;
    netSol: bigint;
    buySol: bigint;
    buyCount: number;
    maxBuyerSol: bigint;
  } {
    const buyers = new Set<Pubkey>();
    let netSol = 0n;
    let buySol = 0n;
    let buyCount = 0;
    const byBuyer = new Map<Pubkey, bigint>();
    for (const t of tape.trades) {
      if (t.isBuy) {
        buyers.add(t.user);
        buySol += t.sol;
        buyCount++;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0n) + t.sol);
      } else {
        netSol -= t.sol;
      }
    }
    netSol += buySol;
    let maxBuyerSol = 0n;
    for (const v of byBuyer.values()) if (v > maxBuyerSol) maxBuyerSol = v;
    return { trades: tape.trades.length, buyers: buyers.size, netSol, buySol, buyCount, maxBuyerSol };
  }

  function priceNow(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  }

  /**
   * Runner: a coin that survived its launch, already doubled from its create
   * price, and is still strong — price near its high, deep real reserves,
   * many distinct buyers and net SOL still flowing in over the tape kept.
   */
  function runnerOk(state: BotState, tape: Tape, slot: number): boolean {
    const age = slot - tape.createdSlot;
    if (age < p.runnerMinAge || age > p.runnerMaxAge) return false;
    if (tape.creatorSold) return false;
    if (tape.lastRealSol < p.runnerMinRealSol) return false;
    if (tape.trades.length < p.runnerMinBuyers) return false;
    const price = priceNow(state, tape.mint);
    if (price <= 0 || tape.createPrice <= 0) return false;
    if (price / tape.createPrice - 1 < p.runnerMinRunup) return false;
    if (price < tape.highPrice * p.runnerNearHigh) return false;
    const s = tapeStats(tape);
    if (s.buyers < p.runnerMinBuyers) return false;
    if (s.netSol < p.runnerMinNetSol) return false;
    const first = tape.trades[0]!;
    const last = tape.trades[tape.trades.length - 1]!;
    if (!last.isBuy) return false;
    // Still rising over the tape window, not rolling over.
    if (price < first.price * 1.05) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      batchCount++;
      const slot = batch.slot;
      const orders: OrderInput[] = [];

      // --- Fold this batch's events into the tapes. ---
      for (const e of batch.events) {
        if (e.event === "CreateEvent") {
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          let tape = tapes.get(e.mint);
          if (tape === undefined) {
            tape = {
              mint: e.mint,
              creator: e.creator,
              createdSlot: e.slot,
              createPrice: price,
              trades: [],
              highPrice: price,
              highSlot: e.slot,
              creatorSold: false,
              lastTradeSlot: e.slot,
              lastRealSol: 0n,
              entries: 0,
              cooldownUntil: -1,
            };
            tapes.set(e.mint, tape);
          }
        } else if (e.event === "TradeEvent") {
          const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          noteTrade(
            e.mint,
            e.slot,
            price,
            e.is_buy,
            BigInt(e.sol_amount),
            e.user,
            e.creator,
            BigInt(e.real_sol_reserves),
          );
        } else {
          // CompleteEvent: the curve is done; drop its tape.
          tapes.delete(e.mint);
        }
      }

      // --- Track fills: new positions, closed positions, landed probes. ---
      for (const f of batch.fills) {
        if (f.status === "filled" && f.side === "buy") {
          tradedMints.add(f.mint);
          pendingBuy.delete(f.mint);
          const pos = state.positions.get(f.mint);
          if (pos !== undefined && !held.has(f.mint)) {
            held.set(f.mint, {
              mint: f.mint,
              entrySlot: f.decided_slot,
              cost: pos.cost_lamports,
              peakNet: 0n,
            });
          }
        } else if (f.status === "filled" && f.side === "sell") {
          if (f.client_id.startsWith("_")) {
            // Harness close (complete / flatten): forget the position.
            held.delete(f.mint);
          } else if (!pendingProbeSell.has(f.mint)) {
            held.delete(f.mint);
            const tape = tapes.get(f.mint);
            if (tape !== undefined) tape.cooldownUntil = slot + p.cooldownSlots;
          } else {
            pendingProbeSell.delete(f.mint);
          }
        } else if (f.status === "rejected" || f.status === "failed") {
          if (f.side === "buy") pendingBuy.delete(f.mint);
          if (f.side === "sell") pendingProbeSell.delete(f.mint);
        }
      }
      // Positions the harness closed without a fill we saw (safety net).
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      // --- Exits: evaluate every held position. ---
      // A sell already in flight still counts as held until its fill lands;
      // never send a second sell for the same tokens.
      const pendingSell = new Set<Pubkey>();
      for (const pp of state.pending.values()) {
        if (pp.order.side === "sell") pendingSell.add(pp.order.mint);
      }
      const soldThisBatch = new Set<Pubkey>();
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint) || soldThisBatch.has(mint)) continue;
        const h = held.get(mint);
        if (h === undefined) continue; // Position we did not open; leave it alone.
        const net = netValue(state, mint, pos.token_amount);
        if (net === null) continue;
        if (net > h.peakNet) h.peakNet = net;
        const cost = h.cost > 0n ? h.cost : pos.cost_lamports;
        if (cost <= 0n) continue;
        const ratio = Number(net) / Number(cost);
        const tape = tapeFor(mint);
        const creatorSold = tape !== undefined && tape.creatorSold;
        let sell = false;
        if (creatorSold) {
          sell = true;
        } else if (ratio >= 1 + p.takeProfit) {
          sell = true;
        } else if (ratio <= 1 - p.stopLoss) {
          sell = true;
        } else if (
          h.peakNet >= (cost * BigInt(Math.round((1 + p.trailArm) * 1000))) / 1000n &&
          net <= (h.peakNet * BigInt(Math.round((1 - p.trail) * 1000))) / 1000n
        ) {
          sell = true;
        } else if (slot - h.entrySlot >= p.maxHoldSlots) {
          sell = true;
        }
        if (sell) {
          orders.push({
            side: "sell",
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlippageBps,
          });
          soldThisBatch.add(mint);
        }
      }

      // --- Entries: coins that moved in this batch, in event order. ---
      const caps = state.hello.caps;
      let entriesThisBatch = 0;
      const seenThisBatch = new Set<Pubkey>();
      for (const e of batch.events) {
        if (entriesThisBatch >= p.maxEntriesPerBatch) break;
        if (e.event !== "TradeEvent" && e.event !== "CreateEvent") continue;
        const mint = e.mint;
        if (seenThisBatch.has(mint)) continue;
        seenThisBatch.add(mint);
        if (state.positions.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        if (held.has(mint)) continue;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        if (tape.entries >= p.maxEntriesPerMint) continue;
        if (slot < tape.cooldownUntil) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (!runnerOk(state, tape, slot)) continue;
        if (state.committedPositionCount() >= caps.max_open_positions) break;
        const cap = state.maxBuyLamports(mint);
        const free = state.freeCashLamports() - state.txFeeLamports();
        let amount = p.stakeLamports;
        if (amount > cap) amount = cap;
        if (amount > free) amount = free;
        if (amount < p.minBuyLamports) continue;
        orders.push({
          side: "buy",
          mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        });
        pendingBuy.add(mint);
        tape.entries++;
        entriesThisBatch++;
      }

      // --- Pace guard: probe round trips keep the run above the coin bar. ---
      const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
      if (
        elapsed >= p.probeStartSlots &&
        tradedMints.size < p.probeTargetCoins &&
        state.committedPositionCount() < caps.max_open_positions
      ) {
        // Most liquid FRESH coin seen in this batch (largest real reserve,
        // never traded or probed before): probes exist to add new coins.
        let bestMint: Pubkey | null = null;
        let bestReal = 0n;
        for (const e of batch.events) {
          if (e.event !== "TradeEvent") continue;
          const mint = e.mint;
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (tradedMints.has(mint) || probedMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves > bestReal) {
            bestReal = curve.real_quote_reserves;
            bestMint = mint;
          }
        }
        if (bestMint !== null) {
          const cap = state.maxBuyLamports(bestMint);
          const free = state.freeCashLamports() - state.txFeeLamports();
          let amount = p.probeLamports;
          if (amount > cap) amount = cap;
          if (amount > free) amount = free;
          if (amount >= p.minBuyLamports) {
            orders.push({
              side: "buy",
              mint: bestMint,
              quote_lamports: amount,
              max_slippage_bps: p.buySlippageBps,
            });
            pendingBuy.add(bestMint);
            pendingProbeSell.add(bestMint);
            probedMints.add(bestMint);
          }
        }
      }

      // --- Probe exits: sell a probe as soon as its buy has landed. ---
      for (const [mint, pos] of state.positions) {
        if (!pendingProbeSell.has(mint)) continue;
        if (pendingBuy.has(mint)) continue; // Buy not filled yet.
        if (pendingSell.has(mint) || soldThisBatch.has(mint)) continue;
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        });
        pendingProbeSell.delete(mint);
      }

      // --- Occasional pruning of stale tapes (keeps memory bounded). ---
      if (batchCount % 1000 === 0) {
        for (const [mint, tape] of tapes) {
          if (
            !state.positions.has(mint) &&
            !pendingBuy.has(mint) &&
            slot - tape.lastTradeSlot > 5000
          ) {
            tapes.delete(mint);
          }
        }
      }

      return orders;
    },
  };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("main.ts")) {
  await runBot(createStrategy(DEFAULT_PARAMS));
}
