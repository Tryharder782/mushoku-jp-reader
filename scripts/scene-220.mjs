// Word boundaries and wrong dictionary articles in mt-220.
// Runs last: review-220.json is matched against the original tokens, and this layer then replaces
// the fragments. Meanings already chosen there win wherever the token itself survives.
import { hasKanji } from '../app/js/jp-analyzer.js';

// Articles missing from dict-core. Numeric ids are JMdict's own, so later imports keep the same card.
export const entries220 = [
  ['1981950','愛し合う/愛しあう','あいしあう','v5','daily','любить друг друга','заниматься любовью'],
  ['2432230','吹っ飛ばす/ふっ飛ばす','ふっとばす','v5','colloquial','сдуть; снести, отшвырнуть'],
  ['2513890','貰い受ける/もらい受ける','もらいうける','v1','daily','получить, принять (себе)'],
  ['1301070','三世','さんせい','n','daily','третий (в имени или титуле)','третье поколение'],
  ['2872053','夜闇','よやみ','n','daily','ночная темнота, мрак ночи'],
  ['2855418','いざって時','いざってとき','exp','colloquial','в решающий момент'],
  ['2264440','無くして','なくして','conj','daily','без, при отсутствии (чего-л.)'],
  ['2086610','下ネタ','しもねた','n','colloquial','пошлая шутка, скабрёзность'],
  ['2152570','','よしよし','int','daily','ну-ну, всё хорошо (утешая, гладя по голове)','ладно, хорошо'],
  ['2755110','','くいくい','adv','onomatopoeia','легонько подёргивая'],
  ['2837294','','ほいきた','int','colloquial','ладно!, идёт!, давай!'],
  ['2853005','','グランドマスター','n','daily','великий мастер, гроссмейстер'],
  ['scene-engetsu','円月殺法','えんげつさっぽう','n','fantasy','«смертельный приём полной луны» (техника меча из историй о самураях)'],
  ['scene-auber','','オーベール','n','fantasy','Обер (имя Северного императора)'],
  ['scene-leo','','レオ','n','fantasy','Лео (имя священного зверя, сторожевого пса семьи)'],
  ['scene-beat','','ビート','n','fantasy','Бит (имя живого растения, охраняющего дом)'],
  ['scene-york','','ヨーク','n','fantasy','Йорк (фамилия Джинджер)'],
  ['scene-almanfi','','アルマンフィ','n','fantasy','Арманфи (имя слуги-духа Пергиуса)']
].map(([id,k,r,pos,reg,...ru])=>({id,k:k?k.split('/'):[],r,ru,pos,reg}));

// The project's own articles are numbered by their order in ru-core-overrides.json, and saved cards
// are stored under these numbers. A shifted number must stop the build, not pick a neighbour.
export const ownArticles = {
  'ov-11':'たら aux-v', 'ov-18':'そう n', 'ov-43':'について exp', 'ov-87':'そう adv', 'ov-112':'おうと n',
  'ov-113':'する vs', 'ov-115':'ある v5', 'ov-116':'なる v5', 'ov-118':'いく v5'
};

const past = (p,stem) => ({p,was:stem+'|だ',from:'2089020',now:[stem,{s:'だ',d:'2654250',b:'た'}]});
const name = (p,s,d,from,ru) => ({p,was:s,from,now:[{s,d,ru}]});
const sa = (p,stem,ru) => ({p,was:stem+'|さ',from:'2029120',now:[stem,{s:'さ',d:'2029120',ru}]});

