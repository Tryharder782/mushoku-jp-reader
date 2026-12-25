import { boundaries220, entries220, makeBoundaryFixer, ownArticles } from './scene-220.mjs';
import { boundaries218, entries218, ownArticles218 } from './scene-218.mjs';
import { boundaries219, entries219, ownArticles219 } from './scene-219.mjs';

// Corrections are applied after segmentation, before chapter statistics and study indexes.
const ownEntries = [
  ['pillow','だきまくら','подушка для обнимания','n','抱きまくら'],
  ['chest','きゅいらす','кираса, нагрудник','n','胸甲'],
  ['seat','りせき','временно покинуть своё место','vs','離席'],
  ['lean','ぜんけい','наклон вперёд','n','前傾'],
  ['star','ろくぼうせい','шестиконечная звезда','n','六芒星'],
  ['strict','きびしめ','довольно строгий','n','厳しめ'],
  ['social','りあじゅう','человек с насыщенной личной жизнью','n','リア充'],
  ['north','ほくしん','Северный бог (титул)','n','北神'],
  ['north-rank','ほくてい','Северный император (титул)','n','北帝'],
  ['water-rank','すいてい','Император воды (титул)','n','水帝'],
  ['niginigi','にぎにぎする','сжимать и разжимать пальцы','vs'],
  ['eleventh','だいじゅういち','одиннадцатый','num','第１１'],
  ['tremble','ブルる','дрожать от страха, трусить','v5'],
  ['grapple','くんずほぐれつ','то сцепляясь, то размыкая объятия','adv'],
  ['sentinel','センチネル','страж, часовой','n']
].map(([key,r,ru,pos,k])=>({id:'scene-'+key,k:k?[k]:[],r,ru:[ru],pos,reg:key==='niginigi'?'onomatopoeia':/^(north|water|chest)/.test(key)?'fantasy':
  ['tremble','social'].includes(key)?'colloquial':'daily'}));

// Names the author invented without ever giving a reading. Their articles have none either,
// so neither the reader nor a saved card can show the reading of an ordinary verb instead.
const unreadEntries = [
  ['scene-lure-sword','誘剣','«заманивающий меч» (название приёма)'],
  ['scene-doubt-sword','迷剣','«меч сомнений» (название приёма)']
].map(([id,k,ru])=>({id,k:[k],r:'',ru:[ru],pos:'n',reg:'fantasy'}));

// Only for direct links in the reviewed chapters, never for joining words elsewhere.
export const sceneEntries = [...ownEntries,...entries218,...entries219,...entries220,...unreadEntries];

const han = /\p{Script=Han}/u;
const byCompound = new Map(ownEntries.filter(e=>e.k.length).map(e=>[e.k[0],e]));

const numbers = new Map([
  ['１人','ひとり','один человек'], ['２人','ふたり','двое'],
  ['１回','いっかい','один раз'], ['３階','さんがい','третий этаж'],
  ['１０万','じゅうまん','сто тысяч'], ['１０代','じゅうだい','возраст от десяти до девятнадцати лет'],
  ['ヶ月','かげつ','месяцев (при указании длительности)']
].map(([s,r,ru])=>[s,{r,ru}]));

const birth = {
  '産めよ':['роди',['частица よ','повелительная форма']],
  '産める':['может родить',['потенциальная форма']],
  '産めね':['если не может родить',['отрицательное условие с ば','потенциальная форма']],
  '産めない':['не может родить',['отрицание','потенциальная форма']],
  '産めん':['можешь родить?',['разговорное сокращение 産めるの','потенциальная форма']],
  '産めて':['быть в состоянии родить',['форма на て','потенциальная форма']]
};

