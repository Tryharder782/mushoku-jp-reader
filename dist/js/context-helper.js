import { alignWordReading, katakanaToHiragana } from './jp-analyzer.js';

// Reading hints are editorial contrasts, never answers or grading rules.
// Keys include the dictionary article so a homograph cannot borrow a group.
export const readingContrasts = [
  ['Движение', [
    ['1578850|行く|いく','идти или ехать. Обычное слово для поездки.'],
    ['1604800|向かう|むかう','направляться. Важно, куда держат путь.'],
    ['1498190|赴く|おもむく','отправляться к месту назначения. Звучит официальнее, чем 行く.']
  ]],
  ['Возвращение', [
    ['1221270|帰る|かえる','возвращаться домой или туда, откуда пришёл.'],
    ['1535880|戻る|もどる','вернуться к прежнему месту или состоянию. Можно вернуться и к теме разговора.']
  ]],
  ['Зрение', [
    ['1259290|見る|みる','смотреть на что-то. Предмет обычно отмечен частицей を.'],
    ['1259140|見える|みえる','что-то видно. То, что попадает в поле зрения, часто отмечено частицей が.']
  ]],
  ['Мысли', [
    ['1589350|思う|おもう','думать в смысле «мне кажется». Так передают мнение или ощущение.'],
    ['1281020|考える|かんがえる','обдумывать. Акцент на том, как человек ищет решение.']
  ]],
  ['Речь', [
    ['1587040|言う|いう','сказать. В центре внимания сами слова.'],
    ['1562350|話す|はなす','говорить, беседовать. Важен разговор или рассказ.'],
    ['1441870|伝える|つたえる','передать сообщение. Важно, кому передают информацию.']
  ]]
];

export const frequentInNovel = 15; // Top decile of indexed groups with kanji, v21.7.
const stop = /[。！？!?「」『』\n]/u;
export function lookupPosition(chapterId,pIdx,tIdx,para,entry) {
  const tok=para.t[tIdx];
  const key=occurrenceKey(tok,entry);
  const left=para.t.slice(0,tIdx).map(t=>t.s).join('');
  const prefix=left.split(stop).at(-1);
  const suffix=para.t.slice(tIdx+1).map(t=>t.s).join('').split(stop)[0];
  const clip=(prefix.length>18?'…':'')+prefix.slice(-18)+tok.s+suffix.slice(0,18)+(suffix.length>18?'…':'');
  return {chapterId,pIdx,tIdx,wordKey:key,word:tok.s,reading:tok.uncertain?'':tok.r || (!tok.b && entry?.r) || '',
    sentenceStart:left.length-prefix.length,
    // Local-only, excluded from analytics exports. Do not copy imported books.
    ...(key && /^mt-\d+$/.test(chapterId) ? {localExample:clip,localSense:tok.reviewSense || ''} : {})};
}

export function priorLookups(log,pos) {
  let samePlace=false, previous=null;
  const seen=new Set();
  if (pos.wordKey) for (let i=log.length-1;i>=0;i--) {
    const e=log[i];
    if (!['lookup','probe_reveal'].includes(e.kind) || e.wordKey!==pos.wordKey ||
        !e.chapterId || !Number.isInteger(e.pIdx) || !Number.isInteger(e.tIdx)) continue;
    const here=e.chapterId===pos.chapterId && e.pIdx===pos.pIdx;
    if (here && e.tIdx===pos.tIdx) { samePlace=true; continue; }
    seen.add(JSON.stringify([e.chapterId,e.pIdx,e.tIdx]));
    if (here && e.sentenceStart===pos.sentenceStart) continue;
    if (!previous && e.localExample && e.localExample!==pos.localExample) previous=e;
  }
  return {samePlace,previous,places:seen.size+1};
}

