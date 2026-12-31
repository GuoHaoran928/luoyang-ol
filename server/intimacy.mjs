// 网上洛阳亲密值系统纯逻辑原型（2026-12-30 Muse施工，非美术，未部署、未接入server.mjs）
// 设计文档：../hidden_files/intimacy-system-2026-12-30.md（数值以本文件常量为单一事实源）
// 边界：身份=调用方传入的稳定id（2026-12-31 起为账号 UID，访客为「guest:名字」，见 server.mjs 的 bondId）；
// 本模块只管关系/数值/同意状态机，不发铜钱、不转移铜钱、不做动画与网络。
// 铜钱不可玩家间转移是硬规则：送礼的铜钱付给NPC商店作回收口，收礼方得0铜钱，
// 礼物绑定不可转赠/不可出售/不可折现；亲密值不可兑换任何货币或排行榜数值。

export const COPPER_TRANSFERABLE = false;
export const PAIR_DAILY_CAP = 50;      // 每对玩家每日亲密值上限
export const PLAYER_DAILY_CAP = 100;   // 单个玩家跨所有关系每日上限（防小号网络互刷）
export const MAX_POINTS = 3000;
export const TITLE_AT = 300;           // 达此值可结兄弟/闺蜜/情侣（自选称谓，双方确认）
export const TITLES = ['兄弟', '闺蜜', '情侣'];
export const MAX_TITLED_BONDS = 5;     // 兄弟/闺蜜合计上限；情侣另有排他规则（见proposeTitle）
export const RETITLE_COOLDOWN_MS = 7 * 24 * 3600e3;   // 解除称谓后同对再结冷却
export const NEW_COUPLE_COOLDOWN_MS = 72 * 3600e3;    // 解除情侣后与新人再结情侣冷却（防刷称号/仪式）
export const RESTORE_WINDOW_MS = 30 * 24 * 3600e3;    // 解除关系30天内重建恢复50%（拉黑不恢复）
export const ACTION_REQUEST_TTL_MS = 10e3;
export const ACTION_MAX_DISTANCE_M = 3;
export const DECLINE_MUTE = { count: 3, windowMs: 10 * 60e3, muteMs: 10 * 60e3 };

export const LEVELS = [
  { level: 1, at: 0,    name: '初识' },
  { level: 2, at: 100,  name: '熟络' },
  { level: 3, at: 300,  name: '好搭子' }, // 解锁结拜/闺蜜/情侣仪式（最快6天、休闲约2周）
  { level: 4, at: 600,  name: '知交' },
  { level: 5, at: 1000, name: '莫逆' },     // 解锁双人舞、共居申请
  { level: 6, at: 1500, name: '同心' },
  { level: 7, at: 2200, name: '洛阳知己' }, // 封顶等级，数值至3000为止
];

// 双人动作解锁表：全部需双方同意才播放（见requestAction/respondAction），
// 不按称谓类型设门槛——选兄弟/闺蜜也能跳双人舞，不逼玩家选情侣称谓。
// durationMs为服务端状态机占用时长（动画本体归Opus/角色重做，本表只定逻辑占用）。
export const ACTIONS = {
  wave:          { label: '挥手',       level: 1, durationMs: 1500 },
  high_five:     { label: '击掌',       level: 2, durationMs: 2000 },
  sit_together:  { label: '并排坐',     level: 2, durationMs: 0 },     // 持续姿势，任一方移动/取消即结束
  arm_shoulder:  { label: '勾肩搭背',   level: 3, durationMs: 4000 },
  toast:         { label: '碰杯递汤',   level: 3, durationMs: 3000 },
  spin:          { label: '双人转圈',   level: 4, durationMs: 4000 },
  hand_in_hand:  { label: '牵手同行',   level: 4, durationMs: 0 },     // 持续姿势，任一方取消/跑动即结束
  duo_dance:     { label: '双人舞',     level: 5, durationMs: 12000 },
  back_to_back:  { label: '背靠背合照', level: 5, durationMs: 3000 },
  princess_carry:{ label: '公主抱',     level: 6, durationMs: 5000 },  // 抱/被抱角色由发起方选、对方确认时可见
  duo_fireworks: { label: '双人烟花',   level: 6, durationMs: 6000 },
  peony_dance:   { label: '牡丹双人舞', level: 7, durationMs: 15000 },
};

