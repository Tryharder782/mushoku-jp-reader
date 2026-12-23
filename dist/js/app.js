import {
  loadSettings,
  saveSettings,
  getScrollMap,
  saveScrollPosition,
  getStudyStep,
  incrementStudyStep,
  getPartProgressMap,
  savePartProgress,
  getAllWordStates,
  setWordState, saveLookupWord,
  getAllKanjiStates,
  setKanjiState,
  saveImportedBook,
  getImportedBooks,
  getImportedChapter,
  deleteImportedBook,
  getAiCached,
  setAiCached,
  getAiThread,
  setAiThread,
  deleteAiThread,
  exportFullBackup,
  importFullBackup,
  getStudyLog,
  appendStudyEvents
} from './db.js';
import { checkpointSession, checkpointObservations, checkpointRetryDelays, scheduleCheckpoint, openedReviewState, noteOpened, viewedPostponed, postponedToSave, nextStudyDay, readingResults, remember, blockedUntil, record, gapFor, chapterPlan, gradeWord, wordQueue, sessionSize, shortSession, grammarHint, selectFuriganaProbes, pickNextSceneProbeParagraph, sceneProbeHistory, summarizeSceneProbes, extendedPartSession, extractReadObstacles, makeStudyEvent, summarizeIndependentReading, summarizeQuizOutcomeLine } from './practice.js';
import { DictionaryStore } from './dict.js';
import { importBookFile } from './importer.js';
import {
  buildSentenceContextPreamble,
  buildAutoAnalysisPrompt,
  chatWithLLM
} from './llm.js';
import {
  extractKanjiChars,
  hasKanji,
  katakanaToHiragana,
  normalizeHiraganaAnswer,
  alignWordReading,
  buildRubySegments,
  applyFuriganaVisibility,
  decomposeCompoundWord,
  REGISTER_META
} from './jp-analyzer.js';
import {
  checkReading, readingCue, spokenForm, studyCard, automaticReadingWarning, applyReadingReviews, lookupWordCard, mergeLookupWord,
  computeAdaptiveChapterParts,
  buildPartQuizDeck,
  buildSrsReviewDeck, readScopeFor
} from './study-engine.js';
import {
  formatRuGloss,
  formatRuGlossHtml,
  analyzeWordContext, occurrenceCounts, selectedSense, readingPreview, lookupPosition, priorLookups, readingHelp,
  analyzeKanjiContext
} from './context-helper.js';

const dict = new DictionaryStore();
let settings = null;
let wordStates = new Map();
let reviewedAliases = new Map();
let kanjiStates = new Map();
let scrollMap = {};
let partProgressMap = {};
let studyStep = 0;
let importedBooks = [];
let currentChapter = null;
let currentChapterParts = [];
let currentPartIdx = 0;
let quickMarkMode = false;
let quickMarkList = null;
let activeQuiz = null;
let activeSceneProbe = null;
let studyLog = [];
let selectedTokenEl = null;
let inspectorStack = [];
let studyTab = 'search';
const statusLabel = { known:'Знаю', learning:'Учу', ignore:'Скрыто' };
let flashTask = null;
let gapMode = false;
let checkpointDeck;
let scrollTimer;
const appVersion = 'v21.12';
// This update keeps the v21.5 draft schema. Never rebuild a running queue.
const draftKey = 'mt-reader-quiz-v21.5';

async function logStudyEvents(newEvents) {
  if (!Array.isArray(newEvents) || !newEvents.length) return;
  // A second tap may arrive before IndexedDB completes the first write.
  studyLog = studyLog.concat(newEvents).slice(-10000);
  try { await appendStudyEvents(newEvents); } catch { console.warn('Не удалось сохранить событие чтения'); }
}

function canSpeakJa() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof window.SpeechSynthesisUtterance === 'function';
}

function speakVerifiedKana(kana, meta = {}) {
  const text = normalizeHiraganaAnswer(String(kana || ''));
  if (!text || !canSpeakJa()) return;
  try {
    window.speechSynthesis.cancel();
    const u = new window.SpeechSynthesisUtterance(text);
    u.lang = 'ja-JP';
    u.rate = 0.92;
    const voices = window.speechSynthesis.getVoices?.() || [];
    const jaVoice = voices.find((v) => /^ja\b/i.test(v.lang));
    if (jaVoice) u.voice = jaVoice;
    window.speechSynthesis.speak(u);
    record(settings, 'audioPlays', true);
    saveSettings(settings);
    logStudyEvents([makeStudyEvent({
      kind: 'audio_play',
      chapterId: currentChapter?.id || meta.chapterId || '',
      partIdx: typeof currentPartIdx === 'number' ? currentPartIdx : undefined,
      mode: meta.mode || '',
      word: meta.word || '',
      reading: text,
      kanji: meta.kanji || ''
    })]);
  } catch {}
}

function downloadAnalyticsJson() {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const payload = {
    appVersion,
    exportedAt: now.toISOString(),
    summary7d: summarizeIndependentReading(studyLog, kanjiStates, { windowDays: 7, now: now.getTime() }),
    settings: { ...settings, llmKey: '' },
    studyStep,
    partProgressMap,
    recallHistory: settings.recallHistory || {},
    sceneProbes: settings.sceneProbes || [],
    hints: settings.hints || {},
    viewed: settings.viewed || null,
    kanjiStates: [...kanjiStates.values()],
    wordStates: [...wordStates.values()],
    studyLog: studyLog.map(({localExample,localSense,...event})=>event)
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `mushoku-jp-analytics-${day}.json`;
  a.click();
}
function readDraft(mode) {
  try {
    const q = JSON.parse(localStorage.getItem(draftKey + mode));
    if (!q?.queue?.[q.idx] || q.step !== studyStep) return null;
    if (mode==='part' && (!q.adaptive || !q.partSpan)) return null;
    return q;
  } catch { return null; }
}
function getDraft(mode) {
  const q=readDraft(mode);
  if (!q || mode!=='part') return q;
  const part=currentChapterParts[currentPartIdx];
  if (q.chapterId!==currentChapter?.id || part?.start!==q.partSpan.start || part?.end!==q.partSpan.end) return null;
  return q;
}
function resumeQuiz(mode) {
  const q = getDraft(mode);
  if (!q) return false;
  activeQuiz = q;
  if (mode==='part') activeQuiz.totalParts=currentChapterParts.length;
  renderQuizModal();
  return true;
}


const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function gradeLabel(g) {
  if (!g) return '表外 (вне школьного списка)';
  if (g >= 1 && g <= 6) return `${g} класс нач. школы`;
  if (g === 8) return '常用 (средняя школа)';
  if (g === 9 || g === 10) return '人名用 (для имён)';
  return `Класс ${g}`;
}

function applyThemeAndTypography() {
  document.documentElement.style.setProperty('--ruby-size', settings.rubySize + '%');
  $('#ruby-size').value = settings.rubySize;
  $('#quiz-size').value = sessionSize(settings);
  if (settings.theme === 'sepia') {
    settings.theme = 'oled';
    saveSettings(settings);
  }
  const activeTheme = settings.theme || 'night';
  document.documentElement.setAttribute('data-theme', activeTheme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', activeTheme === 'oled' ? '#000000' : (activeTheme === 'paper' ? '#f6f3eb' : '#121418'));
  }
  const root = document.documentElement.style;
  root.setProperty('--jp-font', settings.font === 'sans' ? 'var(--font-jp-sans)' : 'var(--font-jp-serif)');
  root.setProperty('--reader-size', `${settings.fontSize || 19}px`);

  const rc = $('#reader-content');
  if (rc) {
    rc.classList.toggle('hl-idioms', !!settings.hlIdioms);
    rc.classList.toggle('hl-literary', !!settings.hlLiterary);
    rc.classList.toggle('hl-hard', settings.hlHardWords !== false);
    rc.classList.toggle('hl-glossary', settings.hlGlossary !== false);
    rc.classList.toggle('hl-learning', !!settings.hlLearning);
  }

  const modeLbl = { smart: 'あ Умная', all: 'あ Вся', off: 'あ Выкл' };
  $('#furigana-mode-label').textContent = modeLbl[settings.furiganaMode] || 'あ Умная';

  if (currentChapter) syncSupport();
  // Sync quick popover & settings UI
  $$('[data-set-theme]').forEach((b) => b.classList.toggle('active', b.dataset.setTheme === settings.theme));
  $$('[data-set-font]').forEach((b) => b.classList.toggle('active', b.dataset.setFont === settings.font));
  $$('[data-set-threshold]').forEach((b) => b.classList.toggle('active', Number(b.dataset.setThreshold) === Number(settings.furiganaThreshold)));
  if ($('#pop-font-size')) $('#pop-font-size').value = settings.fontSize || 19;
  if ($('#pop-size-val')) $('#pop-size-val').textContent = `${settings.fontSize || 19}px`;
  if ($('#chk-reading-parts')) $('#chk-reading-parts').checked = settings.readingMode !== 'full';
  if ($('#chk-hide-repeat')) $('#chk-hide-repeat').checked = settings.hideRepeatedFurigana !== false;
  if ($('#chk-hl-idioms')) $('#chk-hl-idioms').checked = !!settings.hlIdioms;
  if ($('#chk-hl-literary')) $('#chk-hl-literary').checked = !!settings.hlLiterary;
  if ($('#chk-hl-hard')) $('#chk-hl-hard').checked = settings.hlHardWords !== false;
  if ($('#chk-hl-glossary')) $('#chk-hl-glossary').checked = settings.hlGlossary !== false;
  if ($('#chk-hl-learning')) $('#chk-hl-learning').checked = !!settings.hlLearning;
  if ($('#set-threshold')) $('#set-threshold').value = String(settings.furiganaThreshold);
  if ($('#set-hide-repeat')) $('#set-hide-repeat').checked = settings.hideRepeatedFurigana !== false;
  if ($('#set-show-rare-always')) $('#set-show-rare-always').checked = !!settings.showRareAlways;
  if ($('#set-reading-parts')) $('#set-reading-parts').checked = settings.readingMode !== 'full';
  if ($('#set-part-kanji-target')) $('#set-part-kanji-target').value = String(settings.partKanjiTarget || 11);
  $('#set-adaptive-load').checked = settings.adaptiveLoad !== false;
  if ($('#set-review-quota')) $('#set-review-quota').value = String(Math.min(settings.reviewQuota ?? 3,3));
  if ($('#set-skip-jlpt')) $('#set-skip-jlpt').value = String(settings.testSkipJlpt ?? 0);
  if ($('#set-auto-known')) $('#set-auto-known').checked = settings.autoKnownOnQuizPass !== false;
  if ($('#set-compound-typing')) $('#set-compound-typing').checked = settings.enableCompoundTyping !== false;
  if ($('#set-checkpoint-mode')) $('#set-checkpoint-mode').value = settings.checkpointMode || 'short';
  $('#set-autosave-lookups').checked = settings.autoSaveLookups !== false;
  if ($('#set-include-external')) $('#set-include-external').checked = Boolean(settings.includeExternalInCheckpoint);
  if ($('#set-try-before-furigana')) $('#set-try-before-furigana').checked = settings.tryBeforeFurigana !== false;
  if ($('#set-audio-after-attempt')) $('#set-audio-after-attempt').checked = settings.enableAudioAfterAttempt !== false;
}

const GRAMMAR_SKIP_POS = new Set(['prt', 'aux-v', 'aux', 'conj', 'num', 'ctr', 'pn', 'suf', 'pref', 'int']);

function isHardWordToken(tok, entry) {
  if (!tok || tok.p || tok.g) return false;
  if (!hasKanji(tok.s)) return false;
  if (entry && GRAMMAR_SKIP_POS.has(entry.pos)) return false;
  if (entry?.j) return entry.j <= 2;
  const kChars = extractKanjiChars(tok.s);
  return kChars.some((c) => {
    const j = dict.getKanji(c)?.j || 0;
    return j === 0 || j <= 2;
  });
}

function getWordKey(tok, entry) {
  const base = baseWordKey(tok,entry);
  const alias = reviewedAliases.get(tok.s+'|'+(tok.r || ''));
  if (alias && wordStates.has(alias) && !wordStates.has(base)) return alias;
  const variant = 'form:' + JSON.stringify([base,tok.s,tok.r || '']);
  const old = wordStates.get(base);
  if (wordStates.has(variant) || ((old?.reviewed || (old?.fromLookup && old.status === 'learning')) &&
      (old.surface !== tok.s || (old.reading && tok.r && old.reading !== tok.r)))) return variant;
  return base;
}

function baseWordKey(tok, entry) {
  if (tok.g && (!entry || !entry.k?.includes(tok.s) || entry.k[0] !== tok.s)) return 'g:' + tok.g;
  if (entry?.id) return entry.id;
  if (tok.g) return `g:${tok.g}`;
  return `s:${tok.b || tok.s}`;
}

function shouldShowFurigana(tok, entry, wState) {
  if (settings.supportMode && settings.supportMode !== 'study') return false;
  if (!tok.r || !hasKanji(tok.s) && tok.r === tok.s) return false;
  if (!tok.r) return false;
  if (settings.furiganaMode === 'off') return false;
  if (settings.furiganaMode === 'all') return true;
  if (tok.uncertain) return false;
  if (settings.showRareAlways && (tok.author || isRareReading(tok))) return true;
  const same = !wState?.reading || wState.reading === (tok.b ? entry?.r : tok.r);
  const hint = settings.hints?.[hintKey(tok,entry)];
  if (hint?.last > (wState?.skills?.reading?.last || 0) && Date.now()-hint.last < 86400000) return true;
  if (same && wState?.status === 'known') return false;
  if (same && wState?.skills?.reading?.streak > 0) return false;
  if (wState?.status === 'learning' || !same) return true;
  if (buildRubySegments(tok.s, tok.r, dict.kanjiMap).some(seg =>
    seg.rt && kanjiStates.get(seg.text)?.readings && (kanjiStates.get(seg.text).readings[seg.rt]?.streak || 0) < 2)) return true;

  const thr = Number(settings.furiganaThreshold ?? 5);
  if (thr === 0) return true;

  // Check if rare kanji/reading flag exists
  if (settings.showRareAlways && entry) {
    if ((entry.rk && entry.rk.includes(0)) || (entry.rr && entry.rr.includes(0))) return true;
    const baseK = entry.k?.[0] || tok.b || tok.s;
    const baseR = entry.r || tok.r;
    if (hasKanji(baseK) && baseR) {
      const aligned = alignWordReading(baseK, baseR, dict.kanjiMap);
      if (aligned.some((a) => a.tier === 3)) return true;
    }
  }

  // Check JLPT levels of all kanji in surface
  const kChars = extractKanjiChars(tok.s);
  if (!kChars.length) return true;
  const minJlpt = Math.min(...kChars.map((c) => dict.getKanji(c)?.j || 0));
  if (minJlpt === 0) return true; // non-JLPT kanji -> always show furigana
  return minJlpt < thr; // e.g. thr=5 (hide N5): N4(4)<5 -> show! N5(5)<5 false -> hide!
}

function buildKanjiMeaningHint(surface) {
  const kChars = extractKanjiChars(surface);
  const parts = [];
  for (const ch of kChars) {
    const k = dict.getKanji(ch);
    if (k?.ru?.length) parts.push(`${ch} (${k.ru[0]})`);
  }
  return parts.length ? `Перевод слова не найден. Отдельные знаки · ${parts.join(' + ')}` : '';
}

function wordLabels(entry,counts) {
  const meta=REGISTER_META[entry?.reg];
  const style=entry?.style || (['daily','literary'].includes(entry?.reg) ? '' : meta?.label);
  const pieces=[];
  if (style) pieces.push('<span class="badge">'+esc(style)+'</span>');
  if (counts) {
    if (counts.earlier!==undefined) pieces.push('<span class="badge">Ранее в тексте · '+counts.earlier+'</span>');
    pieces.push('<span class="badge">Во всех главах ('+counts.chapters+') · '+counts.total+'</span>');
  }
  return pieces.join('');
}

function displayCard(card) {
  if (!card || card.customSense) return card;
  return {...card, ru:studyCard(card,dict)?.ru || ''};
}

// A saved word without a confirmed sense still shows what the current dictionary says, labelled as such.
function savedGloss(card) {
  if (card.ru) return card.ru;
  const entry = dict.getEntry(card.id);
  const text = entry && (selectedSense(null,entry) || readingPreview(null,entry)?.lines.join('; '));
  return text ? 'По словарю · ' + text : 'Значение не уточнено';
}

function renderWordGlossesHtml(entry, surface, ctxAnalysis = null, preview = null) {
  if (!entry) return '';
  if (ctxAnalysis) {
    const meaning=selectedSense(ctxAnalysis,entry);
    const other=(entry.ru || []).filter(g=>formatRuGloss(g)!==meaning &&
      !preview?.lines.includes(formatRuGloss(g).replace(/^\d+[.)]\s*/,'').trim()));
    const fallback=preview ? '<div class="ctx-meaning-box reading-preview"><div class="ctx-meaning-label">'+
      esc(preview.label)+'</div>'+preview.lines.map(line=>'<div>'+esc(line)+'</div>').join('')+'</div>'
      : '<div class="muted-sm">Нет надёжного перевода</div>';
    return (meaning ? '<div class="ctx-meaning-box"><div class="ctx-meaning-label">'+
      (ctxAnalysis.contextGlosses.length ? 'В этой фразе' : 'Словарное значение')+
      '</div>'+esc(meaning)+'</div>' : fallback)+
      (ctxAnalysis.diffNote ? '<div class="diff-alert">'+esc(ctxAnalysis.diffNote)+'</div>' : '')+
      (other.length ? '<details class="grammar-mini"><summary>Словарные варианты · '+other.length+
        '</summary><ul class="gloss-list">'+other.map(g=>'<li>'+formatRuGlossHtml(g,esc)+'</li>').join('')+'</ul></details>' : '')+
      (!meaning && !preview && !other.length ? renderWordGlossesHtml(entry,surface) : '');
  }
  if (entry.ru?.length) return '<ul class="gloss-list">'+entry.ru.map(g=>'<li>'+formatRuGlossHtml(g,esc)+'</li>').join('')+'</ul>';
  const hint = buildKanjiMeaningHint(entry.k?.[0] || surface);
  const enList = entry.en || [];
  return `
    ${hint ? `<div class="advice-line" style="color:var(--text);font-size:14px;margin:8px 0;">${esc(hint)}</div>` : ''}
    ${enList.length ? `
      <details class="kanji-all-readings" style="margin:6px 0 10px;">
        <summary>Нет в рус. словаре — показать англ. справку</summary>
        <ul class="gloss-list" style="margin-top:6px;">${enList.map((g) => `<li>${esc(g)}</li>`).join('')}</ul>
      </details>
    ` : ''}
  `;
}