export function readingHelp(pos,prior,{counts,daily,meaning,status,words,blocked=false}={}) {
  if (blocked || !pos.wordKey || !/\p{Script=Han}/u.test(pos.word) ||
      ['known','ignore'].includes(status)) return null;
  const group=readingContrasts.find(([,rows])=>rows.some(([k])=>k===pos.wordKey));
  const figurative=pos.wordKey==='1498190|赴く|おもむく' && pos.localSense==='куда влечёт любопытство';
  // The contrasts describe common uses. Keep them out of non-motion and
  // figurative contexts where they are especially easy to misread.
  const [,base]=pos.wordKey.split('|');
  const prefix=pos.localExample?.split(pos.word)[0] || '';
  const unrelated=(base==='行く' && /[てで]$/.test(prefix)) ||
    (base==='見る' && /[てで]$/.test(prefix)) ||
    (base==='見える' && /(?:ように|そうに|く)$/.test(prefix));
  const compare=figurative || unrelated || !pos.localExample ? null : group;
  const familiar=compare?.[1].find(([k])=>{
    const [id,base,reading]=k.split('|');
    const card=words?.get(id);
    return k!==pos.wordKey && card?.status==='known' && card.surface===base && card.reading===reading;
  })?.[0].split('|')[1];
  const advice=daily && meaning ? 'Пригодится в разговоре. Запомни чтение и смысл в этой фразе.'
    : counts?.total>=frequentInNovel ? 'Запомни чтение — это слово часто встречается в книге.' : '';
  const previous=prior.previous;
  const different=!!(previous?.localSense && pos.localSense && previous.localSense!==pos.localSense);
  const shifted=different && pos.wordKey==='1498190|赴く|おもむく' &&
    [previous.localSense,pos.localSense].includes('куда влечёт любопытство');
  const note=shifted ? 'В одном случае человек куда-то идёт, в другом его влечёт любопытство.'
    : different ? 'Сравни перевод в двух фразах.' : '';
  return advice || previous || compare ? {advice,previous,note,compare,familiar} : null;
}

// The position index counts uses, independent of the small sample of quotations.
export function occurrenceKey(tok,entry) {
  if (!entry?.id || tok.p || tok.uncertain || !tok.s) return '';
  const base=tok.b || tok.s;
  const reading=katakanaToHiragana((tok.b ? entry.r : tok.r || entry.r) || '');
  if (!reading || (tok.b && !tok.r) || !/^[ぁ-ゖー]+$/.test(reading)) return '';
  return [entry.id,base,reading].join('|');
}

export function occurrenceCounts(history,tok,entry,chapterId,p,t) {
  const key=occurrenceKey(tok,entry);
  const rows=key && history?.positions?.[key];
  if (!rows?.length) return null;
  const chapter=history.chapters.findIndex(c=>c.id===chapterId);
  if (chapterId && chapter<0) return null;
  const earlier=chapter<0 ? undefined : rows.filter(([c,i,j])=>
    c<chapter || (c===chapter && (i<p || (i===p && j<t)))).length;
  return {earlier,total:rows.length,chapters:history.chapters.length};
}

// A list narrowed by grammar is still ambiguous when several options remain.
// Reading-only aid. Never feed these alternatives into cards or scoring.
export function readingPreview(ctx,entry,tok,para,tIdx) {
  if (tok?.hint) return {label:'Часть выражения',lines:[tok.hint]};
  if (selectedSense(ctx,entry)) return null;
  const rows=(entry?.ru || []).map(raw=>{
    const text=formatRuGloss(raw).replace(/^\d+[.)]\s*/,'').trim();
    if (!/[а-яё]/i.test(text.replace(/\([^)]*\)/g,'')) || /^(?:\(?см\.|ср\.)/i.test(text)) return null;
    return {raw,text};
  }).filter(Boolean);
  const next=para?.t?.[tIdx+1];
  const verb=!tok?.uncertain && (next?.b==='する' || /^(?:する|した|して|される|された|します|しない)$/.test(next?.s || ''));
  const candidates=verb ? rows.filter(r=>/^\s*(?:\d+[.)]\s*)?\{[～~]する\}/.test(r.raw)) : [];
  if (candidates.length===1) return {label:'Вероятный смысл по форме',lines:[candidates[0].text.replace(/^〜する:\s*/,'')]};
  const lines=[...new Set(rows.map(r=>r.text))].slice(0,3);
  return lines.length ? {label:'По словарю · смысл зависит от контекста',lines} : null;
}

