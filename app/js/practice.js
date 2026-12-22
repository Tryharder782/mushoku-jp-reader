import { selectedSense } from './context-helper.js';
import { applyKanjiSrsResult, studyEvidence } from './study-engine.js';

// A word has independent recall schedules for pronunciation and meaning.
const DAYS = [1, 3, 7, 14, 30, 60, 120];

export function gradeWord(card, skill, correct, now = Date.now()) {
  const old = card.skills?.[skill] || {};
  const partial = correct === 'partial';
  correct = correct === true;
  const streak = partial ? (old.streak || 0) : correct ? (old.streak || 0) + 1 : 0;
  const delay = partial ? 3600000 : correct ? DAYS[Math.min(streak - 1, DAYS.length - 1)] * 86400000 : 600000;
  const result = { ...old, lastMiss: !correct && !partial ? now : old.lastMiss, hits: (old.hits || 0) + Number(correct), partial: (old.partial || 0) + Number(partial), streak, due: now + delay, reps: (old.reps || 0) + 1,
    misses: (old.misses || 0) + Number(!correct && !partial), last: now };
  return { ...card, status: 'learning', skills: { ...card.skills, [skill]: result } };
}

export function wordQueue(words, settings = {}) {
  const tasks = [];
  for (const card of words.values()) {
    if (card.status !== 'learning') continue;
    const skills = [];
    if (card.reading && card.reading !== card.surface) skills.push('reading');
    if (card.ru && !card.readingOnly) skills.push('meaning');
    for (const skill of skills) {
      const state = card.skills?.[skill];
      tasks.push({ card, skill, due: Math.max(state?.due || 0, blockedUntil(settings, card.surface)), misses: state?.misses || 0 });
    }
  }
  return tasks.sort((a,b) => b.misses - a.misses || a.due - b.due || a.card.updatedAt - b.card.updatedAt);
}

export function sessionSize(settings) {
  return [6, 10, 16, 0].includes(settings.quizSize) ? settings.quizSize : 10;
}

export const cooldown = 600000;
export function blockedUntil(settings, word) {
  return Math.max(Number(settings.recentAnswers?.['w:' + word] || 0),
    ...[...String(word || '')].map(ch => Number(settings.recentAnswers?.['k:' + ch] || 0)));
}

// A reading opened today says nothing about recall today. Checkpoints ask it tomorrow.
const OPENED_WINDOW = 12 * 3600000;
export function noteOpened(settings, words, now = Date.now()) {
  const opened = settings.openedWords ||= {};
  for (const w of Object.keys(opened)) if (now - opened[w] >= OPENED_WINDOW) delete opened[w];
  for (const w of words) if (w) opened[w] = now;
}

// Only the word itself counts: 別人 says nothing about 人 read as ひと.
export function openedRecently(settings, word, now = Date.now()) {
  return Number(settings.recentAnswers?.['w:'+word] || 0) > now ||
    now - (settings.openedWords?.[word] || 0) < OPENED_WINDOW ||
    Object.values(settings.hints || {}).some(h => h?.surface && now - (h.last || 0) < OPENED_WINDOW &&
      (h.surface === word || h.form === word));
}

// Bind opened words to a paragraph that was really viewed. Unseen words stay new.
export function viewedPostponed(items = [], paragraphs = [], part, read = {}) {
  return items.map(item => {
    for (let p=part.start; p<part.end; p++) {
      if (!read[p] || !paragraphs[p]?.t.some(t=>t.s.includes(item.word))) continue;
      const source = item.review?.partSource;
      return source ? {...item,review:{...item.review,partSource:{...source,p}}} : item;
    }
    return null;
  }).filter(Boolean);
}

// A compound is stored whole or not at all, and never over existing tasks.
export function postponedToSave(items = [], states = new Map()) {
  const free = ch => {
    const st = states.get(ch);
    return !st || (st.status === 'learning' && !st.openReviews?.length && (!st.nextReviewAt || st.pending));
  };
  const blocked = new Set(items.filter(x=>!free(x.ch)).map(x=>x.word));
  return items.filter(x=>!blocked.has(x.word));
}

// The next local morning, but never sooner than eight hours.
export function nextStudyDay(now = Date.now()) {
  const d = new Date(now);
  d.setHours(4,0,0,0);
  if (d.getTime() <= now) d.setDate(d.getDate()+1);
  return Math.max(d.getTime(), now + 8*3600000);
}

// An opened word waits as an exact reading task. A compound is counted once, on its first target.
export function openedReviewState(item, {chapterId, partStart, now = Date.now()}) {
  const due = nextStudyDay(now);
  return {pending:true,openedOn:now,firstChapterId:chapterId,firstPartStart:partStart,nextReviewStep:null,nextReviewAt:due,
    openReviews:item.review ? [{...item.review,due}] : []};
}

export function remember(settings, word, ch, now = Date.now()) {
  const recent = settings.recentAnswers ||= {};
  for (const key of Object.keys(recent)) if (recent[key] <= now) delete recent[key];
  if (word) recent['w:' + word] = now + cooldown;
  if (ch) recent['k:' + ch] = now + cooldown;
}

export function record(settings, skill, result, now = new Date()) {
  const day = [now.getFullYear(), now.getMonth()+1, now.getDate()].join('-');
  const history = settings.recallHistory ||= {};
  const row = (history[day] ||= {})[skill] ||= { total:0, hits:0, partial:0 };
  row.total++;
  if (result === true) row.hits++;
  if (result === 'partial') row.partial++;
  const dates = Object.keys(history);
  if (dates.length > 90) delete history[dates[0]];
}

// Every question that reveals a reading reserves the entire spelling.
// A single character has only one independent test per session.
export function shortSession(deck, settings, states, step) {
  const limit = sessionSize(settings) || Infinity;
  const chosen = [];
  const seen = new Set();
  const used = new Set();
  const words = new Set();
  const take = q => {
    if (!q || chosen.length >= limit) return;
    const word = q.word || q.transferWord || q.ch;
    if (words.has(word) || [...word].some(c => used.has(c)) || used.has(q.ch)) return;
    chosen.push(q);
    words.add(word);
    for (const c of word) if (/\p{Script=Han}/u.test(c)) used.add(c);
    if (q.source !== 'compound') seen.add(q.ch);
  };
  const singles = deck.questions.filter(q => q.source !== 'compound');
  const compounds = deck.questions.filter(q => q.source === 'compound');
  const score = q => {
    const s = states.get(q.ch);
    const reading = s?.readings?.[q.correct];
    const last = s?.lastSkill;
    const needsMeaning = s?.retrySkill ? s.retrySkill === 'meaning' :
      last === 'reading' || (!last && (q.ch.codePointAt(0)+step) % 3 === 2);
    return (q.exactRetry ? 1000 : 0) + (s?.lapses || 0) * 3 + (s?.pending ? 2 : 0) +
      (q.type === 'meaning' ? (needsMeaning ? 8 : 0) :
        1 + Number(!reading?.streak) + (s?.lastWord !== q.transferWord ? 2 : 0)
        + Number(!!s && !q.fromNovel) + Number(!s && q.fromNovel));
  };
  singles.sort((a,b) => score(b) - score(a));
  const first = singles.find(q => q.type === 'transfer_reading' && q.source === 'part' &&
    !singles.some(m => m.ch === q.ch && score(m)>score(q)));
  take(first || singles[0]);
  const novel = compounds.filter(q => q.compoundOrigin === 'novel');
  take(novel[0] || compounds[0]);
  for (const q of singles) {
    if (chosen.length >= Math.ceil(limit / 2)) break;
    if (q.source === 'srs' && !seen.has(q.ch)) take(q);
  }
  const synth = compounds.find(q => q.compoundOrigin === 'synthesis' && !chosen.includes(q));
  take((step % 2 && synth) || novel[1] || compounds.find(q => !chosen.includes(q)));
  for (const q of singles) if (!seen.has(q.ch)) take(q);
  for (const q of compounds) take(q);
  return { ...deck, questions: chosen,
    deferred: deck.targetKanji.filter(ch => !seen.has(ch)),
    targetKanji: deck.targetKanji.filter(ch => seen.has(ch)),
    reviewKanji: (deck.reviewKanji || []).filter(ch => seen.has(ch)),
    compoundTypingCount: chosen.filter(q => q.type === 'compound_typing').length,
    synthesisCount: chosen.filter(q => q.compoundOrigin === 'synthesis').length };
}

