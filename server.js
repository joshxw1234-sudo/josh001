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
const candles = {};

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
  { id: 'btc', symbol: 'BTC', name: 'Bitcoin', price: 68000, open24h: 67500, impactScale: 12000000, mode: 'btc' },
  { id: 'hoodc', symbol: 'HOODC', name: 'Hood Coin', price: 10.64, open24h: 10.20, impactScale: 180000, mode: 'core' },
  { id: 'blob', symbol: 'BLOB', name: 'Blob', price: 10.11, open24h: 10.80, impactScale: 120000, mode: 'core' },
  { id: 'fntoken', symbol: 'FNTOKEN', name: 'Fn Token', price: 0.88, open24h: 0.82, impactScale: 60000, mode: 'core' }
];

function findCoin(id) {
  return coins.find(c => c.id === id);
}

// ---------- K 棒：由成交推動 ----------
function initCandles(c) {
  const arr = [];
  let p = c.price;
  const now = Math.floor(Date.now() / 60000) * 60000;
  for (let i = 30; i >= 1; i--) {
    const o = p;
    const drift = c.mode === 'btc' ? rnd(-0.001, 0.0012) : rnd(-0.006, 0.007);
    const cl = Math.max(0.000001, o * (1 + drift));
    const h = Math.max(o, cl) * (1 + rnd(0, 0.004));
    const l = Math.min(o, cl) * (1 - rnd(0, 0.004));
    arr.push({
      t: now - i * 60000,
      o,
      h,
      l,
      c: cl,
      v: rnd(1000, 8000)
    });
    p = cl;
  }
  candles[c.id] = arr;
  c.price = p;
}
coins.forEach(initCandles);

function applyFill(c, price, usd) {
  c.price = price;
  const arr = candles[c.id];
  if (!arr) return;
  const minute = Math.floor(Date.now() / 60000) * 60000;
  let last = arr[arr.length - 1];
  if (!last || last.t !== minute) {
    arr.push({ t: minute, o: price, h: price, l: price, c: price, v: usd });
    if (arr.length > 200) arr.shift();
  } else {
    last.h = Math.max(last.h, price);
    last.l = Math.min(last.l, price);
    last.c = price;
    last.v += usd;
  }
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
    qty += take / l.price;
    cost += take;
    remain -= take;
    if (remain <= 0.0001) break;
  }
  const avg = qty > 0 ? cost / qty : c.price;
  const impact = c.mode === 'btc'
    ? (cost / c.impactScale) * 0.0008
    : (cost / c.impactScale) * 0.01;
  const next = side === 'buy' ? avg * (1 + impact) : avg * (1 - impact);
  applyFill(c, Math.max(0.000001, next), cost);
  return { avg, qty, cost, slippage: Math.abs(avg - c.price) / c.price };
}

// ---------- 合約 ----------
function unrealizedPnl(p, mark) {
  return p.side === 'long'
    ? (mark - p.entry) * p.qty
    : (p.entry - mark) * p.qty;
}
function positionNotional(p, price) {
  return p.qty * price;
}
function calcLiq(p) {
  const notional = p.qty * p.entry;
  const closeFee = notional * FEE;
  const maintenance = notional * MAINTENANCE_RATE;
  if (p.side === 'long') {
    return Math.max(0, p.entry - (p.margin - maintenance - closeFee) / p.qty);
  }
  return p.entry + (p.margin - maintenance - close.margin - maintenance - closeFee) / p.qty;
}
function positionEquity(p, mark) {
  const pnl = unrealizedPnl(p, mark);
  const closeFee = p.qty * mark * FEE;
  return Math.max(0, p.margin + pnl - closeFee);
}
function settlePosition(p, reason) {
  const c = findCoin(p.coinId);
  const mark = c ? c.price : p.entry;
  const pnl = unrealizedPnl(p, mark);
  const closeFee = p.qty * mark * FEE;
  const returned = Number.isFinite(p.margin + pnl - closeFee)
    ? Math.max(0, p.margin + pnl - closeFee) : 0;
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
  if (!username || !users[username]) return res.status(401).json({ error: '請先登入' });
  req.username = username;
  req.user = users[username];
  next();
}

// ---------- 帳號 ----------
app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '參數錯誤' });
  if (users[username]) return res.status(400).json({ error: '使用者已存在' });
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

