import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import kuromoji from 'kuromoji';
import { sceneEntries, makeSceneReviewer } from './scene-reviews.mjs';
import { HISTORY_FILE, packHistory } from './history-format.mjs';
import { reviewedReading, analyzeWordContext, formatRuGloss, occurrenceKey, selectedSense, checkedChapters } from '../app/js/context-helper.js';
import { deconjugate } from '../app/js/deconjugate.js';
import {
  KANJI_RE,
  hasKanji,
  extractKanjiChars,
  katakanaToHiragana,
  alignWordReading,
  compileIdiomMatchers,
  detectIdioms,
  classifyRegister
} from '../app/js/jp-analyzer.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');
const SOURCES = path.join(ROOT, 'sources');
const APP_DIR = path.join(ROOT, 'app');
const DIST = path.join(ROOT, 'dist');
const DATA_OUT = path.join(DIST, 'data');
const CH_OUT = path.join(DATA_OUT, 'chapters');

fs.mkdirSync(CH_OUT, { recursive: true });
fs.mkdirSync(path.join(DIST, 'vendor'), { recursive: true });
fs.mkdirSync(path.join(DIST, 'icons'), { recursive: true });

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function writeGzipJson(outPath, obj) {
  const json = JSON.stringify(obj);
  const gz = zlib.gzipSync(Buffer.from(json, 'utf8'), { level: 9 });
  fs.writeFileSync(outPath, gz);
  return { rawKB: (Buffer.byteLength(json) / 1024).toFixed(1), gzKB: (gz.length / 1024).toFixed(1) };
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

// Pure Node PNG generator for clean mobile PWA icons
function generatePng(size, maskable = false) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const raw = Buffer.alloc(size * (size * 4 + 1));
  const cx = size / 2;
  const cy = size / 2;
  const rad = maskable ? size * 0.5 : size * 0.44;
  const inner = size * 0.27;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      // Rounded square background + crisp gold book/kanji emblem
      let r = 24, g = 28, b = 42, a = 255;
      if (!maskable) {
        const cornerR = size * 0.18;
        const qx = Math.max(dx - (rad - cornerR), 0);
        const qy = Math.max(dy - (rad - cornerR), 0);
        const dist = Math.hypot(qx, qy);
        if (dist > cornerR) a = 0;
      }
      // Subtle gradient
      const t = (x + y) / (2 * size);
      r = Math.round(24 + t * 22);
      g = Math.round(30 + t * 18);
      b = Math.round(48 + t * 34);

      // Draw stylized gold circle ring & book spine / torii bars
      const distC = Math.hypot(x - cx, y - cy);
      const onRing = distC >= inner * 0.88 && distC <= inner * 1.05;
      const inBook = dx < inner * 0.56 && dy < inner * 0.56;
      const spine = dx < size * 0.015 && dy < inner * 0.52;
      const topBar = dy > inner * 0.14 && dy < inner * 0.24 && dx < inner * 0.45;
      const midBar = dy > -inner * 0.06 && dy < inner * 0.04 && dx < inner * 0.36;
      if (onRing || (inBook && (spine || topBar || midBar))) {
        r = 235; g = 186; b = 92;
      }
      raw[px] = r; raw[px + 1] = g; raw[px + 2] = b; raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function buildKuromoji() {
  const kPkg = require.resolve('kuromoji/package.json');
  const dicPath = path.join(path.dirname(kPkg), 'dict');
  return new Promise((resolve, reject) => {
    kuromoji.builder({ dicPath }).build((err, tokenizer) => {
      if (err) reject(err);
      else resolve(tokenizer);
    });
  });
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildAutoIdiomPattern(expr) {
  if (!expr || expr.length < 3 || expr.length > 16) return null;
  // Ignore expressions containing symbols or spaces
  if (/[・\s（）()「」]/.test(expr)) return null;
  let pat = escapeRegex(expr);
  // Allow が <-> の/は/も substitution for relative clauses
  pat = pat.replace(/が/g, '[がのはも]');
  // Allow common verb inflection if ending in dictionary u-column
  const last = expr[expr.length - 1];
  const stem = pat.slice(0, -1);
  if (last === 'る') {
    pat = stem + '(?:る|た|て|ない|なかっ|られ|させ|り|れ)?';
  } else if ('うくぐすつぬぶむ'.includes(last)) {
    pat = stem + '(?:' + last + '|っ?た|っ?て|いた|いて|いだ|いで|した|して|んだ|んで|な(?:い|かっ))?';
  }
  return pat;
}

function simplifyPos(posList) {
  if (!posList || !posList.length) return 'n';
  for (const p of posList) {
    if (p === 'prt') return 'prt';
    if (p === 'aux-v' || p === 'aux') return 'aux-v';
    if (p === 'conj') return 'conj';
    if (p === 'int') return 'int';
    if (p === 'pn') return 'pn';
    if (p === 'ctr') return 'ctr';
    if (p === 'num') return 'num';
    if (p === 'suf') return 'suf';
    if (p === 'pref') return 'pref';
    if (p === 'adj-pn') return 'adj-pn';
    if (p.startsWith('v5')) return 'v5';
    if (p.startsWith('v1')) return 'v1';
    if (p.startsWith('vs')) return 'vs';
    if (p === 'vk') return 'vk';
    if (p === 'adj-i' || p === 'adj-ix') return 'adj-i';
    if (p === 'adj-na') return 'adj-na';
    if (p === 'adv' || p === 'adv-to') return 'adv';
    if (p === 'n') return 'n';
  }
  for (const p of posList) {
    if (p === 'n-suf') return 'suf';
    if (p === 'n-pref') return 'pref';
  }
  return posList[0];
}

function cleanRuGloss(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^[:：]\s*/, '').replace(/^(\d+[.)])[:：]\s*/, '$1 ');
  return s.trim();
}

function stripBalancedParens(str) {
  let prev;
  let cur = str;
  do {
    prev = cur;
    cur = cur.replace(/\([^()]*\)/g, '');
  } while (cur !== prev);
  return cur;
}

function isWarodaiNoiseGloss(text) {
  const s = String(text || '').trim();
  if (!s) return true;
  if (/^\d+\.?$/.test(s)) return true;
  if (/^\{?[～~]する\}?$/.test(s)) return true;
  if (/^(?:\d+[.)]\s*)?(?:как 2-й\s+)?\([^)]*:\)\s*$/i.test(s)) return true;
  const stripped = stripBalancedParens(s)
    .replace(/^\d+[.)]\s*/, '')
    .replace(/\{[^}]*\}/g, '')
    .trim();
  return !/[А-Яа-яЁёA-Za-z]/.test(stripped);
}

function cleanKanjiSingleRuMeaning(raw) {
  let s = raw.replace(/^\d+[.)]\s*/, '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
  const withoutParens = s.replace(/\s*\([^)]*\)/g, '').trim();
  if (withoutParens.length >= 2) s = withoutParens;
  if (/[:：=～〜…]$/.test(s) || /[=～〜…]/.test(s) || /замещает|см\.|ср\./i.test(s)) return '';
  if (/[\u3040-\u30FF\u4E00-\u9FFF]/.test(s)) return '';
  let depth = 0;
  let cut = s.length;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if ((ch === ',' || ch === ';') && depth === 0) {
      cut = i;
      break;
    }
  }
  s = s.slice(0, cut).trim();
  if (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  if (!s || /[:：]$/.test(s)) return '';
  if (!/[А-Яа-яЁё]/.test(s) || /^\d+$/.test(s)) return '';
  if (/^(?:и|а|в|к|о|с|у|по|на|но|от|до|за|из|не|ни|да|то|же|оно|он)$/i.test(s)) return '';
  // Never return unbalanced parentheses or overly long grammar notes
  const openCount = (s.match(/\(/g) || []).length;
  const closeCount = (s.match(/\)/g) || []).length;
  if (openCount !== closeCount || s.length > 44) return '';
  return s;
}

