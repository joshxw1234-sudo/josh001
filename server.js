const express = require('express');
const session = require('express-session');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 10000;

const FEE_RATE = 0.01;
const KLINE_MS = 60_000;
const MAX_KLINES = 400;

const ONLINE_REQUIRED_MS = 30 * 60 * 1000;
const ONLINE_REWARD = 3000;
const TRADE_REWARD_STEP = 50_000;
const TRADE_REWARD = 3000;
const MAX_LEVERAGE = 100;

app.use(express.json());
app.use(session({
  secret: 'rugx-sim-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

// ---------- memory ----------
const users = {};
const coins = [];
const positions = [];
const trades = [];
const onlineSince = {};
let nextPosId = 1;

function makeUser(username, password, isAdmin = false) {
  return {
    username,
    password,
    cash: isAdmin ? 1_000_000_000 : 10_000,
    isAdmin,
    totalRewardedVolume: 0
  };
}

users['930904A'] = makeUser('930904A', 'devid345', true);

function sec(ms) {
  return Math.floor(ms / 1000);
}

function seedKlines(basePrice, n = 180) {
  const now = Date.now();
  const arr = [];
  let p = basePrice;

  for (let i = n - 1; i >= 0; i--) {
    const t = sec(now - i * KLINE_MS);
    const o = p;
    const drift = (Math.random() - 0.48) * basePrice * 0.004;
    const h = Math.max(o, o + Math.abs(drift) + basePrice * 0.002);
    const l = Math.min(o, o - Math.abs(drift) - basePrice * 0.002);
    const c = Math.max(0.0001, o + drift);

    arr.push({
      time: t,
      open: o,
      high: h,
      low: l,
      close: c,
      volume: 2000 + Math.random() * 8000
    });
    p = c;
  }

  return arr;
}

function addCoin(cfg) {
  const klines = seedKlines(cfg.price);
  const c = {
    id: cfg.id,
    name: cfg.name,
    symbol: cfg.symbol,
    price: klines[klines.length - 1].close,
    supply: cfg.supply,
    mode: cfg.mode,
    volume24h: 0,
    open24h: klines[klines.length - 1].open,
    impactScale: cfg.impactScale,
    drift: cfg.drift || 0,
    volatility: cfg.volatility || 0,
    klines,
    engine: cfg.engine || null,
    lastTradeAt: Date.now()
  };

  coins.push(c);
  return c;
}

// ---------- core: HOODC / BLOB / FNTOKEN ----------
addCoin({
  id: 'hoodc',
  name: 'Hood Core',
  symbol: 'HOODC',
  price: 10.64,
  supply: 1_000_000_000,
  mode: 'core',
  impactScale: 80000,
  drift: 0.0025,
  volatility: 0.012,
  engine: {
    state: 'accumulate',
    stateStart: Date.now(),
    stateMs: 90 * 60 * 1000
  }
});

addCoin({
  id: 'blob',
  name: 'Blob Token',
  symbol: 'BLOB',
  price: 10.11,
  supply: 1_000_000_000,
  mode: 'core',
  impactScale: 70000,
  drift: -0.0028,
  volatility: 0.014,
  engine: {
    state: 'distribution',
    stateStart: Date.now(),
    stateMs: 90 * 60 * 1000
  }
});

addCoin({
  id: 'fntoken',
  name: 'FNTOKEN',
  symbol: 'FNTOKEN',
  price: 0.88,
  supply: 1_000_000_000,
  mode: 'core',
  impactScale: 55000,
  drift: 0.001,
  volatility: 0.018,
  engine: {
    state: 'pump',
    stateStart: Date.now(),
    stateMs: 10 * 60 * 1000,
    pumpStartPrice: 0.88,
    pumpTarget: 1.35,
    dumpTargetRatio: 0.5,
    dumpTarget: 0.44,
    dumpStartPrice: 0.88,
    lastMinuteBucket: 0,
    buyVolumeMinute: 0,
    sellVolumeMinute: 0
  }
});

// ---------- 6 slow coins ----------
const slowCoins = [
  { id: 'slow-aur', name: 'Aurora Chain', symbol: 'AUR', price: 4.20, drift: 0.0016, volatility: 0.010, impactScale: 120000, bias: 'up' },
  { id: 'slow-mist', name: 'Mist Token', symbol: 'MIST', price: 2.85, drift: -0.0017, volatility: 0.011, impactScale: 110000, bias: 'down' },
  { id: 'slow-vela', name: 'Vela Finance', symbol: 'VELA', price: 7.60, drift: 0.0012, volatility: 0.009, impactScale: 140000, bias: 'up' },
  { id: 'slow-dusk', name: 'Dusk Core', symbol: 'DUSK', price: 1.92, drift: -0.0014, volatility: 0.010, impactScale: 100000, bias: 'down' },
  { id: 'slow-luna', name: 'Luna Grove', symbol: 'LUNA2', price: 5.40, drift: 0.0008, volatility: 0.012, impactScale: 130000, bias: 'mixed' },
  { id: 'slow-onyx', name: 'Onyx Swap', symbol: 'ONYX', price: 3.35, drift: -0.0011, volatility: 0.011, impactScale: 115000, bias: 'down' }
];

for (const cfg of slowCoins) {
  addCoin({
    id: cfg.id,
    name: cfg.name,
    symbol: cfg.symbol,
    price: cfg.price,
    supply: 1_000_000_000,
    mode: 'core',
    impactScale: cfg.impactScale,
    drift: cfg.drift,
    volatility: cfg.volatility,
    engine: {
      state: cfg.bias === 'up' ? 'accumulate' : cfg.bias === 'down' ? 'distribution' : 'quiet',
      stateStart: Date.now(),
      stateMs: 120 * 60 * 1000,
      bias: cfg.bias
    }
  });
}

// ---------- market ----------
function mergeTradeIntoKline(c, price, usd) {
  const t = sec(Date.now());
  const last = c.klines[c.klines.length - 1];
  const vol = usd / price;

  if (last && last.time === t) {
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    last.volume += vol;
  } else {
    c.klines.push({
      time: t,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: vol
    });
    if (c.klines.length > MAX_KLINES) c.klines.shift();
  }
}

function applyFill(coinId, side, usdAmount, userId = null) {
  const c = coins.find(x => x.id === coinId);
  if (!c) throw new Error('coin not found');

  const oldPrice = c.price;
  const impact = Math.min(0.08, usdAmount / c.impactScale);
  const newPrice = side === 'buy'
    ? oldPrice * (1 + impact)
    : oldPrice * (1 - impact);

  const fee = usdAmount * FEE_RATE;
  const netUsd = usdAmount - fee;
  const qty = netUsd / oldPrice;

  c.price = newPrice;
  c.volume24h += usdAmount;
  c.marketCap = newPrice * c.supply;
  c.lastTradeAt = Date.now();

  const trade = {
    id: trades.length + 1,
    coinId,
    side,
    price: newPrice,
    usd: usdAmount,
    qty,
    userId,
    time: Date.now()
  };

  trades.push(trade);
  mergeTradeIntoKline(c, newPrice, usdAmount);

  if (userId && users[userId]) {
    const u = users[userId];

    if (side === 'buy') {
      u.cash -= usdAmount;
    } else {
      u.cash += netUsd;
    }

    const before = u.totalRewardedVolume;
    const after = before + usdAmount;
    const steps = Math.floor(after / TRADE_REWARD_STEP) - Math.floor(before / TRADE_REWARD_STEP);

    if (steps > 0) {
      u.cash += steps * TRADE_REWARD;
    }
    u.totalRewardedVolume = after;
  }

  return { price: newPrice, qty, fee, netUsd };
}

// ---------- engine ----------
function nextEngineState(c) {
  const e = c.engine;
  const now = Date.now();

  if (c.symbol === 'FNTOKEN') {
    if (now - e.stateStart < e.stateMs) return;

    if (e.state === 'pump') {
      e.state = 'dump';
      e.stateStart = now;
      e.stateMs = 90 * 1000;
      e.dumpStartPrice = c.price;
      e.dumpTarget = e.pumpStartPrice * e.dumpTargetRatio;
      e.buyVolumeMinute = 0;
      e.sellVolumeMinute = 0;
    } else if (e.state === 'dump') {
      e.state = 'sideways';
      e.stateStart = now;
      e.stateMs = 3 * 60 * 1000;
    } else if (e.state === 'sideways') {
      e.state = 'pump';
      e.stateStart = now;
      e.stateMs = 10 * 60 * 1000;
      e.pumpStartPrice = c.price;
      e.pumpTarget = c.price * 1.35;
      e.buyVolumeMinute = 0;
      e.sellVolumeMinute = 0;
    }
    return;
  }

  if (c.id.startsWith('slow-')) {
    if (now - e.stateStart < e.stateMs) return;

    if (e.bias === 'up') {
      const seq = ['quiet', 'accumulate', 'slow_pump', 'pullback'];
      const idx = seq.indexOf(e.state);
      e.state = seq[(idx + 1) % seq.length];
    } else if (e.bias === 'down') {
      const seq = ['quiet', 'distribution', 'slow_dump', 'rebound'];
      const idx = seq.indexOf(e.state);
      e.state = seq[(idx + 1) % seq.length];
    } else {
      const seq = ['quiet', 'accumulate', 'distribution', 'slow_pump'];
      const idx = seq.indexOf(e.state);
      e.state = seq[(idx + 1) % seq.length];
    }

    e.stateStart = now;
    e.stateMs = (e.state === 'slow_pump' || e.state === 'slow_dump')
      ? 150 * 60 * 1000
      : 120 * 60 * 1000;
    return;
  }

  if (c.symbol === 'HOODC') {
    if (now - e.stateStart < e.stateMs) return;
    const seq = ['quiet', 'accumulate', 'pump', 'pullback'];
    const idx = seq.indexOf(e.state);
    e.state = seq[(idx + 1) % seq.length];
    e.stateStart = now;
    e.stateMs = e.state === 'pump' ? 70 * 60 * 1000 : 90 * 60 * 1000;
    return;
  }

  if (c.symbol === 'BLOB') {
    if (now - e.stateStart < e.stateMs) return;
    const seq = ['distribution', 'rebound', 'dump', 'quiet'];
    const idx = seq.indexOf(e.state);
    e.state = seq[(idx + 1) % seq.length];
    e.stateStart = now;
    e.stateMs = e.state === 'dump' ? 60 * 60 * 1000 : 90 * 60 * 1000;
  }
}

function coreTick() {
  for (const c of coins) {
    if (c.mode !== 'core') continue;

    nextEngineState(c);
    const e = c.engine;

    // FNTOKEN
    if (c.symbol === 'FNTOKEN') {
      const minuteBucket = Math.floor(Date.now() / 60000);

      if (e.lastMinuteBucket !== minuteBucket) {
        e.lastMinuteBucket = minuteBucket;
        e.buyVolumeMinute = 0;
        e.sellVolumeMinute = 0;
      }

      if (e.state === 'pump') {
        const targetMinuteVolume = 18000 + Math.random() * 12000;
        const targetBuy = targetMinuteVolume * 0.65;
        const targetSell = targetMinuteVolume * 0.35;

        const remainBuy = targetBuy - e.buyVolumeMinute;
        const remainSell = targetSell - e.sellVolumeMinute;

        if (remainBuy > 0 && Math.random() < 0.55) {
          const usd = Math.min(remainBuy, 200 + Math.random() * 1800);
          applyFill(c.id, 'buy', usd, null);
          e.buyVolumeMinute += usd;
        }

        if (remainSell > 0 && Math.random() < 0.45) {
          const usd = Math.min(remainSell, 200 + Math.random() * 1600);
          applyFill(c.id, 'sell', usd, null);
          e.sellVolumeMinute += usd;
        }

        if (c.price >= e.pumpTarget) {
          e.state = 'dump';
          e.stateStart = Date.now();
          e.stateMs = 90 * 1000;
          e.dumpStartPrice = c.price;
          e.dumpTarget = e.pumpStartPrice * e.dumpTargetRatio;
        }
      }

      if (e.state === 'dump') {
        const remainDrop = Math.max(0, c.price - e.dumpTarget);
        const sellSize = 1200 + Math.random() * 3500;

        if (remainDrop > 0) {
          applyFill(c.id, 'sell', sellSize, null);
        } else if (Math.random() < 0.25) {
          applyFill(c.id, 'buy', 300 + Math.random() * 1200, null);
        }
      }

      if (e.state === 'sideways') {
        if (Math.random() < 0.12) {
          const side = Math.random() < 0.65 ? 'buy' : 'sell';
          applyFill(c.id, side, 150 + Math.random() * 900, null);
        }
      }

      continue;
    }

    // 6 slow coins
    if (c.id.startsWith('slow-')) {
      let chance = 0.06;
      let side = 'buy';
      let min = 150;
      let max = 1400;

      if (e.state === 'accumulate') {
        chance = 0.22;
        side = Math.random() < 0.62 ? 'buy' : 'sell';
        min = 200;
        max = 1600;
      }

      if (e.state === 'slow_pump') {
        chance = 0.34;
        side = Math.random() < 0.60 ? 'buy' : 'sell';
        min = 250;
        max = 2000;
      }

      if (e.state === 'pullback') {
        chance = 0.26;
        side = Math.random() < 0.42 ? 'buy' : 'sell';
        min = 200;
        max = 1800;
      }

      if (e.state === 'distribution') {
        chance = 0.24;
        side = Math.random() < 0.58 ? 'sell' : 'buy';
        min = 200;
        max = 1800;
      }

      if (e.state === 'slow_dump') {
        chance = 0.36;
        side = Math.random() < 0.62 ? 'sell' : 'buy';
        min = 250;
        max = 2200;
      }

      if (e.state === 'rebound') {
        chance = 0.24;
        side = Math.random() < 0.55 ? 'buy' : 'sell';
        min = 200;
        max = 1700;
      }

      if (Math.random() < chance) {
        const usd = min + Math.random() * (max - min);
        applyFill(c.id, side, usd, null);
      }

      continue;
    }

    // HOODC
    if (c.symbol === 'HOODC') {
      let chance = 0.08;
      let side = 'buy';

      if (e.state === 'pump') {
        chance = 0.70;
        side = Math.random() < 0.65 ? 'buy' : 'sell';
      } else if (e.state === 'pullback') {
        chance = 0.45;
        side = Math.random() < 0.40 ? 'buy' : 'sell';
      } else if (e.state === 'accumulate') {
        chance = 0.30;
        side = Math.random() < 0.60 ? 'buy' : 'sell';
      }

      if (Math.random() < chance) {
        applyFill(c.id, side, 200 + Math.random() * 1800, null);
      }

      continue;
    }

    // BLOB
    if (c.symbol === 'BLOB') {
      let chance = 0.10;
      let side = 'sell';

      if (e.state === 'dump') {
        chance = 0.65;
        side = 'sell';
      } else if (e.state === 'rebound') {
        chance = 0.40;
        side = Math.random() < 0.55 ? 'buy' : 'sell';
      } else if (e.state === 'distribution') {
        chance = 0.35;
        side = Math.random() < 0.55 ? 'sell' : 'buy';
      }

      if (Math.random() < chance) {
        applyFill(c.id, side, 200 + Math.random() * 2200, null);
      }
    }
  }
}

setInterval(coreTick, 1200);

// ---------- futures ----------
function openPosition(userId, coinId, side, usdMargin, leverage) {
  const c = coins.find(x => x.id === coinId);
  if (!c) throw new Error('coin not found');
  if (!Number.isInteger(leverage) || leverage < 1 || leverage > MAX_LEVERAGE) {
    throw new Error('leverage must be 1-100');
  }

  const u = users[userId];
  if (u.cash < usdMargin) throw new Error('not enough margin');

  const price = c.price;
  const notional = usdMargin * leverage;
  const fee = notional * FEE_RATE;
  const qty = notional / price;

  u.cash -= usdMargin + fee;

  const pos = {
    id: nextPosId++,
    userId,
    coinId,
    side,
    entryPrice: price,
    qty,
    margin: usdMargin,
    leverage,
    notional,
    openTime: Date.now()
  };

  positions.push(pos);
  applyFill(coinId, side === 'long' ? 'buy' : 'sell', notional, userId);

  return pos;
}

function unrealizedPnl(pos, price) {
  const diff = pos.side === 'long'
    ? price - pos.entryPrice
    : pos.entryPrice - price;
  return diff * pos.qty;
}

function closePosition(posId, userId) {
  const idx = positions.findIndex(p => p.id === posId && p.userId === userId);
  if (idx === -1) throw new Error('position not found');

  const pos = positions[idx];
  const c = coins.find(x => x.id === pos.coinId);
  const price = c.price;

  const pnl = unrealizedPnl(pos, price);
  const closeNotional = pos.qty * price;
  const fee = closeNotional * FEE_RATE;
  const returned = pos.margin + pnl - fee;

  users[userId].cash += Math.max(0, returned);
  applyFill(pos.coinId, pos.side === 'long' ? 'sell' : 'buy', closeNotional, userId);
  positions.splice(idx, 1);

  return { pnl, returned };
}

function checkLiquidation() {
  for (const pos of [...positions]) {
    const c = coins.find(x => x.id === pos.coinId);
    const pnl = unrealizedPnl(pos, c.price);

    if (pnl <= -pos.margin * 0.9) {
      const idx = positions.indexOf(pos);
      if (idx !== -1) positions.splice(idx, 1);
    }
  }
}

setInterval(checkLiquidation, 1000);

// ---------- auth ----------
app.post('/api/register', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'missing fields' });
  if (users[username]) return res.status(400).json({ error: 'exists' });

  users[username] = makeUser(username, password);
  req.session.user = username;
  onlineSince[username] = Date.now();

  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const u = users[username];

  if (!u || u.password !== password) {
    return res.status(400).json({ error: 'bad login' });
  }

  req.session.user = username;
  onlineSince[username] = Date.now();
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const u = req.session.user;
  if (u) delete onlineSince[u];
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  const u = req.session.user;
  if (!u || !users[u]) return res.status(401).json({ error: 'not logged in' });

  res.json({
    username: u,
    cash: users[u].cash,
    isAdmin: users[u].isAdmin
  });
});