function renderExamplesListHtml(examples) {
  if (!examples?.length) return '';
  return `
    <div class="examples-box">
      ${examples.map((ex) => {
        const attr = ex.glossary
          ? `data-inspect-glossary="${esc(ex.glossary)}"`
          : `data-inspect-word="${esc(ex.id)}"`;
        return `
          <button type="button" class="example-chip" ${attr}>
            <div class="example-head">
              <span class="example-ja">${esc(ex.surface)}</span>
              ${ex.reading ? `<span class="example-read">${esc(ex.reading)}</span>` : ''}
              ${ex.jlpt ? `<span class="badge jlpt-${ex.jlpt}" style="font-size:10px;padding:1px 6px;">N${ex.jlpt}</span>` : ''}
              ${ex.isGlossary ? `<span class="badge reg-fantasy" style="font-size:10px;padding:1px 6px;">MT</span>` : ''}
              ${ex.sameReading ? `<span class="badge reg-daily" style="font-size:10px;padding:1px 6px;">то же чтение</span>` : ''}
            </div>
            <div class="example-mean">${esc(ex.meaning)}</div>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

function highlightInSnippetHtml(snippet, targetWord) {
  const s = String(snippet || '');
  if (!s) return '';
  if (!targetWord) return esc(s);
  const idx = s.indexOf(targetWord);
  if (idx < 0) return esc(s);
  return `${esc(s.slice(0, idx))}<mark>${esc(targetWord)}</mark>${esc(s.slice(idx + targetWord.length))}`;
}

function renderNovelHistoryHtml(history, currentWord) {
  if (!history) return '';
  const hasExact = history.exactWord?.length > 0;
  const kanjiEntries = [...(history.byKanji?.entries() || [])].filter(([, list]) => list.length > 0);
  if (!hasExact && !kanjiEntries.length) return '';

  let html = `<div class="history-section"><div class="kanji-section-title" style="margin-top:0;">📖 Ранее в ранобэ</div>`;

  if (hasExact) {
    html += `<div class="general-meaning-label" style="margin-top:4px;">Слово «${esc(currentWord)}» встречалось ранее:</div>`;
    for (const occ of history.exactWord) {
      html += `
        <div class="history-item">
          <div class="history-where">${esc(occ.where)}</div>
          <div class="history-quote">${highlightInSnippetHtml(occ.snippet, occ.word || currentWord)}</div>
        </div>
      `;
    }
  }

  if (kanjiEntries.length) {
    html += `<div class="general-meaning-label" style="margin-top:10px;">Эти же кандзи в других словах ранее:</div>`;
    for (const [kch, occs] of kanjiEntries) {
      for (const occ of occs.slice(0, 2)) {
        html += `
          <div class="history-item">
            <div class="history-where">Кандзи <strong>${esc(kch)}</strong> · ${esc(occ.where)}</div>
            <div class="history-word-meta">
              <strong>${esc(occ.word)}</strong>${occ.reading ? ` (${esc(occ.reading)})` : ''}${occ.meaningShort ? ` — ${esc(occ.meaningShort)}` : ''}
            </div>
            <div class="history-quote">${highlightInSnippetHtml(occ.snippet, occ.word)}</div>
          </div>
        `;
      }
    }
  }

  html += `</div>`;
  return html;
}

function isRareReading(tok) {
  return hasKanji(tok.s) && tok.r && alignWordReading(tok.s, tok.r, dict.kanjiMap).some(a => a.tier === 3);
}

function renderTokenContent(span, tok, entry, wState, lastReadingMap) {
  const showBase = shouldShowFurigana(tok, entry, wState);
  if (!showBase || !tok.r) {
    span.textContent = tok.s;
    return;
  }

  const smart = settings.furiganaMode === 'smart' &&
    !(settings.showRareAlways && (tok.author || isRareReading(tok) || entry?.rk?.includes(0) || entry?.rr?.includes(0)));
  const segs = applyFuriganaVisibility(buildRubySegments(tok.s, tok.r, dict.kanjiMap), {
    lastReadingMap,
    dedup: smart && settings.hideRepeatedFurigana !== false,
    isKanjiKnown: smart && settings.autoKnownOnQuizPass && wState?.status !== 'learning' ? (c, r, text) => {
      const st = kanjiStates.get(c);
      return text === c && st?.status === 'known' && (st.manualKnown || st.readings?.[r]?.streak >= 2);
    } : null
  });
  const frag = document.createDocumentFragment();
  let renderedAnyRuby = false;

  for (const seg of segs) {
    if (!seg.rt) {
      frag.appendChild(document.createTextNode(seg.text));
      continue;
    }
    const ruby = document.createElement('ruby');
    ruby.appendChild(document.createTextNode(seg.text));
    const rt = document.createElement('rt');
    rt.textContent = seg.rt;
    ruby.appendChild(rt);
    frag.appendChild(ruby);
    renderedAnyRuby = true;
  }

  if (!renderedAnyRuby) {
    span.textContent = tok.s;
  } else {
    span.textContent = '';
    span.appendChild(frag);
  }
}

function isPartPassed(chapterId, partIdx, part) {
  const rec = partProgressMap[chapterId]?.completed?.[String(partIdx)];
  if (!rec || !rec.span || !part) return false;
  return rec.span.start === part.start && rec.span.end === part.end;
}

async function savePostponed(items, chapterId, partStart, now = Date.now()) {
  for (const item of postponedToSave(items || [],kanjiStates)) {
    const rec = await setKanjiState(item.ch,'learning',openedReviewState(item,{chapterId,partStart,now}));
    if (rec) kanjiStates.set(item.ch,rec);
  }
}

let movingPart = false;
async function moveFromPart(index, nextChapter = null) {
  if (movingPart || !currentChapter || (!nextChapter && !currentChapterParts[index])) return;
  movingPart = true;
  const chapter = currentChapter, from = currentPartIdx;
  const part = currentChapterParts[from];
  try {
    if ((nextChapter || index > from) && !isPartPassed(chapter.id,from,part)) {
      // Queue the part actually left, not intervening parts jumped over.
      const seenHere = new Set();
      for (let i=part.start; i<part.end; i++) {
        if (!settings.readParagraphs?.[chapter.id]?.[i]) continue;
        for (const tok of chapter.paragraphs[i].t) {
          for (const ch of extractKanjiChars(tok.s)) seenHere.add(ch);
        }
      }
      const skipped = [...checkpointDeck.targetKanji,...checkpointDeck.deferred].filter(ch=>seenHere.has(ch));
      await savePostponed(viewedPostponed(checkpointDeck.postponed,chapter.paragraphs,part,
        settings.readParagraphs?.[chapter.id]),chapter.id,part.start);
      for (const ch of skipped) {
        if (kanjiStates.has(ch)) continue;
        const rec = await setKanjiState(ch,'learning',{pending:true,firstChapterId:chapter.id,
          firstPartStart:part.start,nextReviewAt:Date.now(),nextReviewStep:studyStep});
        kanjiStates.set(ch,rec);
      }
      if (!part.locked) partProgressMap = await savePartProgress(chapter.id,from,null,{start:part.start,end:part.end});
      await logStudyEvents([makeStudyEvent({
        kind: 'part_skip',
        chapterId: chapter.id,
        partIdx: from,
        mode: settings.checkpointMode || 'short',
        score: skipped.length
      })]);
    }
    if (chapter !== currentChapter || from !== currentPartIdx) return;
    if (nextChapter) await openChapterById(nextChapter);
    else renderChapter(chapter,{partIdx:index,resetScroll:true});
  } finally { movingPart = false; }
}

function renderPartBar() {
  const bar = $('#reader-part-bar');
  if (!bar) return;
  const isPartsMode = settings.readingMode !== 'full' && currentChapterParts.length > 1;
  if (!isPartsMode || !currentChapter) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }

  const total = currentChapterParts.length;
  const part = currentChapterParts[currentPartIdx];
  const isPassed = isPartPassed(currentChapter.id, currentPartIdx, part);

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="part-bar-row">
      <button type="button" class="part-step-btn" id="btn-part-prev" ${currentPartIdx <= 0 ? 'disabled' : ''} aria-label="Предыдущая часть">◀</button>
      <div class="part-select-wrap">
        <select id="reader-part-select" aria-label="Выбор части главы">
          ${currentChapterParts.map((pt, idx) => {
            const doneMark = isPartPassed(currentChapter.id, idx, pt) ? ' ✓' : '';
            return `<option value="${idx}" ${idx === currentPartIdx ? 'selected' : ''}>Часть ${idx + 1} из ${total}${doneMark} (${pt.paraCount} абз.)</option>`;
          }).join('')}
        </select>
        <div class="part-meta-line">
          Впервые в главе: <strong>${(part.newKanji || part.newPracticalKanji || []).length}</strong>
          ${isPassed ? ' · <span class="part-passed-tag">✓ Тест пройден</span>' : ''}
        </div>
      </div>
      <button type="button" class="part-step-btn" id="btn-part-next" ${currentPartIdx >= total - 1 ? 'disabled' : ''} aria-label="Следующая часть">▶</button>
    </div>
    <div class="part-dots" aria-hidden="true">
      ${currentChapterParts.map((pt, idx) => {
        const cls = idx === currentPartIdx ? 'current' : (isPartPassed(currentChapter.id, idx, pt) ? 'done' : '');
        return `<span class="part-dot ${cls}" data-jump-part="${idx}"></span>`;
      }).join('')}
    </div>
  `;

  $('#btn-part-prev')?.addEventListener('click', () => {
    if (currentPartIdx > 0) renderChapter(currentChapter, { partIdx: currentPartIdx - 1, resetScroll: true });
  });
  $('#btn-part-next')?.addEventListener('click', () => {
    if (currentPartIdx < total - 1) moveFromPart(currentPartIdx + 1);
  });
  $('#reader-part-select')?.addEventListener('change', (e) => {
    const nextIdx = Number(e.target.value);
    if (!Number.isNaN(nextIdx)) moveFromPart(nextIdx);
  });
  bar.querySelectorAll('[data-jump-part]').forEach((dot) => {
    dot.onclick = () => moveFromPart(Number(dot.dataset.jumpPart));
  });
}

function practiceSettings() {
  return {...settings, readScope:readScopeFor(partProgressMap,settings.readParagraphs)};
}

function renderPartCheckpoint() {
  const box = $('#reader-part-checkpoint');
  if (!box) return;
  const isPartsMode = settings.readingMode !== 'full' && currentChapterParts.length > 1;
  if (!isPartsMode || !currentChapter) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const part = currentChapterParts[currentPartIdx];
  const cpMode = settings.checkpointMode === 'full' ? 'full' : 'short';
  const includeExternal = Boolean(settings.includeExternalInCheckpoint);
  const deck = checkpointSession(buildPartQuizDeck({
    chapter: currentChapter, part, dict, kanjiStates,
    settings: { ...practiceSettings(), checkpointOnly: true, includeExternalInCheckpoint: includeExternal, checkpointMode: cpMode },
    studyStep
  }), { ...settings, checkpointMode: cpMode }, kanjiStates, studyStep);
  checkpointDeck = deck;
  const totalParts = currentChapterParts.length;
  const isPassed = isPartPassed(currentChapter.id, currentPartIdx, part);
  const hasNextPart = currentPartIdx < totalParts - 1;
  const targetCount = deck.targetKanji.length;
  const allNewCount = deck.allPartTargets?.length ?? targetCount;
  const reviewCount = deck.reviewKanji.length;
  const chipList = quickMarkMode && quickMarkList ? quickMarkList : deck.targetKanji;

  const allChapters = dict.manifest?.chapters || [];
  const chIdx = allChapters.findIndex((c) => c.id === currentChapter.id);
  const nextChapterMeta = chIdx >= 0 && chIdx < allChapters.length - 1 ? allChapters[chIdx + 1] : null;
  const pending = deck.deferred.length;
  const cpSubText = !deck.questions.length
    ? 'Новых заданий пока нет.'
    : cpMode === 'short'
      ? `Короткий контроль · ${deck.questions.length} из ≤7 вопр. (чтение · ${deck.readingCount}, повтор · ${reviewCount}${deck.meaningCount ? `, смысл · ${deck.meaningCount}` : ''}). Новых в части · ${allNewCount}.`
      : `Новых кандзи в тесте · ${targetCount}. Задания на чтение · ${deck.readingCount}, на значение · ${deck.meaningCount}, повторение · ${reviewCount}.${pending ? ' Без надёжного задания · '+pending : ''}`;
  const tomorrow = [...new Set((deck.postponed || []).map(x=>x.word))];
  const savedQuiz = getDraft('part');
  const bd = deck.targetBreakdown || { tested: deck.targetKanji, seenOnly: [], unreliable: [] };
  const hasExtraBreakdown = bd.seenOnly.length > 0 || bd.unreliable.length > 0;

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="cp-card">
      <div class="cp-head">
        <div class="cp-title">Часть ${currentPartIdx + 1} из ${totalParts}</div>
        ${isPassed ? `<span class="badge reg-daily">✓ Тест пройден</span>` : `<span class="badge jlpt-3">Контроль кандзи</span>`}
      </div>
      <div class="cp-mode-toggle" role="group" aria-label="Режим контроля">
        <button type="button" class="cp-mode-btn ${cpMode === 'short' ? 'active' : ''}" data-cp-mode="short">Короткий (≤7)</button>
        <button type="button" class="cp-mode-btn ${cpMode === 'full' ? 'active' : ''}" data-cp-mode="full">Полный (≤8)</button>
      </div>
      <div class="cp-sub">${savedQuiz ? 'Сохранённый тест продолжится с прежними заданиями.' : cpSubText}</div>
      ${deck.load.adaptiveLoad && !savedQuiz && !isPassed ? `<div class="muted-sm">${deck.load.merged ? 'Объединены два отрывка · ' : ''}${deck.load.partChars} зн. · ${deck.load.reviewLimit ? 'повторений до '+deck.load.reviewLimit : 'без повторений'}</div>` : ''}
      ${tomorrow.length && !savedQuiz && !isPassed ? `<div class="muted-sm">Подсмотренные слова спросим завтра · ${tomorrow.map(esc).join(', ')}</div>` : ''}
      ${hasExtraBreakdown ? `
        <details class="cp-breakdown">
          <summary>Состав части: в тест ${bd.tested.length} · только встретились ${bd.seenOnly.length}${bd.unreliable.length ? ` · без надёжного задания ${bd.unreliable.length}` : ''}</summary>
          <div class="cp-bd-row"><strong>Проверены (${bd.tested.length}):</strong> ${bd.tested.map((c) => esc(c)).join(' ') || '—'}</div>
          ${bd.seenOnly.length ? `<div class="cp-bd-row"><strong>Только встретились (${bd.seenOnly.length}):</strong> ${bd.seenOnly.map((c) => esc(c)).join(' ')}</div>` : ''}
          ${bd.unreliable.length ? `<div class="cp-bd-row"><strong>Без надёжного задания (${bd.unreliable.length}):</strong> ${bd.unreliable.map((c) => esc(c)).join(' ')}</div>` : ''}
        </details>
      ` : ''}
      ${chipList.length > 0 ? `
        <div class="cp-quick-bar">
          <button type="button" id="btn-cp-quickmark" class="cp-quick-btn ${quickMarkMode ? 'active' : ''}">
            ${quickMarkMode ? '✓ Готово (скрыть известные)' : '⚡ Быстро отметить знакомые'}
          </button>
          ${quickMarkMode ? `<span class="muted-sm" style="margin:0;">Нажимайте на уже знакомые вам кандзи</span>` : ''}
        </div>
        <div class="cp-kanji-chips">
          ${chipList.map((kch) => {
            const isKnownCur = kanjiStates.get(kch)?.status === 'known';
            return `<button type="button" class="cp-k-chip ${quickMarkMode ? 'is-quick-mark' : ''} ${isKnownCur ? 'is-marked-known' : ''}" data-cp-kanji="${esc(kch)}" title="${quickMarkMode ? 'Отметить как Знаю' : 'Открыть разбор кандзи'}">
              <span class="cp-k-glyph">${esc(kch)}</span>
            </button>`;
          }).join('')}
        </div>
      ` : ''}
      ${deck.reviewKanji.length > 0 ? `
        <div class="cp-review-block">
          <div class="cp-review-label">🔁 На повторение из прошлых частей/глав (${deck.reviewKanji.length}):</div>
          <div class="cp-kanji-chips cp-review-chips">
            ${deck.reviewKanji.map((kch) => {
              return `<button type="button" class="cp-k-chip is-review" data-cp-review="${esc(kch)}" title="Открыть разбор кандзи">
                <span class="cp-k-glyph">${esc(kch)}</span>
              </button>`;
            }).join('')}
          </div>
        </div>
      ` : ''}
      <div class="cp-actions">
        ${deck.questions.length > 0 ? `
          <button type="button" id="btn-start-part-quiz" class="${isPassed ? 'outline-btn' : 'primary-btn'}">
            ${savedQuiz ? `Продолжить · ${savedQuiz.idx + 1}/${savedQuiz.queue.length}` : `Тест · ${deck.questions.length} вопр.`}
          </button>
        ` : ''}
        ${hasNextPart ? `
          <button type="button" id="btn-next-part" class="${isPassed || !deck.questions.length ? 'primary-btn' : 'outline-btn'}">
            ${isPassed || !deck.questions.length ? `Перейти к части ${currentPartIdx + 2} →` : `Дальше без теста →`}
          </button>
        ` : (nextChapterMeta ? `
          <button type="button" id="btn-cp-next-ch" class="${isPassed || !deck.questions.length ? 'primary-btn' : 'outline-btn'}">
            Следующая глава →
          </button>
        ` : '')}
      </div>
    </div>
  `;

  box.querySelectorAll('[data-cp-mode]').forEach((btn) => {
    btn.onclick = () => {
      const nextMode = btn.dataset.cpMode === 'full' ? 'full' : 'short';
      if (settings.checkpointMode === nextMode) return;
      settings.checkpointMode = nextMode;
      try { localStorage.removeItem(draftKey + 'part'); } catch {}
      saveSettings(settings);
      applyThemeAndTypography();
      renderPartCheckpoint();
    };
  });

  $('#btn-cp-quickmark')?.addEventListener('click', () => {
    if (!quickMarkMode) {
      quickMarkMode = true;
      quickMarkList = [...deck.targetKanji];
      renderPartCheckpoint();
    } else {
      quickMarkMode = false;
      quickMarkList = null;
      renderPartCheckpoint();
    }
  });

  box.querySelectorAll('[data-cp-kanji]').forEach((btn) => {
    btn.onclick = async () => {
      const kch = btn.dataset.cpKanji;
      if (quickMarkMode) {
        const cur = kanjiStates.get(kch)?.status;
        const nextSt = cur === 'known' ? 'unknown' : 'known';
        const extra = nextSt === 'known'
          ? { manualKnown: true, srsBox: 4, nextReviewStep: studyStep + 20, nextReviewAt: Date.now() + 14 * 24 * 3600 * 1000 }
          : null;
        const saved = await setKanjiState(kch, nextSt, extra);
        if (saved) kanjiStates.set(kch, saved);
        else kanjiStates.delete(kch);
        refreshReaderFuriganaAndClasses();
        renderPartCheckpoint();
      } else {
        inspectSingleKanji(kch, { resetStack: true, lookup:savePartKanjiLookup(kch) });
      }
    };
  });

  box.querySelectorAll('[data-cp-review]').forEach((btn) => {
    btn.onclick = () => inspectSingleKanji(btn.dataset.cpReview, { resetStack: true });
  });

  $('#btn-start-part-quiz')?.addEventListener('click', () => openPartQuiz());
  $('#btn-next-part')?.addEventListener('click', () => moveFromPart(currentPartIdx + 1));
  $('#btn-cp-next-ch')?.addEventListener('click', () => {
    if (nextChapterMeta) moveFromPart(null,nextChapterMeta.id);
  });
}

function renderChapter(chapter, options = {}) {
  clearTimeout(scrollTimer);
  scrollTimer = null;
  currentChapter = chapter;
  quickMarkMode = false;
  quickMarkList = null;
  settings.lastChapterId = chapter.id;
  saveSettings(settings);

  const draft = readDraft('part');
  currentChapterParts = computeAdaptiveChapterParts(
    chapter,
    dict.kanjiMap,
    kanjiStates,
    partProgressMap[chapter.id] || null,
    {
      adaptiveLoad: settings.adaptiveLoad !== false,
      draftSpan: draft?.chapterId === chapter.id ? draft.partSpan : null,
      targetNewKanji: Number(settings.partKanjiTarget || 11),
      skipJlpt: Number(settings.testSkipJlpt ?? 0)
    }
  );
  const isPartsMode = settings.readingMode !== 'full' && currentChapterParts.length > 1;
  if (isPartsMode) {
    const anchor = scrollMap[chapter.id]?.paraIdx;
    const anchorIdx = currentChapterParts.findIndex(p => p.start <= anchor && anchor < p.end);
    const requestedIdx = (options.resetScroll ? options.partIdx : undefined) ??
      (anchorIdx >= 0 ? anchorIdx : options.partIdx ?? partProgressMap[chapter.id]?.lastPartIdx ?? 0);
    currentPartIdx = Math.max(0, Math.min(Number(requestedIdx) || 0, currentChapterParts.length - 1));
    const curChProg = partProgressMap[chapter.id] || { lastPartIdx: currentPartIdx, completed: {}, lockedParts: [] };
    curChProg.lastPartIdx = currentPartIdx;
    partProgressMap[chapter.id] = curChProg;
    savePartProgress(chapter.id, currentPartIdx, null).then((updated) => {
      partProgressMap = updated;
    }).catch(() => {});
  } else {
    currentPartIdx = 0;
  }

  const activePart = isPartsMode ? currentChapterParts[currentPartIdx] : null;
  const sliceStart = activePart ? activePart.start : 0;
  const sliceEnd = activePart ? activePart.end : chapter.paragraphs.length;

  if (options.resetScroll || !scrollMap[chapter.id]) {
    const pct = Math.max(scrollMap[chapter.id]?.progressPct || 0, Math.floor(sliceStart * 100 / chapter.paragraphs.length));
    scrollMap[chapter.id] = { paraIdx: sliceStart, progressPct: pct, partIdx: currentPartIdx };
    saveScrollPosition(chapter.id, sliceStart, pct, currentPartIdx);
  }
  $('#top-title').textContent = chapter.title;
  $('#top-subtitle').textContent = isPartsMode
    ? `${chapter.arcLabel || 'Книга'} · Часть ${currentPartIdx + 1}/${currentChapterParts.length}`
    : (chapter.arcLabel || 'Импортированная книга');

  const st = chapter.stats || {};
  $('#reader-chapter-head').innerHTML = `
    <div class="chapter-arc-tag">${esc(chapter.arcLabel || 'Локальная книга')}</div>
    <h1 class="chapter-h1">${esc(chapter.title)}</h1>
    <details class="chapter-details"><summary>Статистика главы</summary><div class="chapter-stats-row">
      <span class="stat-chip">Абзацев: ${st.paragraphs || chapter.paragraphs.length}</span>
      <span class="stat-chip">Уник. кандзи: ${st.uniqueKanji || 0}</span>
      ${st.kanjiByJlpt ? `<span class="stat-chip">N3–N1: ${(st.kanjiByJlpt.N3 || 0) + (st.kanjiByJlpt.N2 || 0) + (st.kanjiByJlpt.N1 || 0)}</span>` : ''}
      <span class="stat-chip">Идиом: ${st.idioms || 0}</span>
    </div></details>
  `;

  renderPartBar();

  const container = $('#reader-content');
  container.innerHTML = '';
  const frag = document.createDocumentFragment();
  const lastReadingMap = new Map();

  for (let pIdx = sliceStart; pIdx < sliceEnd; pIdx++) {
    const para = chapter.paragraphs[pIdx];
    const pEl = document.createElement('p');
    const firstTok = para.t?.[0]?.s || '';
    pEl.className = 'reader-para' + (firstTok.startsWith('「') || firstTok.startsWith('『') ? ' dialogue' : '');
    pEl.dataset.pIdx = String(pIdx);

    for (let tIdx = 0; tIdx < (para.t || []).length; tIdx++) {
      const tok = para.t[tIdx];
      if (tok.p) {
        pEl.appendChild(document.createTextNode(tok.s));
        continue;
      }

      const entry = tok.d ? dict.getEntry(tok.d) : null;
      const wKey = getWordKey(tok, entry);
      const wState = wordStates.get(wKey);

      const span = document.createElement('span');
      span.className = 'tok';
      span.setAttribute('role', 'button');
      span.tabIndex = 0;
      span.onkeydown = event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          span.click();
        }
      };
      span.dataset.pIdx = String(pIdx);
      span.dataset.tIdx = String(tIdx);
      span.dataset.wKey = wKey;

      if (tok.idm !== undefined) span.classList.add('is-idiom');
      if (tok.g) span.classList.add('is-glossary');
      if (entry && (entry.reg === 'literary' || entry.reg === 'archaic')) span.classList.add('is-literary');
      if (isHardWordToken(tok, entry)) span.classList.add('is-hard');
      if (wState?.status === 'learning') span.classList.add('is-learning');
      if (wState?.status === 'known') span.classList.add('is-known');
      if (wState?.status === 'ignore') span.classList.add('is-ignore');

      renderTokenContent(span, tok, entry, wState, lastReadingMap);
      pEl.appendChild(span);
    }

    applyParagraphFuriganaProbes(pEl, para);
    frag.appendChild(pEl);
  }

  container.appendChild(frag);
  watchReading(container,chapter);
  $('#preparation').hidden = true;
  syncSupport();
  renderPartCheckpoint();
  renderChapterFooterNav(chapter, {
    isPartsMode,
    partIdx: currentPartIdx,
    totalParts: currentChapterParts.length
  });

  // Restore scroll position (only within active part range unless resetScroll is true)
  const saved = options.resetScroll ? null : scrollMap[chapter.id];
  const scrollBox = $('#reader-scroll');
  requestAnimationFrame(() => {
    if (saved?.paraIdx >= sliceStart && saved?.paraIdx < sliceEnd) {
      const targetP = container.querySelector(`[data-p-idx="${saved.paraIdx}"]`);
      if (targetP) {
        targetP.scrollIntoView({ block: 'start' });
        return;
      }
    }
    scrollBox.scrollTop = 0;
  });
}

function renderChapterFooterNav(chapter, { isPartsMode = false, partIdx = 0, totalParts = 1 } = {}) {
  const allChapters = dict.manifest?.chapters || [];
  const idx = allChapters.findIndex((c) => c.id === chapter.id);
  const prev = idx > 0 ? allChapters[idx - 1] : null;
  const next = idx >= 0 && idx < allChapters.length - 1 ? allChapters[idx + 1] : null;
  const nav = $('#reader-chapter-nav');
  nav.innerHTML = '';

  const showPrev = !isPartsMode || partIdx === 0;
  const showNext = !isPartsMode; // in parts mode, next-chapter CTA sits inside the final checkpoint card

  if (!showPrev && !showNext) {
    nav.classList.add('hidden');
    return;
  }
  nav.classList.remove('hidden');

  if (prev && showPrev) {
    const b = document.createElement('button');
    b.className = 'outline-btn';
    b.textContent = '← Пред. глава';
    b.onclick = () => openChapterById(prev.id);
    nav.appendChild(b);
  } else {
    nav.appendChild(document.createElement('span'));
  }
  if (next && showNext) {
    const b = document.createElement('button');
    b.className = 'primary-btn';
    b.textContent = 'Следующая глава →';
    b.onclick = () => openChapterById(next.id);
    nav.appendChild(b);
  }
}

function isProbeCandidateToken(tok, entry, wState, span) {
  if ((settings.supportMode || 'study') !== 'study') return false;
  if (settings.furiganaMode !== 'smart' || settings.tryBeforeFurigana === false) return false;
  if (!span || !span.querySelector('rt')) return false;
  if (span.classList.contains('tok-probe-revealed')) return false;
  if (!hasKanji(tok.s) || !tok.r || tok.author || tok.uncertain || isRareReading(tok)) return false;
  if (wState?.status === 'known' || wState?.status === 'ignore') return false;
  if (entry && ((entry.rk && entry.rk.includes(0)) || (entry.rr && entry.rr.includes(0)))) return false;
  const baseK = entry?.k?.[0] || tok.b || tok.s;
  const baseR = entry?.r || tok.r;
  if (hasKanji(baseK) && baseR && alignWordReading(baseK, baseR, dict.kanjiMap).some((a) => a.tier === 3)) return false;
  return true;
}

function probePriorityOf(tok, entry, wState) {
  const kChars = extractKanjiChars(tok.s);
  if (kChars.some((c) => kanjiStates.get(c)?.openReviews?.length > 0)) return 100;
  if (settings.hints?.[hintKey(tok, entry)]) return 60;
  if (wState?.status === 'learning') return 40;
  if (kChars.some((c) => kanjiStates.get(c)?.status === 'learning')) return 30;
  return kChars.length >= 2 ? 15 : 5;
}

function revealProbeSpan(tokEl, { markHint = false } = {}) {
  if (!tokEl || !currentChapter) return;
  const pIdx = Number(tokEl.dataset.pIdx);
  const tIdx = Number(tokEl.dataset.tIdx);
  const tok = currentChapter.paragraphs[pIdx]?.t?.[tIdx];
  if (!tok) return;
  if (markHint) noteLookup(tokEl, { kindOverride: 'probe_reveal' });
  else rememberExposure(tok);
  const entry = tok.d ? dict.getEntry(tok.d) : null;
  const wState = wordStates.get(tokEl.dataset.wKey);
  renderTokenContent(tokEl, tok, entry, wState, null);
  if (!tokEl.querySelector('rt') && tok.r) {
    const segs = buildRubySegments(tok.s, tok.r, dict.kanjiMap);
    const frag = document.createDocumentFragment();
    for (const seg of segs) {
      if (!seg.rt) { frag.appendChild(document.createTextNode(seg.text)); continue; }
      const ruby = document.createElement('ruby');
      ruby.appendChild(document.createTextNode(seg.text));
      const rt = document.createElement('rt');
      rt.textContent = seg.rt;
      ruby.appendChild(rt);
      frag.appendChild(ruby);
    }
    tokEl.textContent = '';
    tokEl.appendChild(frag);
  }
  tokEl.classList.remove('tok-probe');
  tokEl.classList.add('tok-probe-revealed');
  const pEl = tokEl.closest('.reader-para');
  if (pEl && !pEl.querySelector('.tok-probe')) {
    pEl.querySelector('.para-ruby-btn')?.remove();
  }
}

function applyParagraphFuriganaProbes(pEl, para) {
  if (!pEl || !para) return;
  pEl.querySelectorAll('.para-ruby-btn').forEach((b) => b.remove());
  const probeEnabled = (settings.supportMode || 'study') === 'study'
    && settings.furiganaMode === 'smart'
    && settings.tryBeforeFurigana !== false;
  if (!probeEnabled) {
    pEl.querySelectorAll('.tok-probe').forEach((sp) => sp.classList.remove('tok-probe'));
    return;
  }
  const spanByIdx = new Map();
  for (const sp of pEl.querySelectorAll('.tok')) {
    spanByIdx.set(Number(sp.dataset.tIdx), sp);
  }
  const tokens = para.t || [];
  const chosen = selectFuriganaProbes(tokens, {
    max: 3,
    keyOf: (tok) => getWordKey(tok, tok.d ? dict.getEntry(tok.d) : null),
    isEligible: (tok, idx) => {
      const sp = spanByIdx.get(idx);
      const entry = tok.d ? dict.getEntry(tok.d) : null;
      const wState = sp ? wordStates.get(sp.dataset.wKey) : null;
      return isProbeCandidateToken(tok, entry, wState, sp);
    },
    priorityOf: (tok, idx) => {
      const sp = spanByIdx.get(idx);
      const entry = tok.d ? dict.getEntry(tok.d) : null;
      const wState = sp ? wordStates.get(sp.dataset.wKey) : null;
      return probePriorityOf(tok, entry, wState);
    }
  });
  for (const tIdx of chosen) {
    const sp = spanByIdx.get(tIdx);
    const tok = tokens[tIdx];
    if (!sp || !tok) continue;
    sp.textContent = tok.s;
    sp.classList.add('tok-probe');
  }
  if (chosen.size > 0) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'para-ruby-btn';
    btn.setAttribute('aria-label', 'Показать фуригану абзаца');
    btn.title = 'Показать фуригану абзаца';
    btn.textContent = 'あ';
    pEl.appendChild(btn);
  }
}

