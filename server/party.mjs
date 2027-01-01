// 联机同车 + 双人小游戏（任意球对决）服务器协议（2027-01-01 Muse 施工，非 Opus）
// 纯内存状态：座位表 / 对局 / 待确认邀请都不落盘，服务器重启即散（不碰账号与云存档）。
// server.mjs 只做四处钩子：handle 分发 ride_*/game_*、pos 时乘客位置权威覆盖、
// 驾驶员位置更新时同步乘客、drop 时清理。所有校验都在这里：在线、驾车状态、
// 距离、座位、回合、参数范围、限频，客户端传什么都不直接信。
//
// 协议（客户端 -> 服务器）：
//   {t:'ride_req', to:驾驶员会话id}            申请上车当乘客
//   {t:'ride_leave'}                            主动下车
//   {t:'game_invite', to:会话id} 或 {toUid}     邀请任意球对决
//   {t:'game_reply', from:邀请者会话id, accept} 回应邀请
//   {t:'game_move', kind:'shot', aim,power,curve,height}   罚球（各 -1..1 / 0..1）
//   {t:'game_move', kind:'keeper', x,dive}                  守门（各 -1..1）
//   {t:'game_move', kind:'rematch'}             结算后再来一局（双方都点才开）
//   {t:'game_leave'}                            退出对局（判负）
// 协议（服务器 -> 客户端）：
//   ride_state {driver,seat,passengers:[{id,name,seat}],veh}  座位表变更（发给车上所有人）
//   ride_fail  {reason}                                       上车没成（中文原因）
//   ride_eject {x,y,z,ry,reason}                              被请下车，落点为车侧
//   game_invite{from,name}                                    收到邀请
//   game_state {phase,players,shooter,keeper,kick,wall,last,winner,reason}
//   game_fail  {reason}                                       邀请/操作没成
//
// ---- 定制形象 + 共享车辆实体（2027-01-01 Muse 施工，非 Opus）----
// 形象只同步外观打包码 lookCode（性别/肤色/脸型/发型/发色/衣裳/配色/精细开关，
// 混合进制整数，见 LOOK_MAX）；hello 带 look、变化发 {t:'look',code}，服务器校验
// 范围+限频后存 p.look，welcome/join 元组尾位与 {t:'look',id,code} 下发。
// 老客户端缺字段 p.look=null，下行元组尾位 null，客户端降级随机外观并标注。
// 共享车：驾驶汽车（veh 4..8/11..16）即登记一辆服务器实体（与同车乘客同一实体、
// 同一座位表，不另设车辆协议）；停车/下车/驾驶员下线后空车留在原地，别人走近
// {t:'car_drive',id} 申请驾驶（服务器权威占用，防抢车），下车 {t:'car_park',id,x,y,z,ry}
// 报精确位姿，本地上车失败 {t:'car_release',id} 释放。
// 下行 {t:'car_state',car:{id,veh,color,driver,owner,x,y,z,ry}} / {t:'car_gone',id} /
// {t:'car_fail',reason}；welcome 带 cars 数组。清理规则：每玩家至多 1 辆（开新车时
// 自己名下的旧空车回收）、全服至多 CAR_MAX 辆（满了回收最旧空车）、空车保留：
// 车主在 100m 内不限时，100..800m 保留 10 分钟，>800m 保留 2 分钟，车主下线保留
// 10 分钟（期间别人可开走）。纯内存，服务器重启车辆全散，不碰账号/云存档。
export const LOOK_MAX = 3*5*4*10*7*11*3*2 - 1; // 277199，字段进制与 net.js 同表
export const validLook = v => Number.isInteger(v) && v >= 0 && v <= LOOK_MAX ? v : null;
const CAR_VEHS = new Set([4,5,6,7,8,11,12,13,14,15,16]); // 汽车 veh（同 server DRIVE_VEHS 去 0）
const CAR_MAX = 64;           // 全服共享车上限
const CAR_AOI = 500;          // car_state 下发半径（米）
const CAR_CLAIM_DIST = 6;     // 申请驾驶空车距离上限（米，车中心）
const CAR_GAP = 50;           // car_* 消息最小间隔（毫秒）

