const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

const FEE_RATE = 0.01;
const MAINTENANCE_RATE = 0.005;
const START_CASH = 10000;
const GIFT_CODE = 'devid345';
const GIFT_AMOUNT = 1000000000;
const TRANSFER_FEE_RATE = 0.03;
const USER_DAILY_TRANSFER_MAX = 100000;

const users = {};
const sessions = {};
const coins = [];
const candles = {};
const positions = [];
const bets = [];

function rand(min, max) {
  return min + Math.random() * (max - min);
}
function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}
function hashPw(p) {
  return crypto.createHash('sha256').update(p).digest('hex');
}
function token() {
  return crypto.randomBytes(16).toString('hex');
}
function findCoin(id) {
  return coins.find(c => c.id === id);
}
function today() {
  return new Date().toISOString().slice(0, 10);
}
function available(u) {
  return Number(u.cash || 0) - Number(u.locked || 0);
}
function resetTransfer(u) {
  if (u.transferDay !== today()) {
    u.transferDay = today();
    u.transferUsedToday = 0;
  }
}

function createCoins() {
  coins.push(
    { id: 'btc', symbol: 'BTC', name: 'Bitcoin', price: 68000, open24h: 67500, impactScale: 12000000, bookDepth: 8000000, mode: 'btc' },
    { id: 'hoodc', symbol: 'HOODC', name: 'Hood', price: 10.64, open24h: 10.2, impactScale: 180000, bookDepth: 180000, mode: 'core', phase: 'quiet', phaseUntil: 0 },
    { id: 'blob', symbol: 'BLOB', name: 'Blob', price: 10.11, open24h: 10.8, impactScale: 120000, bookDepth: 120000, mode: 'core', phase: 'down', phaseUntil: 0 },
    { id: 'fntoken', symbol: 'FNTOKEN', name: 'Fn', price: 0.88, open24h: 0.82, impactScale: 60000, bookDepth: 60000, mode: 'core', phase: 'pump', phaseUntil: 0 }
  );
}

function seedCandles(c) {
  const arr = [];
  const now = Math.floor(Date.now() / 60000) * 60000;
  let p = c.price;
  for (let i = 30; i >= 1; i--) {
    const o = p;
    const drift = c.mode === 'btc' ? rand(-0.001, 0.0012) : rand(-0.006, 0.007);
    const close = Math.max(0.000001, o * (1 + drift));
    arr.push({
      t: now - i * 60000,
      o,
      h: Math.max(o, close) * (1 + rand(0, 0.004)),
      l: Math.min(o, close) * (1 - rand(0, 0.004)),
      c: close,
      v: rand(1000, 8000)
    });
    p = close;
  }
  candles[c.id] = arr;
  c.price = p;
}

function applyFill(c, price, usd) {
  c.price = price;
  const list = candles[c.id];
  if (!list) return;
  const minute = Math.floor(Date.now() / 60000) * 60000;
  const last = list[list.length - 1];
  if (!last || last.t !== minute) {
    list.push({ t: minute, o: price, h: price, l: price, c: price, v: usd });
    if (list.length > 200) list.shift();
  } else {
    last.h = Math.max(last.h, price);
    last.l = Math.min(last.l, price);
    last.c = price;
    last.v += usd;
  }
}

function buildBook(c) {
  const tick = c.price * 0.0004;
  const qtyBase = c.price > 1000 ? 0.05 : 1000;
  const asks = [];
  const bids = [];
  for (let i = 1; i <= 8; i++) {
    asks.push({ price: c.price + tick * i, qty: rand(2, 40) * qtyBase });
    bids.push({ price: c.price - tick * i, qty: rand(2, 40) * qtyBase });
  }
  return { asks, bids };
}