function refreshReaderFuriganaAndClasses() {
  if (!currentChapter) return;
  const spans = $$('#reader-content .tok');
  const lastReadingMap = new Map();
  for (const span of spans) {
    const pIdx = Number(span.dataset.pIdx);
    const tIdx = Number(span.dataset.tIdx);
    const tok = currentChapter.paragraphs[pIdx]?.t?.[tIdx];
    if (!tok) continue;
    const entry = tok.d ? dict.getEntry(tok.d) : null;
    const wKey = getWordKey(tok,entry);
    span.dataset.wKey = wKey;
    const wState = wordStates.get(wKey);

    span.classList.remove('tok-probe');
    span.classList.toggle('is-learning', wState?.status === 'learning');
    span.classList.toggle('is-known', wState?.status === 'known');
    span.classList.toggle('is-ignore', wState?.status === 'ignore');

    renderTokenContent(span, tok, entry, wState, lastReadingMap);
  }
  for (const pEl of $$('#reader-content .reader-para')) {
    const pIdx = Number(pEl.dataset.pIdx);
    const para = currentChapter.paragraphs[pIdx];
    if (para) applyParagraphFuriganaProbes(pEl, para);
  }
}

function buildKanjiBreakdownHtml(wordKanji, wordReading, showSectionHeader = true, options = {}) {
  const kChars = extractKanjiChars(wordKanji);
  if (!kChars.length) return '';

  const aligned = alignWordReading(wordKanji, wordReading, dict.kanjiMap);
  const alignedByIdx = new Map();
  aligned.forEach((a, idx) => alignedByIdx.set(idx, a));
  const collapseKanjiExamples = options.collapseExamples ?? (kChars.length >= 3);
  const showExamplesInsideCard = options.includeExamples !== false;

  let html = showSectionHeader
    ? `<div class="kanji-section-title">Разбор по смыслу каждого кандзи (${kChars.length})</div>`
    : '';
  const seen = new Set();

  kChars.forEach((ch, idx) => {
    const active = alignedByIdx.get(idx);
    if (seen.has(ch) && !active) return;
    seen.add(ch);
    const k = dict.getKanji(ch);
    const kSt = kanjiStates.get(ch);

    if (!k) {
      html += `<div class="kanji-card"><div class="kanji-card-top"><div class="kanji-glyph-box">${esc(ch)}</div><div class="kanji-meta"><div class="kanji-meaning">Редкий кандзи (нет в базе)</div></div></div></div>`;
      return;
    }

    const kanjiCtx = analyzeKanjiContext({
      kanjiChar: ch,
      kanjiInfo: k,
      wordMeaningRu: options.wordMeaningRu || '',
      activeAligned: active,
      prevKanjiOccurrences: options.historyByKanji?.get(ch) || [],
      kanjiMap: dict.kanjiMap
    });
    const meaningsRu = kanjiCtx.generalMeanings.length ? kanjiCtx.generalMeanings.join(', ') : (k.en?.join(', ') || '—');
    const jlptBadge = k.j ? `<span class="badge jlpt-${k.j}">JLPT N${k.j}</span>` : `<span class="badge">Вне JLPT</span>`;

    let activeHtml = '';
    if (active) {
      const tierCls = `tier-${active.tier || 2}`;
      activeHtml = `
        <div class="active-reading-box">
          <div>Чтение в слове: <strong>${esc(active.matched)}</strong> (${esc(active.type)})</div>
          <div class="${tierCls}" style="font-size:12px;margin-top:2px;">${esc(active.tierLabel)}</div>
        </div>
      `;
    }

    const kanjiExamples = dict.getKanjiCompoundExamples(
      ch,
      options.excludeWord || wordKanji,
      active?.baseReading || active?.matched || '',
      4
    );

    const radChips = (k.rad || []).map((r) => {
      const rm = dict.getRadicalMeaning(r);
      return `<span class="rad-chip">${esc(r)}${rm ? ` (${esc(rm)})` : ''}</span>`;
    }).join('');

    const fmtReadings = (arr) => (arr || []).map((item) => {
      const r = typeof item === 'string' ? item : item.r;
      const t = typeof item === 'string' ? 2 : item.t;
      const dot = t === 1 ? '●' : t === 2 ? '◐' : '○';
      const title = t === 1 ? 'Основное' : t === 2 ? 'Среднее' : 'Редкое';
      return `<span class="reading-chip" title="${title}">${dot} ${esc(r)}</span>`;
    }).join('');

    html += `
      <div class="kanji-card" data-kanji="${esc(ch)}">
        <div class="kanji-card-top">
          <div class="kanji-glyph-box">${esc(ch)}</div>
          <div class="kanji-meta">
            ${kanjiCtx.matchedInWord.length ? `
              <div class="kanji-ctx-pill">В этом слове: ${esc(kanjiCtx.matchedInWord.join(', '))}</div>
              <div class="kanji-general-line">Значение вообще: ${esc(meaningsRu)}</div>
            ` : `
              <div class="kanji-meaning">${esc(meaningsRu)}</div>
            `}
            ${k.examplesRu?.length ? '<div class="kanji-general-line">'+esc(k.examplesRu.join(' · '))+'</div>' : ''}
            <div class="kanji-submeta">
              ${jlptBadge}
              <span class="badge">${esc(gradeLabel(k.g))}</span>
            </div>
            <div style="margin-top:8px;display:flex;gap:6px;">
              <button class="m-btn ${kSt?.status === 'learning' ? 'active' : ''}" data-kanji-act="learning" data-ch="${esc(ch)}" data-st="learning" style="padding:4px 10px;">+ Учить</button>
              <button class="m-btn ${kSt?.status === 'known' ? 'active' : ''}" data-kanji-act="known" data-ch="${esc(ch)}" data-st="known" style="padding:4px 10px;">✓ Знаю</button>
            </div>
          </div>
        </div>
        ${Object.keys(kSt?.readings || {}).length ? `<div class="muted-sm">Успешные проверки подряд</div>
          <div class="badge-row">${Object.entries(kSt.readings).map(([reading, state]) =>
            `<span class="badge">${esc(reading)} · ${Number(state.streak)}${state.streak >= 2 ? ' ✓' : ''}</span>`).join('')}</div>` : ''}
        ${kanjiCtx.diffWarning ? `<div class="diff-alert">${kanjiCtx.diffWarning.type === 'reading' ? '⚠' : '⚡'} ${esc(kanjiCtx.diffWarning.text)}</div>` : ''}
        ${activeHtml}
        ${kanjiExamples.length && showExamplesInsideCard ? `
          <details class="kanji-all-readings" ${collapseKanjiExamples ? '' : 'open'}>
            <summary>Примеры слов с «${esc(ch)}» (${kanjiExamples.length})</summary>
            ${renderExamplesListHtml(kanjiExamples)}
          </details>
        ` : ''}
        ${radChips ? `
          <details class="kanji-all-readings">
            <summary>Ключи и части (радикалы)</summary>
            <div class="kanji-radicals" style="margin-top:6px;">${radChips}</div>
          </details>
        ` : ''}
        <details class="kanji-all-readings">
          <summary>Все чтения (● осн. / ◐ сред. / ○ редк.)</summary>
          ${k.on?.length ? `<div style="margin-top:6px;"><strong>Онъёми:</strong> ${fmtReadings(k.on)}</div>` : ''}
          ${k.kun?.length ? `<div style="margin-top:6px;"><strong>Кунъёми:</strong> ${fmtReadings(k.kun)}</div>` : ''}
          ${k.nan?.length ? `<div style="margin-top:6px;"><strong>Именные (нанори):</strong> ${k.nan.map((x) => `<span class="reading-chip">${esc(x)}</span>`).join('')}</div>` : ''}
          ${!k.ru?.length && k.en?.length ? `<div class="muted-sm" style="margin-top:6px;">EN: ${esc(k.en.join(', '))}</div>` : ''}
        </details>
      </div>
    `;
  });

  return html;
}

function buildWordDecompositionHtml(wordKanji, wordReading, options = {}) {
  if (!wordKanji) return '';
  const parts = decomposeCompoundWord(wordKanji, wordReading, dict);
  if (!parts) {
    return buildKanjiBreakdownHtml(wordKanji, wordReading, true, options);
  }

  const formulaHtml = parts.map((p) => {
    const shortMean = p.glossary
      ? p.glossary.meaning_ru.split('—')[0].split(',')[0].trim()
      : (p.entry?.ru?.[0] ? formatRuGloss(p.entry.ru[0]).replace(/^\d+[.)]\s*/, '').split(/[,;]/)[0].trim() : '');
    return `<span class="formula-chip"><strong>${esc(p.surface)}</strong>${shortMean ? ` <span class="muted-sm">(${esc(shortMean)})</span>` : ''}</span>`;
  }).join('<span class="formula-plus">+</span>');

  let html = `<div class="kanji-section-title">Состав слова по частям (${parts.length})</div>`;
  html += `<div class="subword-formula">${formulaHtml}</div>`;

  for (const p of parts) {
    if (p.type === 'prefix') {
      const desc = p.glossary ? p.glossary.meaning_ru : (p.entry?.ru?.map(formatRuGloss).join('; ') || 'Имя / часть слова');
      html += `
        <div class="subword-group">
          <div class="subword-head">
            <div class="subword-title-row">
              <span class="subword-surf">${esc(p.surface)}</span>
              ${p.glossary ? `<span class="badge reg-fantasy">${esc(p.glossary.category)}</span>` : ''}
            </div>
            <div class="subword-mean">${esc(desc)}</div>
          </div>
        </div>
      `;
      continue;
    }

    const pRead = p.reading || p.entry?.r || '';
    const pMean = p.entry?.ru?.length ? p.entry.ru.slice(0, 2).map(formatRuGloss).join('; ') : buildKanjiMeaningHint(p.surface);
    const jBadge = p.entry?.j ? `<span class="badge jlpt-${p.entry.j}">N${p.entry.j}</span>` : '';
    const subWordExamples = options.includeExamples !== false && [...p.surface].length >= 2
      ? dict.getWordCompoundExamples(p.surface, 3)
      : [];

    html += `
      <div class="subword-group">
        <div class="subword-head">
          <div class="subword-title-row">
            <span class="subword-surf">${esc(p.surface)}</span>
            ${pRead ? `<span class="subword-read">${esc(pRead)}</span>` : ''}
            ${jBadge}
          </div>
          ${pMean ? `<div class="subword-mean">${esc(pMean)}</div>` : ''}
          ${subWordExamples.length ? `
            <details class="kanji-all-readings" style="margin-top:6px;" open>
              <summary>Где ещё используется «${esc(p.surface)}» (${subWordExamples.length})</summary>
              ${renderExamplesListHtml(subWordExamples)}
            </details>
          ` : ''}
        </div>
        ${buildKanjiBreakdownHtml(p.surface, pRead, false, {
          wordMeaningRu: pMean || options.wordMeaningRu || '',
          historyByKanji: options.historyByKanji,
          excludeWord: wordKanji,
          collapseExamples: true,
          includeExamples: options.includeExamples
        })}
      </div>
    `;
  }

  return html;
}

function buildWordMasterySectionHtml(stCur) {
  return `
    <div class="mastery-section">
      <div class="mastery-title">Статус изучения слова</div>
      <div class="mastery-hint">«Учу» — в карточки, «Знаю» — скрыть фуригану, «Скрыть» — убрать подсветку</div>
      <div class="mastery-strip">
        <button class="m-btn ${stCur === 'unknown' ? 'active' : ''}" data-word-st="unknown">Новое</button>
        <button class="m-btn ${stCur === 'learning' ? 'active' : ''}" data-word-st="learning">★ Учу</button>
        <button class="m-btn ${stCur === 'known' ? 'active' : ''}" data-word-st="known">✓ Знаю</button>
        <button class="m-btn ${stCur === 'ignore' ? 'active' : ''}" data-word-st="ignore">✕ Скрыть</button>
      </div>
    </div>
  `;
}

function bindKanjiButtons(rootEl) {
  rootEl.querySelectorAll('[data-kanji-act]').forEach((btn) => {
    btn.onclick = async () => {
      const ch = btn.dataset.ch;
      const targetSt = btn.dataset.kanjiAct;
      const cur = kanjiStates.get(ch)?.status;
      const finalSt = cur === targetSt ? 'unknown' : targetSt;
      const updated = await setKanjiState(ch, finalSt);
      if (updated) kanjiStates.set(ch, updated);
      else kanjiStates.delete(ch);

      rootEl.querySelectorAll(`[data-kanji-act][data-ch="${ch}"]`).forEach((b) => {
        b.classList.toggle('active', b.dataset.kanjiAct === finalSt);
      });
      refreshReaderFuriganaAndClasses();
      renderPartCheckpoint();
    };
  });
}

function openInspectorSheet() {
  const sheet = $('#inspector-sheet');
  if (sheet) {
    sheet.style.transition = '';
    sheet.style.transform = '';
  }
  $('#inspector-panel')?.classList.remove('hidden');
}

function closeInspectorSheet() {
  inspectorStack = [];
  const sheet = $('#inspector-sheet');
  if (sheet) {
    sheet.style.transition = '';
    sheet.style.transform = '';
  }
  $('#inspector-panel')?.classList.add('hidden');
  if (selectedTokenEl) {
    selectedTokenEl.classList.remove('selected');
    selectedTokenEl = null;
  }
}

function pushInspectorHistory(restoreFn) {
  if (typeof restoreFn !== 'function') return;
  inspectorStack.push(restoreFn);
  if (inspectorStack.length > 8) inspectorStack.shift();
}

function getAlignedReadingsMap(wordKanji, wordReading) {
  const map = new Map();
  if (!wordKanji || !wordReading) return map;
  for (const item of alignWordReading(wordKanji, wordReading, dict.kanjiMap)) {
    if (item.char && !map.has(item.char)) {
      map.set(item.char, item.baseReading || item.matched || '');
    }
  }
  return map;
}

function buildExamplesPaneHtml({ mainWord = '', wordReading = '', excludeWord = '' }) {
  const parts = [];
  let totalCount = 0;

  if (mainWord && hasKanji(mainWord) && [...mainWord].length >= 1 && [...mainWord].length <= 4) {
    const wordEx = dict.getWordCompoundExamples(mainWord, 5);
    if (wordEx.length) {
      totalCount += wordEx.length;
      parts.push(`<div class="kanji-section-title" style="margin-top:0;">Где встречается «${esc(mainWord)}» (${wordEx.length})</div>`);
      parts.push(renderExamplesListHtml(wordEx));
    }
  }

  const decomp = mainWord ? decomposeCompoundWord(mainWord, wordReading, dict) : null;
  if (decomp?.length) {
    for (const p of decomp) {
      if (p.type !== 'word' || [...p.surface].length < 2) continue;
      const subEx = dict.getWordCompoundExamples(p.surface, 3);
      if (!subEx.length) continue;
      totalCount += subEx.length;
      parts.push(`<div class="kanji-section-title">Сочетания с «${esc(p.surface)}» (${subEx.length})</div>`);
      parts.push(renderExamplesListHtml(subEx));
    }
  }

  const uniqChars = [...new Set(extractKanjiChars(mainWord))];
  const alignedMap = getAlignedReadingsMap(mainWord, wordReading);
  for (const ch of uniqChars) {
    const kEx = dict.getKanjiCompoundExamples(ch, excludeWord || mainWord, alignedMap.get(ch) || '', 4);
    if (!kEx.length) continue;
    totalCount += kEx.length;
    parts.push(`<div class="kanji-section-title">Примеры слов с кандзи «${esc(ch)}» (${kEx.length})</div>`);
    parts.push(renderExamplesListHtml(kEx));
  }

  return { html: parts.join(''), totalCount };
}

function bindInspectorExampleLinks(rootEl, restoreSelf = null) {
  rootEl.querySelectorAll('[data-inspect-word]').forEach((el) => {
    el.onclick = () => {
      const e = dict.getEntry(el.dataset.inspectWord);
      if (e) {
        pushInspectorHistory(restoreSelf);
        inspectDictionaryEntry(e, null);
      }
    };
  });
  rootEl.querySelectorAll('[data-inspect-glossary]').forEach((el) => {
    el.onclick = () => {
      const gSurf = el.dataset.inspectGlossary;
      const gl = dict.getGlossary(gSurf);
      const e = dict.lookupSurface(gSurf, gl?.reading);
      if (e) {
        pushInspectorHistory(restoreSelf);
        inspectDictionaryEntry(e, gl);
      } else if (gl) {
        pushInspectorHistory(restoreSelf);
        inspectGlossaryOnly(gl);
      }
    };
  });
}