export function gapFor(card) {
  const word = card.original || card.surface;
  if (!word || !card.sentence?.includes(word) || !card.ru ||
      !(card.status === 'known' || (card.skills?.meaning?.streak >= 2 && (!card.reading || card.skills?.reading?.streak >= 2)))) return '';
  const gap = card.sentence.replaceAll(word, '＿＿');
  return gap.includes(card.surface) || gap.replaceAll('＿＿','').trim().length < 3 ? '' : gap;
}

export function chapterPlan(chapter, dict, words, keyOf) {
  const byId = new Map();
  let total = 0, mastered = 0;
  for (const para of chapter.paragraphs) for (const t of para.t) {
    if (t.p || t.g || !t.d || !/\p{Script=Han}/u.test(t.s)) continue;
    const e = dict.getEntry(t.d);
    const id = keyOf(t,e);
    const state = words.get(id);
    const reading = t.r || (!t.b && e?.r);
    const ev = dict.novelHistory ? studyEvidence(t.s,reading,dict) : {gloss:e?.ru?.[0]};
    const meaning = t.reviewSense || selectedSense(null,e);
    if (!ev || !meaning) continue;
    if (t.uncertain || !reading || e?.pos === 'pn' || state?.status === 'ignore') continue;
    const matchReading = (t.b && e?.r) ? e.r : reading;
    const matchSurface = (t.b && /\p{Script=Han}/u.test(t.b)) ? t.b : t.s;
    total++;
    const sameRead = !state?.reading || state.reading === matchReading;
    if (sameRead && (state?.status === 'known' ||
        (state?.skills?.reading?.streak >= 2 && state?.skills?.meaning?.streak >= 2))) {
      mastered++;
      continue;
    }
    if (sameRead && state?.status === 'known') continue;
    let rMap = byId.get(id);
    if (!rMap) { rMap = new Map(); byId.set(id, rMap); }
    let rec = rMap.get(matchReading);
    if (!rec) {
      rec = { id, surface: matchSurface, reading: matchReading, ru: meaning, count: 0 };
      rMap.set(matchReading, rec);
    }
    rec.count++;
  }
  const list = [...byId.values()]
    .map((rMap) => [...rMap.values()].sort((a, b) => b.count - a.count)[0])
    .filter(Boolean)
    .sort((a, b) => b.count - a.count);
  const top = list.slice(0,10);
  const pct = n => total ? (100*n/total).toFixed(1) : '0';
  return { total, mastered, top, unknown:list.length, repeated:list.filter(x => x.count > 1).length,
    before:pct(mastered), after:pct(mastered + top.reduce((n,x) => n+x.count,0)) };
}

export function extractReadObstacles(settings = {}, kanjiStates = new Map(), wordStates = new Map(), { limit = 3, now = Date.now() } = {}) {
  const bySurface = new Map();
  const put = (item) => {
    if (!item?.surface) return;
    const prev = bySurface.get(item.surface);
    if (!prev || item.weight > prev.weight) {
      bySurface.set(item.surface, { ...prev, ...item, count: Math.max(prev?.count || 1, item.count || 1) });
    }
  };
  for (const st of kanjiStates?.values?.() || []) {
    for (const o of st?.openReviews || []) {
      if (!o?.word) continue;
      const daysOverdue = o.due && now > o.due ? Math.min(7, (now - o.due) / 86400000) : 0;
      put({
        surface: o.word,
        reading: o.wordReading || o.reading || '',
        reason: 'ошибка в тесте',
        count: 1,
        kanji: st.ch,
        wordId: '',
        weight: 100 + daysOverdue * 5
      });
    }
  }
  for (const ws of wordStates?.values?.() || []) {
    if (!ws || ws.status === 'known' || ws.status === 'ignore') continue;
    const misses = Number(ws.skills?.reading?.misses || 0) + Number(ws.skills?.meaning?.misses || 0);
    if (misses <= 0) continue;
    put({
      surface: ws.surface || ws.id,
      reading: ws.reading || '',
      reason: `ошибок в слове: ${misses}`,
      count: misses,
      kanji: '',
      wordId: ws.id,
      weight: 60 + misses * 15
    });
  }
  for (const h of Object.values(settings.hints || {})) {
    if (!h?.surface) continue;
    const ageDays = h.last ? Math.max(0, (now - h.last) / 86400000) : 0;
    if (ageDays > 14 && (h.count || 0) < 2) continue;
    put({
      surface: h.surface,
      reading: '',
      reason: `подсмотрено ×${h.count || 1}`,
      count: h.count || 1,
      kanji: '',
      wordId: '',
      weight: 25 + (h.count || 1) * 20 - Math.min(20, ageDays)
    });
  }
  return [...bySurface.values()]
    .sort((a, b) => b.weight - a.weight || b.count - a.count)
    .slice(0, limit)
    .map(({ weight, ...rest }) => rest);
}