export function selectedSense(ctx,entry) {
  if (ctx?.phraseHint) return '';
  const choices=ctx?.contextGlosses?.length ? ctx.contextGlosses : entry?.ru;
  if (choices?.length!==1) return '';
  const text=formatRuGloss(choices[0]).replace(/премьер\[-министр\]/gi,'премьер-министр');
  if (!/[а-яё]/i.test(text.replace(/\([^()]*\)/g,'')) || /см\.|\s[2-9]\)/i.test(text)) return '';
  return text;
}

/**
 * Converts Warodai markup like "{～の} целый. весь; общий" into clean Russian prose.
 */
export function formatRuGloss(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^[:：]\s*/, '').replace(/^(\d+[.)])[:：]\s*/, '$1 ');
  s = s.replace(/\{([^}]+)\}\s*/g, (_, inner) => {
    const cleanInner = inner.replace(/^～/, '〜').replace(/^~/, '〜').trim();
    return cleanInner ? `${cleanInner}: ` : '';
  });
  return s.replace(/:\s*:/g, ':').replace(/\s+/g, ' ').trim();
}

/**
 * Formats a Warodai Russian gloss into safe HTML, rendering "{～...}" usage markers as badges.
 */
export function formatRuGlossHtml(raw, escFn) {
  let s = String(raw || '').trim();
  if (!s) return '';
  s = s.replace(/^[:：]\s*/, '').replace(/^(\d+[.)])[:：]\s*/, '$1 ');

  const out = [];
  const re = /\{([^}]+)\}/g;
  let last = 0;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) {
      out.push(escFn(s.slice(last, m.index)));
    }
    const tag = m[1].replace(/^～/, '〜').replace(/^~/, '〜').trim();
    if (tag) {
      out.push(`<span class="usage-tag">${escFn(tag)}</span>`);
    }
    last = m.index + m[0].length;
  }
  if (last < s.length) {
    out.push(escFn(s.slice(last)));
  }
  return out.join('').trim();
}

function getAdjacentContext(para, tIdx) {
  const toks = para?.t || [];
  let prevTok = null;
  for (let i = tIdx - 1; i >= 0; i--) {
    if (toks[i].p) {
      if (/[。！？「」『』、\n]/.test(toks[i].s)) break;
      continue;
    }
    prevTok = toks[i];
    break;
  }

  let immNext = null;
  if (tIdx + 1 < toks.length && !toks[tIdx + 1].p) {
    immNext = toks[tIdx + 1];
  }

  let nextTok = null;
  let nextTok2 = null;
  for (let i = tIdx + 1; i < toks.length; i++) {
    if (toks[i].p) {
      if (/[。！？「」『』\n]/.test(toks[i].s)) break;
      continue;
    }
    if (!nextTok) nextTok = toks[i];
    else {
      nextTok2 = toks[i];
      break;
    }
  }

  return { prevTok, immNext, nextTok, nextTok2 };
}

