// «Чем отличается?»: when it must stay silent, whom it may call familiar, and what it shows.
// Real places are found by the phrase, so joining or splitting other tokens does not move them.
// Run after npm run build: node scripts/verify-contrast-safety.mjs
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const DATA=path.join(ROOT,'dist/data');
globalThis.fetch=async url=>new Response(fs.readFileSync(path.join(DATA,String(url).replace(/^\.\/data\//,''))));
const {DictionaryStore}=await import('../app/js/dict.js');
const {readingContrasts,readingHelp,lookupPosition,reviewedReading}=await import('../app/js/context-helper.js');
const {makeStudyEvent}=await import('../app/js/practice.js');

const store=new DictionaryStore();
await store.init();
const json=f=>JSON.parse(fs.readFileSync(path.join(DATA,f),'utf8'));
const chapters=new Map(json('manifest.json').chapters.map(c=>[c.id,json('chapters/'+c.id+'.json').paragraphs]));
const han=/\p{Script=Han}/u;
const helpFor=(pos,options={})=>readingHelp(pos,{},options);
const lemma=key=>key.split('|')[1];

// The phrase carries "|" right before the word: 恩に|着ます.
const find=(id,p,phrase)=>{
  const para=chapters.get(id)[p], text=para.t.map(t=>t.s).join(''), plain=phrase.replace('|','');
  const from=text.indexOf(plain), where=id+' ¶'+p+' '+phrase;
  assert(from>=0 && text.indexOf(plain,from+1)<0,'Phrase is missing or repeated: '+where);
  let at=0;
  const t=para.t.findIndex(tok=>{ const here=at===from+phrase.indexOf('|'); at+=tok.s.length; return here; });
  assert(t>=0,'No word starts there: '+where);
  const tok=para.t[t], entry=tok.d ? store.getEntry(tok.d) : null;
  return {para,t,tok,entry,where,pos:lookupPosition(id,p,t,para,entry)};
};

// 1. Set phrases, other senses and typos stay silent. The plain use of the same word does not.
{
  const silent=`218 119 命令を|聞か, 218 304 手に|入れる, 219 138 言うことをなんでも|聞いて, 219 190 そう|聞こえて, 221 39 強そうには|見えない,
    221 222 心機一転という|奴, 221 311 |言い倦ねる, 221 352 立派と|言わずして, 222 178 3000以上と|見て, 222 190 |言っても、別に, 222 266 |用の大型, 222 283 には、|言い知れぬ,
    223 22 戦力が知られてるってのは|面白くない, 223 266 ここまで|着て, 225 226 快く|思って, 225 338 すぐに|見ぬいた, 225 503 恩に|着ます,
    226 85 外側からは|入れない, 226 100 |間違いなさそう, 226 242 勝手|知ったる, 227 128 |見たところ, 227 320 下手に|出つつ, 227 387 そう|行って, 227 492 ロキシーは|見るから,
    228 125 終わらない、と|言い聞か, 229 25 言う事を素直に|聞き, 229 42 期待に|答え, 229 193 いいに|決まって, 230 52 力とか|入れる, 230 324 預かり|知らぬ, 231 422 助け舟を|出す,
    232 35 浮いて|見えて, 234 32 手綱もうまく|握って, 234 325 |言い争い, 235 69 掛かると|見て, 235 139 面倒をよく|見て, 236 106 面倒を|見させ, 237 79 装備が|入り混じ,
    238 103 |申し遅れ, 238 261 面倒を|見ます, 238 395 です」と|言い放, 239 205 しかいないに|決まって, 240 376 神聖区には|入れない, 241 236 近所迷惑など|知った, 241 424 探りを|入れる,
    242 39 ラトレイア家も|面白く思わない, 242 183 あからさまに|出待ち, 242 221 高いと|見て, 243 203 聞く耳なんて|持って, 243 349 対抗策があったと|見る, 245 6 力量は|掴んで, 245 32 命を|握ら, 245 507 |知らず、拳,
    246 98 どこに|出しても, 246 188 クレアの|思うように, 246 288 面倒もしっかり|見る, 246 533 水に流す|変わりに, 247 43 お|帰りなさい, 247 178 夢を|見ます, 247 193 顔を|会わせ, 247 337 夢を|見て,
    248 274 優秀な人材と|見られ`;
  const plain=`218 195 自由な|奴, 218 340 ヒトガミには|見えない, 219 115 チラッと|見た, 219 161 俺に|抱かれた, 221 5 姿も|見えない, 224 143 拳を|握る, 224 168 そこで|見て, 226 305 暗くてよく|見えない,
    228 68 知っている事を|聞いて, 228 281 喜び勇んで|見せに, 230 281 話すことを、よく|聞いて, 232 137 どれだけついてるかは|知らない, 234 41 必要もないかと|思う, 234 248 笑顔を|見せた, 234 350 喜び勇んで|行ったら,
    235 90 性欲は、|抑え, 235 170 その胸で|抱かれて, 236 113 ぽかんと|見て, 237 189 戻ったって、|面白くも, 238 212 身内として|来て, 239 63 よく|知らない男, 239 289 「ほら、|見て, 239 289 見て|見て、まるで, 239 529 こちらには|見えて, 239 551 目をじっと|見て,
    243 208 はやる心を|抑えて, 243 288 せいか、よく|見えた, 243 386 詠唱は|始めて, 247 45 事情を|聞いて, 247 334 正気に|戻す, 249 151 まったく|見えない`;
  const places=list=>list.split(',').map(x=>{ const [,ch,p,phrase]=x.trim().match(/^(\d+) (\d+) (.+)$/); return find('mt-'+ch,+p,phrase); });
  const known=new Set(readingContrasts.flatMap(([,rows])=>rows.map(r=>r[0])));
  for (const {pos,where} of places(silent)) {
    assert(known.has(pos.wordKey),'Not in the catalogue, nothing is tested: '+where+' '+pos.wordKey);
    assert(!helpFor(pos)?.compare,'Misleading comparison: '+where);
  }
  let shown=0;
  for (const {pos,where} of places(plain)) if (known.has(pos.wordKey)) { shown++; assert(helpFor(pos)?.compare,'Correct use is hidden: '+where); }
  assert(shown>=30,'Plain uses left the catalogue: '+shown);
  console.log('✓ silent places:',places(silent).length,'plain places:',shown);
}

// 2. 抑える: every use of the book. Feelings and plain "restrain" are compared, holding a person or clothes is not.
{
  const shown=[];
  let uses=0;
  for (const [id,paras] of chapters) paras.forEach((para,p)=>para.t.forEach((tok,t)=>{
    if (tok.d!=='2836285') return;
    const pos=lookupPosition(id,p,t,para,store.getEntry(tok.d));
    if (!pos.wordKey) return;
    uses++;
    if (helpFor(pos)?.compare) shown.push(id.slice(3)+' '+p);
  }));
  assert(uses>=18,'抑える uses: '+uses);
  assert.deepEqual(shown,['224 230','224 230','229 181','235 90','243 208']);
}

// 3. The rule judges the word that was opened, not another copy of it in the clip.
{
  const text='雨だと思うが、行こうと思う', key='1589350|思う|おもう';
  const at=clipAt=>!!helpFor({chapterId:'mt-218',wordKey:key,word:'思う',localExample:text,localSense:'',...(clipAt!==undefined && {clipAt})})?.compare;
  assert(at(text.indexOf('思う')),'The opinion is a plain use');
  assert(!at(text.lastIndexOf('思う')),'The intention is not');
  for (const lost of [undefined,-1,1,99,null,'3',NaN]) assert(!at(lost),'Without the exact place one doubtful spot is enough: '+lost);
  const two=find('mt-234',41,'祝おうと|思う');
  assert(!helpFor(two.pos)?.compare,two.where);

  let checked=0, repeated=0, phrases=0;
  for (const [id,paras] of chapters) paras.forEach((para,p)=>para.t.forEach((tok,t)=>{
    if (tok.p || !han.test(tok.s)) return;
    const pos=lookupPosition(id,p,t,para,tok.d ? store.getEntry(tok.d) : null);
    if (!pos.localExample) return assert(!('clipAt' in pos) && !('phrase' in pos));
    checked++;
    assert(pos.localExample.startsWith(tok.s,pos.clipAt),id+' '+p+' '+tok.s);
    if (pos.localExample.indexOf(tok.s)!==pos.clipAt) repeated++;
    // 路頭に困る, 空気を読む: the hint already explains the whole phrase.
    if (!tok.hint) return;
    phrases++;
    assert(!helpFor(pos)?.compare,'Compared inside a set phrase: '+id+' '+p+' '+tok.hint);
    assert(helpFor(pos,{counts:{total:99}})?.advice,'Other help stays');
  }));
  assert(checked>30000 && repeated>0 && phrases>0);
  console.log('✓ exact places:',checked,'not the first copy:',repeated,'inside set phrases:',phrases);
}

// 4. The new fields only steer the screen. Journal records are the same as without them.
{
  const {pos}=find('mt-243',208,'はやる心を|抑えて'), {clipAt,phrase,...old}=pos;
  assert(Number.isInteger(clipAt));
  for (const kind of ['lookup','probe_reveal'])
    assert.deepEqual(makeStudyEvent({...pos,phrase:true,kind},1),makeStudyEvent({...old,kind},1));
  // Imported books keep neither the sentence nor the place.
  const {para,t,entry}=find('mt-243',208,'はやる心を|抑えて');
  const own=lookupPosition('imported-1',208,t,para,entry);
  assert(!('localExample' in own) && !('clipAt' in own) && !helpFor(own)?.compare);
}

// 5. «Ты отметил «Знаю»» needs the same article, writing and reading, and no form still being learned.
{
  const card=(surface,reading,status='known',more={})=>({status,surface,reading,...more});
  const row=(id,surface,reading,status,more)=>['form:'+JSON.stringify([id,surface,reading]),card(surface,reading,status,more)];
  const group=key=>readingContrasts.find(([,rows])=>rows.some(([k])=>k===key))[1];
  // Ask from a neighbour in the same group.
  const familiar=(key,entries)=>{
    const other=group(key).find(([k])=>k!==key)[0], word=lemma(other);
    const help=helpFor({chapterId:'mt-218',wordKey:other,word,localExample:word,localSense:'',clipAt:0},{words:new Map(entries)});
    assert(help?.compare,'No comparison for '+other);
    return help.familiar;
  };
  const kuru='1547720|来る|くる', K='1547720', kangaeru='1281020|考える|かんがえる', C='1281020';
  assert.equal(familiar(kuru,[[K,card('来る','くる')]]),'来る');
  for (const [s,r] of [['来て','きて'],['来ない','こない'],['来ます','きます'],['来られた','こられた'],['来れば','くれば']])
    assert.equal(familiar(kuru,[[K,card(s,r)]]),'来る',s);
  for (const [why,key,entries] of [
    ['来る known, 来て still learned',kuru,[[K,card('来る','くる')],row(K,'来て','きて','learning')]],
    ['the order of cards does not matter',kuru,[row(K,'来ない','こない','learning'),[K,card('来る','くる')]]],
    ['来る with a foreign reading',kuru,[[K,card('来る','きたる')]]],
    ['来 alone',kuru,[[K,card('来','く')]]],
    ['kana 来る',kuru,[[K,card('くる','くる')]]],
    ['来た of another article',kuru,[['ov-57',card('来た','きた')]]],
    ['withdrawn card',kangaeru,[[C,card('考える','かんがえる','known',{superseded:true})]]],
    ['withdrawn form',kangaeru,[row(C,'考えて','かんがえて','known',{superseded:true})]],
    ['kana form still learned',kangaeru,[[C,card('考える','かんがえる')],row(C,'かんがえて','かんがえて','learning')]],
    ['no reading',kangaeru,[[C,card('考える','')]]],
    ['empty card',kangaeru,[[C,undefined]]],
    ['まぬかれる is another reading','1584670|免れる|まぬがれる',[['1584670',card('免れない','まぬかれない')]]]
  ]) assert(!familiar(key,entries),why);
  assert.equal(familiar(kangaeru,[[C,card('考える','かんがえる')],row(C,'考え','かんがえ','learning',{superseded:true})]),'考える','A withdrawn card does not block either');
  assert.equal(familiar(kangaeru,[[C,card('考えた','かんがえた')]]),'考える');
}

// 6. What the card shows.
{
  const app=fs.readFileSync(path.join(ROOT,'app/js/app.js'),'utf8');
  const source=app.match(/function readingHelpHtml\(help,pos\) \{[\s\S]*?\n\}/)?.[0];
  assert(source,'readingHelpHtml not found');
  const esc=s=>String(s ?? '').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
  const render=new Function('esc',source+'; return readingHelpHtml;')(esc);
  const pos={chapterId:'mt-219',wordKey:'1223620|貴様|きさま',word:'貴様',localExample:'貴様、何者だ',localSense:'',clipAt:0};
  const html=render(helpFor(pos),pos);
  assert(html.includes('<b lang="ja">あなた</b>') && !html.includes('あなた【'),html);
  assert(html.includes('<b lang="ja" class="help-target">貴様【きさま】</b>') && html.includes('お前【おまえ】'),html);
  const previous=(word,reading)=>render({previous:{word,reading,localExample:'x'}},pos);
  assert(previous('赴き','おもむき').includes('赴き【おもむき】'));
  for (const reading of ['あなた','',undefined]) assert(!previous('あなた',reading).includes('【'));
  // No row of the catalogue may print the reading twice.
  for (const [label,rows] of readingContrasts) for (const [key] of rows) {
    const [,word,reading]=key.split('|');
    const own={...pos,wordKey:key,word,localExample:word};
    assert(!render({compare:[label,rows]},own).includes(reading===word ? word+'【' : '【】'),key);
  }
}

// 7. A word whose reading the text does not settle (誘 of 『誘剣』) is no place to compare or to learn its verb.
// Its data are checked in verify-scene-safety.mjs, here only that no «Знаю» without a reading reaches 誘う.
{
  let open=0;
  for (const [id,paras] of chapters) paras.forEach((para,p)=>para.t.forEach((tok,t)=>{
    if (tok.p || tok.r || !tok.hint || !han.test(tok.s)) return;
    open++;
    assert(!tok.b,'Guessed headword: '+id+' '+p+' '+tok.s+' → '+tok.b);
    const pos=lookupPosition(id,p,t,para,tok.d ? store.getEntry(tok.d) : null);
    assert(!pos.wordKey && !pos.reading && !helpFor(pos,{counts:{total:99}}),id+' '+p+' '+tok.s);
  }));
  console.log('✓ words with an open reading:',open);
}

// 8. 奴 about a person is not «штука». Only 「…という奴だ」 names a thing.
{
  assert.deepEqual(reviewedReading('奴','頑固だし、嫌な','だが、頭は悪そうじゃ'),['やつ','тип, парень; он']);
  assert.match(reviewedReading('奴','心機一転という','だろう。')[1],/штука/);
  assert.doesNotMatch(reviewedReading('奴','ギースという','を探している')[1],/штука/);
  for (const [id,paras] of chapters) paras.forEach((para,p)=>para.t.forEach((tok,t)=>{
    if (tok.s!=='奴' || !tok.reviewSense) return;
    const left=para.t.slice(0,t).map(x=>x.s).join('');
    if (!/(?:という|っていう)$/.test(left)) assert.doesNotMatch(tok.reviewSense,/штука/,'Rebuild dist: '+id+' '+p+' '+tok.reviewSense);
  }));
}
// 9. Groups added for mt-218 and mt-219. Each word is checked in its own sentence of these chapters,
// so a group never stands here for one frequent word alone. Other senses in later chapters stay silent.
{
  const added={
    'Ловушка и замысел':'218 328 |罠だな, 218 336 |餌と言い換えて, 218 424 ヒトガミの|企みを, 218 312 ヒトガミの|思惑と',
    'Изгнание и бегство':'218 170 |追放にも関わらず, 218 151 母は|国外追放された, 218 138 アスラ王国に|亡命って, 218 27 国を|脱出する',
    'Проблема и вопрос':'218 56 |問題は、ザノバ, 219 73 何の|問題もない, 218 44 部分には|疑問が残る',
    'Служба':'218 190 パックスに|従うのだ, 218 126 パックスの下で|働きたい',
    'Убийство':'218 23 王族も|皆殺し, 218 22 前国王を|殺害, 219 134 魔術で|殺人や強盗',
    'Огромный':'219 332 |大型の魔導鎧, 219 334 |巨大ロボ, 218 98 |莫大な人気, 219 15 以内に|大幅短縮',
    'До сих пор':'219 165 |今までこんな事, 218 322 |従来の歴史, 219 22 |相変わらずノルン',
    'Содержание и подробности':'218 32 って|内容だ, 218 20 クーデターの|詳細だ, 219 1 際には|詳しく言わない, 218 117 そんな|旨の文章',
    'Смута':'218 158 元で、|内乱が発生, 218 75 祖父が|権力争いに負けた',
    'Отмена':'218 116 前王の命令は|撤回, 218 35 前王の命令の|解除, 218 301 王政を|廃止, 219 270 火を|無効化',
    'Письмо':'218 15 その|手紙は, 218 115 確かに、|書状には',
    'Настроение':'219 399 ペルギウスは|上機嫌に, 219 405 次第に|不機嫌そうな',
    'В основном':'218 27 大臣や将軍の|大半を, 219 280 ぶん殴ると|大抵の相手, 219 478 |基本的に通行',
    'Меньше':'218 28 人口の|減少に伴い, 218 28 全体の兵力が|低下',
    'Недавно':'218 15 手紙は|先ほど渡された, 219 112 確かに|この前',
    'Замок и двор':'219 459 この|城に魔族を, 219 225 空中|城塞には, 219 307 |宮廷魔術師になんて'
  };
  const places=list=>list.split(',').map(x=>x.trim().match(/^(\d+) (\d+) (.+)$/)).map(([,ch,p,phrase])=>find('mt-'+ch,+p,phrase));
  for (const [label,list] of Object.entries(added)) {
    const words=new Set();
    for (const {pos,where} of places(list)) {
      const [shown,rows]=helpFor(pos)?.compare || [];
      assert.equal(shown,label,where);
      assert(rows.some(([k])=>k===pos.wordKey),where);
      words.add(pos.wordKey);
    }
    assert(words.size>=2,label+': nothing to compare in these chapters');
  }
  const known=new Set(readingContrasts.flatMap(([,rows])=>rows.map(r=>r[0])));
  const silent=`218 78 |大体、敵が, 220 246 それは……|大体ルディ, 234 190 |大体、お祝い, 222 14 あまり頭が|働かない, 239 183 有効に|働くだろう,
    238 437 そういや、腹|減った, 239 254 少し腹が|減った, 240 213 お腹も|減って, 221 129 こんな所で使い|減らして`;
  const plain='223 143 この数日で|大体済んで, 239 208 こっちの世界でも|大体そう, 233 11 剣術指南役として|働きつつ, 236 150 メンバーが|減って, 226 149 圧縮して量を|減らして';
  for (const {pos,where} of places(silent)) assert(known.has(pos.wordKey) && !helpFor(pos)?.compare,'Misleading comparison: '+where);
  for (const {pos,where} of places(plain)) assert(helpFor(pos)?.compare,'Correct use is hidden: '+where);
  // 質問 also stands in an older group, and that one stays first.
  assert.equal(readingContrasts.find(([,rows])=>rows.some(([k])=>k==='1320760|質問|しつもん'))[0],'Вопрос');
  console.log('✓ groups added for mt-218 and mt-219:',Object.keys(added).length);
}
console.log('✓ contrast safety OK');
