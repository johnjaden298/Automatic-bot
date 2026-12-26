// Signal engine (CRT reversal, trend, 200-candle study)
const parse=a=>a.map(c=>({t:+(c.open_time||c.epoch),o:+c.open,h:+c.high,l:+c.low,c:+c.close}));
function agg(a,g){if(g!=604800)return a;const r=[];for(const c of a){const t=Math.floor((c.t-345600)/g)*g+345600,p=r[r.length-1];
 if(p&&p.t==t){p.h=Math.max(p.h,c.h);p.l=Math.min(p.l,c.l);p.c=c.c}else r.push({...c,t})}return r}
const last=a=>a[a.length-1],max=a=>Math.max(...a),min=a=>Math.min(...a),avg=a=>a.reduce((x,y)=>x+y,0)/a.length;
const ema=(a,n)=>{let p=a[0];return a.map(v=>p+=(v-p)*2/(n+1))};
function rsi(c,i){let g=0,l=0;for(let k=i-13;k<=i;k++){const d=c[k]-c[k-1];d>0?g+=d:l-=d}return l?100-100/(1+g/l):g?100:50}
const atr=(a,i)=>avg(a.slice(i-13,i+1).map((x,k)=>{const p=a[i-14+k].c;return Math.max(x.h-x.l,Math.abs(x.h-p),Math.abs(x.l-p))}));
function levels(dir,sl,price,why,conf,type){const risk=Math.abs(price-sl);return{dir,type,conf,why,entry:price,sl,tp:[1,2,3].map(r=>price+(dir=="BUY"?r:-r)*risk)}}
// Entry engine: reads ONLY the latest ~20 closed candles.
function reversal(a){const i=a.length-1,x=a[i],r=a[i-1],t=atr(a,i),c=a.map(v=>v.c),w=a.slice(i-20,i-1);let best;
 for(const d of [1,-1]){const up=d>0,why=[];let s=0;const add=(n,m)=>{s+=n;why.push(m)};
  const crt=r.h-r.l>=.8*t&&(up?x.l<r.l&&x.c>r.l&&x.c<r.h:x.h>r.h&&x.c<r.h&&x.c>r.l);
  const crt3=!crt&&(()=>{const q=a[i-2],m=r;return up?m.l<q.l&&m.c>q.l&&x.c>m.h:m.h>q.h&&m.c<q.h&&x.c<m.l})();
  if(crt)add(35,"CRT: the "+(up?"low":"high")+" of the range candle was swept and price closed back inside");
  if(crt3)add(40,"CRT: sweep followed by a confirmation close");
  const body=(x.c-x.o)*d/t;if(body>=.5)add(20,"Momentum candle ("+body.toFixed(1)+"× ATR body)");
  const now=rsi(c,i),was=[1,2,3,4].map(k=>rsi(c,i-k));
  if(up?min(was)<35&&now>was[0]:max(was)>65&&now<was[0])add(20,"RSI turning from "+(up?"oversold":"overbought"));
  const ext=up?min(w.map(v=>v.l)):max(w.map(v=>v.h)),tip=up?Math.min(x.l,r.l):Math.max(x.h,r.h);
  if((ext-tip)*d>=-.25*t)add(15,"At the 20-candle "+(up?"low":"high"));
  const wick=up?Math.min(x.o,x.c)-x.l:x.h-Math.max(x.o,x.c);if(wick>.5*(x.h-x.l))add(10,"Rejection wick");
  if(!best||s>best.s)best={s,d,why,body,crt:crt||crt3,tip}}
 const {s,d,why,body,crt,tip}=best,dir=d>0?"BUY":"SELL",conf=Math.min(s,95);
 let set=null;if(conf>=75&&crt&&body>=.3){const pull=body>=1?.3:.5,entry=x.c-(x.c-x.o)*pull;set=levels(dir,tip-d*.2*t,entry,why,conf,"REVERSAL")}
 return{dir,conf,why,set}}