function detectContextTagFromTokens(tok, entry, immNext, nextTok, nextTok2) {
  const s = tok?.s || '';
  const b = tok?.b || s;
  const imm = immNext?.s || '';

  if (imm === 'の') return { tag: 'no', label: `в связке «${s}の…»` };
  if (imm === 'に' && (nextTok2?.s?.startsWith('す') || nextTok2?.s?.startsWith('し'))) {
    return { tag: 'nisuru', label: `в обороте «${s}にする»` };
  }
  if (imm === 'に' && /^な[るっりら]/.test(nextTok2?.s || '')) {
    return { tag: 'ninaru', label: `в обороте «${s}になる»` };
  }
  if (imm === 'に') return { tag: 'ni', label: `в конструкции «${s}に»` };
  if (imm === 'で') return { tag: 'de', label: `в конструкции «${s}で»` };
  if (imm === 'と') return { tag: 'to', label: `в сочетании «${s}と»` };
  if (imm === 'な' || (entry?.pos === 'adj-na' && ['だ', 'だった', 'です'].includes(imm))) {
    return { tag: 'na', label: `как определение «${s}${imm || 'な'}»` };
  }
  if (imm === '的') return { tag: 'teki', label: `в слове «${s}的»` };

  const isSuruForm =
    entry?.pos === 'vs' &&
    ((s !== b && s.startsWith(b) && 'しすさせ'.includes(s[b.length] || '')) ||
      imm.startsWith('す') ||
      imm.startsWith('し') ||
      imm.startsWith('さ') ||
      imm.startsWith('せ'));
  if (isSuruForm) {
    return { tag: 'suru', label: 'как глагол (〜する)' };
  }
  if (entry?.pos === 'vs' && ['の', 'を', 'が', 'と', 'は', 'も', 'へ', 'から'].includes(imm)) {
    return { tag: 'noun', label: 'как существительное' };
  }
  if (nextTok?.s === 'が' && ['出', '出た', '出る', 'ある', 'あった'].some((x) => (nextTok2?.s || '').startsWith(x))) {
    return { tag: `ga_${nextTok2.s}`, label: `в выражении «${s}が${nextTok2.s}»` };
  }
  return { tag: '', label: '' };
}

function matchesBraceTag(gloss, ctxTag) {
  if (!ctxTag) return false;
  const braces = [...String(gloss || '').matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (!braces.length) return false;
  const bodyAfterBraces = String(gloss || '')
    .replace(/^(?:\d+[.)]\s*)?(?:\{[^}]+\}\s*)+/, '')
    .trim();
  for (const br of braces) {
    const cleanBr = br.replace(/^[～~]/, '～').trim();
    if (ctxTag === 'no' && /^～\[?の\]?$/.test(cleanBr) && !/^[\u3040-\u30FF\u4E00-\u9FFF]/.test(bodyAfterBraces)) {
      return true;
    }
    if (ctxTag === 'nisuru' && /^～(?:\[を\])?にする$/.test(cleanBr)) return true;
    if (ctxTag === 'ninaru' && /^～になる$/.test(cleanBr)) return true;
    if (ctxTag === 'ni' && /^～\[?に\]?$/.test(cleanBr)) return true;
    if (ctxTag === 'de' && /^～\[?で\]?$/.test(cleanBr)) return true;
    if (ctxTag === 'to' && /^～\[?と\]?$/.test(cleanBr)) return true;
    if (ctxTag === 'na' && /^～\[?(?:な|だ)\]?$/.test(cleanBr)) return true;
    if (ctxTag === 'teki' && /^～的$/.test(cleanBr)) return true;
    if (ctxTag === 'suru' && /^～(?:\[を\])?する$/.test(cleanBr)) return true;
  }
  return false;
}

/**
 * Separates a word's senses into "meaning right here in context" vs "general dictionary meanings",
 * and flags differences compared to earlier occurrences in the novel.
 */
