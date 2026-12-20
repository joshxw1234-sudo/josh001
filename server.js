const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 10000;

const FEE_RATE = 0.01;
const KLINE_MS = 60_000;
const MAX_KLINES = 400;

// FNTOKEN 正式長週期；要快速預覽可臨時調小
const FNT_PUMP_MS = 3 * 60 * 60 * 1000;
const FNT_DUMP_MS = 20 * 60 * 1000;
const FNT_SIDEWAYS_MS = 2 * 60 * 60 * 1000;

app.use(express.json());
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-only-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function bucketTime(ts) {
  return Math.floor(ts / KLINE_MS) * KLINE_MS;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function rand(min, max) {
  return min + Math.random() * (max - min);
}

function round(n, d = 6) {
  const p = Math.pow(10, d);
  return Math.round(n * p) / p;
}

const users = new Map();
const coins = new Map();
const positions = new Map();
const trades = [];
const onlineSince = new Map();

function makeUser(username, password, isAdmin = false) {
  const id = crypto.randomUUID();
  users.set(id, {
    id,
    username,
    passwordHash: sha256(password),
    isAdmin,
    cash: isAdmin ? 1_000_000_000 : 10_000,
    createdAt: Date.now()
  });
  return id;
}

makeUser('930904A', 'devid345', true);

function seedKlines(c, startPrice, points) {
  const now = Date.now();
  let p = startPrice;
  const arr = [];

  for (let i = points; i > 0; i--) {
    const t = bucketTime(now - i * KLINE_MS);
    const open = p;
    const shock = (Math.random() - 0.5) * c.volatility;
    const close = Math.max(
      0.0001,
      open * (1 + c.drift / points + shock)
    );
    const high = Math.max(open, close) * (1 + Math.random() * c.volatility * 0.6);
    const low = Math.min(open, close) * (1 - Math.random() * c.volatility * 0.6);
    const volume = rand(2_000, 28_000) * (c.mode === 'core' ? 1 : 0.25);

    arr.push({
      time: Math.floor(t / 1000),
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
      volume: round(volume, 2)
    });

    p = close;
  }

  c.klines = arr;
  c.price = p;
  c.open24h = arr[Math.max(0, arr.length - 144)]?.open || startPrice;
}

function addCoin(cfg) {
  const id = crypto.randomUUID();
  const c = {
    id,
    name: cfg.name,
    symbol: cfg.symbol,
    price: cfg.startPrice,
    supply: cfg.supply,
    mode: cfg.mode,
    drift: cfg.drift || 0,
    volatility: cfg.volatility || 0.01,
    impactScale: cfg.impactScale || 50_000,
    volume24h: 0,
    marketCap: cfg.startPrice * cfg.supply,
    klines: [],
    lastTradeAt: 0,
    engine: {
      state: cfg.initialState || 'quiet',
      nextSwitch: Date.now() + (cfg.initialMs || 60_000),
      pressure: 0
    }
  };

  coins.set(id, c);
  seedKlines(c, cfg.startPrice, 180);
  return c;
}

addCoin({
  name: 'HOODC',
  symbol: 'HOODC',
  startPrice: 10.64,
  supply: 1_000_000_000,
  mode: 'core',
  initialState: 'accumulate',
  initialMs: 120_000,
  drift: 0.0025,
  volatility: 0.012,
  impactScale: 80_000
});

addCoin({
  name: 'BLOB',
  symbol: 'BLOB',
  startPrice: 10.11,
  supply: 1_000_000_000,
  mode: 'core',
  initialState: 'distribution',
  initialMs: 140_000,
  drift: -0.0028,
  volatility: 0.014,
  impactScale: 70_000
});

addCoin({
  name: 'FNTOKEN',
  symbol: 'FNTOKEN',
  startPrice: 0.88,
  supply: 1_000_000_000,
  mode: 'core',
  initialState: 'pump',
  initialMs: FNT_PUMP_MS,
  drift: 0.018,
  volatility: 0.025,
  impactScale: 25_000
});

function mergeTradeIntoKline(c, price, usd) {
  const t = bucketTime(Date.now());
  const last = c.klines[c.klines.length - 1];
  const timeSec = Math.floor(t / 1000);

  if (!last || last.time !== timeSec) {
    c.klines.push({
      time: timeSec,
      open: c.price,
      high: price,
      low: price,
      close: price,
      volume: usd
    });
    if (c.klines.length > MAX_KLINES) c.klines.shift();
  } else {
    last.high = Math.max(last.high, price);
    last.low = Math.min(last.low, price);
    last.close = price;
    last.volume += usd;
  }
}

function applyFill(coinId, side, usdAmount, userId = null) {
  const c = coins.get(coinId);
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
    id: crypto.randomUUID(),
    coinId,
    side,
    price: newPrice,
    usd: usdAmount,
    qty,
    userId,
    ts: Date.now()
  };

  trades.push(trade);
  if (trades.length > 1000) trades.shift();

  mergeTradeIntoKline(c, newPrice, usdAmount);

  if (userId) {
    const u = users.get(userId);
    if (!u) throw new Error('user not found');

    const posKey = `${userId}:${coinId}`;
    const pos = positions.get(posKey) || { qty: 0, avgCost: 0 };

    if (side === 'buy') {
      const totalCost = pos.avgCost * pos.qty + usdAmount;
      pos.qty += qty;
      pos.avgCost = totalCost / pos.qty;
      u.cash -= usdAmount;
    } else {
      pos.qty -= qty;
      u.cash += netUsd;
      if (pos.qty <= 1e-8) positions.delete(posKey);
    }

    positions.set(posKey, pos);
  }

  return trade;
}