function walkBook(c, side, usd) {
  const book = buildBook(c);
  const levels = side === 'buy' ? book.asks : book.bids;
  let remain = usd;
  let qty = 0;
  let cost = 0;
  for (const lv of levels) {
    const lvUsd = lv.price * lv.qty;
    const take = Math.min(remain, lvUsd);
    qty += take / lv.price;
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

function pnl(p, mark) {
  return p.side === 'long'
    ? (mark - p.entry) * p.qty
    : (p.entry - mark) * p.qty;
}
function notional(p, price) {
  return p.qty * price;
}
function liqPrice(p) {
  const n = p.qty * p.entry;
  const closeFee = n * FEE_RATE;
  const maint = n * MAINTENANCE_RATE;
  if (p.side === 'long') {
    return Math.max(0, p.entry - (p.margin - maint - closeFee) / p.qty);
  }
  return p.entry + (p.margin - maint - closeFee) / p.qty;
}
function equity(p, mark) {
  const closeFee = p.qty * mark * FEE_RATE;
  return Math.max(0, p.margin + pnl(p, mark) - closeFee);
}
function settle(p, reason) {
  const c = findCoin(p.coinId);
  const mark = c ? c.price : p.entry;
  const closeFee = p.qty * mark * FEE_RATE;
  const raw = p.margin + pnl(p, mark) - closeFee;
  const returned = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const owner = users[p.userId];
  if (owner) {
    owner.cash = Math.max(0, owner.cash + returned);
    owner.locked = Math.max(0, owner.locked - p.margin);
  }
  return { returned, pnl: pnl(p, mark), closeFee, mark, reason };
}

function publicUser(u) {
  return {
    username: u.username,
    cash: u.cash,
    locked: u.locked,
    available: available(u),
    balances: u.balances,
    giftClaimed: u.giftClaimed,
    transferUsedToday: u.transferUsedToday || 0,
    transferDay: u.transferDay || today()
  };
}

function auth(req, res, next) {
  const t = req.headers.authorization?.replace('Bearer ', '');
  const name = sessions[t];
  if (!name || !users[name]) return res.status(401).json({ error: '請先登入' });
  req.username = name;
  req.user = users[name];
  next();
}

app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '帳號或密碼不能空白' });
  if (users[username]) return res.status(400).json({ error: '使用者已存在' });
  users[username] = {
    username,
    passHash: hashPw(password),
    cash: START_CASH,
    locked: 0,
    giftClaimed: false,
    balances: { USDT: START_CASH },
    transferDay: today(),
    transferUsedToday: 0
  };
  const t = token();
  sessions[t] = username;
  res.json({ ok: true, token: t, user: publicUser(users[username]) });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const u = users[username];
  if (!u || u.passHash !== hashPw(password)) {
    return res.status(400).json({ error: '帳號或密碼錯誤' });
  }
  const t = token();
  sessions[t] = username;
  res.json({ ok: true, token: t, user: publicUser(u) });
});

app.get('/api/me', auth, (req, res) => res.json(publicUser(req.user)));

app.post('/api/redeem-gift', auth, (req, res) => {
  const u = req.user;
  if (u.giftClaimed) return res.status(400).json({ error: '已經領過' });
  if (req.body?.code !== GIFT_CODE) return res.status(400).json({ error: '兌換碼錯誤' });
  u.cash = Math.max(0, u.cash + GIFT_AMOUNT);
  u.balances.USDT = u.cash;
  u.giftClaimed = true;
  res.json({ ok: true, user: publicUser(u) });
});

app.get('/api/coins', (req, res) => {
  res.json(coins.map(c => ({
    ...c,
    change24h: ((c.price - c.open24h) / c.open24h) * 100
  })));
});

app.get('/api/candles.get('/api/candles/:id', (req, res) => {
  const c = findCoin(req.params.id);
  if (!c) return res.status(404).json({ error: '找不到幣' });
  res.json(candles[c.id] || []);
});

app.get('/api/book/:id', (req, res) => {
  const c = findCoin(req.params.id);
  if (!c) return res.status(404).json({ error: '找不到幣' });
  res.json(buildBook(c));
});

app.post('/api/spot', auth, (req, res) => {
  const u = req.user;
  const { coinId, side, usd } = req.body || {};
  const c = findCoin(coinId);
  const amount = Number(usd);
  if (!c || !Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: '參數錯誤' });
  if (side !== 'buy' && side !== 'sell') return res.status(400).json({ error: '方向錯誤' });
  u.balances.USDT = Number(u.balances.USDT || 0);
  u.balances[coinId] = Number(u.balances[coinId] || 0);

  if (side === 'buy') {
    if (amount > available(u)) return res.status(400).json({ error: '資產不足' });
    const fill = walkBook(c, 'buy', amount);
    const fee = fill.cost * FEE_RATE;
    if (fill.cost + fee > available(u)) return res.status(400).json({ error: '資產不足' });
    u.cash = Math.max(0, u.cash - (fill.cost + fee));
    u.balances.USDT = u.cash;
    u.balances[coinId] += fill.qty;
    return res.json({ ok: true, avgPrice: fill.avg, qty: fill.qty, fee, balances: u.balances });
  }

  const fill = walkBook(c, 'sell', amount);
  if (fill.qty > u.balances[coinId]) return res.status(400).json({ error: '幣不足' });
  const fee = fill.cost * FEE_RATE;
  const net = fill.cost - fee;
  u.balances[coinId] -= fill.qty;
  u.cash = Math.max(0, u.cash + net);
  u.balances.USDT = u.cash;
  res.json({ ok: true, avgPrice: fill.avg, qty: fill.qty, fee, balances: u.balances });
});

