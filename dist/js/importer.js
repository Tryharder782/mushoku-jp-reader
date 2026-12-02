import { tokenizeParagraphOffline, extractKanjiChars } from './jp-analyzer.js';

// Offline EPUB & TXT book importer using global window.JSZip

function decodeTextBuffer(buf) {
  const bytes = new Uint8Array(buf);
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  // Check replacement chars U+FFFD for Shift_JIS fallback
  const badCount = (utf8.match(/\uFFFD/g) || []).length;
  if (badCount > 8) {
    try {
      return new TextDecoder('shift_jis').decode(bytes);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

function parseAozoraRubyLine(line) {
  // Supports Aozora Bunko ruby format: ｜漢字《かんじ》 or 漢字《かんじ》
  const rubies = [];
  let plain = '';
  let i = 0;
  const re = /(?:｜([^《\r\n]+)《([^》\r\n]+)》)|([一-龯々ヶ]+)《([^》\r\n]+)》/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    plain += line.slice(i, m.index);
    const base = m[1] || m[3];
    const rt = m[2] || m[4];
    const start = plain.length;
    plain += base;
    rubies.push({ start, end: plain.length, base, rt });
    i = m.index + m[0].length;
  }
  plain += line.slice(i);
  plain = plain.trim();
  if (!plain) return null;
  return rubies.length ? { text: plain, rubies } : { text: plain };
}

function extractNodeParagraph(el) {
  const rubies = [];
  let plain = '';

  function walk(node) {
    if (node.nodeType === 3) {
      plain += node.nodeValue || '';
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'rt' || tag === 'rp' || tag === 'script' || tag === 'style') return;
    if (tag === 'ruby') {
      let base = '';
      let rt = '';
      for (const ch of node.childNodes) {
        if (ch.nodeType === 3) base += ch.nodeValue || '';
        else if (ch.nodeType === 1) {
          const ct = ch.tagName.toLowerCase();
          if (ct === 'rt') rt += ch.textContent || '';
          else if (ct !== 'rp') base += ch.textContent || '';
        }
      }
      base = base.trim();
      rt = rt.trim();
      const start = plain.length;
      plain += base;
      if (base && rt) rubies.push({ start, end: plain.length, base, rt });
      return;
    }
    if (tag === 'br') {
      plain += '\n';
      return;
    }
    for (const ch of node.childNodes) walk(ch);
  }

  walk(el);
  plain = plain.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
  if (!plain) return null;
  return rubies.length ? { text: plain, rubies } : { text: plain };
}

function buildChapterFromParagraphs(id, title, rawParas, dictStore) {
  const outParas = [];
  const uniqKanji = new Set();
  const uniqWords = new Set();
  const idiomHits = new Set();
  let literaryWords = 0;
  let totalChars = 0;

  for (const rp of rawParas) {
    totalChars += rp.text.length;
    const tokPara = tokenizeParagraphOffline(
      rp.text,
      rp.rubies,
      dictStore,
      dictStore.compiledIdioms,
      dictStore.glossaryMap
    );
    outParas.push(tokPara);

    for (const kc of extractKanjiChars(rp.text)) uniqKanji.add(kc);
    for (const t of tokPara.t) {
      if (t.p) continue;
      if (t.d) {
        uniqWords.add(t.d);
        const de = dictStore.getEntry(t.d);
        if (de?.reg === 'literary' || de?.reg === 'archaic') literaryWords++;
      }
      if (t.idm !== undefined) idiomHits.add(t.idm);
    }
  }

  const kanjiByJlpt = { N5: 0, N4: 0, N3: 0, N2: 0, N1: 0, other: 0 };
  for (const kc of uniqKanji) {
    const j = dictStore.getKanji(kc)?.j || 0;
    if (j >= 1 && j <= 5) kanjiByJlpt[`N${j}`]++;
    else kanjiByJlpt.other++;
  }

  return {
    id,
    title,
    stats: {
      chars: totalChars,
      paragraphs: outParas.length,
      uniqueKanji: uniqKanji.size,
      uniqueWords: uniqWords.size,
      idioms: idiomHits.size,
      literaryWords,
      kanjiByJlpt
    },
    paragraphs: outParas
  };
}

export async function importBookFile(file, dictStore, onProgress = () => {}) {
  const ext = file.name.toLowerCase().split('.').pop();
  const bookId = `imp-${Date.now()}`;
  const baseTitle = file.name.replace(/\.(epub|txt|text)$/i, '');

  if (ext === 'txt' || ext === 'text') {
    onProgress(15, 'Чтение текстового файла...');
    const buf = await file.arrayBuffer();
    const rawText = decodeTextBuffer(buf);
    const lines = rawText.split(/\r?\n/);

    // Split by Japanese chapter markers or every ~450 paragraphs
    const headingRe = /^\s*(第[一二三四五六七八九十百千0-9０-９]+[章話節部編]|プロローグ|エピローグ|間話|あとがき|Chapter\s+\d+)/i;
    const rawChapters = [];
    let curTitle = baseTitle;
    let curParas = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (headingRe.test(trimmed) && trimmed.length < 60 && curParas.length >= 10) {
        rawChapters.push({ title: curTitle, paras: curParas });
        curTitle = trimmed;
        curParas = [];
        continue;
      }
      const parsed = parseAozoraRubyLine(trimmed);
      if (parsed) curParas.push(parsed);
      if (curParas.length >= 500) {
        rawChapters.push({ title: `${curTitle} (ч.${rawChapters.length + 1})`, paras: curParas });
        curParas = [];
      }
    }
    if (curParas.length) rawChapters.push({ title: curTitle, paras: curParas });
    if (!rawChapters.length) throw new Error('Файл пуст или не содержит читаемого текста.');

    const builtChapters = [];
    for (let i = 0; i < rawChapters.length; i++) {
      onProgress(20 + Math.round(((i + 1) / rawChapters.length) * 75), `Разбор главы ${i + 1} из ${rawChapters.length}...`);
      await new Promise((r) => setTimeout(r, 0));
      builtChapters.push(buildChapterFromParagraphs(`${bookId}-ch-${i + 1}`, rawChapters[i].title, rawChapters[i].paras, dictStore));
    }

    return {
      bookMeta: {
        id: bookId,
        title: baseTitle,
        importedAt: new Date().toISOString(),
        chapters: builtChapters.map((c) => ({ id: c.id, title: c.title, stats: c.stats }))
      },
      chapters: builtChapters
    };
  }

  if (ext === 'epub') {
    if (!window.JSZip) throw new Error('Библиотека JSZip не загружена');
    onProgress(10, 'Распаковка EPUB...');
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    const containerXml = await zip.file('META-INF/container.xml')?.async('text');
    if (!containerXml) throw new Error('Некорректный EPUB: нет META-INF/container.xml');

    const parser = new DOMParser();
    const contDoc = parser.parseFromString(containerXml, 'application/xml');
    const opfPath = contDoc.querySelector('rootfile')?.getAttribute('full-path');
    if (!opfPath) throw new Error('Не найден OPF-файл в EPUB');

    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    const opfXml = await zip.file(opfPath)?.async('text');
    const opfDoc = parser.parseFromString(opfXml, 'application/xml');

    const bookTitle = opfDoc.querySelector('metadata title, dc\\:title')?.textContent?.trim() || baseTitle;
    const manifestMap = new Map();
    for (const item of opfDoc.querySelectorAll('manifest > item')) {
      manifestMap.set(item.getAttribute('id'), {
        href: decodeURIComponent(item.getAttribute('href') || ''),
        type: item.getAttribute('media-type') || ''
      });
    }

    const spineIds = [...opfDoc.querySelectorAll('spine > itemref')].map((el) => el.getAttribute('idref'));
    const spineFiles = [];
    for (const sid of spineIds) {
      const m = manifestMap.get(sid);
      if (m && (m.type.includes('html') || /\.(xhtml|html|htm)$/i.test(m.href))) {
        spineFiles.push(opfDir + m.href);
      }
    }

    if (!spineFiles.length) throw new Error('В EPUB не найдены HTML-главы');

    const builtChapters = [];
    for (let i = 0; i < spineFiles.length; i++) {
      onProgress(15 + Math.round(((i + 1) / spineFiles.length) * 80), `Разбор файла ${i + 1} из ${spineFiles.length}...`);
      await new Promise((r) => setTimeout(r, 0));

      const fObj = zip.file(spineFiles[i]);
      if (!fObj) continue;
      const html = await fObj.async('text');
      const doc = parser.parseFromString(html, 'application/xhtml+xml');
      const body = doc.querySelector('body') || parser.parseFromString(html, 'text/html').body;
      if (!body) continue;

      const hEl = body.querySelector('h1, h2, h3, .chapter-title, title');
      const rawParas = [];
      const pEls = body.querySelectorAll('p, div.p, li');
      if (pEls.length) {
        for (const pel of pEls) {
          const parsed = extractNodeParagraph(pel);
          if (parsed) rawParas.push(parsed);
        }
      } else {
        const lines = (body.textContent || '').split(/\r?\n/);
        for (const l of lines) {
          const t = l.trim();
          if (t) rawParas.push({ text: t });
        }
      }

      if (!rawParas.length) continue;
      const chTitle = hEl?.textContent?.trim() || rawParas[0].text.slice(0, 32) || `Глава ${builtChapters.length + 1}`;
      builtChapters.push(buildChapterFromParagraphs(`${bookId}-ch-${builtChapters.length + 1}`, chTitle, rawParas, dictStore));
    }

    if (!builtChapters.length) throw new Error('Не удалось извлечь текст из EPUB');

    return {
      bookMeta: {
        id: bookId,
        title: bookTitle,
        importedAt: new Date().toISOString(),
        chapters: builtChapters.map((c) => ({ id: c.id, title: c.title, stats: c.stats }))
      },
      chapters: builtChapters
    };
  }

  throw new Error('Поддерживаются только форматы .epub и .txt');
}
