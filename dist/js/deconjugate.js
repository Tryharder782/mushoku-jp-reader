// Multi-step Japanese verb & adjective deconjugator (ESM, shared by Node build & Browser PWA)

const GODAN_ROWS = {
  'う': { a: 'わ', i: 'い', u: 'う', e: 'え', o: 'お', te: 'って', ta: 'った' },
  'く': { a: 'か', i: 'き', u: 'く', e: 'け', o: 'こ', te: 'いて', ta: 'いた' },
  'ぐ': { a: 'が', i: 'ぎ', u: 'ぐ', e: 'げ', o: 'ご', te: 'いで', ta: 'いだ' },
  'す': { a: 'さ', i: 'し', u: 'す', e: 'せ', o: 'そ', te: 'して', ta: 'した' },
  'つ': { a: 'た', i: 'ち', u: 'つ', e: 'て', o: 'と', te: 'って', ta: 'った' },
  'ぬ': { a: 'な', i: 'に', u: 'ぬ', e: 'ね', o: 'の', te: 'んで', ta: 'んだ' },
  'ぶ': { a: 'ば', i: 'び', u: 'ぶ', e: 'べ', o: 'ぼ', te: 'んで', ta: 'んだ' },
  'む': { a: 'ま', i: 'み', u: 'む', e: 'め', o: 'も', te: 'んで', ta: 'んだ' },
  'る': { a: 'ら', i: 'り', u: 'る', e: 'れ', o: 'ろ', te: 'って', ta: 'った' }
};

const GODAN_ENDINGS = Object.keys(GODAN_ROWS);

const RULES = [];

function addRule(suffix, replace, reason, targetPos = null) {
  RULES.push({ suffix, replace, reason, targetPos });
}

// Auxiliary compound endings first (keep longest suffixes prioritized)
const AUX_CHAIN = [
  ['ていなかった', 'ている', 'отрицание длит. прош.'],
  ['ていなかった', 'る', 'не был в процессе'],
  ['ていません', 'ている', 'вежливое отриц. длит.'],
  ['ていました', 'ている', 'вежливое длит. прош.'],
  ['ている', 'て', 'продолженное действие (~ている)'],
  ['ていた', 'て', 'длительное прош. (~ていた)'],
  ['ていて', 'て', 'длительная дееприч. форма'],
  ['ていない', 'て', 'отрицание длит. (~ていない)'],
  ['てる', 'て', 'разг. ~ている'],
  ['てた', 'て', 'разг. ~ていた'],
  ['てない', 'て', 'разг. ~ていない'],
  ['てしまう', 'て', 'завершённость/сожаление (~てしまう)'],
  ['てしまった', 'て', 'завершённость прош. (~てしまった)'],
  ['てしまって', 'て', 'завершённость (~てしまって)'],
  ['ちゃう', 'て', 'разг. ~てしまう'],
  ['ちゃった', 'て', 'разг. ~てしまった'],
  ['じゃう', 'で', 'разг. ~でしまう'],
  ['じゃった', 'で', 'разг. ~でしまった'],
  ['ておく', 'て', 'заблаговременно (~ておく)'],
  ['ておいた', 'て', 'заблаговременно прош.'],
  ['とく', 'て', 'разг. ~ておく'],
  ['といた', 'て', 'разг. ~ておいた'],
  ['てみる', 'て', 'попробовать (~てみる)'],
  ['てみた', 'て', 'попробовал (~てみた)'],
  ['てくる', 'て', 'приближение/начало (~てくる)'],
  ['てきた', 'て', 'пришло к (~てきた)'],
  ['ていく', 'て', 'удаление/развитие (~ていく)'],
  ['ていった', 'て', 'пошло дальше (~ていった)'],
  ['でいなかった', 'で', 'отриц. длит. прош.'],
  ['でいる', 'で', 'продолженное действие (~ている)'],
  ['でいた', 'で', 'длительное прош. (~ていた)'],
  ['でいない', 'で', 'отрицание длит. (~ていない)'],
  ['でる', 'で', 'разг. ~ている'],
  ['でた', 'で', 'разг. ~ていた'],
  ['でしまう', 'で', 'завершённость (~てしまう)'],
  ['でしまった', 'で', 'завершённость прош.']
];
for (const [s, r, reason] of AUX_CHAIN) addRule(s, r, reason);

// Polite & standard verb inflections
addRule('ませんでした', 'ます', 'вежливое прош. отриц.');
addRule('ません', 'ます', 'вежливое отрицание');
addRule('ました', 'ます', 'вежливое прошедшее');
addRule('ましょう', 'ます', 'вежливое приглашение');
addRule('なかった', 'ない', 'прошедшее отрицание');
addRule('なくて', 'ない', 'отрицательное дееприч.');
addRule('なければ', 'ない', 'условное отриц. (~なければ)');
addRule('なきゃ', 'ない', 'разг. долженствование (~なきゃ)');
addRule('なく', 'ない', 'отрицание наречие');

