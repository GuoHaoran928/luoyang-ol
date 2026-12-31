// 网上洛阳联机排行榜（2026-12-30 Muse施工，非Opus；本地实现，未部署）
// 财富榜/钓鱼榜/竞速榜 + 可扩展注册表。无账号体系：身份=昵称等价键，
// 成绩由客户端上报，服务端只做合理性/频率/来源标记校验，不能证明成绩真实
// （改存档/改客户端仍可刷到上限内数值，见 LEADERBOARD.md 防刷边界）。
import fs from 'node:fs';
import path from 'node:path';

// 鱼种重量上限与 oldcity-v1/src/price.js FSH.list 的 kg 区间对账（改价目表须同步）
export const FISH_CAPS = { '鲫鱼': .5, '鲢鱼': 4, '鲤鱼': 4, '草鱼': 6, '黄颡鱼': .3, '鲶鱼': 3, '黑鱼': 3.5, '洛河大鲤鱼': 14 };
// 赛道最快/最慢合理秒数：按赛道长度与组别极速留宽裕余量，只挡明显不可能值
export const BOARDS = {
  wealth: { label: '财富榜', unit: '铜钱', dir: 'desc', int: true, min: 0, max: 2000000,
    // 峰值增长限速：钓鱼时薪约360-620+日常上限，持续1500/时已宽裕；首报基线封顶5万
    growth: { burst: 1000, perHour: 1500, firstMax: 50000 }, weekly: 'peak' },
  fish_big: { label: '钓鱼榜·最大一尾', unit: 'kg', dir: 'desc', min: .01, max: 14, weekly: 'best',
    // hasOwn 而非 in：'constructor'/'__proto__' 等原型键 in 亦为真，探针实证可绕鱼种上限报 14kg
    meta: m => (m && typeof m.species === 'string' && Object.hasOwn(FISH_CAPS, m.species)) ? { species: m.species } : null,
    capOf: m => FISH_CAPS[m.species] },
  fish_total: { label: '钓鱼榜·总渔获', unit: '尾', dir: 'desc', int: true, min: 0, max: 1000000,
    growth: { burst: 50, perHour: 200, firstMax: 100000 }, weekly: 'delta' },
  race_luohe_car: { label: '竞速榜·洛河计时赛车组', unit: '秒', dir: 'asc', min: 45, max: 3600, weekly: 'best' },
  race_luohe_foot: { label: '竞速榜·洛河计时赛步行组', unit: '秒', dir: 'asc', min: 180, max: 7200, weekly: 'best' },
  race_kaiyuan_car: { label: '竞速榜·泉舜湖畔汽车单圈', unit: '秒', dir: 'asc', min: 40, max: 1800, weekly: 'best' },
  race_kaiyuan_moto: { label: '竞速榜·泉舜湖畔摩托单圈', unit: '秒', dir: 'asc', min: 45, max: 1800, weekly: 'best' },
  race_kaiyuan_ebike: { label: '竞速榜·泉舜湖畔电动车单圈', unit: '秒', dir: 'asc', min: 80, max: 2400, weekly: 'best' },
  race_kaiyuan_bike: { label: '竞速榜·泉舜湖畔自行车单圈', unit: '秒', dir: 'asc', min: 110, max: 3600, weekly: 'best' },
};
export const SOURCES = new Set(['event', 'save-sync']); // event=刚结算上报 save-sync=本地存档同步(未核实)
const SUBMIT_GAP_MS = 5000, QUERY_GAP_MS = 1000, PRIVACY_GAP_MS = 5000;
const BOARD_CAP = 20000, OPTOUT_CAP = 20000, FILE_MAX = 16 * 1024 * 1024;
const RATE_MAP_PRUNE_AT = 8192; // 限频表超此规模才扫过期项（至多 1 次/秒），防昵称 churn 无界增长
// 回读昵称/key 坏字符与 server.mjs cleanName 剥除类同口径（ZWNJ/ZWJ/VS 保留）+ 孤立代理
const LB_BAD_NAME_RE = /[<>&"'\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

// 周界：Asia/Shanghai 周一00:00（中国无夏令时，固定UTC+8）
export function weekKey(now) {
  const d = new Date(now + 8 * 3600000), day = (d.getUTCDay() + 6) % 7;
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return mon.toISOString().slice(0, 10);
}
const better = (def, a, b) => def.dir === 'desc' ? a > b : a < b;

export class Leaderboard {
  constructor({ file = '', now = () => Date.now() } = {}) {
    this.file = file; this.now = now;
    this.boards = new Map(Object.keys(BOARDS).map(k => [k, new Map()])); // board -> key -> entry
    this.optOut = new Set(); this.lastSubmit = new Map(); this.lastQuery = new Map();
    this.lastPrivacy = new Map(); this.lastRatePrune = 0;
    this.stats = { accepted: 0, rejected: 0, queries: 0, saves: 0, saveErrors: 0, corrupt: 0, restored: 0 };
    this.blocked = false; // 损坏文件隔离失败时禁止覆盖
    if (file) this.load();
  }
  registerBoard(id, def) { // 扩展新榜：校验定义后注册（运行期仅代码调用，不接受客户端注册）
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{1,31}$/.test(id) ||
        this.boards.has(id) || Object.hasOwn(BOARDS, id)) return false;
    if (!def || typeof def !== 'object' || !['desc', 'asc'].includes(def.dir) ||
        !Number.isFinite(def.min) || !Number.isFinite(def.max) || !(def.min < def.max)) return false;
    if (def.weekly !== undefined && !['peak', 'best', 'delta'].includes(def.weekly)) return false;
    if (def.meta !== undefined && typeof def.meta !== 'function') return false;
    if (def.capOf !== undefined && typeof def.capOf !== 'function') return false;
    // growth 字段不全会使限速 allowance 变 NaN 而失效（探针实证），注册时整表校验
    if (def.growth !== undefined && (!def.growth || typeof def.growth !== 'object' ||
        !['burst', 'perHour', 'firstMax'].every(k =>
          Number.isFinite(def.growth[k]) && def.growth[k] >= 0))) return false;
    BOARDS[id] = { weekly: 'best', ...def }; this.boards.set(id, new Map()); return true;
  }
  pruneRateMaps(now) { // 只删已过限频窗口的项，不改变任何限频判定
    if (now - this.lastRatePrune < 1000) return;
    if (this.lastSubmit.size <= RATE_MAP_PRUNE_AT && this.lastQuery.size <= RATE_MAP_PRUNE_AT &&
        this.lastPrivacy.size <= RATE_MAP_PRUNE_AT) return;
    this.lastRatePrune = now;
    for (const [k, t] of this.lastSubmit) if (now - t >= SUBMIT_GAP_MS) this.lastSubmit.delete(k);
    for (const [k, t] of this.lastQuery) if (now - t >= QUERY_GAP_MS) this.lastQuery.delete(k);
    for (const [k, t] of this.lastPrivacy) if (now - t >= PRIVACY_GAP_MS) this.lastPrivacy.delete(k);
  }
  setPrivacy(key, optIn) {
    const now = this.now(); this.pruneRateMaps(now);
    // 无状态变化（重复退出/重复同意）直接回 ok 不落盘：探针实证旧口径重复
    // optIn:false 每条都全量同步写快照，单连接 30 条/秒即可刷写放大。
    // 真状态变化限频 5 秒/人，防同意/退出反复横跳同样刷写；被限频时不做
    // 任何变更（条目不删、同意状态不变），客户端 5 秒后重试。
    const changes = optIn ? this.optOut.has(key)
      : (!this.optOut.has(key) || [...this.boards.values()].some(b => b.has(key)));
    if (!changes) return { ok: true, optIn: !!optIn, ...(optIn ? {} : { removed: 0 }) };
    if (now - (this.lastPrivacy.get(key) || 0) < PRIVACY_GAP_MS)
      return { ok: false, code: 'rate_limited' };
    this.lastPrivacy.set(key, now);
    if (optIn) { this.optOut.delete(key); this.save(); return { ok: true, optIn: true }; }
    this.optOut.add(key);
    // 退出墓碑上限：昵称 churn 可无界撑大集合与快照；超限淘汰最旧墓碑
    // （其条目早已删除，上报仍须客户端显式 optIn:true 才可能重新上榜）
    while (this.optOut.size > OPTOUT_CAP) this.optOut.delete(this.optOut.values().next().value);
    let removed = 0;
    for (const b of this.boards.values()) if (b.delete(key)) removed++;
    this.save(); return { ok: true, optIn: false, removed };
  }
  remove(key, board) { // 管理员处置：删单榜或全部
    let removed = 0;
    for (const [id, b] of this.boards) if ((!board || board === id) && b.delete(key)) removed++;
    if (removed) this.save(); return removed;
  }
  submit({ key, name, board, value, meta, source, optIn }) {
    const reject = code => { this.stats.rejected++; return { ok: false, code }; };
    const now = this.now(); this.pruneRateMaps(now);
    // 榜名须为字符串且为自有键：数组靠 toString 冒充、'__proto__' 命中原型
    // 对象都一律 unknown_board，不靠 map.get 兜底
    const def = typeof board === 'string' && Object.hasOwn(BOARDS, board) ? BOARDS[board] : null;
    const map = def ? this.boards.get(board) : null;
    if (!def || !map) return reject('unknown_board');
    if (optIn !== true) return reject('not_opted_in'); // 隐私：未明确同意不上榜
    if (this.optOut.has(key)) return reject('opted_out');
    if (!SOURCES.has(source)) return reject('bad_source');
    if (typeof value !== 'number' || !Number.isFinite(value)) return reject('bad_value');
    if (def.int && !Number.isInteger(value)) return reject('bad_value');
    const cleanMeta = def.meta ? def.meta(meta) : {};
    if (cleanMeta === null) return reject('bad_meta');
    const cap = def.capOf ? def.capOf(cleanMeta) : def.max;
    if (value < def.min || value > Math.min(def.max, cap)) return reject('out_of_range');
    const gapKey = key + '|' + board, last = this.lastSubmit.get(gapKey) || 0;
    if (now - last < SUBMIT_GAP_MS) return reject('rate_limited');
    const prev = map.get(key);
    if (def.growth) { // 累计型：峰值增长限速，下降(花钱)不限，回到旧峰值不限
      if (!prev && value > def.growth.firstMax) return reject('first_too_large');
      if (prev && value > prev.peak) {
        const allow = def.growth.burst + def.growth.perHour * Math.max(0, now - prev.peakAt) / 3600000;
        if (value - prev.peak > allow) return reject('growth_too_fast');
      }
    }
    if (!prev && map.size >= BOARD_CAP) { // 满榜：只接受能挤掉末位者
      let worst = null;
      for (const e of map.values()) if (!worst || better(def, worst.value, e.value)) worst = e;
      if (!better(def, value, worst.value)) return reject('board_full');
      map.delete(worst.key);
    }
    this.lastSubmit.set(gapKey, now);
    const wk = weekKey(now);
    let entry;
    if (!prev) entry = { key, name, value, meta: cleanMeta, source, ts: now,
      peak: value, peakAt: now, wk, weekValue: def.weekly === 'delta' ? 0 : value,
      weekBase: value, weekMeta: cleanMeta, weekSource: source, weekTs: now };
    else {
      entry = prev; entry.name = name; const oldValue = prev.value;
      // 总榜：累计型取最新值(财富可降)，纪录型取最佳
      if (def.growth || better(def, value, entry.value)) {
        entry.value = value; entry.meta = cleanMeta; entry.source = source; entry.ts = now;
      }
      if (value > entry.peak) { entry.peak = value; entry.peakAt = now; }
      if (entry.wk !== wk) { entry.wk = wk; entry.weekBase = def.weekly === 'delta' ? oldValue : value;
        entry.weekValue = def.weekly === 'delta' ? Math.max(0, value - entry.weekBase) : value;
        entry.weekMeta = cleanMeta; entry.weekSource = source; entry.weekTs = now; }
      else if (def.weekly === 'delta') {
        const d = Math.max(0, value - entry.weekBase);
        if (d > entry.weekValue) { entry.weekValue = d; entry.weekTs = now; entry.weekSource = source; }
      } else if (def.weekly === 'peak' ? value > entry.weekValue : better(def, value, entry.weekValue)) {
        entry.weekValue = value; entry.weekMeta = cleanMeta; entry.weekSource = source; entry.weekTs = now;
      }
    }
    map.set(key, entry); this.stats.accepted++; this.save();
    return { ok: true, board, value: entry.value, weekValue: entry.weekValue,
      rank: this.rankOf(board, 'all', key), weekRank: this.rankOf(board, 'week', key) };
  }
  rows(board, period) {
    const def = BOARDS[board], wk = weekKey(this.now());
    return [...this.boards.get(board).values()]
      .filter(e => period !== 'week' || e.wk === wk)
      .map(e => ({ key: e.key, name: e.name,
        value: period === 'week' ? e.weekValue : e.value,
        meta: period === 'week' ? e.weekMeta : e.meta,
        source: period === 'week' ? e.weekSource : e.source,
        ts: period === 'week' ? e.weekTs : e.ts }))
      .sort((a, b) => (def.dir === 'desc' ? b.value - a.value : a.value - b.value) || a.ts - b.ts);
  }
  rankOf(board, period, key) {
    const i = this.rows(board, period).findIndex(r => r.key === key);
    return i < 0 ? null : i + 1;
  }
  query({ key, board, period = 'all', limit = 50 }) {
    const def = typeof board === 'string' && Object.hasOwn(BOARDS, board) ? BOARDS[board] : null;
    if (!def || !this.boards.has(board)) return { ok: false, code: 'unknown_board' };
    if (!['all', 'week'].includes(period)) return { ok: false, code: 'bad_period' };
    const now = this.now(); this.pruneRateMaps(now);
    const last = this.lastQuery.get(key) || 0;
    if (now - last < QUERY_GAP_MS) return { ok: false, code: 'rate_limited' };
    this.lastQuery.set(key, now); this.stats.queries++;
    const all = this.rows(board, period);
    // limit 只认正有限数并夹到 1..100，其余（字符串/数组/NaN/≤0）回默认 50，
    // 不靠 |0 的 32 位回绕（1e21 曾变负数只回 1 行）
    const lim = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.min(100, Math.max(1, Math.floor(limit))) : 50;
    const mine = all.findIndex(r => r.key === key);
    return { ok: true, board, label: def.label, unit: def.unit, period,
      week: period === 'week' ? weekKey(now) : undefined, total: all.length,
      rows: all.slice(0, lim).map((r, i) => ({ rank: i + 1, name: r.name, value: r.value,
        meta: r.meta, source: r.source, ts: r.ts })),
      me: mine < 0 ? null : { rank: mine + 1, name: all[mine].name, value: all[mine].value } };
  }
  save() { // 原子写0600，与STATE_FILE同口径；未配置纯内存
    if (!this.file || this.blocked) return false;
    try {
      const data = { version: 1, savedAt: this.now(), optOut: [...this.optOut],
        boards: Object.fromEntries([...this.boards].map(([id, m]) => [id, [...m.values()]])) };
      const dir = path.dirname(path.resolve(this.file));
      const tmp = path.join(dir, `.${path.basename(this.file)}.tmp-${process.pid}-${Date.now()}`);
      fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(tmp, this.file); this.stats.saves++; return true;
    } catch { this.stats.saveErrors++; return false; }
  }
  load() {
    let raw;
    try { const st = fs.statSync(this.file);
      if (st.size > FILE_MAX) return this.quarantine('超过16MiB');
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) { if (e.code !== 'ENOENT') this.quarantine('读取失败'); return; }
    let data; try { data = JSON.parse(raw); } catch { return this.quarantine('JSON损坏'); }
    // boards:null 的 typeof 也是 object，旧口径放行后 Object.entries 抛错崩启动（探针实证）
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.version !== 1 ||
        !data.boards || typeof data.boards !== 'object' || Array.isArray(data.boards) ||
        !Array.isArray(data.optOut))
      return this.quarantine('结构不符');
    for (const k of data.optOut)
      if (typeof k === 'string' && k && k.length <= 64 && !LB_BAD_NAME_RE.test(k)) this.optOut.add(k);
    while (this.optOut.size > OPTOUT_CAP) this.optOut.delete(this.optOut.values().next().value);
    const now = this.now(), tsOk = t => Number.isFinite(t) && t >= 0 && t <= now + 7 * 86400000;
    const numOk = (def, v, lo, hi) => typeof v === 'number' && Number.isFinite(v) &&
      (!def.int || Number.isInteger(v)) && v >= lo && v <= hi;
    for (const [id, list] of Object.entries(data.boards)) {
      const def = Object.hasOwn(BOARDS, id) ? BOARDS[id] : null, map = this.boards.get(id);
      if (!def || !map || !Array.isArray(list)) continue; // 未知榜丢弃，不拖垮其余
      for (const e of list) {
        if (map.size >= BOARD_CAP) break;
        // 回读与上报同口径校验：旧口径只查 value，周值/峰值/时间戳/昵称
        // 不查——损坏或被改的快照可塞入周榜天文数字、peakAt 负数绕增长
        // 限速、双向控制符昵称原样下发（探针实证）。坏条目丢弃、好条目保留。
        if (!e || typeof e !== 'object' || Array.isArray(e) ||
            typeof e.key !== 'string' || !e.key || e.key.length > 64 || LB_BAD_NAME_RE.test(e.key) ||
            typeof e.name !== 'string' || !e.name || e.name.length > 64 || LB_BAD_NAME_RE.test(e.name) ||
            map.has(e.key) || this.optOut.has(e.key) || // 重复 key 不覆盖先到者
            !numOk(def, e.value, def.min, def.max) || !SOURCES.has(e.source) || !tsOk(e.ts)) continue;
        const meta = def.meta ? def.meta(e.meta) : {};
        if (meta === null || (def.capOf && e.value > def.capOf(meta))) continue;
        const peak = e.peak === undefined ? e.value : e.peak;
        const peakAt = e.peakAt === undefined ? e.ts : e.peakAt;
        const weekBase = e.weekBase === undefined ? e.value : e.weekBase;
        const weekTs = e.weekTs === undefined ? e.ts : e.weekTs;
        if (!numOk(def, peak, e.value, def.max) || !tsOk(peakAt) ||
            !numOk(def, weekBase, def.min, def.max) || !tsOk(weekTs)) continue;
        const weekMeta = def.meta ? (def.meta(e.weekMeta) || meta) : {};
        // wk 须为真实周一日期；非法 wk 按过期周处理（总榜保留、周字段重置，
        // 下次上报重新开周），不让垃圾 weekValue 借当前周字符串上周榜
        const wkValid = typeof e.wk === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.wk) &&
          weekKey(Date.parse(e.wk + 'T00:00:00+08:00')) === e.wk;
        let wk = '', weekValue = def.weekly === 'delta' ? 0 : e.value;
        if (wkValid) {
          const wv = e.weekValue === undefined ? weekValue : e.weekValue;
          const hi = def.weekly === 'delta' ? def.max
            : Math.min(def.max, def.capOf ? def.capOf(weekMeta) : def.max);
          const lo = def.weekly === 'delta' ? 0 : def.min;
          if (!numOk(def, wv, lo, hi)) continue;
          wk = e.wk; weekValue = wv;
        }
        map.set(e.key, { key: e.key, name: e.name, value: e.value, meta, source: e.source, ts: e.ts,
          peak, peakAt, wk, weekValue, weekBase: wkValid ? weekBase : e.value,
          weekMeta: wkValid ? weekMeta : meta,
          weekSource: SOURCES.has(e.weekSource) ? e.weekSource : e.source,
          weekTs: wkValid ? weekTs : e.ts });
        this.stats.restored++;
      }
    }
  }
  quarantine(why) {
    this.stats.corrupt++;
    try { fs.renameSync(this.file, `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
      console.error(`[leaderboard] 排行榜文件损坏(${why})，已隔离保留证据，从空榜启动`); }
    catch { this.blocked = true;
      console.error(`[leaderboard] 排行榜文件损坏(${why})且隔离失败，禁止覆盖原文件，本次运行纯内存`); }
  }
}