function context(t,prev,next,ep,p) {
  if (t.d==='1289070' && t.s==='今回' && t.r==='こんかい') return {ru:'на этот раз, в этот раз'};
  if (numbers.has(t.s)) return numbers.get(t.s);
  if (t.s==='家' && t.r==='か') {
    if (['ラトレイア','グレイラット','グリモル','伯爵','侯爵'].includes(prev))
      return {r:'け',d:'1191750',ru:'семья, род'};
    if (prev==='一度' || prev==='かい') return {r:'いえ',d:'1191730',ru:'дом'};
  }
  // Reviewed uses in mt-218…249 only. Keep the two non-literal contexts separate.
  if (t.d==='1498190' && (t.b || t.s)==='赴く' && ep>=218 && ep<=249) {
    if (ep===219 && p===1) return {ru:'отправляться (здесь — в командировку)'};
    if (ep===235 && p===156) return {ru:'куда влечёт любопытство'};
    if (['に','と'].includes(prev) || (ep===233 && p===387)) return {ru:'направляться, отправляться'};
  }
  if (t.s==='大幅' && ['短縮','に'].includes(next)) return {ru:'значительно, существенно'};
  if (t.s==='経験者') return {ru:'человек, который сам через это прошёл'};
  if (t.s==='にぎにぎしている' && prev==='を')
    return {d:'scene-niginigi',b:'にぎにぎする',rs:['〜ている','форма на て'],ru:'сжимает и разжимает пальцы'};
  if (Object.hasOwn(birth,t.s) && (t.s!=='産めん' || next==='の')) {
    const [ru,rs]=birth[t.s];
    return {d:'1588410',b:'産む',ru,rs};
  }
  if (t.s==='小人' && next==='族') return {r:'こびと',d:'2860036',ru:'представитель малорослого народа'};
  if (t.s==='主' && ep===233 && p===3) return {r:'ぬし',d:'1324960',ru:'хозяин додзё'};
  if (t.s==='よし' && t.d==='2607700') return {d:'2607690',ru:next==='よし'?'ну-ну, всё хорошо':'ладно'};
  // であれば is a condition. Alone, あれ would show the concessive ~であれ («каким бы ни был»).
  if (t.s==='あれ' && prev==='で' && next==='ば') return {d:'ov-115',b:'ある',rs:[],hint:'であれば · если; раз уж'};
  if (t.s==='メンツ') return {ru:prev==='の' && ep===237 && p===252?'участники группы':'репутация, престиж'};
  if (t.s==='我' && t.r==='わが') return {r:'われ',d:'1196670',ru:'я'};
  if (t.s==='新米' && next==='の') return {ru:'новичок'};
}

function joinForms(tokens) {
  for (let i=0;i<tokens.length-1;i++) {
    const [a,b,c]=tokens.slice(i,i+3);
    const join = (n,d,extras={})=>{
      const span=tokens.slice(i,i+n);
      if (span.some(t=>t.author || t.g || t.idm!=null)) return;
      tokens.splice(i,n,{s:span.map(t=>t.s).join(''),d,...extras});
    };
    if (a.author || a.g || a.idm!=null) continue;
    if (a.s==='目と' && !b.author && !b.g && b.idm==null) {
      const listing=b.s==='か';
      tokens.splice(i,listing?2:1,{s:'目',r:'め',d:'1604890',reviewSense:'глаза, взгляд'},
        listing?{s:'とか',d:'1008530'}:{s:'と',d:'1008490'});
      continue;
    }
    if (a.s==='床や' && b.s==='壁') {
      tokens.splice(i,1,{s:'床',r:'ゆか',d:'1349380',reviewSense:'пол'},{s:'や',d:'2028960'});
      continue;
    }
    const pair=a.s+b.s;
    const match=byCompound.get(pair) || byCompound.get(pair+(c?.s || ''));
    if (match && match.k[0]!=='第１１') {
      join(pair===match.k[0]?2:3,match.id,{r:match.r,reviewSense:match.ru[0]});
      continue;
    }
    if (pair==='来られた' && tokens[i-1]?.s==='連れて')
      join(2,'1547720',{b:'来る',r:'こられた',rs:['прошедшее время','пассив'],reviewSense:'привели, привезли'});
    if (pair==='歪んだ') join(2,'1585360',{b:'歪む',r:'ゆがんだ',rs:['прошедшее время'],reviewSense:'исказился'});
    if (pair==='叩きこんで') join(2,'1416090',{b:'叩きこむ',r:'たたきこんで',rs:['форма на て'],reviewSense:'упечь в тюрьму'});
    if (pair==='叩きのめして') join(2,'1416060',{b:'叩きのめす',r:'たたきのめして',rs:['форма на て'],reviewSense:'разгромить, избить'});
    if (pair==='抱き寄せた') join(2,'1597320',{b:'抱き寄せる',r:'だきよせた',rs:['прошедшее время'],reviewSense:'притянул к себе'});
    if (a.s==='〆' && b.s==='られた')
      join(2,'1436570',{r:'しめられた',b:'締める',rs:['прошедшее время','пассив'],reviewSense:'разговор завершился'});
    if (a.s==='第１' && b.s==='１' && c?.s==='王子')
      join(2,'scene-eleventh',{r:'だいじゅういち',reviewSense:'одиннадцатый'});
    if (a.s==='くんず' && b.s==='ほぐれつ') join(2,'scene-grapple');
    if (a.s==='だらし' && b.s==='ない') join(2,'1007500');
    if (a.s==='センチ' && b.s==='ネル') join(2,'scene-sentinel');
    if (a.s==='ブル' && b.s==='っ' && c?.s==='てる')
      join(3,'scene-tremble',{b:'ブルる',reviewSense:'трясусь от страха'});
    if (a.s==='ブル' && b.s==='って')
      join(2,'scene-tremble',{b:'ブルる',reviewSense:'струсить'});
  }
}

