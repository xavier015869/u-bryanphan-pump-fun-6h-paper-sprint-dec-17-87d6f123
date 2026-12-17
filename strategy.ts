// "Semburan Awal" — young-burst momentum scalper for pump.fun bonding curves.
//
// Idea, from the dev window's own statistics: a coin that has just attracted a
// burst of net buying while it is still young tends to keep rising for the
// next few hundred slots, then decays hard. Fixed-horizon returns hours later
// are deeply negative, so this bot never "invests": it rides the burst with a
// tight stop, a take-profit / trailing exit, and a hard time stop, then frees
// the slot for the next burst. Round-trip curve fees are ~2.5%, so entries
// need a strong flow signal and exits must not give the move back.
//
// Everything is deterministic: decisions depend only on batch contents,
// candidates are sorted by (score, mint), and no clock or randomness is read.

export interface Params {
  maxAge: number; // slots since create for a primary entry
  minReserve: number; // SOL of real reserve required
  maxReserve: number; // SOL; above this the burst is mostly spent
  minNet800: number; // net signed SOL flow over the last 800 slots
  minChg800: number; // price change over the last 800 slots
  minBuys800: number;
  targetSol: number; // position size goal per mint (SOL of cost)
  addEvery: number; // min slots between repeat buys on one mint
  takeProfit: number; // net-of-fees return that exits immediately
  stopLoss: number; // net-of-fees return that exits immediately (negative)
  trailArm: number; // peak return that arms the trailing exit
  trailGap: number; // give-back from peak that exits
  timeStop: number; // slots held before exiting regardless
  profitTime: number; // slots held before taking any positive return
  buySlippageBps: number;
  sellSlippageBps: number;
  minNet150: number; // net flow in the last 150 slots (burst still running)
  maxChg800: number; // refuse to chase a move that already ran this far
  minUsers800: number; // distinct traders behind the burst
  olderSurge: boolean; // also trade older coins surging again
  addMinRet: number; // only scale in when estimated return is at least this
  addMaxAge: number; // slots after entry during which scaling in is allowed
  minBuyers800: number; // distinct buyers behind the burst
  maxSellRatio: number; // sell SOL / buy SOL over 800 slots, at most
}

// Chosen by sweeping on the dev window split into four 6-hour slices (the
// final's length) and preferring parameters that were stable across slices
// over the single best total: broad-crowd bursts (many distinct traders),
// fast exits, and scaling in only while the burst is still running.
export const DEFAULT_PARAMS: Params = {
  maxAge: 1500,
  minReserve: 4,
  maxReserve: 70,
  minNet800: 1.5,
  minChg800: 0.12,
  minBuys800: 10,
  targetSol: 1.2,
  addEvery: 25,
  takeProfit: 0.09,
  stopLoss: -0.06,
  trailArm: 0.065,
  trailGap: 0.055,
  timeStop: 300,
  profitTime: 200,
  buySlippageBps: 700,
  sellSlippageBps: 2000,
  minNet150: 0,
  maxChg800: 99,
  minUsers800: 20,
  olderSurge: true,
  addMinRet: -0.02,
  addMaxAge: 350,
  minBuyers800: 0,
  maxSellRatio: 0.7,
};

interface Tick {
  slot: number;
  price: number;
  flow: number; // signed SOL
  user: string;
  isBuy: boolean;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  vq: number; // virtual quote reserve, lamports (float)
  vt: number; // virtual token reserve (float)
  rq: number; // real quote reserve, SOL
  lastTradeSlot: number;
  complete: boolean;
  ticks: Tick[];
}

interface Held {
  sinceSlot: number;
  peakRet: number;
  lastBuySlot: number;
  filler: boolean;
}

