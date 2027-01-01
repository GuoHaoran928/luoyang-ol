// 河南推倒胡纯逻辑核心（2027-01-01 协调者施工，非 Opus；客户端 src/mahjong.js 内嵌逐字一致副本 MJ.core，改这里必须两边同改）
// 牌编码 0..33：0-8 一~九万，9-17 一~九条，18-26 一~九筒，27-30 东南西北，31-33 中发白。每种 4 张共 136 张，带风字。
// 规则口径（河南推倒胡通行版，规则页同步）：
//  · 可吃碰杠（明杠/暗杠/补杠），可点炮胡、自摸；不强制缺门，无振听。
//  · 混儿（赖子）可选开关：开局翻指示牌，指示牌的下一张为混儿，可替代任意牌；混儿本身不可吃碰杠，
//    打出混儿按普通牌论（别人可碰杠胡该牌面）。指示牌留在牌墙尾不进牌局。
//  · 一炮多响：多人可胡同一张时都胡，放炮者逐一赔付。抢杠胡：补杠可被胡。
//  · 番型：平胡 0 番起，门清+1、自摸+1、杠上花+2、七小对+2、碰碰胡+2、混一色+2、清一色+3、
//    字一色+4、庄家胡+1。每番翻倍，封顶 32 倍。点炮放炮者付全额，自摸三家各付全额。
//  · 杠分即时结算：直杠放杠者付 2，补杠三家各付 1，暗杠三家各付 2（流局不退杠分）。
//  · 庄家胡或流局连庄，否则胡牌者坐庄（多响取最先声明者席位顺序第一人）。
export const TILE_NAMES = [
  '一万','二万','三万','四万','五万','六万','七万','八万','九万',
  '一条','二条','三条','四条','五条','六条','七条','八条','九条',
  '一筒','二筒','三筒','四筒','五筒','六筒','七筒','八筒','九筒',
  '东风','南风','西风','北风','红中','发财','白板'];
export const suitOf = t => t < 27 ? (t / 9) | 0 : 3;          // 0万 1条 2筒 3字
export const rankOf = t => t < 27 ? t % 9 : t - 27;
export const isHonor = t => t >= 27;
export function hunNext(ind) { // 指示牌 -> 混儿牌：数牌下一张（九回一），风东南西北循环，三元中发白循环
  if (ind < 27) return ((ind / 9) | 0) * 9 + (ind % 9 + 1) % 9;
  if (ind < 31) return 27 + (ind - 27 + 1) % 4;
  return 31 + (ind - 31 + 1) % 3;
}
export const countsOf = hand => { const c = new Array(34).fill(0); for (const t of hand) c[t]++; return c; };
const sortHand = h => h.sort((a, b) => a - b);

