// The packed form of the index of earlier places. dict.js holds the other half, unpackHistory.
// Nothing is dropped: whatever the reader cannot restore exactly stops the build.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { HISTORY_FILE, unpackHistory } from '../app/js/dict.js';

export { HISTORY_FILE };

// Similar values next to each other compress better than whole rows.
const columns=rows=>rows.length ? Object.keys(rows[0]).map(k=>rows.map(r=>r[k])) : [];

export function packHistory(history) {
  const {reviewed,superseded,studyPairs,chapters,snippets,words,kanji}=history;
  const packed={reviewed:columns(reviewed),superseded,studyPairs:columns(studyPairs),chapters,snippets,words,
    // Rows of the kanji index repeat the first place of each word, only this mark is their own.
    uncertain:[...new Set(Object.values(kanji).flat().filter(r=>r[6]).map(r=>r[2]))]};
  // As text, so that the order of rows and keys counts too.
  assert(JSON.stringify(unpackHistory(JSON.parse(JSON.stringify(packed))))===JSON.stringify(history),
    'The packed history does not restore what was built, see unpackHistory in dict.js');
  return packed;
}

// For checks that read the data folder of a build without the app.
export const readHistory=dataDir=>
  unpackHistory(JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dataDir,HISTORY_FILE)))));