// was: current tokens. now: corrected tokens, a plain string keeps the existing one.
// from: previous article of the corrected token when the boundaries stay the same.
export const boundaries220 = [
  // Split or merged words
  {p:2,was:'愛し|あい',now:[{s:'愛しあい',r:'あいしあい',d:'1981950',b:'愛しあう',ru:'любить друг друга, предаваться любви'}]},
  {p:13,was:'ムッ|と',now:[{s:'ムッと',d:'2597990',ru:'насупившись, сердито'}]},
  {p:33,was:'に|ついて',now:[{s:'について',d:'ov-43'}]},
  {p:73,was:'円|月|殺|法',now:[{s:'円月殺法',r:'えんげつさっぽう',d:'scene-engetsu',ru:'«смертельный приём полной луны» (техника меча из историй о самураях)'}]},
  {p:95,was:'オー|ベール',now:[{s:'オーベール',d:'scene-auber',ru:'Обер (имя Северного императора)'}]},
  {p:110,was:'貰い|受け',now:[{s:'貰い受け',r:'もらいうけ',d:'2513890',b:'貰い受ける',ru:'получить, принять (себе)'}]},
  {p:152,was:'はやりたくない',now:[{s:'は',d:'2028920'},{s:'やりたくない',d:'1012980',b:'やる',rs:['отриц. желания'],ru:'не хочу так делать'}]},
  {p:153,was:'し|とく',now:[{s:'しとく',d:'ov-113',b:'する',rs:['разг. ~ておく','форма на -て (する)'],ru:'сделаю (заранее, к твоему возвращению)'}]},
  {p:154,was:'はやる',now:[{s:'は',d:'2028920'},{s:'やる',d:'1012980',ru:'делать'}]},
  {p:177,was:'いって|らっしゃい',now:[{s:'いってらっしゃい',d:'2088750',ru:'счастливого пути, возвращайся скорее'}]},
  {p:183,was:'ほ|いきた',now:[{s:'ほいきた',d:'2837294',ru:'ага, давай! (охотно откликаясь)'}]},
  {p:183,was:'よし|よし',now:[{s:'よしよし',d:'2152570',ru:'ну-ну, вот так (ласково, ребёнку)'}]},
  {p:186,was:'ひ|げ',now:[{s:'ひげ',d:'1601810',ru:'борода, щетина'}]},
  {p:190,was:'グランド|マスター',now:[{s:'グランドマスター',d:'2853005',ru:'Великий мастер (так Джули называет Рудеуса)'}]},
  {p:240,was:'いざって|時に',now:[{s:'いざって時',r:'いざってとき',d:'2855418',ru:'в решающий момент'},{s:'に',d:'2028990'}]},
  {p:240,was:'モロ|い',now:[{s:'モロい',d:'1382220',ru:'хрупкий, легко ломается (о человеке)'}]},
  {p:255,was:'シモ|ネタ',now:[{s:'シモネタ',d:'2086610',ru:'пошлые шутки'}]},
  {p:266,was:'なく|して',now:[{s:'なくして',d:'2264440',ru:'без (не будь великодушия…)'}]},
  {p:275,was:'して|いたし',now:[{s:'していた',d:'ov-113',b:'する',rs:['длительное прош. (~ていた)','форма на -て (する)']},{s:'し',d:'2086640'}]},
  {p:278,was:'くい|くい',now:[{s:'くいくい',d:'2755110',ru:'легонько подёргивая'}]},
  {p:316,was:'ポ|ン',now:[{s:'ポン',d:'1632650',ru:'легонько хлопнув'}]},
  {p:317,was:'は|なれて',now:[{s:'はなれて',d:'1550840',b:'はなれる',rs:['форма на -て'],ru:'быть вдали, в разлуке'}]},
  {p:322,was:'かけがえ|の|無い',now:[{s:'かけがえの無い',r:'かけがえのない',d:'1207650',ru:'незаменимый, бесценный'}]},
  {p:344,was:'ふ|ぅ',now:[{s:'ふぅ',d:'2828104',ru:'фух (вздох облегчения)'}]},
  {p:355,was:'無|さそう',now:[{s:'無さそう',r:'なさそう',d:'2246510',ru:'похоже, нет'}]},
  {p:361,was:'王|国王|都',now:[{s:'王国',r:'おうこく',d:'1181480'},{s:'王都',r:'おうと',d:'ov-112'}]},
  {p:383,was:'念|の|ため',now:[{s:'念のため',r:'ねんのため',d:'1469350',ru:'на всякий случай'}]},
  {p:386,was:'そ|な|た',now:[{s:'そなた',d:'2869001',ru:'ты (высокопарно)'}]},
  {p:411,was:'ふっ飛ば|した',now:[{s:'ふっ飛ばした',r:'ふっとばした',d:'2432230',b:'ふっ飛ばす',rs:['прошедшее время'],ru:'снести, разнести одним ударом'}]},
  {p:442,was:'優し|げ',now:[{s:'優しげ',r:'やさしげ',d:'1539050',ru:'ласковый, мягкий на вид'}]},

  // Same boundary, another word
  {p:2,was:'いこう',from:'1250590',now:[{s:'いこう',d:'ov-118',b:'いく',rs:['волитив'],ru:'пойти, сходить'}]},
  {p:10,was:'夜闇',from:'1536400',now:[{s:'夜闇',r:'よやみ',d:'2872053',ru:'ночная темнота'}]},
  {p:20,was:'いえ',from:'1587040',now:[{s:'いえ',d:'1583250',ru:'нет-нет, ничего'}]},
  {p:95,was:'いける',from:'1587190',now:[{s:'いける',d:'1631370',ru:'справиться, получится'}]},
  {p:99,was:'なれなかった',from:'1212670',now:[{s:'なれなかった',d:'ov-116',b:'なる',rs:['прошедшее отрицание','отрицание','потенциал'],ru:'не смог стать'}]},
  {p:106,was:'三世',from:'1301080',now:[{s:'三世',r:'さんせい',d:'1301070',ru:'Третий (в имени или титуле)'}]},
  {p:117,was:'潰れ|かけ',from:'1207610',now:['潰れ',{s:'かけ',d:'1207600',hint:'潰れかけ · почти разорившийся, на грани закрытия'}]},
  {p:118,was:'なる',from:'ov-116',now:[{s:'なる',d:'1536290',b:'なり',hint:'新たなる · новый (книжная форма вместо 新たな)'}]},
  {p:120,was:'により',from:'1314640',now:[{s:'により',d:'1009660',b:'による',ru:'из-за, вследствие'}]},
  {p:156,was:'さしておく',from:'1291330',now:[{s:'さしておく',d:'1306470',b:'さす',rs:['заблаговременно (~ておく)','форма на -て'],hint:'釘を刺す · строго предупредить заранее'}]},
  {p:166,was:'ご|武運',from:'2147630',now:[{s:'ご',d:'1270190'},'武運']},
  {p:186,was:'せい',from:'1375260',now:[{s:'せい',d:'1610040',ru:'из-за, по причине'}]},
  {p:198,was:'しつけ',from:'1305350',now:[{s:'しつけ',d:'1573420',b:'しつける',ru:'воспитывать, приучать к порядку'}]},
  {p:206,was:'ついていく',from:'1422970',now:[{s:'ついていく',d:'1495740',b:'つく',rs:['удаление/развитие (~ていく)','форма на -て'],ru:'идти следом, сопровождать'}]},
  {p:219,was:'なり|うる',from:'1473950',now:['なり',{s:'うる',d:'1454500',ru:'мочь, быть способным (после основы глагола)'}]},
  {p:281,was:'つば',from:'1408410',now:[{s:'つば',d:'1433790',ru:'поля (шляпы)'}]},
  {p:317,was:'ご|帰還',from:'2147630',now:[{s:'ご',d:'1270190'},'帰還']},
  {p:327,was:'うむ',from:'1588410',now:[{s:'うむ',d:'1001090',ru:'да, верно (важным тоном)'}]},
  {p:345,was:'ついていた',from:'1422970',now:[{s:'ついていた',d:'1444150',b:'つく',rs:['длительное прош. (~ていた)','форма на -て'],hint:'息をつく · перевести дух, вздохнуть с облегчением'}]},
  {p:355,was:'知って|そう',from:'ov-87',now:['知って',{s:'そう',d:'ov-18',hint:'知ってそう · похоже, знает'}]},
  {p:387,was:'いえ',from:'1008860',now:[{s:'いえ',d:'1583250',ru:'нет (вежливое возражение)'}]},
  {p:400,was:'あれ',from:'2859257',now:[{s:'あれ',d:'ov-115',b:'ある',hint:'であれば · если; раз уж'}]},
  {p:450,was:'いけない',from:'1587190',now:[{s:'いけない',d:'1000730',ru:'плохо, нельзя'}]},
  {p:462,was:'ついた',from:'1422970',now:[{s:'ついた',d:'1331530',b:'つく',rs:['прошедшее время'],hint:'床につく · лечь в постель, лечь спать'}]},
  sa(266,'寛大','суффикс существительного (великодушный → великодушие)'),
  sa(277,'立派','суффикс существительного (великолепный → великолепие)'),

  // だ after a -む/-ぶ/-ぐ verb is the past tense, not the copula
  past(106,'励ん'), past(117,'継い'), past(175,'選ん'), past(216,'運び込ん'), past(290,'頼ん'), past(338,'乗り込ん'),
  {p:245,was:'落ち込ん|だら',from:'2089020',now:['落ち込ん',{s:'だら',d:'ov-11',b:'たら',ru:'если, когда'}]},

  // Names linked to ordinary nouns. Skipped once the glossary knows them.
  ...[3,139,207].map(p=>name(p,'レオ','scene-leo','2841434','Лео (сторожевой пёс семьи)')),
  ...[18,20,23,24].map(p=>name(p,'ビート','scene-beat','1104420','Бит (живое растение у ворот)')),
  name(36,'ヨーク','scene-york','1137500','Йорк (фамилия Джинджер)'),
  name(263,'アルマンフィ','scene-almanfi','','Арманфи (слуга-дух Пергиуса)')
];

