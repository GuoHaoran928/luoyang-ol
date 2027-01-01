// 《网上洛阳》斗地主三人桌（服务器权威，协调者 Muse 施工 2027-01-01，非 Opus）
// 牌型核心 DDZ_CORE 与客户端 src/doudizhu.js 逐字一致（//DDZ-CORE-BEGIN..END 之间，改一处两边同改）。
// 集成方式（party.mjs 钩子，见 hidden_files/doudizhu-2027-01-01/REPORT.md）：
//   import { DoudizhuTables } from './doudizhu.mjs';
//   this.ddz = new DoudizhuTables({ players, send, byUid });
//   gameInvite/gameReply/gameMove/gameLeave 里 game==='doudizhu' 或 this.ddz.has(p) 时转交本类；
//   party.tick(now) 里调 this.ddz.tick(now)；玩家断线调 this.ddz.disconnect(p)，
//   重连（同 uid 新会话）调 this.ddz.rejoin(p) 回座。
// 暗牌隔离：广播按座位逐个组装，myHand 只发本人手牌；底牌地主定后才公开。
'use strict';

//DDZ-CORE-BEGIN
/* 斗地主纯逻辑（Opus 施工）：客户端与服务器逐字一致，改这里必须两边同改。除 Math 外不引用任何外部变量。
   牌 id 0..53：id<52 时 rank=3+floor(id/4)（11=J 12=Q 13=K 14=A 15=2），花色 id%4（0♠1♥2♣3♦）；52 小王=16，53 大王=17。 */