export const SEATS = [ // 乘客座位本地偏移 [x,z]（驾驶员在 [+.36,-.27]，车头为本地 +z）
  [-0.36, -0.27], // 0 副驾
  [0.36, -1.08],  // 1 后排右（驾驶员身后）
  [-0.36, -1.08], // 2 后排左
];
export const SEAT_NAMES = ['副驾', '后排右', '后排左'];
const RIDE_DIST = 10;          // 上车距离上限（米，水平）
const KICKS_EACH = 5;          // 每人罚球数
export const GAME_NAMES = { freekick: '任意球对决', billiards: '台球对决', basketball: '篮球投篮对决' };
// 篮球双人：轮流投篮，每人 10 球，投篮点顺序双方相同（与客户端 BK.core.SPOTS 的 id 对应）
export const BB_SPOTS = ['ft', 'rm', 'rc', 'tp', 'lc', 'ft', 'lm', 'lc', 'tp', 'rc'];
export const BB_POINTS = { ft: 2, rm: 2, lm: 2, rc: 3, lc: 3, tp: 3, rw: 3, lw: 3 };
const INVITE_TTL = 30000;      // 邀请有效期
const INVITE_COOLDOWN = 3000;  // 同一人两次邀请最小间隔
const MOVE_GAP = 120;          // party 消息最小间隔（毫秒），防刷

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fin = v => typeof v === 'number' && Number.isFinite(v);

