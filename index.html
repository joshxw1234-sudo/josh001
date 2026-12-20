const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const FEE = 0.01;
const MAINTENANCE_RATE = 0.005;
const GIFT_CODE = 'devid345';
const GIFT_AMOUNT = 1_000_000_000;
const START_CASH = 10_000;

const users = {};
const sessions = {};
const positions = [];
const bets = [];

function rnd(min, max) {
  return min + Math.random() * (max - min);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function hash(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

const coins = [
  { id: 'btc', symbol: 'BTC', name: 'Bitcoin', price: 68000, open24h: 67500, impactScale: 12_000_000, mode: 'btc' },
  { id: 'hoodc', symbol: 'HOODC', name: 'Hood Coin', price: 10.64, open24h: 10.20, impactScale: 180_000, mode: 'core' },
  { id: 'blob', symbol: 'BLOB', name: 'Blob', price: 10.11, open24h: 10.80, impactScale: 120_000, mode: 'core' },
  { id: 'fntoken', symbol: 'FNTOKEN', name: 'Fn Token', price: 0.88, open24h: 0.82, impactScale: 60_000, mode: 'core' }
];

function findCoin(id) {
  return coins.find(c => c.id === id);
}

function buildBook(c) {
  const tick = c.price * 0.0004;
  const asks = [];
  const bids = [];
  const qtyScale = c.price > 1000 ? 0.05 : 1000;

  for (let i = 1; i <= 8; i++) {
    asks.push({ price: c.price + tick * i, qty: rnd(2, 40) * qtyScale });
    bids.push({ price: c.price - tick * i, qty: rnd(2, 40) * qtyScale });
  }
  return { asks, bids };
}

function walkBook(c, side, usd) {
  const book = buildBook(c);
  const levels = side === 'buy' ? book.asks : book.bids;
  let remain = usd;
  let qty = 0;
  let cost = 0;

  for (const l of levels) {
    const levelUsd = l.price * l.qty;
    const take = Math.min(remain, levelUsd);
    const takeQty = take / l.price;
    qty += takeQty;
    cost += take;
    remain -= take;
    if (remain <= 0.0001) break;
  }

  const avg = qty > 0 ? cost / qty : c.price;
  const impact = c.mode === 'btc'
    ? (cost / c.impactScale) * 0.0008
    : (cost / c.impactScale) * 0.01;

  if (side === 'buy') c.price = avg * (1 + impact);
  else c.price = avg * (1 - impact);

  c.price = Math.max(0.000001, c.price);
  return { avg, qty, cost, slippage: Math.abs(avg - c.price) / c.price };
}

function unrealizedPnl(p, mark) {
  return p.side === 'long'
    ? (mark - p.entry) * p.qty
    : (p.entry - mark) * p.qty;
}

function positionNotional(p, price) {
  return p.qty * price;
}

function calcLiq(p) {
  const maint = positionNotional(p, p.entry) * MAINTENANCE_RATE;
  const usable = p.margin;

  if (p.side === 'long') {
    return Math.max(0, p.entry - (usable - maint) / p.qty);
  }
  return p.entry + (usable - maint) / p.qty;
}

function positionEquity(p, mark) {
  const pnl = unrealizedPnl(p, mark);
  const closeFee = positionNotional(p, mark) * FEE;
  return Math.max(0, p.margin + pnl - closeFee);
}

// 只結算，不在這裡再產生一次成交，避免重複改價
function settlePosition(p, reason) {
  const c = findCoin(p.coinId);
  const mark = c ? c.price : p.entry;
  const pnl = unrealizedPnl(p, mark);
  const closeFee = positionNotional(p, mark) * FEE;

  let returned = p.margin + pnl - closeFee;
  returned = Number.isFinite(returned) ? Math.max(0, returned) : 0;

  const u = users[p.userId];
  if (u) {
    u.cash = Math.max(0, u.cash + returned);
    u.locked = Math.max(0, u.locked - p.margin);
  }

  return { returned, pnl, closeFee, mark, reason };
}

function publicUser(u) {
  return {
    username: u.username,
    cash: u.cash,
    locked: u.locked,
    available: u.cash - u.locked,
    balances: u.balances,
    giftClaimed: u.giftClaimed
  };
}

function auth(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  const username = sessions[token];

  if (!username || !users[username]) {
    return res.status(401).json({ error: '請先登入' });
  }

  req.username = username;
  req.user = users[username];
  next();
}

app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: '參數錯誤' });
  }
  if (users[username]) {
    return res.status(400).json({ error: '使用者已存在' });
  }

  users[username] = {
    username,
    passHash: hash(password),
    cash: START_CASH,
    locked: 0,
    giftClaimed: false,
    balances: { USDT: START_CASH }
  };

  const token = crypto.randomBytes(16).toString('hex');
  sessions[token] = username;
  res.json({ ok: true, token, user: publicUser(users[username]) });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = users[username];

  if (!u || u.passHash !== hash(password)) {
    return res.status(400).json({ error: '帳號或密碼錯誤' });
  }

  const token = crypto.randomBytes(16).toString('hex');
  sessions[token] = username;
  res.json({ ok: true, token, user: publicUser(u) });
});