const DDZ_CORE={
  rankOf(id){return id<52?3+Math.floor(id/4):id===52?16:17;},
  suitOf(id){return id<52?id%4:-1;},
  deck(){return Array.from({length:54},(_,i)=>i);},
  /* Fisher–Yates，返回新数组，不动原数组 */
  shuffle(deckArr,rng=Math.random){const d=deckArr.slice();for(let i=d.length-1;i>0;i--){const j=Math.min(i,Math.floor(rng()*(i+1)));[d[i],d[j]]=[d[j],d[i]];}return d;},
  deal(seedRng=Math.random){const C=DDZ_CORE,d=C.shuffle(C.deck(),seedRng);return{hands:[0,1,2].map(i=>C.sortHand(d.slice(i*17,i*17+17))),bottom:C.sortHand(d.slice(51))};},
  /* rank 降序、同 rank 花色升序；返回新数组 */
  sortHand(cards){const C=DDZ_CORE;return cards.slice().sort((a,b)=>C.rankOf(b)-C.rankOf(a)||a-b);},
  /* 按 rank 分堆：下标即 rank（3..17），堆内花色升序 */
  byRank(cards){const C=DDZ_CORE,g=Array.from({length:18},()=>[]);for(const c of cards.slice().sort((a,b)=>a-b))g[C.rankOf(c)].push(c);return g;},
  without(hand,cards){const s=new Set(cards);return hand.filter(c=>!s.has(c));},

  /* ── 牌型 ── 返回 null 或 {type,main,len,count}。
     歧义约定：纯三张连续一律先认飞机（333444555666 → plane len 4）；飞机主体每个 rank 必须恰好 3 张，翅膀不得与主体同 rank；
     主体有多种取法时取最高的一段；四带两对、飞机带对翅允许两对同 rank（44445555 → four2p，main 取大的一组）。 */
  analyze(cards){
    const C=DDZ_CORE,n=Array.isArray(cards)?cards.length:0;if(!n||n>20)return null;
    const seen=new Set();for(const c of cards){if(!Number.isInteger(c)||c<0||c>53||seen.has(c))return null;seen.add(c);}
    const by=[[],[],[],[],[]];C.byRank(cards).forEach((g,r)=>{if(g.length)by[g.length].push(r);}); // by[k]=恰有 k 张的 rank，升序
    const[,one,two,tri,four]=by,kinds=one.length+two.length+tri.length+four.length,top=a=>a[a.length-1],out=(type,main,len=1)=>({type,main,len,count:n}),
      run=a=>a.length>0&&top(a)<=14&&top(a)-a[0]===a.length-1; // 连续，且不含 2 与王
    if(kinds===1)return out([,'single','pair','trio','bomb'][n],top(by[n]));
    if(n===2)return one.length===2&&one[0]===16?out('rocket',17):null;
    if(one.length===kinds)return n>=5&&run(one)?out('straight',top(one),n):null;
    if(two.length===kinds)return n>=6&&run(two)?out('pairs',top(two),kinds):null;
    if(n===4&&tri.length)return out('trio1',tri[0]);
    if(n===5&&tri.length&&two.length)return out('trio2',tri[0]);
    if(tri.length===kinds&&run(tri))return out('plane',top(tri),kinds);
    if(four.length&&n===6)return out('four2',four[0]);
    if(four.length&&n===8&&!one.length&&!tri.length)return out('four2p',top(four));
    if(n%4===0&&n>=8){const k=n/4;for(let i=tri.length-k;i>=0;i--)if(run(tri.slice(i,i+k)))return out('plane1',tri[i+k-1],k);}
    if(n%5===0&&n>=10&&!one.length&&tri.length===n/5&&run(tri))return out('plane2',top(tri),n/5);
    return null;},

  /* a 能否管上 b；a、b 可以是 analyze 结果或牌数组。b 为 null / 空数组＝自由出牌 */
  beats(a,b){const C=DDZ_CORE;if(Array.isArray(a))a=C.analyze(a);if(!a)return false;
    if(b==null||Array.isArray(b)&&!b.length)return true;if(Array.isArray(b))b=C.analyze(b);if(!b)return false;
    if(b.type==='rocket')return false;if(a.type==='rocket')return true;
    if(a.type==='bomb')return b.type!=='bomb'||a.main>b.main;
    return a.type===b.type&&a.len===b.len&&a.main>b.main;},

  /* ── 全部出法 ── 按 rank 计数生成，同一 rank 组合只给一份（取花色靠前的牌）；弱的在前，炸弹、王炸排最后 */
  legalPlays(hand,last){
    const C=DDZ_CORE,free=last==null||Array.isArray(last)&&!last.length,L=free?null:Array.isArray(last)?C.analyze(last):last;if(!free&&!L)return[];
    const g=C.byRank(hand),m=g.map(x=>x.length),out=new Map(),lo=L?L.main:0,
      want=(t,len)=>!L||L.type===t&&(len===undefined||L.len===len),
      add=(body,wing=[])=>{const spec=body.concat(wing).sort((a,b)=>a[0]-b[0]),key=spec.join('|');if(out.has(key))return;const cards=[];for(const[r,k]of spec)cards.push(...g[r].slice(0,k));
        const a=C.analyze(cards);if(a&&C.beats(a,L))out.set(key,{cards:C.sortHand(cards),a,w:wing.reduce((s,[r,k])=>s+r*k,0)});},
      wings=(body,k,sz)=>{const no=new Set(body.map(b=>b[0])),go=(r,need,acc)=>{if(!need)return add(body,acc);if(r>17)return;const cap=no.has(r)?0:Math.min(need,Math.floor(m[r]/sz));for(let t=cap;t>=0;t--)go(r+1,need-t,t?acc.concat([[r,t*sz]]):acc);};go(3,k,[]);},
      chain=(t,k,f)=>{for(let s=3;s+k<=15;s++){if(s+k-1<=lo)continue;let ok=true;for(let r=s;r<s+k&&ok;r++)ok=m[r]>=t;if(ok)f(Array.from({length:k},(_,i)=>[s+i,t]));}};
    for(let r=3;r<=17;r++){if(r>lo||!L){
        if(m[r]>=1&&want('single'))add([[r,1]]);if(m[r]>=2&&want('pair'))add([[r,2]]);
        if(m[r]>=3){if(want('trio'))add([[r,3]]);if(want('trio1'))wings([[r,3]],1,1);if(want('trio2'))wings([[r,3]],1,2);}
        if(m[r]===4){if(want('four2'))wings([[r,4]],2,1);if(want('four2p'))wings([[r,4]],2,2);}}
      if(m[r]===4)add([[r,4]]);}
    for(let k=5;k<=12;k++)if(want('straight',k))chain(1,k,b=>add(b));
    for(let k=3;k<=10;k++)if(want('pairs',k))chain(2,k,b=>add(b));
    for(let k=2;k<=6;k++){if(want('plane',k))chain(3,k,b=>add(b));if(want('plane1',k))chain(3,k,b=>wings(b,k,1));if(want('plane2',k))chain(3,k,b=>wings(b,k,2));}
    if(m[16]&&m[17])add([[16,1],[17,1]]);
    const cls=a=>a.type==='rocket'?2:a.type==='bomb'?1:0;
    return[...out.values()].sort((x,y)=>cls(x.a)-cls(y.a)||x.a.main-y.a.main||x.a.count-y.a.count||x.w-y.w).map(x=>x.cards);},

  /* ── 拆牌 ── 把一手牌拆成手数少、小牌少的几组。返回 {v,groups}：v 越大越好（每组按大小计分，每多一手扣 7 分），groups 是牌 id 数组的数组。
     顺子、连对、飞机逐段试，剩下的散牌直接算；memo 让同一次决策里反复拆牌不重复计算。 */
  plan(cards,memo){
    const C=DDZ_CORE,M=memo||new Map(),g=C.byRank(cards),m=g.map(x=>x.length),c=m.slice(3,15),P=Array.from({length:13},(_,i)=>Math.pow(5,i)),topKey=P[12]*(m[15]*4+m[16]+2*m[17]),SL=P[12]*20;
    const rest=(slots,out)=>{let v=0,T=slots;const small=[],tri=[],put=(r,k)=>{if(k===4){v+=r-3;if(out)out.push([[r,4]]);}else if(k===3){v+=r-17;T++;tri.push(r);}else if(k)small.push([r,k]);};
      for(let i=0;i<12;i++)put(i+3,c[i]);put(15,m[15]);if(m[16]&&m[17]){v+=13;if(out)out.push([[16,1],[17,1]]);}else if(m[16]||m[17])small.push([m[16]?16:17,1]);
      for(const[r]of small){if(T>0&&r<15)T--;else v+=r-17;}
      return out?{small,tri}:v;};
    const f=(key,slots)=>{const k0=key+SL*slots,hit=M.get(k0);if(hit)return hit;let v=rest(slots),pk=null;
      if(M.size<30000)for(let t=1;t<4;t++){const need=t===1?5:t===2?3:2;for(let s=0;s+need<=12;s++){let dk=0;for(let e=s;e<12&&c[e]>=t;){dk+=t*P[e];e++;if(e-s<need)continue;
        for(let i=s;i<e;i++)c[i]-=t;const r=f(key-dk,slots+(t===3?e-s:0));for(let i=s;i<e;i++)c[i]+=t;
        const w=r.v+(t===3?(e-1)/2-7:e-15);if(w>v+1e-9){v=w;pk=[t,s,e];}}}}
      const o={v,pk};M.set(k0,o);return o;};
    let key=topKey,slots=0;c.forEach((k,i)=>key+=k*P[i]);const best=f(key,0),spec=[],body=[];
    for(let o=best;o&&o.pk;){const[t,s,e]=o.pk,b=[];for(let i=s;i<e;i++){c[i]-=t;key-=t*P[i];b.push([i+3,t]);}if(t===3){slots+=e-s;body.push(b);}else spec.push(b);o=f(key,slots);}
    const{small,tri}=rest(slots,spec);for(const r of tri)body.push([[r,3]]);let pool=small.filter(x=>x[0]<15);const keep=small.filter(x=>x[0]>=15);
    for(const b of body){const k=b.length,ok=pool.filter(x=>!b.some(y=>y[0]===x[0])),s1=ok.filter(x=>x[1]===1),s2=ok.filter(x=>x[1]===2);let w=null;
      if(k===1)w=ok.slice(0,1);else if(s1.length>=k)w=s1.slice(0,k);else if(s2.length>=k)w=s2.slice(0,k);
      else if(s1.length+2*s2.length>=k){w=s1.slice();let need=k-s1.length;for(const[r]of s2){if(!need)break;const q=Math.min(2,need);w.push([r,q]);need-=q;}}
      if(w)for(const[r,q]of w){const i=pool.findIndex(x=>x[0]===r);pool[i]=[r,pool[i][1]-q];}
      pool=pool.filter(x=>x[1]>0);spec.push(b.concat(w||[]));}
    for(const x of pool.concat(keep))spec.push([x]);
    const used=new Array(18).fill(0),groups=spec.map(b=>C.sortHand(b.flatMap(([r,k])=>{const a=g[r].slice(used[r],used[r]+k);used[r]+=k;return a;})));
    return{v:best.v,groups};},

  /* ── 提示 ── 返回一手牌或 null（管不上、建议不出）。ctx 可省；给了 {foeLeft:对手最少剩几张} 时，对手剩 ≤2 张会建议用炸弹 */
  hint(hand,last,ctx){
    const C=DDZ_CORE,H=C.sortHand(hand),free=last==null||Array.isArray(last)&&!last.length,L=free?null:Array.isArray(last)?C.analyze(last):last;if(!H.length||!free&&!L)return null;
    const all=C.analyze(H);if(all&&C.beats(all,L))return H; // 一手能走完
    if(free){const tier=a=>a.type==='rocket'?9:a.type==='bomb'?8:['straight','pairs','plane','plane1','plane2'].includes(a.type)?0:a.type.startsWith('trio')?a.main<14?1:3:a.main<15?2:4;
      return C.plan(H).groups.map(c=>({c,a:C.analyze(c)})).filter(x=>x.a).sort((x,y)=>tier(x.a)-tier(y.a)||x.a.main-y.a.main||y.a.count-x.a.count)[0].c;}
    const m=C.byRank(H).map(x=>x.length),A=C.legalPlays(H,L).map(c=>({c,a:C.analyze(c)})),boom=a=>a.type==='bomb'||a.type==='rocket',
      breaks=c=>C.byRank(c).some((x,r)=>x.length&&(m[r]===4&&x.length<4||r>15&&m[16]&&m[17]&&c.length>0)),ok=A.filter(x=>!boom(x.a)&&!breaks(x.c)); // 不拆炸弹、不拆王炸
    if(ok.length){const M=new Map(),lo=ok[0].a.main;let b=null,bv=-1e9;for(const x of ok.filter(x=>x.a.main===lo).slice(0,40)){const v=C.plan(C.without(H,x.c),M).v;if(v>bv+1e-9){bv=v;b=x.c;}}return b;}
    const near=ctx&&Number.isFinite(ctx.foeLeft)&&ctx.foeLeft<=2;
    for(const x of A)if(boom(x.a)&&(near||C.analyze(C.without(H,x.c))))return x.c;
    return null;},

  /* ── 叫分评估 ── 0..3：王、2、A、炸弹计分，再按拆牌后的手数增减 */
  bidScore(hand){
    const C=DDZ_CORE,m=C.byRank(hand).map(x=>x.length),p=C.plan(hand);let s=(m[17]?3.5:0)+(m[16]?2.5:0)+(m[16]&&m[17]?1:0)+m[15]*1.7+m[14]*.7;
    for(let r=3;r<=15;r++)if(m[r]===4)s+=r===15?1.5:3;
    s+=(8-p.groups.length)*.8;return s>=9.2?3:s>=7.2?2:s>=5.2?1:0;},

  /* 这一手打出去大约有多大把握没人管得上（0..1）；foeMax=对手里最多的剩牌数 */
  power(a,foeMax){if(a.type==='rocket')return 1;if(a.type==='bomb')return.96;if(foeMax<a.count)return.95;const r=a.main;
    if(a.type==='single')return r>=17?.97:r===16?.86:r===15?.6:r===14?.35:.1;if(a.type==='pair')return r===15?.94:r===14?.78:r===13?.5:.15;
    if(a.type==='straight'||a.type==='pairs')return r===14?.96:Math.min(.9,.3+(r-7)*.05+a.len*.03);
    if(a.type.startsWith('plane')||a.type.startsWith('four'))return.9;return r===15?.95:Math.max(.2,(r-4)/11);},

  /* ── 电脑出牌 ── 返回一手牌或 null（不出）。
     ctx={last,lastSeat,seat,landlordSeat,leftCounts:[三家剩余],partnerWinning}；last 可为 analyze 结果或牌数组，null 或自己刚出的＝自由出牌。
     partnerWinning=true 表示队友的牌已经够大，除非能一手走完，否则一定让。出牌顺序固定为 seat → (seat+1)%3。 */
  aiPlay(hand,ctx){
    const C=DDZ_CORE,o=ctx||{},seat=o.seat|0,lord=o.landlordSeat,H=C.sortHand(hand);if(!H.length)return null;
    const free=o.last==null||Array.isArray(o.last)&&!o.last.length||o.lastSeat===seat,L=free?null:Array.isArray(o.last)?C.analyze(o.last):o.last;if(!free&&!L)return null;
    const all=C.analyze(H);if(all&&C.beats(all,L))return H; // 能一手走完必走
    const isLord=seat===lord,mate=isLord||!Number.isInteger(lord)?-1:3-seat-lord,foes=[0,1,2].filter(i=>i!==seat&&i!==mate),left=i=>o.leftCounts&&Number.isFinite(o.leftCounts[i])?o.leftCounts[i]:17,
      foeMin=Math.min(...foes.map(left)),foeMax=Math.max(...foes.map(left)),next=(seat+1)%3,M=new Map(),boom=a=>a.type==='bomb'||a.type==='rocket',S=c=>({c,a:C.analyze(c)}),now=C.plan(H,M);

    if(free){const G=now.groups.map(S).filter(x=>x.a);for(const x of G)x.p=C.power(x.a,foeMax);if(!G.length)return[H[H.length-1]];
      const weak=G.filter(x=>x.p<.85),sure=G.filter(x=>x.p>=.85).sort((x,y)=>boom(x.a)-boom(y.a)||y.a.count-x.a.count);
      if(weak.length<=1&&sure.length)return sure[0].c; // 只剩一手小的：先走有把握的，最后甩小牌
      const N=G.filter(x=>!boom(x.a)),pool=N.length?N:G,low=(x,y)=>x.a.main-y.a.main;
      if(mate>=0&&foeMin>1&&left(mate)<=2){const t=left(mate)===1?'single':'pair',q=pool.filter(x=>x.a.type===t).sort(low)[0];if(q&&q.a.main<13&&(next===mate||left(mate)===1))return q.c;
        if(left(mate)===1&&next===mate&&H.length>1&&C.rankOf(H[H.length-1])<12)return[H[H.length-1]];} // 队友只剩一张：送一张小单
      if(foeMin===1){const q=pool.filter(x=>x.a.count>1).sort((x,y)=>y.a.count-x.a.count||low(x,y))[0];return q?q.c:pool.sort(low)[pool.length-1].c;} // 对手报单：不出单；只剩单张就从大的出
      if(foeMin===2){const q=pool.filter(x=>x.a.count>2).sort(low)[0]||pool.filter(x=>x.a.type==='single').sort((x,y)=>(x.a.main<11)-(y.a.main<11)||low(x,y))[0];if(q)return q.c;}
      const val=x=>{const k=x.a,big=pool.some(y=>y!==x&&y.a.type===k.type&&y.p>=.55);return-(k.main-10)+(k.count-1)*.9+(big?1.5:0)-(k.main>=14&&k.count<5?4:0)-(k.type.startsWith('trio')&&k.main>=14?4:0);};
      return pool.sort((x,y)=>val(y)-val(x))[0].c;}

    const mine=o.lastSeat===mate&&mate>=0;let A=C.legalPlays(H,L).map(S);
    /* 自己手上的炸弹管上以后能直接走完，就不必再让 */
    const win=A.filter(x=>boom(x.a)).find(x=>C.analyze(C.without(H,x.c)));
    if(mine){if(o.partnerWinning||left(mate)<=2||L.main>=12||L.count>2)return null;A=A.filter(x=>!boom(x.a));} // 队友已大或快走完：不抢
    else if(win)return win.c;
    const N=A.filter(x=>!boom(x.a)),B=A.filter(x=>boom(x.a));let best=null,bv=-1e9;
    const urgent=!mine&&foeMin<=2,cut=new Map(),few=N.filter(x=>{const k=x.a.main,n=(cut.get(k)||0)+1;cut.set(k,n);return n<=14;}); // 带牌组合很多时，每个主体只看带得最小的十几种
    for(const x of few){x.r=C.plan(C.without(H,x.c),M);let v=x.r.v+7-now.v; // 出掉省一手（+7），拆散了好牌会扣回来
      if(x.a.main>=15&&L.main<12&&foeMin>5)v-=2;
      if(foeMin===1&&L.type==='single'&&foes.includes(next))v+=x.a.main*3; // 下家对手报单：拿最大的单顶住
      if(mine){const d=next===lord;v-=d?x.a.main>14?6:x.a.main<10?1:0:x.a.main>12?6:1.5;} // 队友的小牌：坐在地主前面才顶到中间张，否则只顺着过小牌
      if(v>bv+1e-9){bv=v;best=x;}}
    if(best){let bar=mine?0:-1.5;
      if(!mine){if(!isLord&&seat===(lord+1)%3)bar-=2;if(foeMin<=8)bar-=2;if(foeMin<=5)bar-=4;if(H.length===17&&!isLord)bar-=1.5;if(urgent)bar=-1e8;if(best.r.groups.length<=2)bar-=6;} // 地主下家要顶牌；对手牌越少越要拦
      if(bv>=bar)return best.c;}
    if(mine||!B.length)return null;
    /* 炸弹留到关键：对手报单报双、炸完两手内能走、快被关春天 */
    const b=B[0],r=C.plan(C.without(H,b.c),M),spring=!isLord&&H.length===17&&left(lord)<=7;
    if(urgent||spring||r.groups.length<=2||foeMin<=5&&r.groups.length<=5||r.groups.length<=3&&r.v>-16)return b.c;
    return null;},

  /* ── 结算 ── mult=底分×2^炸弹数×(春天或反春 2 倍)，每倍 100 豆；地主 ±2 份，农民各 ∓1 份 */
  settle(o){const mult=o.base*Math.pow(2,o.bombs||0)*(o.spring||o.antiSpring?2:1),u=mult*100,w=o.winnerSeat===o.landlordSeat?1:-1;return{mult,deltas:[0,1,2].map(i=>i===o.landlordSeat?2*w*u:-w*u)};},
  /* 春天：地主胜且农民一手未出；反春：农民胜且地主只出过首手。plays 为出过的手数，农民可给总数或两家数组 */
  isSpring(o){const f=Array.isArray(o.farmerPlays)?o.farmerPlays.reduce((a,b)=>a+b,0):o.farmerPlays;return{spring:!!o.winnerIsLandlord&&f===0,antiSpring:!o.winnerIsLandlord&&o.landlordPlays===1};},
};
//DDZ-CORE-END

