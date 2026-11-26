// Wide-net launch buyer — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// What the dev tape showed: no opening filter turns the average fresh coin
// positive, because the tape is mostly losers and the winners are rare
// runners. So this bot buys wide and small instead of trying to pick: any
// newborn curve with real money behind it, a sane creator buy, no creator
// dump and no single big dump qualifies, from its first slot through its
// twelfth. Buys stay small — the harness caps each one at one percent of the
// coin's real SOL — and a one-SOL floor on the real reserve keeps every buy
// at or above the ten-milli-SOL round-trip bar, so the width also clears the
// twenty-coin guardrail on a short final window, where only a quarter of a
// day's launches show up. A winner is milked in two
// steps: half out at the first profit target, the rest left to run behind a
// trailing stop toward a much larger target. A loser is cut at a small stop,
// on a creator dump, or when its slot budget runs out. The bot is a pure
// function of the batches it is fed: it never reads the clock, the
// environment, or any randomness.

import { BPS, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export interface Tune {
  /** Buy at this age (slots since the coin was created) or later. */
  youngest: number;
  /** Do not buy after this age. */
  oldest: number;
  /** Lamports to put into one coin. */
  size: number;
  /** Do not bother with a buy smaller than this. */
  floor: number;
  /** Real SOL a curve must hold, low end (lamports). */
  realLow: number;
  /** Real SOL a curve must hold, high end (lamports). */
  realHigh: number;
  /** The creator's own buy in the create slot, low end (lamports). */
  makerLow: number;
  /** The creator's own buy in the create slot, high end (lamports). */
  makerHigh: number;
  /** Trades the tape must show before a buy. */
  tradesLow: number;
  /** Distinct non-creator buyers the tape must show, low end. */
  walletsLow: number;
  /** Distinct non-creator buyers the tape must show, high end. */
  walletsHigh: number;
  /** SOL sold by everyone but the creator, over SOL bought, at most (bps). */
  sellShareMax: number;
  /** Biggest single non-creator dump seen, at most (bps of the real reserve). */
  dumpMax: number;
  /** Price now over the create price, low end (bps). */
  climbLow: number;
  /** Price now over the create price, high end (bps). */
  climbHigh: number;
  /** How many slots back the flow window looks. */
  lookback: number;
  /** Net flow over the window, at least (lamports). */
  flowLow: number;
  /** Distinct buyers inside the window, at least. */
  flowWalletsLow: number;
  /** Refuse a coin whose creator already sold. */
  refuseMakerDump: boolean;
  /** Slippage a buy tolerates (bps). */
  slipMax: number;
  /** First profit target: at this gain over cost, sell firstPart of the bag. */
  firstGain: number;
  /** Share of the bag sold at the first target (bps). */
  firstPart: number;
  /** After the first target, the rest stops out this far under cost (bps; negative means above). */
  stopAfterFirst: number;
  /** Full exit once the bag is worth this much over cost (bps). */
  fullGain: number;
  /** Full exit once the bag is worth this much under cost (bps). */
  stopLoss: number;
  /** Trailing stop arms once the bag is up this much over cost (bps). */
  trailArm: number;
  /** Trailing stop exits on a fall of this much from the best value (bps). */
  trailDrop: number;
  /** Full exit after holding this many slots. */
  holdMax: number;
  /** Exit the moment the creator sells while a bag is held. */
  quitOnMakerDump: boolean;
  /** Exit when the coin has not traded for this many slots. */
  quietMax: number;
  /** Exit when the recent net flow drops below minus this many lamports. */
  flowExit: number;
}

export const DEFAULT_PARAMS: Tune = {
  youngest: 0,
  oldest: 12,
  size: 80_000_000,
  floor: 5_000_000,
  realLow: 1_000_000_000,
  realHigh: 40_000_000_000,
  makerLow: 50_000_000,
  makerHigh: 2_500_000_000,
  tradesLow: 2,
  walletsLow: 1,
  walletsHigh: 8,
  sellShareMax: 10_000,
  dumpMax: 500,
  climbLow: 9_500,
  climbHigh: 12_500,
  lookback: 10,
  flowLow: 0,
  flowWalletsLow: 0,
  refuseMakerDump: true,
  slipMax: 300,
  firstGain: 1_200,
  firstPart: 5_000,
  stopAfterFirst: -200,
  fullGain: 6_000,
  stopLoss: 800,
  trailArm: 1_500,
  trailDrop: 800,
  holdMax: 40,
  quitOnMakerDump: true,
  quietMax: 60,
  flowExit: 1_000_000_000_000,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  who: Pubkey;
}

interface Tape {
  mint: Pubkey;
  born: number;
  maker: Pubkey;
  /** Create-time reserves: the climb is measured against them. */
  q0: bigint;
  t0: bigint;
  makerBuy: bigint;
  trades: number;
  wallets: Set<Pubkey>;
  inflow: bigint;
  soldByRest: bigint;
  worstDump: bigint;
  makerDumped: boolean;
  lastSeen: number;
  /** Ticks inside the flow window (older ones are pruned as new ones arrive). */
  window: Tick[];
  taken: boolean;
  /** Never touch it again (sold out, ruled out for good, or completed). */
  closed: boolean;
  complete: boolean;
}

interface Open {
  openedAt: number;
  feesPaid: bigint;
  peak: bigint;
  makerDumpedAtOpen: boolean;
  halved: boolean;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

/** Curve fees on a sale: protocol 95 bps plus creator 30 bps. */
const CURVE_FEE = 125n;

/** What `tokens` sold against (q, t) would pay out after the curve fee. */
function proceeds(tokens: bigint, q: bigint, t: bigint): bigint {
  if (tokens <= 0n || t <= 0n) return 0n;
  const gross = (tokens * q) / (t + tokens);
  return gross - (gross * CURVE_FEE + BPS - 1n) / BPS;
}

export function createStrategy(tune: Tune = DEFAULT_PARAMS): Strategy {
  const T = tune;
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, Open>();
  /** Mints with a sale still in flight. */
  const exiting = new Set<Pubkey>();
  const size = BigInt(T.size);
  const floor = BigInt(T.floor);

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tapes.set(e.mint, {
          mint: e.mint,
          born: e.slot,
          maker: e.creator,
          q0: BigInt(e.virtual_quote_reserves),
          t0: BigInt(e.virtual_token_reserves),
          makerBuy: 0n,
          trades: 0,
          wallets: new Set(),
          inflow: 0n,
          soldByRest: 0n,
          worstDump: 0n,
          makerDumped: false,
          lastSeen: e.slot,
          window: [],
          taken: false,
          closed: false,
          complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const tape = tapes.get(e.mint);
        if (tape === undefined) continue;
        const sol = BigInt(e.sol_amount);
        tape.trades += 1;
        tape.lastSeen = e.slot;
        tape.window.push({ slot: e.slot, buy: e.is_buy, sol, who: e.user });
        const byMaker = e.user === tape.maker;
        if (e.is_buy) {
          tape.inflow += sol;
          if (byMaker && e.slot === tape.born) tape.makerBuy += sol;
          else if (!byMaker) tape.wallets.add(e.user);
        } else if (byMaker) {
          tape.makerDumped = true;
        } else {
          tape.soldByRest += sol;
          const reserveBefore = BigInt(e.real_quote_reserves) + sol;
          if (reserveBefore > 0n) {
            const share = (sol * BPS) / reserveBefore;
            if (share > tape.worstDump) tape.worstDump = share;
          }
        }
      } else {
        const tape = tapes.get(e.mint);
        if (tape !== undefined) {
          tape.complete = true;
          tape.closed = true;
        }
      }
    }
  }

  /** Net lamports bought minus sold, and distinct buyers, over the last lookback slots. */
  function windowFlow(tape: Tape, slot: number): { net: bigint; wallets: number } {
    const from = slot - T.lookback;
    let drop = 0;
    while (drop < tape.window.length && tape.window[drop]!.slot <= from) drop++;
    if (drop > 0) tape.window.splice(0, drop);
    let net = 0n;
    const wallets = new Set<Pubkey>();
    for (const tick of tape.window) {
      if (tick.buy) {
        net += tick.sol;
        if (tick.who !== tape.maker) wallets.add(tick.who);
      } else net -= tick.sol;
    }
    return { net, wallets: wallets.size };
  }

  function buyInFlight(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'buy') return true;
    return false;
  }

  function sellInFlight(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
    return false;
  }

  /** Current quote over token reserves, as bps over the create price. */
  function climb(tape: Tape, q: bigint, t: bigint): bigint {
    return (q * tape.t0 * BPS) / (t * tape.q0);
  }

  return {
    onBatch(state, batch) {
      ingest(batch);
      const out: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { q: bigint; t: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { q: BigInt(m.virtual_quote_reserves), t: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          exiting.delete(f.mint);
          continue;
        }
        const held = open.get(f.mint);
        if (f.status !== 'rejected' && held !== undefined) held.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && held === undefined) {
          open.set(f.mint, { openedAt: f.slot, feesPaid: BigInt(f.tx_fee_lamports), peak: 0n, makerDumpedAtOpen: tapes.get(f.mint)?.makerDumped ?? false, halved: false });
        }
      }
      for (const mint of [...exiting]) if (!sellInFlight(state, mint)) exiting.delete(mint);
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !exiting.has(mint) && !buyInFlight(state, mint)) open.delete(mint);
      }

      // Sales first.
      for (const [mint, pos] of state.positions) {
        if (out.length >= cap) break;
        if (exiting.has(mint)) continue;
        const tape = tapes.get(mint);
        let held = open.get(mint);
        if (held === undefined) {
          held = { openedAt: state.slot, feesPaid: tx, peak: 0n, makerDumpedAtOpen: tape?.makerDumped ?? false, halved: false };
          open.set(mint, held);
        }
        let mark = marks.get(mint);
        if (mark === undefined) {
          const curve = state.curves.get(mint);
          if (curve === undefined) continue;
          mark = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
        }
        const worth = proceeds(pos.token_amount, mark.q, mark.t) - tx;
        const cost = pos.cost_lamports + held.feesPaid;
        if (worth > held.peak) held.peak = worth;
        let leave = false;
        if (cost > 0n) {
          if (!held.halved && worth * BPS >= cost * (BPS + BigInt(T.firstGain))) {
            const half = (pos.token_amount * BigInt(T.firstPart)) / BPS;
            if (half > 0n && half < pos.token_amount) {
              out.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
              exiting.add(mint);
              held.halved = true;
              held.peak = 0n;
              continue;
            }
          }
          if (worth * BPS >= cost * (BPS + BigInt(T.fullGain))) leave = true;
          const stop = held.halved ? BigInt(T.stopAfterFirst) : BigInt(T.stopLoss);
          if (worth * BPS <= cost * (BPS - stop)) leave = true;
          if (held.peak * BPS >= cost * (BPS + BigInt(T.trailArm)) && worth * BPS <= held.peak * (BPS - BigInt(T.trailDrop))) leave = true;
        }
        if (state.slot - held.openedAt >= T.holdMax) leave = true;
        if (tape !== undefined) {
          if (T.quitOnMakerDump && tape.makerDumped && !held.makerDumpedAtOpen) leave = true;
          if (state.slot - tape.lastSeen >= T.quietMax) leave = true;
          if (windowFlow(tape, state.slot).net < -BigInt(T.flowExit)) leave = true;
        }
        if (!leave) continue;
        out.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        exiting.add(mint);
        if (tape !== undefined) tape.closed = true;
      }

      // Buys.
      let free = state.freeCashLamports() - tx * BigInt(out.length);
      let heldCount = state.committedPositionCount();
      for (const tape of tapes.values()) {
        if (out.length >= cap) break;
        if (tape.closed || tape.complete || tape.taken) continue;
        const age = state.slot - tape.born;
        if (age > T.oldest) {
          tape.closed = true;
          continue;
        }
        if (age < T.youngest) continue;
        if (heldCount >= state.hello.caps.max_open_positions) continue;
        const curve = state.curves.get(tape.mint);
        if (curve === undefined || curve.complete) continue;
        if (tape.makerDumped && T.refuseMakerDump) {
          tape.closed = true;
          continue;
        }
        const real = curve.real_quote_reserves;
        if (real < BigInt(T.realLow) || real > BigInt(T.realHigh)) continue;
        if (tape.makerBuy < BigInt(T.makerLow) || tape.makerBuy > BigInt(T.makerHigh)) continue;
        if (tape.trades < T.tradesLow || tape.wallets.size < T.walletsLow || tape.wallets.size > T.walletsHigh) continue;
        if (tape.inflow > 0n && tape.soldByRest * BPS > tape.inflow * BigInt(T.sellShareMax)) continue;
        if (tape.worstDump > BigInt(T.dumpMax)) continue;
        const now = climb(tape, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (now > BigInt(T.climbHigh) || now < BigInt(T.climbLow)) continue;
        const flow = windowFlow(tape, state.slot);
        if (flow.net < BigInt(T.flowLow) || flow.wallets < T.flowWalletsLow) continue;
        const room = state.maxBuyLamports(tape.mint);
        const amount = size < room ? size : room;
        if (amount < floor) continue;
        if (free < amount + tx) continue;
        out.push({ side: 'buy', mint: tape.mint, quote_lamports: amount, max_slippage_bps: T.slipMax });
        free -= amount + tx;
        tape.taken = true;
        heldCount += 1;
      }
      return out;
    },
  };
}
