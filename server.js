const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

// ============================================================
// 1. 常數
// ============================================================
const FEE_RATE = 0.01;
const MAINTENANCE_RATE = 0.005;
const START_CASH = 10_000;
const GIFT_CODE = 'devid345';
const GIFT_AMOUNT = 1_000_000_000;
const TRANSFER_FEE_RATE = 0.03;
const USER_DAILY_TRANSFER_MAX = 100_000;

// ============================================================
// 2. 記憶體資料
// ============================================================
const users = {};          // username -> user
const sessions = {};       // token -> username
const coins = [];
const candles = {};        // coinId -> candle[]
const positions = [];      // 所有逐倉倉位
const bets = [];           // 老虎機 / 百家樂注單

// ============================================================
// 3. 工具函式
// ============================================================
function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function makeToken() {
  return crypto.randomBytes(16).toString('hex');
}

function findCoin(coinId) {
  return coins.find(c => c.id === coinId);
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function resetTransferDayIfNeeded(user) {
  if (user.transferDay !== todayKey()) {
    user.transferDay = todayKey();
    user.transferUsedToday = 0;
  }
}

function availableCash(user) {
  return Number(user.cash || 0) - Number(user.locked || 0);
}

// ============================================================
// 4. 幣種初始化
// ============================================================
function createInitialCoins() {
  coins.push(
    {
      id: 'btc',
      symbol: 'BTC',
      name: 'Bitcoin',
      price: 68000,
      open24h: 67500,
      impactScale: 12_000_000,
      bookDepth: 8_000_000,
      mode: 'btc'
    },
    {
      id: 'hoodc',
      symbol: 'HOODC',
      name: 'Hood Coin',
      price: 10.64,
      open24h: 10.20,
      impactScale: 180_000,
      bookDepth: 180_000,
      mode: 'core',
      phase: 'quiet',
      phaseUntil: 0
    },
    {
      id: 'blob',
      symbol: 'BLOB',
      name: 'Blob',
      price: 10.11,
      open24h: 10.80,
      impactScale: 120_000,
      bookDepth: 120_000,
      mode: 'core',
      phase: 'down',
      phaseUntil: 0
    },
    {
      id: 'fntoken',
      symbol: 'FNTOKEN',
      name: 'Fn Token',
      price: 0.88,
      open24h: 0.82,
      impactScale: 60_000,
      bookDepth: 60_000,
      mode: 'core',
      phase: 'pump',
      phaseUntil: 0
    }
  );
}

function seedCandles(coin) {
  const result = [];
  const nowMinute = Math.floor(Date.now() / 60000) * 60000;
  let price = coin.price;

  for (let i = 30; i >= 1; i--) {
    const open = price;
    const drift = coin.mode === 'btc'
      ? randomBetween(-0.001, 0.0012)
      : randomBetween(-0.006, 0.007);

    const close = Math.max(0.000001, open * (1 + drift));
    const high = Math.max(open, close) * (1 + randomBetween(0, 0.004));
    const low = Math.min(open, close) * (1 - randomBetween(0, 0.004));

    result.push({
      t: nowMinute - i * 60000,
      o: open,
      h: high,
      l: low,
      c: close,
      v: randomBetween(1000, 8000)
    });

    price = close;
  }

  candles[coin.id] = result;
  coin.price = price;
}

// ============================================================
// 5. K 棒：每筆成交更新
// ============================================================
function applyFill(coin, fillPrice, fillUsd) {
  coin.price = fillPrice;

  const list = candles[coin.id];
  if (!list) return;

  const currentMinute = Math.floor(Date.now() / 60000) * 60000;
  const last = list[list.length - 1];

  if (!last || last.t !== currentMinute) {
    list.push({
      t: currentMinute,
      o: fillPrice,
      h: fillPrice,
      l: fillPrice,
      c: fillPrice,
      v: fillUsd
    });

    if (list.length > 200) list.shift();
  } else {
    last.h = Math.max(last.h, fillPrice);
    last.l = Math.min(last.l, fillPrice);
    last.c = fillPrice;
    last.v += fillUsd;
  }
}

// ============================================================
// 6. 訂單簿與吃單
// ============================================================
function buildBook(coin) {
  const tick = coin.price * 0.0004;
  const asks = [];
  const bids = [];

  const qtyBase = coin.price > 1000 ? 0.05 : 1000;

  for (let i = 1; i <= 8; i++) {
    asks.push({
      price: coin.price + tick * i,
      qty: randomBetween(2, 40) * qtyBase
    });

    bids.push({
      price: coin.price - tick * i,
      qty: randomBetween(2, 40) * qtyBase
    });
  }

  return { asks, bids };
}

function walkBook(coin, side, usdAmount) {
  const book = buildBook(coin);
  const levels = side === 'buy' ? book.asks : book.bids;

  let remainUsd = usdAmount;
  let filledQty = 0;
  let totalCost = 0;

  for (const level of levels) {
    const levelUsd = level.price * level.qty;
    const takeUsd = Math.min(remainUsd, levelUsd);

    filledQty += takeUsd / level.price;
    totalCost += takeUsd;
    remainUsd -= takeUsd;

    if (remainUsd <= 0.0001) break;
  }

  const avgPrice = filledQty > 0 ? totalCost / filledQty : coin.price;

  let impact;
  if (coin.mode === 'btc') {
    impact = (totalCost / coin.impactScale) * 0.0008;
  } else {
    impact = (totalCost / coin.impactScale) * 0.01;
  }

  const nextPrice = side === 'buy'
    ? avgPrice * (1 + impact)
    : avgPrice * (1 - impact);

  applyFill(coin, Math.max(0.000001, nextPrice), totalCost);

  return {
    avg: avgPrice,
    qty: filledQty,
    cost: totalCost,
    slippage: Math.abs(avgPrice - coin.price) / coin.price
  };
}

// ============================================================
// 7. 合約：未實現損益、強平、結算
// ============================================================
function unrealizedPnl(position, markPrice) {
  if (position.side === 'long') {
    return (markPrice - position.entry) * position.qty;
  }
  return (position.entry - markPrice) * position.qty;
}

function positionNotional(position, price) {
  return position.qty * price;
}

function calcLiqPrice(position) {
  const notional = position.qty * position.entry;
  const closeFee = notional * FEE_RATE;
  const maintenance = notional * MAINTENANCE_RATE;

  if (position.side === 'long') {
    return Math.max(
      0,
      position.entry - (position.margin - maintenance - closeFee) / position.qty
    );
  }

  return position.entry + (position.margin - maintenance - closeFee) / position.qty;
}

function positionEquity(position, markPrice) {
  const pnl = unrealizedPnl(position, markPrice);
  const closeFee = position.qty * markPrice * FEE_RATE;
  return Math.max(0, position.margin + pnl - closeFee);
}

function settlePosition(position, reason) {
  const coin = findCoin(position.coinId);
  const markPrice = coin ? coin.price : position.entry;

  const pnl = unrealizedPnl(position, markPrice);
  const closeFee = position.qty * markPrice * FEE_RATE;
  const rawReturn = position.margin + pnl - closeFee;
  const returned = Number.isFinite(rawReturn) ? Math.max(0, rawReturn) : 0;

  const owner = users[position.userId];
  if (owner) {
    owner.cash = Math.max(0, owner.cash + returned);
    owner.locked = Math.max(0, owner.locked - position.margin);
  }

  return { returned, pnl, closeFee, markPrice, reason };
}

// ============================================================
// 8. 公開使用者資料
// ============================================================
function publicUser(user) {
  return {
    username: user.username,
    cash: user.cash,
    locked: user.locked,
    available: availableCash(user),
    balances: user.balances,
    giftClaimed: user.giftClaimed,
    transferUsedToday: user.transferUsedToday || 0,
    transferDay: user.transferDay || todayKey()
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

// ============================================================
// 9. 註冊 / 登入 / 兌換
// ============================================================
app.post('/api/register', (req, res) => {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ error: '帳號或密碼不能空白' });
  }

  if (users[username]) {
    return res.status(400).json({ error: '使用者已存在' });
  }

  users[username] = {
    username,
    passHash: hashPassword(password),
    cash: START_CASH,
    locked: 0,
    giftClaimed: false,
    balances: { USDT: START_CASH },
    transferDay: todayKey(),
    transferUsedToday: 0
  };

  const token = makeToken();
  sessions[token] = username;

  res.json({ ok: true, token, user: publicUser(users[username]) });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = users[username];

  if (!user || user.passHash !== hashPassword(password)) {
    return res.status(400).json({ error: '帳號或密碼錯誤' });
  }

  const token = makeToken();
  sessions[token] = username;

  res.json({ ok: true, token, user: publicUser(user) });
});

