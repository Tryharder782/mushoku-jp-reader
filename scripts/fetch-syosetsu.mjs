import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'sources', 'syosetsu');
fs.mkdirSync(OUT_DIR, { recursive: true });

// Default: Web Novel Vol 20 (Zanoba arc: 218–230) + LN Vol 20 / WN 21 (Interludes + Cliff/Millis arc: 231–249)
const DEFAULT_START = 218;
const DEFAULT_END = 249;

const ARCS = [
  {
    id: 'wn20-zanoba',
    label: 'Том 20 (WN) · Арка Занобы (Сироне)',
    jpArc: '第２０章　青年期　ザノバ編',
    from: 218,
    to: 230
  },
  {
    id: 'ln20-millis',
    label: 'Том 20 (LN) / WN 21 · Арка Милиса и Клиффа',
    jpArc: '間章〜第２１章　青年期　クリフ編',
    from: 231,
    to: 249
  }
];

function getArcInfo(ep) {
  return ARCS.find((a) => ep >= a.from && ep <= a.to) || {
    id: 'extra',
    label: 'Дополнительные главы',
    jpArc: ''
  };
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function parseParagraphHtml(rawHtml) {
  // Preserve <ruby>漢字<rp>(</rp><rt>かんじ</rt><rp>)</rp></ruby> or <ruby><rb>漢字</rb><rt>かんじ</rt></ruby>
  if (/^\s*<br\s*\/?>\s*$/i.test(rawHtml)) {
    return null;
  }
  const rubies = [];
  let plain = '';
  let pos = 0;

  const rubyRe = /<ruby[^>]*>([\s\S]*?)<\/ruby>/gi;
  let m;
  while ((m = rubyRe.exec(rawHtml)) !== null) {
    const before = decodeHtmlEntities(rawHtml.slice(pos, m.index).replace(/<[^>]+>/g, ''));
    plain += before;

    const inner = m[1];
    const rtMatch = inner.match(/<rt[^>]*>([\s\S]*?)<\/rt>/i);
    const baseRaw = inner
      .replace(/<rp[^>]*>[\s\S]*?<\/rp>/gi, '')
      .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
      .replace(/<[^>]+>/g, '');
    const base = decodeHtmlEntities(baseRaw);
    const rt = rtMatch ? decodeHtmlEntities(rtMatch[1].replace(/<[^>]+>/g, '')) : '';

    const start = plain.length;
    plain += base;
    if (base && rt) {
      rubies.push({ start, end: plain.length, base, rt });
    }
    pos = m.index + m[0].length;
  }

  plain += decodeHtmlEntities(rawHtml.slice(pos).replace(/<[^>]+>/g, ''));
  // Keep meaningful indentation stripped? Actually Japanese novel paragraphs start with full-width space 　, trim outer whitespace cleanly
  plain = plain.replace(/\r?\n/g, '').trim();
  if (!plain) return null;

  // Adjust ruby offsets if leading whitespace was trimmed
  const rawLead = (rawHtml.replace(/<ruby[\s\S]*?<\/ruby>/gi, '').replace(/<[^>]+>/g, '').match(/^[\s\u3000]*/) || [''])[0].length;
  // Recompute cleanly if there were rubies and leading spaces: easier to trim leading space before loop!
  return { text: plain, rubies };
}

function parseParagraphClean(rawHtml) {
  if (/^\s*<br\s*\/?>\s*$/i.test(rawHtml)) return null;
  // Strip leading full-width/regular whitespace before computing offsets
  const trimmedHtml = rawHtml.replace(/^[\s\u3000]+/, '').replace(/[\s\u3000]+$/, '');
  if (!trimmedHtml || /^<br\s*\/?>$/i.test(trimmedHtml)) return null;

  const rubies = [];
  let plain = '';
  let pos = 0;
  const rubyRe = /<ruby[^>]*>([\s\S]*?)<\/ruby>/gi;
  let m;
  while ((m = rubyRe.exec(trimmedHtml)) !== null) {
    plain += decodeHtmlEntities(trimmedHtml.slice(pos, m.index).replace(/<[^>]+>/g, ''));
    const inner = m[1];
    const rtMatch = inner.match(/<rt[^>]*>([\s\S]*?)<\/rt>/i);
    const base = decodeHtmlEntities(
      inner
        .replace(/<rp[^>]*>[\s\S]*?<\/rp>/gi, '')
        .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
        .replace(/<[^>]+>/g, '')
    );
    const rt = rtMatch ? decodeHtmlEntities(rtMatch[1].replace(/<[^>]+>/g, '')) : '';
    const start = plain.length;
    plain += base;
    if (base && rt) {
      rubies.push({ start, end: plain.length, base, rt });
    }
    pos = m.index + m[0].length;
  }
  plain += decodeHtmlEntities(trimmedHtml.slice(pos).replace(/<[^>]+>/g, ''));
  plain = plain.replace(/\r?\n/g, '').trimEnd();
  if (!plain) return null;
  return rubies.length ? { text: plain, rubies } : { text: plain };
}

function extractChapter(html, ep) {
  const titleMatch = html.match(/<h1[^>]*class="p-novel__title[^"]*"[^>]*>([\s\S]*?)<\/h1>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim()
    : `第${ep}話`;

  // Extract main novel body blocks (preface/body/afterword: body has js-novel-text without --preface/--afterword, or we take all p-novel__text blocks)
  const textBlocks = [...html.matchAll(/<div[^>]*class="js-novel-text p-novel__text([^"]*)"[^>]*>([\s\S]*?)<\/div>/gi)];
  let bodyHtml = '';
  for (const b of textBlocks) {
    const cls = b[1] || '';
    if (cls.includes('preface') || cls.includes('afterword')) continue;
    bodyHtml += b[2] + '\n';
  }
  if (!bodyHtml && textBlocks.length) {
    bodyHtml = textBlocks[0][2];
  }

  const pMatches = [...bodyHtml.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)];
  const paragraphs = [];
  for (const pm of pMatches) {
    const parsed = parseParagraphClean(pm[1]);
    if (parsed) paragraphs.push(parsed);
  }

  const arc = getArcInfo(ep);
  return {
    ep,
    arcId: arc.id,
    arcLabel: arc.label,
    jpArc: arc.jpArc,
    title,
    url: `https://ncode.syosetu.com/n9669bk/${ep}/`,
    paragraphs
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchEpisode(ep) {
  const outPath = path.join(OUT_DIR, `ep-${ep}.json`);
  if (fs.existsSync(outPath)) {
    const existing = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    if (existing.paragraphs && existing.paragraphs.length > 5) {
      console.log(`✓ Cached ep-${ep}: ${existing.title} (${existing.paragraphs.length} абз.)`);
      return existing;
    }
  }
  const url = `https://ncode.syosetu.com/n9669bk/${ep}/`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept-Language': 'ja,en;q=0.8'
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const html = await res.text();
  const data = extractChapter(html, ep);
  if (!data.paragraphs.length) {
    throw new Error(`No paragraphs parsed for ep-${ep}`);
  }
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2), 'utf8');
  console.log(`↓ Saved ep-${ep}: ${data.title} (${data.paragraphs.length} абз.)`);
  await sleep(600);
  return data;
}

async function main() {
  const from = Number(process.argv[2] || DEFAULT_START);
  const to = Number(process.argv[3] || DEFAULT_END);
  console.log(`=== Fetching Syosetsu n9669bk episodes ${from}..${to} ===`);
  let totalParas = 0;
  for (let ep = from; ep <= to; ep++) {
    const data = await fetchEpisode(ep);
    totalParas += data.paragraphs.length;
  }
  console.log(`✓ Done! ${to - from + 1} chapters ready (${totalParas} paragraphs total).`);
}

main().catch((err) => {
  console.error('ERROR:', err);
  process.exit(1);
});