export function grammarHint(tok, para = null, tIdx = -1) {
  const s = tok?.s || '';
  if (s==='産めよ' && tok.b==='産む') return {
    construction:'命令形 + よ', form:'産む → 産め + よ',
    note:'産め — приказ «роди». Конечная частица よ усиливает требование.', withoutEnding:'Без よ остаётся приказ 産め.'
  };
  if (s==='〆られた' && tok.b==='締める') return {
    construction:'〆る = 締める', form:'締める → 締められる → 〆られた',
    note:'しめられた — прошедшее время пассива. Словами Айши разговор завершился.', withoutEnding:''
  };
  const chain = (tok?.rs || []).slice().reverse();
  let form = '';
  let note = '';
  let construction = '';
  let withoutEnding = '';
  const m = s.match(/^(.+[てで])(いる|いた|います|いない|いました|しまう|しまった|おく|おいた|みる|みた|くる|きた|いく|いった|ほしい|もらう|もらった|くれる|くれた|あげる|あげた)$/);
  if (m && tok?.b) {
    form = [tok.b, m[1], s].join(' → ');
    construction = '〜' + (m[1].endsWith('で') ? 'で' : 'て') + m[2];
    note = 'Форма на て／で + ' + m[2] + '. ' +
      (/^い(る|た|ま|な)/.test(m[2]) ? 'Действие в процессе или состояние после него.' :
      m[2].startsWith('しま') ? 'Завершение действия, иногда с оттенком сожаления.' :
      m[2].startsWith('お') ? 'Сделать заранее, подготовить.' :
      m[2].startsWith('み') ? 'Попробовать сделать.' :
      m[2].startsWith('ほしい') ? 'Желание, чтобы кто-то другой это сделал.' :
      /^(もら|くれ|あげ)/.test(m[2]) ? 'Направленность действия/услуги от одного лица к другому.' :
      'Направление или развитие действия во времени.');
    withoutEnding = `Без «${m[2]}» остаётся базовая форма «${tok.b}» (само действие без оттенка длительности/завершения/направленности).`;
  } else if (tok?.b && chain.length) {
    form = tok.b + ' → ' + s;
    note = chain.join(' → ');
  }

  if (para?.t && tIdx >= 0) {
    const next1 = para.t[tIdx + 1]?.s || '';
    const next2 = para.t[tIdx + 2]?.s || '';
    const combo2 = s + next1;
    const combo3 = combo2 + next2;
    if (!construction && tok?.b && /なければ$/.test(s) && /^(いけない|ならない|なりません|いけません)/.test(next1)) {
      construction = '〜なければ' + next1;
      form ||= `${tok.b} → ${s} + ${next1}`;
      note = 'Конструкция долженствования: «нужно / необходимо сделать».';
      withoutEnding = `Без «${construction}» остаётся нейтральное значение «${tok.b}» без обязательности.`;
    } else if (!construction && tok?.b && /[てで]$/.test(s) && /^(いる|いた|いない|います|しまう|しまった|おく|みる|くる|いく|ほしい|もらう|くれる|あげる)$/.test(next1)) {
      construction = '〜' + s.slice(-1) + next1;
      form ||= `${tok.b} → ${s} + ${next1}`;
      note = /^い/.test(next1) ? 'Действие в процессе или сохраняющийся результат.' :
        next1.startsWith('しま') ? 'Завершение действия или оттенок сожаления.' :
        next1 === 'おく' ? 'Сделать заранее.' :
        next1 === 'みる' ? 'Попробовать сделать.' :
        'Развитие или направленность действия.';
      withoutEnding = `Без «${next1}» остаётся базовое действие «${tok.b}».`;
    } else if (!construction && /^(かも)$/.test(next1) && /^しれ/.test(next2)) {
      construction = '〜かもしれない';
      form ||= `${tok.b || s} + かもしれない`;
      note = 'Вероятность: «возможно / может быть».';
      withoutEnding = `Без «かもしれない» фраза звучит как прямое утверждение «${tok.b || s}», а не предположение.`;
    } else if (!construction && /^(よう|おう)$/.test(next1) && next2 === 'と' && /^す/.test(para.t[tIdx + 3]?.s || '')) {
      construction = '〜ようとする';
      form ||= `${tok.b || s} + ようとする`;
      note = 'Попытка или намерение совершить действие.';
      withoutEnding = `Без «ようとする» остаётся сам факт «${tok.b || s}», без оттенка попытки.`;
    } else if (!construction && tok?.b && /[てで]$/.test(s) && next1 === 'も' && /^(いい|よい|構わない)/.test(next2)) {
      construction = '〜てもいい';
      form ||= `${tok.b} → ${combo3}`;
      note = 'Разрешение или допущение: «можно / даже если».';
      withoutEnding = `Без «てもいい» нет оттенка разрешения для «${tok.b}».`;
    }
  }

  if (!note && !tok?.b) note = ({
    は: 'Тема или противопоставление. Как частица читается わ.',
    が: 'Возможные роли — подлежащее, выделение или связь двух частей со значением «но».',
    を: 'Обычно прямое дополнение, также путь движения. Читается お.',
    に: 'Цель, адресат, время или место существования.',
    で: 'Место действия, средство или форма связки.',
    の: 'Связь существительных, номинализация или субъект внутри определения.',
    と: 'Цитата, совместность, перечисление или условие.',
    へ: 'Направление. Как частица читается え.',
    も: 'Присоединение: «тоже, также, даже».',
    から: 'Причина («так как») или исходная точка («от»).',
    まで: 'Предел во времени или пространстве («до»).',
    ので: 'Объективная причина («поскольку»).',
    のに: 'Уступка / обманутое ожидание («хотя, несмотря на»).',
    けど: 'Разговорный союз: «но, хотя, а...».',
    けれど: 'Союз «но, хотя».'
  })[s] || '';

  if (tok?.b && (!note || !withoutEnding)) {
    let extraNote = '';
    if (/(かった|くなかった)$/.test(s)) {
      construction ||= '〜かった';
      extraNote = s.endsWith('なかった') ? 'Прошедшее отрицание прилагательного/предиката.' : 'Прошедшее время на -かった (прилагательное или たい/ない).';
      withoutEnding ||= `Без окончания времени форма сводится к настоящему виду «${tok.b}».`;
    } else if (/(ながら)$/.test(s)) {
      construction ||= '〜ながら';
      extraNote = 'Одновременное действие: «делая это / в то же время».';
      withoutEnding ||= `Без «ながら» действие «${tok.b}» не связано с параллельным фоном.`;
    } else if (/(たら|だら)$/.test(s)) {
      construction ||= '〜たら';
      extraNote = 'Условное или временное значение: «если / когда сделает».';
      withoutEnding ||= `Без «たら» «${tok.b}» остаётся фактом, а не условием.`;
    } else if (/(れば|ば)$/.test(s) && s !== 'ことば') {
      construction ||= '〜ば';
      extraNote = 'Условная форма: «если / стоит только...».';
      withoutEnding ||= `Без «ば» «${tok.b}» не выражает условие.`;
    } else if (s.endsWith('ない') || s.endsWith('なかった')) {
      construction ||= s.endsWith('なかった') ? '〜なかった' : '〜ない';
      extraNote = s.endsWith('なかった') ? 'Прошедшая отрицательная форма («не делал»).' : 'Отрицательная форма («не...»).';
      withoutEnding ||= `Без отрицания смысл меняется на утвердительный «${tok.b}».`;
    } else if (/(ます|ました|ません|ましょう)$/.test(s)) {
      construction ||= '〜ます';
      extraNote = s.endsWith('ません') ? 'Вежливое отрицание.' : s.endsWith('ました') ? 'Вежливое прошедшее время.' : 'Вежливая форма.';
      withoutEnding ||= `Без вежливого окончания остаётся нейтральная/разговорная основа «${tok.b}».`;
    } else if (s.endsWith('たい') || s.endsWith('たかった')) {
      construction ||= s.endsWith('たかった') ? '〜たかった' : '〜たい';
      extraNote = 'Желание совершить действие («хочу / хотелось»).';
      withoutEnding ||= `Без суффикса желания «${tok.b}» описывает само действие, а не желание.`;
    } else if (/(られ|れた|れる|され|せた|せる)/.test(s) && s !== tok.b) {
      construction ||= /(させ|せ)/.test(s) ? '〜させる' : '〜られる / страд.';
      extraNote = /(させ|せ)/.test(s) ? 'Побудительный залог («заставить / позволить») или форма от нему же.' : 'Страдательный залог («подвергся действию») или потенциальная/вежливая форма.';
      withoutEnding ||= `Без залогового суффикса «${tok.b}» описывает прямое действие субъекта.`;
    } else if (/[てで]$/.test(s)) {
      construction ||= 'форма на て／で';
      extraNote = 'Соединительная форма (последовательность действий, причина или связка со вспомогательным глаголом).';
      withoutEnding ||= `Без «て/で» «${tok.b}» не связывается со следующей частью фразы.`;
    } else if (/[ただ]$/.test(s) && s !== tok.b) {
      construction ||= '〜た / прош.';
      extraNote = 'Прошедшее время или завершённый признак перед существительным.';
      withoutEnding ||= `Без «た/だ» «${tok.b}» не сдвинуто в прошлое / завершённость.`;
    } else if (/[っん]$/.test(s)) {
      extraNote = 'Основа с изменением звука перед следующим окончанием.';
    } else if (s !== tok.b) {
      extraNote = 'Изменённая форма слова для связи в предложении.';
    }
    if (!note && extraNote) note = extraNote;
    else if (!withoutEnding && tok?.b && s !== tok.b) {
      withoutEnding = `Словарная основа: «${tok.b}» (без суффиксов наклонения, залога или времени).`;
    }
  }
  return { form, note, construction, withoutEnding };
}

