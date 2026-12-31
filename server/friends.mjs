// 联机好友层：谁和谁是好友、谁在线、申请与限流。关系记在账号记录里（accounts.mjs 负责落盘），这里不碰网络。
// 全程按 UID；名字只在「加好友」时可以拿来找人。测试 friends-test.mjs，接线见 server.mjs。
import { Buckets, isUid, parseUid } from './accounts.mjs';

export const FRIEND_LIMITS = {
  friends: 100, pending: 20,           // 好友数；没回话的申请数（发出、收到各算）
  addBurst: 5, addRefillMs: 20000,     // 申请：连发 5 次，之后每 20 秒回一次；查无此人也算次数，防扫 UID
  declineMs: 10 * 60e3,                // 被拒后隔多久才能再申请同一个人
};

export class Friends {
  constructor({ accounts, now = Date.now, limits = {} }) {
    this.accounts = accounts; this.now = now; this.limits = { ...FRIEND_LIMITS, ...limits };
    this.buckets = new Buckets(now);
    // 以下只在内存：谁在线、谁在等谁、谁刚拒过谁
    this.sessions = new Map(); // uid -> 会话 id
    this.waits = new Map();    // uid -> Set(uid)：本机名单里有、名册里没有的人（服务器丢过文件），等他回来对上
    this.declined = new Map(); // 「甲>乙」-> 乙哪一刻拒了甲
  }

  // ---- 上下线 ----
  session(uid) { return this.sessions.get(uid) || 0; }
  // claims = 玩家本机存的好友 UID。名册为准；只有对方不在名册里时才拿来补，而且要双方都报了对方。返回名单有变化的其他人
  arrive(me, sid, claims) {
    this.sessions.set(me.uid, sid); me.lastSeen = this.now();
    const mine = new Set((Array.isArray(claims) ? claims : []).slice(0, this.limits.friends).filter(uid => isUid(uid) && uid !== me.uid));
    const changed = [];
    for (const [uid, wait] of this.waits) {
      if (!wait.delete(me.uid)) continue;
      if (!wait.size) this.waits.delete(uid);
      const other = this.accounts.get(uid); if (!other) continue;
      changed.push(other); if (mine.has(uid)) this.#befriend(me, other);
    }
    const missing = [...mine].filter(uid => !me.friends.has(uid) && !this.accounts.get(uid));
    missing.length ? this.waits.set(me.uid, new Set(missing)) : this.waits.delete(me.uid);
    this.accounts.touch(me);
    return changed;
  }
  leave(me, sid) {
    if (this.session(me.uid) !== sid) return;
    this.sessions.delete(me.uid); me.lastSeen = this.now(); this.accounts.touch(me);
  }
  online(me) { return [...me.friends].filter(uid => this.session(uid)); }

  // ---- 名单与操作 ----
  view(me) {
    const brief = uid => ({ uid, name: this.accounts.get(uid)?.name || '' });
    return { list: [...me.friends].map(uid => ({ ...brief(uid), on: !!this.session(uid) })),
      waiting: [...this.waits.get(me.uid) || []], inbox: [...me.pendingIn].map(brief), outbox: [...me.pendingOut].map(brief) };
  }
  // 返回 {ok, code?, who?}；ok 时 who 是另一方，双方名单都要重发
  act(me, action, target) {
    if (action === 'add') return this.#request(me, target);
    const uid = parseUid(target), who = this.accounts.get(uid);
    if (action === 'accept') {
      if (!who || !me.pendingIn.has(uid)) return { ok: false, code: 'no_request' };
      const full = this.#full(me, who); if (full) return full;
      this.#befriend(me, who); return { ok: true, who };
    }
    if (action === 'decline') {
      if (!who || !me.pendingIn.delete(uid)) return { ok: false, code: 'no_request' };
      who.pendingOut.delete(me.uid); this.#remember(who, me); this.accounts.touch(me, who); return { ok: true, who };
    }
    if (action === 'remove') { // 删好友，也管撤回没回话的申请
      const waited = this.waits.get(me.uid)?.delete(uid);
      if (!waited && !(who && this.#part(me, who))) return { ok: false, code: 'not_friend' };
      return { ok: true, who };
    }
    return { ok: false, code: 'bad_action' };
  }
  // 拉黑：好友和申请一并断掉，直到拉黑的人自己解除
  block(me, who) { this.#part(me, who); this.#part(who, me); me.blocked.add(who.uid); this.accounts.touch(me, who); }
  unblock(me, who) { if (me.blocked.delete(who.uid)) this.accounts.touch(me); }
  isBlocked(a, b) { return a.blocked.has(b.uid) || b.blocked.has(a.uid); }

  #request(me, target) {
    const wait = this.buckets.take(me.uid, this.limits.addBurst, this.limits.addRefillMs);
    if (wait) return { ok: false, code: 'rate', retryAfterMs: wait };
    const who = this.accounts.find(target);
    if (!who) return { ok: false, code: 'not_found' };
    if (who === me) return { ok: false, code: 'self' };
    if (me.friends.has(who.uid)) return { ok: false, code: 'already', who };
    if (this.isBlocked(me, who)) return { ok: false, code: 'blocked' };
    const full = this.#full(me, who); if (full) return full;
    if (me.pendingIn.has(who.uid)) { this.#befriend(me, who); return { ok: true, became: true, who }; } // 互相申请就是都同意
    if (me.pendingOut.has(who.uid)) return { ok: false, code: 'pending', who };
    const again = (this.declined.get(me.uid + '>' + who.uid) ?? -Infinity) + this.limits.declineMs - this.now();
    if (again > 0) return { ok: false, code: 'declined', retryAfterMs: again };
    if (me.pendingOut.size >= this.limits.pending) return { ok: false, code: 'outbox_full' };
    if (who.pendingIn.size >= this.limits.pending) return { ok: false, code: 'inbox_full' };
    me.pendingOut.add(who.uid); who.pendingIn.add(me.uid); this.accounts.touch(me, who);
    return { ok: true, who };
  }
  #full(me, who) {
    if (me.friends.size >= this.limits.friends) return { ok: false, code: 'full_me' };
    if (who.friends.size >= this.limits.friends) return { ok: false, code: 'full_them' };
    return null;
  }
  #befriend(a, b) {
    for (const [x, y] of [[a, b], [b, a]]) { x.friends.add(y.uid); x.pendingIn.delete(y.uid); x.pendingOut.delete(y.uid); this.declined.delete(x.uid + '>' + y.uid); }
    this.accounts.touch(a, b);
  }
  #part(me, who) { // 断掉好友关系或我发出的申请，两头一起；本来就没有返回 false
    const had = [me.friends.delete(who.uid), me.pendingOut.delete(who.uid)].some(Boolean);
    if (had) { who.friends.delete(me.uid); who.pendingIn.delete(me.uid); this.accounts.touch(me, who); }
    return had;
  }
  #remember(asker, by) {
    if (this.declined.size >= 10000) this.declined.delete(this.declined.keys().next().value);
    this.declined.set(asker.uid + '>' + by.uid, this.now());
  }
}