app.get('/api/me', auth, (req, res) => {
  res.json(publicUser(req.user));
});

app.post('/api/redeem-gift', auth, (req, res) => {
  const user = req.user;

  if (user.giftClaimed) {
    return res.status(400).json({ error: '已經領過兌換碼' });
  }

  if (req.body?.code !== GIFT_CODE) {
    return res.status(400).json({ error: '兌換碼錯誤' });
  }

  user.cash = Math.max(0, user.cash + GIFT_AMOUNT);
  user.balances.USDT = user.cash;
  user.giftClaimed = true;

  res.json({ ok: true, message: '已兌換', user: publicUser(user) });
});

// ============================================================
// 10. 行情 API
// ============================================================
app.get('/api/coins', (req, res) => {
  const data = coins.map(coin => ({
    ...coin,
    change24h: ((coin.price - coin.open24h) / coin.open24h) * 100
  }));

  res.json(data);
});

app.get('/api/candles/:id', (req, res) => {
  const coin = findCoin(req.params.id);
  if (!coin) return res.status(404).json({ error: '找不到幣種' });
  res.json(candles[coin.id] || []);
});

app.get('/api/book/:id', (req, res) => {
  const coin = findCoin(req.params.id);
  if (!coin) return res.status(404).json({ error: '找不到幣種' });
  res.json(buildBook(coin));
});