// Reviewed dictionary words that the tokenizer splits, longest match first.
function joinCompounds(tokens, compounds, misleading) {
  for (let i=0;i<tokens.length-1;i++) for (let n=Math.min(4,tokens.length-i);n>1;n--) {
    const span=tokens.slice(i,i+n), word=compounds.get(span.map(t=>t.s).join(''));
    if (!word || span.some(t=>t.p || t.author || t.idm!=null || (t.g && word.s!=='魔術師'))) continue;
    tokens.splice(i,n,{s:word.s,r:word.r,d:word.id,reviewSense:word.ru});
    if (word.tricky) misleading.push(...span);
    break;
  }
}

// An explicit phrase in one paragraph, e.g. 引き + 剥がそう. Fails if the text or segmentation changed.
function joinPhrase(tokens, {join,d,r,b,rs,ru}, where) {
  for (let i=0;i<tokens.length;i++) for (let n=2;n<=4 && i+n<=tokens.length;n++) {
    const span=tokens.slice(i,i+n);
    if (span.map(t=>t.s).join('')!==join || span.some(t=>t.p || t.author || t.g || t.idm!=null)) continue;
    tokens.splice(i,n,{s:join,d,...(r && {r}),...(b && {b}),...(rs && {rs}),reviewSense:ru});
    return;
  }
  throw Error('Stale phrase '+where+' '+join);
}