const AI_NAMES = ['老城 · 赵师傅', '洛浦 · 王阿姨', '西工 · 李大爷'];
const TURN_MS = 30000;      // 出牌/叫分超时自动托管一手
const AI_DELAY_MS = 900;    // AI 出手间隔，拟人停顿
const INVITE_TTL = 15000;

export class DoudizhuTables {
  // players: Map<id,p>（server.mjs 在线表，p={id,name,uid?,closed,gone}）；send(p,obj)；byUid(uid)->p
  constructor({ players, send, byUid }) {
    this.players = players; this.send = send; this.byUid = byUid || (() => undefined);
    this.tables = new Map();   // tableId -> table
    this.seatOf = new Map();   // playerId -> tableId
    this.invites = new Map();  // inviteeId -> {from, tableId, at}
    this.nextTable = 1;
  }
  has(p) { return this.seatOf.has(p.id); }
  busy(p) { return this.seatOf.has(p.id); }

  fail(p, reason) { this.send(p, { t: 'game_fail', reason }); }

  // 邀请：不在桌上则新建等待桌（自己坐 0 号位）；已在等待桌则继续邀人凑三人
  invite(p, m, now = Date.now()) {
    const to = Number.isInteger(m.to) ? this.players.get(m.to)
      : typeof m.toUid === 'string' ? this.byUid(m.toUid) : undefined;
    if (!to || to.id === p.id || to.closed || to.gone) return this.fail(p, '对方不在线');
    if (this.seatOf.has(to.id)) return this.fail(p, to.name + ' 已经在一桌斗地主里了');
    let t = this.tables.get(this.seatOf.get(p.id));
    if (t && t.phase !== 'waiting') return this.fail(p, '你已经在一局里了');
    if (!t) {
      t = this.newTable();
      t.seats[0] = this.humanSeat(p);
      this.seatOf.set(p.id, t.id);
    }
    if (!t.seats.some(s => !s)) return this.fail(p, '这桌已经满了');
    this.invites.set(to.id, { from: p.id, tableId: t.id, at: now });
    this.send(to, { t: 'game_invite', from: p.id, name: p.name, game: 'doudizhu' });
    const n = t.seats.filter(Boolean).length;
    this.fail(p, `已邀请 ${to.name} 斗地主（桌上已有 ${n} 人，凑满 3 人开局，也可 AI 补位）`);
    this.broadcast(t);
  }