function renderTabbedInspector({ pinnedMetaHtml, tabs, defaultTab = '', restoreSelf = null, onBind = null }) {
  const activeTabs = (tabs || []).filter((t) => t && t.html);
  const pinned = $('#inspector-pinned');
  const body = $('#inspector-body');
  if (!body || !activeTabs.length) return;

  const initialId = activeTabs.find((t) => t.id === defaultTab)?.id || activeTabs[0].id;

  if (pinned) {
    pinned.innerHTML = `
      <div class="insp-pinned-top">
        <div class="insp-pinned-main">${pinnedMetaHtml || ''}</div>
        ${inspectorStack.length > 0 ? `<button type="button" class="insp-back-btn" id="btn-insp-back">← Назад</button>` : ''}
      </div>
      ${activeTabs.length > 1 ? `
        <div class="insp-tabs" role="tablist">
          ${activeTabs.map((t) => `
            <button type="button" role="tab" class="insp-tab-btn ${t.id === initialId ? 'active' : ''}" data-insp-tab="${esc(t.id)}" aria-selected="${t.id === initialId ? 'true' : 'false'}">
              <span>${esc(t.label)}</span>
              ${t.count ? `<span class="insp-tab-count">${t.count}</span>` : ''}
            </button>
          `).join('')}
        </div>
      ` : '<div style="height:8px;"></div>'}
    `;
    pinned.classList.remove('hidden');
  }

  body.innerHTML = activeTabs.map((t) => `
    <div class="insp-pane ${t.id === initialId ? 'active' : ''}" data-insp-pane="${esc(t.id)}">${t.html}</div>
  `).join('');
  body.scrollTop = 0;

  const switchInspectorTab = (tabId) => {
    pinned?.querySelectorAll('[data-insp-tab]').forEach((b) => {
      const isAct = b.dataset.inspTab === tabId;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    body.querySelectorAll('[data-insp-pane]').forEach((p) => {
      p.classList.toggle('active', p.dataset.inspPane === tabId);
    });
    body.scrollTop = 0;
  };

  pinned?.querySelectorAll('[data-insp-tab]').forEach((b) => {
    b.onclick = () => switchInspectorTab(b.dataset.inspTab);
  });
  body.querySelectorAll('[data-jump-insp-tab]').forEach((b) => {
    b.onclick = () => switchInspectorTab(b.dataset.jumpInspTab);
  });
  const backBtn = pinned?.querySelector('#btn-insp-back');
  if (backBtn) {
    backBtn.onclick = () => {
      const prevFn = inspectorStack.pop();
      if (prevFn) prevFn();
    };
  }

  openInspectorSheet();
  // A hidden element ignores scrollTop, so reset it once the sheet is visible.
  body.scrollTop = 0;
  bindKanjiButtons(body);
  bindInspectorExampleLinks(body, restoreSelf);
  onBind?.(body, switchInspectorTab);
}

function inspectGlossaryOnly(gl, { resetStack = false } = {}) {
  if (resetStack) inspectorStack = [];
  const exPane = buildExamplesPaneHtml({ mainWord: gl.surface, wordReading: gl.reading, excludeWord: gl.surface });
  const kCount = new Set(extractKanjiChars(gl.surface)).size;

  const pinnedMetaHtml = `
    <div class="insp-pinned-row">
      <span class="insp-word-surf">${esc(gl.surface)}</span>
      ${gl.reading ? `<span class="insp-word-read">${esc(gl.reading)}</span>` : ''}
    </div>
    <div class="badge-row">
      <span class="badge reg-fantasy">Mushoku Tensei · ${esc(gl.category)}</span>
    </div>
  `;

  const meaningHtml = `
    <div class="card" style="border-color:var(--fantasy);margin-bottom:10px;">
      <div style="font-size:15.5px;line-height:1.5;">${esc(gl.meaning_ru)}</div>
      ${gl.note_ru ? `<div class="muted-sm" style="margin-top:6px;">${esc(gl.note_ru)}</div>` : ''}
    </div>
  `;

  const kanjiHtml = kCount
    ? buildWordDecompositionHtml(gl.surface, gl.reading, { excludeWord: gl.surface, includeExamples: false })
    : '';

  renderTabbedInspector({
    pinnedMetaHtml,
    defaultTab: 'meaning',
    restoreSelf: () => inspectGlossaryOnly(gl),
    tabs: [
      { id: 'meaning', label: 'Смысл', html: meaningHtml },
      { id: 'kanji', label: 'Кандзи', count: kCount, html: kanjiHtml },
      { id: 'examples', label: 'Примеры', count: exPane.totalCount, html: exPane.html }
    ]
  });
}

function inspectSingleKanji(ch, { resetStack = false, lookup } = {}) {
  remember(settings,null,ch);
  saveSettings(settings);
  if (resetStack) inspectorStack = [];
  const k = dict.getKanji(ch);
  const exPane = buildExamplesPaneHtml({ mainWord: ch, wordReading: '', excludeWord: ch });

  const pinnedMetaHtml = `
    <div class="insp-pinned-row">
      <span class="insp-word-surf">${esc(ch)}</span>
      ${lookup?.fromLookup && lookup.status === 'learning' ? '<span class="badge">★ Мои слова · '+esc(lookup.surface)+'</span>' : ''}
      ${k?.j ? `<span class="badge jlpt-${k.j}">JLPT N${k.j}</span>` : `<span class="badge">Вне JLPT</span>`}
    </div>
  `;

  renderTabbedInspector({
    pinnedMetaHtml,
    defaultTab: 'kanji',
    restoreSelf: () => inspectSingleKanji(ch),
    tabs: [
      { id: 'kanji', label: 'Кандзи', html: buildKanjiBreakdownHtml(ch, '', false, { excludeWord: ch, includeExamples: false }) },
      { id: 'examples', label: 'Примеры', count: exPane.totalCount, html: exPane.html }
    ]
  });
}

function readingHelpHtml(help,pos) {
  if (!help) return '';
  // A word written in kana is its own reading.
  const named=(word,reading)=>esc(word)+(reading && reading!==word ? '【'+esc(reading)+'】' : '');
  const {advice,previous,note,compare,familiar}=help;
  let html=advice ? '<p class="reading-tip">'+esc(advice)+'</p>' : '';
  if (previous) {
    html+='<details class="reading-help" data-reading-help="previous"><summary>Где я это встречал?</summary>'+
      '<div lang="ja">'+esc(previous.localExample)+'</div>'+
      '<p>'+named(previous.word,previous.reading)+(previous.localSense?' · '+esc(previous.localSense):'')+'</p>'+
      (note?'<p>'+esc(note)+'</p>':'')+'</details>';
  }
  if (compare) {
    const [label,rows]=compare;
    html+='<details class="reading-help" data-reading-help="contrast"><summary>Чем отличается?</summary>'+
      '<p class="muted-sm">'+esc(label)+(familiar?' · Ты отметил «Знаю» у '+esc(familiar):' · для сравнения')+'</p>';
    for (const [key,detail,ja,ru] of rows) {
      const [,word,reading]=key.split('|');
      html+='<p><b lang="ja"'+(key===pos.wordKey?' class="help-target"':'')+'>'+named(word,reading)+'</b> '+esc(detail)+
        (ja ? '<br><span lang="ja">'+esc(ja)+'</span> · '+esc(ru) : '')+'</p>';
    }
    if (pos.localExample) html+='<div lang="ja">'+esc(pos.localExample)+'</div>';
    html+='</details>';
  }
  return '<div data-reading-tips>'+html+'</div>';
}

async function inspectToken(pIdx, tIdx, spanEl, { fromHistory = false } = {}) {
  if (!fromHistory) inspectorStack = [];
  if (selectedTokenEl) selectedTokenEl.classList.remove('selected');
  selectedTokenEl = spanEl;
  if (spanEl) spanEl.classList.add('selected');

  const para = currentChapter.paragraphs[pIdx];
  const tok = para.t[tIdx];
  const entry = tok.d ? dict.getEntry(tok.d) : null;
  const gl = tok.g ? dict.getGlossary(tok.g) : dict.getGlossary(tok.s);
  const idiom = tok.idm !== undefined ? dict.getIdiom(tok.idm) : null;
  const paraPlain = (para.t || []).map((x) => x.s).join('');
  const idiomMatchObj = idiom ? (para.idioms || []).find((x) => x.idiomIdx === tok.idm) : null;

  const wKey = getWordKey(tok, entry);
  const wState = wordStates.get(wKey);

  const history = dict.findPriorNovelOccurrences(currentChapter, pIdx, tok, entry);
  const ctxAnalysis = analyzeWordContext({
    tok,
    entry,
    para,
    tIdx,
    idiom,
    glossary: gl,
    prevExactOccurrences: history.exactWord
  });

  const isKanaGrammarToken = !hasKanji(tok.s) && entry && ['prt', 'aux-v', 'aux', 'conj', 'int', 'suf'].includes(entry.pos);
  const dispKanji = isKanaGrammarToken ? tok.s : (tok.b || tok.s);
  const dispRead = isKanaGrammarToken || tok.uncertain ? '' : (tok.b ? entry?.r || '' : tok.r || gl?.reading || entry?.r || '');
  const grammar = grammarHint(tok, para, tIdx);
  const regKey = entry?.reg || (gl ? 'fantasy' : 'daily');
  const counts = occurrenceCounts(dict.novelHistory,tok,entry,currentChapter.id,pIdx,tIdx);
  const sceneSense = selectedSense(ctxAnalysis,entry);
  const warning = automaticReadingWarning(tok,dict);
  const position = lookupPosition(currentChapter.id,pIdx,tIdx,para,entry);
  const prior = priorLookups(studyLog,position);
  const baseState=wordStates.get(baseWordKey(tok,entry));
  const help=readingHelp(position,prior,{
    counts,meaning:sceneSense,words:wordStates,status:wState?.status,
    blocked:!!(warning || gl || idiom || tok.author || ['known','ignore'].includes(baseState?.status)),
    daily:!!entry && spokenForm(entry,dispKanji,dispRead,dict)
  });
  const helpInfo={version:appVersion,chapterId:currentChapter.id,pIdx,tIdx,partIdx:currentPartIdx,wordKey:position.wordKey};
  const isRareWriting = entry && ((entry.rk && entry.rk.includes(0)) || (entry.rr && entry.rr.includes(0)));

  const pinnedMetaHtml = `
    <div class="insp-pinned-row">
      <span class="insp-word-surf">${esc(dispKanji)}</span>
      ${dispRead && dispRead !== dispKanji ? `<span class="insp-word-read">${esc(dispRead)}</span>` : ''}
    </div>
    ${warning ? '<div class="diff-alert">'+esc(warning)+'</div>' : ''}
    <div class="badge-row">
      ${entry?.j ? `<span class="badge jlpt-${entry.j}">JLPT N${entry.j}</span>` : ''}
      ${wordLabels(entry,counts)}
      ${lookupBadge(wState)}
      ${isRareWriting ? `<span class="badge warn">Редкое чтение/напис.</span>` : ''}
    </div>
  `;

  // TAB 1: Meaning (Idiom + Glossary + Contextual vs General + Status)
  const before = para.t.slice(0, tIdx).map(t => t.s).join('');
  let meaningHtml = `<div class="study-example" lang="ja">${esc(before)}<mark>${esc(tok.s)}</mark>${esc(paraPlain.slice(before.length + tok.s.length))}</div>`;
  if (tok.b && tok.r && tok.s !== dispKanji) {
    meaningHtml += '<div class="muted-sm" lang="ja">'+esc(tok.s)+'【'+esc(tok.r)+'】</div>';
  }
  if (grammar.note || grammar.construction || tok.b) {
    const sumTitle = grammar.construction || grammar.form || (tok.b ? `${tok.b} → ${tok.s}` : tok.s);
    meaningHtml += `<details class="grammar-mini"><summary>Мини-разбор формы: ${esc(sumTitle)}</summary><div class="grammar-mini-body">${grammar.form ? `<div><strong>${esc(grammar.form)}</strong></div>` : ''}${grammar.note ? `<div>${esc(grammar.note)}</div>` : ''}${grammar.withoutEnding ? `<div class="muted-sm" style="margin-top:4px;">${esc(grammar.withoutEnding)}</div>` : ''}</div></details>`;
  }
  if (idiom) {
    const hasGaToNo = idiom.expr.includes('が') && idiomMatchObj?.surface?.includes('の');
    const regInfo = REGISTER_META[idiom.register] || REGISTER_META.idiom;
    const isGrammarPattern = idiom.expr.startsWith('〜');
    meaningHtml += `
      <div class="insp-idiom-box">
        <div class="insp-idiom-tag">${isGrammarPattern ? 'Грамматический оборот' : 'Устойчивое выражение · 慣用句'} (${esc(idiom.jlpt || 'N2')})</div>
        <div class="insp-idiom-title">${esc(idiom.expr)}</div>
        <div class="insp-idiom-read">${esc(idiom.reading || '')}${idiomMatchObj ? ` · В тексте: «${esc(idiomMatchObj.surface)}»` : ''}</div>
        ${hasGaToNo ? `<div class="muted-sm" style="margin-bottom:6px;color:var(--accent);">Грамматика: частица <strong>が</strong> заменена на <strong>の</strong> внутри определительного оборота перед существительным.</div>` : ''}
        ${idiom.literal_ru ? `<div class="insp-idiom-lit"><strong>Дословно:</strong> ${esc(idiom.literal_ru)}</div>` : ''}
        <div class="insp-idiom-mean">${esc(idiom.meaning_ru || idiom.meaning_en || '')}</div>
        ${idiom.note_ru ? `<div class="insp-idiom-note">💡 ${esc(idiom.note_ru)}</div>` : ''}
        <div class="badge-row" style="margin-bottom:0;">
          <span class="badge reg-${esc(regInfo.color)}">${esc(regInfo.label)}</span>
        </div>
      </div>
    `;
  }

  if (gl) {
    meaningHtml += `
      <div class="card" style="border-color:var(--fantasy);margin-bottom:10px;">
        <div class="badge-row" style="margin-top:0;">
          <span class="badge reg-fantasy">Mushoku Tensei · ${esc(gl.category)}</span>
        </div>
        <div style="font-size:17px;font-weight:700;">${esc(gl.surface)} <span class="muted-sm">(${esc(gl.reading)})</span></div>
        <div style="margin-top:6px;font-size:14.5px;line-height:1.45;">${esc(gl.meaning_ru)}</div>
        ${gl.note_ru ? `<div class="muted-sm" style="margin-top:4px;">${esc(gl.note_ru)}</div>` : ''}
      </div>
    `;
  }



  if (entry) {
    meaningHtml += renderWordGlossesHtml(entry, dispKanji, ctxAnalysis, readingPreview(ctxAnalysis,entry,tok,para,tIdx));
  } else if (!gl && !idiom) {
    const hint = buildKanjiMeaningHint(tok.s);
    meaningHtml += hint
      ? `<p style="font-size:14px;margin:8px 0;">${esc(hint)}</p>`
      : `<p class="muted-sm">Словарная статья не найдена в базовом словаре (возможно, имя собственное, звукоподражание или редкая форма).</p>`;
  }

  meaningHtml+=readingHelpHtml(help,position);
  const historyKanjiFlat = [...(history.byKanji?.values() || [])].flat();
  const historyTotal = (history.exactWord?.length || 0) + historyKanjiFlat.length;
  if (historyTotal > 0) {
    const samplePreview = history.exactWord?.[0]
      ? 'примеры этого слова'
      : historyKanjiFlat.slice(0, 2).map((x) => `${x.word}`).join(', ');
    meaningHtml += `
      <button type="button" class="insp-jump-chip" data-jump-insp-tab="history">
        <span>📖 Ранее в ранобэ: <strong>${esc(samplePreview)}</strong></span>
        <span>→</span>
      </button>
    `;
  }

  const stCur = wState?.status || 'unknown';
  if (!isKanaGrammarToken) {
    const senses = [...new Set([...(ctxAnalysis.contextGlosses || []), gl?.meaning_ru, ...(entry?.ru || []), idiom?.meaning_ru]
      .filter(Boolean).map(formatRuGloss))].sort((a,b) => Number(/^\(см\./.test(a)) - Number(/^\(см\./.test(b)));
    const custom = (wState?.customSense && (!wState.sentence || wState.sentence===paraPlain) && wState.ru) || sceneSense;
    meaningHtml += `<label class="sense-label">Перевод для карточки
      <input id="word-sense" list="word-senses" value="${esc(custom)}" placeholder="Свой перевод">
      <datalist id="word-senses">${senses.map(s => `<option value="${esc(s)}"></option>`).join('')}</datalist></label>`;
    meaningHtml += buildWordMasterySectionHtml(stCur);
  }

  // TAB 2: Kanji & Subword Decomposition
  const kanjiSource = isKanaGrammarToken
    ? (idiom?.expr || '')
    : (hasKanji(dispKanji) ? dispKanji : (hasKanji(tok.s) ? tok.s : (idiom?.expr || '')));
  const readSource = isKanaGrammarToken
    ? (idiom?.reading || '')
    : (hasKanji(dispKanji) ? dispRead : (hasKanji(tok.s) ? tok.r : (idiom?.reading || '')));
  const kanjiCount = new Set(extractKanjiChars(kanjiSource)).size;
  const kanjiHtml = kanjiCount
    ? buildWordDecompositionHtml(kanjiSource, readSource, {
        wordMeaningRu: ctxAnalysis.primaryMeaningForKanji,
        historyByKanji: history.byKanji,
        excludeWord: kanjiSource,
        includeExamples: false
      })
    : '';

  // TAB 3: Word & Kanji Usage Examples
  const examplesData = (!isKanaGrammarToken && kanjiCount)
    ? buildExamplesPaneHtml({ mainWord: kanjiSource, wordReading: readSource, excludeWord: kanjiSource })
    : { html: '', totalCount: 0 };

  // TAB 4: Novel Prior Occurrences + Current Sentence + Persistent Sentence AI Chat
  const threadKey = `thread:${currentChapter.id}:${pIdx}`;
  let thread = await getAiThread(threadKey);
  if (!thread.length) {
    const legacyAi = await getAiCached(`${currentChapter.id}:${pIdx}:${tok.s}`);
    if (legacyAi?.text) {
      const preamble = buildSentenceContextPreamble({
        sentence: paraPlain,
        targetWord: `${dispKanji}${dispRead ? ` (${dispRead})` : ''}`,
        idiom
      });
      const autoPrompt = buildAutoAnalysisPrompt({ targetWord: dispKanji });
      thread = [
        {
          role: 'user',
          content: `${preamble}\n\n${autoPrompt}`,
          display: `⚡ Авто-разбор (слово «${dispKanji}»)`,
          word: dispKanji,
          auto: true,
          ts: legacyAi.updatedAt || Date.now()
        },
        {
          role: 'assistant',
          content: legacyAi.text,
          display: legacyAi.text,
          word: dispKanji,
          auto: true,
          ts: legacyAi.updatedAt || Date.now()
        }
      ];
      await setAiThread(threadKey, thread);
    }
  }

  const formatChatHtml = (raw) =>
    esc(raw).replace(/\*\*([^\*\n]+)\*\*/g, '<strong>$1</strong>');

  const renderAiThreadBubbles = (items, { pending = false, errorMsg = '' } = {}) => {
    if (!items.length && !pending && !errorMsg) {
      return '<div class="muted-sm">Задайте свой вопрос по предложению или нажмите «Авто-разбор».</div>';
    }
    let outHtml = items.map((m) => {
      if (m.role === 'user') {
        const metaTxt = m.word ? `Вы · слово: ${esc(m.word)}` : 'Вы';
        return `
          <div class="ai-msg user">
            <div class="ai-msg-meta">${metaTxt}</div>
            <div>${formatChatHtml(m.display || m.content)}</div>
          </div>
        `;
      }
      return `
        <div class="ai-msg assistant">
          <div class="ai-msg-meta">ИИ</div>
          <div>${formatChatHtml(m.display || m.content)}</div>
        </div>
      `;
    }).join('');
    if (pending) {
      outHtml += '<div class="ai-msg assistant"><div class="ai-msg-meta">ИИ</div><div>…</div></div>';
    }
    if (errorMsg) {
      outHtml += `<div class="ai-msg error">${esc(errorMsg)}</div>`;
    }
    return outHtml;
  };

  const assistantCount = thread.filter((m) => m.role === 'assistant').length;
  const historyBlockHtml = renderNovelHistoryHtml(history, dispKanji);
  const contextHtml = `
    ${historyBlockHtml}
    <div class="ctx-box" style="${historyBlockHtml ? '' : 'margin-top:0;'}">
      <div class="muted-sm" style="margin-bottom:4px;">Текущее предложение:</div>
      <div class="ctx-ja">${esc(paraPlain)}</div>
      <div class="btn-row" style="margin-top:8px;">
        <button class="outline-btn" id="btn-copy-ctx" style="padding:6px 10px;font-size:12px;">Копировать фразу</button>
      </div>
    </div>
    <div class="ai-chat">
      <div class="ai-chat-head">
        <span>✨ ИИ по этому предложению</span>
        <button type="button" id="btn-ai-clear" class="link-btn" ${thread.length ? '' : 'disabled'}>Очистить</button>
      </div>
      <div class="muted-sm">Диалог сохраняется для всего предложения: следующие вопросы учитывают прошлые ответы.</div>
      <div id="ai-thread" class="ai-thread">${renderAiThreadBubbles(thread)}</div>
      <button type="button" id="btn-ai-auto" class="outline-btn" style="padding:7px 12px;font-size:13px;">⚡ Авто-разбор (слово «${esc(dispKanji)}»)</button>
      <textarea id="ai-prompt-input" rows="3" placeholder="Свой вопрос к ИИ по этому предложению…"></textarea>
      <div class="ai-actions">
        <span class="muted-sm">Ctrl+Enter — отправить</span>
        <button type="button" id="btn-ai-send" class="primary-btn" style="padding:8px 14px;font-size:13px;">Отправить</button>
      </div>
    </div>
  `;

  renderTabbedInspector({
    pinnedMetaHtml,
    defaultTab: 'meaning',
    restoreSelf: () => inspectToken(pIdx, tIdx, selectedTokenEl, { fromHistory: true }),
    tabs: [
      { id: 'meaning', label: 'Смысл', html: meaningHtml },
      { id: 'kanji', label: 'Кандзи', count: kanjiCount, html: kanjiHtml },
      { id: 'examples', label: 'Примеры', count: examplesData.totalCount, html: examplesData.html },
      { id: 'history', label: historyTotal ? 'В ранобэ' : 'Контекст', count: historyTotal || assistantCount, html: contextHtml }
    ],
    onBind: (body) => {
      const hints=[...body.querySelectorAll('[data-reading-help]')];
      if (help && !fromHistory) logStudyEvents([makeStudyEvent({...helpInfo,kind:'help_offer',
        helpOffered:[...(help.advice?['advice']:[]),...hints.map(h=>h.dataset.readingHelp)]})]);
      for (const hint of hints) hint.ontoggle=()=>{
        if (hint.open && hint.isConnected) logStudyEvents([makeStudyEvent({...helpInfo,kind:'help_open',helpType:hint.dataset.readingHelp})]);
      };
      body.querySelectorAll('[data-word-st]').forEach((btn) => {
        btn.onclick = async () => {
          const nextSt = btn.dataset.wordSt;
          const meta = {
            surface: tok.b && tok.r ? tok.s : dispKanji,
            reading: tok.uncertain ? '' : (tok.r || dispRead),
            sceneSense,
            readingOnly:false,
            customSense: body.querySelector('#word-sense')?.value !== body.querySelector('#word-sense')?.defaultValue || (!!wState?.customSense && (!wState.sentence || wState.sentence===paraPlain)),
            ru: body.querySelector('#word-sense')?.value.trim() || '',
            sentence: paraPlain, chapterId: currentChapter.id, pIdx, original: tok.s,
            ...(nextSt === 'learning' && stCur !== 'learning' ? { skills: {} } : {}),
            reg: regKey,
            jlpt: entry?.j || 0
          };
          const updated = await setWordState(wKey, nextSt, meta);
          const tips=body.querySelector('[data-reading-tips]');
          if (tips) tips.hidden=['known','ignore'].includes(nextSt);
          if (nextSt !== 'learning') $('#inspector-sheet [data-lookup-badge]')?.remove();
          if (updated) wordStates.set(wKey, updated);
          else wordStates.delete(wKey);

          body.querySelectorAll('[data-word-st]').forEach((b) => b.classList.toggle('active', b.dataset.wordSt === nextSt));
          refreshReaderFuriganaAndClasses();
        };
      });

      const copyBtn = body.querySelector('#btn-copy-ctx');
      if (copyBtn) {
        copyBtn.onclick = () => {
          navigator.clipboard?.writeText(paraPlain);
          copyBtn.textContent = '✓ Скопировано';
        };
      }

      const threadEl = body.querySelector('#ai-thread');
      const promptInput = body.querySelector('#ai-prompt-input');
      const autoBtn = body.querySelector('#btn-ai-auto');
      const sendBtn = body.querySelector('#btn-ai-send');
      const clearBtn = body.querySelector('#btn-ai-clear');

      const updateHistoryTabBadge = () => {
        if (historyTotal) return;
        const tabBtn = $('#inspector-pinned')?.querySelector('[data-insp-tab="history"]');
        if (!tabBtn) return;
        const countEl = tabBtn.querySelector('.insp-tab-count');
        const n = thread.filter((m) => m.role === 'assistant').length;
        if (n > 0) {
          if (countEl) {
            countEl.textContent = String(n);
          } else {
            const pill = document.createElement('span');
            pill.className = 'insp-tab-count';
            pill.textContent = String(n);
            tabBtn.appendChild(pill);
          }
        } else if (countEl) {
          countEl.remove();
        }
      };

      const setControlsBusy = (busy) => {
        if (autoBtn) autoBtn.disabled = busy;
        if (sendBtn) sendBtn.disabled = busy;
        if (clearBtn) clearBtn.disabled = busy || thread.length === 0;
        if (promptInput) promptInput.disabled = busy;
      };

      const sendAi = async (rawText, { auto = false } = {}) => {
        const trimmed = String(rawText || '').trim();
        if (!trimmed || sendBtn?.disabled) return;

        let sentContent = trimmed;
        if (thread.length === 0) {
          const preamble = buildSentenceContextPreamble({
            sentence: paraPlain,
            targetWord: `${dispKanji}${dispRead ? ` (${dispRead})` : ''}`,
            idiom
          });
          sentContent = `${preamble}\n\n${trimmed}`;
        } else {
          const lastUser = [...thread].reverse().find((m) => m.role === 'user');
          if (lastUser && lastUser.word !== dispKanji) {
            sentContent = `${trimmed}\n\n(Сейчас выделено слово: «${dispKanji}»)`;
          }
        }

        const display = auto ? `⚡ Авто-разбор (слово «${dispKanji}»)` : trimmed;
        thread.push({
          role: 'user',
          content: sentContent,
          display,
          word: dispKanji,
          auto,
          ts: Date.now()
        });

        setControlsBusy(true);
        if (threadEl) threadEl.innerHTML = renderAiThreadBubbles(thread, { pending: true });
        body.scrollTop = body.scrollHeight;

        try {
          const answer = await chatWithLLM({
            messages: thread.map((m) => ({ role: m.role, content: m.content })),
            settings
          });
          thread.push({
            role: 'assistant',
            content: answer,
            display: answer,
            word: dispKanji,
            auto,
            ts: Date.now()
          });
          await setAiThread(threadKey, thread);
          if (!auto && promptInput) promptInput.value = '';
          if (threadEl) threadEl.innerHTML = renderAiThreadBubbles(thread);
          updateHistoryTabBadge();
          body.scrollTop = body.scrollHeight;
        } catch (err) {
          thread.pop();
          if (!auto && promptInput) promptInput.value = trimmed;
          if (threadEl) {
            threadEl.innerHTML = renderAiThreadBubbles(thread, {
              errorMsg: `Ошибка: ${err.message}\nНастройте API-ключ во вкладке «Настройки».`
            });
          }
          body.scrollTop = body.scrollHeight;
        } finally {
          setControlsBusy(false);
        }
      };

      if (autoBtn) {
        autoBtn.onclick = () => sendAi(buildAutoAnalysisPrompt({ targetWord: dispKanji }), { auto: true });
      }
      if (sendBtn && promptInput) {
        sendBtn.onclick = () => sendAi(promptInput.value, { auto: false });
        promptInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            sendAi(promptInput.value, { auto: false });
          }
        });
      }
      if (clearBtn) {
        clearBtn.onclick = async () => {
          if (!thread.length) return;
          if (!confirm('Очистить диалог с ИИ для этого предложения?')) return;
          await deleteAiThread(threadKey);
          thread = [];
          if (threadEl) threadEl.innerHTML = renderAiThreadBubbles(thread);
          updateHistoryTabBadge();
          setControlsBusy(false);
        };
      }
    }
  });
}

function inspectDictionaryEntry(entry, gl = null, { resetStack = false } = {}) {
  if (resetStack) inspectorStack = [];
  const wKey = entry.id;
  const stCur = wordStates.get(wKey)?.status || 'unknown';
  const surf = entry.k?.[0] || entry.r;
  const glosses = entry.ru?.length ? entry.ru : [];
  const wordMeanStr = glosses.map(formatRuGloss).join('; ');
  const kCount = new Set(extractKanjiChars(surf)).size;

  const pinnedMetaHtml = `
    <div class="insp-pinned-row">
      <span class="insp-word-surf">${esc(surf)}</span>
      ${entry.k?.length ? `<span class="insp-word-read">${esc(entry.r)}</span>` : ''}
    </div>
    <div class="badge-row">
      ${entry.j ? `<span class="badge jlpt-${entry.j}">JLPT N${entry.j}</span>` : ''}
      ${wordLabels(entry,occurrenceCounts(dict.novelHistory,{s:surf,r:entry.r},entry))}
    </div>
  `;

  const meaningHtml = `
    ${gl ? `
      <div class="card" style="border-color:var(--fantasy);margin-bottom:10px;">
        <div class="badge-row" style="margin-top:0;"><span class="badge reg-fantasy">Mushoku Tensei · ${esc(gl.category)}</span></div>
        <div style="font-size:17px;font-weight:700;">${esc(gl.surface)} (${esc(gl.reading)})</div>
        <div style="margin-top:4px;font-size:14px;">${esc(gl.meaning_ru)}</div>
      </div>
    ` : ''}

    ${renderWordGlossesHtml(entry, surf)}
    ${buildWordMasterySectionHtml(stCur)}
  `;

  const kanjiHtml = kCount
    ? buildWordDecompositionHtml(surf, entry.r, { wordMeaningRu: wordMeanStr, excludeWord: surf, includeExamples: false })
    : '';
  const examplesData = kCount
    ? buildExamplesPaneHtml({ mainWord: surf, wordReading: entry.r, excludeWord: surf })
    : { html: '', totalCount: 0 };

  renderTabbedInspector({
    pinnedMetaHtml,
    defaultTab: 'meaning',
    restoreSelf: () => inspectDictionaryEntry(entry, gl),
    tabs: [
      { id: 'meaning', label: 'Смысл', html: meaningHtml },
      { id: 'kanji', label: 'Кандзи', count: kCount, html: kanjiHtml },
      { id: 'examples', label: 'Примеры', count: examplesData.totalCount, html: examplesData.html }
    ],
    onBind: (body) => {
      body.querySelectorAll('[data-word-st]').forEach((btn) => {
        btn.onclick = async () => {
          const nextSt = btn.dataset.wordSt;
          const prior = wordStates.get(wKey);
          const upd = await setWordState(wKey, nextSt, (prior?.fromLookup || prior?.customSense || prior?.reviewed) ? {readingOnly:false} : {
            surface: surf, reading: entry.r, ru: selectedSense(null,entry), reg: entry.reg, jlpt: entry.j || 0
          });
          if (upd) wordStates.set(wKey, upd);
          else wordStates.delete(wKey);
          if (studyTab === 'words') renderStudyView();
          body.querySelectorAll('[data-word-st]').forEach((b) => b.classList.toggle('active', b.dataset.wordSt === nextSt));
        };
      });
    }
  });
}

async function openChapterById(chapterId, partIdx = null) {
  let ch = await getImportedChapter(chapterId);
  if (!ch) {
    const res = await fetch(`./data/chapters/${chapterId}.json`);
    if (!res.ok) throw new Error(`Не удалось загрузить главу ${chapterId}`);
    ch = await res.json();
  }
  renderChapter(ch, partIdx !== null ? { partIdx, resetScroll: true } : {});
  switchView('reader');
}

function closeQuizModal() {
  activeQuiz = null;
  activeSceneProbe = null;
  renderPartCheckpoint();
  if (studyTab === 'cards') renderStudyView();
  const modal = $('#quiz-modal');
  if (modal) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
  }
}

function quizConditions(quiz) {
  return {version:appVersion,quizId:quiz.startedAt,...quiz.load,reviewCount:quiz.reviewCount,
    partStart:quiz.partSpan?.start,partEnd:quiz.partSpan?.end};
}

function buildPartActiveQuizObj(deck, part, partIdx, { checkpointMode, title } = {}) {
  const stats = {};
  for (const ch of deck.targetKanji || []) {
    stats[ch] = { clean: true, answered: 0, skippedAs: null, isReview: false };
  }
  for (const ch of deck.reviewKanji || []) {
    stats[ch] = { clean: true, answered: 0, skippedAs: null, isReview: true };
  }
  return {
    mode: 'part',
    load: deck.load,
    adaptive: true,
    startedAt: Date.now(),
    deferred: deck.deferred || [],
    postponed: deck.postponed || [],
    targetBreakdown: deck.targetBreakdown || null,
    checkpointMode: checkpointMode || deck.mode || settings.checkpointMode || 'short',
    title: title || `Закрепление · Часть ${partIdx + 1}/${currentChapterParts.length}`,
    chapterId: currentChapter.id,
    partIdx,
    partSpan: { start: part.start, end: part.end },
    totalParts: currentChapterParts.length,
    targetCount: deck.targetKanji.length,
    reviewCount: deck.reviewKanji.length,
    compoundStats: { total: deck.questions.filter((q) => q.source === 'compound').length, answered: 0, clean: 0 },
    queue: deck.questions.map((q) => ({ ...q, senseVersion:1, answered: false, chosenIdx: -1, typedAnswer: '', isCorrect: null, retryCount: 0 })),
    idx: 0,
    stats,
    summaryResults: null
  };
}