function trend(a){const i=a.length-1,c=a.map(v=>v.c),p=c[i],e20=last(ema(c,20)),e50=last(ema(c,50)),e200=last(ema(c,200)),t=atr(a,i),st=a.slice(-200),H=[],L=[];
 for(let k=3;k<st.length-3;k++){const w=st.slice(k-3,k+4);if(st[k].h==max(w.map(v=>v.h)))H.push(st[k].h);if(st[k].l==min(w.map(v=>v.l)))L.push(st[k].l)}
 let score=0;const why=[],add=(n,m)=>{score+=n;why.push(m)};
 if(p>e20&&e20>e50)add(2,"Price > EMA20 > EMA50");else if(p<e20&&e20<e50)add(-2,"Price < EMA20 < EMA50");else why.push("EMAs mixed");
 why.push("Study only: price is "+(p>e200?"above":"below")+" EMA200");
 const h=H.slice(-3),l=L.slice(-3),structure=h.length<2||l.length<2?"Ranging":last(h)>h[0]&&last(l)>l[0]?"Bullish":last(h)<h[0]&&last(l)<l[0]?"Bearish":"Ranging";
 if(structure!="Ranging")add(structure=="Bullish"?2:-2,structure+" swing structure");
 const r=rsi(c,i);if(r>=70||(r<=45&&r>30))add(-1,"RSI "+r.toFixed(1));else if(r<=30||r>=55)add(1,"RSI "+r.toFixed(1));
 const near=(list,q)=>[...list].sort((x,y)=>Math.abs(x-q)-Math.abs(y-q)),cluster=v=>v.sort((x,y)=>x-y).filter((x,k,s)=>!k||(x-s[k-1])/x>.0012);
 const sup=near(cluster([...L]).filter(v=>v<p),p).slice(0,3),res=near(cluster([...H]).filter(v=>v>p),p).slice(0,3);
 if(sup[0]&&(p-sup[0])/p<=.0025)add(1,"On support");if(res[0]&&(res[0]-p)/p<=.0025)add(-1,"On resistance");
 let bo,so,bf,sf;for(let k=st.length-2;k>5;k--){const x=st[k],q=st[k-1],m=x.c-x.o;if(!bo&&m>1.4*t&&q.o>q.c)bo=q;if(!so&&m<-1.4*t&&q.c>q.o)so=q}
 for(let k=st.length-1;k>1;k--){if(!bf&&st[k].l>st[k-2].h)bf=[st[k-2].h,st[k].l];if(!sf&&st[k].h<st[k-2].l)sf=[st[k].h,st[k-2].l]}
 if(bo&&p>=bo.l&&p<=bo.h*1.002)add(1,"In bullish order block");if(so&&p>=so.l*.998&&p<=so.h)add(-1,"In bearish order block");
 if(bf&&p>=bf[0]&&p<=bf[1])add(1,"Filling bullish FVG");if(sf&&p>=sf[0]&&p<=sf[1])add(-1,"Filling bearish FVG");
 const eq=v=>v.some((x,k)=>v.some((y,j)=>j!=k&&Math.abs(x-y)/x<=.0008&&Math.abs(x-p)/p<=.003));
 if(eq(L))why.push("Equal lows nearby (liquidity)");if(eq(H))why.push("Equal highs nearby (liquidity)");
 const conf=score?Math.min(92,50+Math.abs(score)*6):50;let set=null;
 if(Math.abs(score)>=5){const up=score>0,rc=a.slice(-10),sl=up?Math.min(p-1.2*t,min(rc.map(v=>v.l))):Math.max(p+1.2*t,max(rc.map(v=>v.h)));set=levels(up?"BUY":"SELL",sl,p,why,conf,"TREND")}
 return{score,why,structure,sup,res,conf,set,atr:t,rsi:r}}
// Replays the reversal rules over the study window: did TP1 or SL come first?
function study(a){let w=0,n=0;for(let i=a.length-200;i<a.length-1;i++){if(i<30)continue;const s=reversal(a.slice(i-29,i+1)).set;if(!s)continue;const up=s.dir=="BUY";let filled=false;
 for(let k=i+1;k<a.length;k++){const x=a[k];if(!filled){if(k>i+3)break;if(up?x.l>s.entry:x.h<s.entry)continue;filled=true}
  if(up?x.l<=s.sl:x.h>=s.sl){n++;break}if(k>i&&(up?x.h>=s.tp[0]:x.l<=s.tp[0])){w++;n++;break}}}return n?`${w}/${n} reached TP1 before SL (${Math.round(w/n*100)}%)`:"no completed setups"}
const RIPPLE=["unemployment","rate","fomc","non-farm","employment","cpi","inflation","gdp","pmi","retail sales","trade balance","confidence","housing","ism"];
// Candle range theory: the last candle sweeps one side of the previous range and closes back inside.
function crt(a){const x=a[a.length-1],r=a[a.length-2],inside=x.c>r.l&&x.c<r.h;if(!inside||(x.l<r.l)==(x.h>r.h))return null;
 const up=x.l<r.l;return levels(up?"BUY":"SELL",up?x.l:x.h,x.c,["CRT: the "+(up?"low":"high")+" of the previous range was swept"],75,"CRT")}
if(typeof module!="undefined")module.exports={parse,agg,crt,reversal,trend};