// ============================================================
// 11. 現貨買賣
// ============================================================
app.post('/api/spot', auth, (req, res) => {
  const user = req.user;
  const { coinId, side, usd } = req.body || {};
  const coin = findCoin(coinId);
  const amount = Number(usd);

  if (!coin || !Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: '參數錯誤' });
  }

  if (side !== 'buy' && side !== 'sell') {
    return res.status(400).json({ error: '方向錯誤' });
  }

  user.balances.USDT = Number(user.balances.USDT || 0);
  user.balances[coinId] = Number(user.balances[coinId] || 0);

  if (side === 'buy') {
    const available = availableCash(user);
    if (amount > available) {
      return res.status(400).json({ error: '資產不足' });
    }

    const fill = walkBook(coin, 'buy', amount);
    const fee = fill.cost * FEE_RATE;

    if (fill.cost + fee > available) {
      return res.status(400).json({ error: '資產不足' });
    }

    user.cash = Math.max(0, user.cash - (fill.cost + fee));
    user.balances.USDT = user.cash;
    user.balances[coinId] += fill.qty;

    return res.json({
      ok: true,
      avgPrice: fill.avg,
      qty: fill.qty,
      fee,
      balances: user.balances
    });
  }

  const fill = walkBook(coin, 'sell', amount);

  if (fill.qty > user.balances[coinId]) {
    return res.status(400).json({ error: '幣不足' });
  }

  const fee = fill.cost * FEE_RATE;
  const net = fill.cost - fee;

  user.balances[coinId] -= fill.qty;
  user.cash = Math.max(0, user.cash + net);
  user.balances.USDT = user.cash;

  res.json({
    ok: true,
    avgPrice: fill.avg,
    qty: fill.qty,
    fee,
    balances: user.balances
  });
});

// ============================================================
// 12. 合約開倉 / 查倉 / 平倉
// ============================================================
app.post('/api/position', auth, (req, res) => {
  const user = req.user;
  const { coinId, side, margin, leverage } = req.body || {};
  const coin = findCoin(coinId);
  const marginValue = Number(margin);
  const leverageValue = clamp(Number(leverage) || 1, 1, 100);

  if (!coin || !Number.isFinite(marginValue) || marginValue <= 0) {
    return res.status(400).json({ error: '參數錯誤' });
  }

  if (side !== 'long' && side !== 'short') {
    return res.status(400).json({ error: '方向錯誤' });
  }

  const available = availableCash(user);
  if (marginValue > available) {
    return res.status(400).json({ error: '資產不足' });
  }

  const notional = marginValue * leverageValue;
  const fill = walkBook(
    coin,
    side === 'long' ? 'buy' : 'sell',
    notional
  );

  const openFee = fill.cost * FEE_RATE;
  if (marginValue + openFee > available) {
    return res.status(400).json({ error: '資產不足' });
  }

  // 開倉只凍結保證金、扣開倉手續費
  user.locked += marginValue;
  user.cash = Math.max(0, user.cash - openFee);

  const position = {
    userId: user.username,
    coinId,
    side,
    entry: fill.avg,
    qty: fill.qty,
    margin: marginValue,
    leverage: leverageValue,
    openedAt: Date.now()
  };

  position.liqPrice = calcLiqPrice(position);
  positions.push(position);

  res.json({
    ok: true,
    entry: position.entry,
    qty: position.qty,
    liqPrice: position.liqPrice,
    openFee
  });
});

