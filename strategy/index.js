// Low-turnover multi-horizon strategy.
// Signals: slow drift (weeks), mean reversion to fair value (days),
// JITOSOL/SOL spread reversion. Rebalance daily, banded, cost-aware:
// prefer low-fee pools, avoid thin pools.
export function createStrategy() {
  const hist = {}; // symbol -> array of log closes
  let book = {};
  let lastDay = -1;
  const FEE = { CBBTC: 0.0004, WETH: 0.0004, JITOSOL: 0.0004,
    SOL: 0.0025, RAY: 0.0025, WIF: 0.0025, POPCAT: 0.0025, FARTCOIN: 0.0025 };
  function ret(a, n) {
    if (a.length <= n) return 0;
    return a[a.length - 1] - a[a.length - 1 - n];
  }
  function vol(a, n) {
    const m = Math.min(n, a.length - 1);
    if (m < 10) return 0.01;
    let s = 0, s2 = 0;
    for (let i = a.length - m; i < a.length; i++) {
      const d = a[i] - a[i - 1]; s += d; s2 += d * d;
    }
    const v = s2 / m - (s / m) * (s / m);
    return Math.sqrt(Math.max(v, 1e-8));
  }
  function onBar(hour) {
    const bars = hour.bars || {};
    const syms = Object.keys(bars);
    for (const s of syms) {
      if (!hist[s]) hist[s] = [];
      const c = bars[s].c;
      if (c > 0) hist[s].push(Math.log(c));
      if (hist[s].length > 900) hist[s].shift();
    }
    const day = Math.floor(hour.t / 86400000);
    if (day === lastDay) return book;
    lastDay = day;
    // cross-sectional signals
    const raw = {};
    let meanDrift = 0, meanRev = 0, cnt = 0;
    const drift = {}, rev = {};
    for (const s of syms) {
      const a = hist[s];
      if (a.length < 200) continue;
      const v = vol(a, 168);
      drift[s] = ret(a, 336) / (v * Math.sqrt(336));      // 2-week drift, vol-scaled
      rev[s] = -ret(a, 72) / (v * Math.sqrt(72));          // 3-day reversal
      meanDrift += drift[s]; meanRev += rev[s]; cnt++;
    }
    if (!cnt) return book;
    meanDrift /= cnt; meanRev /= cnt;
    let gross = 0;
    for (const s of syms) {
      if (drift[s] === undefined) { raw[s] = 0; continue; }
      let sig = 0.65 * (drift[s] - meanDrift) + 0.35 * (rev[s] - meanRev);
      // cost penalty: shrink high-fee / thin-pool names
      const depth = Math.min(bars[s].o_depth || 1e9, bars[s].c_depth || 1e9);
      const impact = 10000 / Math.max(depth, 1);
      const cost = (FEE[s] || 0.0025) + 0.0002 + impact;
      sig *= Math.max(0.15, 1 - cost * 60);
      raw[s] = Math.tanh(sig);
      gross += Math.abs(raw[s]);
    }
    // JITOSOL vs SOL spread reversion overlay
    if (hist.JITOSOL && hist.SOL && hist.JITOSOL.length > 200) {
      const n = Math.min(hist.JITOSOL.length, hist.SOL.length);
      const spread = [];
      for (let i = 0; i < n; i++)
        spread.push(hist.JITOSOL[hist.JITOSOL.length - n + i] - hist.SOL[hist.SOL.length - n + i]);
      const m = spread.slice(-168);
      const mu = m.reduce((x, y) => x + y, 0) / m.length;
      const sd = Math.sqrt(m.reduce((x, y) => x + (y - mu) * (y - mu), 0) / m.length) || 0.001;
      const z = (spread[spread.length - 1] - mu) / sd;
      const tilt = Math.max(-0.25, Math.min(0.25, -z * 0.12));
      raw.JITOSOL = (raw.JITOSOL || 0) + tilt;
      raw.SOL = (raw.SOL || 0) - tilt;
      gross = syms.reduce((x, s) => x + Math.abs(raw[s] || 0), 0);
    }
    if (gross <= 0) return book;
    const next = {};
    for (const s of syms) {
      let w = (raw[s] || 0) / gross; // gross = 1
      w = Math.max(-0.6, Math.min(0.6, w));
      // band: skip tiny changes to save costs
      if (Math.abs(w - (book[s] || 0)) < 0.03) w = book[s] || 0;
      next[s] = Math.round(w * 1e6) / 1e6;
    }
    // renormalize gross to <=1 after banding
    const g2 = syms.reduce((x, s) => x + Math.abs(next[s]), 0);
    if (g2 > 1) for (const s of syms) next[s] = Math.round(next[s] / g2 * 1e6) / 1e6;
    book = next;
    return book;
  }
  return { onBar };
}