// Reviewed uses in the bundled novel. Never override explicit author ruby.
export function reviewedReading(word, left, right) {
  switch (word) {
    case '傍':
      if (/^から見/.test(right)) return ['はた','со стороны, взгляд постороннего'];
      if (/^にい/.test(right) || (/の$/.test(left) && /^[にで]/.test(right))) return ['そば','рядом, возле'];
      break;
    case '御': if (right.startsWith('側に')) return ['お','уважительная приставка']; break;
    case '側':
      if (/(御|すぐ|お前の|理解者として|常に)$/.test(left) && /^[にで]/.test(right)) return ['そば','рядом, возле'];
      break;
    case '隙': if (/^(だらけ|を見せ|をつい)/.test(right)) return ['すき','брешь, уязвимое место']; break;
    case '夜中': if (/^(に|遅く)/.test(right)) return ['よなか','среди ночи, глубокая ночь']; break;
    case '一目': if (/^(でも見|見|でわか)/.test(right)) return ['ひとめ','один взгляд']; break;
    case '物心': if (/^つい/.test(right)) return ['ものごころ','осознание происходящего, способность понимать']; break;
    case '上方': if (right.startsWith('修正')) return ['じょうほう','в сторону повышения']; break;
    case '来る': if (right.startsWith('前から')) return ['くる','приходить']; break;
    case '被る': if (left.endsWith('そのへんと')) return ['かぶる','совпадать, пересекаться']; break;
    case '今': if (/^(現在|悪態|ご契約)/.test(right)) return ['いま','сейчас']; break;
    case '戦': if (/[、や「]$/.test(left) && /^(と|は|に)/.test(right)) return ['いくさ','битва, война']; break;
    case '女': if (/^(騎士|兵士|バージョン|だてら)/.test(right)) return ['おんな','женщина']; break;
    case '獣': if (right.startsWith('は己')) return ['けもの','зверь']; break;
    case '奴': return ['やつ','тип, парень, штука'];
    case '右腕': if (/(龍神|教皇)の$/.test(left)) return ['みぎうで','правая рука, главный помощник']; break;
    case '市場': if (/^(で|に行)/.test(right)) return ['いちば','рынок, базар']; break;
    case '間':
      if (left.endsWith('謁見の')) return ['ま','зал, комната'];
      if (left.endsWith('瞬く')) return ['ま','мгновение'];
      if (left.endsWith('六畳')) return ['ま','комната'];
      if (/(ている|でいる|てる|長い|見ない|留守の|までの|[年月日]の|日程度の)$/.test(left)) return ['あいだ','в течение, пока'];
      if (/(ノルンの|俺の|二人の|目の|第三者を)$/.test(left) || /^に(入|立)/.test(right)) return ['あいだ','между, промежуток'];
      break;
    case '土': if (/^(で埋|に汚|を圧縮|の中|。)/.test(right)) return ['つち','земля, почва']; break;
    case '顔': if (/(いい|って)$/.test(left)) return ['かお','лицо, выражение лица']; break;
    case '人': if (left.endsWith('複数')) return ['にん','счётный суффикс для людей']; break;
    case '物': if (left.endsWith('預かり')) return ['もの','вещь']; break;
    case '方':
      if (left.endsWith('あなた')) return ['がた','уважительный суффикс множественного числа'];
      if (left.endsWith('あの') && right.startsWith('たち')) return ['かた','человек (уважительно)'];
      break;
    case '他': if (/^に(も|は|やり方|方法|何|そんな|俺)/.test(right)) return ['ほか','ещё, кроме того']; break;
    case '印':
      if (/の$/.test(left) && /^(?:が|も|を)?(?:打た|うっ|押[しさす]|捺)/.test(right)) return ['いん','печать, королевская печать'];
      break;
    case '下':
      if (/の$/.test(left) && /^で(?:も、?)?(?:働|仕え|学|育|暮|生活|修業|修行)/.test(right)) return ['もと','под началом, под руководством'];
      break;
    case '仇':
      if (/^を(?:打|討|う)/.test(right)) return ['かたき','кровный враг; месть за убитого'];
      break;
    case '七':
      if (/第$/.test(left)) return ['しち','семь (порядковый номер)'];
      break;
    case '後':
      if (left.endsWith('を') && /^にし/.test(right)) return ['あと','позади, за спиной'];
      if (/^から/.test(right) || /^にしよう/.test(right) || /^が怖/.test(right)) return ['あと','потом, позже'];
      if (/^[０-９]/.test(right)) return ['あと','ещё, осталось'];
      if (/(?:[、。]|^)$/.test(left) && /^の(?:事|こと)/.test(right)) return ['あと','последующие дела, дальнейшее'];
      if (/[はがを、]$/.test(left) && /^のため/.test(right)) return ['のち','будущее (ради будущего, впрок)'];
      if (/(?:行った|来た|帰った|出た|終わった|終えた|食べた|見た|聞いた)$/.test(left) && /^[、に]/.test(right)) return ['あと','после (того как)'];
      break;
    case '２日': return ['ふつか','два дня'];
    case '３日': return ['みっか','три дня'];
    case '４日': return ['よっか',right.startsWith('目') ? 'четвёртый день' : 'четыре дня'];
    case '５日': if (!/１４、$/.test(left)) return ['いつか','пять дней']; break;
    case '７日': return ['なのか','семь дней'];
  }
  return null;
}