function openPartQuiz() {
  if (!currentChapter || !currentChapterParts.length) return;
  quickMarkMode = false;
  quickMarkList = null;
  activeSceneProbe = null;
  const part = currentChapterParts[currentPartIdx];
  if (resumeQuiz('part')) return;
  // Refresh only before a new attempt. A resumed draft keeps its original queue.
  renderPartCheckpoint();
  const deck = checkpointDeck;
  if (!deck.questions.length) {
    alert('В этой части нет новых кандзи для проверки!');
    return;
  }
  activeQuiz = buildPartActiveQuizObj(deck, part, currentPartIdx);
  renderQuizModal();
}

function openSrsQuiz() {
  activeSceneProbe = null;
  if (resumeQuiz('srs')) return;
  const isPartsMode = settings.readingMode !== 'full' && currentChapterParts.length > 1;
  const maxReadPara = (currentChapter?.id && settings.lastChapterId === currentChapter.id && isPartsMode && currentChapterParts[currentPartIdx])
    ? currentChapterParts[currentPartIdx].end
    : undefined;
  const deck = shortSession(buildSrsReviewDeck({
    dict, kanjiStates, limit: sessionSize(settings) || kanjiStates.size, studyStep,
    settings: { ...practiceSettings(), ...(maxReadPara !== undefined ? { maxReadPara } : {}) }
  }), settings, kanjiStates, studyStep);
  if (!deck.questions.length) {
    alert('Нет кандзи к повторению прямо сейчас!');
    return;
  }
  const stats = {};
  for (const ch of deck.targetKanji) {
    stats[ch] = { clean: true, answered: 0, skippedAs: null, isReview: true };
  }
  activeQuiz = {
    mode: 'srs',
    startedAt: Date.now(),
    title: `Повторение кандзи (SRS · ${deck.targetKanji.length})`,
    compoundStats: { total: deck.questions.filter((q) => q.source === 'compound').length, answered: 0, clean: 0 },
    queue: deck.questions.map((q) => ({ ...q, senseVersion:1, answered: false, chosenIdx: -1, typedAnswer: '', isCorrect: null, retryCount: 0 })),
    idx: 0,
    stats,
    summaryResults: null
  };
  renderQuizModal();
}

async function finishQuiz() {
  if (!activeQuiz || activeQuiz.saving) return;
  activeQuiz.saving = true;
  $('#quiz-modal').querySelectorAll('button').forEach(btn => btn.disabled = true);
  const now = Date.now();
  const quizStep = studyStep;
  const summaryResults = [];
  let cleanCount = 0;

  const delayFor = checkpointRetryDelays();
  for (const [ch, st] of Object.entries(activeQuiz.stats)) {
    if (st.skippedAs) {
      summaryResults.push({ ch, outcome: st.skippedAs, isReview: st.isReview, record: kanjiStates.get(ch) });
      continue;
    }
    const observations = checkpointObservations(activeQuiz.queue.filter(q=>!q.disputed),ch);
    if (!observations.length) continue;
    const prev = kanjiStates.get(ch) || { ch, srsBox: 0, reps: 0, lapses: 0 };
    // Misses return on another day. Sleeping on a word is part of the check.
    const retryDelayHours = Math.max(delayFor(observations),(nextStudyDay(now)-now)/3600000);
    const {updated,cleanPass,neutral} = scheduleCheckpoint(prev,observations,{
      studyStep:quizStep,chapterId:activeQuiz.chapterId || prev.firstChapterId || '',
      partStart:activeQuiz.partSpan?.start,now,retryDelayHours
    });
    if (cleanPass) cleanCount++;
    const savedRec = await setKanjiState(ch, updated.status, updated);
    if (savedRec) kanjiStates.set(ch, savedRec);
    summaryResults.push({
      ch,
      outcome: neutral ? 'neutral' : cleanPass ? 'clean' : 'learning',
      isReview: st.isReview,
      record: savedRec
    });
  }

  await savePostponed(activeQuiz.postponed,activeQuiz.chapterId,activeQuiz.partSpan?.start,now);
  if (activeQuiz.checkpointMode === 'full') {
    for (const ch of activeQuiz.deferred || []) {
      if (kanjiStates.has(ch)) continue;
      const rec = await setKanjiState(ch, 'learning', { pending: true, firstChapterId: activeQuiz.chapterId,
        firstPartStart: activeQuiz.partSpan.start, nextReviewStep: quizStep + 1, nextReviewAt: now });
      kanjiStates.set(ch, rec);
    }
  }
  for (const q of activeQuiz.queue) {
    if (q.isRetry || !q.answered) continue;
    const skill = (q.type === 'compound_typing' || q.wholeOnly) ? 'reading' : q.type === 'compound_meaning' ? 'meaning' :
      q.type === 'meaning' ? 'kanjiMeaning' : q.fromNovel ? 'kanjiReading' : 'transfer';
    record(settings, q.assisted ? 'assisted' : skill, q.partial ? 'partial' : q.isCorrect);
    if (q.source !== 'compound' || q.assisted) continue;
    const entry = dict.lookupSurface(q.word, q.wordReading);
    const id = entry?.id || 's:' + q.word;
    const old = wordStates.get(id);
    if (old?.fromLookup && (old.surface !== q.word || old.status !== 'learning')) continue;
    if (old?.reading && q.wordReading && old.reading !== q.wordReading) continue;
    if (old?.status === 'ignore' || (q.isCorrect && old?.status === 'known')) continue;
    // A checkpoint credits its kanji directly. Do not create two extra word tasks on every success.
    if (q.targets && !old && (q.isCorrect || readingResults(q).some(hit=>hit.uncertain))) continue;
    const pIdx = q.fromNovel && currentChapter?.id === activeQuiz.chapterId
      ? currentChapter.paragraphs.findIndex((p,i) => i >= activeQuiz.partSpan.start && i < activeQuiz.partSpan.end &&
        p.t.some(t => t.s.includes(q.word))) : -1;
    const example = pIdx >= 0 ? { chapterId: currentChapter.id, pIdx,
      sentence: currentChapter.paragraphs[pIdx].t.map(t => t.s).join('') } : {};
    const card = { surface: q.word, reading: q.wordReading, ru: q.wordMeaning || '', ...example, ...old };
    const next = gradeWord(card, skill, q.partial ? 'partial' : q.isCorrect, now);
    wordStates.set(id, await setWordState(id, 'learning', next));
  }
  await saveSettings(settings);
  await logStudyEvents([makeStudyEvent({
    kind: 'quiz_finish',
    ...quizConditions(activeQuiz),
    mainCount: activeQuiz.queue.filter(q=>!q.isRetry && q.answered).length,
    retryCount: activeQuiz.queue.filter(q=>q.isRetry && q.answered).length,
    durationMs: activeQuiz.startedAt ? Math.max(0,now-activeQuiz.startedAt) : undefined,
    chapterId: activeQuiz.chapterId || '',
    partIdx: activeQuiz.partIdx,
    mode: activeQuiz.checkpointMode || activeQuiz.mode,
    ms: activeQuiz.startedAt ? (now - activeQuiz.startedAt) : undefined,
    score: cleanCount
  }, now)]);
  studyStep = await incrementStudyStep();
  try { localStorage.removeItem(draftKey + activeQuiz.mode); } catch {}
  activeQuiz.summaryResults = summaryResults;
  if (activeQuiz.mode === 'part') {
    partProgressMap = await savePartProgress(
      activeQuiz.chapterId,
      activeQuiz.partIdx,
      { cleanCount, totalKanji: summaryResults.length },
      activeQuiz.partSpan
    );
    if (currentChapter && currentChapter.id === activeQuiz.chapterId) {
      renderPartBar();
      renderPartCheckpoint();
      refreshReaderFuriganaAndClasses();
    }
  } else {
    refreshReaderFuriganaAndClasses();
    if (studyTab === 'cards') renderStudyView();
  }
  renderQuizModal();
}

function renderHighlightedTransferWord(word, targetCh) {
  return [...String(word || '')]
    .map((c) => c === targetCh ? `<span class="quiz-target-hl">${esc(c)}</span>` : esc(c))
    .join('');
}

function recallControls(meaning, gap = false) {
  return `<div class="recall-stack">${meaning ?
    '<button class="primary-btn" data-reveal>Показать значение</button>' :
    `<form class="quiz-typing-form" data-recall-form>
      <input class="quiz-kana-input" data-kana required aria-label="${gap ? 'Пропуск' : 'Чтение'}" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done" placeholder="${gap ? 'Слово или чтение' : 'Хирагана или ромадзи'}">
      <button class="primary-btn">Проверить</button></form>`}
    <button class="outline-btn" data-unknown>Не знаю</button></div>`;
}

function selfGrades() {
  return `<div class="btn-row recall-grades"><button class="outline-btn" data-grade="miss">Забыл</button>
    <button class="outline-btn" data-grade="partial">Частично</button>
    <button class="primary-btn" data-grade="yes">Знал</button></div>`;
}

function bindRecall(root, {reveal, submit}) {
  const form = root.querySelector('[data-recall-form]');
  if (form) {
    const field = form.querySelector('input');
    if (root.id === 'quiz-modal') field.focus({preventScroll:true});
    form.onsubmit = e => {
      e.preventDefault();
      const typed = normalizeHiraganaAnswer(field.value.trim());
      if (typed) submit(null, typed);
    };
  }
  root.querySelector('[data-reveal]')?.addEventListener('click', reveal);
  root.querySelector('[data-unknown]')?.addEventListener('click', () => submit('unknown'));
  root.querySelectorAll('[data-grade]').forEach(b => b.onclick = () =>
    submit(b.dataset.grade === 'partial' ? 'partial' : b.dataset.grade === 'yes'));
}

function renderQuizModal() {
  const modal = $('#quiz-modal');
  if (!modal) return;
  if (activeSceneProbe && !activeQuiz) {
    renderSceneProbeModal();
    return;
  }
  if (!activeQuiz) {
    modal.classList.add('hidden');
    modal.innerHTML = '';
    return;
  }

  modal.classList.remove('hidden');

  if (!activeQuiz.summaryResults) {
    activeQuiz.step = studyStep;
    try { localStorage.setItem(draftKey + activeQuiz.mode, JSON.stringify(activeQuiz)); } catch {}
  }
  if (activeQuiz.summaryResults) {
    const firstTries = activeQuiz.queue.filter(q => !q.isRetry && q.answered && !q.assisted);
    const assistedCount = activeQuiz.queue.filter(q=>q.assisted && !q.isRetry).length;
    const cleanItems = activeQuiz.summaryResults.filter((r) => r.outcome === 'clean');
    const retryItems = activeQuiz.summaryResults.filter((r) => r.outcome === 'learning');
    const skippedItems = activeQuiz.summaryResults.filter((r) => r.outcome === 'known' || r.outcome === 'ignore');

    const isPartMode = activeQuiz.mode === 'part';
    const hasNextPart = isPartMode && activeQuiz.partIdx < activeQuiz.totalParts - 1;
    const allChapters = dict.manifest?.chapters || [];
    const chIdx = allChapters.findIndex((c) => c.id === activeQuiz.chapterId);
    const nextChapterMeta = isPartMode && !hasNextPart && chIdx >= 0 && chIdx < allChapters.length - 1 ? allChapters[chIdx + 1] : null;
    const outcomeLine = summarizeQuizOutcomeLine(activeQuiz.queue, kanjiStates, studyLog);
    const sumPart = isPartMode && currentChapter?.id === activeQuiz.chapterId ? currentChapterParts[activeQuiz.partIdx] : null;
    let extDeck = null;
    if (isPartMode && ['short','full'].includes(activeQuiz.checkpointMode) && sumPart) {
      const doneSet = new Set([
        ...Object.keys(activeQuiz.stats || {}),
        ...[...kanjiStates.entries()].filter(([, v]) => v?.status === 'known' || v?.status === 'ignore').map(([k]) => k)
      ]);
      const fullBase = buildPartQuizDeck({
        chapter: currentChapter,
        part: sumPart,
        dict,
        kanjiStates,
        settings: { ...practiceSettings(), checkpointOnly: true, includeExternalInCheckpoint: Boolean(settings.includeExternalInCheckpoint), checkpointMode: 'full', reviewQuota: 0 },
        studyStep
      });
      const candidateExt = extendedPartSession(fullBase, settings, kanjiStates, studyStep, doneSet);
      if (candidateExt.questions.length > 0) extDeck = candidateExt;
    }
    const bdSum = activeQuiz.targetBreakdown;

    const renderSummaryRow = (item) => {
      const tested = activeQuiz.queue.find(q=>q.targets?.includes(item.ch) || q.ch===item.ch);
      const mean = item.record?.openReviews?.[0]?.word || tested?.word || tested?.transferWord || '';
      const st = kanjiStates.get(item.ch)?.status || 'learning';
      const quizzesUntil = item.record?.nextReviewStep != null
        ? Math.max(1, item.record.nextReviewStep - studyStep + 1)
        : null;
      const stepText = quizzesUntil === 1
        ? 'повтор со следующего теста'
        : (quizzesUntil ? `повтор через ${quizzesUntil} тест.` : 'в повторении');
      return `
        <div class="quiz-sum-row">
          <div class="quiz-sum-left">
            <span class="quiz-sum-kanji">${esc(item.ch)}</span>
            <div>
              <div class="quiz-sum-mean">${esc(mean || '—')} ${item.isReview ? '<span class="badge">повтор</span>' : ''}</div>
              <div class="muted-sm">${item.outcome === 'clean' ? (st === 'known' ? `Пройдено · ${stepText}` : stepText) : (item.outcome === 'ignore' ? 'Скрыто как редкое' : item.outcome === 'known' ? 'Отмечено вручную' : 'Добавлено в очередь')}</div>
            </div>
          </div>
          <button type="button" class="m-btn ${st === 'known' ? 'active' : ''}" data-sum-toggle="${esc(item.ch)}" data-st="${st === 'known' ? 'known' : 'learning'}" style="padding:5px 10px;">
            ${st === 'known' ? '✓ Знаю' : '★ Учу'}
          </button>
        </div>
      `;
    };

    modal.innerHTML = `
      <div class="quiz-shell">
        <div class="quiz-top">
          <span class="quiz-title">${esc(activeQuiz.title)}</span>
          <button type="button" class="sheet-close-btn" id="btn-quiz-close" aria-label="Закрыть тест">✕</button>
        </div>
        <div class="quiz-body">
          <div class="quiz-summary-hero">
            <div class="quiz-sum-score">${firstTries.length ? firstTries.filter(q=>q.isCorrect).length + ' / ' + firstTries.length : 'Без оценки'}</div>
            <div class="quiz-sum-caption">верно с первой попытки без подсказок</div>
            <div class="quiz-indep-line">${esc(outcomeLine)}</div>
            ${assistedCount ? `<div class="quiz-sum-substat">Вне оценки · ${assistedCount} (подсказки, другие чтения или спорные задания)</div>` : ''}
            ${firstTries.some(q=>q.source === 'compound') ? `
              <div class="quiz-sum-substat">Сочетания и синтез: <strong>${firstTries.filter(q=>q.source === 'compound' && q.isCorrect).length} / ${firstTries.filter(q=>q.source === 'compound').length}</strong> с 1-й попытки</div>
            ` : ''}
          </div>
          ${bdSum && (bdSum.seenOnly?.length || bdSum.unreliable?.length) ? `
            <details class="cp-breakdown" style="margin-bottom:12px;">
              <summary>Разбивка части: проверено ${bdSum.tested.length} · встретились ${bdSum.seenOnly.length}${bdSum.unreliable.length ? ` · без задания ${bdSum.unreliable.length}` : ''}</summary>
              <div class="cp-bd-row"><strong>Проверены:</strong> ${bdSum.tested.map((c) => esc(c)).join(' ') || '—'}</div>
              ${bdSum.seenOnly.length ? `<div class="cp-bd-row"><strong>Только встретились:</strong> ${bdSum.seenOnly.map((c) => esc(c)).join(' ')}</div>` : ''}
              ${bdSum.unreliable.length ? `<div class="cp-bd-row"><strong>Без надёжного задания:</strong> ${bdSum.unreliable.map((c) => esc(c)).join(' ')}</div>` : ''}
            </details>
          ` : ''}
          ${extDeck ? `
            <p style="margin:0 0 12px;"><button type="button" id="btn-quiz-extend-part" class="outline-btn" style="width:100%;">Пройти оставшиеся цели части (+${extDeck.targetKanji.length} кандзи · ${extDeck.questions.length} вопр.)</button></p>
          ` : ''}
          ${cleanItems.length ? `<div class="kanji-section-title">Вспомнил самостоятельно (${cleanItems.length})</div>${cleanItems.map(renderSummaryRow).join('')}` : ''}
          ${retryItems.length ? `<div class="kanji-section-title">Вернём в следующих частях (${retryItems.length})</div>${retryItems.map(renderSummaryRow).join('')}` : ''}
          ${skippedItems.length ? `<div class="kanji-section-title">Отмечено вручную (${skippedItems.length})</div>${skippedItems.map(renderSummaryRow).join('')}` : ''}
        </div>
        <div class="quiz-footer">
          ${hasNextPart ? `
            <button type="button" id="btn-quiz-next-part" class="primary-btn" style="width:100%;">Перейти к части ${activeQuiz.partIdx + 2} →</button>
          ` : (nextChapterMeta ? `
            <button type="button" id="btn-quiz-next-ch" class="primary-btn" style="width:100%;">Следующая глава →</button>
          ` : `
            <button type="button" id="btn-quiz-done" class="primary-btn" style="width:100%;">Готово</button>
          `)}
        </div>
      </div>
    `;

    $('#btn-quiz-close')?.addEventListener('click', closeQuizModal);
    $('#btn-quiz-done')?.addEventListener('click', closeQuizModal);
    $('#btn-quiz-extend-part')?.addEventListener('click', () => {
      if (!extDeck || !sumPart) return;
      const pIdx = activeQuiz.partIdx;
      activeQuiz = buildPartActiveQuizObj(extDeck, sumPart, pIdx, {
        checkpointMode: 'extended',
        title: `Добор части ${pIdx + 1}/${currentChapterParts.length}`
      });
      renderQuizModal();
    });
    $('#btn-quiz-next-part')?.addEventListener('click', () => {
      const targetPart = activeQuiz.partIdx + 1;
      const ch = currentChapter;
      closeQuizModal();
      if (ch) renderChapter(ch, { partIdx: targetPart, resetScroll: true });
    });
    $('#btn-quiz-next-ch')?.addEventListener('click', () => {
      closeQuizModal();
      if (nextChapterMeta) openChapterById(nextChapterMeta.id);
    });
    modal.querySelectorAll('[data-sum-toggle]').forEach((btn) => {
      btn.onclick = async () => {
        const ch = btn.dataset.sumToggle;
        const cur = kanjiStates.get(ch)?.status || 'learning';
        const nextSt = cur === 'known' ? 'learning' : 'known';
        const updated = await setKanjiState(ch, nextSt);
        if (updated) kanjiStates.set(ch, updated);
        refreshReaderFuriganaAndClasses();
        renderQuizModal();
      };
    });
    return;
  }

  const q = activeQuiz.queue[activeQuiz.idx];
  if (!q.shownAt) q.shownAt = Date.now();
  const totalQ = activeQuiz.queue.length;
  const mainTotal = activeQuiz.queue.filter((x) => !x.isRetry).length;
  const retryTotal = activeQuiz.queue.filter((x) => x.isRetry).length;
  const mainPos = activeQuiz.queue.slice(0, activeQuiz.idx + 1).filter((x) => !x.isRetry).length;
  const retryPos = activeQuiz.queue.slice(0, activeQuiz.idx + 1).filter((x) => x.isRetry).length;
  const counterText = q.isRetry
    ? `Закрепление ${retryPos} из ${retryTotal} (основных: ${mainTotal})`
    : `Основной ${mainPos} из ${mainTotal}${retryTotal ? ` · закрепление: +${retryTotal}` : ''}`;
  const pct = Math.round(((activeQuiz.idx + (q.answered ? 1 : 0)) / Math.max(1, totalQ)) * 100);
  const compound = q.source === 'compound';
  const meaning = q.type.endsWith('meaning');
  const word = q.word || q.transferWord || q.ch;
  const revealed = q.answered || q.revealed;
  const audioKana = q.wordReading || q.transferReading || (!meaning ? q.correct : '');
  const showAudioBtn = Boolean(revealed && settings.enableAudioAfterAttempt !== false && audioKana && canSpeakJa());
  const kanaStep = !meaning && !q.assisted && q.answered && !q.isCorrect && !q.alternate && !q.disputed && !q.isRetry && Boolean(q.wordReading) && Boolean(q.wordMeaning);
  const showTranslation = !kanaStep || Boolean(q.kanaCheck);
  const prompt = compound || meaning || q.wholeOnly ? esc(word) : renderHighlightedTransferWord(word, q.ch);
  const evidence = q.answered ? readingResults(q) : [];
  const feedback = compound ? (q.kanjiBreakdown || []).map(k => {
    const result = evidence.find(r=>r.ch === k.ch);
    const marker = !result || result.uncertain ? '' :
      result.assisted ? 'Без оценки · ' : result.correct ? '✓ ' : 'Повторить · ';
    return `<div class="quiz-fb-line">${marker}${esc(k.ch)} · ${esc(k.reading)}</div>`;
  }).join('') : '';
  const label = !q.answered ? 'Сверь со своим ответом' : q.alternate ? 'Допустимый вариант. Ниже — целевое чтение'
    : q.disputed ? 'Спорное задание · без оценки'
    : q.assisted ? 'С подсказкой · без оценки'
    : q.isCorrect ? 'Верно' : q.partial ? 'Частично' : q.unknown ? 'Разберём' : 'Пока не получилось';
  modal.onkeydown = null;
  modal.innerHTML = `<div class="quiz-shell">
    <div class="quiz-top"><div class="quiz-top-meta">
    <div class="quiz-title">${esc(activeQuiz.title)}</div>
    <div class="muted-sm">${counterText} · ${q.isRetry ? 'Закрепление' : esc(q.formBadge)}</div></div>
    <button id="btn-quiz-close" class="sheet-close-btn" aria-label="Закрыть">✕</button></div>
    <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
    <div class="quiz-body">
    <div class="quiz-card"><div class="quiz-type-label">${meaning ? 'Вспомни значение всего слова' : (compound || q.wholeOnly) ? 'Введи чтение всего слова' : 'Введи чтение выделенного кандзи или всего слова'}</div>
    ${q.phrase ? `<div class="study-example" lang="ja">${esc(q.phrase)}</div>` : ''}
    <div lang="ja" class="${compound || meaning || q.wholeOnly ? 'quiz-compound-word' : 'quiz-transfer-word'}">${prompt}</div></div>
    ${!revealed ? recallControls(meaning) : `<div class="quiz-feedback ${q.assisted ? '' : q.isCorrect ? 'is-ok' : q.answered ? 'is-err' : ''}" aria-live="polite">
    <div class="quiz-fb-head">${label}</div>
    ${q.typedAnswer ? `<div>Твой ответ · ${esc(q.typedAnswer)}</div>` : ''}
    <h3>${esc(q.correct)}</h3>
    ${q.wordReading ? `<div>${esc(word)}【${esc(q.wordReading)}】${showTranslation ? ` ${esc(q.wordMeaning || '')}` : ''}</div>` : ''}
    ${showAudioBtn ? `<div><button type="button" class="outline-btn audio-btn" id="btn-quiz-audio">🔊 Прослушать</button></div>` : ''}
    ${kanaStep && !q.kanaCheck ? `
      <div class="kana-check-box">
        <div class="kana-check-hint">Сначала проверь по чтению каной — узнал слово до перевода?</div>
        <div class="kana-check-actions">
          <button type="button" class="outline-btn" id="btn-kana-yes">Узнал по кане</button>
          <button type="button" class="outline-btn" id="btn-kana-no">Показать перевод</button>
        </div>
      </div>
    ` : ''}
    ${q.kanaCheck === 'recognized' ? '<div class="kana-recognized-note">Узнал по кане · смысл знаешь, чтение кандзи повторим позже</div>' : ''}
    ${!q.assisted && evidence.some(k=>k.uncertain) ? '<p>Повторим слово целиком. Отдельные кандзи без штрафа.</p>' : ''}
    ${feedback}
    ${!q.isRetry && !q.disputed ? '<button type="button" class="outline-btn" id="dispute-question">Спорно · не учитывать</button>' : ''}
    ${q.isRetry ? '<p>Повторная попытка не меняет первую оценку.</p>' : ''}
    </div>`}
    ${q.revealed && !q.answered ? selfGrades() : ''}
    ${!compound && !q.groupRetry && !revealed && !q.isRetry && !activeQuiz.queue.some(x=>x.answered && (x.targets?.includes(q.ch) || x.ch === q.ch)) && !activeQuiz.queue.some(x=>x.targets?.length > 1 && x.targets.includes(q.ch)) ? `<div class="quiz-quick-skip">
      <button class="outline-btn" id="btn-quiz-know">Уже знаю · пропустить</button>
      <button class="outline-btn" id="btn-quiz-ignore">Не учить</button></div>` : ''}
    </div>
    ${q.answered ? `<div class="quiz-footer"><button class="primary-btn" id="btn-quiz-next">${activeQuiz.idx+1 >= totalQ ? 'Итоги' : 'Далее →'}</button></div>` : ''}
    </div>`;
  $('#btn-quiz-close').onclick = closeQuizModal;
  $('#btn-probe-audio')?.addEventListener('click', () => {
    if (probe.selectedTok?.reading) {
      speakVerifiedKana(probe.selectedTok.reading, { mode: 'scene_probe', word: probe.selectedTok.surface });
    }
  });
  $('#btn-quiz-audio')?.addEventListener('click', () => {
    speakVerifiedKana(audioKana, { mode: activeQuiz.checkpointMode || activeQuiz.mode, word, kanji: q.ch });
  });
  $('#btn-kana-yes')?.addEventListener('click', () => {
    q.kanaCheck = 'recognized';
    record(settings, 'kanaRecognized', true);
    for (let i = activeQuiz.queue.length - 1; i > activeQuiz.idx; i--) {
      const fq = activeQuiz.queue[i];
      if (!fq.answered && fq.type?.endsWith('meaning') && (fq.word || fq.transferWord) === word) {
        activeQuiz.queue.splice(i, 1);
      }
    }
    saveSettings(settings);
    logStudyEvents([makeStudyEvent({
      kind: 'kana_check',
      chapterId: activeQuiz.chapterId || '',
      partIdx: activeQuiz.partIdx,
      mode: activeQuiz.checkpointMode || activeQuiz.mode,
      word,
      reading: q.wordReading || '',
      kanji: q.ch || '',
      result: true
    })]);
    renderQuizModal();
  });
  $('#btn-kana-no')?.addEventListener('click', () => {
    q.kanaCheck = 'not_recognized';
    record(settings, 'kanaRecognized', false);
    saveSettings(settings);
    logStudyEvents([makeStudyEvent({
      kind: 'kana_check',
      chapterId: activeQuiz.chapterId || '',
      partIdx: activeQuiz.partIdx,
      mode: activeQuiz.checkpointMode || activeQuiz.mode,
      word,
      reading: q.wordReading || '',
      kanji: q.ch || '',
      result: false
    })]);
    renderQuizModal();
  });
  const dispute = $('#dispute-question');
  if (dispute) dispute.onclick = () => {
    q.disputed = q.assisted = q.answered = true;
    q.assistedTargets = q.targets;
    activeQuiz.queue = activeQuiz.queue.filter(x=>!x.isRetry || x.id!==q.id);
    logStudyEvents([makeStudyEvent({
      kind: 'quiz_dispute',
      chapterId: activeQuiz.chapterId || '',
      partIdx: activeQuiz.partIdx,
      mode: activeQuiz.checkpointMode || activeQuiz.mode,
      word,
      kanji: q.ch || '',
      disputed: true
    })]);
    renderQuizModal();
  };
  if (q.answered && (!kanaStep || q.kanaCheck)) $('#btn-quiz-next').focus({preventScroll:true});
  const reveal = () => {
    if (!q.revealed) {
      q.assisted = !q.isRetry && ((meaning && blockedUntil(settings,'meaning:'+word) > Date.now()) || blockedUntil(settings, word) > Date.now() ||
        (!compound && settings.recentAnswers?.['k:' + q.ch] > Date.now()));
      if (compound && q.targets && !q.isRetry) {
        const recent = settings.recentAnswers || {};
        q.assistedTargets = q.targets.filter(c => recent['w:'+word] > Date.now() || recent['k:'+c] > Date.now());
      }
      // A meaning-only reveal contains no pronunciation. Do not suppress its later reading test.
      if (meaning && q.source === 'part') remember(settings,'meaning:'+word);
      else remember(settings, word, compound ? null : q.ch);
      if (compound) for (const ch of extractKanjiChars(word)) remember(settings,null,ch);
      saveSettings(settings);
      q.revealed = true;
    }
  };
  bindRecall(modal, {
    reveal: () => { reveal(); renderQuizModal(); },
    submit: (result, typed = '') => {
      if (q.answered) return;
      reveal();
      q.answered = true;
      q.typedAnswer = typed;
      q.unknown = result === 'unknown';
      if (typed) {
        const match = checkReading(q, typed, dict);
        result = match !== 'wrong';
        q.alternate = match === 'alternate';
        if (q.alternate) q.assisted = true;
      }
      q.partial = result === 'partial';
      q.isCorrect = result === true;
      const ms = q.shownAt ? Date.now() - q.shownAt : undefined;
      logStudyEvents([makeStudyEvent({
        kind: 'quiz_answer',
        ...quizConditions(activeQuiz),
        quizSource: q.source,
        chapterId: activeQuiz.chapterId || '',
        partIdx: activeQuiz.partIdx,
        mode: activeQuiz.checkpointMode || activeQuiz.mode,
        word,
        reading: q.wordReading || q.transferReading || (meaning ? '' : q.correct),
        kanji: q.ch || '',
        skill: meaning ? 'meaning' : 'reading',
        sourceOrigin: q.sourceOrigin || (q.fromNovel ? 'novel' : 'external'),
        firstExposure: !kanjiStates.has(q.ch),
        isReturn: q.source === 'srs' || Boolean(q.exactRetry) || Boolean(kanjiStates.get(q.ch)?.openReviews?.length),
        isRetry: Boolean(q.isRetry),
        assisted: Boolean(q.assisted),
        result: q.partial ? 'partial' : (q.isCorrect ? true : (q.unknown ? 'unknown' : false)),
        ms
      })]);
      if (!q.isRetry) {
        if (compound) {
          activeQuiz.compoundStats.answered++;
          if (q.isCorrect && !q.assisted) activeQuiz.compoundStats.clean++;
        }
        if (!q.assisted && !q.isCorrect && !q.partial) activeQuiz.queue.push({...q, shownAt:0, answered:false,
          revealed:false, unknown:false, alternate:false, typedAnswer:'', isCorrect:null, isRetry:true});
      }
      renderQuizModal();
    }
  });

  const skipKanjiAs = async (status) => {
    const extra = status === 'known'
      ? { manualKnown: true, srsBox: 4, nextReviewStep: studyStep + 20, nextReviewAt: Date.now() + 14 * 24 * 3600 * 1000 }
      : { manualKnown: false, srsBox: 0, nextReviewStep: null, nextReviewAt: null };
    const saved = await setKanjiState(q.ch, status, extra);
    if (saved) kanjiStates.set(q.ch, saved);
    if (activeQuiz.stats[q.ch]) activeQuiz.stats[q.ch].skippedAs = status;
    // Remove future questions for this kanji in current quiz queue
    for (let i = activeQuiz.queue.length - 1; i > activeQuiz.idx; i--) {
      if (activeQuiz.queue[i].ch === q.ch && activeQuiz.queue[i].source !== 'compound') activeQuiz.queue.splice(i, 1);
    }
    refreshReaderFuriganaAndClasses();
    if (activeQuiz.idx + 1 >= activeQuiz.queue.length) await finishQuiz();
    else {
      activeQuiz.idx++;
      renderQuizModal();
    }
  };

  $('#btn-quiz-know')?.addEventListener('click', () => skipKanjiAs('known'));
  $('#btn-quiz-ignore')?.addEventListener('click', () => skipKanjiAs('ignore'));

  $('#btn-quiz-next')?.addEventListener('click', async () => {
    if (activeQuiz.idx + 1 >= activeQuiz.queue.length) {
      await finishQuiz();
    } else {
      activeQuiz.idx++;
      renderQuizModal();
    }
  });
}