app.get('/api/positions', auth, (req, res) => {
  const list = positions
    .filter(p => p.userId === req.username)
    .map(p => {
      const coin = findCoin(p.coinId);
      const mark = coin.price;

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
  const index = positions.findIndex(
    p => p.userId === req.username && p.coinId === req.body.coinId
  );

  if (index < 0) {
    return res.status(404).json({ error: '找不到倉位' });
  }

  const position = positions[index];
  const result = settlePosition(position, 'manual');
  positions.splice(index, 1);

  res.json({ ok: true, ...result, cash: req.user.cash });
});

// ============================================================
// 13. 老虎機
// ============================================================
function rollSlot5() {
  const symbols = ['7', '★', '◆', '●'];
  const reels = [];

  for (let i = 0; i < 5; i++) {
    reels.push(symbols[Math.floor(Math.random() * symbols.length)]);
  }

  let mult = 0;

  for (let i = 0; i < 5; i++) {
    let run = 1;

    for (let j = i + 1; j < 5 && reels[j] === reels[i]; j++) {
      run++;
    }

    if (run >= 2) {
      mult = Math.max(mult, [0, 2, 3, 4, 50][run]);
    }
  }

  return { reels, mult };
}

app.post('/api/slot/start', auth, (req, res) => {
  const user = req.user;
  const bet = Number(req.body?.bet);

  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ error: '下注金額錯誤' });
  }

  if (bet > availableCash(user)) {
    return res.status(400).json({ error: '資產不足' });
  }

  // 開注只凍結
  user.locked += bet;

  const result = rollSlot5();
  const id = crypto.randomBytes(8).toString('hex');

  bets.push({
    id,
    user: user.username,
    bet,
    reels: result.reels,
    mult: result.mult,
    settled: false
  });

  res.json({ ok: true, id, reels: result.reels });
});

app.post('/api/slot/settle', auth, (req, res) => {
  const betRecord = bets.find(
    b => b.id === req.body?.id && b.user === req.username
  );

  if (!betRecord) {
    return res.status(400).json({ error: '找不到注單' });
  }

  if (betRecord.settled) {
    return res.status(400).json({ error: '已經結算' });
  }

  const user = req.user;

  // 先釋放原本凍結的本金
  user.locked = Math.max(0, user.locked - betRecord.bet);

  let payout = 0;
  let profit = 0;

  if (betRecord.mult > 0) {
    // 總派彩包含本金
    payout = betRecord.bet * betRecord.mult;
    profit = payout - betRecord.bet;
    user.cash = Math.max(0, user.cash + payout);
  } else {
    // 輸：釋放凍結後，再扣原注
    user.cash = Math.max(0, user.cash - betRecord.bet);
    profit = -betRecord.bet;
  }

  betRecord.settled = true;

  res.json({
    ok: true,
    mult: betRecord.mult,
    profit,
    returned: payout,
    cash: user.cash
  });
});

// ============================================================
// 14. 百家樂
// ============================================================
function cardValue(rank) {
  if (rank === 'A') return 1;
  if (rank === '0' || rank === 'J' || rank === 'Q' || rank === 'K') return 0;
  return Number(rank);
}

function makeShoe() {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '0', 'J', 'Q', 'K'];
  const deck = [];

  for (let d = 0; d < 8; d++) {
    for (const suit of suits) {
      for (const rank of ranks) {
        deck.push({ r: rank, s: suit });
      }
    }
  }

  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }

  return deck;
}

function sumCards(cards) {
  return cards.reduce((sum, card) => sum + cardValue(card.r), 0) % 10;
}