async function main() {
  console.log('=== 1. Loading source datasets ===');
  const jmRus = readJson(path.join(CACHE, 'jmdict-rus.json'));
  const jmEng = readJson(path.join(CACHE, 'jmdict-eng.json'));
  const kanjidic = readJson(path.join(CACHE, 'kanjidic2-en.json'));
  const kradfile = readJson(path.join(CACHE, 'kradfile.json'));
  const anchorKanji = readJson(path.join(CACHE, 'anchor-jlpt-kanji.json'));

  const curatedIdioms = readJson(path.join(SOURCES, 'curated-idioms.json'));
  const glossaryList = readJson(path.join(SOURCES, 'mushoku-glossary.json'));
  const radicalsRu = readJson(path.join(SOURCES, 'radicals-ru.json'));
  const enRuGloss = readJson(path.join(SOURCES, 'kanji-gloss-en-ru.json'));
  const kanjiRuOvPath = path.join(SOURCES, 'kanji-ru-overrides.json');
  const kanjiRuOverrides = fs.existsSync(kanjiRuOvPath) ? readJson(kanjiRuOvPath) : {};
  const vol20RuPath = path.join(SOURCES, 'vol20-ru-pack.json');
  const vol20RuPack = fs.existsSync(vol20RuPath) ? readJson(vol20RuPath) : {};
  const ruOverrides = readJson(path.join(SOURCES, 'ru-core-overrides.json'));
  const kanjiOverrideMap = new Map();
  const kanaOverrideMap = new Map();
  for (const ov of ruOverrides) {
    const rHira = katakanaToHiragana(ov.reading);
    if (hasKanji(ov.surface)) {
      const key = `${ov.surface}|${rHira}`;
      if (!kanjiOverrideMap.has(key)) kanjiOverrideMap.set(key, []);
      kanjiOverrideMap.get(key).push(ov);
    } else {
      kanaOverrideMap.set(`${rHira}|${ov.pos || 'prt'}`, ov);
    }
  }

  // OpenJLPT mappings
  const jlptKanjiMap = new Map();
  const jlptVocabByJmId = new Map();
  const jlptVocabByWord = new Map();
  for (const [lvlStr, lvlNum] of [['n5', 5], ['n4', 4], ['n3', 3], ['n2', 2], ['n1', 1]]) {
    const kArr = readJson(path.join(CACHE, `openjlpt/kanji-${lvlStr}.json`));
    for (const k of kArr) {
      if (k.character && !jlptKanjiMap.has(k.character)) {
        jlptKanjiMap.set(k.character, lvlNum);
      }
    }
    const vArr = readJson(path.join(CACHE, `openjlpt/vocab-${lvlStr}.json`));
    for (const v of vArr) {
      if (v.jmdict_id) {
        const idStr = String(v.jmdict_id);
        if (!jlptVocabByJmId.has(idStr) || jlptVocabByJmId.get(idStr) < lvlNum) {
          jlptVocabByJmId.set(idStr, lvlNum);
        }
      }
      if (v.word && (!jlptVocabByWord.has(v.word) || jlptVocabByWord.get(v.word) < lvlNum)) {
        jlptVocabByWord.set(v.word, lvlNum);
      }
    }
  }

  const anchorMap = new Map();
  for (const a of anchorKanji) {
    if (a.kanji) anchorMap.set(a.kanji, a);
  }

  // Index English JMdict by id
  const engById = new Map();
  for (const w of jmEng.words) engById.set(w.id, w);

  const rusById = new Map();
  for (const w of jmRus.words) rusById.set(w.id, w);

  console.log('=== 2. Scanning Syosetsu chapters with Kuromoji ===');
  const tokenizer = await buildKuromoji();
  const syoDir = path.join(SOURCES, 'syosetsu');
  const epFiles = fs.readdirSync(syoDir)
    .filter((f) => /^ep-\d+\.json$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

  const rawChapters = epFiles.map((f) => readJson(path.join(syoDir, f)));
  const chapterTokensRaw = new Map();
  const neededForms = new Set();
  const neededKanjiChars = new Set();

  for (const ch of rawChapters) {
    const parasToks = [];
    for (const p of ch.paragraphs) {
      for (const kch of extractKanjiChars(p.text)) neededKanjiChars.add(kch);
      const kToks = tokenizer.tokenize(p.text);
      parasToks.push(kToks);
      for (const t of kToks) {
        if (t.surface_form) neededForms.add(t.surface_form);
        if (t.basic_form && t.basic_form !== '*') neededForms.add(t.basic_form);
      }
    }
    chapterTokensRaw.set(ch.ep, parasToks);
  }
  console.log(`Scanned ${rawChapters.length} chapters: ${neededForms.size} unique raw forms, ${neededKanjiChars.size} unique kanji.`);

  console.log('=== 3. Building Idioms DB ===');
  const idiomsDb = [];
  const seenIdiomExpr = new Set();

  for (const ci of curatedIdioms) {
    seenIdiomExpr.add(ci.expr);
    idiomsDb.push({
      expr: ci.expr,
      reading: ci.reading,
      pattern: ci.pattern,
      literal_ru: ci.literal_ru,
      meaning_ru: ci.meaning_ru,
      register: ci.register || 'daily',
      jlpt: ci.jlpt || 'N2',
      note_ru: ci.note_ru || '',
      curated: true
    });
  }

  // Extract JMdict idiomatic & proverb expressions using full metadata from jmdict-eng + Russian glosses from jmdict-rus
  const allIds = new Set([...rusById.keys(), ...engById.keys()]);
  for (const id of allIds) {
    const rw = rusById.get(id);
    const ew = engById.get(id);
    const w = ew || rw;
    const isIdiom = w.sense.some((s) => s.misc?.includes('id') || s.misc?.includes('proverb'));
    if (!isIdiom) continue;

    const expr = w.kanji?.[0]?.text || w.kana?.[0]?.text;
    const reading = w.kana?.[0]?.text || '';
    if (!expr || seenIdiomExpr.has(expr)) continue;
    // Only include expressions >= 3 chars containing at least 1 kanji or 4+ kana (avoid noise)
    if (expr.length < 3 || (!hasKanji(expr) && expr.length < 5)) continue;

    const pat = buildAutoIdiomPattern(expr);
    if (!pat) continue;

    const ruGlosses = rw
      ? rw.sense.flatMap((s) => s.gloss.filter((g) => g.lang === 'rus').map((g) => cleanRuGloss(g.text))).slice(0, 3)
      : [];
    const enGlosses = ew
      ? ew.sense.flatMap((s) => s.gloss.filter((g) => g.lang === 'eng').map((g) => g.text)).slice(0, 3)
      : [];
    if (!ruGlosses.length && !enGlosses.length) continue;

    seenIdiomExpr.add(expr);
    const item = {
      expr,
      reading,
      pattern: pat,
      literal_ru: '',
      meaning_ru: ruGlosses.join('; '),
      register: w.sense.some((s) => s.misc?.includes('arch')) ? 'archaic' : 'daily',
      jlpt: jlptVocabByJmId.get(id) ? `N${jlptVocabByJmId.get(id)}` : 'N1',
      note_ru: '',
      curated: false
    };
    if (!ruGlosses.length && enGlosses.length) {
      item.meaning_en = enGlosses.join('; ');
    }
    idiomsDb.push(item);
  }
  fs.writeFileSync(path.join(DATA_OUT, 'idioms-db.json'), JSON.stringify(idiomsDb), 'utf8');
  console.log(`✓ idioms-db.json: ${idiomsDb.length} entries (${curatedIdioms.length} curated)`);

  console.log('=== 4. Building Core Dictionary (dict-core.json.gz) ===');
  const dictEntries = [];
  const bySurface = new Map();

  // Helper to see if a JMdict word matches any form in our chapters
  const matchesChapter = (w) => {
    for (const k of w.kanji || []) if (neededForms.has(k.text)) return true;
    for (const r of w.kana || []) if (neededForms.has(r.text)) return true;
    return false;
  };

  for (const id of allIds) {
    const rw = rusById.get(id);
    const ew = engById.get(id);
    const w = ew || rw;

    const isCommon = (w.kanji || []).some((k) => k.common) || (w.kana || []).some((r) => r.common);
    let jlpt = jlptVocabByJmId.get(id) || 0;
    if (!jlpt) {
      for (const k of w.kanji || []) {
        if (jlptVocabByWord.has(k.text)) { jlpt = Math.max(jlpt, jlptVocabByWord.get(k.text)); break; }
      }
      if (!jlpt) {
        for (const r of w.kana || []) {
          if (jlptVocabByWord.has(r.text)) { jlpt = Math.max(jlpt, jlptVocabByWord.get(r.text)); break; }
        }
      }
    }
    const inChapters = matchesChapter(w);
    const isIdiom = w.sense.some((s) => s.misc?.includes('id') || s.misc?.includes('proverb'));
    const hasRu = Boolean(rw && rw.sense.some((s) => s.gloss?.length));

    // Selection criteria: keep all common, all JLPT, all chapter words, all idioms, plus additional RU entries up to ~55k
    if (!isCommon && !jlpt && !inChapters && !isIdiom && (!hasRu || dictEntries.length > 52000)) {
      continue;
    }

    const kanjiForms = [];
    const rareKanjiIdx = [];
    (w.kanji || []).forEach((k, idx) => {
      if (k.tags?.includes('sK')) return; // skip search-only forms
      kanjiForms.push(k.text);
      if (k.tags?.some((t) => ['rK', 'oK', 'iK', 'ateji'].includes(t))) {
        rareKanjiIdx.push(kanjiForms.length - 1);
      }
    });

    const kanaForms = [];
    const rareKanaIdx = [];
    (w.kana || []).forEach((r) => {
      if (r.tags?.includes('sk')) return;
      kanaForms.push(r.text);
      if (r.tags?.some((t) => ['rk', 'ok', 'ik', 'gikun'].includes(t))) {
        rareKanaIdx.push(kanaForms.length - 1);
      }
    });

    if (!kanaForms.length) continue;

    const rawRuGlosses = [];
    if (rw) {
      for (const s of rw.sense) {
        for (const g of s.gloss || []) {
          if (g.lang === 'rus') {
            const clean = cleanRuGloss(g.text);
            if (clean && !rawRuGlosses.includes(clean)) rawRuGlosses.push(clean);
          }
          if (rawRuGlosses.length >= 12) break;
        }
        if (rawRuGlosses.length >= 12) break;
      }
    }
    const cleanRuFiltered = rawRuGlosses.filter((g) => !isWarodaiNoiseGloss(g));
    const ruGlosses = (cleanRuFiltered.length ? cleanRuFiltered : rawRuGlosses).slice(0, 5);
    const enGlosses = [];
    if (!ruGlosses.length && ew) {
      for (const s of ew.sense) {
        for (const g of s.gloss || []) {
          if (g.lang === 'eng' && !enGlosses.includes(g.text)) enGlosses.push(g.text);
          if (enGlosses.length >= 3) break;
        }
        if (enGlosses.length >= 3) break;
      }
    }
    if (!ruGlosses.length && !enGlosses.length) continue;

    const primaryMisc = w.sense[0]?.misc || [];
    const primaryField = w.sense[0]?.field || [];
    const posAll = w.sense.flatMap((s) => s.partOfSpeech || []);

    const hasRareK = rareKanjiIdx.length > 0 && rareKanjiIdx.includes(0);
    const hasRareR = rareKanaIdx.length > 0 && rareKanaIdx.includes(0);
    let simplifiedPos = simplifyPos(posAll);
    let reg = classifyRegister(primaryMisc, primaryField, isCommon, jlpt, hasRareK, hasRareR, [simplifiedPos, ...posAll]);

    // Match Russian overrides strictly: kanji entries only match kanji overrides; kana-only entries only match kana overrides with compatible POS
    const primaryReadHira = katakanaToHiragana(kanaForms[0]);
    let ov = null;
    if (kanjiForms.length > 0) {
      for (const kf of kanjiForms) {
        const cands = kanjiOverrideMap.get(`${kf}|${primaryReadHira}`);
        if (cands) {
          ov = cands.find((c) =>
            !c.pos ||
            c.pos === simplifiedPos ||
            (c.pos === 'n' && simplifiedPos === 'vs') ||
            (c.pos === 'vs' && simplifiedPos === 'n')
          ) || null;
          if (ov) break;
        }
      }
    } else {
      ov = kanaOverrideMap.get(`${primaryReadHira}|${simplifiedPos}`) || null;
    }
    if (ov) {
      ruGlosses.splice(0, ruGlosses.length, ...ov.ru);
      reg = ov.reg || reg;
      if (ov.pos) simplifiedPos = ov.pos;
      if (ov.j && !jlpt) jlpt = ov.j;
    }

    const packOv = vol20RuPack[String(id)];
    if (packOv?.ru?.length) {
      ruGlosses.splice(0, ruGlosses.length, ...packOv.ru);
      if (packOv.reg) reg = packOv.reg;
    }

    const entry = {
      id,
      k: kanjiForms.slice(0, 4),
      r: kanaForms[0],
      pos: simplifiedPos,
      reg
    };
    if (primaryMisc.includes('form')) entry.style='Формальное';
    else if (primaryMisc.includes('lit')) entry.style='Литературное';
    else if (primaryMisc.includes('poet')) entry.style='Поэтическое';
    if (kanaForms.length > 1) entry.ra = kanaForms.slice(1, 3);
    if (rareKanjiIdx.length) entry.rk = rareKanjiIdx;
    if (rareKanaIdx.length) entry.rr = rareKanaIdx;
    if (ruGlosses.length) entry.ru = ruGlosses;
    if (!ruGlosses.length && enGlosses.length) entry.en = enGlosses;
    if (jlpt) entry.j = jlpt;
    if (isCommon || ov) entry.c = 1;
    // Commonness belongs to a specific spelling and reading, not the entire entry.
    const k0 = w.kanji?.find(k=>k.text===entry.k[0]);
    const r0 = w.kana?.find(r=>r.text===entry.r);
    const unrestricted = (xs,x) => !xs?.length || xs.includes('*') || xs.includes(x);
    if (k0?.common && r0?.common && jlpt >= 3 && ['daily','colloquial'].includes(reg) &&
        !hasRareK && !hasRareR && !primaryField.length && !w.sense[0]?.dialect?.length &&
        !primaryMisc.some(t=>['arch','obs','rare','lit','poet','form','dated','uk','obsc','vulg','derog'].includes(t)) &&
        unrestricted(r0.appliesToKanji,k0.text) && unrestricted(w.sense[0]?.appliesToKanji,k0.text) &&
        unrestricted(w.sense[0]?.appliesToKana,r0.text)) entry.spokenCandidate = 1;

    dictEntries.push(entry);

    const indexSurface = (surf) => {
      if (!surf) return;
      if (!bySurface.has(surf)) bySurface.set(surf, []);
      bySurface.get(surf).push(entry);
    };
    for (const kf of entry.k) indexSurface(kf);
    indexSurface(entry.r);
    for (const rf of entry.ra || []) indexSurface(rf);
  }

  // Insert any Russian override entries missing from dictEntries (e.g. kana particles like は/が/を/に/で, 研究棟, 三人)
  let ovCounter = 1;
  for (const ov of ruOverrides) {
    const ovHasKanji = hasKanji(ov.surface);
    const ovReadHira = katakanaToHiragana(ov.reading);
    const existing = (bySurface.get(ov.surface) || []).find((e) => {
      if (katakanaToHiragana(e.r) !== ovReadHira) return false;
      const posCompat =
        !ov.pos ||
        e.pos === ov.pos ||
        (ovHasKanji && ((ov.pos === 'n' && e.pos === 'vs') || (ov.pos === 'vs' && e.pos === 'n')));
      if (!posCompat) return false;
      if (ovHasKanji) return (e.k || []).includes(ov.surface);
      return !e.k || e.k.length === 0;
    });
    if (existing) {
      if (!existing.ru || !existing.ru.length) existing.ru = [...ov.ru];
      existing.reg = ov.reg || existing.reg;
      existing.c = 1;
      if (ov.j && !existing.j) existing.j = ov.j;
      delete existing.en;
      continue;
    }
    const newEntry = {
      id: `ov-${ovCounter++}`,
      k: ovHasKanji ? [ov.surface] : [],
      r: ov.reading,
      pos: ov.pos || 'n',
      reg: ov.reg || 'daily',
      ru: [...ov.ru],
      j: ov.j || 0,
      c: 1
    };
    if (!newEntry.j) delete newEntry.j;
    if (ov.alt) { newEntry.ra = [...ov.alt]; newEntry.ownRa = 1; }
    dictEntries.push(newEntry);
    if (!bySurface.has(ov.surface)) bySurface.set(ov.surface, []);
    bySurface.get(ov.surface).push(newEntry);
    if (ov.reading !== ov.surface) {
      if (!bySurface.has(ov.reading)) bySurface.set(ov.reading, []);
      bySurface.get(ov.reading).push(newEntry);
    }
  }

  // Directly linked after tokenization. Do not let these compete for unrelated homographs.
  dictEntries.push(...sceneEntries.map((e) => (e.ra?.length ? { ...e, ownRa: 1 } : e)));
  const compounds = readJson(path.join(SOURCES, 'compounds.json'));
  {
    const known = new Map(dictEntries.map(e => [e.id, e]));
    for (const c of compounds) {
      const old = known.get(c.id);
      if (old) { if (!old.ru?.length) { old.ru = [c.ru]; delete old.en; } continue; }
      const entry = { id: c.id, k: [c.s], r: c.r, pos: simplifyPos(engById.get(c.id)?.sense[0]?.partOfSpeech), reg: 'daily', ru: [c.ru] };
      dictEntries.push(entry);
      known.set(c.id, entry);
    }
  }

  // Cross-entry Russian inheritance: share RU glosses ONLY when kanji + exact reading match (no homophone pollution!)
  const ruByKanjiReading = new Map();
  const ruByExactForm = new Map();
  for (const e of dictEntries) {
    if (!e.ru || !e.ru.length) continue;
    const rHira = katakanaToHiragana(e.r);
    for (const kf of e.k || []) {
      const krKey = `${kf}|${rHira}`;
      if (!ruByKanjiReading.has(krKey)) ruByKanjiReading.set(krKey, e.ru);
      if (!ruByExactForm.has(krKey)) ruByExactForm.set(krKey, e.ru);
    }
    if (!ruByExactForm.has(`${rHira}|${rHira}`)) ruByExactForm.set(`${rHira}|${rHira}`, e.ru);
  }
  let inheritedCount = 0;
  for (const e of dictEntries) {
    if (e.ru && e.ru.length) continue;
    const rHira = katakanaToHiragana(e.r);
    let foundRu = null;
    for (const kf of e.k || []) {
      const krKey = `${kf}|${rHira}`;
      if (ruByKanjiReading.has(krKey)) {
        foundRu = ruByKanjiReading.get(krKey);
        break;
      }
      // Morphological fallback: Xと (adv) -> X, X的に -> X的
      if (e.pos === 'adv' && kf.endsWith('と') && rHira.endsWith('と') && kf.length >= 2) {
        const baseKey = `${kf.slice(0, -1)}|${rHira.slice(0, -1)}`;
        if (ruByExactForm.has(baseKey)) {
          foundRu = ruByExactForm.get(baseKey);
          break;
        }
      }
      if (kf.endsWith('的に') && rHira.endsWith('てきに') && kf.length >= 3) {
        const baseKey = `${kf.slice(0, -1)}|${rHira.slice(0, -1)}`;
        if (ruByExactForm.has(baseKey)) {
          foundRu = ruByExactForm.get(baseKey).map((g) => g.includes('~') ? g : `${g} (нареч.)`);
          break;
        }
      }
    }
    if (!foundRu && e.pos === 'adv' && rHira.endsWith('と') && rHira.length >= 3) {
      const baseKey = `${rHira.slice(0, -1)}|${rHira.slice(0, -1)}`;
      if (ruByExactForm.has(baseKey)) {
        foundRu = ruByExactForm.get(baseKey);
      }
    }
    if (foundRu) {
      e.ru = [...foundRu];
      delete e.en;
      inheritedCount++;
    }
  }
  console.log(`Cross-entry RU inheritance filled ${inheritedCount} entries (strict kanji+reading & adv -to).`);

  // Warodai "(см.) target" and "(кн. см.) target" cross-reference cleanup & expansion
  const xrefRe = /^(?:(\d+[.)])\s*)?(?:\{[^}]+\}\s*)?\((?:[^()]*\s+)?см\.\)\s*…*([ぁ-ゖァ-ヶー]+)(?:【([^】]+)】)?(?:\s*\([^)]*\))?(?:\s+\d+)?$/;
  let xrefResolved = 0;
  for (const e of dictEntries) {
    if (!e.ru || !e.ru.length) continue;
    const selfRead = katakanaToHiragana(e.r);
    const nextRu = [];
    for (const g of e.ru) {
      const m = g.match(xrefRe);
      if (!m) {
        if (!nextRu.includes(g)) nextRu.push(g);
        continue;
      }
      const targetRead = katakanaToHiragana(m[2]);
      const targetKanji = m[3] || '';
      if (targetRead === selfRead && (!targetKanji || (e.k || []).includes(targetKanji))) {
        // Pure self-reference like "(см.) あせび" or "(см.) いかにも" -> drop
        continue;
      }
      // A kana-only cross-reference can point to several homophones.
      // Require the spelling when supplied and never borrow a different reading.
      const pool = bySurface.get(targetKanji || targetRead) || [];
      const candidates = pool.filter(x => x.id !== e.id &&
        (!targetKanji || x.k.includes(targetKanji)) && katakanaToHiragana(x.r) === targetRead);
      const target = candidates.length === 1 && !/[0-9]/.test(g.slice(g.indexOf(m[2]))) ? candidates[0] : null;
      if (target) {
        const usable = (target.ru || []).filter((rg) => !/см\.\)/.test(rg)).slice(0, 2);
        if (usable.length) {
          for (const ug of usable) {
            if (!nextRu.includes(ug) && nextRu.length < 5) nextRu.push(ug);
          }
          xrefResolved++;
          continue;
        }
      }
    }
    // A pointer is not a translation. Retain useful text preceding an inline reference.
    e.ru = nextRu.map(g=>/см\.\)/.test(g) ? g.split(/;\s*[^;]*см\.\)/)[0].trim() : g)
      .filter(g=>!/см\.\)/.test(g))
      .slice(0,5);
    if (!e.ru.length) delete e.ru;
  }
  console.log(`Resolved ${xrefResolved} Warodai (см.) cross-references.`);

  const dictStats = writeGzipJson(path.join(DATA_OUT, 'dict-core.json.gz'), dictEntries);
  console.log(`✓ dict-core.json.gz: ${dictEntries.length} entries (${dictStats.rawKB} KB raw → ${dictStats.gzKB} KB gz)`);

  console.log('=== 5. Computing Kanji Reading Frequency & Building Kanji DB ===');
  // Count how often each reading appears in common/JLPT Japanese words
  const readingUsageCount = new Map(); // kanjiChar -> Map<hiraReading, count>
  const kanjiRuMeanings = new Map(); // kanjiChar -> Set<string>

  // Build quick map of single-kanji & kun-okurigana words from jmdict-rus & ruOverrides for richer Russian kanji glosses
  const rusSingleMeanings = new Map();
  for (const ov of ruOverrides) {
    const chars = [...ov.surface];
    if (chars.length === 1 && KANJI_RE.test(chars[0]) && ov.ru?.length) {
      if (!rusSingleMeanings.has(chars[0])) rusSingleMeanings.set(chars[0], []);
      rusSingleMeanings.get(chars[0]).push(...ov.ru);
    }
  }
  for (const w of jmRus.words) {
    const ru = w.sense?.[0]?.gloss?.filter((g) => g.lang === 'rus').map((g) => cleanRuGloss(g.text)) || [];
    if (!ru.length) continue;
    for (const k of w.kanji || []) {
      const chars = [...k.text];
      if (chars.length >= 1 && KANJI_RE.test(chars[0])) {
        if (chars.length === 1 || (chars.length <= 3 && !KANJI_RE.test(chars[1]))) {
          if (!rusSingleMeanings.has(chars[0])) rusSingleMeanings.set(chars[0], []);
          const target = rusSingleMeanings.get(chars[0]);
          if (target.length < 6 && (k.common || w.kana?.[0]?.common)) {
            target.push(...ru.slice(0, 3));
          }
        }
      }
    }
  }

  // Build raw kanji map first so we can align dictionary words per-kanji for true frequency tiers
  const rawKanjiMap = {};
  for (const kc of kanjidic.characters) {
    const ch = kc.literal;
    const on = [];
    const kun = [];
    for (const grp of kc.readingMeaning?.groups || []) {
      for (const r of grp.readings || []) {
        if (r.type === 'ja_on') on.push({ r: r.value, t: 1 });
        else if (r.type === 'ja_kun') kun.push({ r: r.value, t: 1 });
      }
    }
    rawKanjiMap[ch] = { on, kun };
  }

  // Count aligned reading usage weighted by everyday JLPT (N5-N1) + Vol 20 occurrence
  const alignedStats = new Map(); // ch -> Map<'on:r'|'kun:r', { score, everydayCnt, n53Cnt }>
  const totalKanjiWeight = new Map(); // ch -> number
  for (const e of dictEntries) {
    if (!e.k?.length || e.reg === 'archaic') continue;
    const w = e.k[0];
    const kChars = extractKanjiChars(w);
    if (!kChars.length) continue;
    const inVol20 = e.k.some((kf) => neededForms.has(kf));
    if (!e.c && !e.j && !inVol20) continue;

    const weight = e.j >= 4 ? 6 : (e.j === 3 ? 5 : (e.j === 2 ? 3.5 : (e.j === 1 ? 2.5 : (inVol20 ? 3 : 0.4))));
    const al = alignWordReading(w, katakanaToHiragana(e.r), rawKanjiMap);
    if (al.length !== kChars.length) continue;

    for (const seg of al) {
      if (!seg.char || !seg.baseReading || seg.type === 'составное') continue;
      const kind = seg.type === 'онъёми' ? 'on' : 'kun';
      const base = katakanaToHiragana(seg.baseReading);
      const key = `${kind}:${base}`;

      if (!alignedStats.has(seg.char)) alignedStats.set(seg.char, new Map());
      const m = alignedStats.get(seg.char);
      const rec = m.get(key) || { score: 0, everydayCnt: 0, n53Cnt: 0 };
      rec.score += weight;
      if (e.j || inVol20) rec.everydayCnt++;
      if (e.j >= 3) rec.n53Cnt++;
      m.set(key, rec);
      totalKanjiWeight.set(seg.char, (totalKanjiWeight.get(seg.char) || 0) + weight);
    }
  }

  const kanjiOut = {};
  for (const kc of kanjidic.characters) {
    const ch = kc.literal;
    const grade = kc.misc?.grade ?? 0;
    const jlptFromOpen = jlptKanjiMap.get(ch) || 0;
    const jlptFromAnc = anchorMap.get(ch)?.jlpt ? Number(anchorMap.get(ch).jlpt.replace('N', '')) : 0;
    const jlptFromKdic = kc.misc?.jlptLevel || 0;
    const jlpt = jlptFromOpen || jlptFromAnc || jlptFromKdic || 0;
    const freq = kc.misc?.frequency || anchorMap.get(ch)?.frequency || 0;

    // Include all Joyo/Jinmeiyo (grade 1..10), JLPT, top 2500 freq, or any kanji occurring in Mushoku chapters
    if (!grade && !jlpt && !freq && !neededKanjiChars.has(ch)) continue;

    const onList = [];
    const kunList = [];
    const enMeanings = [];
    const nanori = kc.readingMeaning?.nanori || [];

    for (const grp of kc.readingMeaning?.groups || []) {
      for (const r of grp.readings || []) {
        if (r.type === 'ja_on') onList.push(r.value);
        else if (r.type === 'ja_kun') kunList.push(r.value);
      }
      for (const m of grp.meanings || []) {
        if (m.lang === 'en' && !enMeanings.includes(m.value)) enMeanings.push(m.value);
      }
    }

    const statMap = alignedStats.get(ch);
    const totalW = totalKanjiWeight.get(ch) || 0;
    const tagReadings = (list, kind) => list.map((r, idx) => {
      const clean = katakanaToHiragana(r.replace(/^-|-$/g, '').split('.')[0]);
      const st = statMap?.get(`${kind}:${clean}`) || { score: 0, everydayCnt: 0, n53Cnt: 0 };
      const share = totalW > 0 ? st.score / totalW : 0;
      let t = 3; // rare / ~0.1%
      if (kind === 'on') {
        if ((st.everydayCnt >= 2 && share >= 0.10) || (st.everydayCnt >= 1 && share >= 0.30) || (idx === 0 && totalW === 0 && grade > 0 && grade <= 6)) {
          t = 1; // primary everyday reading
        } else if (st.everydayCnt >= 2 && share >= 0.04) {
          t = 2; // secondary everyday reading
        }
      } else {
        if ((st.everydayCnt >= 2 && share >= 0.10) || (st.n53Cnt >= 1 && share >= 0.06) || (st.everydayCnt >= 1 && share >= 0.30)) {
          t = 1;
        } else if (st.everydayCnt >= 1 && (st.n53Cnt >= 1 || share >= 0.04)) {
          t = 2;
        }
      }
      return { r, t };
    });

    const onTagged = tagReadings(onList, 'on');
    const kunTagged = tagReadings(kunList, 'kun');
    if (onTagged.length && onTagged.every((x) => x.t === 3) && kunTagged.every((x) => x.t === 3) && grade > 0 && grade <= 6) {
      onTagged[0].t = 1;
    }

    // Build Russian meanings from kanji-ru-overrides (highest priority), EN->RU gloss table & jmdict-rus fallback
    const ruSet = new Set();
    const examplesRu = [];
    if (Array.isArray(kanjiRuOverrides[ch]) && kanjiRuOverrides[ch].length) {
      for (const m of kanjiRuOverrides[ch]) {
        if (!m) continue;
        const example = m.match(/^(.+) \(в ([一-龯]+)\)$/);
        if (example) {
          examplesRu.push(example[2]+' — '+example[1]);
        } else if (/[一-龯]/.test(m)) {
          examplesRu.push(m);
          ruSet.add(m.split(/ в | \(/)[0]);
        } else ruSet.add(m);
      }
    } else {
      const isMilitary = enMeanings.some((m) => m.toLowerCase() === 'soldier');
      for (const em of enMeanings) {
        const low = em.toLowerCase().trim();
        const mapped = (isMilitary && low === 'private')
          ? 'рядовой'
          : (enRuGloss[low] || enRuGloss[low.replace(/^to\s+/, '').replace(/\s*\(.*?\)/g, '').trim()]);
        if (mapped) ruSet.add(mapped);
        if (ruSet.size >= 5) break;
      }
      if (ruSet.size < 2 && rusSingleMeanings.has(ch)) {
        for (const rm of rusSingleMeanings.get(ch)) {
          const cleanRm = cleanKanjiSingleRuMeaning(rm);
          if (cleanRm) ruSet.add(cleanRm);
          if (ruSet.size >= 4) break;
        }
      }
    }

    if (!ruSet.size && examplesRu.length) ruSet.add('значение в составе слова');
    const kEntry = {
      s: kc.misc?.strokeCounts?.[0] || 0,
      g: grade,
      j: jlpt,
      f: freq,
      on: onTagged,
      kun: kunTagged,
      ru: [...ruSet].slice(0, 5),
      en: enMeanings.slice(0, 4),
      rad: kradfile.kanji?.[ch] || []
    };
    if (examplesRu.length) kEntry.examplesRu = examplesRu;
    if (nanori.length) kEntry.nan = nanori.slice(0, 6);
    kanjiOut[ch] = kEntry;
  }

  const kanjiPayload = { radicals: radicalsRu, kanji: kanjiOut };
  const kanjiStats = writeGzipJson(path.join(DATA_OUT, 'kanji-db.json.gz'), kanjiPayload);
  console.log(`✓ kanji-db.json.gz: ${Object.keys(kanjiOut).length} kanji (${kanjiStats.rawKB} KB raw → ${kanjiStats.gzKB} KB gz)`);

  // Copy mushoku-glossary.json
  const glossaryMap = new Map();
  for (const g of glossaryList) glossaryMap.set(g.surface, g);
  fs.writeFileSync(path.join(DATA_OUT, 'mushoku-glossary.json'), JSON.stringify(glossaryList), 'utf8');

  console.log('=== 6. Tokenizing & Enriching Syosetsu Chapters ===');
  const compiledIdioms = compileIdiomMatchers(idiomsDb);

  const expectedPosSet = (posHint, posDetail1) => {
    if (posHint === '助詞') return new Set(['prt']);
    if (posHint === '助動詞') return new Set(['aux-v', 'aux', 'exp', 'adj-i']);
    if (posHint === '接続詞') return new Set(['conj', 'exp']);
    if (posHint === '副詞') return new Set(['adv', 'exp']);
    if (posHint === '連体詞') return new Set(['adj-pn', 'exp']);
    if (posHint === '感動詞') return new Set(['int', 'exp']);
    if (posHint === '接頭詞') return new Set(['pref', 'n']);
    if (posHint === '動詞') return new Set(['v5', 'v1', 'vs', 'vk', 'exp']);
    if (posHint === '形容詞') return new Set(['adj-i']);
    if (posHint === '名詞') {
      if (posDetail1 === '代名詞') return new Set(['pn', 'n']);
      if (posDetail1 === '数') return new Set(['num', 'n']);
      if (posDetail1 === '接尾') return new Set(['suf', 'ctr', 'n']);
      if (posDetail1 === '形容動詞語幹') return new Set(['adj-na', 'n']);
      if (posDetail1 === '非自立') return new Set(['n', 'prt', 'exp', 'aux-v']);
      return new Set(['n', 'vs', 'adj-na', 'pn', 'num', 'ctr']);
    }
    return null;
  };

  const scoreCandidate = (e, cand, readingHira, posHint, posDetail1) => {
    let sc = 0;
    const exp = expectedPosSet(posHint, posDetail1);
    const strictGrammar = posHint === '助詞' || posHint === '助動詞' || posHint === '接続詞' || posHint === '感動詞' || posHint === '接頭詞' || posDetail1 === '接尾';
    if (exp) {
      if (exp.has(e.pos)) sc += 35;
      else if (strictGrammar) sc -= 35;
      else sc -= 8;
    }
    if (e.ru && e.ru.length) sc += 25;

    const isKanaRead = Boolean(readingHira && /^[ぁ-ゖー]+$/.test(readingHira));
    if (isKanaRead) {
      const eHira = katakanaToHiragana(e.r);
      const eAltHiras = (e.ra || []).map((x) => katakanaToHiragana(x));
      const eStem = eHira.length > 1 ? eHira.slice(0, -1) : eHira;
      const isInflecting = posHint === '動詞' || posHint === '形容詞' || posHint === '助動詞';
      const altIdx = eAltHiras.indexOf(readingHira);
      const isRareAlt = altIdx >= 0 && Array.isArray(e.rr) && e.rr.includes(altIdx + 1);
      if (eHira === readingHira) {
        sc += 65;
      } else if (altIdx >= 0) {
        sc += isRareAlt ? -40 : 65;
      } else if (
        isInflecting &&
        eHira.endsWith('する') &&
        readingHira.startsWith(eHira.slice(0, -2)) &&
        'しさすせそ'.includes(readingHira[eHira.length - 2] || '')
      ) {
        sc += 58;
      } else if (isInflecting && eStem && readingHira.startsWith(eStem)) {
        sc += 45;
      } else if (isInflecting && eHira.length <= 2 && eHira[0] === readingHira[0]) {
        sc += 25;
      } else {
        sc -= 45;
      }
    }

    if (e.c) sc += 12;
    if (hasKanji(cand)) {
      const kIdx = (e.k || []).indexOf(cand);
      if (kIdx < 0) sc -= 30;
      else if ((e.rk || []).includes(kIdx)) sc -= 55;
      else if (kIdx === 0) sc += 18;
      else sc += 8;
    } else {
      const isKanaEntry = !e.k || e.k.length === 0;
      if (strictGrammar || posHint === '感動詞' || posHint === '連体詞' || posDetail1 === '非自立') {
        sc += isKanaEntry ? 30 : -30;
      } else {
        sc += isKanaEntry ? 10 : 0;
      }
    }
    if (e.j) sc += e.j * 2;
    return sc;
  };

  const pickDict = (surf, basic, readingHira, posHint, posDetail1, left = '', right = '') => {
    if (surf === 'ならない' && basic === 'なる') {
      if (/(?:ては|では|ねば|なければ|なきゃ|ちゃ|じゃ|なくては)$/.test(left)) {
        const prohib = byIdOrSurface('2083990', 'ならない');
        if (prohib) return prohib;
      }
      const naru = bySurface.get('なる')?.find((e) => e.id === 'ov-116') || bySurface.get('なる')?.find((e) => e.pos === 'v5' && !e.k?.length && e.r === 'なる');
      if (naru) return naru;
    }
    if (!hasKanji(surf) && basic === 'つける' && posHint === '動詞') {
      const isLight = /(?:火|明かり|灯|電気|ランプ|松明|ろうそく|ロウソク|蝋燭)[をがはも]?$/.test(left);
      const targetId = isLight ? '1610400' : '1495770';
      const preferred = (bySurface.get('つける') || []).find((e) => e.id === targetId);
      if (preferred) return preferred;
    }
    if (!hasKanji(surf) && basic === 'すむ' && posHint === '動詞') {
      if (/(?:タダでは|ただでは|これでは|それでは|ずに)$/.test(left)) {
        const sumu = (bySurface.get('すむ') || []).find((e) => e.id === '1295070');
        if (sumu) return sumu;
      }
    }

    const baseCands = [surf, basic].filter(Boolean);
    if (posHint === '動詞' && basic) {
      if (basic.endsWith('す') && !basic.endsWith('する')) baseCands.push(`${basic}る`);
      if (basic.endsWith('ず') && basic.length > 1) baseCands.push(`${basic.slice(0, -1)}じる`, `${basic}る`);
    }
    if ((posHint === '動詞' || posHint === '形容詞') && /[\u30A1-\u30FF]/.test(`${surf}${basic}`)) {
      if (surf) baseCands.push(katakanaToHiragana(surf));
      if (basic) baseCands.push(katakanaToHiragana(basic));
    }
    const candidates = [...new Set(baseCands)];
    let best = null;
    let bestScore = -999;
    for (const cand of candidates) {
      const list = bySurface.get(cand);
      if (!list || !list.length) continue;
      for (const e of list) {
        let sc = scoreCandidate(e, cand, readingHira, posHint, posDetail1);
        if (posHint === '動詞' && basic === '来る' && surf !== '来る' && surf !== 'きたる') {
          if (e.pos === 'vk' || e.id === '1547720') sc += 40;
          else if (e.id === '1591270') sc -= 60;
        }
        if (sc > bestScore) {
          bestScore = sc;
          best = e;
        }
      }
    }
    if (best) return best;

    // Only trim adverb trailing と as a fallback when direct forms failed
    if (posHint === '副詞' && surf && surf.endsWith('と') && surf.length >= 2) {
      const trimmed = surf.slice(0, -1);
      const list = bySurface.get(trimmed);
      if (list && list.length) {
        const effReading = readingHira?.endsWith('と') ? readingHira.slice(0, -1) : readingHira;
        for (const e of list) {
          const sc = scoreCandidate(e, trimmed, effReading, posHint, posDetail1);
          if (sc > bestScore) {
            bestScore = sc;
            best = e;
          }
        }
        if (best) return best;
      }
    }

    const deconvs = deconjugate(surf);
    for (const d of deconvs) {
      const list = bySurface.get(d.base);
      if (!list || !list.length) continue;
      for (const e of list) {
        const sc = scoreCandidate(e, d.base, readingHira, posHint, posDetail1);
        if (sc > bestScore) {
          bestScore = sc;
          best = e;
        }
      }
      if (best) return best;
    }
    return null;
  };
  function byIdOrSurface(id, surf) {
    return (bySurface.get(surf) || []).find((e) => e.id === id) || null;
  }

  // Only normalize reviewed readings. Author ruby always takes precedence.
  const fixedReadings = new Map(Object.entries({
    '敵方':'てきがた',
    一人:'ひとり', 二人:'ふたり', 一人で:'ひとりで', 四人:'よにん', '４人':'よにん',
    一件:'いっけん', 一歩:'いっぽ', 一ヶ月:'いっかげつ', 被告人:'ひこくにん',
    王都:'おうと', 人気者:'にんきもの', 数日:'すうじつ', 数日後:'すうじつご',
    一週間:'いっしゅうかん', 一発:'いっぱつ', 一階:'いっかい', '１階':'いっかい',
    一通:'いっつう', 一本:'いっぽん', 一晩:'ひとばん', 一戦:'いっせん', 一国:'いっこく',
    城内:'じょうない', 総力戦:'そうりょくせん', 料理人:'りょうりにん', 一番上:'いちばんうえ',
    乱暴者:'らんぼうもの', 正直者:'しょうじきもの', 厄介者:'やっかいもの', 邪魔者:'じゃまもの',
    下唇:'したくちびる', 親兄弟:'おやきょうだい', 大掃除:'おおそうじ', 参考人:'さんこうにん',
    一日中:'いちにちじゅう', 入り口:'いりぐち', 後ろ盾:'うしろだて', 臆病風:'おくびょうかぜ',
    小枝:'こえだ', 三日:'みっか', 一点:'いってん', 一回:'いっかい', 一種:'いっしゅ',
    籠城:'ろうじょう', 田舎者:'いなかもの', 勇猛:'ゆうもう', 魔導:'まどう', 真っ二つ:'まっぷたつ',
    総大将:'そうだいしょう', 何千:'なんぜん', 心配性:'しんぱいしょう', 殺人鬼:'さつじんき',
    '２０歳':'はたち', '１０日':'とおか', 今朝方:'けさがた', 炊事場:'すいじば',
    一箇所:'いっかしょ', 運動不足:'うんどうぶそく', 物見櫓:'ものみやぐら', 配達人:'はいたつにん',
    二つ名:'ふたつな', 剣聖:'けんせい', いつも通り:'いつもどおり', 前王:'ぜんおう',
    前国王:'ぜんこくおう', 力加減:'ちからかげん', お咎め無し:'おとがめなし', 賞金首:'しょうきんくび',
    騎士団:'きしだん', 敵対国:'てきたいこく', 難易度:'なんいど', 先ほど:'さきほど'
  }));

  function mergeAndBuildParagraph(rawPara, kToks) {
    const text = rawPara.text;
    const idioms = detectIdioms(text, compiledIdioms);
    const idiomAt = (pos) => idioms.find((id) => pos >= id.start && pos < id.end);
    const rubyByStart = new Map();
    if (rawPara.rubies) {
      for (const rb of rawPara.rubies) rubyByStart.set(rb.start, rb);
    }

    // Track exact character offsets of kuromoji tokens
    const rawItems = [];
    let cursor = 0;
    for (const kt of kToks) {
      const idx = text.indexOf(kt.surface_form, cursor);
      const start = idx >= 0 ? idx : cursor;
      const end = start + kt.surface_form.length;
      cursor = end;
      rawItems.push({ kt, start, end });
    }

    const hasRubyConflict = (fromIdx, toIdx) => {
      for (let k = fromIdx; k <= toIdx; k++) {
        const rbHere = rubyByStart.get(rawItems[k].start);
        if (rbHere && (k > fromIdx || rbHere.end > rawItems[fromIdx].end)) return true;
      }
      return false;
    };

    const consumeAuxChain = (startIdx, initSurf, initRead, stemPos) => {
      let endIdx = startIdx;
      let combinedSurf = initSurf;
      let combinedRead = initRead;
      while (endIdx + 1 < rawItems.length) {
        if (rubyByStart.has(rawItems[endIdx + 1].start)) break;
        const nxt = rawItems[endIdx + 1].kt;
        const nxt2 = rawItems[endIdx + 2]?.kt;
        const nxt3 = rawItems[endIdx + 3]?.kt;
        // Do not swallow やめたまえ's た+ま+え or 立ち行きませぬ's ませ+ぬ into the verb
        if (nxt.surface_form === 'た' && nxt2?.surface_form === 'ま' && nxt2?.pos === 'フィラー' && nxt3?.surface_form === 'え' && nxt3?.pos === 'フィラー') {
          break;
        }
        if (nxt.surface_form === 'ませ' && nxt.basic_form === 'ませる' && nxt2?.surface_form === 'ぬ') {
          break;
        }
        const isAux = nxt.pos === '助動詞' ||
          (nxt.pos === '助詞' && nxt.pos_detail_1 === '接続助詞' && ['て', 'で'].includes(nxt.surface_form)) ||
          (nxt.pos === '動詞' && nxt.pos_detail_1 === '非自立' && ['いる', 'いた', 'い', 'ある', 'おく', 'しまう', 'みる', 'くる', 'いく'].includes(nxt.basic_form));
        if (!isAux) break;
        if (['だ', 'です', 'だろう', 'らしい', 'ようだ'].includes(nxt.basic_form) && stemPos === '動詞') break;
        combinedSurf += nxt.surface_form;
        if (nxt.reading) combinedRead += katakanaToHiragana(nxt.reading);
        endIdx++;
      }
      return { endIdx, combinedSurf, combinedRead };
    };

    // Step A: Merge glossary terms, author <ruby> spans, broken Kuromoji splits, compound nouns/counters, and conjugated verb+auxiliaries cleanly
    const merged = [];
    let i = 0;
    while (i < rawItems.length) {
      const cur = rawItems[i];
      const s0 = cur.kt.surface_form;
      const s1 = rawItems[i + 1]?.kt.surface_form || '';
      const s2 = rawItems[i + 2]?.kt.surface_form || '';
      const s3 = rawItems[i + 3]?.kt.surface_form || '';

      // 1. Check author <ruby> span starting here
      const rb = rubyByStart.get(cur.start);
      if (rb) {
        let j = i;
        while (j + 1 < rawItems.length && rawItems[j + 1].end <= rb.end) j++;
        if (rawItems[j].end === rb.end) {
          const surf = text.slice(rb.start, rb.end);
          merged.push({
            surf,
            start: rb.start,
            end: rb.end,
            basic: surf,
            reading: katakanaToHiragana(rb.rt),
            forcedRuby: rb.rt,
            pos: '名詞',
            posDetail1: '一般'
          });
          i = j + 1;
          continue;
        }
      }

      // 2. Check Mushoku glossary multi-token spans
      let glMatch = null;
      for (const g of glossaryList) {
        if (text.startsWith(g.surface, cur.start)) {
          if (!glMatch || g.surface.length > glMatch.surface.length) glMatch = g;
        }
      }
      if (glMatch) {
        const targetEnd = cur.start + glMatch.surface.length;
        let j = i;
        while (j + 1 < rawItems.length && rawItems[j + 1].end <= targetEnd) j++;
        if (rawItems[j].end === targetEnd) {
          merged.push({
            surf: glMatch.surface,
            start: cur.start,
            end: targetEnd,
            basic: glMatch.surface,
            reading: katakanaToHiragana(glMatch.reading),
            glossary: glMatch.surface,
            pos: '名詞',
            posDetail1: '固有名詞'
          });
          i = j + 1;
          continue;
        }
      }

      // 2.5 Fix systematic Kuromoji splits (only when no author ruby spans across them)
      if (s0 === '言い訳' && s1 === 'が' && s2 === 'まし' && s3 === 'い' && !hasRubyConflict(i, i + 3)) {
        merged.push({
          surf: '言い訳がましい',
          start: cur.start,
          end: rawItems[i + 3].end,
          basic: '言い訳がましい',
          reading: 'いいわけがましい',
          pos: '形容詞',
          posDetail1: '自立'
        });
        i += 4;
        continue;
      }
      if (s0 === 'イラ' && /^つ(?:い|く|き|か)$/.test(s1) && rawItems[i + 1].kt.pos === '動詞' && !hasRubyConflict(i, i + 1)) {
        const { endIdx, combinedSurf, combinedRead } = consumeAuxChain(i + 1, s0 + s1, 'いら' + katakanaToHiragana(rawItems[i + 1].kt.reading || s1), '動詞');
        merged.push({ surf: combinedSurf, start: cur.start, end: rawItems[endIdx].end, basic: 'イラつく', reading: combinedRead, pos: '動詞', posDetail1: '自立' });
        i = endIdx + 1;
        continue;
      }
      if (s0 === '欲' && rawItems[i].kt.pos_detail_1 === 'サ変接続' && (katakanaToHiragana(cur.kt.reading || '') === 'ほっ' || s1 === 'し' || s1 === 'する' || s1 === 'すれ') && ['し', 'する', 'すれ', 'さ'].includes(s1) && !hasRubyConflict(i, i + 1)) {
        const { endIdx, combinedSurf, combinedRead } = consumeAuxChain(i + 1, s0 + s1, 'ほっ' + katakanaToHiragana(rawItems[i + 1].kt.reading || s1), '動詞');
        merged.push({ surf: combinedSurf, start: cur.start, end: rawItems[endIdx].end, basic: '欲する', reading: combinedRead, pos: '動詞', posDetail1: '自立' });
        i = endIdx + 1;
        continue;
      }
      if (s0 === '攻め' && rawItems[i].kt.basic_form === '攻める' && rawItems[i + 1]?.kt.basic_form === '入る' && /^入[らりるっれ]/.test(s1) && !hasRubyConflict(i, i + 1)) {
        const stemRead = katakanaToHiragana(rawItems[i + 1].kt.reading || '').replace(/^はい/, 'い');
        const { endIdx, combinedSurf, combinedRead } = consumeAuxChain(i + 1, s0 + s1, 'せめ' + stemRead, '動詞');
        merged.push({ surf: combinedSurf, start: cur.start, end: rawItems[endIdx].end, basic: '攻め入る', reading: combinedRead, pos: '動詞', posDetail1: '自立' });
        i = endIdx + 1;
        continue;
      }
      if (s0 === 'いい' && cur.kt.pos === '形容詞' && /^忘れ/.test(s1) && rawItems[i + 1].kt.pos === '動詞' && !hasRubyConflict(i, i + 1)) {
        const { endIdx, combinedSurf, combinedRead } = consumeAuxChain(i + 1, s0 + s1, 'いい' + katakanaToHiragana(rawItems[i + 1].kt.reading || s1), '動詞');
        merged.push({ surf: combinedSurf, start: cur.start, end: rawItems[endIdx].end, basic: '言い忘れる', reading: combinedRead, pos: '動詞', posDetail1: '自立' });
        i = endIdx + 1;
        continue;
      }
      if (s0 === 'いつも' && s1 === '通り' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'いつも通り', start: cur.start, end: rawItems[i + 1].end, basic: 'いつも通り', reading: 'いつもどおり', pos: '副詞', posDetail1: '一般' });
        i += 2;
        continue;
      }
      if (s0 === '先' && s1 === 'ほど' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: '先ほど', start: cur.start, end: rawItems[i + 1].end, basic: '先ほど', reading: 'さきほど', pos: '名詞', posDetail1: '副詞可能' });
        i += 2;
        continue;
      }
      if (s0 === 'とは' && s1 === 'いえ' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'とはいえ', start: cur.start, end: rawItems[i + 1].end, basic: 'とはいえ', reading: 'とはいえ', pos: '接続詞', posDetail1: '*' });
        i += 2;
        continue;
      }
      if (s0 === 'と' && s1 === 'は' && s2 === 'いえ' && !hasRubyConflict(i, i + 2)) {
        merged.push({ surf: 'とはいえ', start: cur.start, end: rawItems[i + 2].end, basic: 'とはいえ', reading: 'とはいえ', pos: '接続詞', posDetail1: '*' });
        i += 3;
        continue;
      }
      if (s0 === 'そう' && s1 === 'いえ' && s2 === 'ば' && !hasRubyConflict(i, i + 2)) {
        merged.push({ surf: 'そういえば', start: cur.start, end: rawItems[i + 2].end, basic: 'そういえば', reading: 'そういえば', pos: '接続詞', posDetail1: '*' });
        i += 3;
        continue;
      }
      if (s0 === 'てこ' && s1 === 'と' && s2 === 'は' && !hasRubyConflict(i, i + 2)) {
        merged.push({ surf: 'てことは', start: cur.start, end: rawItems[i + 2].end, basic: 'てことは', reading: 'てことは', pos: '接続詞', posDetail1: '*' });
        i += 3;
        continue;
      }
      if (s0 === 'どうして' && s1 === 'たん' && /^(?:だろ|だ|です)/.test(s2) && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'どう', start: cur.start, end: cur.start + 2, basic: 'どう', reading: 'どう', pos: '副詞', posDetail1: '助詞類接続' });
        merged.push({ surf: 'してた', start: cur.start + 2, end: cur.start + 5, basic: 'する', reading: 'してた', pos: '動詞', posDetail1: '自立' });
        merged.push({ surf: 'ん', start: cur.start + 5, end: rawItems[i + 1].end, basic: 'ん', reading: 'ん', pos: '名詞', posDetail1: '非自立' });
        i += 2;
        continue;
      }
      if (s0 === 'パッ' && s1 === 'クリ' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'パックリ', start: cur.start, end: rawItems[i + 1].end, basic: 'パックリ', reading: 'ぱっくり', pos: '副詞', posDetail1: '一般' });
        i += 2;
        continue;
      }
      if (s0 === 'そっ' && s1 === 'か' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'そっか', start: cur.start, end: rawItems[i + 1].end, basic: 'そっか', reading: 'そっか', pos: '感動詞', posDetail1: '*' });
        i += 2;
        continue;
      }
      if (s0 === 'あり' && s1 === 'うる' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'ありうる', start: cur.start, end: rawItems[i + 1].end, basic: 'ありうる', reading: 'ありうる', pos: '動詞', posDetail1: '自立' });
        i += 2;
        continue;
      }
      if (cur.kt.pos === '動詞' && s1 === 'た' && s2 === 'ま' && rawItems[i + 2]?.kt.pos === 'フィラー' && s3 === 'え' && rawItems[i + 3]?.kt.pos === 'フィラー' && !hasRubyConflict(i, i + 3)) {
        merged.push({ surf: s0, start: cur.start, end: cur.end, basic: cur.kt.basic_form !== '*' ? cur.kt.basic_form : s0, reading: katakanaToHiragana(cur.kt.reading || s0), pos: '動詞', posDetail1: cur.kt.pos_detail_1 });
        merged.push({ surf: 'たまえ', start: rawItems[i + 1].start, end: rawItems[i + 3].end, basic: 'たまえ', reading: 'たまえ', pos: '助動詞', posDetail1: '*' });
        i += 4;
        continue;
      }
      if (s0 === 'ませ' && cur.kt.basic_form === 'ませる' && s1 === 'ぬ' && !hasRubyConflict(i, i + 1)) {
        merged.push({ surf: 'ませぬ', start: cur.start, end: rawItems[i + 1].end, basic: 'ませぬ', reading: 'ませぬ', pos: '助動詞', posDetail1: '*' });
        i += 2;
        continue;
      }

      // 3. Merge compound nouns/counters/keigo verbs (e.g. 研究+棟 -> 研究棟, 三+人 -> 三人, ござい+ます -> ございます)
      if (cur.kt.pos === '名詞' || cur.kt.pos === '接頭詞' || cur.kt.surface_form === 'ござい') {
        let mergedComp = null;
        for (const spanLen of [3, 2]) {
          if (i + spanLen > rawItems.length) continue;
          if (hasRubyConflict(i, i + spanLen - 1)) continue;
          const slice = rawItems.slice(i, i + spanLen);
          const allMergeable = slice.every((it, idx) => {
            const p = it.kt.pos;
            const d1 = it.kt.pos_detail_1;
            if (p === '記号' || p === '助詞' || p === '接続詞') return false;
            if (d1 === '代名詞' || d1 === '非自立') return false;
            if (p === '助動詞') return idx > 0 && slice[0].kt.surface_form === 'ござい';
            return p === '名詞' || p === '接頭詞' || it.kt.surface_form === 'ござい';
          });
          if (!allMergeable) continue;
          const combSurf = slice.map((it) => it.kt.surface_form).join('');
          if (bySurface.has(combSurf)) {
            const combRead = slice.map((it) => katakanaToHiragana(it.kt.reading || it.kt.surface_form)).join('');
            mergedComp = {
              surf: combSurf,
              start: cur.start,
              end: slice[slice.length - 1].end,
              basic: combSurf === 'ございました' || combSurf === 'ございます' ? 'ございます' : combSurf,
              reading: combRead,
              pos: slice[0].kt.pos,
              posDetail1: slice[0].kt.pos_detail_1,
              nextIdx: i + spanLen
            };
            break;
          }
        }
        if (mergedComp) {
          merged.push(mergedComp);
          i = mergedComp.nextIdx;
          continue;
        }
      }

      // 4. Merge Verb/Adj + Auxiliary chains (e.g. かかっ + た -> かかった, あっ + た -> あった, い + なく + なっ + た)
      const isInflecting =
        cur.kt.pos === '動詞' ||
        cur.kt.pos === '形容詞' ||
        (cur.kt.pos === '助動詞' && cur.kt.basic_form === 'ある' && cur.kt.surface_form === 'あっ');
      if (isInflecting) {
        const initRead = cur.kt.reading ? katakanaToHiragana(cur.kt.reading) : '';
        const stemPos = cur.kt.pos === '形容詞' ? '形容詞' : '動詞';
        const { endIdx, combinedSurf, combinedRead } = consumeAuxChain(i, cur.kt.surface_form, initRead, stemPos);
        merged.push({
          surf: combinedSurf,
          start: cur.start,
          end: rawItems[endIdx].end,
          basic: cur.kt.basic_form && cur.kt.basic_form !== '*' ? cur.kt.basic_form : combinedSurf,
          reading: combinedRead,
          pos: stemPos,
          posDetail1: cur.kt.pos_detail_1
        });
        i = endIdx + 1;
        continue;
      }

      merged.push({
        surf: cur.kt.surface_form,
        start: cur.start,
        end: cur.end,
        basic: cur.kt.basic_form && cur.kt.basic_form !== '*' ? cur.kt.basic_form : cur.kt.surface_form,
        reading: cur.kt.reading ? katakanaToHiragana(cur.kt.reading) : '',
        pos: cur.kt.pos,
        posDetail1: cur.kt.pos_detail_1
      });
      i++;
    }

    // Build final compact tokens
    const tokens = [];
    for (const m of merged) {
      if (m.pos === '記号' || /^[\s\u3000、。！？「」『』（）()…‥・―—〜～,.!?\-]+$/.test(m.surf)) {
        tokens.push({ s: m.surf, p: 1 });
        continue;
      }

      const left = text.slice(0, m.start);
      const right = text.slice(m.end);
      // Stutter single-kana repetition like 「ど、どうしました？」 -> treat stutter prefix as punctuation/no dict pollution
      if (/^[ぁ-ゖ]$/.test(m.surf) && right.startsWith('、' + m.surf) && (left === '' || /[「『（\s、。！？]$/.test(left))) {
        tokens.push({ s: m.surf, p: 1 });
        continue;
      }

      // Single-token Kuromoji fixes before dictionary lookup
      if (!m.forcedRuby) {
        if (m.surf === 'いい' && m.pos === '動詞' && m.basic === 'いう' && /^(?:でしょ|でしょう|だろう|です|だ|な|ね|よ|か|が|けど|。|」|$)/.test(right)) {
          m.pos = '形容詞';
          m.basic = 'いい';
        }
        if (/^行っ/.test(m.surf) && m.basic === '行う') {
          if (/(?:てき|てく|てお|てみ|たり)/.test(m.surf) || /^(?:まいり|参り|参れ|たり|も|大丈夫|時|事|アスラ)/.test(right) || /(?:一人で|三人で|このまま|上を|には|こないだ)$/.test(left) || /(?:俺|わたし|私)が$/.test(left)) {
            m.basic = '行く';
            m.reading = m.reading.replace(/^おこなっ/, 'いっ');
          }
        }
        if (/^通っ/.test(m.surf) && m.basic === '通う') {
          if (/(?:筋|スジ|街道)[はがのも]$/.test(left) || /^(?:通路|道|のと同じ|どのループ)/.test(right) || /てきた$/.test(m.surf)) {
            m.basic = '通る';
            m.reading = m.reading.replace(/^かよっ/, 'とおっ');
          }
        }
        if (m.surf === 'ふむ' && m.pos === '動詞' && (left === '' || /[「『、。\s]$/.test(left)) && (right === '' || /^[」』、。…！？\s]/.test(right))) {
          m.pos = '感動詞';
          m.basic = 'ふむ';
        }
        if (m.surf === 'いつか' && m.pos === '名詞' && !/月$/.test(left) && !/^[間目]/.test(right)) {
          m.pos = '副詞';
        }
        if (!hasKanji(m.surf) && m.basic === 'なれる' && /く$/.test(left)) {
          m.basic = 'なる';
          m.extraReason = 'потенциал';
        }
        if (m.surf === 'あれ' && right.startsWith('？') && (left === '' || /[「『\s。]$/.test(left))) {
          m.pos = '感動詞';
          m.basic = 'あれ';
        }
        if (m.surf === 'む' && m.pos === '名詞' && (left === '' || /[「『、。\s…]$/.test(left)) && (right === '' || /^[」』、。…！？\s]/.test(right))) {
          m.pos = '感動詞';
          m.basic = 'む';
        }
        if (m.surf === 'よし' && m.pos === '副詞' && (left === '' || /[「『、。\s]$/.test(left)) && /^[、！。]/.test(right)) {
          m.pos = '形容詞';
          m.basic = 'よし';
        }
        if (m.surf === '例え' && m.pos === '動詞' && m.basic === '例える' && !/[にを]$/.test(left)) {
          m.pos = '副詞';
          m.basic = '例え';
        }
        if (m.surf === 'ねえ' && m.pos === '助詞' && /(?:関係|意味|必要|仕方|しょうが)$/.test(left)) {
          m.pos = '助動詞';
          m.basic = 'ねえ';
        }
      }

      const idMatch = idiomAt(m.start);
      const gl = m.glossary ? glossaryMap.get(m.glossary) : glossaryMap.get(m.surf);
      const isLoreEntity = gl && (gl.category === 'Персонаж' || gl.category === 'Локация');
      const review = !m.forcedRuby && !isLoreEntity && reviewedReading(m.surf, left, right);
      const exact = review && bySurface.get(m.surf)?.find(e => e.k.includes(m.surf) && katakanaToHiragana(e.r) === review[0]);
      let entry = null;
      if (!isLoreEntity) {
        if (exact) entry = exact;
        else if (m.surf === 'あれ' && m.pos === '助動詞' && left.endsWith('で')) {
          entry = byIdOrSurface('2859257', 'あれ');
        } else if (m.surf === 'キリ' && /^[がも]?(?:無|な)い/.test(right)) {
          entry = byIdOrSurface('2679380', 'キリ');
        } else if (m.surf === 'じゃ' && /^(?:ない|なかっ|ねえ|ねぇ)/.test(right)) {
          entry = byIdOrSurface('2851029', 'じゃ');
        } else if (!hasKanji(m.surf) && m.pos === '動詞' && m.basic === 'おる') {
          entry = byIdOrSurface('1577985', 'おる');
        }
        if (!entry) entry = pickDict(m.surf, m.basic, review?.[0] || m.reading, m.pos, m.posDetail1, left, right);
      }

      const tok = { s: m.surf };
      if (review) tok.reviewSense = review[1];
      const finalRead = m.forcedRuby
        ? m.forcedRuby
        : (review?.[0] || fixedReadings.get(m.surf) || m.reading || (entry ? katakanaToHiragana(entry.r) : ''));

      if (finalRead && (hasKanji(m.surf) || m.forcedRuby) && finalRead !== katakanaToHiragana(m.surf)) {
        tok.r = finalRead;
      }
      // Some potential verbs are already in dictionary form according to
      // Kuromoji, although the linked dictionary entry is the plain verb
      // (or transitive -す verb like 動かせる -> 動かす).
      if (!m.forcedRuby && m.basic === m.surf && /[えけげせてねべめれ]る$/.test(m.surf)) {
        if (m.surf.endsWith('せる')) {
          const transBase = `${m.surf.slice(0, -2)}す`;
          const transEntry = (bySurface.get(transBase) || []).find((e) => e.pos?.startsWith('v') && (e.k || []).includes(transBase));
          if (transEntry) {
            entry = transEntry;
            m.basic = transBase;
            m.extraReason = 'потенциал';
          }
        }
        if (m.basic === m.surf && entry?.k?.length) {
          const potential = deconjugate(m.surf).find(d => entry.k.includes(d.base));
          if (potential && entry.pos?.startsWith('v')) m.basic = potential.base;
        }
      }
      if (m.forcedRuby) tok.author = true;
      if (tok.r && !m.forcedRuby && !fixedReadings.has(m.surf) && entry && m.basic === m.surf &&
          ![entry.r, ...(entry.ra || [])].map(katakanaToHiragana).includes(tok.r)) tok.uncertain = true;
      if (entry) tok.d = entry.id;
      if (m.basic && m.basic !== m.surf) {
        tok.b = m.basic;
        const match = deconjugate(m.surf).find(d => d.base === m.basic);
        if (match) tok.rs = match.reasons;
        else if (m.extraReason) tok.rs = [m.extraReason];
      } else if (entry && entry.k?.length && !entry.k.includes(m.surf) && m.surf !== entry.r) {
        const deconvs = deconjugate(m.surf);
        if (deconvs.length && (entry.k.includes(deconvs[0].base) || entry.r === deconvs[0].base)) {
          tok.b = deconvs[0].base;
          tok.rs = deconvs[0].reasons;
        }
      }
      if (gl) tok.g = gl.surface;
      if (idMatch) tok.idm = idMatch.idiomIdx;
      tokens.push(tok);
    }

    // Preserve explicit author ruby. Only join confirmed lexical boundaries.
    for (let i = 0; i + 1 < tokens.length; i++) {
      const a = tokens[i], b = tokens[i+1];
      if (a.author || b.author || a.g || b.g || a.idm != null || b.idm != null) continue;
      if (a.b && a.r && /^(叩か|倒さ)$/.test(a.s) && b.b === 'れる' && /^れ[ぁ-ゖ]*$/.test(b.s)) {
        tokens.splice(i,2,{...a,s:a.s+b.s,r:a.r+b.s,rs:['пассив',...(b.rs || [])]});
      }
    }
    return idioms.length ? { t: tokens, idioms } : { t: tokens };
  }

  const manifestChapters = [];
  const dictById = new Map(dictEntries.map((e) => [e.id, e]));
  const idiomRejects = readJson(path.join(SOURCES, 'idiom-rejects.json'));
  let rejectedIdioms = 0;
  const reviewer = makeSceneReviewer(dictById, [218,219,220,234].flatMap(start =>
    readJson(path.join(SOURCES, `review-${start}.json`))), compounds);
  const seenAdvKanji = new Set(); // non-basic kanji (N3–N1 and non-JLPT, excluding N5/N4)

  for (const ch of rawChapters) {
    const kParas = chapterTokensRaw.get(ch.ep);
    const outParas = [];
    const uniqKanji = new Set();
    const uniqWords = new Set();
    const idiomHits = new Set();
    let literaryCount = 0;
    let totalChars = 0;

    for (let idx = 0; idx < ch.paragraphs.length; idx++) {
      const rawP = ch.paragraphs[idx];
      totalChars += rawP.text.length;
      const built = mergeAndBuildParagraph(rawP, kParas[idx]);
      reviewer.apply(ch.ep, idx, built.t);
      // The pattern matched, but the sentence uses the words literally or in another expression.
      for (const row of idiomRejects.filter(r => r.ep === ch.ep && r.p === idx)) {
        const hits = (built.idioms || []).filter(x => x.expr === row.expr);
        if (!hits.length) throw Error('Stale idiom reject ' + JSON.stringify(row));
        for (const t of built.t) if (hits.some(x => x.idiomIdx === t.idm)) delete t.idm;
        built.idioms = built.idioms.filter(x => !hits.includes(x));
        if (!built.idioms.length) delete built.idioms;
        rejectedIdioms++;
      }
      // A word inside a set expression shows the expression, not its literal gloss.
      for (const hit of built.idioms || []) {
        const idiom = idiomsDb[hit.idiomIdx];
        if (!hit.curated || !idiom?.meaning_ru || hit.expr.startsWith('〜')) continue;
        const span = built.t.filter(t => t.idm === hit.idiomIdx);
        if (span.length < 2) continue;
        for (const t of span) if (t.d && hasKanji(t.s) && !t.reviewSense && !t.hint && !t.g && !t.author)
          t.hint = hit.expr + ' · ' + idiom.meaning_ru;
      }
      if (built.t.map(t=>t.s).join('') !== rawP.text) throw Error('Text changed in '+ch.ep+' ¶'+idx);
      outParas.push(built);

      for (const kc of extractKanjiChars(rawP.text)) uniqKanji.add(kc);
      for (const tok of built.t) {
        if (tok.p) continue;
        if (tok.d) {
          uniqWords.add(tok.d);
          const de = dictById.get(tok.d);
          if (de?.reg === 'literary' || de?.reg === 'archaic') literaryCount++;
        }
        if (tok.idm !== undefined) idiomHits.add(tok.idm);
      }
    }

    const kanjiByJlpt = { N5: 0, N4: 0, N3: 0, N2: 0, N1: 0, other: 0 };
    let repeatAdvKanji = 0;
    let newAdvKanji = 0;
    for (const kc of uniqKanji) {
      const j = kanjiOut[kc]?.j || 0;
      if (j >= 1 && j <= 5) kanjiByJlpt[`N${j}`]++;
      else kanjiByJlpt.other++;

      if (j === 0 || j <= 3) {
        if (seenAdvKanji.has(kc)) repeatAdvKanji++;
        else newAdvKanji++;
      }
    }
    for (const kc of uniqKanji) {
      const j = kanjiOut[kc]?.j || 0;
      if (j === 0 || j <= 3) seenAdvKanji.add(kc);
    }

    const chPayload = {
      id: `mt-${ch.ep}`,
      ep: ch.ep,
      arcId: ch.arcId,
      arcLabel: ch.arcLabel,
      title: ch.title,
      url: ch.url,
      stats: {
        chars: totalChars,
        paragraphs: outParas.length,
        uniqueKanji: uniqKanji.size,
        repeatAdvKanji,
        newAdvKanji,
        uniqueWords: uniqWords.size,
        idioms: idiomHits.size,
        literaryWords: literaryCount,
        kanjiByJlpt
      },
      paragraphs: outParas
    };

    fs.writeFileSync(path.join(CH_OUT, `mt-${ch.ep}.json`), JSON.stringify(chPayload), 'utf8');
    manifestChapters.push({
      id: chPayload.id,
      ep: ch.ep,
      arcId: ch.arcId,
      arcLabel: ch.arcLabel,
      title: ch.title,
      stats: chPayload.stats
    });
  }

  const manifest = {
    bookId: 'mushoku-v20',
    title: '無職転生 〜異世界行ったら本気だす〜 (Том 20)',
    subtitle: 'Web Novel Том 20 (Заноба) + LN Том 20 / WN 21 (Милис и Клифф)',
    builtAt: new Date().toISOString(),
    arcs: [
      { id: 'wn20-zanoba', label: 'Том 20 (WN) · Арка Занобы (Сироне)', jpArc: '第２０章　青年期　ザノバ編' },
      { id: 'ln20-millis', label: 'Том 20 (LN) / WN 21 · Арка Милиса и Клиффа', jpArc: '間章〜第２１章　青年期　クリフ編' }
    ],
    chapters: manifestChapters
  };
  fs.writeFileSync(path.join(DATA_OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  console.log(`✓ Built ${manifestChapters.length} chapters + manifest.json`);

  console.log('=== 6b. Building Novel Prior-Occurrence Index (' + HISTORY_FILE + ') ===');
  const makeSnippet = (paraText, matchStr, maxLen = 46) => {
    if (!paraText) return '';
    if (paraText.length <= maxLen) return paraText;
    const idx = matchStr ? paraText.indexOf(matchStr) : -1;
    if (idx < 0) return paraText.slice(0, maxLen - 1) + '…';
    const pad = Math.floor((maxLen - matchStr.length) / 2);
    let start = Math.max(0, idx - Math.max(6, pad));
    let end = Math.min(paraText.length, start + maxLen);
    if (end === paraText.length) start = Math.max(0, end - maxLen);
    return (start > 0 ? '…' : '') + paraText.slice(start, end) + (end < paraText.length ? '…' : '');
  };

  const snippets = [];
  const snippetToIdx = new Map();
  const internSnippet = (snip) => {
    let idx = snippetToIdx.get(snip);
    if (idx === undefined) {
      idx = snippets.length;
      snippets.push(snip);
      snippetToIdx.set(snip, idx);
    }
    return idx;
  };

  if (rejectedIdioms !== idiomRejects.length) throw Error('Unmatched idiom rejects');
  reviewer.finish();
  const reviewed = [];
  const joined = new Set(compounds.map(c => c.s));
  const studyPairs = new Map();
  const histWords = {};
  const positions = Object.create(null);
  const histKanji = {};
  const histWordSeenCh = new Map();
  const histKanjiSeenWords = new Map();

  for (let chIdx = 0; chIdx < rawChapters.length; chIdx++) {
    const ch = rawChapters[chIdx];
    const chBuilt = JSON.parse(fs.readFileSync(path.join(CH_OUT, `mt-${ch.ep}.json`), 'utf8'));
    for (let pIdx = 0; pIdx < chBuilt.paragraphs.length; pIdx++) {
      const pText = ch.paragraphs[pIdx]?.text || '';
      const toks = chBuilt.paragraphs[pIdx].t || [];
      for (const [tIdx,tok] of toks.entries()) {
        if (tok.p) continue;
        const entry = dictById.get(tok.d);
        const group=occurrenceKey(tok,entry);
        if (group) (positions[group] ||= []).push([chIdx,pIdx,tIdx]);
        const reading = katakanaToHiragana(tok.r || (!tok.b && entry?.r) || '');
        // Joined words are new tokens: no saved card can predate them, so they need no correction row.
        if (!tok.uncertain && tok.reviewSense && !joined.has(tok.s)) {
            const at = toks.indexOf(tok);
            reviewed.push({word:tok.s,reading:tok.r || '',id:tok.d,chapter:chIdx,p:pIdx,gloss:tok.reviewSense,
              phrase:toks.slice(Math.max(0,at-3),at+4).map(x=>x.s).join('')});
        }
        if (!tok.uncertain && /^[ぁ-ゖー]+$/.test(reading) && hasKanji(tok.s)) {
          const key = tok.s + '|' + reading, first = studyPairs.get(key);
          const at = toks.indexOf(tok), around = () => toks.slice(Math.max(0,at-3),at+4).map(x=>x.s).join('');
          if (!first || first[7]===1) {
            const place = {tok,entry,para:chBuilt.paragraphs[pIdx],tIdx:at};
            const shown = analyzeWordContext({...place,idiom:idiomsDb[tok.idm]});
            if (!first) {
              const ctx = analyzeWordContext(place);
              const sense = ctx.contextGlosses.length===1 ? ctx.contextGlosses[0] : '';
              const phrase = tok.s.length === 1 || sense || tok.rs?.includes('пассив') ? around() : '';
              // Last, whether the word stands inside an expression here: 0 no, 1 yes.
              studyPairs.set(key,[tok.s,reading,tok.d || '',chIdx,pIdx,formatRuGloss(sense),phrase,shown.phraseHint ? 1 : 0]);
            } else if (checkedChapters.has('mt-'+ch.ep) && !tok.g && !glossaryMap.has(tok.s) && selectedSense(shown,entry)) {
              // The first place was a part of an expression, so the meaning is asked from here, where
              // the word stands alone. Unchecked chapters may hide more expressions and do not count.
              first[7] = [chIdx,pIdx,selectedSense(shown,entry),around()];
            }
          }
        }
        const wordBase = tok.b || tok.s;
        if (!hasKanji(wordBase)) continue;

        let needWord = false;
        if (!histWords[wordBase]) {
          histWords[wordBase] = [];
          histWordSeenCh.set(wordBase, new Set());
        }
        const chSet = histWordSeenCh.get(wordBase);
        if (histWords[wordBase].length < 2 && !chSet.has(chIdx)) {
          needWord = true;
        }

        const kList = [];
        for (const kch of new Set(extractKanjiChars(wordBase))) {
          if (!histKanji[kch]) {
            histKanji[kch] = [];
            histKanjiSeenWords.set(kch, new Set());
          }
          const wSet = histKanjiSeenWords.get(kch);
          if (histKanji[kch].length < 5 && !wSet.has(wordBase)) {
            kList.push(kch);
          }
        }

        if (!needWord && !kList.length) continue;
        const sIdx = internSnippet(makeSnippet(pText, tok.s));

        if (needWord) {
          chSet.add(chIdx);
          histWords[wordBase].push([chIdx, pIdx, sIdx, (tok.b && dictById.get(tok.d)?.r) || tok.r || '', tok.d || '']);
        }
        for (const kch of kList) {
          histKanjiSeenWords.get(kch).add(wordBase);
          histKanji[kch].push([chIdx, pIdx, wordBase, (tok.b && dictById.get(tok.d)?.r) || tok.r || '', tok.d || '', sIdx, !!tok.uncertain]);
        }
      }
    }
  }
  const novelHistory = {
    reviewed, superseded:reviewer.superseded, studyPairs:[...studyPairs.values()],
    chapters: manifestChapters.map((c) => ({ id: c.id, ep: c.ep, title: c.title })),
    snippets,
    words: histWords,
    kanji: histKanji
  };
  writeGzipJson(path.join(DATA_OUT,'word-positions.json.gz'),positions);
  const histStats = writeGzipJson(path.join(DATA_OUT, HISTORY_FILE), packHistory(novelHistory));
  fs.rmSync(path.join(DATA_OUT, 'novel-history.json.gz'), { force: true }); // The layout up to v21.12.
  console.log(`✓ ${HISTORY_FILE}: ${Object.keys(histWords).length} words, ${Object.keys(histKanji).length} kanji, ${snippets.length} snippets (${histStats.rawKB} KB raw → ${histStats.gzKB} KB gz)`);

  console.log('=== 7. Copying PWA frontend assets & JSZip ===');
  copyDirRecursive(APP_DIR, DIST);
  const jszipSrc = path.join(ROOT, 'node_modules', 'jszip', 'dist', 'jszip.min.js');
  fs.copyFileSync(jszipSrc, path.join(DIST, 'vendor', 'jszip.min.js'));

  fs.writeFileSync(path.join(DIST, 'icons', 'icon-192.png'), generatePng(192, false));
  fs.writeFileSync(path.join(DIST, 'icons', 'icon-512.png'), generatePng(512, false));
  fs.writeFileSync(path.join(DIST, 'icons', 'icon-maskable-512.png'), generatePng(512, true));
  fs.writeFileSync(path.join(DIST, '.nojekyll'), '');
  console.log('✓ PWA build complete in jp-reader/dist/');
}

main().catch((err) => {
  console.error('BUILD ERROR:', err);
  process.exit(1);
});