// 确定性判罚：同一组参数永远同一结果，客户端 party.js 有逐字一致的副本（单人练习用）。
// shot.aim -1..1 目标横向（球门半宽为 1），curve -1..1 弧线弯曲，height 0..1，power 0..1。
// keeper.x -1..1 站位，dive -1..1 扑救方向。wall 为人墙中心横向位置（-0.55..0.55）。
export function resolveKick(shot, keeper, wall) {
  const gx = shot.aim + shot.curve * 0.3;          // 弧线把落点横向带偏
  const gy = 0.12 + shot.height * 0.95;            // 落点高度（球门高为 1）
  if (Math.abs(gx) > 1 || gy > 1) return 'miss';   // 打飞 / 偏出
  if (shot.power < 0.18) return 'wall';            // 力道太小，球到不了门前
  if (Math.abs(gx - wall) < 0.3 && gy < 0.55) return 'wall'; // 撞人墙（挑高可越过）
  const cover = keeper.x + keeper.dive * 0.45;     // 扑救覆盖中心
  const reach = 0.34 + Math.abs(keeper.dive) * 0.12 - Math.max(0, shot.power - 0.7) * 0.25;
  if (Math.hypot(gx - cover, (gy - 0.42) * 1.15) < reach) return 'saved';
  return 'goal';
}
// 人墙位置由对局种子 + 第几球确定，双方看到同一堵墙
export function wallOf(seed, kick) {
  let h = (seed ^ Math.imul(kick + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
  return ((h % 1101) / 1000 - 0.55);
}

// 本地偏移 -> 世界坐标（与客户端 three.js rotation.y 同口径：
// x' = x*cos(ry)+z*sin(ry)，z' = -x*sin(ry)+z*cos(ry)）
export function seatWorld(driver, seat) {
  const [lx, lz] = SEATS[seat], c = Math.cos(driver.ry), s = Math.sin(driver.ry);
  return { x: driver.x + lx * c + lz * s, y: driver.y, z: driver.z - lx * s + lz * c, ry: driver.ry };
}
function ejectSpot(driver, seat) { // 车侧安全落点：座位那一侧 1.7 米
  const side = SEATS[seat][0] < 0 ? -1.7 : 1.7, lz = SEATS[seat][1];
  const c = Math.cos(driver.ry), s = Math.sin(driver.ry);
  return { x: driver.x + side * c + lz * s, y: driver.y, z: driver.z - side * s + lz * c, ry: driver.ry };
}

export class Party {
  // players: Map<id, p>（server.mjs 的在线表）；send(p,obj)；byUid(uid)->p|undefined
  constructor({ players, send, byUid }) {
    this.players = players; this.send = send; this.byUid = byUid || (() => undefined);
    this.cars = new Map();      // driverId -> [passId|null, passId|null, passId|null]（共享车座位表）
    this.shared = new Map();    // carId -> 共享车实体 {id,veh,color,x,y,z,ry,driver,owner,emptySince,lastBc}
    this.carByDriver = new Map(); // driverId -> carId
    this.nextCar = 1;
    this.riding = new Map();    // passId -> {driver, seat}
    this.invites = new Map();   // inviteeId -> {from, at}
    this.games = new Map();     // gameId -> game
    this.inGame = new Map();    // playerId -> gameId
    this.nextGame = 1;
    this.lastAt = new Map();    // playerId -> 上次 party 消息时刻（限频）
    this.lastCarAt = new Map(); // playerId -> 上次 car_* 消息时刻
    this.lastInvite = new Map();
  }
  isPassenger(p) { return this.riding.has(p.id); }
  busy(p) { return this.riding.has(p.id) || this.inGame.has(p.id); }

  handle(p, m) {
    const now = Date.now();
    if (typeof m.t === 'string' && m.t.startsWith('car_')) { // 车辆消息单独限频，不被小游戏节拍误伤
      if (now - (this.lastCarAt.get(p.id) || 0) < CAR_GAP) return;
      this.lastCarAt.set(p.id, now);
      switch (m.t) {
        case 'car_drive': return this.carDrive(p, m, now);
        case 'car_park': return this.carPark(p, m, now);
        case 'car_release': return this.carRelease(p, m, now);
      }
      return;
    }
    if (now - (this.lastAt.get(p.id) || 0) < MOVE_GAP) return;
    this.lastAt.set(p.id, now);
    switch (m.t) {
      case 'ride_req': return this.rideReq(p, m, now);
      case 'ride_leave': return this.rideLeave(p, '你下车了');
      case 'game_invite': return this.gameInvite(p, m, now);
      case 'game_reply': return this.gameReply(p, m, now);
      case 'game_move': return this.gameMove(p, m);
      case 'game_leave': return this.gameLeave(p, 'quit');
    }
  }

  // ---- 同车 ----
  rideReq(p, m) {
    const fail = reason => this.send(p, { t: 'ride_fail', reason });
    const d = Number.isInteger(m.to) ? this.players.get(m.to) : undefined;
    if (!d || d.id === p.id || d.closed || d.gone) return fail('对方不在线了');
    if (this.riding.has(p.id)) return fail('你已经在车上了，先下车');
    if (this.inGame.has(p.id)) return fail('小游戏里不能上车');
    if (p.mode === 'drive') return fail('你自己开着车呢，先下车再当乘客');
    if (d.mode !== 'drive') return fail(d.name + ' 没在开车');
    if (Math.hypot(p.x - d.x, p.z - d.z) > RIDE_DIST) return fail('离车太远了，走近一点再上车');
    let seats = this.cars.get(d.id);
    if (!seats) { seats = [null, null, null]; this.cars.set(d.id, seats); }
    const seat = seats.indexOf(null);
    if (seat < 0) return fail('这辆车坐满了（副驾+后排共 3 个乘客位）');
    seats[seat] = p.id;
    this.riding.set(p.id, { driver: d.id, seat, car: this.carByDriver.get(d.id) || null });
    this.syncPassenger(p, d, seat);
    this.rideBroadcast(d);
  }
  rideBroadcast(d) {
    const seats = this.cars.get(d.id) || [null, null, null];
    const passengers = seats.map((id, seat) => {
      const q = id != null ? this.players.get(id) : null;
      return q ? { id, name: q.name, seat } : null;
    }).filter(Boolean);
    const msg = { t: 'ride_state', driver: d.id, driverName: d.name, veh: d.veh,
      car: this.carByDriver.get(d.id) || null, passengers };
    this.send(d, { ...msg, seat: -1 });
    for (const q of passengers) {
      const pp = this.players.get(q.id);
      if (pp) this.send(pp, { ...msg, seat: q.seat });
    }
  }
  // 乘客位置权威：按驾驶员车辆位置 + 座位偏移算，客户端上报的坐标不采用
  syncPassenger(p, d, seat) {
    const w = seatWorld(d, seat);
    p.x = w.x; p.y = w.y; p.z = w.z; p.ry = w.ry;
    p.mode = 'pass'; p.veh = d.veh; p.color = d.color; p.dirty = true;
  }
  // ---- 共享车辆实体（与同车乘客同一实体/座位表）----
  carView(c) {
    return { id: c.id, veh: c.veh, color: c.color, driver: c.driver, owner: c.owner,
      x: Math.round(c.x * 10) / 10, y: Math.round(c.y * 10) / 10,
      z: Math.round(c.z * 10) / 10, ry: Math.round(c.ry * 100) / 100 };
  }
  broadcastCar(c) { // 只发给车附近的人；驾驶中位置另有驾驶员 peer 元组，这里低频校准
    const msg = { t: 'car_state', car: this.carView(c) };
    for (const q of this.players.values()) {
      if (q.closed || q.gone) continue;
      if (q.id === c.driver || Math.hypot(q.x - c.x, q.z - c.z) <= CAR_AOI) this.send(q, msg);
    }
    c.lastBc = Date.now();
  }
  carsNear(p) {
    return [...this.shared.values()]
      .filter(c => Math.hypot(p.x - c.x, p.z - c.z) <= CAR_AOI).map(c => this.carView(c));
  }
  syncCars(p) { for (const car of this.carsNear(p)) this.send(p, { t: 'car_state', car }); }
  removeCar(c) {
    this.shared.delete(c.id);
    if (c.driver != null && this.carByDriver.get(c.driver) === c.id) this.carByDriver.delete(c.driver);
    for (const q of this.players.values()) if (!q.closed && !q.gone) this.send(q, { t: 'car_gone', id: c.id });
  }
  // 登记/接管一辆共享车给驾驶员 p（pos 驾车状态驱动，老客户端也登记）
  ensureCar(p, now) {
    if (!CAR_VEHS.has(p.veh)) return null; // 车型未知（veh=0）不建实体，乘客照旧走座位表
    let c = this.shared.get(this.carByDriver.get(p.id));
    if (c && c.driver === p.id) {
      if (c.veh !== p.veh) { this.parkCar(c, p, now); c = null; } // 换了车：旧车停原地，再登记新车
      else {
        c.x = p.x; c.y = p.y; c.z = p.z; c.ry = p.ry; c.color = p.color; c.owner = p.id;
        if (now - c.lastBc >= 500) this.broadcastCar(c); // 驾驶中 2Hz 校准（车模主要跟驾驶员 peer）
        return c;
      }
    }
    // 身边有自己名下的空车且同车型：接管它（下车又上同一辆，不复制）
    for (const q of this.shared.values()) {
      if (q.driver == null && q.owner === p.id && q.veh === p.veh &&
          Math.hypot(q.x - p.x, q.z - p.z) <= 12) { c = q; break; }
    }
    if (!c) {
      // 每玩家至多 1 辆：自己名下的旧空车先回收
      for (const q of [...this.shared.values()])
        if (q.driver == null && q.owner === p.id) this.removeCar(q);
      if (this.shared.size >= CAR_MAX) { // 全服上限：回收最旧空车，全在开则不建实体
        const empty = [...this.shared.values()].filter(q => q.driver == null)
          .sort((a, b) => (a.emptySince || 0) - (b.emptySince || 0))[0];
        if (empty) this.removeCar(empty); else return null;
      }
      c = { id: this.nextCar++, veh: p.veh, color: p.color, x: p.x, y: p.y, z: p.z, ry: p.ry,
            driver: null, owner: p.id, emptySince: null, lastBc: 0 };
      this.shared.set(c.id, c);
    }
    c.driver = p.id; c.owner = p.id; c.emptySince = null;
    c.veh = p.veh; c.color = p.color; c.x = p.x; c.y = p.y; c.z = p.z; c.ry = p.ry;
    this.carByDriver.set(p.id, c.id);
    this.broadcastCar(c);
    return c;
  }
  // 停车：请乘客下车（落点按车位姿），车变空车留在原地
  parkCar(c, d, now, why) {
    if (this.cars.has(d.id)) this.ejectAll(d, why || d.name + ' 下车了，你也下来了', c);
    c.driver = null; c.owner = d.id; c.emptySince = now;
    if (this.carByDriver.get(d.id) === c.id) this.carByDriver.delete(d.id);
    this.broadcastCar(c);
  }
  carDrive(p, m, now) { // 申请驾驶空车：服务器权威占用，先到先得
    const fail = reason => this.send(p, { t: 'car_fail', reason });
    const c = Number.isInteger(m.id) ? this.shared.get(m.id) : undefined;
    if (!c) return fail('这辆车已经不在了');
    if (c.driver != null) return fail(c.driver === p.id ? '你已经在开这辆车了' : '这辆车刚被别人开走了');
    if (this.riding.has(p.id)) return fail('你还在别人车上当乘客，先下车');
    if (this.inGame.has(p.id)) return fail('小游戏里不能开车');
    if (p.mode === 'drive' || p.mode === 'ride') return fail('你已经在载具上了，先下来');
    if (Math.hypot(p.x - c.x, p.z - c.z) > CAR_CLAIM_DIST) return fail('离车太远了，走近一点再上车');
    // 自己名下别处的空车回收（每玩家至多 1 辆）
    for (const q of [...this.shared.values()])
      if (q !== c && q.driver == null && q.owner === p.id) this.removeCar(q);
    c.driver = p.id; c.owner = p.id; c.emptySince = null;
    this.carByDriver.set(p.id, c.id);
    p.moveBudget = Math.max(p.moveBudget || 0, 30); // 上车位姿跳变不被移动校验误伤
    this.broadcastCar(c);
    this.send(p, { t: 'ride_state', driver: p.id, driverName: p.name, veh: c.veh, car: c.id, seat: -1, passengers: [] });
  }
  carPark(p, m, now) { // 客户端下车报精确车位姿（pos 步行位姿在车旁，不能拿来停车）
    const c = Number.isInteger(m.id) ? this.shared.get(m.id) : undefined;
    if (!c || c.driver !== p.id) return;
    if ([m.x, m.y, m.z, m.ry].every(fin) && Math.abs(m.x) <= 12000 && Math.abs(m.z) <= 12000 &&
        m.y >= -50 && m.y <= 500 && Math.abs(m.ry) <= 7 &&
        Math.hypot(p.x - m.x, p.z - m.z) <= 12) { c.x = m.x; c.y = m.y; c.z = m.z; c.ry = m.ry; }
    this.parkCar(c, p, now);
  }
  carRelease(p, m, now) { // 申请成功但本地上车失败：车留在原地变空车
    const c = Number.isInteger(m.id) ? this.shared.get(m.id) : undefined;
    if (c && c.driver === p.id && p.mode !== 'drive') this.parkCar(c, p, now);
  }
  // 空车清理（server tick 调用）：车主近处不限时，远离/下线按时回收，防满城刷车
  tick(now) {
    for (const c of [...this.shared.values()]) {
      if (c.driver != null || c.emptySince == null) continue;
      const owner = this.players.get(c.owner);
      const age = now - c.emptySince;
      let ttl;
      if (!owner || owner.closed || owner.gone) ttl = 600000;          // 车主下线：留 10 分钟
      else {
        const d = Math.hypot(owner.x - c.x, owner.z - c.z);
        ttl = d <= 100 ? Infinity : d <= 800 ? 600000 : 120000;        // 近处不限时 / 中距 10 分 / 远离 2 分
      }
      if (age > ttl) this.removeCar(c);
    }
  }
  // server.mjs pos 处理后调用：驾驶员动了就同步乘客+共享车；驾驶员下车就停车请乘客下车
  onPos(p) {
    const now = Date.now();
    if (p.mode === 'drive') {
      this.ensureCar(p, now);
      const seats = this.cars.get(p.id);
      if (seats) for (let seat = 0; seat < 3; seat++) {
        const q = seats[seat] != null ? this.players.get(seats[seat]) : null;
        if (q) this.syncPassenger(q, p, seat);
      }
    } else {
      const c = this.shared.get(this.carByDriver.get(p.id));
      if (c && c.driver === p.id) this.parkCar(c, p, now); // 车位姿停在最后驾驶位，不跟步行位姿走
      else if (this.cars.has(p.id)) this.ejectAll(p, p.name + ' 下车了，你也下来了');
    }
  }
  ejectAll(d, reason, pose) {
    const seats = this.cars.get(d.id); if (!seats) return;
    this.cars.delete(d.id);
    const at = pose || d; // 落点按车位姿（停车时驾驶员已在车旁）
    for (let seat = 0; seat < 3; seat++) {
      const q = seats[seat] != null ? this.players.get(seats[seat]) : null;
      this.riding.delete(seats[seat]);
      if (q) {
        const w = ejectSpot(at, seat);
        q.x = w.x; q.y = w.y; q.z = w.z; q.ry = w.ry;
        q.mode = 'walk'; q.veh = 0; q.color = 0; q.dirty = true;
        q.moveBudget = Math.max(q.moveBudget || 0, 30); // 落点跳变不被移动校验误伤
        this.send(q, { t: 'ride_eject', ...w, reason });
      }
    }
    this.send(d, { t: 'ride_state', driver: d.id, driverName: d.name, veh: d.veh,
      car: this.carByDriver.get(d.id) || null, seat: -1, passengers: [] });
  }
  rideLeave(p, reason) {
    const r = this.riding.get(p.id); if (!r) return;
    const d = this.players.get(r.driver);
    const seats = this.cars.get(r.driver);
    if (seats) seats[r.seat] = null;
    this.riding.delete(p.id);
    if (d) {
      const w = ejectSpot(d, r.seat);
      p.x = w.x; p.y = w.y; p.z = w.z; p.ry = w.ry;
      p.mode = 'walk'; p.veh = 0; p.color = 0; p.dirty = true;
      p.moveBudget = Math.max(p.moveBudget || 0, 30);
      this.send(p, { t: 'ride_eject', ...w, reason });
      this.rideBroadcast(d);
    }
  }

  // ---- 任意球对决 ----
  gameInvite(p, m, now) {
    const fail = reason => this.send(p, { t: 'game_fail', reason });
    if (this.inGame.has(p.id)) return fail('你已经在一局里了');
    if (this.riding.has(p.id)) return fail('车上不能开小游戏，先下车');
    if (now - (this.lastInvite.get(p.id) || 0) < INVITE_COOLDOWN) return fail('邀请发太勤了，稍等一下');
    const to = Number.isInteger(m.to) ? this.players.get(m.to)
      : typeof m.toUid === 'string' ? this.byUid(m.toUid) : undefined;
    if (!to || to.id === p.id || to.closed || to.gone) return fail('对方不在线');
    if (this.inGame.has(to.id)) return fail(to.name + ' 正在一局里');
    if (this.riding.has(to.id)) return fail(to.name + ' 在车上当乘客呢');
    const game = GAME_NAMES[m.game] ? m.game : 'freekick';
    this.lastInvite.set(p.id, now);
    this.invites.set(to.id, { from: p.id, at: now, game });
    this.send(to, { t: 'game_invite', from: p.id, name: p.name, game });
    this.send(p, { t: 'game_fail', reason: '已邀请 ' + to.name + ' 玩' + GAME_NAMES[game] + '，等对方确认' });
  }
  gameReply(p, m, now) {
    const inv = this.invites.get(p.id);
    if (!inv || inv.from !== m.from || now - inv.at > INVITE_TTL) {
      this.invites.delete(p.id);
      return this.send(p, { t: 'game_fail', reason: '这份邀请已经过期了' });
    }
    this.invites.delete(p.id);
    const from = this.players.get(inv.from);
    if (!from || from.closed || from.gone) return this.send(p, { t: 'game_fail', reason: '对方不在线了' });
    if (m.accept !== true) return this.send(from, { t: 'game_fail', reason: p.name + ' 婉拒了' + GAME_NAMES[inv.game || 'freekick'] });
    if (this.inGame.has(p.id) || this.inGame.has(from.id) || this.riding.has(p.id) || this.riding.has(from.id))
      return this.send(p, { t: 'game_fail', reason: '有一方正忙，这局开不了' });
    const g = {
      id: this.nextGame++, seed: (Math.random() * 2 ** 31) | 0, game: inv.game || 'freekick',
      a: from.id, b: p.id, score: { [from.id]: 0, [p.id]: 0 },
      kick: 0, shot: null, keeper: null, rematch: new Set(), done: false, last: null,
      turn: from.id, bl: null, // 台球：当前击球方 + 权威球局快照（客户端物理确定性模拟后上报，服务器校验回合与范围）
    };
    this.games.set(g.id, g);
    this.inGame.set(g.a, g.id); this.inGame.set(g.b, g.id);
    this.gameBroadcast(g);
  }
  gameState(g, extra = {}) {
    const name = id => this.players.get(id)?.name || '对方';
    const shooter = g.game === 'billiards' ? g.turn : g.kick % 2 === 0 ? g.a : g.b; // 轮流出手，邀请者先
    return {
      t: 'game_state', id: g.id, game: g.game, seed: g.seed, phase: g.done ? 'done' : 'aim', kick: g.kick,
      kicksEach: g.game === 'basketball' ? BB_SPOTS.length : KICKS_EACH,
      shooter, keeper: shooter === g.a ? g.b : g.a, turn: g.turn,
      spot: g.game === 'basketball' ? BB_SPOTS[Math.min(BB_SPOTS.length - 1, Math.floor(g.kick / 2))] : null,
      bl: g.bl, last: g.last,
      players: [g.a, g.b].map(id => ({ id, name: name(id), score: g.score[id] })),
      wall: wallOf(g.seed, g.kick),
      winner: g.done ? (g.winnerId !== undefined ? g.winnerId
        : g.score[g.a] === g.score[g.b] ? 0 : g.score[g.a] > g.score[g.b] ? g.a : g.b) : null,
      ...extra,
    };
  }
  gameBroadcast(g, extra) {
    const msg = this.gameState(g, extra);
    for (const id of [g.a, g.b]) { const q = this.players.get(id); if (q) this.send(q, msg); }
  }
  gameMove(p, m) {
    const g = this.games.get(this.inGame.get(p.id));
    if (!g) return;
    if (m.kind === 'rematch') {
      if (!g.done) return;
      g.rematch.add(p.id);
      if (g.rematch.size < 2) {
        const other = this.players.get(p.id === g.a ? g.b : g.a);
        if (other) this.send(other, { t: 'game_fail', reason: p.name + ' 想再来一局' });
        return;
      }
      g.score = { [g.a]: 0, [g.b]: 0 }; g.kick = 0; g.shot = g.keeper = g.last = null;
      g.done = false; g.rematch.clear(); g.seed = (Math.random() * 2 ** 31) | 0;
      g.turn = g.a; g.bl = null; g.winnerId = undefined;
      return this.gameBroadcast(g);
    }
    if (g.done) return;
    if (g.game === 'billiards') return this.blMove(p, g, m);
    if (g.game === 'basketball') return this.bbMove(p, g, m);
    const shooter = g.kick % 2 === 0 ? g.a : g.b;
    if (m.kind === 'shot') {
      if (p.id !== shooter || g.shot) return; // 回合校验：不是罚球方 / 已罚过
      if (![m.aim, m.curve].every(v => fin(v) && v >= -1.2 && v <= 1.2) ||
          ![m.power, m.height].every(v => fin(v) && v >= 0 && v <= 1.2)) return;
      g.shot = { aim: clamp(m.aim, -1.2, 1.2), curve: clamp(m.curve, -1.2, 1.2),
                 power: clamp(m.power, 0, 1), height: clamp(m.height, 0, 1) };
    } else if (m.kind === 'keeper') {
      if (p.id === shooter || g.keeper) return;
      if (![m.x, m.dive].every(v => fin(v) && v >= -1.2 && v <= 1.2)) return;
      g.keeper = { x: clamp(m.x, -1, 1), dive: clamp(m.dive, -1, 1) };
    } else return;
    if (!g.shot || !g.keeper) { // 一方已提交，通知对方等你
      const other = this.players.get(p.id === g.a ? g.b : g.a);
      if (other) this.send(other, { t: 'game_wait', kick: g.kick });
      return;
    }
    const wall = wallOf(g.seed, g.kick);
    const result = resolveKick(g.shot, g.keeper, wall);
    if (result === 'goal') g.score[shooter]++;
    g.last = { kick: g.kick, shooter, result, shot: g.shot, keeper: g.keeper, wall };
    g.shot = g.keeper = null; g.kick++;
    if (g.kick >= KICKS_EACH * 2) g.done = true;
    this.gameBroadcast(g);
  }
  // 台球双人：击球方用 BL.core 确定性物理模拟整杆，上报击球参数 + 杆后球位快照 + judge 结果。
  // 服务器校验回合/参数/球位范围并保存权威快照广播；对方客户端用同一参数复演动画并核对快照。
  blMove(p, g, m) {
    if (m.kind !== 'bl_shot' || p.id !== g.turn) return; // 回合校验
    if (!fin(m.a) || !fin(m.p) || m.p < 0 || m.p > 500) return;
    if (![m.sx, m.sy].every(v => v === undefined || fin(v) && v >= -1 && v <= 1)) return;
    if (!Array.isArray(m.balls) || m.balls.length !== 16) return;
    const balls = [];
    for (const b of m.balls) {
      if (!Array.isArray(b) || b.length < 4 || !Number.isInteger(b[0]) || b[0] < 0 || b[0] > 15 ||
          !fin(b[1]) || !fin(b[2]) || b[1] < 200 || b[1] > 1370 || b[2] < 80 || b[2] > 730) return;
      balls.push([b[0], Math.round(b[1] * 10) / 10, Math.round(b[2] * 10) / 10, b[3] ? 1 : 0]);
    }
    if (new Set(balls.map(b => b[0])).size !== 16) return;
    const j = m.judge && typeof m.judge === 'object' ? m.judge : {};
    const idx = id => id === g.a ? 0 : 1;
    g.bl = { balls, by: p.id, shot: { a: m.a, p: m.p, sx: m.sx || 0, sy: m.sy || 0, arc: clamp(fin(m.arc) ? m.arc : 0, 0, 90),
             at: Array.isArray(m.at) && m.at.every(fin) ? [m.at[0], m.at[1]] : null },
             foul: typeof j.foul === 'string' ? j.foul.slice(0, 40) : '',
             groups: Array.isArray(j.g) ? [j.g[0] === 0 || j.g[0] === 1 ? j.g[0] : null,
                                            j.g[1] === 0 || j.g[1] === 1 ? j.g[1] : null] : [null, null],
             hand: j.hand === 'kit' || j.hand === 'free' ? j.hand : null,
             potted: Array.isArray(m.potted) ? m.potted.filter(v => Number.isInteger(v) && v >= 0 && v <= 15).slice(0, 16) : [] };
    g.kick++;
    if (j.win === 0 || j.win === 1) { // 胜负由双方一致的 judge 给出，服务器只认 0/1 席位
      g.done = true; g.winnerId = j.win === 0 ? g.a : g.b;
      g.score[g.winnerId]++;
    } else {
      g.turn = (j.next === 0 || j.next === 1) ? (j.next === idx(p.id) ? p.id : (p.id === g.a ? g.b : g.a))
                                              : (p.id === g.a ? g.b : g.a);
    }
    this.gameBroadcast(g);
  }
  // 篮球双人：轮流投篮，投篮参数 {c 蓄力 0..1, aim -0.25..0.25} 广播，
  // 双方用 BK.core.shoot 确定性模拟判进；made 由出手方上报、对方复演核对（朋友局口径）。
  bbMove(p, g, m) {
    if (m.kind !== 'bb_shot') return;
    const shooter = g.kick % 2 === 0 ? g.a : g.b;
    if (p.id !== shooter) return; // 回合校验
    if (!fin(m.c) || m.c < 0 || m.c > 1 || !fin(m.aim) || m.aim < -0.25 || m.aim > 0.25) return;
    const spot = BB_SPOTS[Math.floor(g.kick / 2)];
    const made = m.made === true;
    if (made) g.score[p.id] += BB_POINTS[spot] || 2;
    g.last = { kick: g.kick, shooter: p.id, spot, c: m.c, aim: m.aim, made };
    g.kick++;
    if (g.kick >= BB_SPOTS.length * 2) g.done = true;
    this.gameBroadcast(g);
  }
  gameLeave(p, why) {
    const g = this.games.get(this.inGame.get(p.id));
    this.invites.delete(p.id);
    for (const [to, inv] of this.invites) if (inv.from === p.id) this.invites.delete(to);
    if (!g) return;
    this.games.delete(g.id);
    this.inGame.delete(g.a); this.inGame.delete(g.b);
    const otherId = p.id === g.a ? g.b : g.a;
    const other = this.players.get(otherId);
    if (other && !g.done) { // 中途退出/断线判负
      g.done = true; g.score[otherId] = Math.max(g.score[otherId], g.score[p.id] + 1);
      this.send(other, this.gameState(g, { reason: why === 'drop' ? '对方断线了，这局算你赢' : '对方退出了，这局算你赢' }));
    } else if (other) {
      this.send(other, this.gameState(g, { reason: '对方离开了对局' }));
    }
  }

  // 玩家下线：乘客腾座、驾驶员请乘客下车、对局判负、邀请作废
  drop(p) {
    this.lastAt.delete(p.id); this.lastInvite.delete(p.id); this.lastCarAt.delete(p.id);
    const dc = this.shared.get(this.carByDriver.get(p.id));
    if (dc && dc.driver === p.id) this.parkCar(dc, p, Date.now(), p.name + ' 下线了，你在路边下了车'); // 驾驶员下线：乘客下车，空车留原地（10 分钟）
    else if (this.cars.has(p.id)) this.ejectAll(p, p.name + ' 下线了，你在路边下了车');
    if (this.riding.has(p.id)) {
      const r = this.riding.get(p.id), seats = this.cars.get(r.driver);
      if (seats) seats[r.seat] = null;
      this.riding.delete(p.id);
      const d = this.players.get(r.driver);
      if (d) this.rideBroadcast(d);
    }
    this.gameLeave(p, 'drop');
  }
}