function classifyPartTargets(deck, testedList = []) {
  const all = deck?.targetKanji || [];
  const testedSet = new Set(testedList);
  const validGroupChars = new Set();
  for (const g of deck?.groups || []) {
    if (Array.isArray(g.kanjiList) && new Set(g.kanjiList).size === g.kanjiList.length &&
        g.kanjiBreakdown?.map((k) => k.reading).join('') === g.correct) {
      for (const c of g.kanjiList) validGroupChars.add(c);
    }
  }
  const partQuestionChars = new Set();
  for (const q of deck?.questions || []) {
    if (q.source !== 'part') continue;
    if ((q.type === 'transfer_reading' || (q.type === 'meaning' && q.correct)) && q.ch) {
      partQuestionChars.add(q.ch);
    }
  }
  const tested = [];
  const seenOnly = [];
  const unreliable = [];
  for (const ch of all) {
    if (testedSet.has(ch)) tested.push(ch);
    else if (validGroupChars.has(ch) || partQuestionChars.has(ch)) seenOnly.push(ch);
    else unreliable.push(ch);
  }
  return { tested, seenOnly, unreliable };
}

// The configured quota remains a ceiling, including zero. No limits on the
// separate dictionary review screen are changed here.
export function checkpointLoad(deck, settings = {}, postponed = 0) {
  const partChars = deck.partChars || 0;
  const adaptiveLoad = !!settings.adaptiveLoad && partChars>0;
  const reviewCeiling = Math.min(3,Math.max(0,Math.floor(Number(settings.reviewQuota ?? 3)) || 0));
  const dense = deck.targetKanji.length - postponed >= 14;
  // Questions moved to tomorrow leave room for yesterday's words, within the manual ceiling.
  const sizeLimit = !adaptiveLoad || postponed >= 2 ? 3 : partChars < 200 ? 1 : partChars < 350 ? 2 : 3;
  const densityLimit = dense ? (adaptiveLoad ? 1 : settings.checkpointMode==='short' ? 3 : 2) : 3;
  return {adaptiveLoad,partChars,merged:!!deck.merged,reviewCeiling,
    reviewLimit:Math.min(reviewCeiling,sizeLimit,densityLimit)};
}

