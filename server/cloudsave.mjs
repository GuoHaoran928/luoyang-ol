// 云存档：每个账号一份，手机玩完电脑接着玩。只管存、取、核对，不碰网络；协议和会话在 server.mjs，账号在 accounts.mjs。
//
// 一份记录：{schemaVersion, uid, rev, hash, bytes, at, dev, coins, stamps, save}
//   rev    每写成一次加一。上传时报上「我是在第几版上接着玩的」，对不上就是两台设备各玩各的，退回去让玩家自己选，绝不直接盖
//   hash   存档原文的 sha256，收齐、读盘时都重算核对
//   at/dev 写成的时间（服务器的钟）和哪台设备传的；coins/stamps 是给「选哪份」那张卡看的，从存档里数出来
//   save   存档原文（字符串），一字不改地还给玩家
// 上传下载都切片：单帧上限仍是 4096 字节，不为大存档放宽，见 PART。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CLOUD_SCHEMA = 1;
export const SAVE_MAX = 262144; // 与客户端 JR_MAX / SC_MAX 同数；那边数字符，这里数 UTF-8 字节，只会更严
export const PART = 2700;       // 每片原文字节，base64 后 3600，加上信封也装得进 4096
export const CLOUD_LIMITS = {
  total: 512 * 1024 * 1024,     // 全部存档加起来的上限，满了不收新的，不删旧的
  put: [8, 6000], get: [8, 6000], // [连着几次, 之后多久恢复一次]，按账号
  idleMs: 20e3, xferMs: 120e3,  // 传到一半没动静、拖太久，都作废
  window: 16,                   // 下载时一次给几片，客户端收齐了再要下一批
};
export const CLOUD_TEXT = {
  need_account: '有账号才能云存档', cloud_busy: '上一次还没传完', cloud_bad: '这次没传完整，等会儿再传', cloud_big: '存档太大，传不上去',
  bad_save: '这份存档不对劲，没有收', conflict: '云端有更新的存档', cloud_rate: '传得太勤了，歇一会儿', cloud_full: '服务器放存档的地方满了',
  cloud_down: '服务器这会儿读写不了存档', cloud_none: '云端还没有存档',
};
const HASH_RE = /^[0-9a-f]{64}$/, TEST_COINS = 999999999; // 客户端 ?test=8888 测试档的铜钱数：那边本来就不传，这里再挡一道
export const sha256 = v => crypto.createHash('sha256').update(v).digest('hex');
const utf8 = new TextDecoder('utf-8', { fatal: true });

// 存档像不像样：对象、版本 1 或 2、铜钱是有限的非负数。细项由客户端 jrFix 逐条校验，这里不重复
export function checkSave(text) {
  let o; try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || ![1, 2].includes(o.version)) return null;
  if (typeof o.coins !== 'number' || !Number.isFinite(o.coins) || o.coins < 0 || o.coins >= TEST_COINS) return null;
  const s = o.stamps; return { coins: Math.floor(o.coins), stamps: s && typeof s === 'object' && !Array.isArray(s) ? Math.min(999, Object.keys(s).length) : 0 };
}
export const cleanDev = v => typeof v === 'string' ? v.replace(/[^\p{L}\p{N} ·.\-]/gu, '').trim().slice(0, 24).trim() : '';