function renderLibrary() {
  // 1. Imported books
  const impSec = $('#imported-books-section');
  const impList = $('#imported-books-list');
  impList.innerHTML = '';
  if (importedBooks.length) {
    impSec.classList.remove('hidden');
    for (const book of importedBooks) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="sec-head" style="margin-bottom:6px;">
          <div>
            <strong>${esc(book.title)}</strong>
            <div class="muted-sm">Глав: ${book.chapters.length}</div>
          </div>
          <button class="outline-btn" data-del-book="${esc(book.id)}" style="padding:5px 10px;font-size:12px;">Удалить</button>
        </div>
        <div class="chapters-grid">
          ${book.chapters.map((c) => `
            <button class="ch-card" data-open-ch="${esc(c.id)}">
              <div class="ch-card-title">${esc(c.title)}</div>
              <div class="ch-card-meta"><span>${c.stats?.uniqueKanji || 0} кандзи</span><span>${c.stats?.idioms || 0} идиом</span></div>
            </button>
          `).join('')}
        </div>
      `;
      impList.appendChild(card);
    }
  } else {
    impSec.classList.add('hidden');
  }

  // 2. Mushoku Tensei Vol 20 arcs
  const container = $('#mt-arcs-container');
  container.innerHTML = '';
  const manifest = dict.manifest;
  if (!manifest) return;

  for (const arc of manifest.arcs) {
    const arcChapters = manifest.chapters.filter((c) => c.arcId === arc.id);
    if (!arcChapters.length) continue;

    const block = document.createElement('div');
    block.className = 'arc-block';
    block.innerHTML = `<div class="arc-title">${esc(arc.label)} <span class="muted-sm">(${esc(arc.jpArc)})</span></div>`;
    const grid = document.createElement('div');
    grid.className = 'chapters-grid';

    for (const c of arcChapters) {
      const prog = scrollMap[c.id]?.progressPct || 0;
      const chPartInfo = partProgressMap[c.id];
      const passedParts = Object.keys(chPartInfo?.completed || {}).length;
      const btn = document.createElement('button');
      btn.className = 'ch-card';
      btn.dataset.openCh = c.id;
      btn.innerHTML = `
        <div class="ch-card-title">${esc(c.title)}</div>
        <div class="ch-card-meta">
          <span>Кандзи: ${c.stats.uniqueKanji}</span>
          ${c.stats.repeatAdvKanji !== undefined ? `<span class="ch-stat-repeat" title="Повторяющиеся с прошлых глав (N3–N1)">↻ ${c.stats.repeatAdvKanji}</span>` : ''}
          ${c.stats.newAdvKanji !== undefined ? `<span class="ch-stat-new" title="Новые кандзи (N3–N1)">+${c.stats.newAdvKanji}</span>` : ''}
          <span>Идиомы: ${c.stats.idioms}</span>
          ${passedParts > 0 ? `<span style="color:var(--daily);">✓ Частей: ${passedParts}</span>` : ''}
          ${prog ? `<span style="color:var(--accent);">Прочитано: ${prog}%</span>` : ''}
        </div>
      `;
      grid.appendChild(btn);
    }
    block.appendChild(grid);
    container.appendChild(block);
  }

  container.querySelectorAll('[data-open-ch]').forEach((b) => {
    b.onclick = () => openChapterById(b.dataset.openCh);
  });
  impList.querySelectorAll('[data-open-ch]').forEach((b) => {
    b.onclick = () => openChapterById(b.dataset.openCh);
  });
  impList.querySelectorAll('[data-del-book]').forEach((b) => {
    b.onclick = async () => {
      await deleteImportedBook(b.dataset.delBook);
      importedBooks = await getImportedBooks();
      renderLibrary();
    };
  });
}

function renderStudyView() {
  const q = $('#dict-search-input').value.trim();
  const resBox = $('#study-results');
  $('#study-filters').classList.toggle('hidden', studyTab !== 'words');

  if (studyTab === 'progress') return renderProgress(resBox);
  if (studyTab === 'search') {
    if (!q) {
      resBox.innerHTML = `<div class="card muted-sm">Введите слово на японском (например, <code>息</code>, <code>決意</code>, <code>しらばっくれる</code>) или по-русски (например, <code>дыхание</code>, <code>доспех</code>).</div>`;
      return;
    }
    const hits = dict.search(q, 35);
    let html = '';
    const lore = dict.glossaryList.filter(g => g.surface.includes(q) ||
      katakanaToHiragana(g.reading || '').includes(katakanaToHiragana(q)) ||
      g.meaning_ru?.toLowerCase().includes(q.toLowerCase())).slice(0,12);
    if (lore.length) html += '<div class="kanji-section-title">Мир романа</div>' + lore.map(g =>
      `<button class="study-item lore-result" data-lore="${esc(g.surface)}">${esc(g.surface)} · ${esc(g.reading)}<br>${esc(g.meaning_ru)}</button>`).join('');
    if (hits.idioms.length) {
      html += `<div class="kanji-section-title">Идиомы (慣用句)</div>`;
      html += hits.idioms.map((idm) => `
        <div class="study-item" style="border-color:var(--idiom);">
          <strong>${esc(idm.expr)}</strong> <span class="muted-sm">(${esc(idm.reading)})</span>
          <div style="margin-top:4px;font-size:14px;">${esc(idm.meaning_ru || idm.meaning_en)}</div>
        </div>
      `).join('');
    }
    if (hits.kanji.length) {
      html += `<div class="kanji-section-title">Кандзи</div>`;
      html += hits.kanji.slice(0, 8).map((k) => `
        <div class="study-item" data-inspect-kanji="${esc(k.ch)}">
          <strong style="font-size:20px;color:var(--accent);">${esc(k.ch)}</strong> — ${esc((k.ru?.length ? k.ru : (k.en || [])).join(', '))}
          <span class="badge" style="margin-left:6px;">${k.j ? `N${k.j}` : 'Вне JLPT'}</span>
        </div>
      `).join('');
    }
    if (hits.words.length) {
      html += `<div class="kanji-section-title">Слова</div>`;
      html += hits.words.map((w) => {
        const surf = w.k?.[0] || w.r;
        const g = w.ru?.length ? w.ru.map(formatRuGloss).join('; ') : buildKanjiMeaningHint(surf);
        return `
          <div class="study-item" data-inspect-word="${esc(w.id)}">
            <div><strong>${esc(surf)}</strong> <span class="muted-sm">${esc(w.k?.length ? w.r : '')}</span>
              ${w.j ? `<span class="badge jlpt-${w.j}">N${w.j}</span>` : ''}
              ${wordLabels(w)}
            </div>
            <div style="margin-top:4px;font-size:14px;">${esc(g || 'Нажмите для разбора кандзи')}</div>
          </div>
        `;
      }).join('');
    }
    resBox.innerHTML = html || `<div class="card muted-sm">Ничего не найдено по запросу «${esc(q)}».</div>`;
    resBox.querySelectorAll('[data-lore]').forEach(el => {
      el.onclick = () => inspectGlossaryOnly(dict.getGlossary(el.dataset.lore), { resetStack: true });
    });
    resBox.querySelectorAll('[data-inspect-word]').forEach((el) => {
      el.onclick = () => {
        const e = dict.getEntry(el.dataset.inspectWord);
        if (e) inspectDictionaryEntry(e, null, { resetStack: true });
      };
    });
    resBox.querySelectorAll('[data-inspect-kanji]').forEach((el) => {
      el.onclick = () => inspectSingleKanji(el.dataset.inspectKanji, { resetStack: true });
    });
    return;
  }

  if (studyTab === 'words') {
    const stF = $('#filter-status').value;
    const regF = $('#filter-register').value;
    let items = [...wordStates.values()].map(displayCard);
    if (stF === 'lookups') items = items.filter(x=>x.fromLookup && x.status === 'learning');
    else if (stF !== 'all') items = items.filter((x) => x.status === stF);
    items.sort((a,b)=>(b.updatedAt || 0)-(a.updatedAt || 0));
    if (regF === 'daily') items = items.filter((x) => x.reg === 'daily' || x.reg === 'colloquial' || x.reg === 'business');
    if (regF === 'literary') items = items.filter((x) => x.reg === 'literary' || x.reg === 'archaic');
    if (q) items = items.filter((x) => (x.surface || '').includes(q) || (x.reading || '').includes(q) || (x.ru || '').toLowerCase().includes(q.toLowerCase()));

    resBox.innerHTML = items.length
      ? items.map((x) => `
        <div class="study-item" data-inspect-word="${esc(x.id)}">
          <strong>${esc(x.surface || x.id)}</strong> <span class="muted-sm">${esc(x.reading || '')}</span>
          <span class="badge">${esc(statusLabel[x.status] || x.status)}</span> ${lookupBadge(x)}
          <div style="margin-top:4px;font-size:14px;">${esc(savedGloss(x))}</div>
          ${x.sentence ? `<div class="study-example" lang="ja">${esc(x.sentence)}</div>` : ''}
          <div class="muted-sm">В просмотренных абзацах · ${Number(settings.seenWords?.['w:'+x.surface] || 0)} раз</div>
          ${Object.entries(x.skills || {}).map(([skill, s]) => `<div class="muted-sm">${skill === 'reading' ? 'Чтение' : skill === 'gap' ? 'В контексте' : 'Смысл'} · ${Number(s.reps)} проверок · ${s.partial || 0} частично · ${Number(s.misses)} ошибок${s.lastMiss ? ' · последняя ' + new Date(s.lastMiss).toLocaleDateString('ru') : ''} · повтор ${new Date(s.due).toLocaleString('ru')}</div>`).join('')}
        </div>
      `).join('')
      : `<div class="card muted-sm">Нет слов по этим условиям. Открой слово в тексте или выбери «Учу» в словаре.</div>`;
    resBox.querySelectorAll('[data-inspect-word]').forEach((el) => {
      el.onclick = () => {
        const saved = displayCard(wordStates.get(el.dataset.inspectWord));
        const e = dict.getEntry(el.dataset.inspectWord);
        if (e && !saved?.fromLookup && !saved?.reviewed && !saved?.customSense) inspectDictionaryEntry(e, null, { resetStack: true });
        else if (saved) inspectDictionaryEntry({ id: saved.id, k: [saved.surface], r: saved.reading,
          ru: [saved.ru || ''], reg: saved.reg }, dict.getGlossary(saved.surface), { resetStack: true });
      };
    });
    return;
  }

  if (studyTab === 'kanji') {
    const items = [...kanjiStates.values()];
    resBox.innerHTML = items.length
      ? items.map((ks) => {
        const k = dict.getKanji(ks.ch);
        return `
          <div class="study-item" data-inspect-kanji="${esc(ks.ch)}">
            <strong style="font-size:22px;color:var(--accent);">${esc(ks.ch)}</strong>
            <span class="badge">${ks.pending ? 'В очереди' : esc(statusLabel[ks.status] || ks.status)}</span>
            ${k?.j ? `<span class="badge jlpt-${k.j}">N${k.j}</span>` : ''}
            <span style="margin-left:8px;">${esc((k?.ru || k?.en || []).join(', '))}</span>
            ${ks.meaningStats ? `<div class="muted-sm">Смысл · ${ks.meaningStats.hits}/${ks.meaningStats.reps}</div>` : ''}
            ${Object.entries(ks.readings || {}).map(([r,s]) => `<div class="muted-sm">${esc(r)} · серия ${Number(s.streak)} · в других словах верно ${s.transferHits || 0}</div>`).join('')}
          </div>
        `;
      }).join('')
      : `<div class="card muted-sm">Пока нет сохранённых кандзи. Нажимайте «+ Учить» внутри карточки кандзи.</div>`;
    resBox.querySelectorAll('[data-inspect-kanji]').forEach((el) => {
      el.onclick = () => inspectSingleKanji(el.dataset.inspectKanji, { resetStack: true });
    });
    return;
  }

  if (studyTab === 'idioms') {
    const qLow = q.toLowerCase();
    const list = dict.idiomsDb.filter((idm) => (!q || idm.expr.includes(q) || (idm.reading || '').includes(q) || (idm.meaning_ru || idm.meaning_en || '').toLowerCase().includes(qLow))).slice(0, 80);
    resBox.innerHTML = list.map((idm) => `
      <div class="study-item">
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <strong>${esc(idm.expr)}</strong>
          <span class="badge">${esc(idm.jlpt || 'N2')}</span>
        </div>
        <div class="muted-sm">${esc(idm.reading || '')}</div>
        ${idm.literal_ru ? `<div class="muted-sm" style="margin-top:4px;">Досл.: ${esc(idm.literal_ru)}</div>` : ''}
        <div style="margin-top:4px;font-size:14.5px;">${esc(idm.meaning_ru || idm.meaning_en)}</div>
      </div>
    `).join('');
    return;
  }

  if (studyTab === 'cards') {
    const srsDeck = buildSrsReviewDeck({ dict, kanjiStates, limit: 0, studyStep, settings:practiceSettings() });
    const learningKanjiCount = [...kanjiStates.values()].filter((k) => k.status === 'learning').length;
    const dueKanjiCount = srsDeck.totalDue;
    const waiting = [...kanjiStates.values()].filter(k => k.status === 'learning' && k.pending).length;

    const srsCardHtml = `
      <div class="card" style="margin-bottom:14px;border-color:${dueKanjiCount ? 'var(--accent)' : 'var(--border)'};">
        <div class="sec-head" style="margin-bottom:6px;">
          <h3>Кандзи · чтения и смысл слов</h3>
          <span class="badge ${dueKanjiCount ? 'jlpt-2' : ''}">${dueKanjiCount} в очереди</span>
        </div>
        <p class="muted-sm">На повторение ${Math.max(0,dueKanjiCount - waiting)} · Отложено из текста ${waiting} · Всего учу ${learningKanjiCount}.</p>
        <div class="btn-row">
          <button type="button" id="btn-study-srs-quiz" class="${dueKanjiCount ? 'primary-btn' : 'outline-btn'}" ${dueKanjiCount ? '' : 'disabled'}>
            ${getDraft('srs') ? 'Продолжить тест' : 'Тренировать кандзи'} · ${sessionSize(settings) ? 'до ' + sessionSize(settings) + ' вопросов' : 'полный тест'}
          </button>
        </div>
      </div>
    `;

    resBox.innerHTML = srsCardHtml + '<div id="word-recall"></div>';
    $('#btn-study-srs-quiz').onclick = openSrsQuiz;
    renderFlash();
  }
}

function renderFlash() {
  const root = $('#word-recall');
  if (!root) return;
  const now = Date.now();
  const eligible = [...wordStates.values()].map(card=>studyCard(card,dict)).filter(Boolean);
  const paused = [...wordStates.values()].filter(c=>c.status==='learning').length - eligible.filter(c=>c.status==='learning').length;
  const queue = gapMode ? eligible.filter(c => c.status !== 'ignore' && gapFor(c))
    .map(card => ({card, skill:'gap', due:Math.max(card.skills?.gap?.due || 0, blockedUntil(settings,card.surface))}))
    .sort((a,b) => a.due-b.due) : wordQueue(eligible,settings);
  const due = queue.filter(t => t.due <= now);
  const priority = new Set(settings.preparedIds || []);
  due.sort((a,b) => Number(priority.has(b.card.id))-Number(priority.has(a.card.id)));
  if (!flashTask?.revealed) flashTask = due[0] ? {...due[0]} : null;
  const task = flashTask;
  root.innerHTML = `<div class="sec-head"><h3>${gapMode ? 'Пропуски' : 'Слова'} · ${due.length}</h3>
    <button id="toggle-gap" class="outline-btn">${gapMode ? 'К словам' : 'Пропуски в тексте'}</button></div>`;
  if (paused) root.insertAdjacentHTML('beforeend', '<div class="muted-sm">Вне автоповтора · '+paused+'. Карточки сохранены в «Мои слова». Нет подтверждения для этой формы и чтения.</div>');
  $('#toggle-gap').onclick = () => { gapMode = !gapMode; flashTask = null; renderFlash(); };
  if (!task) {
    const nextAt = queue.length ? new Date(Math.min(...queue.map(t => t.due))).toLocaleString('ru') : '';
    root.insertAdjacentHTML('beforeend', `<div class="card">${nextAt ? 'Следующая проверка · ' + nextAt :
      gapMode ? 'Нужны знакомые слова с сохранённым примером. Отметь «Знаю» или дважды вспомни чтение и значение.' :
      'Выбери «Учу» в разборе слова с чтением или переводом.'}
      <button class="outline-btn" id="refresh-words">Обновить</button></div>`);
    $('#refresh-words').onclick = renderFlash;
    return;
  }
  const {card, skill} = task;
  const gap = skill === 'gap';
  const meaning = skill === 'meaning';
  const prompt = gap ? gapFor(card) : card.surface;
  const cue = skill === 'reading' ? readingCue(card,dict) : '';
  const answer = (gap ? card.original || card.surface : card.surface) +
    (card.reading && (!gap || !card.original || card.original === card.surface) ? '【'+card.reading+'】' : '');
  root.insertAdjacentHTML('beforeend', `<div class="card recall-stack">
    <div class="muted-sm">${gap ? 'Восстанови пропуск · ' + esc(card.ru) : meaning ? 'Вспомни значение' : 'Введи чтение'}</div>
    <div class="${gap ? 'study-example' : 'fc-word'}" lang="ja">${esc(prompt)}</div>
    ${meaning && !task.revealed && card.sentence ? '<div class="study-example" lang="ja">'+esc(card.sentence)+'</div>' : ''}
    ${cue && !task.revealed ? `<div class="muted-sm">${esc(cue)}</div>` : ''}
    ${task.revealed ? `<div aria-live="polite"><strong>${esc(answer)}</strong> · ${esc(card.ru || '')}
      ${card.reading && settings.enableAudioAfterAttempt !== false && canSpeakJa() ? `<div><button type="button" class="outline-btn audio-btn" id="btn-flash-audio">🔊 Прослушать</button></div>` : ''}
      ${card.sentence ? `<div class="study-example" lang="ja">${esc(card.sentence)}</div>` : ''}
      ${task.typed ? `<p>Твой ответ · ${esc(task.typed)}</p>` : ''}
      ${task.saved ? `<p>${task.feedback}</p><button class="primary-btn" id="next-word">Далее →</button>` :
        (gap ? '<p>Если подходит другое слово, оцени свой вариант.</p>' : '') + selfGrades()}</div>` : recallControls(meaning,gap)}
    </div>`);
  if (task.revealed && card.reading) {
    $('#btn-flash-audio')?.addEventListener('click', () => {
      speakVerifiedKana(card.reading, { mode: 'word_recall', word: card.surface });
    });
  }
  if (task.saved) {
    $('#next-word').onclick = () => {flashTask = null; renderFlash();};
    return;
  }
  const reveal = () => {
    if (!task.revealed) {
      task.assisted = blockedUntil(settings,card.surface) > Date.now();
      remember(settings,card.surface);
      for (const ch of extractKanjiChars(card.surface)) remember(settings,null,ch);
      task.revealed = true;
      saveSettings(settings);
    }
  };
  bindRecall(root,{
    reveal: () => { reveal(); renderFlash(); },
    submit: async (result, typed) => {
      if (task.saving) return;
      reveal();
      if (typed) {
        task.typed = typed;
        if (gap) {
          const target = card.original || card.surface;
          result = typed === normalizeHiraganaAnswer(target) ||
            (target === card.surface && typed === normalizeHiraganaAnswer(card.reading));
        } else {
          const match = checkReading({word:card.surface, correct:card.reading}, typed, dict);
          result = match !== 'wrong';
          task.alternate = match === 'alternate';
        }
        if (gap && !result) { renderFlash(); return; }
      }
      task.saving = true;
      root.querySelectorAll('button').forEach(b => b.disabled = true);
      const old = wordStates.get(card.id);
      if (settings.preparedIds) settings.preparedIds = settings.preparedIds.filter(id => id !== card.id);
      if (!old) { flashTask = null; renderFlash(); return; }
      if (task.alternate) {
        // The reveal already set a cooldown. Leave both the streak and the due date intact.
        task.saved = true;
        task.feedback = 'Допустимое чтение этого написания. На карточке другое чтение. Без штрафа и без изменения серии.';
        await saveSettings(settings);
        if (flashTask === task) renderFlash();
        return;
      }
      const next = gradeWord(old,skill,result);
      if (gap) next.status = old.status;
      if (!task.assisted) wordStates.set(card.id, await setWordState(card.id,next.status,next));
      record(settings,task.assisted ? 'assisted' : skill,result);
      await saveSettings(settings);
      await logStudyEvents([makeStudyEvent({
        kind: 'word_recall',
        chapterId: card.chapterId || '',
        mode: gap ? 'gap' : 'srs_words',
        word: card.surface,
        reading: card.reading || '',
        skill,
        isReturn: (old.skills?.[skill]?.reps || 0) > 0,
        assisted: Boolean(task.assisted),
        result: result === 'partial' ? 'partial' : Boolean(result)
      })]);
      task.saved = true;
      task.feedback = task.assisted ? 'С подсказкой · без оценки' :
        (result === true ? 'Верно' : result === 'partial' ? 'Частично' : 'Повторим') +
        ' · следующая проверка ' + new Date(next.skills[skill].due).toLocaleString('ru');
      refreshReaderFuriganaAndClasses();
      if (flashTask === task) renderFlash();
    }
  });
}

function switchView(name) {
  const main = $('.main-area');
  if (main) main.dataset.view = name;
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.nav === name));
  if (window.innerWidth < 1024 || (name !== 'reader' && name !== 'study')) {
    closeInspectorSheet();
  }
  if (name === 'library') renderLibrary();
  if (name === 'study') renderStudyView();
  if (name !== 'reader') $('#quick-style-pop')?.classList.add('hidden');
}

let paragraphObserver;
function watchReading(container,chapter) {
  paragraphObserver?.disconnect();
  if (!window.IntersectionObserver) return;
  const timers = new WeakMap();
  paragraphObserver = new IntersectionObserver(entries => {
    for (const {target,isIntersecting} of entries) {
      clearTimeout(timers.get(target));
      if (!isIntersecting) continue;
      timers.set(target,setTimeout(() => {
        if (!target.isConnected || document.hidden || activeQuiz || activeSceneProbe ||
          !$('#view-reader').classList.contains('active') || currentChapter !== chapter) return;
        const d = new Date();
        const day = [d.getFullYear(),d.getMonth()+1,d.getDate()].join('-');
        if (settings.viewed?.day !== day) settings.viewed = {day,paragraphs:{},chars:0};
        const viewed = settings.viewed;
        const index = Number(target.dataset.pIdx);
        const id = chapter.id + ':' + index;
        const history = settings.readParagraphs ||= {};
        (history[chapter.id] ||= {})[index] = true;
        if (viewed.paragraphs[id]) return;
        viewed.paragraphs[id] = true;
        const counts = settings.seenWords ||= {};
        for (const tok of chapter.paragraphs[index].t) {
          viewed.chars += [...tok.s.trim()].length;
          if (!hasKanji(tok.s)) continue;
          const key = 'w:' + (tok.b || tok.s);
          counts[key] = (counts[key] || 0) + 1;
        }
        saveSettings(settings);
      },1500));
    }
  },{root:$('#reader-scroll')});
  container.querySelectorAll('.reader-para').forEach(p=>paragraphObserver.observe(p));
}

function coverageText(plan) {
  return plan.total ? `Знакомые слова с кандзи · <strong>${plan.before}%</strong> (${plan.mastered} из ${plan.total} вхождений).
    После освоения подборки · ${plan.after}%.<p class="muted-sm">Оценка по отметке «Знаю» или двум успешным ответам по обоим навыкам. Учитываются словарные слова с проверяемым чтением, без глоссария и скрытых слов.</p>` :
    'Нет подходящих слов для оценки.';
}

async function showPlan() {
  const panel = $('#preparation');
  if (!panel.hidden) {panel.hidden = true; return;}
  panel.hidden = false;
  panel.textContent = 'Собираю трудности из прочитанного…';
  const chapter = currentChapter;
  const list = dict.manifest.chapters;
  const i = list.findIndex(c => c.id === chapter.id);
  const next = i >= 0 ? list[i+1] : null;
  const obstacles = extractReadObstacles(settings, kanjiStates, wordStates, { limit: 3 });
  const obstaclesHtml = `
    <div class="card">
      <h3>Трудности из уже прочитанного</h3>
      ${obstacles.length ? obstacles.map((ob, idx) => `
        <div class="obstacle-row">
          <div>
            <strong>${esc(ob.surface)}</strong>${ob.reading ? ` <span class="muted-sm">【${esc(ob.reading)}】</span>` : ''}
            <div class="muted-sm">${esc(ob.reason)}</div>
          </div>
          <button type="button" class="outline-btn" data-open-obstacle="${idx}">Разобрать</button>
        </div>
      `).join('') : '<p class="muted-sm">Повторяющихся промахов и подглядываний пока не накопилось.</p>'}
    </div>`;
  try {
    const target = next ? await fetch(`./data/chapters/${next.id}.json`).then(r => r.json()) : chapter;
    if (currentChapter !== chapter || panel.hidden) return;
    const plan = chapterPlan(target,dict,wordStates,getWordKey);
    const chars = new Set(plan.top.flatMap(x => extractKanjiChars(x.surface)));
    const fresh = [...chars].filter(c => kanjiStates.get(c)?.status !== 'known').length;
    panel.innerHTML = `${obstaclesHtml}<div class="card">
      <details class="prep-next-details">
        <summary>${next ? `Заглянуть в следующую главу: «${esc(next.title)}»` : `Частые слова текущей главы: «${esc(target.title)}»`}</summary>
        <div style="margin-top:8px;">
          ${coverageText(plan)}
          <p>К изучению · ${plan.unknown} слов, из них повторяются ${plan.repeated}. В подборке ${fresh} кандзи без отметки «Знаю».</p>
          ${plan.top.length ? `<details><summary>Частые слова · ${plan.top.length}</summary>${plan.top.map(x =>
            `<div class="recall-row"><span>${esc(x.surface)}</span> <strong>×${x.count}</strong></div>`).join('')}</details>
            <p><button id="learn-top" class="primary-btn">Учить подборку · ${plan.top.length}</button></p>
            <span class="muted-sm">Сохранённые интервалы останутся в силе.</span>` : ''}
        </div>
      </details></div>`;
    panel.querySelectorAll('[data-open-obstacle]').forEach((btn) => {
      btn.onclick = () => {
        const ob = obstacles[Number(btn.dataset.openObstacle)];
        if (!ob) return;
        const entry = (ob.wordId && dict.getEntry(ob.wordId)) || dict.lookupSurface(ob.surface, ob.reading);
        if (entry) inspectDictionaryEntry(entry, dict.getGlossary(ob.surface), { resetStack: true });
        else if (ob.kanji) inspectSingleKanji(ob.kanji, { resetStack: true });
        else {
          $('#dict-search-input').value = ob.surface;
          switchView('study');
          $('[data-study-tab="search"]')?.click();
        }
      };
    });
    const learn = $('#learn-top');
    if (learn) learn.onclick = async () => {
      learn.disabled = true;
      for (const {id,surface,reading,ru} of plan.top) {
        if (wordStates.has(id)) continue;
        wordStates.set(id,await setWordState(id,'learning',{surface,reading,ru,chapterId:target.id}));
      }
      refreshReaderFuriganaAndClasses();
      gapMode = false;
      flashTask = null;
      settings.preparedIds = plan.top.map(x=>x.id);
      await saveSettings(settings);
      switchView('study');
      $('[data-study-tab="cards"]').click();
      learn.disabled = false;
    };
  } catch { panel.textContent = 'Не удалось открыть главу. Проверь подключение или загрузи книгу для офлайна.'; }
}

function getSceneProbeInlineGloss(tok, para, tIdx) {
  let entry = tok.d ? dict.getEntry(tok.d) : null;
  const gl = tok.g ? dict.getGlossary(tok.g) : null;
  if (!entry && !gl) {
    entry = dict.lookupSurface(tok.s, tok.r) || dict.lookupSurface(tok.b || tok.s, '') || null;
  }
  const ctx = entry ? analyzeWordContext({ tok, entry, para, tIdx, glossary: gl }) : null;
  const mean = tok.reviewSense || gl?.meaning_ru || selectedSense(ctx,entry)
    || '';
  const preview = !mean && readingPreview(ctx,entry,tok,para,tIdx);
  return {
    surface: tok.s,
    reading: tok.uncertain ? '' : tok.r || (!tok.b && entry?.r) || '',
    meaning: mean || (preview ? preview.label+' · '+preview.lines.join(' / ') : 'Нет надёжного перевода')
  };
}

function renderRubyTokenHtml(tok) {
  if (!tok.r) return esc(tok.s);
  const segs = buildRubySegments(tok.s, tok.r, dict.kanjiMap);
  return segs.map((seg) => seg.rt ? `<ruby>${esc(seg.text)}<rt>${esc(seg.rt)}</rt></ruby>` : esc(seg.text)).join('');
}

function openSceneProbe() {
  if (!currentChapter) return;
  const part = currentChapterParts[currentPartIdx];
  const anchor = Math.max(part?.start ?? 0, (scrollMap[currentChapter.id]?.paraIdx ?? 0) + 1);
  const history = sceneProbeHistory(settings,currentChapter.id);
  const used = new Set([...history, ...(practiceSettings().readScope.get(currentChapter.id) || [])]);
  let picked = pickNextSceneProbeParagraph(currentChapter, anchor, used);
  let repeat = false;
  if (!picked && confirm('Новых подходящих абзацев впереди нет. Повторить абзац этой главы без зачёта в статистику?')) {
    repeat = true;
    used.clear();
    picked = pickNextSceneProbeParagraph(currentChapter, 0, used);
    if (!picked) alert('В этой главе нет подходящего абзаца с кандзи.');
  }
  if (!picked) return;
  activeQuiz = null;
  activeSceneProbe = {
    chapterId: currentChapter.id,
    chapterTitle: currentChapter.title,
    pIdx: picked.pIdx,
    para: picked.para,
    phase: 'read',
    marks: new Set(),
    selectedTok: null,
    score: null,
    causes: new Set(),
    repeat, usedParaIndices: used.add(picked.pIdx)
  };
  renderSceneProbeModal();
}

function renderSceneProbeModal() {
  const modal = $('#quiz-modal');
  if (!modal || !activeSceneProbe) return;
  modal.classList.remove('hidden');
  modal.onkeydown = null;

  const probe = activeSceneProbe;
  const isReview = probe.phase === 'review';
  const toks = probe.para?.t || [];
  const paraHtml = toks.map((tok, idx) => {
    if (tok.p) return esc(tok.s);
    const markedCls = probe.marks.has(idx) ? ' marked' : '';
    const inner = isReview ? renderRubyTokenHtml(tok) : esc(tok.s);
    return `<span class="scene-probe-tok${markedCls}" data-probe-tok="${idx}" role="button" tabindex="0">${inner}</span>`;
  }).join('');

  const causeOptions = ['Чтение кандзи', 'Незнакомое слово', 'Грамматика / связи', 'Всё ясно'];
  const scoreOptions = [
    { val: 0, label: '0 · Не понял' },
    { val: 1, label: '1 · Основное' },
    { val: 2, label: '2 · С деталью' }
  ];

  modal.innerHTML = `
    <div class="quiz-shell">
      <div class="quiz-top">
        <div class="quiz-top-meta">
          <div class="quiz-title">${probe.repeat ? 'Повтор абзаца' : 'Проба нового абзаца'} · ¶${probe.pIdx + 1}</div>
          <div class="muted-sm">${isReview ? 'Разбор с фуриганой · нажми на слово для подсказки' : 'Чистый текст без фуриганы · отметь трудные слова'}</div>
        </div>
        <button type="button" class="sheet-close-btn" id="btn-quiz-close" aria-label="Закрыть">✕</button>
      </div>
      <div class="quiz-body">
        <div class="scene-probe-text" lang="ja">${paraHtml}</div>
        ${isReview && probe.selectedTok ? `
          <div class="scene-probe-gloss">
            <div><strong>${esc(probe.selectedTok.surface)}</strong>${probe.selectedTok.reading ? ` 【${esc(probe.selectedTok.reading)}】` : ''} — ${esc(probe.selectedTok.meaning)}</div>
            ${probe.selectedTok.reading && settings.enableAudioAfterAttempt !== false && canSpeakJa() ? `<button type="button" class="outline-btn audio-btn" id="btn-probe-audio">🔊 Прослушать</button>` : ''}
          </div>
        ` : (isReview ? `<p class="muted-sm" style="margin-top:10px;">Нажми на любое слово в абзаце, чтобы быстро посмотреть чтение и перевод.</p>` : `<p class="muted-sm" style="margin-top:10px;">Прочитай в голове без подсказок. Если встретилось трудное слово — тапни по нему, затем открой разбор.${probe.marks.size ? ` Отмечено слов: ${probe.marks.size}.` : ''}</p>`)}
        ${isReview ? `
          <div class="kanji-section-title" style="margin-top:14px;">Как понял абзац с первой попытки?</div>
          <div class="probe-score-row">
            ${scoreOptions.map((o) => `<button type="button" class="probe-chip-btn ${probe.score === o.val ? 'active' : ''}" data-probe-score="${o.val}">${o.label}</button>`).join('')}
          </div>
          <div class="kanji-section-title" style="margin-top:12px;">Что помешало (по желанию)</div>
          <div class="probe-cause-row">
            ${causeOptions.map((c) => `<button type="button" class="probe-chip-btn ${probe.causes.has(c) ? 'active' : ''}" data-probe-cause="${esc(c)}">${esc(c)}</button>`).join('')}
          </div>
        ` : `
          <div class="btn-row" style="margin-top:12px;">
            <button type="button" class="outline-btn" id="btn-probe-another">Другой абзац →</button>
          </div>
        `}
      </div>
      <div class="quiz-footer">
        ${isReview
          ? `<button type="button" class="primary-btn" id="btn-save-scene-probe" ${probe.score === null ? 'disabled' : ''}>${probe.repeat ? 'Завершить повтор' : 'Сохранить пробу'}</button>`
          : `<button type="button" class="primary-btn" id="btn-reveal-scene-probe">Раскрыть чтение и разбор</button>`}
      </div>
    </div>
  `;

  $('#btn-quiz-close').onclick = closeQuizModal;
  $('#btn-probe-audio')?.addEventListener('click', () => {
    if (probe.selectedTok?.reading) {
      speakVerifiedKana(probe.selectedTok.reading, { mode: 'scene_probe', word: probe.selectedTok.surface });
    }
  });
  modal.querySelectorAll('[data-probe-tok]').forEach((el) => {
    el.onclick = () => {
      const tIdx = Number(el.dataset.probeTok);
      const tok = toks[tIdx];
      if (!tok) return;
      if (!isReview) {
        if (probe.marks.has(tIdx)) probe.marks.delete(tIdx);
        else probe.marks.add(tIdx);
        renderSceneProbeModal();
      } else {
        probe.selectedTok = getSceneProbeInlineGloss(tok, probe.para, tIdx);
        renderSceneProbeModal();
      }
    };
  });
  $('#btn-probe-another')?.addEventListener('click', () => {
    if (!currentChapter) return;
    const next = pickNextSceneProbeParagraph(currentChapter, probe.pIdx + 1, probe.usedParaIndices);
    if (!next) {
      alert('Дальше нет подходящих абзацев. Можно закончить текущую пробу.');
      return;
    }
    probe.pIdx = next.pIdx;
    probe.para = next.para;
    probe.marks = new Set();
    probe.selectedTok = null;
    probe.usedParaIndices.add(next.pIdx);
    renderSceneProbeModal();
  });
  $('#btn-reveal-scene-probe')?.addEventListener('click', () => {
    probe.phase = 'review';
    for (const tok of probe.para.t) if (tok.r && hasKanji(tok.s)) rememberExposure(tok);
    saveSettings(settings);
    probe.selectedTok = null;
    renderSceneProbeModal();
  });
  modal.querySelectorAll('[data-probe-score]').forEach((btn) => {
    btn.onclick = () => {
      probe.score = Number(btn.dataset.probeScore);
      renderSceneProbeModal();
    };
  });
  modal.querySelectorAll('[data-probe-cause]').forEach((btn) => {
    btn.onclick = () => {
      const c = btn.dataset.probeCause;
      if (probe.causes.has(c)) probe.causes.delete(c);
      else probe.causes.add(c);
      renderSceneProbeModal();
    };
  });
  $('#btn-save-scene-probe')?.addEventListener('click', async () => {
    if (probe.score === null || probe.saving) return;
    probe.saving = true;
    if (probe.repeat) { closeQuizModal(); return; }
    const history = sceneProbeHistory(settings,probe.chapterId);
    history.add(probe.pIdx);
    (settings.probedParagraphs ||= {})[probe.chapterId] = [...history];
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join('-');
    for (const tIdx of probe.marks) {
      const tok = toks[tIdx];
      if (!tok || tok.p || !hasKanji(tok.s) || !tok.r) continue;
      const entry = tok.d ? dict.getEntry(tok.d) : null;
      const surface = tok.b || tok.s;
      const hints = settings.hints ||= {};
      const key = hintKey(tok, entry);
      const prev = hints[key];
      hints[key] = { surface, form:tok.s, count: (prev?.count || 0) + 1, last: now.getTime() };
    }
    const list = settings.sceneProbes ||= [];
    list.push({
      day,
      ts: now.getTime(),
      chapterId: probe.chapterId,
      pIdx: probe.pIdx,
      score: probe.score,
      causes: [...probe.causes],
      markedCount: probe.marks.size
    });
    if (list.length > 100) list.splice(0, list.length - 100);
    record(settings, 'sceneProbe', probe.score >= 2 ? true : (probe.score === 1 ? 'partial' : false), now);
    await saveSettings(settings);
    await logStudyEvents([makeStudyEvent({
      kind: 'scene_probe',
      chapterId: probe.chapterId,
      partIdx: currentPartIdx,
      mode: 'scene_probe',
      score: probe.score,
      causes: [...probe.causes],
      result: probe.score >= 2 ? true : (probe.score === 1 ? 'partial' : false)
    }, now.getTime())]);
    closeQuizModal();
    syncSceneProbeButton();
    if ($('#view-study')?.classList.contains('active') && studyTab === 'progress') renderStudyView();
  });
}

function syncSceneProbeButton() {
  const btn = $('#btn-scene-probe');
  if (!btn) return;
  const doneToday = summarizeSceneProbes(settings?.sceneProbes || []).todayDone > 0;
  btn.textContent = doneToday ? 'Проба абзаца ✓' : 'Проба абзаца';
}

function renderProgress(root) {
  const history = settings.recallHistory || {};
  const labels = {reading:'Чтения слов', meaning:'Значения слов', kanjiReading:'Кандзи в тексте',
    transfer:'Кандзи в других словах', kanjiMeaning:'Смысл слов с кандзи', kanaRecognized:'Узнал по кане', gap:'Пропуски'};
  const now = new Date();
  const today = [now.getFullYear(),now.getMonth()+1,now.getDate()].join('-');
  const report = days => {
    const sum = {};
    for (const day of days) for (const [key,s] of Object.entries(history[day] || {})) {
      const row = sum[key] ||= {hits:0,total:0,partial:0};
      for (const k in row) row[k] += s[k] || 0;
    }
    return Object.entries(labels).map(([key,label]) => {
      const s = sum[key];
      return `<div class="recall-row"><span>${label}</span><strong>${s?.total ? Math.round(100*s.hits/s.total)+'% · '+s.hits+'/'+s.total : '—'}</strong></div>`;
    }).join('') + `<p class="muted-sm">Подсмотрено · ${sum.hints?.total || 0}　С подсказкой · ${sum.assisted?.total || 0}　Частично · ${Object.values(sum).reduce((n,r)=> n+r.partial,0)}　🔊 · ${sum.audioPlays?.total || 0}</p>`;
  };
  const hints = Object.values(settings.hints || {}).sort((a,b)=>b.count-a.count).slice(0,8);
  const probeSum = summarizeSceneProbes(settings.sceneProbes || [], now);
  const indep = summarizeIndependentReading(studyLog, kanjiStates, { windowDays: 7, now: now.getTime() });
  const chapters = Object.entries(partProgressMap).flatMap(([id,c]) => Object.entries(c.completed || {})
    .map(([idx,x]) => ({id,idx, ...x}))).sort((a,b) => a.passedAt-b.passedAt);
  const old = chapters.find(x => Date.now()-x.passedAt >= 604800000 &&
    Date.now()-(settings.reread?.[x.id+'-'+x.idx] || 0) >= 604800000);
  root.innerHTML = `<div class="card"><h3>Сегодня · первая попытка</h3>
    <p class="muted-sm">Учтены завершённые тесты и оценки слов. Повторы и ответы с недавней подсказкой исключены.</p>
    <p>Знаков в просмотренных абзацах · ${settings.viewed?.day === today ? settings.viewed.chars : 0}</p>
    ${report([today])}<details><summary>Последние ${Object.keys(history).length} дней занятий</summary>${report(Object.keys(history))}</details></div>
    <div class="card"><h3>Самостоятельное чтение трудных слов (7 дней)</h3>
    ${indep.totalDifficult ? `<p>Из <strong>${indep.totalDifficult}</strong> трудных слов/знаков: <strong>${indep.independentHits}</strong> прочитано без помощи · <strong>${indep.withHelp}</strong> с подсказкой · <strong>${indep.stillOpen}</strong> на повторе · <strong>${indep.pendingReturn}</strong> ждут проверки.</p>` : '<p class="muted-sm">Здесь появится отчёт по возврату трудных слов без подсказок.</p>'}
    <p class="muted-sm">Ответов в тестах без помощи · ${indep.indepQuizHits}/${indep.indepQuizTotal}${indep.avgResponseMs ? ` · средн. время ${(indep.avgResponseMs / 1000).toFixed(1)} с` : ''} · записей в журнале · ${indep.totalEvents}</p>
    <div class="analytics-actions"><button type="button" class="outline-btn" id="btn-progress-export-analytics">⬇ Экспорт аналитики JSON</button></div></div>
    <div class="card"><h3>Пробы новых абзацев</h3>
    ${probeSum.count ? `<p>Проб · <strong>${probeSum.count}</strong> (сегодня · ${probeSum.todayDone}). Средняя оценка · <strong>${probeSum.avgScore}</strong> / 2.${probeSum.topCause ? ` Частая причина · ${esc(probeSum.topCause)}.` : ''}</p>` : '<p class="muted-sm">Проверь понимание чистого нового абзаца через кнопку «Проба абзаца» в читалке.</p>'}</div>
    ${currentChapter ? `<div class="card"><h3>Текущая глава</h3>${coverageText(chapterPlan(currentChapter,dict,wordStates,getWordKey))}
    <p>Пройдено частей · ${Object.keys(partProgressMap[currentChapter.id]?.completed || {}).length}</p></div>` : ''}
    <div class="card"><h3>Часто открываешь без фуриганы</h3>
    ${hints.map(h => `<span class="stat-chip">${esc(h.surface)} ×${h.count}</span>`).join(' ') || 'Пока нет обращений.'}</div>
    <div class="card"><h3>Контрольное перечитывание</h3>
    ${old ? `<button class="primary-btn" id="reread">Перечитать · ${esc(old.id)} · часть ${+old.idx+1}</button>` :
      'Здесь появятся фрагменты, пройденные неделю назад.'}</div>`;
  $('#btn-progress-export-analytics')?.addEventListener('click', downloadAnalyticsJson);
  if (old) $('#reread').onclick = async () => {
    const prev = settings.supportMode;
    settings.supportMode = 'control';
    try {
      settings.readingMode = 'parts';
      await openChapterById(old.id,+old.idx);
      (settings.reread ||= {})[old.id+'-'+old.idx] = Date.now();
      saveSettings(settings);
      applyThemeAndTypography();
    } catch {settings.supportMode = prev; alert('Не удалось загрузить главу.');}
  };
}

function hintKey(tok,entry) {
  return getWordKey(tok,entry) + ':' + (tok.b ? entry?.r : tok.r);
}

function rememberExposure(tok) {
  noteOpened(settings,[tok.s,tok.b]);
  remember(settings,tok.b || tok.s);
  if (tok.b) remember(settings,tok.s);
  for (const ch of extractKanjiChars(tok.s)) remember(settings,null,ch);
}

function saveReaderLookup(pIdx,tIdx,readingOnly=false) {
  if (settings.autoSaveLookups === false || settings.supportMode === 'control') return null;
  const para = currentChapter?.paragraphs[pIdx];
  const tok = para?.t[tIdx];
  if (!tok) return null;
  const entry = tok.d ? dict.getEntry(tok.d) : null;
  const id = getWordKey(tok,entry);
  const previous = wordStates.get(id);
  const baseCard=wordStates.get(baseWordKey(tok,entry));
  if (!previous && ['known','ignore'].includes(baseCard?.status)) return null;
  const canAnchor=tok.reviewSense && !previous?.sentence && !previous?.customSense && !readingOnly;
  if (previous && !canAnchor && (!previous.readingOnly || readingOnly || previous.status !== 'learning')) return previous;
  const candidate = lookupWordCard({id,tok,entry,glossary:dict.getGlossary(tok.g || tok.s),
    chapterId:currentChapter.id,pIdx,para,tIdx,readingOnly},dict);
  const next = mergeLookupWord(previous,candidate);
  if (!next || next === previous) return previous;
  // Render the inspector immediately, then reconcile the write without undoing a later tap.
  wordStates.set(id,next);
  saveLookupWord(candidate,mergeLookupWord).then(saved=>{
    if (wordStates.get(id) === next) wordStates.set(id,saved);
  }).catch(err=>{
    console.error('Не удалось сохранить слово',err);
    if (wordStates.get(id) !== next) return;
    if (previous) wordStates.set(id,previous);
    else wordStates.delete(id);
    alert('Не удалось сохранить «' + tok.s + '» в «Мои слова».');
  });
  return next;
}

// A bare character is not a word. Bind it only to an unambiguous form in this part.
function savePartKanjiLookup(ch) {
  const part = currentChapterParts[currentPartIdx];
  if (!part || settings.autoSaveLookups === false) return;
  const forms = new Map();
  for (let p=part.start; p<part.end; p++) {
    currentChapter.paragraphs[p].t.forEach((tok,t)=>{
      if (!tok.p && tok.s.includes(ch) && tok.r && !tok.uncertain)
        forms.set(tok.s+'|'+tok.r,[p,t]);
    });
  }
  if (forms.size === 1) {
    const [p,t] = forms.values().next().value;
    const saved = saveReaderLookup(p,t);
    if (saved?.fromLookup && saved.status === 'learning') {
      rememberExposure(currentChapter.paragraphs[p].t[t]);
      return saved;
    }
  }
}

function lookupBadge(card) {
  if (!card?.fromLookup || card.status !== 'learning') return '';
  const verified=studyCard(card,dict);
  const detail = !verified ? 'без автоповтора' : card.readingOnly || !verified.ru ? 'только чтение' : 'из чтения';
  return '<span class="badge" data-lookup-badge>★ Мои слова · ' + detail + '</span>';
}

function noteLookup(span, { kindOverride = 'lookup' } = {}) {
  const tok = currentChapter.paragraphs[+span.dataset.pIdx].t[+span.dataset.tIdx];
  const entry = tok.d ? dict.getEntry(tok.d) : null;
  const card = saveReaderLookup(+span.dataset.pIdx,+span.dataset.tIdx,kindOverride === 'probe_reveal');
  if (card) {
    span.dataset.wKey = card.id;
    span.classList.toggle('is-learning',card.status === 'learning');
  }
  const pIdx=Number(span.dataset.pIdx), tIdx=Number(span.dataset.tIdx);
  const pos=lookupPosition(currentChapter.id,pIdx,tIdx,currentChapter.paragraphs[pIdx],entry);
  const {samePlace,places}=priorLookups(studyLog,pos);
  if (hasKanji(tok.s) || card) {
    logStudyEvents([makeStudyEvent({...pos,kind:kindOverride,version:appVersion,partIdx:currentPartIdx,
      kanji:extractKanjiChars(tok.s)[0] || '',skill:kindOverride==='probe_reveal'?'reading':'meaning',
      samePlace,places:pos.wordKey?places:undefined})]);
  }
  if (!hasKanji(tok.s) && !card) return;
  const surface = tok.b || tok.s;
  rememberExposure(tok);
  if (samePlace || !hasKanji(tok.s) || span.querySelector('rt') || !tok.r || tok.uncertain) {
    if (hasKanji(tok.s) && !activeQuiz && !quickMarkMode && !getDraft('part')) renderPartCheckpoint();
    saveSettings(settings);
    return;
  }
  const hints = settings.hints ||= {};
  const key = hintKey(tok, entry);
  const prev = hints[key];
  hints[key] = {surface, form:tok.s, count:(prev?.count || 0)+1, last:Date.now()};
  if (!activeQuiz && !quickMarkMode && !getDraft('part')) renderPartCheckpoint();
  record(settings,'hints',false);
  saveSettings(settings);
}

function syncSupport() {
  const mode = settings.supportMode || 'study';
  syncSceneProbeButton();
  $('#reader-part-checkpoint').hidden = mode === 'control';
  $('#support-mode').value = mode;
  $('#reader-content').classList.toggle('plain',mode !== 'study');
  $('#btn-furigana-cycle').disabled = mode !== 'study';
  $('#furigana-mode-label').textContent = mode === 'study'
    ? ({smart:'あ Умная',all:'あ Вся',off:'あ Выкл'})[settings.furiganaMode] || 'あ Умная'
    : mode === 'control' ? 'Контроль' : 'Сам читаю';
  const note = $('#control-note'), end = $('#control-end');
  const marks = settings.difficult?.[currentChapter.id] || [];
  note.hidden = mode === 'study' && !marks.length;
  end.hidden = !marks.length && mode !== 'control';
  for (const el of $$('#reader-content .marked')) el.classList.remove('marked');
  if (mode === 'control') for (const id of marks) {
    const [p,t] = id.split('.').map(Number);
    $(`.tok[data-p-idx="${p}"][data-t-idx="${t}"]`)?.classList.add('marked');
  }
  const action = `<button class="outline-btn" data-review-marks>Разобрать отметки · ${marks.length}</button>`;
  note.innerHTML = (mode === 'control' ? 'Нажми на трудное слово, чтобы отметить его без подсказки. Повторное нажатие снимет отметку. ' :
    mode === 'solo' ? 'Нажми на слово для разбора. ' : '') + (marks.length ? action : '');
  end.innerHTML = (marks.length ? action : 'Сложных слов пока не отмечено.') +
    (mode === 'control' ? ' <button id="finish-control" class="primary-btn">Завершить контроль</button>' : '');
  if ($('#finish-control')) $('#finish-control').onclick = () => {
    $('#support-mode').value = 'study';
    $('#support-mode').dispatchEvent(new Event('change'));
    $('#reader-part-checkpoint').scrollIntoView({block:'nearest'});
  };
  $$('[data-review-marks]').forEach(b => b.onclick = () => {
    settings.supportMode = 'study';
    saveSettings(settings);
    refreshReaderFuriganaAndClasses();
    syncSupport();
    const panel = $('#preparation');
    panel.hidden = false;
    panel.innerHTML = '<div class="card"><h3>Трудные места главы</h3>' + marks.map(id => {
      const [p,t] = id.split('.').map(Number);
      const tok = currentChapter.paragraphs[p]?.t[t];
      if (!tok) return '';
      return `<button class="outline-btn" data-mark="${p}.${t}">${esc(tok.s)} · ¶${p+1}</button>`;
    }).join(' ') + '<p><button class="outline-btn" id="clear-marks">Снять отметки главы</button></p></div>';
    panel.scrollIntoView({block:'center'});
    panel.querySelectorAll('[data-mark]').forEach(btn => btn.onclick = () => {
      const [p,t] = btn.dataset.mark.split('.').map(Number);
      const span = $(`.tok[data-p-idx="${p}"][data-t-idx="${t}"]`);
      if (span) noteLookup(span);
      inspectToken(p,t,span);
    });
    $('#clear-marks').onclick = () => {
      delete settings.difficult[currentChapter.id];
      saveSettings(settings);
      panel.hidden = true;
      syncSupport();
    };
  });
}

function wireEvents() {
  $('#support-mode').onchange = e => {
    settings.supportMode = e.target.value;
    closeInspectorSheet();
    $('#preparation').hidden = true;
    saveSettings(settings);
    syncSupport();
    refreshReaderFuriganaAndClasses();
  };
  $('#prepare-next').onclick = showPlan;
  $('#btn-scene-probe')?.addEventListener('click', openSceneProbe);
  $('#quiz-size').onchange = e => {
    settings.quizSize = Number(e.target.value);
    saveSettings(settings);
    renderPartCheckpoint();
  };
  $('#ruby-size').onchange = e => {
    settings.rubySize = Number(e.target.value);
    saveSettings(settings);
    applyThemeAndTypography();
  };
  // Bottom Nav & Back to Library
  $$('.nav-btn').forEach((b) => {
    b.onclick = () => switchView(b.dataset.nav);
  });
  if ($('#btn-back-lib')) $('#btn-back-lib').onclick = () => switchView('library');

  // Reader Word Tap
  $('#reader-content')?.addEventListener('click', (ev) => {
    const rubyBtn = ev.target.closest('.para-ruby-btn');
    if (rubyBtn) {
      const pEl = rubyBtn.closest('.reader-para');
      if (pEl) {
        for (const sp of pEl.querySelectorAll('.tok.tok-probe')) {
          revealProbeSpan(sp, { markHint: false });
        }
        pEl.querySelector('.para-ruby-btn')?.remove();
        saveSettings(settings);
      }
      return;
    }
    const tokEl = ev.target.closest('.tok');
    if (!tokEl) return;
    if (settings.supportMode === 'control') {
      const marks = (settings.difficult ||= {})[currentChapter.id] ||= [];
      const id = tokEl.dataset.pIdx + '.' + tokEl.dataset.tIdx;
      if (marks.includes(id)) marks.splice(marks.indexOf(id),1);
      else marks.push(id);
      saveSettings(settings);
      syncSupport();
      return;
    }
    if ((settings.supportMode || 'study') === 'study' && tokEl.classList.contains('tok-probe')) {
      revealProbeSpan(tokEl, { markHint: true });
      return;
    }
    noteLookup(tokEl);
    inspectToken(Number(tokEl.dataset.pIdx), Number(tokEl.dataset.tIdx), tokEl);
  });

  // Inspector Close (backdrop, drag bar tap, big close X button, Escape, and touch swipe-down)
  if ($('#inspector-backdrop')) $('#inspector-backdrop').onclick = closeInspectorSheet;
  if ($('#sheet-drag-zone')) $('#sheet-drag-zone').onclick = closeInspectorSheet;
  if ($('#btn-close-sheet')) $('#btn-close-sheet').onclick = closeInspectorSheet;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeQuiz || activeSceneProbe) closeQuizModal();
      closeInspectorSheet();
      $('#quick-style-pop')?.classList.add('hidden');
    }
  });

  const sheet = $('#inspector-sheet');
  const handle = $('#sheet-handle');
  const inspBody = $('#inspector-body');
  if (sheet && handle) {
    let startY = 0;
    let curDy = 0;
    let startAt = 0;
    let dragging = false;

    const onStart = (ev, fromBody) => {
      if (window.innerWidth >= 1024) return;
      if (ev.target?.closest?.('textarea, input, .ai-thread')) return;
      if (fromBody && inspBody && inspBody.scrollTop > 4) return;
      startY = ev.touches[0].clientY;
      curDy = 0;
      startAt = Date.now();
      dragging = true;
    };
    const onMove = (y, ev) => {
      if (!dragging) return;
      const dy = y - startY;
      if (dy > 4) {
        curDy = dy;
        sheet.style.transition = 'none';
        sheet.style.transform = `translateY(${dy}px)`;
        if (ev.cancelable) ev.preventDefault();
      } else if (dy < -8 && curDy === 0) {
        dragging = false;
      }
    };
    const onEnd = () => {
      if (!dragging) return;
      dragging = false;
      const elapsed = Date.now() - startAt;
      if (curDy > 72 || (curDy > 32 && elapsed < 260)) {
        closeInspectorSheet();
      } else if (curDy > 0) {
        sheet.style.transition = 'transform 0.18s ease';
        sheet.style.transform = '';
      }
    };

    handle.addEventListener('touchstart', (e) => onStart(e, false), { passive: true });
    handle.addEventListener('touchmove', (e) => onMove(e.touches[0].clientY, e), { passive: false });
    handle.addEventListener('touchend', onEnd);
    handle.addEventListener('touchcancel', onEnd);

    if (inspBody) {
      inspBody.addEventListener('touchstart', (e) => onStart(e, true), { passive: true });
      inspBody.addEventListener('touchmove', (e) => onMove(e.touches[0].clientY, e), { passive: false });
      inspBody.addEventListener('touchend', onEnd);
      inspBody.addEventListener('touchcancel', onEnd);
    }
  }

  // Quick Furigana Cycle
  $('#btn-furigana-cycle').onclick = () => {
    const order = ['smart', 'all', 'off'];
    const idx = order.indexOf(settings.furiganaMode);
    settings.furiganaMode = order[(idx + 1) % order.length];
    saveSettings(settings);
    applyThemeAndTypography();
    refreshReaderFuriganaAndClasses();
  };

  // Quick Style Popover
  $('#btn-quick-style').onclick = (e) => {
    e.stopPropagation();
    $('#quick-style-pop').classList.toggle('hidden');
  };
  document.addEventListener('click', (e) => {
    const pop = $('#quick-style-pop');
    if (!pop.classList.contains('hidden') && !pop.contains(e.target) && e.target.id !== 'btn-quick-style') {
      pop.classList.add('hidden');
    }
  });

  $$('[data-set-theme]').forEach((b) => {
    b.onclick = () => {
      settings.theme = b.dataset.setTheme;
      saveSettings(settings);
      applyThemeAndTypography();
    };
  });
  $$('[data-set-font]').forEach((b) => {
    b.onclick = () => {
      settings.font = b.dataset.setFont;
      saveSettings(settings);
      applyThemeAndTypography();
    };
  });
  $$('[data-set-threshold]').forEach((b) => {
    b.onclick = () => {
      settings.furiganaThreshold = Number(b.dataset.setThreshold);
      saveSettings(settings);
      applyThemeAndTypography();
      refreshReaderFuriganaAndClasses();
    };
  });
  $('#pop-font-size').oninput = (e) => {
    settings.fontSize = Number(e.target.value);
    saveSettings(settings);
    applyThemeAndTypography();
  };

  $('#chk-hide-repeat').onchange = (e) => {
    settings.hideRepeatedFurigana = e.target.checked;
    saveSettings(settings);
    applyThemeAndTypography();
    refreshReaderFuriganaAndClasses();
  };

  const toggleReadingParts = (checked) => {
    settings.readingMode = checked ? 'parts' : 'full';
    saveSettings(settings);
    applyThemeAndTypography();
    if (currentChapter) renderChapter(currentChapter, { partIdx: currentPartIdx, resetScroll: false });
  };
  if ($('#chk-reading-parts')) $('#chk-reading-parts').onchange = (e) => toggleReadingParts(e.target.checked);
  if ($('#set-reading-parts')) $('#set-reading-parts').onchange = (e) => toggleReadingParts(e.target.checked);
  if ($('#set-part-kanji-target')) {
    $('#set-part-kanji-target').onchange = (e) => {
      settings.partKanjiTarget = Number(e.target.value) || 11;
      saveSettings(settings);
      if (currentChapter) renderChapter(currentChapter, { partIdx: currentPartIdx, resetScroll: false });
    };
  }
  $('#set-adaptive-load').onchange = (e) => {
    settings.adaptiveLoad = e.target.checked;
    saveSettings(settings);
    if (currentChapter) renderChapter(currentChapter, {partIdx:currentPartIdx,resetScroll:false});
  };
  if ($('#set-review-quota')) {
    $('#set-review-quota').onchange = (e) => {
      settings.reviewQuota = Number(e.target.value);
      saveSettings(settings);
      renderPartCheckpoint();
    };
  }
  if ($('#set-skip-jlpt')) {
    $('#set-skip-jlpt').onchange = (e) => {
      settings.testSkipJlpt = Number(e.target.value) || 0;
      saveSettings(settings);
      if (currentChapter) renderChapter(currentChapter, { partIdx: currentPartIdx, resetScroll: false });
    };
  }
  if ($('#set-auto-known')) {
    $('#set-auto-known').onchange = (e) => {
      settings.autoKnownOnQuizPass = e.target.checked;
      saveSettings(settings);
    };
  }
  if ($('#set-compound-typing')) {
    $('#set-compound-typing').onchange = (e) => {
      settings.enableCompoundTyping = e.target.checked;
      saveSettings(settings);
      renderPartCheckpoint();
    };
  }
  if ($('#set-checkpoint-mode')) {
    $('#set-checkpoint-mode').onchange = (e) => {
      settings.checkpointMode = e.target.value === 'full' ? 'full' : 'short';
      try { localStorage.removeItem(draftKey + 'part'); } catch {}
      saveSettings(settings);
      renderPartCheckpoint();
    };
  }
  $('#set-autosave-lookups').onchange = (e) => {
    settings.autoSaveLookups = e.target.checked;
    saveSettings(settings);
  };
  if ($('#set-include-external')) {
    $('#set-include-external').onchange = (e) => {
      settings.includeExternalInCheckpoint = e.target.checked;
      try { localStorage.removeItem(draftKey + 'srs'); } catch {}
      try { localStorage.removeItem(draftKey + 'part'); } catch {}
      saveSettings(settings);
      renderPartCheckpoint();
    };
  }
  if ($('#set-try-before-furigana')) {
    $('#set-try-before-furigana').onchange = (e) => {
      settings.tryBeforeFurigana = e.target.checked;
      saveSettings(settings);
      refreshReaderFuriganaAndClasses();
    };
  }
  if ($('#set-audio-after-attempt')) {
    $('#set-audio-after-attempt').onchange = (e) => {
      settings.enableAudioAfterAttempt = e.target.checked;
      saveSettings(settings);
    };
  }
  $('#btn-export-analytics')?.addEventListener('click', downloadAnalyticsJson);

  for (const [id, key] of [
    ['#chk-hl-idioms', 'hlIdioms'],
    ['#chk-hl-literary', 'hlLiterary'],
    ['#chk-hl-hard', 'hlHardWords'],
    ['#chk-hl-glossary', 'hlGlossary'],
    ['#chk-hl-learning', 'hlLearning']
  ]) {
    $(id).onchange = (e) => {
      settings[key] = e.target.checked;
      saveSettings(settings);
      applyThemeAndTypography();
    };
  }

  // Throttled scroll progress saving
  scrollTimer = null;
  $('#reader-scroll').addEventListener('scroll', () => {
    if (!currentChapter || scrollTimer) return;
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      const box = $('#reader-scroll');
      const rect = box.getBoundingClientRect();
      const paras = $$('#reader-content .reader-para');
      if (!$('#view-reader').classList.contains('active')) return;
      let topIdx = Number(paras.at(-1)?.dataset.pIdx || 0);
      for (const p of paras) {
        if (p.getBoundingClientRect().bottom > rect.top + 20) {
          topIdx = Number(p.dataset.pIdx);
          break;
        }
      }
      const isPartsMode = settings.readingMode !== 'full' && currentChapterParts.length > 1;
      const pct = isPartsMode
        ? Math.min(100, Math.round(((topIdx + 1) / Math.max(1, currentChapter.paragraphs.length)) * 100))
        : Math.min(100, Math.round((box.scrollTop / Math.max(1, box.scrollHeight - box.clientHeight)) * 100));
      const pIdxSaved = isPartsMode ? currentPartIdx : 0;
      const prevSaved = scrollMap[currentChapter.id] || {};
      scrollMap[currentChapter.id] = { paraIdx: topIdx, progressPct: Math.max(pct, prevSaved.progressPct || 0), partIdx: pIdxSaved, updatedAt: Date.now() };
      saveScrollPosition(currentChapter.id, topIdx, scrollMap[currentChapter.id].progressPct, pIdxSaved);
    }, 500);
  });

  // EPUB / TXT Import
  $('#file-import-input').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const progWrap = $('#import-progress-wrap');
    progWrap.classList.remove('hidden');
    try {
      const { bookMeta, chapters } = await importBookFile(file, dict, (pct, msg) => {
        $('#import-progress-bar').style.width = `${pct}%`;
        $('#import-progress-text').textContent = msg;
      });
      await saveImportedBook(bookMeta, chapters);
      importedBooks = await getImportedBooks();
      renderLibrary();
      await openChapterById(chapters[0].id);
    } catch (err) {
      alert(`Ошибка импорта: ${err.message}`);
    } finally {
      progWrap.classList.add('hidden');
      e.target.value = '';
    }
  };

  // Offline Volume Cache
  $('#btn-cache-offline').onclick = async () => {
    const st = $('#offline-cache-status');
    st.classList.remove('hidden');
    const chapters = dict.manifest?.chapters || [];
    let done = 0;
    try {
      const cache = await caches.open('mt-jp-books-v1');
      for (const c of chapters) {
        const path = `./data/chapters/${c.id}.json`;
        const res = await fetch(path);
        if (!res.ok || (await res.clone().json()).id !== c.id) throw Error(c.id);
        await cache.put(path, res);
        if (!await cache.match(path)) throw Error(c.id);
        st.textContent = `Сохранено ${++done} из ${chapters.length} глав…`;
      }
      st.textContent = `✓ Сохранены все ${done} главы.`;
    } catch (err) {
      st.textContent = `Сохранено ${done} из ${chapters.length}. Повтори загрузку. ${err.message}`;
    }
  };

  // Study tabs & search
  $$('.subtab-btn').forEach((b) => {
    b.onclick = () => {
      studyTab = b.dataset.studyTab;
      $$('.subtab-btn').forEach((x) => x.classList.toggle('active', x.dataset.studyTab === studyTab));
      renderStudyView();
    };
  });
  $('#dict-search-input').oninput = () => renderStudyView();
  $('#filter-status').onchange = () => renderStudyView();
  $('#filter-register').onchange = () => renderStudyView();

  // Settings view
  $('#set-threshold').onchange = (e) => {
    settings.furiganaThreshold = Number(e.target.value);
    saveSettings(settings);
    applyThemeAndTypography();
    refreshReaderFuriganaAndClasses();
  };
  $('#set-hide-repeat').onchange = (e) => {
    settings.hideRepeatedFurigana = e.target.checked;
    saveSettings(settings);
    applyThemeAndTypography();
    refreshReaderFuriganaAndClasses();
  };
  $('#set-show-rare-always').onchange = (e) => {
    settings.showRareAlways = e.target.checked;
    saveSettings(settings);
    refreshReaderFuriganaAndClasses();
  };
  $('#set-llm-provider').onchange = (e) => {
    const isOai = e.target.value === 'openai';
    $('#wrap-llm-endpoint').classList.toggle('hidden', !isOai);
    if (isOai && $('#set-llm-model').value.includes('gemini')) $('#set-llm-model').value = 'gpt-4o-mini';
    if (!isOai && $('#set-llm-model').value.includes('gpt')) $('#set-llm-model').value = 'gemini-2.5-flash';
  };
  $('#btn-save-llm').onclick = async () => {
    settings.llmProvider = $('#set-llm-provider').value;
    settings.llmKey = $('#set-llm-key').value.trim();
    settings.llmModel = $('#set-llm-model').value.trim();
    settings.llmEndpoint = $('#set-llm-endpoint').value.trim();
    await saveSettings(settings);
    alert('Настройки ИИ сохранены локально.');
  };

  $('#btn-export-backup').onclick = async () => {
    const data = await exportFullBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `mushoku-jp-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
  };
  $('#input-import-backup').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      await importFullBackup(data);
      location.reload();
    } catch (err) {
      $('#backup-msg').textContent = `Ошибка: ${err.message}`;
    }
  };
}