// A checkpoint prioritizes new material. The separate SRS screen keeps its size limit.
function shortCheckpointSession(deck, settings = {}, states = new Map(), step = 0) {
  const now = Number(settings.now) || Date.now();
  const hintSurfaces = new Set();
  const hintChars = new Set();
  for (const h of Object.values(settings.hints || {})) {
    if (!h?.surface) continue;
    if (h.last && now - h.last > 7 * 86400000) continue;
    hintSurfaces.add(h.surface);
    if (h.form) hintSurfaces.add(h.form);
    for (const c of h.surface) if (/\p{Script=Han}/u.test(c)) hintChars.add(c);
  }
  const origTargetSet = new Set(deck.targetKanji || []);
  const remaining = new Set(deck.targetKanji || []);
  const usedWords = new Set();
  const usedChars = new Set();
  const readings = [];

  const validGroups = (deck.groups || []).filter((q) =>
    Array.isArray(q.kanjiList) &&
    new Set(q.kanjiList).size === q.kanjiList.length &&
    q.kanjiBreakdown?.map((k) => k.reading).join('') === q.correct
  );
  const partSingles = (deck.questions || []).filter((q) => q.source === 'part' && q.type === 'transfer_reading');

  const scoreCandidate = (cand) => {
    const word = cand.word || cand.transferWord || cand.ch || '';
    const targets = cand.kanjiList
      ? cand.kanjiList.filter((c) => remaining.has(c))
      : (remaining.has(cand.ch) ? [cand.ch] : []);
    if (!targets.length) return -9999;
    const exactHint = hintSurfaces.has(word);
    const hintHit = targets.some((c) => hintChars.has(c));
    const maxOcc = Math.max(0, ...targets.map((c) => deck.occMap?.get?.(c)?.count || 0));
    const multiTargetBonus = targets.length >= 2 ? 80 + targets.length * 10 : 0;
    const isCompoundWord = [...word].length >= 2;
    return (exactHint ? 400 : hintHit ? 200 : 0) +
      multiTargetBonus +
      (maxOcc >= 2 ? 40 : 0) +
      (cand.fromNovel && isCompoundWord ? 25 : 0) +
      (((cand.ch?.codePointAt?.(0) || 0) + step) % 7);
  };

  const tryPickReading = (allowPartnerOverlap) => {
    while (readings.length < 3 && remaining.size > 0) {
      const pool = [];
      for (const g of validGroups) {
        const targets = g.kanjiList.filter((c) => remaining.has(c));
        if (!targets.length) continue;
        pool.push({ ...g, targets, _sc: scoreCandidate(g) });
      }
      for (const s of partSingles) {
        if (!remaining.has(s.ch)) continue;
        pool.push({ ...s, targets: [s.ch], _sc: scoreCandidate(s) });
      }
      if (!pool.length) break;
      pool.sort((a, b) => b._sc - a._sc);
      const best = pool.find((cand) => {
        const word = cand.word || cand.transferWord || cand.ch;
        if (!word || usedWords.has(word)) return false;
        const wordHan = [...word].filter((c) => /\p{Script=Han}/u.test(c));
        if (cand.targets.some((c) => usedChars.has(c))) return false;
        if (!allowPartnerOverlap && wordHan.some((c) => usedChars.has(c))) return false;
        return true;
      });
      if (!best) break;
      const { _sc, ...clean } = best;
      const word = clean.word || clean.transferWord || clean.ch;
      readings.push(clean);
      usedWords.add(word);
      for (const c of clean.targets) remaining.delete(c);
      for (const c of word) if (/\p{Script=Han}/u.test(c)) usedChars.add(c);
    }
  };
  tryPickReading(false);
  if (readings.length < 3 && remaining.size > 0) tryPickReading(true);

  const reviews = [];
  const quota = deck.load.reviewLimit;
  for (const ch of deck.reviewKanji || []) {
    if (reviews.length >= quota) break;
    if (usedChars.has(ch)) continue;
    const s = states.get(ch);
    const wantMeaning = s?.retrySkill ? s.retrySkill === 'meaning' : s?.lastSkill === 'reading';
    const options = (deck.questions || []).filter((q) => {
      if (q.source !== 'srs' || q.ch !== ch) return false;
      const w = q.word || q.transferWord || q.ch;
      if (usedWords.has(w)) return false;
      return ![...w].some((c) => /\p{Script=Han}/u.test(c) && usedChars.has(c));
    });
    if (!options.length) continue;
    const picked = options.find((q) => q.exactRetry)
      || options.find((q) => (q.type === 'meaning') === wantMeaning)
      || options.find((q) => q.type !== 'meaning')
      || options[0];
    reviews.push(picked);
    const w = picked.word || picked.transferWord || picked.ch;
    usedWords.add(w);
    for (const c of w) if (/\p{Script=Han}/u.test(c)) usedChars.add(c);
  }

  const flex = [];
  if (readings.length + reviews.length < 7) {
    const mPool = (deck.questions || []).filter((q) => {
      if (q.source !== 'part' || q.type !== 'meaning' || !q.correct) return false;
      const w = q.word || q.transferWord || q.ch;
      if (!w || usedWords.has(w)) return false;
      return ![...w].some((c) => /\p{Script=Han}/u.test(c) && usedChars.has(c));
    });
    mPool.sort((a, b) => {
      const aw = a.word || a.transferWord || a.ch;
      const bw = b.word || b.transferWord || b.ch;
      const asc = (hintSurfaces.has(aw) ? 100 : 0) + (a.phrase ? 40 : 0) + (a.fromNovel ? 20 : 0);
      const bsc = (hintSurfaces.has(bw) ? 100 : 0) + (b.phrase ? 40 : 0) + (b.fromNovel ? 20 : 0);
      return bsc - asc;
    });
    if (mPool[0]) {
      const m = mPool[0];
      flex.push(m);
      const w = m.word || m.transferWord || m.ch;
      usedWords.add(w);
      for (const c of w) if (/\p{Script=Han}/u.test(c)) usedChars.add(c);
    }
  }

  const questions = [...readings, ...reviews, ...flex];
  const testedTargets = new Set();
  for (const q of [...readings, ...flex]) {
    if (Array.isArray(q.targets)) {
      for (const c of q.targets) if (origTargetSet.has(c)) testedTargets.add(c);
    } else if (q.ch && origTargetSet.has(q.ch)) {
      testedTargets.add(q.ch);
    }
  }
  const allPartTargets = deck.targetKanji || [];
  const untested = allPartTargets.filter((c) => !testedTargets.has(c));
  const testedArr = allPartTargets.filter((c) => testedTargets.has(c));

  return {
    ...deck,
    questions,
    targetKanji: testedArr,
    deferred: [],
    untested,
    allPartTargets,
    targetBreakdown: classifyPartTargets(deck, testedArr),
    reviewKanji: reviews.map((q) => q.ch),
    meaningCount: flex.length,
    readingCount: readings.length,
    compoundTypingCount: readings.filter((q) => q.source === 'compound').length,
    synthesisCount: 0,
    mode: 'short'
  };
}

export function extendedPartSession(deck, settings = {}, states = new Map(), step = 0, excludeKanji = new Set()) {
  const remaining = (deck?.targetKanji || []).filter((c) => !excludeKanji.has(c));
  if (!remaining.length) {
    return {
      ...deck,
      questions: [],
      targetKanji: [],
      deferred: [],
      untested: [],
      allPartTargets: deck?.targetKanji || [],
      targetBreakdown: classifyPartTargets(deck, []),
      reviewKanji: [],
      meaningCount: 0,
      readingCount: 0,
      compoundTypingCount: 0,
      synthesisCount: 0,
      mode: 'extended'
    };
  }
  const remSet = new Set(remaining);
  const subDeck = {
    ...deck,
    targetKanji: remaining,
    reviewKanji: [],
    questions: (deck.questions || []).filter((q) => q.source === 'part' && remSet.has(q.ch)),
    groups: (deck.groups || []).filter((g) => Array.isArray(g.kanjiList) && g.kanjiList.some((c) => remSet.has(c)))
  };
  const res = checkpointSession(subDeck, { ...settings, checkpointMode: 'full', reviewQuota: 0 }, states, step);
  return {
    ...res,
    allPartTargets: deck.targetKanji || [],
    targetBreakdown: classifyPartTargets(subDeck, res.targetKanji),
    mode: 'extended'
  };
}

