// 36h Donchian breakout with a 14-bar trailing exit, top-2, checked
// every bar. Buys names closing at a fresh 36-hour high with volume
// confirmation when volume is reported; exits on a close below the
// lowest low of the last 14 bars.
import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

interface BarLite { h: number; l: number; c: number; v: number | null }
const bars = new Map<string, BarLite[]>();

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const xs = bars.get(bar.symbol) ?? [];
      xs.push({
        h: Number(BigInt(bar.h)), l: Number(BigInt(bar.l)),
        c: Number(BigInt(bar.c)), v: bar.v === null ? null : Number(BigInt(bar.v)),
      });
      if (xs.length > 60) xs.shift();
      bars.set(bar.symbol, xs);
    }
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    // Trailing exits first, every bar.
    const exited = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const xs = bars.get(symbol) ?? [];
      if (pos.qty === 0n || xs.length < 15) continue;
      const floor = Math.min(...xs.slice(-15, -1).map((b) => b.l));
      if (xs[xs.length - 1].c < floor) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 220 });
        exited.add(symbol);
      }
    }
    // Breakout entries only every 3 bars to limit churn and fees
    // without missing a fresh high for long.
    if (batch.seq % 3 !== 0) return orders;
    const heldCount = [...state.positions.values()].filter((p) => p.qty > 0n).length - exited.size;
    const slots = Math.max(0, Math.min(2, state.hello.caps.max_open_positions) - heldCount);
    if (slots === 0) return orders;
    const breaks: { symbol: string; strength: number }[] = [];
    for (const [symbol, xs] of bars) {
      if (xs.length < 37 || exited.has(symbol)) continue;
      if ((state.positions.get(symbol)?.qty ?? 0n) > 0n) continue;
      const priorHigh = Math.max(...xs.slice(-37, -1).map((b) => b.h));
      const now = xs[xs.length - 1];
      if (now.c <= priorHigh) continue;
      // Volume confirmation when available: latest volume at least
      // 80% of the prior 24-bar average (not a thin-air spike).
      const vols = xs.slice(-25, -1).map((b) => b.v).filter((v): v is number => v !== null);
      if (now.v !== null && vols.length >= 12) {
        const avg = vols.reduce((a, b) => a + b, 0) / vols.length;
        if (avg > 0 && now.v < avg * 0.8) continue;
      }
      breaks.push({ symbol, strength: now.c / priorHigh - 1 });
    }
    breaks.sort((a, b) => b.strength - a.strength || (a.symbol < b.symbol ? -1 : 1));
    let cash = state.cash;
    for (const b of breaks.slice(0, slots)) {
      let spend = (state.equity * 2000n) / 10000n; // 20% per breakout
      const room = state.weightRoom(b.symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < 5_000_000n) continue;
      const impact = state.impactBps(b.symbol, spend);
      if (impact !== null && impact > 150n) spend = (spend * 150n) / impact;
      if (spend < 5_000_000n) continue;
      orders.push({ side: "buy", symbol: b.symbol, notional_quote_units: spend, max_slippage_bps: 220 });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