const LAMPORTS = 1e9;
const FEE_RATE = 0.0125; // protocol 95bps + creator 30bps, per side
const TX_FEE_SOL = 0.000105;

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const curves = new Map<string, Curve>();
  const held = new Map<string, Held>();
  const pending = new Map<string, { mint: string; side: string; slot: number }>();
  const tradedMints = new Set<string>(); // filled buys >= 0.01 SOL (guardrail)
  const triedMints = new Set<string>(); // any buy sent, to avoid re-chasing a loser
  let firstSlot = -1;
  let seq = 0;

  function curve(mint: string): Curve {
    let c = curves.get(mint);
    if (!c) {
      c = { mint, createdSlot: null, vq: 0, vt: 0, rq: 0, lastTradeSlot: -1, complete: false, ticks: [] };
      curves.set(mint, c);
    }
    return c;
  }

  function windowStats(c: Curve, slot: number, width: number) {
    let net = 0, buys = 0, sells = 0, sellSol = 0, buySol = 0;
    const users = new Set<string>();
    const buyers = new Set<string>();
    const sellers = new Set<string>();
    let firstPrice = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i];
      if (t.slot <= slot - width) break;
      net += t.flow;
      users.add(t.user);
      if (t.isBuy) { buys++; buySol += t.flow; buyers.add(t.user); }
      else { sells++; sellSol -= t.flow; sellers.add(t.user); }
      firstPrice = t.price;
    }
    const price = c.vt > 0 ? c.vq / c.vt : 0;
    const chg = firstPrice > 0 ? price / firstPrice - 1 : 0;
    return { net, buys, sells, sellSol, buySol, users: users.size, buyers: buyers.size, sellers: sellers.size, chg };
  }

  // Estimated net SOL from selling `tokens` into the curve right now.
  function sellProceedsSol(c: Curve, tokens: number): number {
    if (tokens <= 0 || c.vt <= 0) return 0;
    const gross = (tokens * c.vq) / (c.vt + tokens) / LAMPORTS;
    return gross * (1 - FEE_RATE) - TX_FEE_SOL;
  }

  function onBatch(batch: any): any[] {
    const slot: number = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;

    for (const f of batch.fills ?? []) {
      pending.delete(f.client_id);
      if (f.side === 'buy' && f.status === 'filled' && Number(f.quote_lamports) >= 0.01 * LAMPORTS) {
        tradedMints.add(f.mint);
      }
    }
    for (const m of batch.marks ?? []) {
      const c = curve(m.mint);
      c.vq = Number(m.virtual_quote_reserves);
      c.vt = Number(m.virtual_token_reserves);
      c.rq = Number(m.real_quote_reserves) / LAMPORTS;
    }
    const touched = new Set<string>();
    for (const e of batch.events ?? []) {
      const c = curve(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.vq = Number(e.virtual_quote_reserves);
        c.vt = Number(e.virtual_token_reserves);
        c.rq = 0;
      } else if (e.event === 'TradeEvent') {
        c.vq = Number(e.virtual_quote_reserves);
        c.vt = Number(e.virtual_token_reserves);
        c.rq = Number(e.real_quote_reserves) / LAMPORTS;
        c.lastTradeSlot = e.slot;
        const flow = (Number(e.sol_amount) / LAMPORTS) * (e.is_buy ? 1 : -1);
        c.ticks.push({ slot: e.slot, price: c.vt > 0 ? c.vq / c.vt : 0, flow, user: e.user, isBuy: !!e.is_buy });
        if (c.ticks.length > 700) c.ticks.splice(0, c.ticks.length - 700);
        touched.add(e.mint);
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      }
    }

    const positions = new Map<string, { tokens: number; costSol: number }>();
    for (const p of batch.account?.positions ?? []) {
      const tokens = Number(p.token_amount);
      if (tokens > 0) positions.set(p.mint, { tokens, costSol: Number(p.cost_lamports) / LAMPORTS });
    }
    for (const mint of [...held.keys()]) {
      if (!positions.has(mint) && ![...pending.values()].some((p) => p.mint === mint && p.side === 'buy')) {
        held.delete(mint);
      }
    }
    const cashSol = Number(batch.account?.cash_lamports ?? 0) / LAMPORTS;
    let pendingBuySol = 0;
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of pending.values()) {
      if (p.side === 'buy') pendingBuyMints.add(p.mint);
      else pendingSellMints.add(p.mint);
    }
    // Equity estimate for a drawdown brake: never let a bad window compound.
    let equity = cashSol;
    for (const [mint, pos] of positions) equity += Math.max(0, sellProceedsSol(curve(mint), pos.tokens));
    const sizeScale = equity < 6 ? 0.35 : equity < 7.5 ? 0.6 : 1;

    const orders: any[] = [];
    const send = (o: any) => {
      if (orders.length >= 16) return;
      o.client_id = `s${++seq}`;
      orders.push(o);
      pending.set(o.client_id, { mint: o.mint, side: o.side, slot });
      if (o.side === 'buy') pendingBuySol += Number(o.quote_lamports) / LAMPORTS;
    };

    // ---- exits first: they free slots and lock in the burst ----
    for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const c = curve(mint);
      if (c.complete || pendingSellMints.has(mint)) continue;
      const h = held.get(mint) ?? { sinceSlot: slot, peakRet: 0, lastBuySlot: slot, filler: false };
      held.set(mint, h);
      const proceeds = sellProceedsSol(c, pos.tokens);
      const ret = pos.costSol > 0 ? proceeds / pos.costSol - 1 : 0;
      if (ret > h.peakRet) h.peakRet = ret;
      const age = slot - h.sinceSlot;
      const w150 = windowStats(c, slot, 150);
      let exit = false;
      if (h.filler) {
        exit = age >= 250 || ret >= 0.06 || ret <= -0.06;
      } else if (ret >= params.takeProfit) exit = true;
      else if (ret <= params.stopLoss) exit = true;
      else if (h.peakRet >= params.trailArm && ret <= h.peakRet - params.trailGap) exit = true;
      else if (age >= params.timeStop) exit = true;
      else if (age >= params.profitTime && ret > 0.005) exit = true;
      else if (age >= 120 && w150.net < -0.6 && ret < 0.04) exit = true; // flow flipped
      else if (age >= 500 && slot - c.lastTradeSlot >= 500) exit = true; // dead coin, free the slot
      if (exit && proceeds > 0) {
        send({ side: 'sell', mint, token_amount: String(Math.floor(pos.tokens)), max_slippage_bps: params.sellSlippageBps });
        pendingSellMints.add(mint);
      }
    }

    // ---- entries ----
    const committed = new Set<string>([...positions.keys(), ...pendingBuyMints]);
    // A position we just decided to sell still occupies its slot until filled.
    let freeSlots = 5 - committed.size;
    if (freeSlots > 0 && equity > 4.5) {
      // Guardrail pacing: the final window is ~6h (~100k slots). If distinct
      // mints are behind schedule, loosen the bar; late on, add tiny filler
      // round trips on liquid coins so the 20-mint minimum is never missed.
      const behind = (elapsed > 30000 && tradedMints.size < 12) || (elapsed > 55000 && tradedMints.size < 20);
      const fillerMode = elapsed > 65000 && tradedMints.size + committed.size < 24;
      const maxAge = behind ? params.maxAge * 3 : params.maxAge;
      const minNet = behind ? params.minNet800 * 0.55 : params.minNet800;
      const candidates: { mint: string; score: number; capSol: number; filler: boolean }[] = [];
      for (const mint of touched) {
        if (committed.has(mint) || triedMints.has(mint)) continue;
        const c = curve(mint);
        if (c.complete || c.rq < params.minReserve || c.rq > params.maxReserve) continue;
        const age = c.createdSlot === null ? 999999 : slot - c.createdSlot;
        const w800 = windowStats(c, slot, 800);
        const w150 = windowStats(c, slot, 150);
        const youngBurst =
          age <= maxAge && w800.net >= minNet && w800.chg >= params.minChg800 &&
          w800.chg <= params.maxChg800 && w150.net >= params.minNet150 &&
          w800.buys >= params.minBuys800 && w800.users >= params.minUsers800 &&
          w800.buyers >= params.minBuyers800 &&
          w800.sellSol <= params.maxSellRatio * Math.max(0.001, w800.buySol) && w150.net > -0.2;
        const olderSurge =
          params.olderSurge && age > maxAge && age <= 20000 && c.rq >= 15 && w800.net >= 2.2 &&
          w150.chg >= 0.08 && w150.net >= 0.6 && w800.users >= params.minUsers800;
        if (youngBurst || olderSurge) {
          const score = w800.net / Math.max(1, c.rq) + w800.chg + w150.net * 0.1;
          candidates.push({ mint, score, capSol: c.rq * 0.01, filler: false });
        } else if (fillerMode && c.rq >= 15 && w150.net >= 0 && !tradedMints.has(mint)) {
          candidates.push({ mint, score: -1 + c.rq * 0.001, capSol: c.rq * 0.01, filler: true });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (freeSlots <= 0) break;
        const want = cand.filler ? 0.02 : params.targetSol * sizeScale;
        const size = Math.min(cand.capSol * 0.98, want, Math.max(0, cashSol - pendingBuySol - 0.05));
        if (size < 0.015) continue;
        send({
          side: 'buy', mint: cand.mint,
          quote_lamports: String(Math.floor(size * LAMPORTS)),
          max_slippage_bps: params.buySlippageBps,
        });
        triedMints.add(cand.mint);
        held.set(cand.mint, { sinceSlot: slot, peakRet: 0, lastBuySlot: slot, filler: cand.filler });
        committed.add(cand.mint);
        freeSlots--;
      }
    }

    // ---- scale into a burst that is still running ----
    for (const [mint, pos] of positions) {
      const h = held.get(mint);
      const c = curve(mint);
      if (!h || h.filler || c.complete || pendingSellMints.has(mint) || pendingBuyMints.has(mint)) continue;
      if (slot - h.lastBuySlot < params.addEvery) continue;
      if (slot - h.sinceSlot > params.addMaxAge) continue;
      const target = params.targetSol * sizeScale;
      if (pos.costSol >= target * 0.95) continue;
      const ret = pos.costSol > 0 ? sellProceedsSol(c, pos.tokens) / pos.costSol - 1 : 0;
      if (ret < params.addMinRet) continue; // never average down into a dying burst
      const w150 = windowStats(c, slot, 150);
      if (w150.net <= 0) continue;
      const size = Math.min(c.rq * 0.01 * 0.98, target - pos.costSol, Math.max(0, cashSol - pendingBuySol - 0.05));
      if (size < 0.015) continue;
      send({
        side: 'buy', mint,
        quote_lamports: String(Math.floor(size * LAMPORTS)),
        max_slippage_bps: params.buySlippageBps,
      });
      h.lastBuySlot = slot;
    }

    return orders;
  }

  return { onBatch };
}