  reply(p, m, now = Date.now()) {
    const inv = this.invites.get(p.id);
    if (!inv || inv.from !== m.from || now - inv.at > INVITE_TTL) {
      this.invites.delete(p.id);
      return this.fail(p, '这份邀请已经过期了');
    }
    this.invites.delete(p.id);
    const t = this.tables.get(inv.tableId);
    const from = this.players.get(inv.from);
    if (!t || t.phase !== 'waiting') return this.fail(p, '这桌已经开局或散了');
    if (m.accept !== true) {
      if (from) this.fail(from, p.name + ' 婉拒了斗地主');
      return this.broadcast(t);
    }
    if (this.seatOf.has(p.id)) return this.fail(p, '你已经在一桌里了');
    const seat = t.seats.findIndex(s => !s);
    if (seat < 0) return this.fail(p, '这桌已经满了');
    t.seats[seat] = this.humanSeat(p);
    this.seatOf.set(p.id, t.id);
    if (t.seats.every(Boolean)) this.start(t);
    else this.broadcast(t);
  }

  humanSeat(p) {
    return { id: p.id, uid: p.uid || null, name: p.name, ai: false, online: true,
             trust: false, beans: 1000, hand: [], role: null };
  }
  aiSeat(i) {
    return { id: -1000 - i, uid: null, name: AI_NAMES[i % AI_NAMES.length], ai: true,
             online: true, trust: false, beans: 1000, hand: [], role: null };
  }
  newTable() {
    const t = { id: this.nextTable++, phase: 'waiting', seats: [null, null, null],
      bottom: [], base: 0, mult: 1, bombs: 0, bid: null, turn: 0, lastPlay: null,
      passes: 0, landlordSeat: -1, landlordPlays: 0, farmerPlays: 0,
      winnerSeat: -1, reason: '', rematch: new Set(), deadline: 0, aiAt: 0,
      firstBidder: 0, deltas: null, spring: false, antiSpring: false };
    this.tables.set(t.id, t);
    return t;
  }