app.get('/api/me', auth, (req, res) => {
  res.json(publicUser(req.user));
});

app.post('/api/redeem-gift', auth, (req, res) => {
  const u = req.user;

  if (u.giftClaimed) {
    return res.status(400).json({ error: '已領取過' });
  }
  if (req.body?.code !== GIFT_CODE) {
    return res.status(400).json({ error: '兌換碼錯誤' });
  }

  u.cash = Math.max(0, u.cash + GIFT_AMOUNT);
  u.balances.USDT = u.cash;
  u.giftClaimed = true;

  res.json({ ok: true, message: '已兌換', user: publicUser(u) });
});

app.get('/api/coins', (req, res) => {
  res.json(coins.map(c => ({
    ...c,
    change24h: (c.price - c.open24h) / c.open24h * 100
  })));
});

app.get('/api/book/:id', (req, res) => {
  const c = findCoin(req.params.id);
  if (!c) return res.status(404).json({ error: '無此幣' });
  res.json(buildBook(c));
});

app.post('/api/position', auth, (req, res) => {
  const u = req.user;
  const { coinId, side, margin, leverage } = req.body || {};
  const c = findCoin(coinId);
  const m = Number(margin);
  const lev = clamp(Number(leverage) || 1, 1, 100);

  if (!c || !Number.isFinite(m) || m <= 0) {
    return res.status(400).json({ error: '參數錯誤' });
  }
  if (side !== 'long' && side !== 'short') {
    return res.status(400).json({ error: '方向錯誤' });
  }

  const available = u.cash - u.locked;
  if (m > available) {
    return res.status(400).json({ error: '資產不足' });
  }

  const notional0 = m * lev;
  const f = walkBook(c, side === 'long' ? 'buy' : 'sell', notional0);
  const openFee = f.cost * FEE;

  if (openFee > available) {
    return res.status(400).json({ error: '資產不足' });
  }

  u.locked += m;
  u.cash = Math.max(0, u.cash - openFee);

  const p = {
    userId: u.username,
    coinId,
    side,
    entry: f.avg,
    qty: f.qty,
    margin: m,
    leverage: lev,
    openedAt: Date.now()
  };

  p.liqPrice = calcLiq(p);
  positions.push(p);

  res.json({
    ok: true,
    entry: p.entry,
    qty: p.qty,
    liqPrice: p.liqPrice,
    openFee
  });
});

app.get('/api/positions', auth, (req, res) => {
  const list = positions
    .filter(p => p.userId === req.username)
    .map(p => {
      const c = findCoin(p.coinId);
      const mark = c.price;
      return {
        ...p,
        markPrice: mark,
        pnl: unrealizedPnl(p, mark),
        equity: positionEquity(p, mark),
        maintenance: positionNotional(p, mark) * MAINTENANCE_RATE,
        liqPrice: p.liqPrice
      };
    });

  res.json(list);
});

app.post('/api/close-position', auth, (req, res) => {
  const i = positions.findIndex(
    p => p.userId === req.username && p.coinId === req.body.coinId
  );

  if (i < 0) return res.status(404).json({ error: '無倉位' });

  const p = positions[i];
  const out = settlePosition(p, 'manual');
  positions.splice(i, 1);

  res.json({ ok: true, ...out, cash: req.user.cash });
});

function rollSlot5() {
  const symbols = ['7', '★', '◆', '●'];
  const reels = [];

  for (let i = 0; i < 5; i++) {
    reels.push(symbols[Math.floor(Math.random() * symbols.length)]);
  }

  let mult = 0;
  for (let i = 0; i < 5; i++) {
    let run = 1;
    for (let j = i + 1; j < 5 && reels[j] === reels[i]; j++) run++;
    if (run >= 2) mult = Math.max(mult, [0, 2, 3, 4, 50][run]);
  }

  return { reels, mult };
}