// 获取途径：只奖励共同行为。points为单次值（gift按礼物档位3/5/8，见giftPoints），
// dailyCap为该来源每对每日上限；各来源上限之和>PAIR_DAILY_CAP，玩家自选组合，
// 总量由每对上限封顶。事件真实性由服务端校验后才调用award（见设计文档§3校验列）。
export const SOURCES = {
  co_ride:    { label: '同乘',     points: 2, dailyCap: 10 }, // 每同乘满500m计1次，服务端按位置累计
  duo_task:   { label: '双人任务', points: 8, dailyCap: 16 }, // 双人委托/组队竞速完赛，服务端结算
  photo:      { label: '合照',     points: 4, dailyCap: 8 },  // 同框且双方确认保存
  gift:       { label: '送礼',     points: 0, dailyCap: 10 }, // 档位3/5/8，收礼方确认接受才计
  visit:      { label: '串门',     points: 3, dailyCap: 6 },  // 进对方家停留≥60s并互动（点赞/留言）
  co_activity:{ label: '一起活动', points: 4, dailyCap: 8 },  // 同钓点各钓到一条/一起完成活动点
  duo_action: { label: '双人动作', points: 2, dailyCap: 2 },  // 当日首次完成任一双人动作
};

// 礼物档位：价格为NPC商店售价（铜钱回收口），与收礼方所得无关（恒为0）。
export function giftPoints(priceCopper) {
  if (!Number.isFinite(priceCopper) || priceCopper <= 0) return 0;
  return priceCopper < 30 ? 3 : priceCopper < 80 ? 5 : 8;
}
export function validateGift({ from, to, itemId, priceCopper } = {}) {
  if (!validId(from) || !validId(to) || from === to) return { ok: false, reason: 'bad-players' };
  if (typeof itemId !== 'string' || !itemId) return { ok: false, reason: 'bad-item' };
  const points = giftPoints(priceCopper);
  if (!points) return { ok: false, reason: 'bad-price' };
  // 硬规则回执：调用方据此扣发起方铜钱给商店，绝不给收礼方入账。
  return { ok: true, points, copperChargedToSender: priceCopper, copperToRecipient: 0,
           giftBound: true, giftTransferable: false, giftResellable: false };
}

export function levelOf(points) {
  let cur = LEVELS[0];
  for (const l of LEVELS) if (points >= l.at) cur = l;
  const next = LEVELS.find(l => l.at > points) || null;
  return { level: cur.level, name: cur.name, at: cur.at, nextAt: next ? next.at : null };
}
export function unlockedActions(points) {
  const lv = levelOf(points).level;
  return Object.keys(ACTIONS).filter(id => ACTIONS[id].level <= lv);
}
// 日界：Asia/Shanghai 自然日（中国无夏令时，固定UTC+8），与排行榜周界口径一致。
export function dayKey(now) {
  return new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
}
function validId(id) {
  return typeof id === 'string' && id.trim() === id && id.length >= 1 && id.length <= 32 &&
    !/[|>\u0000-\u001f\u007f]/.test(id);
}
const pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
const dirKey = (a, b) => a + '>' + b;