app.post('/api/position', auth, (req, res) => {
  const u = req.user;
  const { coinId, side, margin, leverage } = req.body || {};
  const c = findCoin(coinId);
  const m = Number(margin);
  const lev = clamp(Number(leverage) || 1, 1, 100);
  if (!c || !Number.isFinite(m) || m <= 0) return res.status(400).json({ error: '參數錯誤' });
  if (side !== 'long' && side !== 'short') return res.status(400).json({ error: '方向錯誤' });
  if (m > available(u)) return res.status(400).json({ error: '資產不足' });

  const notionalValue = m * lev;
  const fill = walkBook(c, side === 'long' ? 'buy' : 'sell', notionalValue);
  const openFee = fill.cost * FEE_RATE;
  if (m + openFee > available(u)) return res.status(400).json({ error: '資產不足' });

  u.locked += m;
  u.cash = Math.max(0, u.cash - openFee);

  const p = {
    userId: u.username,
    coinId,
    side,
    entry: fill.avg,
    qty: fill.qty,
    margin: m,
    leverage: lev,
    openedAt: Date.now()
  };
  p.liqPrice = liqPrice(p);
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
        pnl: pnl(p, mark),
        equity: equity(p, mark),
        maintenance: notional(p, mark) * MAINTENANCE_RATE,
        liqPrice: p.liqPrice
      };
    });
  res.json(list);
});

app.post('/api/close-position', auth, (req, res) => {
  const i = positions.findIndex(p => p.userId === req.username && p.coinId === req.body.coinId);
  if (i < 0) return res.status(404).json({ error: '找不到倉位' });
  const p = positions[i];
  const result = settle(p, 'manual');
  positions.splice(i, 1);
  res.json({ ok: true, ...result, cash: req.user.cash });
});

function rollSlot() {
  const symbols = ['7', '★', '◆', '●'];
  const reels = [];
  for (let i = 0; i < 5; i++) reels.push(symbols[Math.floor(Math.random() * symbols.length)]);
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
  if (bet > available(u)) return res.status(400).json({ error: '資產不足' });
  u.locked += bet;
  const r = rollSlot();
  const id = crypto.randomBytes(8).toString('hex');
  bets.push({ id, user: u.username, bet, reels: r.reels, mult: r.mult, settled: false });
  res.json({ ok: true, id, reels: r.reels });
});

app.post('/api/slot/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b) return res.status(400).json({ error: '找不到注單' });
  if (b.settled) return res.status(400).json({ error: '已結算' });
  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);
  let payout = 0;
  let profit = 0;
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

