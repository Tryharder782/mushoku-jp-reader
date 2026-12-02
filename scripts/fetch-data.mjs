import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');

fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(path.join(CACHE, 'openjlpt'), { recursive: true });

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'mushoku-jp-reader-builder/1.0' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchBuffer(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'mushoku-jp-reader-builder/1.0' }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function downloadAndExtractZip(url, outJsonName) {
  const outPath = path.join(CACHE, outJsonName);
  if (fs.existsSync(outPath)) {
    console.log(`✓ Cached: ${outJsonName}`);
    return outPath;
  }
  console.log(`↓ Downloading ${path.basename(url)} ...`);
  const buf = await fetchBuffer(url);
  const zip = await JSZip.loadAsync(buf);
  const jsonEntryName = Object.keys(zip.files).find((n) => n.endsWith('.json') && !zip.files[n].dir);
  if (!jsonEntryName) throw new Error(`No .json inside ${url}`);
  const content = await zip.files[jsonEntryName].async('nodebuffer');
  fs.writeFileSync(outPath, content);
  console.log(`✓ Extracted ${outJsonName} (${(content.length / 1024 / 1024).toFixed(2)} MB)`);
  return outPath;
}

async function downloadFile(url, relPath) {
  const outPath = path.join(CACHE, relPath);
  if (fs.existsSync(outPath)) {
    console.log(`✓ Cached: ${relPath}`);
    return outPath;
  }
  console.log(`↓ Downloading ${relPath} ...`);
  const buf = await fetchBuffer(url);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, buf);
  console.log(`✓ Saved ${relPath} (${(buf.length / 1024).toFixed(1)} KB)`);
  return outPath;
}

async function main() {
  console.log('=== Fetching jmdict-simplified latest release ===');
  const release = await fetchJson('https://api.github.com/repos/scriptin/jmdict-simplified/releases/latest');
  const assets = release.assets || [];

  const findAsset = (prefix) => {
    const a = assets.find((x) => x.name.startsWith(prefix) && x.name.endsWith('.json.zip'));
    if (!a) throw new Error(`Asset starting with ${prefix} not found in release ${release.tag_name}`);
    return a;
  };

  await downloadAndExtractZip(findAsset('jmdict-rus-').browser_download_url, 'jmdict-rus.json');
  await downloadAndExtractZip(findAsset('jmdict-eng-3').browser_download_url, 'jmdict-eng.json');
  await downloadAndExtractZip(findAsset('kanjidic2-en-').browser_download_url, 'kanjidic2-en.json');
  await downloadAndExtractZip(findAsset('kradfile-').browser_download_url, 'kradfile.json');

  console.log('=== Fetching OpenJLPT N5–N1 datasets ===');
  for (const lvl of ['n5', 'n4', 'n3', 'n2', 'n1']) {
    await downloadFile(
      `https://raw.githubusercontent.com/evanclan/OpenJLPT/main/data/json/kanji/${lvl}.json`,
      `openjlpt/kanji-${lvl}.json`
    );
    await downloadFile(
      `https://raw.githubusercontent.com/evanclan/OpenJLPT/main/data/json/vocab/${lvl}.json`,
      `openjlpt/vocab-${lvl}.json`
    );
  }

  console.log('=== Fetching AnchorI jlpt-kanji.json ===');
  await downloadFile(
    'https://raw.githubusercontent.com/AnchorI/jlpt-kanji-dictionary/main/jlpt-kanji.json',
    'anchor-jlpt-kanji.json'
  );

  console.log('✓ All external dictionary datasets ready in .cache/');
}

main().catch((err) => {
  console.error('ERROR:', err);
  process.exit(1);
});