function dealBaccarat() {
  const shoe = makeShoe();
  const draw = () => shoe.pop();

  const player = [draw(), draw()];
  const banker = [draw(), draw()];

  let playerPoint = sumCards(player);
  let bankerPoint = sumCards(banker);
  let playerThird = null;

  if (playerPoint < 8 && bankerPoint < 8) {
    if (playerPoint <= 5) {
      playerThird = draw();
      player.push(playerThird);
      playerPoint = sumCards(player);
    }

    if (!playerThird) {
      if (bankerPoint <= 5) {
        banker.push(draw());
      }
    } else {
      const thirdValue = cardValue(playerThird.r);

      if (bankerPoint <= 2) {
        banker.push(draw());
      } else if (bankerPoint === 3 && thirdValue !== 8) {
        banker.push(draw());
      } else if (bankerPoint === 4 && thirdValue >= 2 && thirdValue <= 7) {
        banker.push(draw());
      } else if (bankerPoint === 5 && thirdValue >= 4 && thirdValue <= 7) {
        banker.push(draw());
      } else if (bankerPoint === 6 && (thirdValue === 6 || thirdValue === 7)) {
        banker.push(draw());
      }
    }

    bankerPoint = sumCards(banker);
  }

  let result = 'tie';
  if (playerPoint > bankerPoint) result = 'player';
  else if (bankerPoint > playerPoint) result = 'banker';

  return {
    player,
    banker,
    p: playerPoint,
    b: bankerPoint,
    result
  };
}

app.post('/api/bac/start', auth, (req, res) => {
  const user = req.user;
  const bet = Number(req.body?.bet);
  const pick = req.body?.pick;

  if (!Number.isFinite(bet) || bet <= 0) {
    return res.status(400).json({ error: '下注金額錯誤' });
  }

  if (pick !== 'player' && pick !== 'banker' && pick !== 'tie') {
    return res.status(400).json({ error: '請選擇閒、莊或和' });
  }

  if (bet > availableCash(user)) {
    return res.status(400).json({ error: '資產不足' });
  }

  user.locked += bet;

  const deal = dealBaccarat();
  const id = crypto.randomBytes(8).toString('hex');

  bets.push({
    id,
    user: user.username,
    bet,
    pick,
    player: deal.player,
    banker: deal.banker,
    p: deal.p,
    b: deal.b,
    result: deal.result,
    settled: false
  });

  res.json({ ok: true, id, ...deal });
});

app.post('/api/bac/settle', auth, (req, res) => {
  const betRecord = bets.find(
    b => b.id === req.body?.id && b.user === req.username
  );

  if (!betRecord) {
    return res.status(400).json({ error: '找不到注單' });
  }

  if (betRecord.settled) {
    return res.status(400).json({ error: '已經結算' });
  }

  const user = req.user;
  user.locked = Math.max(0, user.locked - betRecord.bet);

  let mult = 0;
  if (betRecord.result === betRecord.pick) {
    mult = betRecord.pick === 'tie' ? 9 : 2;
  }

  let payout = 0;
  let profit = 0;

  if (mult > 0) {
    payout = betRecord.bet * mult;
    profit = payout - betRecord.bet;
    user.cash = Math.max(0, user.cash + payout);
  } else {
    user.cash = Math.max(0, user.cash - betRecord.bet);
    profit = -betRecord.bet;
  }

  betRecord.settled = true;

  res.json({
    ok: true,
    result: betRecord.result,
    mult,
    profit,
    returned: payout,
    cash: user.cash
  });
});

// ============================================================
// 15. 玩家互轉
// ============================================================
app.post('/api/transfer', auth, (req, res) => {
  const sender = req.user;
  const { to, amount } = req.body || {};
  const amt = Number(amount);

  if (!to || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ error: '參數錯誤' });
  }

  if (to === sender.username) {
    return res.status(400).json({ error: '不能轉給自己' });
  }

  const receiver = users[to];
  if (!receiver) {
    return res.status(400).json({ error: '收件玩家不存在' });
  }

  resetTransferDayIfNeeded(sender);

  const fee = amt * TRANSFER_FEE_RATE;
  const totalDebit = amt + fee;

  if (totalDebit > availableCash(sender)) {
    return res.status(400).json({ error: '資產不足' });
  }

  if (sender.transferUsedToday + totalDebit > USER_DAILY_TRANSFER_MAX) {
    return res.status(400).json({ error: '超過今日轉帳上限' });
  }

  sender.cash = Math.max(0, sender.cash - totalDebit);
  sender.balances.USDT = sender.cash;
  sender.transferUsedToday += totalDebit;

  receiver.cash = Math.max(0, receiver.cash + amt);
  receiver.balances.USDT = receiver.cash;

  res.json({
    ok: true,
    sent: amt,
    fee,
    totalDebit,
    user: publicUser(sender)
  });
});