  // AI 补位开局（等待桌里任一真人可发 game_move kind:'fill_ai'）
  fillAi(p) {
    const t = this.tables.get(this.seatOf.get(p.id));
    if (!t || t.phase !== 'waiting') return;
    t.seats = t.seats.map((s, i) => s || this.aiSeat(i));
    this.start(t);
  }

  start(t) {
    const rng = () => Math.random();
    const { hands, bottom } = DDZ_CORE.deal(rng);
    t.phase = 'bid'; t.bottom = bottom; t.base = 0; t.mult = 1; t.bombs = 0;
    t.landlordSeat = -1; t.lastPlay = null; t.passes = 0;
    t.landlordPlays = 0; t.farmerPlays = 0; t.winnerSeat = -1; t.reason = '';
    t.deltas = null; t.spring = t.antiSpring = false; t.rematch.clear();
    t.seats.forEach((s, i) => { s.hand = hands[i].slice(); s.role = null; s.trust = s.ai ? true : s.trust; });
    t.bid = { turn: t.firstBidder, high: 0, highSeat: -1, acted: 0 };
    t.turn = t.firstBidder;
    t.deadline = Date.now() + TURN_MS;
    t.aiAt = Date.now() + AI_DELAY_MS;
    this.broadcast(t);
  }

  move(p, m, now = Date.now()) {
    const t = this.tables.get(this.seatOf.get(p.id));
    if (!t) return;
    const seat = t.seats.findIndex(s => s && s.id === p.id);
    if (seat < 0) return;
    if (m.kind === 'fill_ai') return this.fillAi(p);
    if (m.kind === 'rematch') {
      if (t.phase !== 'done') return;
      t.rematch.add(seat);
      const humans = t.seats.map((s, i) => s && !s.ai ? i : -1).filter(i => i >= 0);
      if (humans.every(i => t.rematch.has(i))) {
        t.firstBidder = (t.firstBidder + 1) % 3;
        return this.start(t);
      }
      for (const i of humans) if (i !== seat) {
        const q = this.players.get(t.seats[i].id);
        if (q) this.fail(q, p.name + ' 想再来一局斗地主');
      }
      return this.broadcast(t);
    }
    if (m.kind === 'trust') {
      t.seats[seat].trust = m.on === true;
      if (t.seats[seat].trust && t.turn === seat) t.aiAt = Math.min(t.aiAt || now, now + 400);
      return this.broadcast(t);
    }
    if (t.phase === 'bid' && m.kind === 'bid') return this.doBid(t, seat, m.score, now);
    if (t.phase === 'play' && m.kind === 'play') return this.doPlay(t, seat, m.cards, now);
    if (t.phase === 'play' && m.kind === 'pass') return this.doPass(t, seat, now);
  }