export class IntimacySystem {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.pairs = new Map();        // pairKey -> pair记录
    this.blocks = new Set();       // dirKey 拉黑（单向记录、双向生效）
    this.pendingPair = new Map();  // dirKey(from>to) -> expiresAt
    this.pendingTitle = new Map(); // dirKey(from>to) -> {title, expiresAt}
    this.pendingAction = new Map();// dirKey(from>to) -> {actionId, role, expiresAt}
    this.playing = new Map();      // pairKey -> {actionId, from, until(0=持续姿势)}
    this.declines = new Map();     // dirKey(from>to) -> [timestamps]
    this.mutedUntil = new Map();   // dirKey(from>to) -> ts（动作请求被拒过多）
    this.coupleCooldownUntil = new Map(); // playerId -> ts
    this.seenEvents = new Map();   // eventId -> dayKey（幂等去重）
    this.playerDay = new Map();    // playerId -> {day, total}
  }

  // ---- 关系建立：双方确认才开始记录，单方刷不出来 ----
  requestPair(from, to) {
    if (!validId(from) || !validId(to) || from === to) return { ok: false, reason: 'bad-players' };
    if (this.isBlocked(from, to)) return { ok: false, reason: 'blocked' };
    const p = this.pairs.get(pairKey(from, to));
    if (p && p.status === 'active') return { ok: false, reason: 'already-active' };
    if (this.pendingPair.has(dirKey(to, from))) return this.#establish(from, to); // 互发申请=双方确认
    this.pendingPair.set(dirKey(from, to), this.now() + 7 * 24 * 3600e3);
    return { ok: true, pending: true };
  }
  acceptPair(accepter, requester) {
    const exp = this.pendingPair.get(dirKey(requester, accepter));
    if (!exp || exp < this.now()) return { ok: false, reason: 'no-pending' };
    if (this.isBlocked(accepter, requester)) return { ok: false, reason: 'blocked' };
    return this.#establish(accepter, requester);
  }
  declinePair(decliner, requester) { this.pendingPair.delete(dirKey(requester, decliner)); return { ok: true }; }
  #establish(a, b) {
    this.pendingPair.delete(dirKey(a, b)); this.pendingPair.delete(dirKey(b, a));
    const key = pairKey(a, b), now = this.now();
    const old = this.pairs.get(key);
    // 解除后30天内重建恢复50%（后悔药）；拉黑清零的记录points已为0，天然不恢复。
    const restored = (old && old.status === 'dissolved' && now - old.dissolvedAt <= RESTORE_WINDOW_MS)
      ? Math.floor(old.points / 2) : 0;
    const pair = { a: key.split('|')[0], b: key.split('|')[1], status: 'active',
      points: restored, title: null, titleAt: 0, retitleAt: 0,
      day: dayKey(now), dayTotal: 0, dayBySource: {}, createdAt: now, dissolvedAt: 0 };
    this.pairs.set(key, pair);
    return { ok: true, established: true, restoredPoints: restored, pair: this.#snapshot(pair) };
  }

  // ---- 获取：服务端校验事件真实性后调用；eventId幂等，超限部分截断不报错 ----
  award(a, b, source, eventId, opts = {}) {
    const now = this.now(), day = dayKey(now);
    const pair = this.pairs.get(pairKey(a, b));
    if (!pair || pair.status !== 'active') return { ok: false, reason: 'no-active-pair', awarded: 0 };
    if (this.isBlocked(a, b)) return { ok: false, reason: 'blocked', awarded: 0 };
    if (!Object.hasOwn(SOURCES, source)) return { ok: false, reason: 'bad-source', awarded: 0 };
    if (typeof eventId !== 'string' || !eventId) return { ok: false, reason: 'bad-event', awarded: 0 };
    if (this.seenEvents.has(eventId)) return { ok: false, reason: 'duplicate-event', awarded: 0 };
    let want = SOURCES[source].points;
    if (source === 'gift') {
      want = opts.points;
      if (![3, 5, 8].includes(want)) return { ok: false, reason: 'bad-gift-tier', awarded: 0 };
    }
    this.#rollDay(pair, day);
    const srcUsed = pair.dayBySource[source] || 0;
    const room = Math.min(
      SOURCES[source].dailyCap - srcUsed,
      PAIR_DAILY_CAP - pair.dayTotal,
      PLAYER_DAILY_CAP - this.#playerTotal(a, day),
      PLAYER_DAILY_CAP - this.#playerTotal(b, day),
      MAX_POINTS - pair.points);
    const awarded = Math.max(0, Math.min(want, room));
    this.seenEvents.set(eventId, day);
    if (this.seenEvents.size > 50000) // 只留当日事件id，防无界增长
      for (const [id, d] of this.seenEvents) if (d !== day) this.seenEvents.delete(id);
    if (awarded > 0) {
      const before = levelOf(pair.points).level;
      pair.points += awarded; pair.dayTotal += awarded;
      pair.dayBySource[source] = srcUsed + awarded;
      this.#addPlayerTotal(a, day, awarded); this.#addPlayerTotal(b, day, awarded);
      const after = levelOf(pair.points);
      return { ok: true, awarded, points: pair.points, level: after.level,
               levelUp: after.level > before, titleUnlocked: pair.points >= TITLE_AT && !pair.title };
    }
    return { ok: true, awarded: 0, capped: true, points: pair.points, level: levelOf(pair.points).level };
  }

  // ---- 结拜/闺蜜/情侣：达值+双方确认+仪式同场；称谓自选，系统不校验性别/现实关系 ----
  proposeTitle(from, to, title, opts = {}) {
    const pair = this.pairs.get(pairKey(from, to));
    if (!pair || pair.status !== 'active') return { ok: false, reason: 'no-active-pair' };
    if (!TITLES.includes(title)) return { ok: false, reason: 'bad-title' };
    if (pair.points < TITLE_AT) return { ok: false, reason: 'points-too-low', need: TITLE_AT, points: pair.points };
    if (pair.title) return { ok: false, reason: 'already-titled', title: pair.title };
    if (this.now() < pair.retitleAt) return { ok: false, reason: 'retitle-cooldown', until: pair.retitleAt };
    if (!opts.bothPresent) return { ok: false, reason: 'ceremony-needs-both-present' };
    if (title === '情侣') {
      for (const p of [from, to]) {
        if (this.now() < (this.coupleCooldownUntil.get(p) || 0))
          return { ok: false, reason: 'new-couple-cooldown', player: p };
        if (this.#titledBonds(p).some(x => x.title === '情侣'))
          return { ok: false, reason: 'already-has-couple', player: p }; // 情侣排他：同时只能有一位
      }
    } else {
      for (const p of [from, to])
        if (this.#titledBonds(p).filter(x => x.title !== '情侣').length >= MAX_TITLED_BONDS)
          return { ok: false, reason: 'too-many-bonds', player: p };
    }
    this.pendingTitle.set(dirKey(from, to), { title, expiresAt: this.now() + 60e3 });
    return { ok: true, pending: true, title };
  }
  acceptTitle(accepter, proposer) {
    const pend = this.pendingTitle.get(dirKey(proposer, accepter));
    if (!pend || pend.expiresAt < this.now()) return { ok: false, reason: 'no-pending' };
    const pair = this.pairs.get(pairKey(accepter, proposer));
    if (!pair || pair.status !== 'active' || pair.title) return { ok: false, reason: 'pair-changed' };
    this.pendingTitle.delete(dirKey(proposer, accepter));
    pair.title = pend.title; pair.titleAt = this.now();
    return { ok: true, title: pair.title, pair: this.#snapshot(pair) };
  }
  declineTitle(decliner, proposer) { this.pendingTitle.delete(dirKey(proposer, decliner)); return { ok: true }; }
  #titledBonds(player) {
    return [...this.pairs.values()].filter(p =>
      p.status === 'active' && p.title && (p.a === player || p.b === player));
  }

  // ---- 双人动作同意状态机：请求->对方同意才播放；拒绝/超时/取消都不播放 ----
  requestAction(from, to, actionId, opts = {}) {
    const now = this.now();
    const pair = this.pairs.get(pairKey(from, to));
    if (!pair || pair.status !== 'active') return { ok: false, reason: 'no-active-pair' };
    if (this.isBlocked(from, to)) return { ok: false, reason: 'blocked' };
    if (!Object.hasOwn(ACTIONS, actionId)) return { ok: false, reason: 'bad-action' };
    if (levelOf(pair.points).level < ACTIONS[actionId].level)
      return { ok: false, reason: 'locked', needLevel: ACTIONS[actionId].level };
    if (Number.isFinite(opts.distanceM) && opts.distanceM > ACTION_MAX_DISTANCE_M)
      return { ok: false, reason: 'too-far' };
    if (now < (this.mutedUntil.get(dirKey(from, to)) || 0))
      return { ok: false, reason: 'request-muted', until: this.mutedUntil.get(dirKey(from, to)) };
    this.#expirePlaying(pairKey(from, to), now);
    if (this.playing.has(pairKey(from, to))) return { ok: false, reason: 'already-playing' };
    if (this.pendingAction.has(dirKey(from, to)) || this.pendingAction.has(dirKey(to, from)))
      return { ok: false, reason: 'already-pending' };
    this.pendingAction.set(dirKey(from, to),
      { actionId, role: opts.role === 'carrier' ? 'carrier' : 'initiator', expiresAt: now + ACTION_REQUEST_TTL_MS });
    return { ok: true, pending: true, actionId, expiresAt: now + ACTION_REQUEST_TTL_MS };
  }
  respondAction(responder, requester, accept) {
    const now = this.now();
    const pend = this.pendingAction.get(dirKey(requester, responder));
    if (!pend || pend.expiresAt < now) { this.pendingAction.delete(dirKey(requester, responder));
      return { ok: false, reason: 'no-pending' }; }
    this.pendingAction.delete(dirKey(requester, responder));
    if (!accept) {
      // 防骚扰：10分钟内被同一人拒绝3次，发起方对该玩家的动作请求静默10分钟。
      const key = dirKey(requester, responder);
      const list = (this.declines.get(key) || []).filter(t => now - t < DECLINE_MUTE.windowMs);
      list.push(now); this.declines.set(key, list);
      if (list.length >= DECLINE_MUTE.count) this.mutedUntil.set(key, now + DECLINE_MUTE.muteMs);
      return { ok: true, accepted: false };
    }
    const until = ACTIONS[pend.actionId].durationMs ? now + ACTIONS[pend.actionId].durationMs : 0;
    this.playing.set(pairKey(requester, responder),
      { actionId: pend.actionId, from: requester, role: pend.role, startedAt: now, until });
    return { ok: true, accepted: true, actionId: pend.actionId, startedAt: now, until };
  }
  cancelAction(a, b) { // 任一方随时取消：待确认请求或播放中动作立即结束，无惩罚
    const had = this.pendingAction.delete(dirKey(a, b)) || this.pendingAction.delete(dirKey(b, a)) ||
      this.playing.delete(pairKey(a, b));
    return { ok: true, cancelled: had };
  }
  #expirePlaying(key, now) {
    const p = this.playing.get(key);
    if (p && p.until && p.until <= now) this.playing.delete(key);
  }

  // ---- 解除/拉黑：单方即时生效，不需对方同意（安全优先于仪式感）----
  dissolveTitle(a, b) { // 只解称谓，亲密值保留；同对7天内不可再结
    const pair = this.pairs.get(pairKey(a, b));
    if (!pair || pair.status !== 'active' || !pair.title) return { ok: false, reason: 'no-title' };
    const was = pair.title;
    pair.title = null; pair.titleAt = 0; pair.retitleAt = this.now() + RETITLE_COOLDOWN_MS;
    if (was === '情侣') for (const p of [a, b])
      this.coupleCooldownUntil.set(p, this.now() + NEW_COUPLE_COOLDOWN_MS);
    return { ok: true, dissolvedTitle: was, points: pair.points };
  }
  dissolve(a, b) { // 解关系：称谓一并解除，数值冻结30天（重建恢复50%），动作/共居权限立即失效
    const pair = this.pairs.get(pairKey(a, b));
    if (!pair || pair.status !== 'active') return { ok: false, reason: 'no-active-pair' };
    if (pair.title === '情侣') for (const p of [a, b])
      this.coupleCooldownUntil.set(p, this.now() + NEW_COUPLE_COOLDOWN_MS);
    pair.status = 'dissolved'; pair.title = null; pair.titleAt = 0; pair.dissolvedAt = this.now();
    this.#clearTransient(a, b);
    return { ok: true, frozenPoints: pair.points };
  }
  block(from, to) { // 拉黑：关系解除且数值清零不恢复，双方不可再互动/申请（直至拉黑方解除）
    if (!validId(from) || !validId(to) || from === to) return { ok: false, reason: 'bad-players' };
    this.blocks.add(dirKey(from, to));
    const pair = this.pairs.get(pairKey(from, to));
    if (pair) { pair.status = 'dissolved'; pair.points = 0; pair.title = null; pair.dissolvedAt = this.now(); }
    this.#clearTransient(from, to);
    return { ok: true, blocked: true };
  }
  unblock(from, to) { this.blocks.delete(dirKey(from, to)); return { ok: true }; } // 解除拉黑不恢复关系/数值
  isBlocked(a, b) { return this.blocks.has(dirKey(a, b)) || this.blocks.has(dirKey(b, a)); }
  #clearTransient(a, b) {
    this.pendingPair.delete(dirKey(a, b)); this.pendingPair.delete(dirKey(b, a));
    this.pendingTitle.delete(dirKey(a, b)); this.pendingTitle.delete(dirKey(b, a));
    this.pendingAction.delete(dirKey(a, b)); this.pendingAction.delete(dirKey(b, a));
    this.playing.delete(pairKey(a, b));
  }

  // ---- 查询 ----
  getPair(a, b) {
    const pair = this.pairs.get(pairKey(a, b));
    return pair ? this.#snapshot(pair) : null;
  }
  listPairs(player) {
    return [...this.pairs.values()]
      .filter(p => p.status === 'active' && (p.a === player || p.b === player))
      .map(p => this.#snapshot(p));
  }
  #snapshot(pair) {
    const lv = levelOf(pair.points);
    return { a: pair.a, b: pair.b, status: pair.status, points: pair.points,
      level: lv.level, levelName: lv.name, nextAt: lv.nextAt, title: pair.title,
      titleUnlocked: pair.points >= TITLE_AT, unlockedActions: unlockedActions(pair.points),
      dayTotal: pair.day === dayKey(this.now()) ? pair.dayTotal : 0, dayCap: PAIR_DAILY_CAP };
  }
  #rollDay(pair, day) {
    if (pair.day !== day) { pair.day = day; pair.dayTotal = 0; pair.dayBySource = {}; }
  }
  #playerTotal(player, day) {
    const rec = this.playerDay.get(player);
    return rec && rec.day === day ? rec.total : 0;
  }
  #addPlayerTotal(player, day, n) {
    this.playerDay.set(player, { day, total: this.#playerTotal(player, day) + n });
  }
}