// ---- 存哪儿 ---- 两个方法：read(uid) → 记录 / null（没有）/ undefined（读不了，别当成没有）；write(uid, 记录) → Promise<成否>
export class MemorySaves {
  constructor() { this.map = new Map(); this.total = 0; }
  size(uid) { return this.map.get(uid)?.bytes || 0; }
  read(uid) { return this.map.get(uid) || null; }
  async write(uid, rec) { this.total += rec.bytes - this.size(uid); this.map.set(uid, rec); return true; }
}
export class FileSaves {
  constructor(dir, log = console) {
    Object.assign(this, { dir: path.resolve(dir), log, sizes: new Map(), total: 0, blocked: new Set(), errAt: 0, corrupt: 0 });
    let names = []; try { names = fs.readdirSync(this.dir); } catch {}
    for (const f of names) { const p = path.join(this.dir, f);
      try { if (f.startsWith('.tmp-')) fs.unlinkSync(p); // 上回写到一半断电留下的
        else if (/^LY-\w{6}\.json$/.test(f)) this.#sized(f.slice(0, -5), fs.statSync(p).size); } catch {} }
  }
  #sized(uid, n) { this.total += n - (this.sizes.get(uid) || 0); this.sizes.set(uid, n); }
  size(uid) { return this.sizes.get(uid) || 0; }
  #file(uid) { return path.join(this.dir, uid + '.json'); }
  #say(what, e) { if (Date.now() - this.errAt >= 60000) { this.errAt = Date.now(); this.log.error(`[cloud] ${what} code=${e?.code || 'unknown'}`); } }
  read(uid) {
    if (this.blocked.has(uid)) return undefined;
    const file = this.#file(uid); let raw;
    try { if (fs.statSync(file).size > SAVE_MAX * 2 + 4096) return this.#aside(uid, '大得不对'); raw = fs.readFileSync(file, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; this.#say('存档读不了', e); return undefined; }
    let r = null; try { r = JSON.parse(raw); } catch {}
    const sum = r && typeof r.save === 'string' && r.schemaVersion === CLOUD_SCHEMA && r.uid === uid && Number.isInteger(r.rev) && r.rev > 0 && Number.isFinite(r.at) && sha256(r.save) === r.hash && checkSave(r.save);
    if (!sum) return this.#aside(uid, '坏了');
    return { ...r, ...sum, bytes: Buffer.byteLength(r.save), dev: cleanDev(r.dev) };
  }
  // 坏文件改名留底，从头存起；改不了名就先不写它
  #aside(uid, why) {
    this.corrupt++;
    try { fs.renameSync(this.#file(uid), `${this.#file(uid)}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`); this.#sized(uid, 0); this.log.warn(`[cloud] 有一份存档${why}，已改名留底（.corrupt-）`); return null; }
    catch (e) { this.blocked.add(uid); this.log.error(`[cloud] 有一份存档${why}，又改不了名：先不写它 code=${e.code}`); return undefined; }
  }
  async write(uid, rec) {
    if (this.blocked.has(uid)) return false;
    const tmp = path.join(this.dir, `.tmp-${uid}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`), text = JSON.stringify({ schemaVersion: CLOUD_SCHEMA, uid, ...rec }); let f;
    try {
      if (!fs.existsSync(this.dir)) { fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(this.dir, '.gitignore'), '*\n'); }
      f = await fs.promises.open(tmp, 'wx', 0o600); await f.writeFile(text); await f.sync(); await f.close(); f = null;
      await fs.promises.rename(tmp, this.#file(uid)); this.#sized(uid, Buffer.byteLength(text)); return true;
    } catch (e) { try { await f?.close(); } catch {} try { fs.unlinkSync(tmp); } catch {} this.#say('存档写不进去', e); return false; }
  }
}
// 跟账号放一处：DATA_DIR/saves；没设 DATA_DIR 就在账号文件旁边；ACCOUNTS_FILE=off 时账号都不落盘，存档也只放内存
export function openSaves(env, home, log = console) {
  const file = String(env.ACCOUNTS_FILE || '').trim(); if (file.toLowerCase() === 'off') return new MemorySaves();
  return new FileSaves(path.join(String(env.DATA_DIR || '').trim() || (file ? path.dirname(path.resolve(file)) : path.join(home, 'data')), 'saves'), log);
}

const metaOf = r => r && { rev: r.rev, hash: r.hash, bytes: r.bytes, at: r.at, dev: r.dev, coins: r.coins, stamps: r.stamps };
export class CloudSaves {
  constructor({ store = new MemorySaves(), now = Date.now, limits = {} } = {}) {
    Object.assign(this, { store, now, limits: { ...CLOUD_LIMITS, ...limits }, metas: new Map(), tail: new Map() });
    this.stats = { puts: 0, gets: 0, conflicts: 0, rejected: 0, writeErrors: 0 };
  }
  // 概况：对象 / null（没存过）/ undefined（读不了）
  meta(uid) {
    if (this.metas.has(uid)) return this.metas.get(uid);
    const r = this.store.read(uid); if (r === undefined) return undefined;
    if (this.metas.size >= 5000) this.metas.delete(this.metas.keys().next().value);
    const m = metaOf(r); this.metas.set(uid, m); return m;
  }
  read(uid) { const r = this.store.read(uid); return r && { cloud: metaOf(r), save: r.save }; }
  // base 是「我在第几版上接着玩的」，没存过填 0。同一个账号的写排着队来，核对版本和写盘之间插不进别人
  put(uid, job) {
    const run = (this.tail.get(uid) || Promise.resolve()).then(() => this.#put(uid, job)).catch(() => ({ ok: false, code: 'cloud_down' }));
    this.tail.set(uid, run); run.then(() => { if (this.tail.get(uid) === run) this.tail.delete(uid); });
    return run;
  }
  async #put(uid, { save, hash, base, dev }) {
    const no = (code, more) => { this.stats[code === 'conflict' ? 'conflicts' : 'rejected']++; return { ok: false, code, ...more }; };
    const sum = checkSave(save); if (!sum) return no('bad_save');
    const cur = this.meta(uid); if (cur === undefined) return no('cloud_down');
    if (cur && cur.hash === hash) return { ok: true, cloud: cur }; // 同一份又传了一遍（上回的回执没收到），不算新版
    if (base !== (cur ? cur.rev : 0)) return no('conflict', { cloud: cur });
    const bytes = Buffer.byteLength(save); if (this.store.total - this.store.size(uid) + bytes > this.limits.total) return no('cloud_full');
    const rec = { rev: (cur ? cur.rev : 0) + 1, hash, bytes, at: this.now(), dev: cleanDev(dev), ...sum, save };
    if (!await this.store.write(uid, rec)) { this.stats.writeErrors++; return { ok: false, code: 'cloud_down' }; }
    this.stats.puts++; const cloud = metaOf(rec); this.metas.set(uid, cloud); return { ok: true, cloud };
  }
}

// ---- 收片 ---- 头一片带总账（总字节、哈希、基于第几版、设备），后面按顺序来，缺片、乱序、对不上都作废
export class Upload {
  // 返回 {code} 或 {up}
  static open(m, now) {
    const { id, seq, parts, bytes, hash, base } = m;
    if (Number.isInteger(bytes) && bytes > SAVE_MAX) return { code: 'cloud_big' };
    if (!Number.isInteger(id) || id < 1 || seq !== 0 || !Number.isInteger(bytes) || bytes < 2 || parts !== Math.ceil(bytes / PART) ||
      typeof hash !== 'string' || !HASH_RE.test(hash) || !Number.isInteger(base) || base < 0) return { code: 'cloud_bad' };
    return { up: Object.assign(new Upload(), { id, parts, bytes, hash, base, dev: m.dev, next: 0, got: [], from: now, at: now }) };
  }
  stale(now, L) { return now - this.at > L.idleMs || now - this.from > L.xferMs; }
  // 返回错误码；'' 表示还要继续收；收齐了 this.save 就有了
  add(m, now) {
    if (m.id !== this.id || m.seq !== this.next || m.parts !== this.parts || typeof m.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(m.data)) return 'cloud_bad';
    const b = Buffer.from(m.data, 'base64'), want = this.next === this.parts - 1 ? this.bytes - PART * (this.parts - 1) : PART;
    if (b.length !== want) return 'cloud_bad';
    this.got.push(b); this.next++; this.at = now;
    if (this.next < this.parts) return '';
    const all = Buffer.concat(this.got); this.got = [];
    if (sha256(all) !== this.hash) return 'cloud_bad';
    try { this.save = utf8.decode(all); } catch { return 'bad_save'; }
    return '';
  }
}
// ---- 发片 ---- 开始那一刻的原文攥在手里发到底，中途云端又变了也不会拼出半新半旧的
export class Download {
  constructor(id, { cloud, save }, now) { const buf = Buffer.from(save); Object.assign(this, { id, cloud, buf, parts: Math.ceil(buf.length / PART), next: 0, from: now, at: now }); }
  stale(now, L) { return now - this.at > L.idleMs || now - this.from > L.xferMs; }
  batch(n, now) {
    const out = []; this.at = now;
    for (; out.length < n && this.next < this.parts; this.next++) out.push({ t: 'cloud_part', id: this.id, seq: this.next, parts: this.parts, ...(this.next ? {} : { cloud: this.cloud }), data: this.buf.subarray(this.next * PART, (this.next + 1) * PART).toString('base64') });
    return out;
  }
}