app.post('/api/slot/start', auth, (req, res) => {
  const u = req.user;
  const bet = Number(req.body?.bet);

  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ error: '下注錯誤' });
  }
  if (bet > u.cash - u.locked) {
    return res.status(400).json({ error: '資產不足' });
  }

  u.locked += bet;
  const result = rollSlot5();
  const id = crypto.randomBytes(8).toString('hex');

  bets.push({
    id,
    user: u.username,
    bet,
    ...result,
    settled: false
  });

  res.json({ ok: true, id, reels: result.reels });
});

app.post('/api/slot/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b || b.settled) {
    return res.status(400).json({ error: '無此注單' });
  }

  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);

  // 贏的派彩是「盈利」，本金已在 locked 釋放，不能再把本金加一次
  const profit = b.bet * b.mult;
  u.cash = Math.max(0, u.cash + profit);
  b.settled = true;

  res.json({
    ok: true,
    mult: b.mult,
    profit,
    returned: b.bet + profit,
    cash: u.cash
  });
});

function dealBac() {
  const deck = [];
  for (let i = 0; i < 8; i++) {
    ['A', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'J', 'Q', 'K'].forEach(v => {
      deck.push(v);
    });
  }

  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  const val = v => v === 'A'
    ? 1
    : (['0', 'J', 'Q', 'K'].includes(v) ? 0 : Number(v));

  const draw = () => deck.pop();
  const sum = arr => arr.reduce((s, v) => s + val(v), 0) % 10;

  const player = [draw(), draw()];
  const banker = [draw(), draw()];
  let p = sum(player);
  let b = sum(banker);

  if (p < 8 && b < 8) {
    if (p <= 5) player.push(draw());
    p = sum(player);

    const third = player[2];
    if (b <= 2) banker.push(draw());
    else if (b === 3 && third !== '8') banker.push(draw());
    else if (b === 4 && ['2', '3', '4', '5', '6', '7'].includes(third)) banker.push(draw());
    else if (b === 5 && ['4', '5', '6', '7'].includes(third)) banker.push(draw());
    else if (b === 6 && ['6', '7'].includes(third)) banker.push(draw());

    b = sum(banker);
  }

  let result = 'tie';
  if (p > b) result = 'player';
  else if (b > p) result = 'banker';

  return { player, banker, p, b, result };
}

app.post('/api/bac/start', auth, (req, res) => {
  const u = req.user;
  const bet = Number(req.body?.bet);
  const pick = req.body?.pick;

  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ error: '下注錯誤' });
  }
  if (!['player', 'banker', 'tie'].includes(pick)) {
    return res.status(400).json({ error: '選項錯誤' });
  }
  if (bet > u.cash - u.locked) {
    return res.status(400).json({ error: '資產不足' });
  }

  u.locked += bet;
  const deal = dealBac();
  const id = crypto.randomBytes(8).toString('hex');

  bets.push({
    id,
    user: u.username,
    bet,
    pick,
    ...deal,
    settled: false
  });

  res.json({ ok: true, id, ...deal });
});

app.post('/api/bac/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b || b.settled) {
    return res.status(400).json({ error: '無此注單' });
  }

  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);

  let mult = 0;
  if (b.result === b.pick) {
    if (b.pick === 'tie') mult = 9;
    else mult = 2;
  }

  const profit = b.bet * mult;
  u.cash = Math.max(0, u.cash + profit);
  b.settled = true;

  res.json({
    ok: true,
    mult,
    profit,
    returned: b.bet + profit,
    cash: u.cash
  });
});

setInterval(() => {
  for (const c of coins) {
    const drift = c.mode === 'btc'
      ? rnd(-0.0008, 0.0009)
      : rnd(-0.004, 0.005);

    c.price = Math.max(0.price = Math.max(0.000001, c.price * (1 + drift));
  }

  for (const p of [...positions]) {
    const c = findCoin(p.coinId);
    if (!c) continue;

    const mark = c.price;
    const equity = positionEquity(p, mark);
    const maint = positionNotional(p, mark) * MAINTENANCE_RATE;

    const hit =
      (p.side === 'long' && mark <= p.liqPrice) ||
      (p.side === 'short' && mark >= p.liqPrice) ||
      equity <= maint;

    if (hit) {
      settlePosition(p, 'liquidation');
      const i = positions.indexOf(p);
      if (i >= 0) positions.splice(i, 1);
    }
  }
}, 1000);

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('paper exchange on', PORT);
});
