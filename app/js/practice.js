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
    if (card.ru) skills.push('meaning');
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
    const word = q.word || (q.type === 'transfer_reading' && q.transferWord) || q.ch;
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
    return (s?.lapses || 0) * 3 + (s?.pending ? 2 : 0) +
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
  const counts = new Map();
  let total = 0, mastered = 0;
  for (const para of chapter.paragraphs) for (const t of para.t) {
    if (t.p || t.g || !t.d || !/\p{Script=Han}/u.test(t.s)) continue;
    const e = dict.getEntry(t.d);
    const id = keyOf(t,e);
    const state = words.get(id);
    const reading = t.b ? e?.r : t.r || e?.r;
    if (t.uncertain || !reading || !e?.ru?.[0] || e.pos === 'pn' || state?.status === 'ignore') continue;
    total++;
    if ((!state?.reading || state.reading === reading) && (state?.status === 'known' ||
        (state?.skills?.reading?.streak >= 2 && state?.skills?.meaning?.streak >= 2))) {
      mastered++;
      continue;
    }
    if (state?.status === 'known') continue;
    if (!counts.has(id)) counts.set(id, { id, surface:t.b || t.s, reading, ru:e.ru[0], count:0 });
    counts.get(id).count++;
  }
  const list = [...counts.values()].sort((a,b) => b.count - a.count);
  const top = list.slice(0,10);
  const pct = n => total ? (100*n/total).toFixed(1) : '0';
  return { total, mastered, top, unknown:list.length, repeated:list.filter(x => x.count > 1).length,
    before:pct(mastered), after:pct(mastered + top.reduce((n,x) => n+x.count,0)) };
}

export function grammarHint(tok) {
  const s = tok.s;
  const chain = (tok.rs || []).slice().reverse();
  let form = '';
  let note = '';
  const m = s.match(/^(.+[てで])(いる|いた|います|いない|いました|しまう|しまった|おく|みる|くる|いく)$/);
  if (m && tok.b) {
    form = [tok.b, m[1], s].join(' → ');
    note = 'Форма на て／で + ' + m[2] + '. ' +
      (/^い(る|た|ま|な)/.test(m[2]) ? 'Действие в процессе или состояние после него.' :
      m[2].startsWith('しま') ? 'Завершение действия, иногда с оттенком сожаления.' :
      m[2] === 'おく' ? 'Сделать заранее.' : m[2] === 'みる' ? 'Попробовать сделать.' :
      'Направление или развитие действия.');
  } else if (tok.b && chain.length) {
    form = tok.b + ' → ' + s;
    note = chain.join(' → ');
  }
  if (!note && !tok.b) note = ({
    は: 'Тема или противопоставление. Как частица читается わ.',
    が: 'Возможные роли — подлежащее, выделение или связь двух частей со значением «но».',
    を: 'Обычно прямое дополнение, также путь движения. Читается お.',
    に: 'Цель, адресат, время или место существования.',
    で: 'Место действия, средство или форма связки.',
    の: 'Связь существительных, номинализация или субъект внутри определения.',
    と: 'Цитата, совместность, перечисление или условие.',
    へ: 'Направление. Как частица читается え.'
  })[s];
  if (!note && tok.b) {
    if (s.endsWith('ない')) note = 'Отрицательная форма.';
    else if (s.endsWith('ます')) note = 'Вежливая форма.';
    else if (s.endsWith('たい')) note = 'Желание совершить действие.';
    else if (/[っん]$/.test(s)) note = 'Основа с изменением звука перед следующим окончанием.';
  }
  return { form, note };
}