app.get('/api/me', auth, (req, res) => res.json(publicUser(req.user)));

app.post('/api/redeem-gift', auth, (req, res) => {
  const u = req.user;
  if (u.giftClaimed) return res.status(400).json({ error: '已領取過' });
  if (req.body?.code !== GIFT_CODE) return res.status(400).json({ error: '兌換碼錯誤' });
  u.cash = Math.max(0, u.cash + GIFT_AMOUNT);
  u.balances.USDT = u.cash;
  u.giftClaimed = true;
  res.json({ ok: true, message: '已兌換', user: publicUser(u) });
});

// ---------- 行情 ----------
app.get('/api/coins', (req, res) => {
  res.json(coins.map(c => ({
    ...c,
    change24h: (c.price - c.open24h) / c.open24h * 100
  })));
});

app.get('/api/candles/:id', (req, res) => {
  const c = findCoin(req.params.id);
  if (!c) return res.status(404).json({ error: '無此幣' });
  res.json(candles[c.id] || []);
});

app.get('/api/book/:id', (req, res) => {
  const c = findCoin(req.params.id);
  if (!c) return res.status(404).json({ error: '無此幣' });
  res.json(buildBook(c));
});

// ---------- 現貨 ----------
app.post('/api/spot', auth, (req, res) => {
  const u = req.user;
  const { coinId, side, usd } = req.body || {};
  const c = findCoin(coinId);
  const amount = Number(usd);
  if (!c || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: '參數錯誤' });
  }
  if (!['buy', 'sell'].includes(side)) {
    return res.status(400).json({ error: '方向錯誤' });
  }
  u.balances.USDT = Number(u.balances.USDT || 0);
  u.balances[coinId] = Number(u.balances[coinId] || 0);

  if (side === 'buy') {
    const available = u.cash - u.locked;
    if (amount > available) return res.status(400).json({ error: '資產不足' });
    const f = walkBook(c, 'buy', amount);
    const fee = f.cost * FEE;
    if (f.cost + fee > available) return res.status(400).json({ error: '資產不足' });
    u.cash = Math.max(0, u.cash - (f.cost + fee));
    u.balances.USDT = u.cash;
    u.balances[coinId] += f.qty;
    return res.json({ ok: true, avgPrice: f.avg, qty: f.qty, fee, balances: u.balances });
  }

  const f = walkBook(c, 'sell', amount);
  if (f.qty > u.balances[coinId]) return res.status(400).json({ error: '幣不足' });
  const fee = f.cost * FEE;
  const net = f.cost - fee;
  u.balances[coinId] -= f.qty;
  u.cash = Math.max(0, u.cash + net);
  u.balances.USDT = u.cash;
  res.json({ ok: true, avgPrice: f.avg, qty: f.qty, fee, balances: u.balances });
});

// ---------- 合約 ----------
app.post('/api/position', auth, (req, res) => {
  const u = req.user;
  const { coinId, side, margin, leverage } = req.body || {};
  const c = findCoin(coinId);
  const m = Number(margin);
  const lev = clamp(Number(leverage) || 1, 1, 100);
  if (!c || !Number.isFinite(m) || m <= 0) return res.status(400).json({ error: '參數錯誤' });
  if (!['long', 'short'].includes(side)) return res.status(400).json({ error: '方向錯誤' });

  const available = u.cash - u.locked;
  if (m > available) return res.status(400).json({ error: '資產不足' });

  const notional = m * lev;
  const f = walkBook(c, side === 'long' ? 'buy' : 'sell', notional);
  const openFee = f.cost * FEE;
  if (m + openFee > available) return res.status(400).json({ error: '資產不足' });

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

  res.json({ ok: true, entry: p.entry, qty: p.qty, liqPrice: p.liqPrice, openFee });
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

// ---------- 老虎機 ----------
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
  if (!Number.isFinite(bet) || bet <= 0) return res.status(400).json({ error: '下注錯誤' });
  if (bet > u.cash - u.locked) return res.status(400).json({ error: '資產不足' });
  u.locked += bet;
  const result = rollSlot5();
  const id = crypto.randomBytes(8).toString('hex');
  bets.push({ id, user: u.username, bet, ...result, settled: false });
  res.json({ ok: true, id, reels: result.reels });
});