export const CHECKPOINT_MAX = 8;
export function checkpointSession(deck, settings = {}, states = new Map(), step = 0) {
  deck = {...deck,load:checkpointLoad(deck,settings)};
  if (settings?.checkpointMode === 'short') {
    return shortCheckpointSession(deck, settings, states, step);
  }
  const now = Number(settings.now) || Date.now();
  const remaining = new Set(deck.targetKanji);
  const readings = [], meanings = [], reviews = [], deferred = [], postponed = [];
  const used = new Set();
  const opened = q => openedRecently(settings,q.word || q.transferWord || q.ch,now);
  const groups = (deck.groups || []).filter(q =>
    new Set(q.kanjiList).size === q.kanjiList.length &&
    q.kanjiBreakdown.map(k=>k.reading).join('') === q.correct);
  const later = (q,targets) => {
    const word = q.word || q.transferWord, whole = targets.length > 1;
    targets.forEach((ch,i) => {
      remaining.delete(ch);
      postponed.push({ch,word,review:i ? null : {word,wordReading:q.wordReading || (q.kanjiList ? q.correct : q.transferReading),
        phrase:q.phrase || '',gloss:q.wordMeaning || q.transferMeaning || '',transfer:!q.fromNovel,
        partSource:q.partSource,skill:'reading',correct:false,partial:false,assisted:false,opened:true,
        ...(whole || q.kanjiList ? {wholeOnly:true,reading:q.correct,acceptedReadings:[q.correct],
          ...(whole ? {groupRetry:true,groupTargets:targets} : {})} :
          {wholeOnly:!!q.wholeOnly,reading:q.correct,acceptedReadings:q.acceptedReadings})}});
    });
  };
  for (const q of groups) {
    const targets = q.kanjiList.filter(c => remaining.has(c));
    if (targets.length > 1 && opened(q)) later(q,targets);
  }
  for (const ch of [...remaining]) {
    const forms = deck.questions.filter(q => q.source === 'part' && q.ch === ch && q.type === 'transfer_reading');
    const seen = forms.filter(opened);
    if (seen.length) later(seen.find(q=>q.fromNovel) || seen[0],[ch]);
  }
  deck.load = checkpointLoad(deck,settings,postponed.length);
  // Prefer words that cover multiple new characters without reusing a target.
  for (const q of groups) {
    const targets = q.kanjiList.filter(c => remaining.has(c));
    if (targets.length < 2 || q.kanjiList.some(c => used.has(c))) continue;
    readings.push({...q, targets});
    for (const c of targets) remaining.delete(c);
    for (const c of q.kanjiList) used.add(c);
  }
  const singles = deck.questions.filter(q => q.source === 'part');
  for (const ch of remaining) {
    const forms = singles.filter(q => q.ch === ch && q.type === 'transfer_reading');
    const rank = q => (q.fromNovel ? 1 : 0) - 3 * Number([...q.transferWord].some(c=>used.has(c)));
    const best = forms.sort((a,b)=>rank(b)-rank(a)).find(q =>
      !readings.some(r => (r.word || r.transferWord) === q.transferWord));
    if (best) {
      readings.push({...best,targets:[ch]});
      used.add(ch);
    } else {
      const meaning = singles.find(q => q.ch === ch && q.type === 'meaning');
      if (meaning) meanings.push(meaning);
      else if (forms.length) readings.push({...forms[0],targets:[ch]});
      else deferred.push(ch);
    }
  }
  const n = deck.targetKanji.length - postponed.length;
  const count = Math.min(n, Math.max(3, Math.min(5, Math.ceil(n/3))));
  const waiting = new Set(postponed.map(x=>x.ch));
  const candidates = singles.filter(q=>q.type === 'meaning' && !meanings.includes(q) && !waiting.has(q.ch) && !opened(q));
  for (let i=0; i<candidates.length && meanings.length<count; i++)
  {
    const candidate = candidates[(i+step)%candidates.length];
    if (!meanings.some(q=>q.transferWord===candidate.transferWord)) meanings.push(candidate);
  }

  const reserved = new Set(deck.targetKanji);
  for (const q of [...readings,...meanings]) for (const c of q.word || q.transferWord) reserved.add(c);
  const quota = deck.load.reviewLimit;
  for (const ch of deck.reviewKanji) {
    if (reviews.length >= quota) break;
    const s = states.get(ch);
    const wantMeaning = s?.retrySkill ? s.retrySkill === 'meaning' : s?.lastSkill === 'reading';
    const options = deck.questions.filter(q => q.source === 'srs' && q.ch === ch &&
      ![...q.transferWord].some(c => reserved.has(c)));
    const q = options.find(q => (q.type === 'meaning') === wantMeaning) || options[0];
    if (!q) continue;
    reviews.push(q);
    for (const c of q.transferWord) reserved.add(c);
  }
  // The everyday checkpoint is bounded. Characters left out stay new and return with their next word.
  if (settings.checkpointMode === 'full') {
    const room = Math.max(0,CHECKPOINT_MAX - reviews.length);
    meanings.length = Math.min(meanings.length,Math.max(2,room - readings.length));
    readings.length = Math.min(readings.length,room - meanings.length);
  }
  const asked = new Set([...readings.flatMap(q=>q.targets),...meanings.map(q=>q.ch)]);
  const skipped = new Set([...deferred,...postponed.map(x=>x.ch)]);
  const testedFull = deck.targetKanji.filter(c => settings.checkpointMode === 'full' ? asked.has(c) : !skipped.has(c));
  return {...deck, questions:[...meanings,...readings,...reviews],
    targetKanji:testedFull, deferred, postponed,
    allPartTargets: deck.targetKanji,
    targetBreakdown: classifyPartTargets(deck, testedFull),
    reviewKanji:reviews.map(q=>q.ch), meaningCount:meanings.length, readingCount:readings.length,
    compoundTypingCount:readings.filter(q=>q.source==='compound').length, synthesisCount:0, mode:'full'};
}

// Only localize a wrong answer if a single kana substitution has an unambiguous
// owner. A missing or extra kana can shift every subsequent boundary.
export function readingResults(q) {
  if (!q.targets || q.isRetry) return [];
  const group = q.type === 'compound_typing';
  const parts = group ? q.kanjiBreakdown : [{ch:q.ch,reading:q.correct}];
  let changed = -1;
  if (group && !q.isCorrect && q.typedAnswer?.length === q.correct.length) {
    const diff = [...q.correct].map((c,i)=>c===q.typedAnswer[i] ? -1 : i).filter(i=>i>=0);
    if (diff.length === 1) changed = diff[0];
  }
  let offset = 0;
  const results = [];
  for (const {ch,reading} of parts) {
    const start = offset;
    offset += reading.length;
    if (!q.targets.includes(ch)) continue;
    const uncertain = group && !q.isCorrect && changed < 0;
    const correct = q.isCorrect || (changed >= 0 && (changed < start || changed >= offset));
    const assisted = q.alternate || (q.assistedTargets ? q.assistedTargets.includes(ch) : q.assisted);
    results.push({ch, reading, correct, uncertain, assisted:!!assisted});
  }
  return results;
}

// Combine observations before scheduling. A kanji can advance at most once.
export function checkpointObservations(queue, ch) {
  const observations = [];
  for (const q of queue) {
    if (q.isRetry || !q.answered) continue;
    const evidence = {
      word:q.word || q.transferWord, wordReading:q.wordReading || q.transferReading,
      senseVersion:q.senseVersion, phrase:q.phrase || '', gloss:q.wordMeaning || q.transferMeaning || '',
      wholeOnly:!!q.wholeOnly, transfer:!q.fromNovel, acceptedReadings:q.acceptedReadings,
      partSource:q.partSource, groupRetry:q.groupRetry, groupTargets:q.groupTargets
    };
    if (q.targets) {
      const hit = readingResults(q).find(k => k.ch === ch);
      if (hit) {
        // The first target owns a single whole-word review, never a made-up per-kanji miss.
        const groupRetry = hit.uncertain && !q.assisted && ch === q.targets[0];
        observations.push({...evidence,...hit,skill:'reading',
          ...(groupRetry ? {groupRetry:true,groupTargets:q.targets,wholeOnly:true,reading:q.wordReading} : {})});
      }
    } else if (q.source !== 'compound' && q.ch === ch) {
      observations.push({...evidence,skill:q.type === 'meaning' ? 'meaning':'reading',correct:q.isCorrect,
        partial:q.partial,assisted:!!q.assisted,reading:q.correct});
    }
  }
  return observations;
}

// The kanji is a scheduling bucket. Evidence belongs to a word, pronunciation and skill.
function evidenceKey(o) {
  return JSON.stringify([o.word, o.wordReading, o.skill, o.skill === 'meaning' ? o.gloss : o.reading]);
}

// Each checkpoint staggers misses, counting an ambiguous compound only once.
export function checkpointRetryDelays() {
  let failures = 0;
  return observations => {
    const miss = observations.some(o=>!o.assisted && !o.correct && !o.partial && (!o.uncertain || o.groupRetry));
    if (!miss || ++failures <= 2) return 6;
    return failures === 3 ? 24 : 48;
  };
}