// ---- 胡牌判定：hand 含胡的那张，meldCount 为已亮面子数，hun 为混儿牌编码（-1 无混儿）----
function winStd(c, wild, meldsNeed) { // 标准型：meldsNeed 个面子 + 一对将，wild 张混儿任意替代
  // 枚举将牌：用真牌一对 / 一真一混 / 两混
  for (let pair = -1; pair < 34; pair++) {
    const cc = c.slice(); let w = wild;
    if (pair === -1) { if (w < 2) continue; w -= 2; }
    else if (cc[pair] >= 2) cc[pair] -= 2;
    else if (cc[pair] === 1 && w >= 1) { cc[pair] = 0; w -= 1; }
    else continue;
    if (meldsOk(cc, w, meldsNeed)) return true;
  }
  return false;
}
function meldsOk(c, w, need) {
  if (need === 0) return c.every(v => v === 0) && w === 0;
  let i = 0; while (i < 34 && c[i] === 0) i++;
  if (i === 34) return w === need * 3; // 全靠混儿凑面子
  // 刻子：真牌 3 / 2真1混 / 1真2混
  for (let use = Math.min(3, c[i]); use >= 1; use--) {
    if (3 - use > w) continue;
    c[i] -= use; if (meldsOk(c, w - (3 - use), need - 1)) { c[i] += use; return true; } c[i] += use;
  }
  // 顺子（数牌且不跨花色）：i,i+1,i+2 各一张，缺的用混儿补
  if (i < 27 && i % 9 <= 6) {
    const have = [1, c[i + 1] > 0 ? 1 : 0, c[i + 2] > 0 ? 1 : 0];
    const lack = 3 - have[0] - have[1] - have[2];
    if (lack <= w) {
      c[i]--; if (have[1]) c[i + 1]--; if (have[2]) c[i + 2]--;
      if (meldsOk(c, w - lack, need - 1)) { c[i]++; if (have[1]) c[i + 1]++; if (have[2]) c[i + 2]++; return true; }
      c[i]++; if (have[1]) c[i + 1]++; if (have[2]) c[i + 2]++;
    }
  }
  // 这一张真牌全用混儿配：i 与两张混儿成刻（上面 use=1 已含），或 i 作顺子中/尾张
  if (i < 27) {
    for (const off of [1, 2]) { // i 是顺子的第 off+1 张
      const s = i - off; if (s % 9 > 6 || s < ((i / 9) | 0) * 9) continue;
      const idx = [s, s + 1, s + 2]; let lack = 0; const take = idx.map(j => { if (c[j] > 0) return 1; lack++; return 0; });
      if (lack > w || take[off] === 0) continue;
      idx.forEach((j, k) => c[j] -= take[k]);
      if (meldsOk(c, w - lack, need - 1)) { idx.forEach((j, k) => c[j] += take[k]); return true; }
      idx.forEach((j, k) => c[j] += take[k]);
    }
  }
  return false;
}
function winSevenPairs(c, wild) { // 七小对：14 张全成对，四张同牌算两对，混儿补单
  let pairs = 0, singles = 0;
  for (let i = 0; i < 34; i++) { pairs += (c[i] / 2) | 0; singles += c[i] % 2; }
  if (singles > wild) return false;
  pairs += singles; const rest = wild - singles;
  return pairs + rest / 2 === 7 && rest % 2 === 0;
}
export function canWin(hand, meldCount, hun = -1) {
  if (hand.length !== 14 - meldCount * 3) return false;
  const c = countsOf(hand); let wild = 0;
  if (hun >= 0) { wild = c[hun]; c[hun] = 0; }
  if (meldCount === 0 && winSevenPairs(c, wild)) return true;
  return winStd(c, wild, 4 - meldCount);
}
export function isSevenPairs(hand, hun = -1) {
  if (hand.length !== 14) return false;
  const c = countsOf(hand); let wild = 0;
  if (hun >= 0) { wild = c[hun]; c[hun] = 0; }
  return winSevenPairs(c, wild);
}
// 听牌：13 张（或含面子相应张数）听哪些牌
export function waits(hand, meldCount, hun = -1) {
  const out = [];
  for (let t = 0; t < 34; t++) if (canWin([...hand, t], meldCount, hun)) out.push(t);
  return out;
}
// ---- 番型与结算倍数 ----
export function winInfo({ hand, melds = [], hun = -1, selfDraw = false, gangShang = false, dealer = false }) {
  if (!canWin(hand, melds.length, hun)) return null;
  const fans = []; let fan = 0;
  const all = [...hand, ...melds.flatMap(m => m.tiles)];
  const suits = new Set(all.filter(t => t < 27 && t !== hun).map(suitOf));
  const honors = all.some(t => t >= 27 && t !== hun);
  const menqing = melds.every(m => m.type === 'angang');
  if (melds.length === 0 && isSevenPairs(hand, hun)) { fans.push({ name: '七小对', fan: 2 }); fan += 2; }
  const pengpeng = melds.every(m => m.type !== 'chi') && (() => { // 手牌部分也全刻子+将
    const c = countsOf(hand); let wild = 0; if (hun >= 0) { wild = c[hun]; c[hun] = 0; }
    // 枚举将后余牌全成刻（混儿补）
    for (let p = -1; p < 34; p++) { const cc = c.slice(); let w = wild;
      if (p === -1) { if (w < 2) continue; w -= 2; }
      else if (cc[p] >= 2) cc[p] -= 2; else if (cc[p] === 1 && w >= 1) { cc[p] = 0; w--; } else continue;
      let ok = true; for (let i = 0; i < 34; i++) { const need = (3 - cc[i] % 3) % 3; if (need > w) { ok = false; break; } w -= need; }
      if (ok && w % 3 === 0) return true; }
    return false; })();
  if (pengpeng && !(melds.length === 0 && isSevenPairs(hand, hun))) { fans.push({ name: '碰碰胡', fan: 2 }); fan += 2; }
  if (suits.size === 0) { fans.push({ name: '字一色', fan: 4 }); fan += 4; }
  else if (suits.size === 1 && !honors) { fans.push({ name: '清一色', fan: 3 }); fan += 3; }
  else if (suits.size === 1 && honors) { fans.push({ name: '混一色', fan: 2 }); fan += 2; }
  if (menqing) { fans.push({ name: '门清', fan: 1 }); fan += 1; }
  if (gangShang) { fans.push({ name: '杠上花', fan: 2 }); fan += 2; }
  if (selfDraw) { fans.push({ name: '自摸', fan: 1 }); fan += 1; }
  if (dealer) { fans.push({ name: '庄家', fan: 1 }); fan += 1; }
  if (!fans.length) fans.push({ name: '平胡', fan: 0 });
  return { fan, fans, points: Math.min(32, 2 ** fan) };
}
// ---- 向听数（AI 用）：标准型 + 七小对取小；混儿按万能牌计 ----
export function shanten(hand, meldCount, hun = -1) {
  const c = countsOf(hand); let wild = 0;
  if (hun >= 0) { wild = c[hun]; c[hun] = 0; }
  let best = 8;
  if (meldCount === 0) { // 七小对向听
    let pairs = 0, kinds = 0;
    for (let i = 0; i < 34; i++) { if (c[i] >= 2) pairs++; if (c[i] > 0) kinds++; }
    best = Math.min(best, 6 - pairs - Math.min(wild, 7 - pairs) + Math.max(0, 7 - kinds - wild));
  }
  // 标准型：递归拆面子/搭子/将，shanten = 8 - 2*面子 - 搭子 - 将（面子+搭子封顶 4-meldCount）
  const need = 4 - meldCount;
  const rec = (i, melds, taatsu, pair, w) => {
    while (i < 34 && c[i] === 0) i++;
    if (i === 34) {
      const m = melds + Math.min(need - melds, (w / 3) | 0);
      const t = Math.min(taatsu + ((w % 3) >= 2 ? 1 : 0), need - m);
      const p = pair || w >= 2 ? 1 : 0;
      const s = 8 - 2 * (meldCount + m) - t - p;
      if (s < best) best = s;
      return;
    }
    if (c[i] >= 3) { c[i] -= 3; rec(i, melds + 1, taatsu, pair, w); c[i] += 3; }
    if (c[i] >= 2 && w >= 1 && melds < need) { c[i] -= 2; rec(i, melds + 1, taatsu, pair, w - 1); c[i] += 2; }
    if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
      c[i]--; c[i + 1]--; c[i + 2]--; rec(i, melds + 1, taatsu, pair, w); c[i]++; c[i + 1]++; c[i + 2]++;
    }
    if (c[i] >= 2 && !pair) { c[i] -= 2; rec(i, melds, taatsu, 1, w); c[i] += 2; }
    if (c[i] >= 2 && taatsu < need) { c[i] -= 2; rec(i, melds, taatsu + 1, pair, w); c[i] += 2; }
    if (i < 27 && i % 9 <= 7 && c[i + 1] > 0 && taatsu < need) { c[i]--; c[i + 1]--; rec(i, melds, taatsu + 1, pair, w); c[i]++; c[i + 1]++; }
    if (i < 27 && i % 9 <= 6 && c[i + 2] > 0 && taatsu < need) { c[i]--; c[i + 2]--; rec(i, melds, taatsu + 1, pair, w); c[i]++; c[i + 2]++; }
    c[i]--; rec(i, melds, taatsu, pair, w); c[i]++; // 孤张丢弃
  };
  rec(0, 0, 0, 0, wild);
  return best;
}
// 有效牌张数（进张）：打出某张后能让向听下降的牌的剩余张数
function ukeire(hand, meldCount, hun, seen) {
  const base = shanten(hand, meldCount, hun); let n = 0;
  const c = countsOf(hand);
  for (let t = 0; t < 34; t++) {
    if (c[t] >= 4) continue;
    if (shanten([...hand, t], meldCount, hun) < base) n += 4 - (seen[t] || 0);
  }
  return n;
}
// ---- AI ----
// state 需含 seats[{hand,melds,discards}], hun, wallLeft；seat 为 AI 席位。返回要打的牌。
export function aiDiscard(state, seat) {
  const me = state.seats[seat], hand = me.hand, meldCount = me.melds.length, hun = state.hun;
  const seen = new Array(34).fill(0);
  for (const s of state.seats) { for (const t of s.discards) seen[t]++; for (const m of s.melds) for (const t of m.tiles || []) seen[t]++; }
  for (const t of hand) seen[t]++;
  // 威胁：别家亮 3 组面子或牌墙剩 <24 张，后期防守优先打安全牌
  const threat = state.seats.some((s, i) => i !== seat && s.melds.length >= 3) || state.wallLeft < 24;
  const safe = new Set();
  if (threat) state.seats.forEach((s, i) => { if (i !== seat) for (const t of s.discards) safe.add(t); });
  let bestTile = hand[hand.length - 1], bestScore = -1e9;
  for (const t of new Set(hand)) {
    if (t === hun && hand.length > 1 && shanten(hand.filter((x, i) => i !== hand.indexOf(t)), meldCount, hun) > 0) continue; // 不轻易打混儿
    const rest = hand.slice(); rest.splice(rest.indexOf(t), 1);
    const sh = shanten(rest, meldCount, hun);
    let score = -sh * 1000 + ukeire(rest, meldCount, hun, seen) * 4;
    if (seen[t] >= 3) score += 30;                       // 已见三张相对安全
    if (isHonor(t) && countsOf(hand)[t] === 1) score += 12; // 孤张字牌先走
    if (threat && safe.has(t)) score += sh <= 1 ? 120 : 500; // 后期防守：听牌附近才冒险
    if (threat && !safe.has(t) && seen[t] < 2) score -= sh <= 0 ? 60 : 220;
    if (score > bestScore) { bestScore = score; bestTile = t; }
  }
  return bestTile;
}
// AI 对别人弃牌的声明：返回 {claim:'hu'|'gang'|'peng'|'chi', tiles?} 或 null（过）
export function aiClaim(state, seat, tile, from) {
  const me = state.seats[seat], hun = state.hun, c = countsOf(me.hand);
  if (canWin([...me.hand, tile], me.melds.length, hun)) return { claim: 'hu' };
  const base = shanten(me.hand, me.melds.length, hun);
  if (tile !== hun && c[tile] >= 3) return { claim: 'gang' };
  if (tile !== hun && c[tile] >= 2) {
    const rest = me.hand.slice(); rest.splice(rest.indexOf(tile), 1); rest.splice(rest.indexOf(tile), 1);
    if (shanten(rest, me.melds.length + 1, hun) <= base) return { claim: 'peng' };
  }
  if (seat === (from + 1) % 4 && tile < 27 && tile !== hun) {
    for (const s of [tile - 2, tile - 1, tile]) {
      if (s < 0 || s % 9 > 6 || ((s / 9) | 0) !== ((tile / 9) | 0)) continue;
      const need = [s, s + 1, s + 2].filter(x => x !== tile);
      if (need.every(x => c[x] > 0 && x !== hun)) {
        const rest = me.hand.slice();
        for (const x of need) rest.splice(rest.indexOf(x), 1);
        if (shanten(rest, me.melds.length + 1, hun) < base) return { claim: 'chi', tiles: need };
      }
    }
  }
  return null;
}
export function chiOptions(hand, tile, hun) {
  const out = []; if (tile >= 27 || tile === hun) return out;
  const c = countsOf(hand);
  for (const s of [tile - 2, tile - 1, tile]) {
    if (s < 0 || s % 9 > 6 || ((s / 9) | 0) !== ((tile / 9) | 0)) continue;
    const need = [s, s + 1, s + 2].filter(x => x !== tile);
    if (need.every(x => c[x] > 0 && x !== hun)) out.push(need);
  }
  return out;
}
export function claimOptions(state, seat, tile, from) {
  const me = state.seats[seat], hun = state.hun, c = countsOf(me.hand), opts = [];
  if (canWin([...me.hand, tile], me.melds.length, hun)) opts.push({ claim: 'hu' });
  if (tile !== hun && c[tile] >= 3) opts.push({ claim: 'gang' });
  if (tile !== hun && c[tile] >= 2) opts.push({ claim: 'peng' });
  if (seat === (from + 1) % 4) for (const tiles of chiOptions(me.hand, tile, hun)) opts.push({ claim: 'chi', tiles });
  return opts;
}
export function selfOptions(state, seat) { // 自己回合（摸牌后）：自摸/暗杠/补杠
  const me = state.seats[seat], hun = state.hun, c = countsOf(me.hand), opts = [];
  if (canWin(me.hand, me.melds.length, hun)) opts.push({ claim: 'zimo' });
  for (let t = 0; t < 34; t++) if (t !== hun && c[t] === 4) opts.push({ claim: 'angang', tile: t });
  for (const m of me.melds) if (m.type === 'peng' && c[m.tiles[0]] > 0) opts.push({ claim: 'bugang', tile: m.tiles[0] });
  return opts;
}
const rngOf = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

