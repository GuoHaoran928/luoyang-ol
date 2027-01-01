// 羽毛球判罚核心（2027-01-01 协调者施工，非 Opus）
// 与客户端 oldcity-v1/src/badminton.js 的 BD.core 逐字一致：同一组参数永远同一落点，
// 服务器权威判罚、客户端本地预演动画。改这里必须两边同改，bd-core-test 双边核对。
// 坐标：落点 x 横向（单打边线 ±0.82），z 纵深（0 网前 … 1 底线，负数下网侧）。
export const BD_TARGET = 5; // 先得 5 分，4:4 下一分胜

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// p={dx:-1..1 横向意图, power:0..1 挥拍力度, timing:-1..1 早-/晚+, serve:bool}
// ctx={stam:0..100 体力, diff:0..1 来球难度}
// 返回 {type,x,z,flight 毫秒,quality,cost,result:'in'|'out'|'net'}
export function bdHit(p, ctx = {}) {
  const dx = clamp(p.dx || 0, -1, 1), power = clamp(p.power || 0, 0, 1),
    timing = clamp(p.timing || 0, -1, 1), serve = !!p.serve;
  const stam = clamp(ctx.stam ?? 100, 0, 100), diff = clamp(ctx.diff || 0, 0, 1);
  const at = Math.abs(timing);
  const quality = at <= 0.18 ? 'perfect' : at <= 0.45 ? 'good' : timing < 0 ? 'early' : 'late';
  // 误差：时机越偏越大，来球越难、体力越低越放大；完美时机几乎无误差（手感宽容）
  const err = Math.pow(at, 1.5) * 0.55 + diff * at * 0.18 + Math.max(0, 40 - stam) / 40 * 0.12 * at;
  let type, x, z, flight, cost;
  if (serve) {
    type = 'serve'; x = dx * 0.55; z = 0.38 + power * 0.42; flight = 950; cost = 2;
    if (power < 0.16) z = -0.05; // 发球力道太小，下网
  } else if (power >= 0.78 && timing <= 0.25 && diff < 0.75) {
    type = 'smash'; x = dx * 0.8; z = 0.42 + power * 0.38; flight = Math.max(340, 430 - power * 80); cost = 16;
  } else if (power <= 0.38) {
    type = 'drop'; x = dx * 0.72; z = 0.08 + power * 0.35; flight = 850; cost = 3;
    if (power < 0.08) z = -0.05; // 轻得过头，挂网
  } else if (power >= 0.62) {
    type = 'clear'; x = dx * 0.78; z = 0.72 + power * 0.34; flight = 1250 - power * 250; cost = 7;
  } else {
    type = 'drive'; x = dx * 0.8; z = 0.45 + power * 0.45; flight = 720 - power * 180; cost = 5;
  }
  if (!serve && power < 0.14 && type !== 'drop') z = -0.05;
  // 误差把落点往外带：横向往意图方向偏，纵向偏长；抢早打长、太晚打短
  x += Math.sign(dx || 1) * err * 0.5;
  if (z >= 0) z += err * 0.3 - timing * 0.1;
  cost += Math.round(diff * 6); // 跑动救球额外耗体力
  let result;
  if (z < 0) result = 'net';
  else if (serve) result = (Math.abs(x) <= 0.82 && z >= 0.25 && z <= 0.85) ? 'in' : 'out';
  else result = (Math.abs(x) <= 0.82 && z <= 1) ? 'in' : 'out';
  const r4 = v => Math.round(v * 1e4) / 1e4;
  return { type, x: r4(x), z: r4(z), flight: Math.round(flight), quality, cost, result };
}

// 来球难度：落点越边角、飞行越短越难接
export function bdDiff(shot) {
  if (!shot) return 0;
  const corner = Math.abs(shot.x) / 0.82 * 0.45;
  const depth = shot.z > 0.8 ? 0.25 : shot.z < 0.2 ? 0.2 : 0.1;
  const speed = Math.max(0, 700 - shot.flight) / 700 * 0.35;
  return Math.round(clamp(corner + depth + speed, 0, 1) * 1e4) / 1e4;
}

// 接球方击球窗口（毫秒）：飞行时间打底 + 宽容，体力低缩短；服务器另加延迟宽限
export function bdWindow(shot, stam = 100) {
  if (!shot) return 1200;
  return Math.round(clamp(shot.flight * 0.85 + 650 - Math.max(0, 50 - clamp(stam, 0, 100)) * 6, 750, 1900));
}