export function analyzeWordContext({ tok, entry, para, tIdx, idiom, glossary, prevExactOccurrences = [] }) {
  const ruList = entry?.ru || [];
  const { prevTok, immNext, nextTok, nextTok2 } = getAdjacentContext(para, tIdx);
  const { tag, label } = detectContextTagFromTokens(tok, entry, immNext, nextTok, nextTok2);

  let contextLabel = label;
  const contextGlosses = [];
  const generalGlosses = [];

  if (ruList.length) {
    for (const g of ruList) {
      if (tag && matchesBraceTag(g, tag)) {
        contextGlosses.push(g);
      } else if (tag === 'noun' && !/\{～する\}/.test(g)) {
        contextGlosses.push(g);
      } else {
        generalGlosses.push(g);
      }
    }
    // If all non-suru noun glosses were moved into contextGlosses leaving none in general, keep full set accessible if needed
    if (contextGlosses.length === ruList.length && tag === 'noun') {
      contextGlosses.length = 0;
      generalGlosses.push(...ruList);
    }
    // When there are multiple senses and no Warodai brace matched, promote the lead sense with context clue if an idiom/collocation is active
    if (!contextGlosses.length && idiom?.meaning_ru) {
      contextLabel = `в выражении «${idiom.expr}»`;
      contextGlosses.push(idiom.meaning_ru);
      generalGlosses.length = 0;
      generalGlosses.push(...ruList);
    }
  } else if (glossary?.meaning_ru || idiom?.meaning_ru) {
    if (idiom?.meaning_ru) {
      contextLabel = `в выражении «${idiom.expr}»`;
      contextGlosses.push(idiom.meaning_ru);
    }
    if (glossary?.meaning_ru) {
      contextLabel = contextLabel || `термин мира MT (${glossary.category})`;
      contextGlosses.push(glossary.meaning_ru);
    }
  }

  const left = (para?.t || []).slice(0, tIdx).map(t => t.s).join('');
  let local = tok?.reviewSense || glossary?.meaning_ru;
  if (!local && tok?.s === '前' && (tok.r === 'まえ' || entry?.r === 'まえ')) {
    if (/(?:年|月|日|時間|分|秒|週間|週)(?:ほど|くらい|ぐらい)?$/.test(left)) local = 'назад, тому назад';
    else if (left.endsWith('の')) local = 'перед, в присутствии';
    else if (immNext?.s === 'に' && /[うくぐすつぬぶむる]$/.test(left)) local = 'до того как…';
  }
  if (!local && tok?.s === '目' && /[0-9０-９一二三四五六七八九十百]+(?:枚|回|度|人|日|年|週|冊|番|本|個|時間)$/.test(left))
    local = 'порядковый суффикс (который по счёту)';
  if (local) {
    contextLabel = tok.reviewSense ? 'по контексту' : glossary ? 'термин мира романа' : 'предполагаемый смысл';
    contextGlosses.splice(0, contextGlosses.length, local);
    generalGlosses.splice(0, generalGlosses.length, ...ruList);
  }

  // Compare against earlier occurrences of the same word
  let diffNote = '';
  const curRead = katakanaToHiragana((tok?.b && entry?.r) || tok?.r || entry?.r || '');
  if (prevExactOccurrences.length) {
    const prev = prevExactOccurrences[0];
    const prevRead = katakanaToHiragana(prev.reading || '');
    if (curRead && prevRead && prevRead !== curRead) {
      diffNote = `Чтение отличается от прошлого раза: ранее «${prevRead}» (${prev.where}), здесь «${curRead}».`;
    } else if (tag === 'no' && prev.snippet && !prev.snippet.includes(`${tok.b || tok.s}の`)) {
      diffNote = `Ранее встречалось в другой грамматической связке (${prev.where}).`;
    } else if (idiom && prev.snippet && !prev.snippet.includes(idiom.expr)) {
      diffNote = `Здесь входит в идиому «${idiom.expr}» — ранее употреблялось отдельно (${prev.where}).`;
    }
  }

  const primaryMeaningForKanji = [
    ...(contextGlosses.length ? contextGlosses : []),
    ...generalGlosses
  ]
    .map(formatRuGloss)
    .join('; ');

  return {
    ...(tok?.hint && {phraseHint:tok.hint}),
    contextTag: tag,
    contextLabel,
    contextGlosses,
    generalGlosses,
    diffNote,
    primaryMeaningForKanji,
    prevTok,
    nextTok
  };
}