export function makeSceneReviewer(byId, reviews, compoundRows=[]) {
  const compounds = new Map(compoundRows.map(c=>[c.s,c]));
  for (const c of compoundRows) if (!byId.has(c.id)) throw Error('Unknown compound '+c.s);
  const superseded = [];
  const boundaries = makeBoundaryFixer(byId,{218:boundaries218,219:boundaries219,220:boundaries220},
    {...ownArticles,...ownArticles218,...ownArticles219});
  const pending = new Map();
  for (const row of reviews) {
    const key=row.ep+'/'+row.p;
    if (!pending.has(key)) pending.set(key,[]);
    pending.get(key).push(row);
  }
  return {
    superseded,
    apply(ep,p,tokens) {
      const key=ep+'/'+p;
      const before=tokens.filter(t=>!t.p && !t.uncertain && t.r && han.test(t.s)).map(t=>[t,t.r]);
      const updates=new Map();
      const phrases=[];
      for (const row of pending.get(key) || []) {
        if (row.join) { phrases.push(row); continue; }
        const matches=tokens.filter(t=>t.s===row.s);
        const tok=matches[(row.n ?? 1)-1];
        if (!tok || (matches.length!==1 && !row.n) || updates.has(tok) || tok.p || tok.author || tok.g)
          throw Error('Stale or ambiguous correction '+JSON.stringify(row));
        updates.set(tok,row);
      }
      pending.delete(key);
      for (const [i,t] of tokens.entries()) {
        if (t.p || t.author || t.g) continue;
        const row=updates.get(t) || context(t,tokens[i-1]?.s,tokens[i+1]?.s,ep,p);
        if (!row) continue;
        const {d,r,b,rs,ru,hint,unread}=row;
        if (unread && (!hint || r || b || rs || ru)) throw Error('An unread word takes only a hint '+JSON.stringify(row));
        // Part of a longer expression: shown while reading, never used as a test answer.
        if (hint) { t.hint=hint; delete t.reviewSense; }
        if (row.pause) superseded.push({chapterId:'mt-'+ep,p,word:t.s});
        if (d) t.d=d;
        if (r) { t.r=r; delete t.uncertain; }
        if (b!==undefined) { if (b) t.b=b; else delete t.b; }
        if (rs) { if (rs.length) t.rs=rs; else delete t.rs; }
        if (ru) t.reviewSense=ru;
        // The text does not settle the reading: keep the doubt instead of a guess. The app then shows
        // no reading, warns about it, and leaves the word out of quizzes and the reading index.
        if (unread) { for (const f of ['r','b','rs']) delete t[f]; t.uncertain=true; }
        // Without its own reading a kanji word would silently borrow the one from its article.
        else if (han.test(t.s) && !t.r) throw Error('No reading in correction '+key+' '+JSON.stringify(t));
        if (!byId.has(t.d) || (t.uncertain && !unread) || (r && !/^[ぁ-ゖー]+$/.test(r)))
          throw Error('Check correction '+key+' '+JSON.stringify(t));
      }
      const original = tokens.slice();
      for (const row of phrases) {
        if (!byId.has(row.d)) throw Error('Unknown phrase '+row.join);
        joinPhrase(tokens,row,key);
      }
      joinForms(tokens);
      // Pause automatic cards for fragments that no longer stand alone here.
      const pause = fragments => {
        for (const t of fragments) {
          if (!t.p && !tokens.some(x=>x.s===t.s))
            superseded.push({chapterId:'mt-'+ep,p,word:t.s});
        }
      };
      if (original.some((t,i)=>tokens[i]!==t)) pause(original);
      // 冒険 in 冒険者 is still worth knowing; 藪 in 藪蛇 is not what the text says.
      const misleading=[];
      joinCompounds(tokens,compounds,misleading);
      pause(misleading);
      // Last, so review rows bound to the original tokens still find them.
      for (const word of boundaries.apply(ep,p,tokens)) superseded.push({chapterId:'mt-'+ep,p,word});
      // Kana inside an expression and words without a known reading have no answer of their own,
      // so automatic cards saved here before the correction stop as well.
      const open = t => t.hint && (t.uncertain || !han.test(t.s));
      for (const word of new Set(tokens.filter(open).map(t=>t.s)))
        if (tokens.every(t=>t.s!==word || open(t)) && !superseded.some(o=>o.chapterId==='mt-'+ep && o.p===p && o.word===word))
          superseded.push({chapterId:'mt-'+ep,p,word});
      // Kanji inside an expression marked by hand: the app cannot recognise it by the sentence alone.
      // Automatic cards saved here earlier keep their reading and stop asking the literal meaning.
      const part = t => t.hint && !t.uncertain && han.test(t.s);
      for (const word of new Set(tokens.filter(part).map(t=>t.s))) {
        if (!tokens.every(t=>t.s!==word || part(t))) continue;
        // A pause set by hand before such words kept their reading, like 後ろ髪, becomes the same mark.
        const paused = superseded.find(o=>o.chapterId==='mt-'+ep && o.p===p && o.word===word);
        if (paused) paused.phrase = true;
        else superseded.push({chapterId:'mt-'+ep,p,word,phrase:true});
      }
      // A kanji word inside an expression still asks its reading, so the word itself is not paused. When that
      // reading was corrected here (床 ゆか → とこ), only what was saved with the previous one has to change.
      // Words with a confirmed meaning are repaired from the reviewed records instead. A part of a joined
      // word, like 者 in 冒険者, was read correctly and is a different token.
      for (const [tok,reading] of before) {
        if (tok.r===reading || tok.reviewSense || tok.uncertain || !tokens.includes(tok)) continue;
        const word=tok.s, now=[...new Set(tokens.filter(t=>t.s===word).map(t=>t.r))];
        if (now.includes(reading)) continue;
        if (now.length!==1 || !now[0]) throw Error('Several readings replace one '+key+' '+word);
        if (!superseded.some(o=>o.chapterId==='mt-'+ep && o.p===p && o.word===word && o.reading===reading))
          superseded.push({chapterId:'mt-'+ep,p,word,reading,now:now[0],text:tokens.map(t=>t.s).join('')});
      }
    },
    finish() {
      if (pending.size) throw Error('Unmatched scene reviews '+[...pending.keys()]);
      boundaries.finish();
    }
  };
}