export function scheduleCheckpoint(prev, observations, context) {
  const {now,studyStep} = context;
  const assistedCount = observations.filter(o=>o.assisted).length;
  observations = observations.filter(o=>!o.assisted);
  if (!observations.length && assistedCount && prev.nextReviewAt > now) {
    return {updated:{...prev,assistedCount:(prev.assistedCount || 0)+assistedCount},cleanPass:false,neutral:true};
  }
  const failed = observations.find(o=>!o.correct && !o.partial && !o.uncertain && !o.groupRetry);
  const partial = observations.some(o=>o.partial);
  const uncertain = observations.some(o=>o.uncertain || (o.groupRetry && !o.correct));
  const cleanPass = !!observations.length && !failed && !partial && !uncertain;
  let updated = applyKanjiSrsResult(prev,{...context,cleanPass});
  // An ambiguous compound cannot tell us which character was forgotten.
  if (failed) updated.nextReviewStep = null; // enforce the six-hour delay across sessions
  if (!cleanPass && !failed) {
    updated = {...prev,firstChapterId:updated.firstChapterId,firstPartStart:updated.firstPartStart,
      nextReviewStep:null,nextReviewAt:now + (partial ? 3600000 : 600000),
      lastTestedStep:studyStep,updatedAt:now,status:prev.status || 'learning'};
  }
  updated.pending = false;
  updated.readings = {...prev.readings};
  updated.wordSkills = {...prev.wordSkills};
  updated.assistedCount = (prev.assistedCount || 0) + assistedCount;
  const open = new Map((prev.openReviews || []).map(o=>[evidenceKey(o),o]));
  updated.retrySkill = failed?.skill || (uncertain ? 'reading' : partial ? 'meaning' :
    prev.retrySkill || '');
  for (const o of observations) {
    if (o.uncertain && !o.groupRetry) continue;
    if (o.word && o.wordReading) {
      const key = evidenceKey(o);
      const old = updated.wordSkills[key] || {};
      updated.wordSkills[key] = {attempts:(old.attempts || 0)+1,hits:(old.hits || 0)+Number(o.correct),last:now};
      if (!o.correct) open.set(key,{...o, due:now + (o.partial ? 1 : (context.retryDelayHours || 6))*3600000});
      else if (now >= (open.get(key)?.due || 0)) open.delete(key);
    }
    if (o.correct) updated.lastSkill = o.skill;
    if (o.skill === 'meaning') {
      updated.meaningStats = gradeWord({skills:{meaning:prev.meaningStats}},'meaning',
        o.partial ? 'partial' : o.correct,now).skills.meaning;
    } else {
      updated.lastWord = o.word;
      if (o.wholeOnly) continue;
      const old = updated.readings[o.reading] || {};
      if (old.step === studyStep) continue;
      updated.readings[o.reading] = {step:studyStep,streak:o.correct ? (old.streak || 0)+1 : 0,
        attempts:(old.attempts || 0)+1,hits:(old.hits || 0)+Number(o.correct),
        transferHits:(old.transferHits || 0)+Number(o.transfer && o.correct)};
    }
  }
  if (uncertain || failed?.skill === 'reading') {
    updated.lastWord = observations.find(o=>o.skill==='reading')?.word;
    updated.retrySkill = 'reading';
  }
  if (cleanPass && observations.some(o=>o.skill==='meaning') && observations.some(o=>o.skill==='reading'))
    updated.lastSkill = 'meaning'; // next time, test transfer to a different word
  updated.openReviews = [...open.values()].sort((a,b)=>a.due-b.due);
  if (open.size) {
    updated.retrySkill = updated.openReviews[0].skill;
    if (updated.openReviews.some(o=>!o.groupRetry)) {
      updated.status = 'learning';
      updated.srsBox = 0;
    } else if (uncertain) {
      updated.status = prev.status || 'learning';
      updated.srsBox = prev.srsBox || 0;
    }
    updated.nextReviewStep = null;
    updated.nextReviewAt = Math.max(now + 600000, updated.openReviews[0].due);
  } else if (cleanPass) {
    updated.retrySkill = '';
    // A whole-word reading and a meaning alone cannot establish a character reading.
    if (updated.status === 'known' && !Object.values(updated.readings).some(r=>r.streak >= 2)) {
      updated.status = 'learning';
      if (!observations.every(o=>o.wholeOnly)) updated.retrySkill = 'reading';
    }
  }
  return {updated,cleanPass,neutral:!observations.length};
}

export function selectFuriganaProbes(tokens = [], { max = 3, isEligible, priorityOf, keyOf } = {}) {
  if (!Array.isArray(tokens) || max <= 0) return new Set();
  const byKey = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || (isEligible && !isEligible(tok, i))) continue;
    const key = keyOf ? keyOf(tok, i) : (tok.b || tok.s || String(i));
    if (byKey.has(key)) continue;
    const prio = priorityOf ? Number(priorityOf(tok, i)) || 0 : 0;
    byKey.set(key, { idx: i, prio });
  }
  const ranked = [...byKey.values()].sort((a, b) => b.prio - a.prio || a.idx - b.idx);
  return new Set(ranked.slice(0, max).map((x) => x.idx));
}

export function pickNextSceneProbeParagraph(chapter, afterParaIdx = 0, usedIndices = new Set()) {
  const paras = chapter?.paragraphs || [];
  if (!paras.length) return null;
  const used = usedIndices instanceof Set ? usedIndices : new Set(usedIndices || []);
  const start = Math.max(0, Number(afterParaIdx) || 0);
  if (start >= paras.length) return null;

  const plainOf = (p) => (p?.t || []).map((t) => t.s || '').join('').trim();
  const countKanji = (s) => (s.match(/[\u4E00-\u9FFF\u3400-\u4DBF]/g) || []).length;

  let fallback = null;
  for (let idx=start; idx<paras.length; idx++) {
    if (used.has(idx)) continue;
    const para = paras[idx];
    const text = plainOf(para);
    const kCount = countKanji(text);
    if (kCount >= 2 && text.length >= 25 && text.length <= 220) {
      return { pIdx: idx, para, text };
    }
    if (!fallback && kCount >= 1 && text.length >= 10) {
      fallback = { pIdx: idx, para, text };
    }
  }
  return fallback;
}

export function sceneProbeHistory(settings, chapterId) {
  const used = new Set(settings.probedParagraphs?.[chapterId] || []);
  for (const row of settings.sceneProbes || []) if (row.chapterId === chapterId) used.add(row.pIdx);
  return used;
}

export function summarizeSceneProbes(probes = [], now = new Date()) {
  const list = Array.isArray(probes) ? probes : [];
  const todayKey = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
  const causeCounts = new Map();
  let scoreSum = 0;
  let todayDone = 0;
  for (const p of list) {
    if (!p) continue;
    scoreSum += Number(p.score) || 0;
    if (p.day === todayKey) todayDone++;
    for (const c of p.causes || []) {
      if (!c) continue;
      causeCounts.set(c, (causeCounts.get(c) || 0) + 1);
    }
  }
  let topCause = '';
  let topCount = 0;
  for (const [cause, cnt] of causeCounts.entries()) {
    if (cnt > topCount) {
      topCause = cause;
      topCount = cnt;
    }
  }
  return {
    count: list.length,
    avgScore: list.length ? Number((scoreSum / list.length).toFixed(2)) : 0,
    topCause,
    todayDone,
    recent: list.slice(-5).reverse()
  };
}

