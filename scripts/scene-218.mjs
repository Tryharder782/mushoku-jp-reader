// Word boundaries and wrong dictionary articles in mt-218, in the same row format as scene-220.mjs.
// was: current tokens. now: corrected tokens, a plain string keeps the existing one.
// from: previous article of the corrected token when the boundaries stay the same.

// Missing from dict-core. The id is JMdict's own, so a later import keeps the same card.
export const entries218 = [
  ['2036550','偉そう/えらそう','えらそう','adj-na','daily','важный, надменный (о виде и тоне)']
].map(([id,k,r,pos,reg,...ru])=>({id,k:k.split('/').filter(w=>w!==r),r,ru,pos,reg}));

// Articles of this project are numbered by order, so a shifted number must stop the build.
export const ownArticles218 = { 'ov-57':'きた vk', 'ov-75':'そこ pn' };

const nowToo = p => ({p,was:'今|すぐ',now:[{s:'今すぐ',r:'いますぐ',d:'2026850',ru:'сейчас же, немедленно'}]});
const there = p => ({p,was:'そこで',now:[{s:'そこ',d:'ov-75',ru:'там'},{s:'で',d:'2028980'}]});
const plot = p => ({p,was:'企み',from:'1218140',now:[{s:'企み',r:'たくらみ',d:'1218130',ru:'замысел, козни'}]});

export const boundaries218 = [
  // Split or merged words
  nowToo(116), nowToo(183),
  {p:224,was:'偉|そう',now:[{s:'偉そう',r:'えらそう',d:'2036550',ru:'важный, надменный'}]},
  {p:243,was:'心地|良くない',now:[{s:'心地良くない',r:'ここちよくない',d:'1360830',b:'心地良い',rs:['отрицание прилаг.'],ru:'приятный'}]},
  {p:284,was:'割り|と',now:[{s:'割りと',r:'わりと',d:'1983690',ru:'довольно, вполне'}]},
  {p:360,was:'だ|の',now:[{s:'だの',d:'1632100'}]},
  there(370), there(397),
  {p:421,was:'と|か',now:[{s:'とか',d:'1008530'}]},
  {p:454,was:'付いて|行って',now:[{s:'付いて行って',r:'ついていって',d:'1495740',b:'付く',rs:['форма на -て (исключ. いく)','удаление/развитие (~ていく)','форма на -て'],ru:'пойти вместе, сопровождать'}]},

  // Same boundary, another word
  {p:46,was:'ついている',from:'1894260',now:[{s:'ついている',d:'1495740',b:'つく',rs:['продолженное действие (~ている)','форма на -て'],hint:'バックにつく · стоять за спиной, поддерживать'}]},
  plot(50), plot(424),
  {p:116,was:'来い',from:'2742070',now:[{s:'来い',r:'こい',d:'1547720',b:'来る',rs:['повелительная форма'],ru:'прийти, вернуться (приказ)'}]},
  {p:183,was:'いけない',from:'1631370',now:[{s:'いけない',d:'1000730',hint:'〜なければいけない · должен, необходимо'}]},
  {p:196,was:'くびれ',from:'2004120',now:[{s:'くびれ',d:'2004110',ru:'изгиб талии'}]},
  {p:213,was:'なんて',from:'2089060',now:[{s:'なんて',d:'1188370',hint:'なんて言ったらいいのか · как тут сказать'}]},
  {p:234,was:'来た',from:'ov-57',now:[{s:'来た',r:'きた',d:'1547720',b:'来る',rs:['прошедшее (来る)'],ru:'приехать, прийти'}]},
  {p:247,was:'いけない',from:'1631370',now:[{s:'いけない',d:'1000730',ru:'нельзя, не следует'}]},
  {p:323,was:'により',from:'1314640',now:[{s:'により',d:'1009660',b:'による',ru:'из-за, вследствие'}]},
  {p:381,was:'つく',from:'1422970',now:[{s:'つく',d:'1495740',ru:'встать на чью-то сторону'}]},
  {p:460,was:'ついていく',from:'1422970',now:[{s:'ついていく',d:'1495740',b:'つく',rs:['удаление/развитие (~ていく)','форма на -て'],ru:'поехать вместе, сопровождать'}]}
];
