// A word has independent recall schedules for pronunciation and meaning.
const DAYS = [1, 3, 7, 14, 30, 60, 120];

export function gradeWord(card, skill, correct, now = Date.now()) {
  const old = card.skills?.[skill] || {};
  const streak = correct ? (old.streak || 0) + 1 : 0;
  const delay = correct ? DAYS[Math.min(streak - 1, DAYS.length - 1)] * 86400000 : 600000;
  const result = { streak, due: now + delay, reps: (old.reps || 0) + 1,
    misses: (old.misses || 0) + Number(!correct), last: now };
  return { ...card, status: 'learning', skills: { ...card.skills, [skill]: result } };
}

export function wordQueue(words) {
  const tasks = [];
  for (const card of words.values()) {
    if (card.status !== 'learning') continue;
    const skills = [];
    if (card.reading && card.reading !== card.surface) skills.push('reading');
    if (card.ru || !skills.length) skills.push('meaning');
    for (const skill of skills) {
      const state = card.skills?.[skill];
      tasks.push({ card, skill, due: state?.due || 0, misses: state?.misses || 0 });
    }
  }
  return tasks.sort((a,b) => b.misses - a.misses || a.due - b.due || a.card.updatedAt - b.card.updatedAt);
}

export function sessionSize(settings) {
  return [6, 10, 16, 0].includes(settings.quizSize) ? settings.quizSize : 10;
}

// Keep the full candidate pool intact for unlimited practice. Unseen targets
// outside the session are queued when the user actually completes it.
export function shortSession(deck, settings, states, step) {
  const limit = sessionSize(settings);
  if (!limit || deck.questions.length <= limit) return deck;
  const chosen = [];
  const seen = new Set();
  const take = q => {
    if (!q || chosen.length >= limit || chosen.includes(q)) return;
    chosen.push(q);
    if (q.source !== 'compound') seen.add(q.ch);
  };
  const singles = deck.questions.filter(q => q.source !== 'compound');
  const compounds = deck.questions.filter(q => q.source === 'compound');
  const score = q => {
    const s = states.get(q.ch);
    const reading = s?.readings?.[q.correct];
    return (s?.lapses || 0) * 3 + (s?.pending ? 2 : 0) +
      (q.type === 'transfer_reading' && !reading ? 1 : 0) +
      (q.type === 'meaning' && step % 3 === 2 ? 2 : 0);
  };
  singles.sort((a,b) => score(b) - score(a));
  take(singles.find(q => q.source === 'part') || singles[0]);
  const novel = compounds.filter(q => q.compoundOrigin === 'novel');
  take(novel[0] || compounds[0]);
  for (const q of singles) {
    if (chosen.length >= Math.ceil(limit / 2)) break;
    if (q.source === 'srs' && !seen.has(q.ch)) take(q);
  }
  const synth = compounds.find(q => q.compoundOrigin === 'synthesis' && !chosen.includes(q));
  take((step % 2 && synth) || novel[1] || compounds.find(q => !chosen.includes(q)));
  for (const q of singles) if (!seen.has(q.ch)) take(q);
  for (const q of deck.questions) take(q);
  return { ...deck, questions: chosen,
    deferred: deck.targetKanji.filter(ch => !seen.has(ch)),
    targetKanji: deck.targetKanji.filter(ch => seen.has(ch)),
    reviewKanji: (deck.reviewKanji || []).filter(ch => seen.has(ch)),
    compoundTypingCount: chosen.filter(q => q.type === 'compound_typing').length,
    synthesisCount: chosen.filter(q => q.compoundOrigin === 'synthesis').length };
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