app.get('/api/transfer/info', auth, (req, res) => {
  const user = req.user;
  resetTransferDayIfNeeded(user);

  res.json({
    feeRate: TRANSFER_FEE_RATE,
    dailyMax: USER_DAILY_TRANSFER_MAX,
    usedToday: user.transferUsedToday,
    remaining: USER_DAILY_TRANSFER_MAX - user.transferUsedToday
  });
});

// ============================================================
// 16. 後台模擬成交
// ============================================================
function updateCorePhase(coin) {
  const now = Date.now();

  if (now < coin.phaseUntil) return;

  if (coin.id === 'hoodc') {
    const phases = [
      { name: 'quiet', ms: randomBetween(20000, 40000) },
      { name: 'accumulate', ms: randomBetween(30000, 60000) },
      { name: 'pump', ms: randomBetween(25000, 45000) },
      { name: 'pullback', ms: randomBetween(15000, 30000) }
    ];

    const index = phases.findIndex(p => p.name === coin.phase);
    const next = phases[(index + 1) % phases.length];
    coin.phase = next.name;
    coin.phaseUntil = now + next.ms;
  } else if (coin.id === 'blob') {
    coin.phase = Math.random() > 0.25 ? 'down' : 'rebound';
    coin.phaseUntil = now + randomBetween(20000, 50000);
  } else if (coin.id === 'fntoken') {
    const phases = ['pump', 'dump', 'sideways'];
    const index = phases.indexOf(coin.phase);
    const next = phases[(index + 1) % phases.length];
    coin.phase = next;

    if (next === 'pump') {
      coin.phaseUntil = now + randomBetween(60000, 120000);
    } else if (next === 'dump') {
      coin.phaseUntil = now + randomBetween(20000, 40000);
    } else {
      coin.phaseUntil = now + randomBetween(40000, 80000);
    }
  }
}

function backgroundTrade(coin) {
  if (coin.mode === 'passive') return;

  updateCorePhase(coin);

  let usd;
  let buyBias = 0.5;

  if (coin.mode === 'btc') {
    usd = randomBetween(250000, 1150000);
    buyBias = 0.5;
  } else if (coin.phase === 'pump' || coin.phase === 'accumulate') {
    usd = randomBetween(5000, 45000);
    buyBias = 0.75;
  } else if (coin.phase === 'dump' || coin.phase === 'down') {
    usd = randomBetween(5000, 40000);
    buyBias = 0.25;
  } else if (coin.phase === 'sideways' || coin.phase === 'quiet') {
    usd = randomBetween(1000, 12000);
    buyBias = 0.5;
  } else {
    usd = randomBetween(2000, 25000);
    buyBias = 0.45;
  }

  const side = Math.random() < buyBias ? 'buy' : 'sell';
  walkBook(coin, side, usd);

  if (coin.mode === 'core') {
    coin.price = clamp(
      coin.price,
      coin.open24h * 0.5,
      coin.open24h * 1.5
    );
  }
}

setInterval(() => {
  for (const coin of coins) {
    backgroundTrade(coin);
  }

  for (const position of [...positions]) {
    const coin = findCoin(position.coinId);
    if (!coin) continue;

    const mark = coin.price;
    const equity = positionEquity(position, mark);
    const maintenance = positionNotional(position, mark) * MAINTENANCE_RATE;

    const hitLiquidation =
      (position.side === 'long' && mark <= position.liqPrice) ||
      (position.side === 'short' && mark >= position.liqPrice) ||
      equity <= maintenance;

    if (hitLiquidation) {
      settlePosition(position, 'liquidation');
      const index = positions.indexOf(position);
      if (index >= 0) positions.splice(index, 1);
    }
  }
}, 1000);

// ============================================================
// 17. 啟動
// ============================================================
createInitialCoins();
coins.forEach(seedCandles);

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Paper exchange running on port', PORT);
});