function cardValue(r) {
  if (r === 'A') return 1;
  if (r === '0' || r === 'J' || r === 'Q' || r === 'K') return 0;
  return Number(r);
}
function makeShoe() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'J', 'Q', 'K'];
  const deck = [];
  for (let d = 0; d < 8; d++)
    for (const s of suits)
      for (const r of ranks) deck.push({ r, s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}
function sumCards(cards) {
  return cards.reduce((s, c) => s + cardValue(c.r), 0) % 10;
}
function dealBac() {
  const shoe = makeShoe();
  const draw = () => shoe.pop();
  const player = [draw(), draw()];
  const banker = [draw(), draw()];
  let pp = sumCards(player);
  let bp = sumCards(banker);
  let third = null;
  if (pp < 8 && bp < 8) {
    if (pp <= 5) {
      third = draw();
      player.push(third);
      pp = sumCards(player);
    }
    if (!third) {
      if (bp <= 5) banker.push(draw());
    } else {
      const tv = cardValue(third.r);
      if (bp <= 2) banker.push(draw());
      else if (bp === 3 && tv !== 8) banker.push(draw());
      else if (bp === 4 && tv >= 2 && tv <= 7) banker.push(draw());
      else if (bp === 5 && tv >= 4 && tv <= 7) banker.push(draw());
      else if (bp === 6 && (tv === 6 || tv === 7)) banker.push(draw());
    }
    bp = sumCards(banker);
  }
  let result = 'tie';
  if (pp > bp) result = 'player';
  else if (bp > pp) result = 'banker';
  return { player, banker, p: pp, b: bp, result };
}

app.post('/api/bac/start', auth, (req, res) => {
  const u = req.user;
  const bet = Number(req.body?.bet);
  const pick = req.body?.pick;
  if (!Number.isFinite(bet) || bet <= 0) return res.status(400).json({ error: '下注錯誤' });
  if (pick !== 'player' && pick !== 'banker' && pick !== 'tie') return res.status(400).json({ error: '請選莊閒和' });
  if (bet > available(u)) return res.status(400).json({ error: '資產不足' });
  u.locked += bet;
  const d = dealBac();
  const id = crypto.randomBytes(8).toString('hex');
  bets.push({ id, user: u.username, bet, pick, ...d, settled: false });
  res.json({ ok: true, id, ...d });
});

app.post('/api/bac/settle', auth, (req, res) => {
  const b = bets.find(x => x.id === req.body?.id && x.user === req.username);
  if (!b) return res.status(400).json({ error: '找不到注單' });
  if (b.settled) return res.status(400).json({ error: '已結算' });
  const u = req.user;
  u.locked = Math.max(0, u.locked - b.bet);
  let mult = 0;
  if (b.result === b.pick) mult = b.pick === 'tie' ? 9 : 2;
  let payout = 0;
  let profit = 0;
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

app.post('/api/transfer', auth, (req, res) => {
  const s = req.user;
  const { to, amount } = req.body || {};
  const amt = Number(amount);
  if (!to || !Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: '參數錯誤' });
  if (to === s.username) return res.status(400).json({ error: '不能轉自己' });
  const r = users[to];
  if (!r) return res.status(400).json({ error: '收件者不存在' });
  resetTransfer(s);
  const fee = amt * TRANSFER_FEE_RATE;
  const total = amt + fee;
  if (total > available(s)) return res.status(400).json({ error: '資產不足' });
  if (s.transferUsedToday + total > USER_DAILY_TRANSFER_MAX) return res.status(400).json({ error: '超過上限' });
  s.cash = Math.max(0, s.cash - total);
  s.balances.USDT = s.cash;
  s.transferUsedToday += total;
  r.cash = Math.max(0, r.cash + amt);
  r.balances.USDT = r.cash;
  res.json({ ok: true, sent: amt, fee, totalDebit: total, user: publicUser(s) });
});

app.get('/api/transfer/info', auth, (req, res) => {
  const u = req.user;
  resetTransfer(u);
  res.json({
    feeRate: TRANSFER_FEE_RATE,
    dailyMax: USER_DAILY_TRANSFER_MAX,
    usedToday: u.transferUsedToday,
    remaining: USER_DAILY_TRANSFER_MAX - u.transferUsedToday
  });
});

function updatePhase(c) {
  const now = Date.now();
  if (now < c.phaseUntil) return;
  if (c.id === 'hoodc') {
    const phases = [
      { name: 'quiet', ms: rand(20000, 40000) },
      { name: 'accumulate', ms: rand(30000, 60000) },
      { name: 'pump', ms: rand(25000, 45000) },
      { name: 'pullback', ms: rand(15000, 30000) }
    ];
    const i = phases.findIndex(p => p.name === c.phase);
    const next = phases[(i + 1) % phases.length];
    c.phase = next.name;
    c.phaseUntil = now + next.ms;
  } else if (c.id === 'blob') {
    c.phase = Math.random() > 0.25 ? 'down' : 'rebound';
    c.phaseUntil = now + rand(20000, 50000);
  } else if (c.id === 'fntoken') {
    const phases = ['pump', 'dump', 'sideways'];
    const i = phases.indexOf(c.phase);
    const next = phases[(i + 1) % phases.length];
    c.phase = next;
    if (next === 'pump') c.phaseUntil = now + rand(60000, 120000);
    else if (next === 'dump') c.phaseUntil = now + rand(20000, 40000);
    else c.phaseUntil = now + rand(40000, 80000);
  }
}

function background(c) {
  if (c.mode === 'passive') return;
  updatePhase(c);
  let usd;
  let bias = 0.5;
  if (c.mode === 'btc') {
    usd = rand(250000, 1150000);
  } else if (c.phase === 'pump' || c.phase === 'accumulate') {
    usd = rand(5000, 45000);
    bias = 0.75;
  } else if (c.phase === 'dump' || c.phase === 'down') {
    usd = rand(5000, 40000);
    bias = 0.25;
  } else if (c.phase === 'sideways' || c.phase === 'quiet') {
    usd = rand(1000, 12000);
  } else {
    usd = rand(2000, 25000);
    bias = 0.45;
  }
  const side = Math.random() < bias ? 'buy' : 'sell';
  walkBook(c, side, usd);
  if (c.mode === 'core') {
    c.price = clamp(c.price, c.open24h * 0.5, c.open24h * 1.5);
  }
}

setInterval(() => {
  for (const c of coins) background(c);
  for (const p of [...positions]) {
    const c = findCoin(p.coinId);
    if (!c) continue;
    const mark = c.price;
    const eq = equity(p, mark);
    const maint = notional(p, mark) * MAINTENANCE_RATE;
    const hit =
      (p.side === 'long' && mark <= p.liqPrice) ||
      (p.side === 'short' && mark >= p.liqPrice) ||
      eq <= maint;
    if (hit) {
      settle(p, 'liquidation');
      const i = positions.indexOf(p);
      if (i >= 0) positions.splice(i, 1);
    }
  }
}, 1000);

createCoins();
coins.forEach(seedCandles);

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('running on', PORT));