// Ichidan rules
addRule('ます', 'る', 'вежливая форма', 'v1');
addRule('ない', 'る', 'отрицание', 'v1');
addRule('ず', 'る', 'книжн. отрицание (~ず)', 'v1');
addRule('ぬ', 'る', 'книжн. отрицание (~ぬ)', 'v1');
addRule('た', 'る', 'прошедшее время', 'v1');
addRule('て', 'る', 'форма на -て', 'v1');
addRule('たら', 'る', 'условие (~たら)', 'v1');
addRule('たり', 'る', 'перечисление (~たり)', 'v1');
addRule('られる', 'る', 'страдат./потенц. залог', 'v1');
addRule('られた', 'る', 'страдат./потенц. прош.', 'v1');
addRule('られない', 'る', 'страдат./потенц. отриц.', 'v1');
addRule('させる', 'る', 'понудительный залог', 'v1');
addRule('させた', 'る', 'понудительный прош.', 'v1');
addRule('よう', 'る', 'волитив', 'v1');
addRule('れば', 'る', 'условная форма (~れば)', 'v1');
addRule('ろ', 'る', 'повелительное', 'v1');
addRule('たい', 'る', 'желание (~たい)', 'v1');
addRule('たかった', 'る', 'желание прош.', 'v1');
addRule('たくない', 'る', 'отриц. желания', 'v1');
addRule('ながら', 'る', 'одновременно (~ながら)', 'v1');
addRule('すぎる', 'る', 'чрезмерно (~すぎる)', 'v1');
addRule('すぎた', 'る', 'чрезмерно прош.', 'v1');
addRule('そう', 'る', 'видимо/похоже (~そう)', 'v1');

// Godan rules
for (const u of GODAN_ENDINGS) {
  const row = GODAN_ROWS[u];
  addRule(row.ta, u, 'прошедшее время', 'v5');
  addRule(row.te, u, 'форма на -て', 'v5');
  addRule(row.ta + 'ら', u, 'условие (~たら)', 'v5');
  addRule(row.ta + 'り', u, 'перечисление (~たり)', 'v5');
  addRule(row.i + 'ます', u, 'вежливая форма', 'v5');
  addRule(row.i + 'ました', u, 'вежливое прош.', 'v5');
  addRule(row.i + 'ません', u, 'вежливое отриц.', 'v5');
  addRule(row.i + 'たい', u, 'желание (~たい)', 'v5');
  addRule(row.i + 'たかった', u, 'желание прош.', 'v5');
  addRule(row.i + 'たくない', u, 'отриц. желания', 'v5');
  addRule(row.i + 'ながら', u, 'одновременно (~ながら)', 'v5');
  addRule(row.i + 'すぎる', u, 'чрезмерно (~すぎる)', 'v5');
  addRule(row.i + 'そう', u, 'видимо (~そう)', 'v5');
  addRule(row.a + 'ない', u, 'отрицание', 'v5');
  addRule(row.a + 'なかった', u, 'прош. отрицание', 'v5');
  addRule(row.a + 'ず', u, 'книжн. отрицание (~ず)', 'v5');
  addRule(row.a + 'ぬ', u, 'книжн. отрицание (~ぬ)', 'v5');
  addRule(row.a + 'れる', u, 'страдательный залог', 'v5');
  addRule(row.a + 'れた', u, 'страдат. прош.', 'v5');
  addRule(row.a + 'れない', u, 'страдат. отриц.', 'v5');
  addRule(row.a + 'せる', u, 'понудительный залог', 'v5');
  addRule(row.a + 'せた', u, 'понудит. прош.', 'v5');
  addRule(row.e + 'る', u, 'потенциальный залог', 'v5');
  addRule(row.e + 'た', u, 'потенц. прош.', 'v5');
  addRule(row.e + 'ない', u, 'потенц. отриц.', 'v5');
  addRule(row.e + 'ば', u, 'условная форма (~ば)', 'v5');
  addRule(row.e, u, 'повелительное', 'v5');
  addRule(row.o + 'う', u, 'волитив', 'v5');
}

// Irregular 行く
addRule('行った', '行く', 'прошедшее (исключ. 行く)', 'v5');
addRule('行って', '行く', 'форма на -て (исключ. 行く)', 'v5');
addRule('いった', 'いく', 'прошедшее (исключ. いく)', 'v5');
addRule('いって', 'いく', 'форма на -て (исключ. いく)', 'v5');