export function makeStudyEvent(fields = {}, now = Date.now()) {
  const ts = typeof fields.ts === 'number' ? fields.ts : now;
  const d = new Date(ts);
  const day = fields.day || [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');
  const rawMs = typeof fields.ms === 'number' && Number.isFinite(fields.ms) ? Math.round(fields.ms) : undefined;
  const ms = rawMs !== undefined ? Math.max(0, Math.min(180000, rawMs)) : undefined;
  const ev = { ts, day, kind: fields.kind || 'unknown' };
  const keys = [
    'chapterId', 'partIdx', 'mode', 'word', 'reading', 'kanji', 'skill',
    'wordKey','pIdx','tIdx','sentenceStart','samePlace','places','localExample','localSense',
    'helpType','helpOffered','version', 'quizId', 'adaptiveLoad', 'partChars', 'merged', 'reviewCeiling', 'reviewLimit',
    'reviewCount', 'mainCount', 'retryCount', 'partStart', 'partEnd', 'quizSource', 'durationMs',
    'sourceOrigin', 'firstExposure', 'isReturn', 'isRetry', 'assisted', 'disputed', 'result', 'score', 'causes'
  ];
  for (const k of keys) {
    if (fields[k] !== undefined && fields[k] !== '' && fields[k] !== null) {
      ev[k] = fields[k];
    }
  }
  if (ms !== undefined) ev.ms = ms;
  return ev;
}

export function summarizeIndependentReading(events = [], kanjiStates = new Map(), { windowDays = 7, now = Date.now() } = {}) {
  const list = Array.isArray(events) ? events : [];
  const since = now - windowDays * 86400000;
  const recent = list.filter((e) => e && (e.ts || 0) >= since);

  const difficultFirstSeen = new Map();
  const noteDifficult = (key, ts) => {
    if (!key) return;
    const prev = difficultFirstSeen.get(key);
    if (prev === undefined || ts < prev) difficultFirstSeen.set(key, ts);
  };

  for (const st of kanjiStates?.values?.() || []) {
    for (const o of st?.openReviews || []) {
      const k = o?.word || st.ch;
      noteDifficult(k, (o?.due || now) - 6 * 3600000);
    }
  }

  for (const ev of list) {
    const k = ev.word || ev.kanji;
    if (!k) continue;
    if (ev.kind === 'lookup' || ev.kind === 'probe_reveal') {
      noteDifficult(k, ev.ts || 0);
    } else if ((ev.kind === 'quiz_answer' || ev.kind === 'word_recall') && !ev.disputed && (ev.result === false || ev.result === 'unknown' || ev.result === 'partial' || ev.assisted)) {
      noteDifficult(k, ev.ts || 0);
    }
  }

  const returnOutcome = new Map();
  let indepQuizHits = 0;
  let indepQuizTotal = 0;
  let msSum = 0;
  let msCount = 0;
  let kanaRecognizedHits = 0;
  let kanaRecognizedTotal = 0;
  let audioPlays = 0;

  for (const ev of recent) {
    if (ev.kind === 'kana_check') {
      kanaRecognizedTotal++;
      if (ev.result === true) kanaRecognizedHits++;
      continue;
    }
    if (ev.kind === 'audio_play') {
      audioPlays++;
      continue;
    }
    if ((ev.kind === 'quiz_answer' || ev.kind === 'word_recall') && !ev.isRetry && !ev.disputed) {
      if (!ev.assisted) {
        indepQuizTotal++;
        if (ev.result === true) indepQuizHits++;
        if (typeof ev.ms === 'number' && ev.ms > 0) {
          msSum += ev.ms;
          msCount++;
        }
      }
      const k = ev.word || ev.kanji;
      const firstTs = k ? difficultFirstSeen.get(k) : undefined;
      const isDelayedReturn = ev.isReturn || (firstTs !== undefined && (ev.ts || 0) > firstTs + 600000);
      if (k && firstTs !== undefined && isDelayedReturn) {
        if (ev.result === true && !ev.assisted) returnOutcome.set(k, 'independent');
        else if (ev.assisted) returnOutcome.set(k, 'assisted');
        else returnOutcome.set(k, 'open');
      }
    }
  }

  const recentDifficult = new Set();
  for (const [k, ts] of difficultFirstSeen.entries()) {
    if (ts >= since || returnOutcome.has(k)) recentDifficult.add(k);
  }
  for (const st of kanjiStates?.values?.() || []) {
    for (const o of st?.openReviews || []) {
      const k = o?.word || st.ch;
      if (k) recentDifficult.add(k);
    }
  }

  let independentHits = 0;
  let withHelp = 0;
  let stillOpen = 0;
  let pendingReturn = 0;
  for (const k of recentDifficult) {
    const out = returnOutcome.get(k);
    if (out === 'independent') independentHits++;
    else if (out === 'assisted') withHelp++;
    else if (out === 'open') stillOpen++;
    else pendingReturn++;
  }

  return {
    windowDays,
    totalDifficult: recentDifficult.size,
    independentHits,
    withHelp,
    stillOpen,
    pendingReturn,
    indepQuizHits,
    indepQuizTotal,
    avgResponseMs: msCount ? Math.round(msSum / msCount) : 0,
    kanaRecognizedHits,
    kanaRecognizedTotal,
    audioPlays,
    windowEvents: recent.length,
    totalEvents: list.length
  };
}

export function summarizeQuizOutcomeLine(queue = [], kanjiStates = new Map(), events = [], now = Date.now()) {
  const firstTries = (queue || []).filter((q) => !q.isRetry && q.answered && !q.disputed);
  if (!firstTries.length) return 'В этой проверке нет оцениваемых ответов.';

  const priorDifficult = new Set();
  for (const st of kanjiStates?.values?.() || []) {
    for (const o of st?.openReviews || []) {
      if (o?.word) priorDifficult.add(o.word);
      if (st?.ch) priorDifficult.add(st.ch);
    }
  }
  for (const ev of Array.isArray(events) ? events : []) {
    if ((ev.kind === 'lookup' || ev.kind === 'probe_reveal' || ((ev.kind === 'quiz_answer' || ev.kind === 'word_recall') && ev.result !== true)) && (ev.word || ev.kanji)) {
      if (ev.word) priorDifficult.add(ev.word);
      if (ev.kanji) priorDifficult.add(ev.kanji);
    }
  }

  const returnItems = firstTries.filter((q) => {
    const w = q.word || q.transferWord || q.ch;
    return q.source === 'srs' || q.exactRetry || priorDifficult.has(w) || (q.ch && priorDifficult.has(q.ch));
  });

  if (returnItems.length > 0) {
    const clean = returnItems.filter((q) => q.isCorrect && !q.assisted).length;
    const aided = returnItems.filter((q) => q.assisted).length;
    const missed = returnItems.filter((q) => !q.isCorrect && !q.assisted).length;
    return `Из ${returnItems.length} трудных: ${clean} сам без помощи · ${aided} с подсказкой · ${missed} пока на повторе`;
  }

  const cleanAll = firstTries.filter((q) => q.isCorrect && !q.assisted).length;
  const queued = firstTries.filter((q) => !q.isCorrect && !q.assisted).length;
  return `Самостоятельно с 1-й попытки: ${cleanAll} из ${firstTries.length}${queued ? ` · ${queued} в отложенный повтор` : ''}`;
}
