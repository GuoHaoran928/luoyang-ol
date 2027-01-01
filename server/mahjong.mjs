// 麻将（河南推倒胡）四人联机房间协议（2027-01-01 协调者施工，非 Opus）
// 纯内存房间，不落盘、不碰账号/云存档。规则与判定全在 mahjong-core.mjs（服务器权威）。
// 暗牌隔离：每席只收到 viewFor(自己席位) 的快照，别人手牌为 null，只给张数；结算才全亮。
//
// 协议（客户端 -> 服务器）：
//   {t:'mj_create', hun?:bool, aiFill?:bool}        开房（房主 0 席），回 mj_room
//   {t:'mj_invite', to:会话id} 或 {toUid}           房主邀请好友/附近玩家进房
//   {t:'mj_reply', from:房主会话id, accept}         回应邀请（接受即入座）
//   {t:'mj_join', room:房间号}                      按房间号入座（空位）
//   {t:'mj_start'}                                  房主开局（不足四人且 aiFill 时 AI 补位）
//   {t:'mj_move', kind:'discard', tile}             出牌
//   {t:'mj_move', kind:'claim', claim, tiles?}      吃碰杠胡/过（claim: hu/gang/peng/chi/pass）
//   {t:'mj_move', kind:'zimo'|'angang'|'bugang', tile?}
//   {t:'mj_rematch'}                                结算后再来一局（真人全确认，庄家/连庄/累计分延续）
//   {t:'mj_leave'}                                  离房（对局中该席 AI 接管，房主离开则房主顺延）
// 协议（服务器 -> 客户端）：
//   mj_room  {room, you:席位, seats:[{name,ai,ready}], hun, aiFill, started}
//   mj_invite{from,name,room}  mj_fail{reason}
//   mj_state {room, ...viewFor(席位)}               每步广播（暗牌隔离）
//   mj_event {type, seat, tile, ...}                动画/音效事件（不含暗牌信息）
import { MahjongGame } from './mahjong-core.mjs';

const INVITE_TTL = 30000, MOVE_GAP = 80;
const AI_NAMES = ['老城王大爷', '洛龙李姐', '西工张师傅', '涧西刘姨'];