function nextEngineState(c) {
  const now = Date.now();

  if (c.symbol === 'FNTOKEN') {
    const e = c.engine;
    if (e.state === 'pump') {
      e.state = 'dump';
      e.nextSwitch = now + FNT_DUMP_MS;
    } else if (e.state === 'dump') {
      e.state = 'sideways';
      e.nextSwitch = now + FNT_SIDEWAYS_MS;
    } else {
      e.state = 'pump';
      e.nextSwitch = now + FNT_PUMP_MS;
    }
    return;
  }

  if (c.symbol === 'HOODC') {
    const states = ['quiet', 'accumulate', 'pump', 'pullback'];
    c.engine.state = states[Math.floor(Math.random() * states.length)];
    c.engine.nextSwitch = now + rand(90_000, 220_000);
    return;
  }

  const states = ['distribution', 'rebound', 'dump', 'quiet'];
  c.engine.state = states[Math.floor(Math.random() * states.length)];
  c.engine.nextSwitch = now + rand(90_000, 240_000);
}

function coreTick() {
  const now = Date.now();

  for (const c of coins.values()) {
    if (c.mode !== 'core') continue;
    if (now >= c.engine.nextSwitch) nextEngineState(c);

    let tradeChance = 0.25;
    let size = rand(80, 900);
    let side = Math.random() > 0.5 ? 'buy' : 'sell';

    if (c.symbol === 'FNTOKEN') {
      if (c.engine.state === 'pump') {
        tradeChance = 0.85;
        side = 'buy';
        size = rand(200, 2_500);
      } else if (c.engine.state === 'dump') {
        tradeChance = 0.95;
        side = 'sell';
        size = rand(1_000, 6_000);
        c.engine.pressure = clamp(c.engine.pressure + 0.05, 0, 1);
      } else {
        tradeChance = 0.12;
        size = rand(50, 500);
        c.engine.pressure *= 0.98;
      }
    } else if (c.symbol === 'HOODC') {
      if (c.engine.state === 'pump') {
        tradeChance = 0.7;
        side = 'buy';
      } else if (c.engine.state === 'pullback') {
        tradeChance = 0.45;
        side = 'sell';
      } else if (c.engine.state === 'quiet') {
        tradeChance = 0.08;
      }
    } else if (c.symbol === 'BLOB') {
      if (c.engine.state === 'dump') {
        tradeChance = 0.65;
        side = 'sell';
      } else if (c.engine.state === 'rebound') {
        tradeChance = 0.4;
        side = 'buy';
      } else if (c.engine.state === 'quiet') {
        tradeChance = 0.1;
      }
    }

    if (Math.random() < tradeChance) {
      applyFill(c.id, side, size, null);
    }
  }
}