  doBid(t, seat, score, now = Date.now()) {
    if (t.bid.turn !== seat) return;
    if (!Number.isInteger(score) || score < 0 || score > 3) return;
    if (score > 0 && score <= t.bid.high) return; // 叫分必须高于当前最高
    if (score > t.bid.high) { t.bid.high = score; t.bid.highSeat = seat; }
    t.bid.acted++;
    if (score === 3 || t.bid.acted >= 3) {
      if (t.bid.highSeat < 0) { // 全不叫：重发，首叫轮换
        t.firstBidder = (t.firstBidder + 1) % 3;
        for (const s of t.seats) if (!s.ai) {
          const q = this.players.get(s.id);
          if (q) this.fail(q, '都不叫地主，重新发牌');
        }
        return this.start(t);
      }
      const ls = t.bid.highSeat;
      t.landlordSeat = ls; t.base = t.bid.high; t.mult = t.base;
      t.seats.forEach((s, i) => { s.role = i === ls ? 'landlord' : 'farmer'; });
      t.seats[ls].hand = DDZ_CORE.sortHand(t.seats[ls].hand.concat(t.bottom));
      t.phase = 'play'; t.turn = ls; t.lastPlay = null; t.passes = 0;
    } else {
      t.bid.turn = (seat + 1) % 3;
      t.turn = t.bid.turn;
    }
    t.deadline = now + TURN_MS;
    t.aiAt = now + AI_DELAY_MS;
    this.broadcast(t);
  }

