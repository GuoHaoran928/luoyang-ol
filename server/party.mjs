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
import { bdHit, bdDiff, bdWindow, BD_TARGET } from './badminton.mjs'; // 羽毛球判罚核心（与客户端 BD.core 逐字一致）
import { DoudizhuTables } from './doudizhu.mjs'; // 斗地主三人桌（服务器权威，暗牌只下发本人）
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
export const GAME_NAMES = { freekick: '任意球对决', billiards: '台球对决', basketball: '篮球投篮对决', badminton: '羽毛球对决', pingpong: '乒乓球对决', doudizhu: '斗地主' };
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

// 羽毛球回合状态：phase serve 等发球 / rally 来球等接 / point 一分已判等下一发
// turn/server 为席位 0（邀请者）/1；shot 为上一拍（含落点与判定）；deadline 为接球截止时刻
function bdInit() {
  return { phase: 'serve', turn: 0, server: 0, rally: 0, stam: [100, 100], shot: null, deadline: 0, seq: 0, timer: null };
}
function bdClear(g) { if (g.bd?.timer) { clearTimeout(g.bd.timer); g.bd.timer = null; } if (g.bd) g.bd.seq++; }
function bdSnap(g) {
  const b = g.bd;
  return { phase: b.phase, turn: b.turn, server: b.server, rally: b.rally, stam: [...b.stam],
    target: BD_TARGET, shot: b.shot, win: b.phase === 'rally' ? Math.max(0, b.deadline - Date.now()) : 0 };
}

// ---- 乒乓球（2027-01-01 协调者施工，核心为 Opus 施工逐字复制）----
// 一球一局 · 三局两胜：每回合胜者得 1 分，先到 2 分赢整场；发球逐回合轮换，邀请者先发。
// 服务器权威：挥拍参数 {px,tOff,vx,vy,amp} 经回合/序号/范围校验后用 PP_CORE.play 判定，
// 球轨迹参数广播双方同播；接球超时（idealT + 晚挥窗口 0.65s + 1.2s 网络宽限）判没接住。
//PP-CORE-BEGIN
/* 乒乓球核心（Opus 施工）：客户端与服务器 party.mjs 逐字一致，改这里必须两边同改。
   只用加减乘除、比较与 Math.sqrt/abs/min/max/round/floor：这些在 V8 与 JavaScriptCore 里逐位相同，
   不用 hypot/sin/pow（各引擎末位可能不同，手机预测会和服务器对不上）。
   坐标（米）：x 横向，y 离台面高度，z 纵向（球网 z=0）；seat 0 在 z>0，seat 1 在 z<0。 */