const surface = n => n.s ?? n;

// The same parts of speech never become a card when written in kana, see lookupWordCard.
const grammar = ['prt','aux-v','aux','conj','int','suf'];

// rowsByEp: rows of several chapters in the format above, own: articles checked against renumbering.
export function makeBoundaryFixer(byId, rowsByEp={220:boundaries220}, own=ownArticles) {
  const pending = new Map();
  for (const [ep,rows] of Object.entries(rowsByEp)) for (const row of rows) {
    const key=ep+'/'+row.p;
    if (!pending.has(key)) pending.set(key,[]);
    pending.get(key).push(row);
  }
  return {
    // Returns the words whose old cards from this paragraph must be paused.
    apply(ep,p,tokens) {
      const key=ep+'/'+p, gone=[], paused=[];
      for (const row of pending.get(key) || []) {
        const fail = why => { throw Error(why+' boundary '+key+' '+row.was); };
        const was=row.was.split('|');
        if (was.join('')!==row.now.map(surface).join('')) fail('Text changed in');
        if (row.now.some(n=>n.s && !byId.has(n.d))) fail('Unknown article in');
        for (const id of [row.from,...row.now.map(n=>n.d)]) if (id?.startsWith('ov-')) {
          const e=byId.get(id);
          if (!e || e.r+' '+e.pos!==own[id]) fail('Renumbered article '+id+' in');
        }
        // The glossary took over the whole name.
        if (tokens.some(t=>t.g && t.s===was.join(''))) continue;
        const at=tokens.flatMap((_,i)=>was.every((s,k)=>tokens[i+k]?.s===s) ? [i] : []);
        if (at.length!==1) fail('Stale or ambiguous');
        const span=tokens.slice(at[0],at[0]+was.length);

        if (was.length===row.now.length && was.every((s,k)=>s===surface(row.now[k]))) {
          for (const [k,n] of row.now.entries()) {
            const t=span[k];
            if (!n.s) continue;
            // Author furigana: the reading and the article stay, only a note for the reader is added.
            if (row.author) {
              if (!t.author || t.r!==row.author || t.d!==n.d || !n.hint || n.ru || n.r || n.b || n.rs) fail('Changed author reading in');
              t.hint=n.hint;
              continue;
            }
            if (t.p || t.author || t.g || ![row.from,n.d].includes(t.d || '')) fail('Changed article in');
            for (const f of ['r','b','rs']) if (n[f]) t[f]=n[f]; else delete t[f];
            t.d=n.d;
            delete t.uncertain;
            if (!t.hint && !t.reviewSense) {
              if (n.hint) t.hint=n.hint; else if (n.ru) t.reviewSense=n.ru;
            }
            // A prefix or a note on grammar gives no card, so a saved one still asks about the previous
            // article and must stop. Hints are handled for the whole chapter in scene-reviews.mjs.
            const could=id=>!grammar.includes(byId.get(id)?.pos);
            if (row.from!==n.d && !t.hint && !hasKanji(t.s) && could(row.from) && !(t.reviewSense && could(n.d))) paused.push(t.s);
          }
          continue;
        }
        if (span.some(t=>t.p || t.author || t.g || t.idm!=null)) fail('Protected token in');
        tokens.splice(at[0],was.length,...row.now.map(({ru,...n})=>({...n,...(ru && {reviewSense:ru})})));
        gone.push(...span.map(t=>t.s));
      }
      pending.delete(key);
      return [...new Set([...gone.filter(s=>!tokens.some(t=>t.s===s)),...paused])];
    },
    finish() {
      if (pending.size) throw Error('Unmatched boundaries '+[...pending.keys()]);
    }
  };
}