  doPlay(t, seat, cards, now = Date.now()) {
    if (t.turn !== seat) return;
    if (!Array.isArray(cards) || !cards.length || cards.length > 20) return;
    if (!cards.every(c => Number.isInteger(c) && c >= 0 && c <= 53)) return;
    if (new Set(cards).size !== cards.length) return;
    const hand = t.seats[seat].hand;
    if (!cards.every(c => hand.includes(c))) return; // 不是自己的牌，拒绝
    const pat = DDZ_CORE.analyze(cards);
    if (!pat) return;
    const last = t.lastPlay && t.lastPlay.seat !== seat ? DDZ_CORE.analyze(t.lastPlay.cards) : null;
    if (!DDZ_CORE.beats(pat, last)) return;
    t.seats[seat].hand = hand.filter(c => !cards.includes(c));
    if (pat.type === 'bomb' || pat.type === 'rocket') { t.bombs++; t.mult = t.base * 2 ** t.bombs; }
    if (seat === t.landlordSeat) t.landlordPlays++; else t.farmerPlays++;
    t.lastPlay = { seat, cards: cards.slice() };
    t.passes = 0;
    if (t.seats[seat].hand.length === 0) return this.finish(t, seat);
    t.turn = (seat + 1) % 3;
    t.deadline = now + TURN_MS;
    t.aiAt = now + AI_DELAY_MS;
    this.broadcast(t);
  }

  doPass(t, seat, now = Date.now()) {
    if (t.turn !== seat) return;
    if (!t.lastPlay || t.lastPlay.seat === seat) return; // 自由出牌不能不出
    t.passes++;
    t.turn = (seat + 1) % 3;
    if (t.passes >= 2) { t.turn = t.lastPlay.seat; t.passes = 0; } // 一圈没人管，回到出牌者自由出
    t.deadline = now + TURN_MS;
    t.aiAt = now + AI_DELAY_MS;
    this.broadcast(t);
  }

  finish(t, winnerSeat) {
    t.phase = 'done'; t.winnerSeat = winnerSeat;
    const winnerIsLandlord = winnerSeat === t.landlordSeat;
    t.spring = winnerIsLandlord && t.farmerPlays === 0;
    t.antiSpring = !winnerIsLandlord && t.landlordPlays <= 1;
    const { mult, deltas } = DDZ_CORE.settle({
      landlordSeat: t.landlordSeat, winnerSeat, base: t.base, bombs: t.bombs,
      spring: t.spring, antiSpring: t.antiSpring });
    t.mult = mult; t.deltas = deltas;
    t.seats.forEach((s, i) => { s.beans += deltas[i]; });
    t.reason = (t.spring ? '春天！' : t.antiSpring ? '反春！' : '') +
      (winnerIsLandlord ? '地主获胜' : '农民获胜');
    this.broadcast(t);
  }

  // 退出：等待桌散座；对局中 AI 接管（座位保留可重连回座）；结算后离桌
  leave(p) {
    const t = this.tables.get(this.seatOf.get(p.id));
    if (!t) return;
    const seat = t.seats.findIndex(s => s && s.id === p.id);
    if (seat < 0) return;
    if (t.phase === 'waiting') {
      t.seats[seat] = null;
      this.seatOf.delete(p.id);
      if (!t.seats.some(s => s && !s.ai)) return this.dropTable(t);
      return this.broadcast(t);
    }
    if (t.phase === 'done') {
      this.seatOf.delete(p.id);
      t.seats[seat] = this.aiSeat(seat);
      if (!t.seats.some(s => s && !s.ai)) return this.dropTable(t);
      return this.broadcast(t);
    }
    t.seats[seat].online = false;
    t.seats[seat].trust = true; // AI 接管
    if (t.turn === seat) t.aiAt = Math.min(t.aiAt || Date.now(), Date.now() + 600);
    this.broadcast(t);
  }