// Suru & Kuru
addRule('した', 'する', 'прошедшее (する)', 'vs');
addRule('して', 'する', 'форма на -て (する)', 'vs');
addRule('しない', 'する', 'отрицание (する)', 'vs');
addRule('しなかった', 'する', 'прош. отриц. (する)', 'vs');
addRule('します', 'する', 'вежливое (する)', 'vs');
addRule('しました', 'する', 'вежливое прош. (する)', 'vs');
addRule('しません', 'する', 'вежливое отриц. (する)', 'vs');
addRule('される', 'する', 'страдат. залог (する)', 'vs');
addRule('された', 'する', 'страдат. прош. (する)', 'vs');
addRule('されない', 'する', 'страдат. отриц. (する)', 'vs');
addRule('させる', 'する', 'понудительный (する)', 'vs');
addRule('すれば', 'する', 'условие (する)', 'vs');
addRule('しよう', 'する', 'волитив (する)', 'vs');
addRule('せず', 'する', 'книжн. отрицание (する)', 'vs');
addRule('しろ', 'する', 'повелительное (する)', 'vs');
addRule('せよ', 'する', 'книжн. повелит. (する)', 'vs');

addRule('来た', '来る', 'прошедшее (来る)', 'vk');
addRule('来て', '来る', 'форма на -て (来る)', 'vk');
addRule('来ない', '来る', 'отрицание (来る)', 'vk');
addRule('来ます', '来る', 'вежливое (来る)', 'vk');
addRule('来られる', '来る', 'потенц./страдат. (来る)', 'vk');
addRule('来れば', '来る', 'условие (来る)', 'vk');
addRule('きた', 'くる', 'прошедшее (くる)', 'vk');
addRule('きて', 'くる', 'форма на -て (くる)', 'vk');
addRule('こない', 'くる', 'отрицание (くる)', 'vk');

// i-adjectives
addRule('かった', 'い', 'прошедшее прилаг.', 'adj-i');
addRule('くない', 'い', 'отрицание прилаг.', 'adj-i');
addRule('くなかった', 'い', 'прош. отриц. прилаг.', 'adj-i');
addRule('くて', 'い', 'форма на -て прилаг.', 'adj-i');
addRule('ければ', 'い', 'условие прилаг.', 'adj-i');
addRule('く', 'い', 'наречная форма', 'adj-i');
addRule('そう', 'い', 'видимо (~そう)', 'adj-i');
addRule('すぎる', 'い', 'слишком (~すぎる)', 'adj-i');
addRule('さ', 'い', 'субстантивация (~さ)', 'adj-i');
addRule('かったら', 'い', 'условие (~かったら)', 'adj-i');

addRule('よかった', 'いい', 'прош. (いい)', 'adj-i');
addRule('よくない', 'いい', 'отриц. (いい)', 'adj-i');
addRule('よくなかった', 'いい', 'прош. отриц. (いい)', 'adj-i');
addRule('よくて', 'いい', 'дееприч. (いい)', 'adj-i');

// Sort rules longest suffix first for clean greedy matching
RULES.sort((a, b) => b.suffix.length - a.suffix.length);

/**
 * Generates possible dictionary base forms for an inflected Japanese word.
 * @param {string} surface
 * @returns {Array<{ base: string, reasons: string[], targetPos: string|null }>}
 */
export function deconjugate(surface) {
  if (!surface || surface.length < 2) return [];
  const results = new Map();

  const queue = [{ word: surface, reasons: [], depth: 0, targetPos: null }];
  const visited = new Set([surface]);

  while (queue.length) {
    const cur = queue.shift();
    if (cur.depth > 0) {
      const existing = results.get(cur.word);
      if (!existing || cur.reasons.length < existing.reasons.length) {
        results.set(cur.word, {
          base: cur.word,
          reasons: cur.reasons,
          targetPos: cur.targetPos
        });
      }
    }
    if (cur.depth >= 3) continue;

    for (const rule of RULES) {
      if (!cur.word.endsWith(rule.suffix)) continue;
      if (cur.word.length === rule.suffix.length && rule.replace.length <= 1) continue;
      const nextWord = cur.word.slice(0, cur.word.length - rule.suffix.length) + rule.replace;
      if (!nextWord || nextWord.length < 2) continue;
      if (visited.has(nextWord + '|' + (rule.targetPos || ''))) continue;
      visited.add(nextWord + '|' + (rule.targetPos || ''));

      queue.push({
        word: nextWord,
        reasons: [...cur.reasons, rule.reason],
        depth: cur.depth + 1,
        targetPos: rule.targetPos || cur.targetPos
      });
    }
  }

  return Array.from(results.values());
}