app.post('/api/slot/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b) return res.status(400).json({ error: '無此注單' });
  if (b.settled) return res.status(400).json({ error: '已結算' });
  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);
  let payout = 0, profit = 0;
  if (b.mult > 0) {
    payout = b.bet * b.mult;
    profit = payout - b.bet;
    u.cash = Math.max(0, u.cash + payout);
  } else {
    u.cash = Math.max(0, u.cash - b.bet);
    profit = -b.bet;
  }
  b.settled = true;
  res.json({ ok: true, mult: b.mult, profit, returned: payout, cash: u.cash });
});

// ---------- 百家樂 ----------
function cardVal(v) {
  if (v === 'A') return 1;
  if (v === '0' || v === 'J' || v === 'Q' || v === 'K') return 0;
  return Number(v);
}
function makeShoe() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'J', 'Q', 'K'];
  const deck = [];
  for (let d = 0; d < 8; d++)
    for (const s of suits)
      for (const r of ranks)
        deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
function sumCards(arr) {
  return arr.reduce((a, c) => a + cardVal(c.r), 0) % 10;
}
function dealBaccarat() {
  const shoe = makeShoe();
  const draw = () => shoe.pop();
  const player = [draw(), draw()];
  const banker = [draw(), draw()];
  let p = sumCards(player);
  let b = sumCards(banker);
  let playerThird = null;

  if (p < 8 && b < 8) {
    if (p <= 5) {
      playerThird = draw();
      player.push(playerThird);
      p = sumCards(player);
    }
    if (!playerThird) {
      if (b <= 5) banker.push(draw());
    } else {
      const t = cardVal(playerThird.r);
      if (b <= 2) banker.push(draw());
      else if (b === 3 && t !== 8) banker.push(draw());
      else if (b === 4 && t >= 2 && t <= 7) banker.push(draw());
      else if (b === 5 && t >= 4 && t <= 7) banker.push(draw());
      else if (b === 6 && (t === 6 || t === 7)) banker.push(draw());
    }
    b = sumCards(banker);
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
  if (!Number.isFinite(bet) || bet <= 0) return res.status(400).json({ error: '下注錯誤' });
  if (!['player', 'banker', 'tie'].includes(pick)) return res.status(400).json({ error: '選項錯誤' });
  if (bet > u.cash - u.locked) return res.status(400).json({ error: '資產不足' });
  u.locked += bet;
  const deal = dealBaccarat();
  const id = crypto.randomBytes(8).toString('hex');
  bets.push({ id, user: u.username, bet, pick, ...deal, settled: false });
  res.json({ ok: true, id, ...deal });
});

app.post('/api/bac/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b) return res.status(400).json({ error: '無此注單' });
  if (b.settled) return res.status(400).json({ error: '已結算' });
  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);
  let mult = 0;
  if (b.result === b.pick) mult = b.pick === 'tie' ? 9 : 2;
  let payout = 0, profit = 0;
  if (mult > 0) {
    payout = b.bet * mult;
    profit = payout - b.bet;
    u.cash = Math.max(0, u.cash + payout);
  } else {
    u.cash = Math.max(0, u.cash - b.bet);
    profit = -b.bet;
  }
  b.settled = true;
  res.json({ ok: true, result: b.result, mult, profit, returned: payout, cash: u.cash });
});

// ---------- 後台模擬成交 ----------
setInterval(() => {
  for (const c of coins) {
    if (c.mode === 'passive') continue;
    const usd = c.mode === 'btc' ? rnd(250000, 1150000) : rnd(2000, 25000);
    const side = Math.random() > 0.5 ? 'buy' : 'sell';
    walkBook(c, side, usd);
    if (c.mode === 'core') {
      c.price = clamp(c.price, c.open24h * 0.5, c.open24h * 1.5);
    }
  }

  for (const p of [...positions]) {
    const c = findCoin(p.coinId);
    if (!c) continue;
    const mark = c.price;
    const equity = positionEquity(p, mark);
    const maintenance = positionNotional(p, mark) * MAINTENANCE_RATE;
    const hit =
      (p.side === 'long' && mark <= p.liqPrice) ||
      (p.side === 'short' && mark >= p.liqPrice) ||
      equity <= maintenance;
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
app.listen(PORT, () => console.log('paper exchange on', PORT));