export class MahjongRooms {
  // players: Map<id,p>；send(p,obj)；byUid(uid)->p|undefined；busy(p)->bool（在同车/双人小游戏里）
  constructor({ players, send, byUid, busy, schedule } = {}) {
    this.players = players; this.send = send; this.byUid = byUid || (() => undefined);
    this.busy = busy || (() => false);
    this.schedule = schedule; // 测试注入同步调度；缺省真实 setTimeout
    this.rooms = new Map();   // roomId -> room
    this.seatOf = new Map();  // playerId -> {room, seat}
    this.invites = new Map(); // inviteeId -> {from, room, at}
    this.nextRoom = 1;
    this.lastAt = new Map();
  }
  inRoom(p) { return this.seatOf.has(p.id); }
  handle(p, m) {
    const now = Date.now();
    if (m.t === 'mj_move') { // 只限频出牌动作，开房/邀请/入座不误伤连点
      if (now - (this.lastAt.get(p.id) || 0) < MOVE_GAP) return;
      this.lastAt.set(p.id, now);
    }
    switch (m.t) {
      case 'mj_create': return this.create(p, m);
      case 'mj_invite': return this.invite(p, m, now);
      case 'mj_reply': return this.reply(p, m, now);
      case 'mj_join': return this.join(p, m);
      case 'mj_start': return this.start(p);
      case 'mj_move': return this.move(p, m);
      case 'mj_rematch': return this.rematch(p);
      case 'mj_leave': return this.leave(p, '你离开了牌桌');
    }
  }
  fail(p, reason) { this.send(p, { t: 'mj_fail', reason }); }
  create(p, m) {
    if (this.inRoom(p)) return this.fail(p, '你已经在一张牌桌上了');
    if (this.busy(p)) return this.fail(p, '先结束当前小游戏/下车再打麻将');
    const room = {
      id: this.nextRoom++, host: p.id, hun: m.hun !== false, aiFill: m.aiFill !== false,
      seats: [{ id: p.id, uid: p.me?.uid || null, name: p.name }, null, null, null],
      game: null, scores: [0, 0, 0, 0], dealer: 0, lian: 0, rematch: new Set(),
    };
    this.rooms.set(room.id, room);
    this.seatOf.set(p.id, { room: room.id, seat: 0 });
    this.broadcastRoom(room);
  }
  invite(p, m, now) {
    const at = this.seatOf.get(p.id); if (!at) return this.fail(p, '先开一张牌桌');
    const room = this.rooms.get(at.room);
    if (room.host !== p.id) return this.fail(p, '只有房主能邀请');
    if (room.game && room.game.phase !== 'over') return this.fail(p, '对局中不能邀请');
    if (!room.seats.includes(null)) return this.fail(p, '牌桌满了');
    const to = Number.isInteger(m.to) ? this.players.get(m.to)
      : typeof m.toUid === 'string' ? this.byUid(m.toUid) : undefined;
    if (!to || to.id === p.id || to.closed || to.gone) return this.fail(p, '对方不在线');
    if (this.inRoom(to)) return this.fail(p, to.name + ' 已经在牌桌上了');
    if (this.busy(to)) return this.fail(p, to.name + ' 正忙着呢');
    this.invites.set(to.id, { from: p.id, room: room.id, at: now });
    this.send(to, { t: 'mj_invite', from: p.id, name: p.name, room: room.id });
    this.fail(p, '已邀请 ' + to.name + ' 打麻将，等对方确认');
  }
  reply(p, m, now) {
    const inv = this.invites.get(p.id);
    if (!inv || inv.from !== m.from || now - inv.at > INVITE_TTL) {
      this.invites.delete(p.id); return this.fail(p, '这份邀请已经过期了');
    }
    this.invites.delete(p.id);
    const host = this.players.get(inv.from);
    if (m.accept !== true) { if (host) this.fail(host, p.name + ' 婉拒了麻将'); return; }
    this.sit(p, this.rooms.get(inv.room));
  }
  join(p, m) {
    if (this.inRoom(p)) return this.fail(p, '你已经在一张牌桌上了');
    if (this.busy(p)) return this.fail(p, '先结束当前小游戏/下车再打麻将');
    this.sit(p, this.rooms.get(Number.isInteger(m.room) ? m.room : -1));
  }
  sit(p, room) {
    if (!room) return this.fail(p, '这张牌桌不在了');
    if (room.game && room.game.phase !== 'over') return this.fail(p, '这局已经开打了');
    const seat = room.seats.indexOf(null);
    if (seat < 0) return this.fail(p, '牌桌满了');
    room.seats[seat] = { id: p.id, uid: p.me?.uid || null, name: p.name };
    this.seatOf.set(p.id, { room: room.id, seat });
    this.broadcastRoom(room);
  }
  roomView(room, seat) {
    return { t: 'mj_room', room: room.id, you: seat, host: room.host, hun: room.hun, aiFill: room.aiFill,
      started: !!room.game && room.game.phase !== 'over',
      seats: room.seats.map(s => s ? { name: s.name, ai: !!s.ai } : null) };
  }
  broadcastRoom(room) {
    room.seats.forEach((s, seat) => {
      if (s && !s.ai) { const q = this.players.get(s.id); if (q) this.send(q, this.roomView(room, seat)); }
    });
  }
  start(p) {
    const at = this.seatOf.get(p.id); if (!at) return;
    const room = this.rooms.get(at.room);
    if (room.host !== p.id) return this.fail(p, '只有房主能开局');
    if (room.game && room.game.phase !== 'over') return this.fail(p, '已经开打了');
    const humans = room.seats.filter(s => s && !s.ai).length;
    if (humans < 4 && !room.aiFill) return this.fail(p, '人没凑齐（可开 AI 补位）');
    room.seats = room.seats.map((s, i) => s && !s.ai ? s : { id: null, name: AI_NAMES[i], ai: true });
    room.rematch.clear();
    this.newGame(room);
  }
  newGame(room) {
    const aiSeats = new Set(room.seats.map((s, i) => s.ai ? i : -1).filter(i => i >= 0));
    room.game = new MahjongGame({
      dealer: room.dealer, lian: room.lian, hunEnabled: room.hun, scores: room.scores,
      aiSeats, names: room.seats.map(s => s.name),
      ...(this.schedule ? { schedule: this.schedule, aiDelay: 0 } : {}),
      onEvent: (type, data) => {
        const { view, ...rest } = data;
        room.seats.forEach((s, seat) => {
          if (s.ai) return;
          const q = this.players.get(s.id); if (!q) return;
          this.send(q, { t: 'mj_event', room: room.id, type, ...rest });
          this.send(q, { t: 'mj_state', room: room.id, ...room.game.viewFor(seat) });
        });
        if (type === 'over') {
          room.scores = room.game.result.scores.slice();
          room.dealer = room.game.result.nextDealer; room.lian = room.game.result.lian;
        }
      },
    });
    room.game.start();
    this.broadcastRoom(room);
  }
  move(p, m) {
    const at = this.seatOf.get(p.id); if (!at) return;
    const room = this.rooms.get(at.room), g = room?.game;
    if (!g || g.phase === 'over') return;
    if (!['discard', 'claim', 'zimo', 'angang', 'bugang'].includes(m.kind)) return;
    if ((m.kind === 'discard' || m.kind === 'angang' || m.kind === 'bugang') &&
        (!Number.isInteger(m.tile) || m.tile < 0 || m.tile > 33)) return;
    if (m.kind === 'claim' && !['hu', 'gang', 'peng', 'chi', 'pass'].includes(m.claim)) return;
    const tiles = Array.isArray(m.tiles) && m.tiles.length === 2 &&
      m.tiles.every(t => Number.isInteger(t) && t >= 0 && t <= 33) ? m.tiles : undefined;
    g.act(at.seat, { kind: m.kind, tile: m.tile, claim: m.claim, tiles });
  }
  rematch(p) {
    const at = this.seatOf.get(p.id); if (!at) return;
    const room = this.rooms.get(at.room);
    if (!room.game || room.game.phase !== 'over') return;
    room.rematch.add(at.seat);
    const humans = room.seats.map((s, i) => s.ai ? -1 : i).filter(i => i >= 0);
    if (!humans.every(i => room.rematch.has(i))) {
      room.seats.forEach((s, i) => {
        if (!s.ai && i !== at.seat) { const q = this.players.get(s.id);
          if (q) this.fail(q, p.name + ' 想再来一局'); }
      });
      return;
    }
    room.rematch.clear();
    this.newGame(room);
  }
  leave(p, reason, dropped = false) {
    const at = this.seatOf.get(p.id); if (!at) return;
    const room = this.rooms.get(at.room);
    this.seatOf.delete(p.id); this.invites.delete(p.id);
    if (!room) return;
    if (reason) this.fail(p, reason);
    const inPlay = room.game && room.game.phase !== 'over';
    if (inPlay) { // 对局中离开/断线：该席 AI 接管打完这局，席位保留名字标注 AI
      const old = room.seats[at.seat];
      room.seats[at.seat] = dropped && old.uid
        ? { id: old.id, uid: old.uid, name: old.name, ai: true, takeover: true } // 断线保留席位等重连回座
        : { id: null, name: old.name + '（AI接管）', ai: true };
      room.game.names[at.seat] = room.seats[at.seat].name;
      room.game.setAI(at.seat, true);
    } else {
      room.seats[at.seat] = null;
    }
    if (room.host === p.id) {
      const next = room.seats.find(s => s && !s.ai);
      room.host = next ? next.id : null;
    }
    if (!room.seats.some(s => s && !s.ai)) { // 没真人了，散桌
      if (room.game) { room.game.gen++; clearTimeout(room.game.timer); }
      this.rooms.delete(room.id);
      return;
    }
    this.broadcastRoom(room);
  }
  drop(p) { this.leave(p, null, true); } // server drop 钩子：断线 AI 接管
  // 重连回座：同 uid 玩家重新上线时 server 可调用（席位已被 AI 接管则不回，防冒名）
  rejoin(p) { // 同账号重连：接管席位还给本人，AI 退下
    if (!p.me?.uid) return false;
    for (const room of this.rooms.values()) {
      const seat = room.seats.findIndex(s => s && s.takeover && s.uid === p.me.uid);
      if (seat < 0) continue;
      room.seats[seat] = { id: p.id, uid: p.me.uid, name: room.seats[seat].name };
      this.seatOf.set(p.id, { room: room.id, seat });
      if (room.game && room.game.phase !== 'over') room.game.setAI(seat, false);
      if (room.game) this.send(p, { t: 'mj_state', room: room.id, ...room.game.viewFor(seat) });
      this.broadcastRoom(room);
      return true;
    }
    return false;
  }
}