// ---- 一局状态机（服务器权威与单机共用；AI 席位自动行动，节奏由 schedule 注入）----
export class MahjongGame {
  constructor({ seed = (Math.random() * 2 ** 31) | 0, dealer = 0, lian = 0, hunEnabled = true,
                scores = [0, 0, 0, 0], aiSeats = new Set(), onEvent = () => {},
                schedule = (fn, ms) => setTimeout(fn, ms), aiDelay = 650,
                claimMs = 9000, turnMs = 30000, names = ['东家', '南家', '西家', '北家'] } = {}) {
    Object.assign(this, { seed, dealer, lian, hunEnabled, scores: scores.slice(), aiSeats: new Set(aiSeats),
      onEvent, schedule, aiDelay, claimMs, turnMs, names });
    this.phase = 'init'; this.turn = dealer; this.hun = -1; this.indicator = -1;
    this.seats = [0, 1, 2, 3].map(() => ({ hand: [], melds: [], discards: [] }));
    this.wall = []; this.pending = null; this.result = null; this.lastDiscard = null;
    this.gangShang = false; this.drawn = -1; this.timer = null; this.gen = 0;
  }
  get wallLeft() { return this.wall.length; }
  state() { return { seats: this.seats, hun: this.hun, wallLeft: this.wallLeft }; }
  start() {
    const rnd = rngOf(this.seed);
    const wall = []; for (let t = 0; t < 34; t++) for (let i = 0; i < 4; i++) wall.push(t);
    for (let i = wall.length - 1; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; [wall[i], wall[j]] = [wall[j], wall[i]]; }
    this.wall = wall;
    for (let r = 0; r < 13; r++) for (let s = 0; s < 4; s++) this.seats[(this.dealer + s) % 4].hand.push(this.wall.pop());
    this.seats[this.dealer].hand.push(this.wall.pop()); // 庄家 14 张先打
    if (this.hunEnabled) { this.indicator = this.wall[0]; this.hun = hunNext(this.indicator); this.wall.shift(); }
    for (const s of this.seats) sortHand(s.hand);
    this.phase = 'discard'; this.turn = this.dealer; this.drawn = -1;
    this.emit('start', {}); this.armTurn(); this.maybeAI();
    return this;
  }
  emit(type, data) { this.onEvent(type, { ...data, view: s => this.viewFor(s) }); }
  armTurn() { // 真人回合超时托管：自动打摸的那张（或最后一张）
    clearTimeout(this.timer);
    if (this.phase !== 'discard' || this.aiSeats.has(this.turn)) return;
    const gen = ++this.gen, seat = this.turn;
    this.timer = this.schedule(() => { if (gen === this.gen && this.phase === 'discard' && this.turn === seat) {
      const hand = this.seats[seat].hand;
      this.act(seat, { kind: 'discard', tile: this.drawn >= 0 && hand.includes(this.drawn) ? this.drawn : hand[hand.length - 1], auto: true });
    } }, this.turnMs);
  }
  maybeAI() {
    if (this.phase !== 'discard' || !this.aiSeats.has(this.turn)) return;
    const gen = ++this.gen, seat = this.turn;
    this.schedule(() => { if (gen === this.gen && this.phase === 'discard' && this.turn === seat) this.aiTurn(seat); }, this.aiDelay);
  }
  aiTurn(seat) {
    const opts = selfOptions(this.state(), seat);
    const zimo = opts.find(o => o.claim === 'zimo');
    if (zimo) return this.act(seat, { kind: 'zimo' });
    const gang = opts.find(o => o.claim === 'angang' || o.claim === 'bugang');
    if (gang && this.wallLeft > 4) return this.act(seat, { kind: gang.claim, tile: gang.tile });
    this.act(seat, { kind: 'discard', tile: aiDiscard(this.state(), seat) });
  }
  setAI(seat, on) { // 断线 AI 接管 / 重连回座
    if (on) this.aiSeats.add(seat); else this.aiSeats.delete(seat);
    if (this.phase === 'discard' && this.turn === seat) { this.armTurn(); this.maybeAI(); }
    if (this.phase === 'claim' && this.pending && on) this.respondAI(seat);
    this.emit('seat', { seat, ai: on });
  }
  act(seat, a) {
    if (this.phase === 'over' || !a) return false;
    if (this.phase === 'claim') return this.claimAct(seat, a);
    if (this.phase !== 'discard' || seat !== this.turn) return false;
    const me = this.seats[seat];
    if (a.kind === 'zimo') {
      if (!canWin(me.hand, me.melds.length, this.hun)) return false;
      return this.finish([{ seat, selfDraw: true }], seat);
    }
    if (a.kind === 'angang' || a.kind === 'bugang') return this.selfGang(seat, a);
    if (a.kind !== 'discard' || !me.hand.includes(a.tile)) return false;
    clearTimeout(this.timer); this.gen++;
    me.hand.splice(me.hand.indexOf(a.tile), 1); sortHand(me.hand);
    me.discards.push(a.tile);
    this.lastDiscard = { seat, tile: a.tile }; this.gangShang = false; this.drawn = -1;
    this.emit('discard', { seat, tile: a.tile, auto: !!a.auto });
    this.openClaims(seat, a.tile, 'discard');
    return true;
  }
  selfGang(seat, a) {
    const me = this.seats[seat], t = a.tile;
    if (!Number.isInteger(t) || t === this.hun) return false;
    if (a.kind === 'angang') {
      if (countsOf(me.hand)[t] !== 4) return false;
      me.hand = me.hand.filter(x => x !== t);
      me.melds.push({ type: 'angang', tiles: [t, t, t, t], from: seat });
      this.payGang(seat, 'angang', seat);
      this.emit('gang', { seat, tile: t, gangType: 'angang' });
      return this.drawFor(seat, true);
    }
    const meld = me.melds.find(m => m.type === 'peng' && m.tiles[0] === t);
    if (!meld || !me.hand.includes(t)) return false;
    // 补杠先开抢杠胡窗口：有人胡则补杠作废
    const robbers = [0, 1, 2, 3].filter(s => s !== seat &&
      canWin([...this.seats[s].hand, t], this.seats[s].melds.length, this.hun));
    if (robbers.length) {
      this.pending = { tile: t, from: seat, kind: 'rob', meld,
        options: Object.fromEntries(robbers.map(s => [s, [{ claim: 'hu' }]])), responses: {} };
      this.phase = 'claim'; this.lastDiscard = { seat, tile: t };
      this.emit('rob', { seat, tile: t });
      for (const s of robbers) if (this.aiSeats.has(s)) this.respondAI(s);
      this.armClaim();
      return true;
    }
    me.hand.splice(me.hand.indexOf(t), 1);
    meld.type = 'bugang'; meld.tiles.push(t);
    this.payGang(seat, 'bugang', seat);
    this.emit('gang', { seat, tile: t, gangType: 'bugang' });
    return this.drawFor(seat, true);
  }
  payGang(seat, type, from) { // 杠分即时结算并记入 result 预览 deltas
    const d = this.gangDeltas || (this.gangDeltas = [0, 0, 0, 0]);
    if (type === 'gang') { this.scores[seat] += 2; this.scores[from] -= 2; d[seat] += 2; d[from] -= 2; }
    else { const each = type === 'angang' ? 2 : 1;
      for (let s = 0; s < 4; s++) if (s !== seat) { this.scores[s] -= each; d[s] -= each; }
      this.scores[seat] += each * 3; d[seat] += each * 3; }
  }
  openClaims(from, tile, kind) {
    const options = {};
    for (let s = 0; s < 4; s++) if (s !== from) {
      const opts = claimOptions(this.state(), s, tile, from);
      if (opts.length) options[s] = opts;
    }
    if (!Object.keys(options).length) return this.nextDraw(from);
    this.pending = { tile, from, kind, options, responses: {} };
    this.phase = 'claim';
    for (const s of Object.keys(options)) if (this.aiSeats.has(+s)) this.respondAI(+s);
    if (this.phase === 'claim') this.armClaim();
  }
  respondAI(seat) {
    const p = this.pending; if (!p || p.responses[seat] !== undefined) return;
    const decision = p.kind === 'rob' ? { claim: 'hu' } : aiClaim(this.state(), seat, p.tile, p.from);
    this.claimAct(seat, { kind: 'claim', claim: decision ? decision.claim : 'pass', tiles: decision?.tiles });
  }
  armClaim() {
    clearTimeout(this.timer);
    const gen = ++this.gen;
    this.timer = this.schedule(() => { if (gen === this.gen && this.phase === 'claim') this.resolveClaims(); }, this.claimMs);
  }
  claimAct(seat, a) {
    const p = this.pending;
    if (!p || a.kind !== 'claim' || !p.options[seat] || p.responses[seat] !== undefined) return false;
    if (a.claim !== 'pass') {
      const ok = p.options[seat].some(o => o.claim === a.claim &&
        (a.claim !== 'chi' || JSON.stringify(o.tiles) === JSON.stringify(a.tiles)));
      if (!ok) return false;
    }
    p.responses[seat] = a;
    this.emit('claim', { seat, claim: a.claim });
    if (Object.keys(p.options).every(s => p.responses[s] !== undefined)) this.resolveClaims();
    return true;
  }
  resolveClaims() {
    const p = this.pending; if (!p) return;
    clearTimeout(this.timer); this.gen++; this.pending = null;
    const resp = s => p.responses[s]?.claim;
    const hus = [0, 1, 2, 3].filter(s => resp(s) === 'hu');
    if (hus.length) { // 一炮多响 / 抢杠胡
      if (p.kind === 'rob') this.seats[p.from].hand.splice(this.seats[p.from].hand.indexOf(p.tile), 1);
      else this.seats[p.from].discards.pop();
      for (const s of hus) { this.seats[s].hand.push(p.tile); sortHand(this.seats[s].hand); }
      return this.finish(hus.map(seat => ({ seat, selfDraw: false, rob: p.kind === 'rob' })), p.from);
    }
    if (p.kind === 'rob') { // 没人抢，补杠成立
      const me = this.seats[p.from];
      me.hand.splice(me.hand.indexOf(p.tile), 1);
      p.meld.type = 'bugang'; p.meld.tiles.push(p.tile);
      this.payGang(p.from, 'bugang', p.from);
      this.emit('gang', { seat: p.from, tile: p.tile, gangType: 'bugang' });
      this.phase = 'discard'; this.turn = p.from;
      return this.drawFor(p.from, true);
    }
    const gangSeat = [0, 1, 2, 3].find(s => resp(s) === 'gang');
    const pengSeat = [0, 1, 2, 3].find(s => resp(s) === 'peng');
    const chiSeat = [0, 1, 2, 3].find(s => resp(s) === 'chi');
    const seat = gangSeat ?? pengSeat ?? chiSeat;
    if (seat === undefined) return this.nextDraw(p.from);
    const me = this.seats[seat], tile = p.tile;
    this.seats[p.from].discards.pop();
    if (seat === gangSeat) {
      me.hand = me.hand.filter(x => x !== tile);
      me.melds.push({ type: 'gang', tiles: [tile, tile, tile, tile], from: p.from });
      this.payGang(seat, 'gang', p.from);
      this.emit('gang', { seat, tile, gangType: 'gang', from: p.from });
      this.phase = 'discard'; this.turn = seat;
      return this.drawFor(seat, true);
    }
    if (seat === pengSeat) {
      let removed = 0; me.hand = me.hand.filter(x => x !== tile || ++removed > 2);
      me.melds.push({ type: 'peng', tiles: [tile, tile, tile], from: p.from });
      this.emit('peng', { seat, tile, from: p.from });
    } else {
      const tiles = p.responses[seat].tiles;
      for (const x of tiles) me.hand.splice(me.hand.indexOf(x), 1);
      me.melds.push({ type: 'chi', tiles: [...tiles, tile].sort((a, b) => a - b), from: p.from });
      this.emit('chi', { seat, tile, tiles, from: p.from });
    }
    sortHand(me.hand);
    this.phase = 'discard'; this.turn = seat; this.drawn = -1; this.gangShang = false;
    this.emit('turn', { seat });
    this.armTurn(); this.maybeAI();
  }
  nextDraw(from) { this.phase = 'discard'; return this.drawFor((from + 1) % 4, false); }
  drawFor(seat, gang) {
    if (!this.wall.length) return this.finish([], -1); // 流局
    const t = this.wall.pop();
    this.seats[seat].hand.push(t); sortHand(this.seats[seat].hand);
    this.phase = 'discard'; this.turn = seat; this.drawn = t; this.gangShang = !!gang;
    this.emit('draw', { seat, tile: this.aiSeats.has(seat) ? -1 : t, gang: !!gang });
    this.armTurn(); this.maybeAI();
    return true;
  }
  finish(winners, from) {
    clearTimeout(this.timer); this.gen++;
    this.phase = 'over';
    const deltas = (this.gangDeltas || [0, 0, 0, 0]).slice();
    const detail = winners.map(w => {
      const info = winInfo({ hand: this.seats[w.seat].hand, melds: this.seats[w.seat].melds,
        hun: this.hun, selfDraw: w.selfDraw, gangShang: w.selfDraw && this.gangShang, dealer: w.seat === this.dealer });
      const pts = info ? info.points : 1;
      if (w.selfDraw) { for (let s = 0; s < 4; s++) if (s !== w.seat) { this.scores[s] -= pts; deltas[s] -= pts; } }
      else { this.scores[from] -= pts; deltas[from] -= pts; }
      const gain = w.selfDraw ? pts * 3 : pts; this.scores[w.seat] += gain; deltas[w.seat] += gain;
      return { seat: w.seat, selfDraw: !!w.selfDraw, rob: !!w.rob, fans: info?.fans || [], fan: info?.fan || 0, points: pts,
               hand: this.seats[w.seat].hand.slice(), melds: this.seats[w.seat].melds };
    });
    const dealerStays = !winners.length || winners.some(w => w.seat === this.dealer);
    this.result = { winners: detail, from, draw: !winners.length, deltas, scores: this.scores.slice(),
      dealer: this.dealer, nextDealer: dealerStays ? this.dealer : winners[0].seat,
      lian: dealerStays ? this.lian + 1 : 0,
      hands: this.seats.map(s => s.hand.slice()) }; // 结算亮牌
    this.emit('over', { result: this.result });
    return true;
  }
  viewFor(seat) { // 暗牌隔离：只有本人看得到自己的手牌，结算后全亮
    const over = this.phase === 'over';
    return {
      phase: this.phase, turn: this.turn, dealer: this.dealer, lian: this.lian,
      hun: this.hun, indicator: this.indicator, wallLeft: this.wallLeft,
      scores: this.scores.slice(), names: this.names.slice(), you: seat,
      lastDiscard: this.lastDiscard, drawn: seat === this.turn ? this.drawn : -1,
      seats: this.seats.map((s, i) => ({
        hand: i === seat || over ? s.hand.slice() : null, handCount: s.hand.length,
        melds: s.melds, discards: s.discards.slice(), ai: this.aiSeats.has(i),
      })),
      options: this.phase === 'claim' && this.pending?.options[seat] && this.pending.responses[seat] === undefined
        ? this.pending.options[seat] : null,
      claimTile: this.phase === 'claim' && this.pending ? { tile: this.pending.tile, from: this.pending.from, kind: this.pending.kind } : null,
      selfOptions: this.phase === 'discard' && seat === this.turn ? selfOptions(this.state(), seat) : [],
      waits: seat >= 0 && this.seats[seat].hand.length % 3 === 1
        ? waits(this.seats[seat].hand, this.seats[seat].melds.length, this.hun) : [],
      result: over ? this.result : null,
    };
  }
}