setInterval(coreTick, 1200);

function publicCoin(c) {
  const change24h = c.open24h
    ? ((c.price - c.open24h) / c.open24h) * 100
    : 0;

  return {
    id: c.id,
    name: c.name,
    symbol: c.symbol,
    price: c.price,
    marketCap: c.marketCap,
    volume24h: c.volume24h,
    change24h
  };
}

function slotSpin(userId, bet) {
  const u = users.get(userId);
  if (!u) throw new Error('no user');
  if (!Number.isFinite(bet) || bet < 10 || u.cash < bet) {
    throw new Error('bad bet');
  }

  u.cash -= bet;
  const roll = Math.random();
  let payout = 0;
  if (roll < 0.22) payout = bet * 4;
  u.cash += payout;

  return {
    reels: [
      Math.floor(Math.random() * 6),
      Math.floor(Math.random() * 6),
      Math.floor(Math.random() * 6)
    ],
    payout,
    balance: u.cash
  };
}

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'missing' });
  const id = makeUser(username, password, false);
  req.session.userId = id;
  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  for (const u of users.values()) {
    if (u.username === username && u.passwordHash === sha256(password)) {
      req.session.userId = u.id;
      return res.json({ ok: true, isAdmin: u.isAdmin });
    }
  }
  res.status(401).json({ error: 'bad credentials' });
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ error: 'no session' });
  res.json({ username: u.username, cash: u.cash, isAdmin: u.isAdmin });
});

app.get('/api/coins', (req, res) => {
  res.json([...coins.values()].map(publicCoin));
});

app.get('/api/coins/:id', (req, res) => {
  const c = coins.get(req.params.id);
  if (!c) return res.status(404).json({ error: 'not found' });
  res.json({ ...publicCoin(c), klines: c.klines });
});

app.get('/api/trades/:id', (req, res) => {
  const list = trades
    .filter(t => t.coinId === req.params.id)
    .slice(-30)
    .reverse();
  res.json(list);
});

app.post('/api/trade', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ error: 'login required' });

  try {
    const { coinId, side, usd } = req.body || {};
    const amount = Number(usd);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'bad amount' });
    }
    const trade = applyFill(coinId, side, amount, u.id);
    res.json({ ok: true, trade, cash: u.cash });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/positions', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ error: 'login required' });

  const list = [];
  for (const [key, p] of positions.entries()) {
    if (key.startsWith(u.id + ':')) {
      const coinId = key.split(':')[1];
      const c = coins.get(coinId);
      list.push({
        coinId,
        symbol: c?.symbol,
        qty: p.qty,
        avgCost: p.avgCost,
        value: p.qty * (c?.price || 0)
      });
    }
  }
  res.json(list);
});

app.post('/api/slot', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ error: 'login required' });
  try {
    res.json(slotSpin(u.id, Number(req.body?.bet)));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/claim-online', (req, res) => {
  const u = users.get(req.session.userId);
  if (!u) return res.status(401).json({ error: 'login required' });

  const start = onlineSince.get(u.id) || Date.now();
  onlineSince.set(u.id, start);

  if (Date.now() - start >= 30 * 60 * 1000) {
    u.cash += 100;
    onlineSince.set(u.id, Date.now());
    return res.json({ ok: true, reward: 100, cash: u.cash });
  }

  res.json({
    ok: false,
    waitMs: 30 * 60 * 1000 - (Date.now() - start)
  });
});

app.use(express.static(path.join(__dirname)));
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`RUGX listening on ${PORT}`);
});