async function boot() {
  if ('serviceWorker' in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController && !window.__reloadedForSw) {
        window.__reloadedForSw = true;
        location.reload();
      }
    });
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const mainArea = $('.main-area');
  if (mainArea) mainArea.dataset.view = 'reader';

  settings = await loadSettings();
  wordStates = await getAllWordStates();
  kanjiStates = await getAllKanjiStates();
  scrollMap = await getScrollMap();
  partProgressMap = await getPartProgressMap();
  studyStep = await getStudyStep();
  studyLog = await getStudyLog();
  importedBooks = await getImportedBooks();

  // Populate LLM fields
  $('#set-llm-provider').value = settings.llmProvider || 'gemini';
  $('#set-llm-key').value = settings.llmKey || '';
  $('#set-llm-model').value = settings.llmModel || 'gemini-2.5-flash';
  $('#set-llm-endpoint').value = settings.llmEndpoint || 'https://api.openai.com/v1/chat/completions';
  $('#wrap-llm-endpoint').classList.toggle('hidden', settings.llmProvider !== 'openai');

  applyThemeAndTypography();

  await dict.init((pct, msg) => {
    $('#boot-progress').style.width = `${pct}%`;
    $('#boot-status').textContent = msg;
  });

  reviewedAliases = applyReadingReviews(wordStates,kanjiStates,dict);
  wireEvents();
  try { await openChapterById(settings.lastChapterId || 'mt-218'); }
  catch (err) {
    switchView('library');
    $('#offline-cache-status').classList.remove('hidden');
    $('#offline-cache-status').textContent = 'Последняя глава недоступна. Открой другую главу. ' + err.message;
  }
  $('#boot-overlay').classList.add('hidden');
}

boot().catch((err) => {
  console.error(err);
  $('#boot-status').textContent = `Ошибка загрузки: ${err.message}`;
});