  disconnect(p) { this.leave(p); }

  // 重连回座：同 uid 找到离线座位，换绑新会话 id
  rejoin(p) {
    if (!p.uid) return false;
    for (const t of this.tables.values()) {
      const seat = t.seats.findIndex(s => s && !s.ai && s.uid === p.uid && !s.online);
      if (seat < 0) continue;
      this.seatOf.delete(t.seats[seat].id);
      t.seats[seat].id = p.id;
      t.seats[seat].name = p.name;
      t.seats[seat].online = true;
      t.seats[seat].trust = false;
      this.seatOf.set(p.id, t.id);
      this.broadcast(t);
      return true;
    }
    return false;
  }

  dropTable(t) {
    for (const s of t.seats) if (s && !s.ai) this.seatOf.delete(s.id);
    this.tables.delete(t.id);
  }

  // party.tick 调用：AI/托管出手、超时托管、邀请过期
  tick(now = Date.now()) {
    for (const [id, inv] of this.invites) if (now - inv.at > INVITE_TTL) this.invites.delete(id);
    for (const t of [...this.tables.values()]) {
      if (t.phase !== 'bid' && t.phase !== 'play') continue;
      if (!t.seats.some(s => s && !s.ai && s.online)) { this.dropTable(t); continue; }
      const seat = t.turn;
      const s = t.seats[seat];
      if (!s) continue;
      const auto = s.ai || s.trust || !s.online;
      if (auto && now >= t.aiAt) this.aiAct(t, seat, now);
      else if (!auto && now >= t.deadline) { // 超时：托管一手
        s.trust = true;
        this.aiAct(t, seat, now);
      }
    }
  }

  aiAct(t, seat, now = Date.now()) {
    const s = t.seats[seat];
    if (t.phase === 'bid') {
      let score = DDZ_CORE.bidScore(s.hand);
      if (score <= t.bid.high) score = 0;
      return this.doBid(t, seat, score, now);
    }
    if (t.phase !== 'play') return;
    const last = t.lastPlay && t.lastPlay.seat !== seat ? DDZ_CORE.analyze(t.lastPlay.cards) : null;
    const partnerSeat = t.seats.findIndex((q, i) => i !== seat && q.role === 'farmer');
    const ctx = {
      last, lastSeat: t.lastPlay ? t.lastPlay.seat : -1, seat,
      landlordSeat: t.landlordSeat,
      leftCounts: t.seats.map(q => q.hand.length),
      partnerWinning: s.role === 'farmer' && t.lastPlay && t.lastPlay.seat === partnerSeat &&
        (t.seats[partnerSeat].hand.length <= 2 || (last && (last.type === 'bomb' || last.type === 'rocket'))),
    };
    const cards = DDZ_CORE.aiPlay(s.hand, ctx);
    if (cards && cards.length) this.doPlay(t, seat, cards, now);
    else if (last) this.doPass(t, seat, now);
    else { // 自由出牌 AI 必须出：兜底最小单张
      const c = s.hand[s.hand.length - 1];
      this.doPlay(t, seat, [c], now);
    }
  }

  // 按座位组装状态：myHand 只给本人；他人只有张数
  stateFor(t, seat) {
    return {
      t: 'game_state', id: t.id, game: 'doudizhu', phase: t.phase,
      base: t.base, mult: t.mult, bombs: t.bombs,
      players: t.seats.map(s => s ? {
        id: s.id, name: s.name, left: s.hand.length, role: s.role,
        ai: !!s.ai, online: !!s.online, beans: s.beans,
      } : null),
      myHand: seat >= 0 && t.seats[seat] ? t.seats[seat].hand.slice() : [],
      bottom: t.landlordSeat >= 0 ? t.bottom.slice() : null,
      bid: t.bid ? { turn: t.bid.turn, high: t.bid.high, highSeat: t.bid.highSeat } : null,
      turn: t.turn,
      lastPlay: t.lastPlay ? { seat: t.lastPlay.seat, cards: t.lastPlay.cards.slice() } : null,
      passes: t.passes,
      winnerSeat: t.winnerSeat, reason: t.reason,
      spring: t.spring, antiSpring: t.antiSpring, deltas: t.deltas,
      trust: seat >= 0 && t.seats[seat] ? !!t.seats[seat].trust : false,
      deadline: t.deadline || null,
      rematch: [...t.rematch],
    };
  }

  broadcast(t) {
    t.seats.forEach((s, i) => {
      if (!s || s.ai || !s.online) return;
      const q = this.players.get(s.id);
      if (q && !q.closed && !q.gone) this.send(q, this.stateFor(t, i));
    });
  }
}