function extractRuStems(text) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^а-яёa-z0-9\s-]/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
  return words.map((w) => w.slice(0, Math.min(5, w.length)));
}

/**
 * Analyzes a single kanji's contextual role in the current word vs its general meanings,
 * and checks if it previously appeared with a different reading or meaning in another word.
 */
export function analyzeKanjiContext({
  kanjiChar,
  kanjiInfo,
  wordMeaningRu = '',
  activeAligned = null,
  prevKanjiOccurrences = [],
  kanjiMap = null
}) {
  const generalMeanings = kanjiInfo?.ru || [];
  const wordStems = extractRuStems(wordMeaningRu);
  const matchedInWord = [];

  for (const gm of generalMeanings) {
    const gmStems = extractRuStems(gm);
    if (gmStems.some((gs) => wordStems.some((ws) => ws.startsWith(gs.slice(0, 4)) || gs.startsWith(ws.slice(0, 4))))) {
      matchedInWord.push(gm);
    }
  }

  let diffWarning = null;
  if (prevKanjiOccurrences.length) {
    const curRead = activeAligned?.baseReading || activeAligned?.matched || '';
    for (const prev of prevKanjiOccurrences) {
      let prevRead = '';
      if (kanjiMap && prev.word && prev.reading) {
        const prevAligned = alignWordReading(prev.word, prev.reading, kanjiMap);
        const matchCh = prevAligned.find((a) => a.char === kanjiChar);
        if (matchCh) prevRead = matchCh.baseReading || matchCh.matched || '';
      }
      if (curRead && prevRead && curRead !== prevRead) {
        diffWarning = {
          type: 'reading',
          text: `Чтение отличается от прошлого сочетания: в «${prev.word}» читалось как «${prevRead}» (${prev.where}), здесь — «${curRead}».`,
          prev
        };
        break;
      }
    }
    if (!diffWarning) {
      const prev = prevKanjiOccurrences[0];
      const prevStems = extractRuStems(prev.meaningShort || '');
      const hasSharedMeaning = prevStems.some((ps) => wordStems.some((ws) => ws.startsWith(ps.slice(0, 4))));
      if (!hasSharedMeaning && prev.meaningShort) {
        diffWarning = {
          type: 'meaning',
          text: `Новое сочетание кандзи: ранее встречался в «${prev.word}» (${prev.meaningShort}) — ${prev.where}.`,
          prev
        };
      } else {
        diffWarning = {
          type: 'combo',
          text: `Ранее этот кандзи встречался в другом слове: «${prev.word}» (${prev.where}).`,
          prev
        };
      }
    }
  }

  return {
    matchedInWord,
    generalMeanings,
    diffWarning
  };
}