const PP_CORE={
W:.7625,L:1.37,NET:.1525,NETX:.915,R:.02,G:9.8,H:1/240,EARLY:-.45,LATE:.65,MISS:.62,EDGE:.34,
dir:s=>s===0?-1:1,
cl:(v,a,b)=>v<a?a:v>b?b:v,
num:(v,d=0)=>typeof v==='number'&&v-v===0?v:d,
/* 走一步：重力、轻微空气阻力、上旋下压 */
step(b){const C=PP_CORE,h=C.H,k=.05*Math.sqrt(b.vx*b.vx+b.vy*b.vy+b.vz*b.vz);
  b.vy+=(-C.G-b.spin*2.4*Math.min(1,Math.abs(b.vz)/6)-k*b.vy)*h;b.vx-=k*b.vx*h;b.vz-=k*b.vz*h;b.x+=b.vx*h;b.y+=b.vy*h;b.z+=b.vz*h;},
bounce(b){b.y=0;b.vy=-b.vy*.86;b.vz*=1+b.spin*.1;b.vx*=.98;},
/* 整条轨迹：path 每 1/60 秒一点，events 为落台 / 撞网 / 落地 */
simBall(ball,maxT=2.6){const C=PP_CORE,n=C.num,b={x:n(ball.x),y:n(ball.y),z:n(ball.z),vx:n(ball.vx),vy:n(ball.vy),vz:n(ball.vz),spin:C.cl(n(ball.spin),-1,1)};
  const path=[{t:0,x:b.x,y:b.y,z:b.z}],events=[],N=Math.round(maxT/C.H);let netClear=null,kind='time',i=0;
  while(i<N){const px=b.x,py=b.y,pz=b.z;C.step(b);i++;const t=i*C.H;
    if((pz>0)!==(b.z>0)){const f=pz/(pz-b.z),x=px+(b.x-px)*f,y=py+(b.y-py)*f;
      if(netClear===null)netClear=y-C.R-C.NET;
      if(y>-C.R&&y<C.NET+C.R&&Math.abs(x)<=C.NETX){events.push({t,kind:'net',x,y,z:0,side:pz>0?0:1});b.z=pz;b.vz*=-.12;b.vx*=.5;b.vy=Math.min(b.vy,0);}}
    if(py>0&&b.y<=0&&Math.abs(b.x)<=C.W&&Math.abs(b.z)<=C.L){C.bounce(b);events.push({t,kind:'bounce',x:b.x,y:0,z:b.z,side:b.z>0?0:1,vy:b.vy,vz:b.vz});}
    if(b.y<-.76){events.push({t,kind:'floor',x:b.x,y:-.76,z:b.z,side:b.z>0?0:1});kind='floor';}
    if(i%4===0||kind==='floor'||i===N)path.push({t,x:b.x,y:b.y,z:b.z});
    if(kind==='floor')break;}
  return{path,events,netClear,end:{t:i*C.H,x:b.x,y:b.y,z:b.z,kind}};},
/* 轨迹上任一时刻的位置（线性内插） */
at(path,t){const L=path.length-1;if(t<=0)return{...path[0],t:0};if(t>=path[L].t)return{...path[L]};let i=Math.min(L-1,Math.floor(t*60));while(i>0&&path[i].t>t)i--;while(i<L-1&&path[i+1].t<t)i++;
  const a=path[i],b=path[i+1],f=(t-a.t)/(b.t-a.t||1);return{t,x:a.x+(b.x-a.x)*f,y:a.y+(b.y-a.y)*f,z:a.z+(b.z-a.z)*f};},
/* 来球到 seat 这一侧：落点、理想击球时刻（弹起到高点附近，且不让球跑到台后太远）和那一刻的球位 */
arrival(ball,seat,sim){const C=PP_CORE,s=sim||C.simBall(ball),k=s.events.findIndex(e=>e.kind==='bounce'&&e.side===seat);if(k<0)return null;
  const e=s.events[k],nx=s.events[k+1];let t=e.t+C.cl(e.vy/C.G*1.04,.14,.34);const out=(2.08-Math.abs(e.z))/Math.max(.1,Math.abs(e.vz));
  t=Math.min(t,e.t+Math.max(.1,out));if(nx)t=Math.min(t,Math.max(e.t+.04,nx.t-.02));const p=C.at(s.path,t);
  return{bounceT:e.t,bounceX:e.x,bounceZ:e.z,idealT:t,ballX:p.x,ballY:Math.max(.03,p.y),ballZ:p.z,speed:Math.sqrt(ball.vx*ball.vx+ball.vz*ball.vz),sim:s};},
/* 横划量 ↔ 目标横向偏移：中段平缓好控，划到底才会出边线 */
sideOf:v=>v*.55+v*(v<0?-v:v)*.45,
sideInv(d){const a=Math.abs(d),v=Math.min(1,(-.55+Math.sqrt(.3025+1.8*a))/.9);return d<0?-v:v;},
/* 一板击球：由拍位、时机、划速、幅度反解出球速度。发球时 contact 固定在自己台后上方，横向跟拍走 */
makeShot(o){const C=PP_CORE,cl=C.cl,n=C.num,seat=o.seat===1?1:0,d=C.dir(seat),sv=!!o.serve,w=o.swing||{},q=o.contact||{},I=o.incoming||{};
  const px=cl(n(w.px),-1.3,1.3),tOff=cl(n(w.tOff),-.6,.8),sx=cl(n(w.vx),-1,1),sy=cl(n(w.vy),0,1.2),amp=cl(n(w.amp),0,1.2);
  const c=sv?{x:cl(px,-.55,.55),y:.32,z:-d*1.55}:{x:cl(n(q.x),-1.4,1.4),y:cl(n(q.y,.28),.02,.9),z:-d*cl(Math.abs(n(q.z,1.6)),.2,2.2)};
  const off=sv?0:px-c.x,a=Math.abs(off);
  if(!sv&&(a>C.MISS||tOff<C.EARLY||tOff>C.LATE))return{whiff:true,off,early:tOff<C.EARLY,late:tOff>C.LATE};
  const e=sv?0:Math.max(0,-.18-tOff),l=sv?0:Math.max(0,tOff-.35),edge=a>C.EDGE;
  const power=cl(sy*.6+amp*.4,0,1.2)*(l>0?.85:1),smash=!sv&&c.y>.3&&power>.72;
  const tx=cl((c.x*.45+C.sideOf(sx)+off*.5)*(1+e*1.5),-1.25,1.25);
  let depth=sv?.28+power*1.03:smash?.95+(power-.72)/.48*.35:.45+power*.95+n(I.spin)*.04+e*.5;if(edge)depth*=.9;
  let T=smash?.34:.66-power*.24-cl((n(I.speed,5)-5)*.008,-.01,.03);if(edge)T*=1.12;T*=1-e*.35;
  const spin=cl((sy-.45)*1.4,-.7,1)*(sv?.6:1);
  /* 弧高不够（划得太轻、拍边、太晚）就带不过网 */
  let apex=.16+sy*.22;if(edge)apex*=cl(.8-(a-C.EDGE)*1.05,.5,.8);apex*=1-l*1.1;const lift=cl(1-(1-apex/.235)*3,0,1);
  const b={x:c.x,y:c.y,z:c.z,vx:0,vy:0,vz:0,spin},tz=d*depth;
  if(sv){ /* 两段：先落自己台面（离网 0.55），弹起过网落对面 */
    const D=1.55+depth,want=.55+depth;b.vy=.6;b.vz=d*D/.82;b.vx=(tx-c.x)/.82;
    for(let i=0;i<14;i++){const s={...b};let z1=0,t=0,hit=0;while(t<400&&hit<2){const y=s.y;C.step(s);t++;if(y>0&&s.y<=0){C.bounce(s);if(!hit++)z1=s.z;}}
      const D1=Math.abs(z1-c.z),D2=Math.abs(s.z-z1);b.vy+=(D2/D1-want)/.55*.9;b.vz*=D/(D1+D2);b.vx+=(tx-s.x)/(t*C.H);}
    if(lift<.72)b.vz*=1.58/D; // 划得太轻：第二跳刚好够到网
  }else{const N=Math.max(20,Math.round(T/C.H)),T1=N*C.H;b.vx=(tx-c.x)/T1;b.vz=(tz-c.z)/T1;b.vy=(-c.y+4.9*T1*T1)/T1;
    for(let i=0;i<6;i++){const s={...b};for(let j=0;j<N;j++)C.step(s);b.vx+=(tx-s.x)/T1;b.vy-=s.y/T1;b.vz+=(tz-s.z)/T1;}
    b.vy-=(1-lift)*2;}
  return{ball:b,smash,edge,power,off,tx,tz};},
/* 这一拍算不算数。verdictT=见分晓的时刻（给动画用） */
judgeShot(ball,seat,serve){const C=PP_CORE,sim=C.simBall(ball),E=sim.events,opp=1-seat;let own=!serve,fault=null,hit=null,vT=null;
  for(const e of E){vT=e.t;
    if(e.kind==='net'){fault=serve?'serveNet':'net';break;}
    if(e.kind==='bounce'){if(e.side===seat){if(own){fault=serve?'serveNet':'net';break;}own=true;continue;}
      if(!own)fault='noBounce';else hit=e;break;}
    break;} // 落地：下面按越线处判
  const at=hit||(fault?E.find(e=>e.t===vT):sim.end);let lx=at.x,lz=at.z;
  if(!hit&&!fault){const P=sim.path,d=C.dir(seat);let side=null;fault='noBounce';
    for(let i=1;i<P.length;i++){const a=P[i-1],b=P[i];
      if(side===null&&a.z*d<=C.L&&b.z*d>C.L){const f=(C.L-a.z*d)/((b.z-a.z)*d);side=Math.abs(a.x+(b.x-a.x)*f)>C.W;}
      if(a.y>0&&b.y<=0&&(Math.abs(b.x)>C.W||Math.abs(b.z)>C.L)){lx=b.x;lz=b.z;vT=b.t;if(side===null)side=Math.abs(lx)>C.W;fault=lz*d<0&&!side?'noBounce':side?'side':serve?'serveLong':'long';break;}}}
  const ok=!!hit&&!fault,edgeBall=ok&&Math.min(C.W-Math.abs(lx),C.L-Math.abs(lz))<.03,netCord=ok&&sim.netClear>=0&&sim.netClear<=.015;
  const[label,hint]=ok?[edgeBall?'擦边':netCord?'擦网':'好球','']:C.WORD[fault];
  return{ok,fault,label,hint,edgeBall,netCord,landX:lx,landZ:lz,bounceT:hit?hit.t:null,verdictT:vT===null?sim.end.t:vT,sim};},
WORD:{net:['下网了','向上划时把球带起来'],long:['打长出界','轻一点，缩短挥拍幅度'],side:['侧边出界','轻一点，缩短挥拍幅度'],serveNet:['发球下网','再用力一点，向上划把球带过网'],serveLong:['发球打长','轻一点，缩短挥拍幅度'],noBounce:['没打上台','对准来球，向前上方挥'],whiff:['挥空了','先对准来球再挥'],edge:['拍边下网','用拍面中心向前推'],miss:['没接住','对准来球，等球落台再挥']},
/* 一站式：来球 + 挥拍 → 结果。服务器与客户端都走这一个入口，结果必然一致 */
play({ball,seat,serve,swing}){const C=PP_CORE,A=serve?null:C.arrival(ball,seat);if(!serve&&!A)return{none:true};
  const shot=C.makeShot({seat,serve,swing,contact:A&&{x:A.ballX,y:A.ballY,z:A.ballZ},incoming:A&&{speed:A.speed,spin:ball.spin}});
  if(shot.whiff)return{whiff:true,arr:A,shot,label:C.WORD.whiff[0],hint:C.WORD.whiff[1]};
  const judge=C.judgeShot(shot.ball,seat,!!serve),w=shot.edge&&judge.fault==='net'?C.WORD.edge:[judge.label,judge.hint];
  return{arr:A,shot,judge,ok:judge.ok,label:w[0],hint:w[1]};},
/* 电脑挥拍。ball 为空即发球；from=人现在的横向位置，foeX=对手拍位（都可省）。只用传入的 rng */
aiSwing(o){const C=PP_CORE,cl=C.cl,seat=o.seat===1?1:0,k=cl(C.num(o.skill,.55),0,1),r=o.rng,tri=()=>r()+r()-1,foe=C.num(o.foeX,0);
  const aim=(cx,w)=>{const s=foe>.12?-1:foe<-.12?1:r()<.5?-1:1,t=(r()<.3+k*.5?s:-s)*r()*w;return C.sideInv(t-cx*.45);};
  if(!o.ball)return{px:tri()*.3,tOff:0,vx:cl(C.sideInv((r()<.5?-1:1)*r()*(.25+k*.4))+tri()*.05,-1,1),vy:cl(.48+r()*.3+tri()*(.2-.16*k),0,1.2),amp:.4+r()*(.2+k*.25)};
  const A=C.arrival(o.ball,seat);if(!A)return null;
  const hard=cl((A.speed-6.2)/2.2,0,1),far=Math.abs(A.ballX-C.num(o.from,0)),reach=.3+A.idealT*(.95+k*.9),lag=Math.max(0,far-reach),sg=A.ballX>=C.num(o.from,0)?1:-1;
  const px=A.ballX-sg*lag+tri()*(.73-.23*k)*(1+hard*(2.2-k)),tOff=tri()*(.3-.2*k)*(1+hard*.5)+hard*.06;
  const sm=A.ballY>.3&&hard<.5&&r()<.05+cl(k-.45,0,1)*.7,vy=sm?.92+r()*.2:cl(.52+r()*.16+hard*.05+tri()*(.7-.5*k)*(1+hard*.4),0,1.2),amp=sm?.9:cl(.46+r()*(.14+k*.2)+tri()*(.6-.4*k),0,1.2);
  return{px,tOff,vx:cl(aim(A.ballX,.22+k*.38)+tri()*(.3-.25*k),-1,1),vy,amp};},
/* 到 n 分赢整场：三局两胜 n=2；11 分制 10 平后要净胜 2 */
over:(a,b,n)=>{const h=Math.max(a,b),d=Math.abs(a-b);return h>=n&&(n<5||d>=2);}
};
//PP-CORE-END
function ppInit() {
  return { seq: 1, rally: 0, server: 0, hitter: 0, phase: 'serve', ball: null, point: null, hits: 0, timer: null };
}
function ppClear(g) { if (g.pp?.timer) { clearTimeout(g.pp.timer); g.pp.timer = null; } }
function ppSnap(g) {
  const q = g.pp;
  return { seq: q.seq, rally: q.rally, server: q.server, hitter: q.hitter, phase: q.phase,
    ball: q.ball, point: q.point, hits: q.hits };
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
    this.ddz = new DoudizhuTables({ players, send, byUid: this.byUid }); // 斗地主三人桌
  }
  ddzP(p) { p.uid = p.me?.uid || p.uid || null; return p; } // 斗地主座位按 uid 认人（重连回座）
  rejoinDdz(p) { return this.ddz.rejoin(this.ddzP(p)); }
  isPassenger(p) { return this.riding.has(p.id); }
  busy(p) { return this.riding.has(p.id) || this.inGame.has(p.id) || this.ddz.has(p); }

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
    if (this.inGame.has(p.id) || this.ddz.has(p)) return fail('小游戏里不能上车');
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
    this.ddz.tick(now); // 斗地主 AI/超时托管/邀请过期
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
    if (m.game === 'doudizhu' || this.ddz.has(p)) { // 斗地主三人桌：凑桌邀请走 ddz 自有 invites
      if (now - (this.lastInvite.get(p.id) || 0) < INVITE_COOLDOWN) return fail('邀请发太勤了，稍等一下');
      const to = Number.isInteger(m.to) ? this.players.get(m.to)
        : typeof m.toUid === 'string' ? this.byUid(m.toUid) : undefined;
      if (to && (this.inGame.has(to.id) || this.riding.has(to.id))) return fail(to.name + ' 正忙，这局开不了');
      this.lastInvite.set(p.id, now);
      return this.ddz.invite(this.ddzP(p), m, now);
    }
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
    if (this.ddz.invites.has(p.id)) return this.ddz.reply(this.ddzP(p), m, now);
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
      bd: inv.game === 'badminton' ? bdInit() : null, // 羽毛球：回合状态机（见 bdMove）
      pp: inv.game === 'pingpong' ? ppInit() : null, // 乒乓球：回合状态机（见 ppMove）
    };
    this.games.set(g.id, g);
    this.inGame.set(g.a, g.id); this.inGame.set(g.b, g.id);
    this.gameBroadcast(g);
    if (g.game === 'pingpong') this.ppArmServe(g);
  }
  gameState(g, extra = {}) {
    const name = id => this.players.get(id)?.name || '对方';
    const shooter = g.game === 'billiards' ? g.turn : g.kick % 2 === 0 ? g.a : g.b; // 轮流出手，邀请者先
    return {
      t: 'game_state', id: g.id, game: g.game, seed: g.seed, phase: g.done ? 'done' : 'aim', kick: g.kick,
      kicksEach: g.game === 'basketball' ? BB_SPOTS.length : KICKS_EACH,
      shooter, keeper: shooter === g.a ? g.b : g.a, turn: g.turn,
      spot: g.game === 'basketball' ? BB_SPOTS[Math.min(BB_SPOTS.length - 1, Math.floor(g.kick / 2))] : null,
      bl: g.bl, last: g.last, bd: g.bd ? bdSnap(g) : null, pp: g.pp ? ppSnap(g) : null,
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
    if (this.ddz.has(p)) return this.ddz.move(p, m);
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
      if (g.game === 'badminton') { bdClear(g); g.bd = bdInit(); }
      if (g.game === 'pingpong') { ppClear(g); g.pp = ppInit(); this.ppArmServe(g); }
      return this.gameBroadcast(g);
    }
    if (g.done) return;
    if (g.game === 'billiards') return this.blMove(p, g, m);
    if (g.game === 'basketball') return this.bbMove(p, g, m);
    if (g.game === 'badminton') return this.bdMove(p, g, m);
    if (g.game === 'pingpong') return this.ppMove(p, g, m);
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
  // 羽毛球双人：服务器权威状态机。击球方上报滑动参数 {dx,power,timing}，
  // 服务器用 badminton.mjs 核心算落点/判定广播；接球方须在窗口内回球，
  // 超时（窗口 + 400ms 延迟宽限）判漏接。先得 BD_TARGET 分，得分方发下一球。
  bdMove(p, g, m) {
    const b = g.bd;
    if (!b || m.kind !== 'bd_hit' || b.phase === 'point') return;
    const seat = p.id === g.a ? 0 : 1;
    if (b.turn !== seat) return; // 回合校验：不是该接/该发的人
    if (!fin(m.dx) || m.dx < -1.2 || m.dx > 1.2 || !fin(m.power) || m.power < 0 || m.power > 1.2 ||
        !fin(m.timing) || m.timing < -1.2 || m.timing > 1.2) return;
    const now = Date.now();
    if (b.phase === 'rally' && now > b.deadline + 400) return; // 已超时，漏接判定在途
    const serve = b.phase === 'serve';
    const shot = bdHit({ dx: m.dx, power: m.power, timing: m.timing, serve },
      { stam: b.stam[seat], diff: serve ? 0 : bdDiff(b.shot) });
    b.stam[seat] = clamp(b.stam[seat] - shot.cost, 0, 100);
    b.stam[1 - seat] = clamp(b.stam[1 - seat] + 3, 0, 100); // 等球一方喘口气
    b.rally++;
    if (shot.result !== 'in') { // 出界/下网：对方得分
      b.shot = { from: seat, ...shot, point: 1 - seat, why: shot.result };
      return this.bdPoint(g, 1 - seat);
    }
    b.shot = { from: seat, ...shot, point: null, why: '' };
    b.phase = 'rally'; b.turn = 1 - seat;
    b.deadline = now + bdWindow(shot, b.stam[b.turn]);
    const seq = ++b.seq;
    clearTimeout(b.timer);
    b.timer = setTimeout(() => { // 窗口内没回球：漏接，对方得分
      if (g.done || !g.bd || g.bd.seq !== seq || g.bd.phase !== 'rally') return;
      g.bd.shot = { ...g.bd.shot, point: seat, why: 'miss' };
      this.bdPoint(g, seat);
    }, bdWindow(shot, b.stam[b.turn]) + 400);
    if (b.timer.unref) b.timer.unref();
    this.gameBroadcast(g);
  }
  bdPoint(g, winnerSeat) {
    const b = g.bd, winnerId = winnerSeat === 0 ? g.a : g.b;
    clearTimeout(b.timer); b.timer = null; b.seq++;
    g.score[winnerId]++; g.kick++;
    b.phase = 'point'; b.server = winnerSeat; b.turn = winnerSeat; b.rally = 0;
    b.stam = b.stam.map(s => clamp(s + 22, 0, 100)); // 回合间恢复
    if (g.score[winnerId] >= BD_TARGET) { g.done = true; g.winnerId = winnerId; }
    this.gameBroadcast(g);
    if (!g.done) { // 停一拍让双方看清判定，再进入下一发球
      const seq = b.seq;
      b.timer = setTimeout(() => {
        if (g.done || !g.bd || g.bd.seq !== seq || g.bd.phase !== 'point') return;
        g.bd.phase = 'serve'; g.bd.shot = null;
        this.gameBroadcast(g);
      }, 1700);
      if (b.timer.unref) b.timer.unref();
    }
  }
  // 乒乓球双人：服务器权威回合状态机。击球方上报挥拍参数，PP_CORE.play 判定：
  // 挥空/失误（下网/打长/侧边）对方得分；合法落台则轮到对方接，超时没接住击球方得分。
  ppArmServe(g) { // 发球超时 25 秒判丢分，免得一局挂死
    ppClear(g);
    const seq = g.pp.seq;
    g.pp.timer = setTimeout(() => {
      if (this.games.get(g.id) !== g || g.done || g.pp.phase !== 'serve' || g.pp.seq !== seq) return;
      this.ppPoint(g, 1 - g.pp.server, '没发球', '按住下半屏，等球弹起向上划');
    }, 25000);
    g.pp.timer.unref?.();
  }
  ppPoint(g, winnerSeat, label, hint, detail = '') {
    ppClear(g);
    const q = g.pp, winnerId = winnerSeat === 0 ? g.a : g.b;
    g.score[winnerId]++;
    q.phase = 'point'; q.point = { winner: winnerSeat, label, hint, detail }; q.seq++;
    g.kick = q.rally + 1;
    if (PP_CORE.over(g.score[g.a], g.score[g.b], 2)) { g.done = true; g.winnerId = winnerId; }
    this.gameBroadcast(g);
    if (g.done) return;
    const seq = q.seq;
    q.timer = setTimeout(() => { // 判定卡片停 3.2 秒，自动下一球（发球轮换）
      if (this.games.get(g.id) !== g || g.done || g.pp.seq !== seq) return;
      q.rally++; q.server = q.hitter = 1 - q.server; q.phase = 'serve';
      q.ball = null; q.point = null; q.hits = 0; q.seq++;
      this.gameBroadcast(g);
      this.ppArmServe(g);
    }, 3200);
    q.timer.unref?.();
  }
  ppMove(p, g, m) {
    const q = g.pp;
    if (!q || m.kind !== 'pp_swing' || q.phase === 'point') return;
    const seat = p.id === g.a ? 0 : 1;
    if (q.hitter !== seat || m.seq !== q.seq) return; // 回合 + 序号校验，迟到的挥拍不算
    if (!fin(m.px) || m.px < -1.3 || m.px > 1.3 || !fin(m.tOff) || m.tOff < -0.6 || m.tOff > 0.8 ||
        !fin(m.vx) || m.vx < -1 || m.vx > 1 || !fin(m.vy) || m.vy < 0 || m.vy > 1.2 ||
        !fin(m.amp) || m.amp < 0 || m.amp > 1.2) return;
    ppClear(g);
    const serve = q.phase === 'serve';
    const r = PP_CORE.play({ ball: serve ? null : q.ball, seat, serve,
      swing: { px: m.px, tOff: m.tOff, vx: m.vx, vy: m.vy, amp: m.amp } });
    if (!r.shot || r.whiff || r.none)
      return this.ppPoint(g, 1 - seat, r.label || '挥空了', r.hint || '先对准来球再挥');
    q.ball = { ...r.shot.ball, by: seat, serve, smash: !!r.shot.smash };
    q.hits++;
    if (!r.ok) return this.ppPoint(g, 1 - seat, r.label, r.hint,
      r.shot.smash ? '爆冲没压住' : r.shot.edge ? '拍边碰的球' : '');
    q.phase = 'rally'; q.hitter = 1 - seat; q.seq++;
    this.gameBroadcast(g);
    const A = PP_CORE.arrival(q.ball, q.hitter), seq = q.seq;
    const waitMs = ((A ? A.idealT : 0.9) + PP_CORE.LATE + 1.2) * 1000; // 晚挥窗口 + 网络宽限
    q.timer = setTimeout(() => {
      if (this.games.get(g.id) !== g || g.done || g.pp.seq !== seq || g.pp.phase !== 'rally') return;
      this.ppPoint(g, seat, '没接住', '对准来球，等球落台再挥',
        q.ball.smash ? '爆冲 · 加速下压' : '');
    }, waitMs);
    q.timer.unref?.();
  }
  gameLeave(p, why) {
    if (this.ddz.has(p)) { this.ddz.leave(p); return; }
    const g = this.games.get(this.inGame.get(p.id));
    this.invites.delete(p.id);
    for (const [to, inv] of this.invites) if (inv.from === p.id) this.invites.delete(to);
    if (!g) return;
    bdClear(g); ppClear(g);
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