// ---------- market api ----------
function publicCoin(c) {
  const change24h = c.open24h
    ? (c.price - c.open24h) / c.open24h * 100
    : 0;

  return {
    id: c.id,
    name: c.name,
    symbol: c.symbol,
    price: c.price,
    marketCap: c.price * c.supply,
    volume24h: c.volume24h,
    change24h,
    klines: c.klines
  };
}

app.get('/api/coins', (req, res) => {
  res.json(coins.map(publicCoin));
});

app.get('/api/coins/:id', (req, res) => {
  const c = coins.find(x => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  res.json(publicCoin(c));
});

app.get('/api/trades/:id', (req, res) => {
  const list = trades.filter(t => t.coinId === req.params.id).slice(-50).reverse();
  res.json(list);
});

// ---------- spot ----------
app.post('/api/trade', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  const { coinId, side, usd } = req.body;

  try {
    const result = applyFill(coinId, side, Number(usd), u);
    res.json({ ok: true, ...result, cash: users[u].cash });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- futures ----------
app.post('/api/futures/open', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  const { coinId, side, margin, leverage } = req.body;

  try {
    const pos = openPosition(u, coinId, side, Number(margin), Number(leverage));
    res.json({ ok: true, pos, cash: users[u].cash });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/futures/close', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  try {
    const result = closePosition(Number(req.body.posId), u);
    res.json({ ok: true, ...result, cash: users[u].cash });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/positions', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  const list = positions
    .filter(p => p.userId === u)
    .map(p => {
      const c = coins.find(x => x.id === p.coinId);
      return {
        ...p,
        pnl: unrealizedPnl(p, c.price),
        price: c.price
      };
    });

  res.json(list);
});

// ---------- create coin ----------
app.post('/api/create-coin', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  const { name, symbol, price, supply } = req.body;

  if (!name || !symbol) {
    return res.status(400).json({ error: 'missing name/symbol' });
  }

  const p = Number(price);
  const s = Number(supply);

  if (!Number.isFinite(p) || p <= 0) {
    return res.status(400).json({ error: 'bad price' });
  }

  if (!Number.isFinite(s) || s <= 0) {
    return res.status(400).json({ error: 'bad supply' });
  }

  const id = 'user-' + Date.now();

  const c = addCoin({
    id,
    name: String(name).slice(0, 24),
    symbol: String(symbol).toUpperCase().slice(0, 12),
    price: p,
    supply: s,
    mode: 'passive',
    impactScale: 60000,
    drift: 0,
    volatility: 0,
    engine: null
  });

  res.json({ ok: true, coin: publicCoin(c) });
});

// ---------- online reward ----------
app.post('/api/claim-online', (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: 'login first' });

  const now = Date.now();
  const start = onlineSince[u] || now;
  const elapsed = now - start;

  if (elapsed < ONLINE_REQUIRED_MS) {
    return res.status(400).json({
      error: 'not enough online time',
      remain: ONLINE_REQUIRED_MS - elapsed
    });
  }

  users[u].cash += ONLINE_REWARD;
  onlineSince[u] = now;

  res.json({
    ok: true,
    reward: ONLINE_REWARD,
    cash: users[u].cash
  });
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.use(express.static(path.join(__dirname)));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`RUGX listening on ${PORT}`);
});
