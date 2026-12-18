import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const day = 86400000;
const count = (a, f) => a.filter(f).length;
const fraction = (n,d) => d ? n+'/'+d+' ('+(100*n/d).toFixed(1)+'%)' : 'нет данных';
const pair = e => e.word && e.reading ? JSON.stringify([e.word,e.reading]) : null;
const answer = e => e.kind==='quiz_answer';
const main = e => answer(e) && e.isRetry===false;
const independent = e => main(e) && e.assisted===false && !e.disputed;
const hit = e => e.result===true;
const lookup = e => ['lookup','probe_reveal'].includes(e.kind);
const positioned = e => e.wordKey && e.chapterId && [e.pIdx,e.tIdx].every(x=>Number.isInteger(x)&&x>=0);
const sentence = e => JSON.stringify([e.chapterId,e.pIdx,e.sentenceStart]);
const place = e => JSON.stringify([e.wordKey,e.chapterId,e.pIdx,e.tIdx]);

function cohort(events) {
  const out = {};
  for (const skill of ['reading','meaning']) {
    const a = events.filter(e=>main(e) && e.skill===skill);
    const clean = a.filter(independent);
    out[skill] = {independent:fraction(count(clean,hit),clean.length),assisted:fraction(count(a,e=>e.assisted),a.length),
      retries:count(events,e=>answer(e)&&e.skill===skill&&e.isRetry)};
  }
  const finishes = new Map();
  for (const e of events) if (e.kind==='quiz_finish' && e.quizId && e.partChars>0 &&
    [e.mainCount,e.retryCount].every(n=>Number.isInteger(n)&&n>=0)) finishes.set(e.quizId,e);
  const sum = key => [...finishes.values()].reduce((n,e)=>n+e[key],0);
  const chars=sum('partChars'), questions=sum('mainCount'), attempts=questions+sum('retryCount');
  out.load = chars ? {tests:finishes.size,chars,questions,attempts,
    questionsPer1000:+(1000*questions/chars).toFixed(2),attemptsPer1000:+(1000*attempts/chars).toFixed(2)} : null;

  const seen = new Map(), first = new Map(), delayed = [], places = new Set();
  const offers = new Map(), opens = new Map();
  for (const e of events) {
    if (positioned(e)) {
      if (lookup(e) && Number.isInteger(e.sentenceStart)) {
        places.add(place(e));
        if (!seen.has(e.wordKey)) seen.set(e.wordKey,new Set());
        seen.get(e.wordKey).add(sentence(e));
      }
      for (const [kind,map,types] of [['help_offer',offers,e.helpOffered],['help_open',opens,[e.helpType]]]) {
        if (e.kind!==kind || !Array.isArray(types)) continue;
        for (const type of types) {
          if (!map.has(type)) map.set(type,new Set());
          map.get(type).add(place(e));
        }
      }
    }
    // Only exact written form and reading. No inferred lemma or quiz sentence.
    const k=pair(e);
    if (!k) continue;
    if (lookup(e) && !first.has(k)) first.set(k,{ts:e.ts});
    const item=first.get(k);
    if (item && lookup(e)) item.previous=e.ts;
    if (!item || item.done || !answer(e) || e.skill!=='reading') continue;
    if (e.ts-item.ts>=day && main(e)) {
      item.done=true;
      if (independent(e) && e.ts-(item.previous??item.ts)>=day) delayed.push(e);
    }
    item.previous=e.ts;
  }
  out.positions={events:count(events,e=>lookup(e)&&positioned(e)&&Number.isInteger(e.sentenceStart)),places:places.size,
    multipleSentences:fraction(count([...seen.values()],s=>s.size>1),seen.size)};
  out.help={advicePlaces:offers.get('advice')?.size??0};
  for (const type of ['previous','contrast']) {
    const offered=offers.get(type)??new Set();
    out.help[type]=fraction(count([...offered],p=>opens.get(type)?.has(p)),offered.size);
  }
  out.delayedReading=fraction(count(delayed,hit),delayed.length);
  return out;
}

export function report(data) {
  if (!Array.isArray(data?.studyLog) || !data.studyLog.length ||
      data.studyLog.some(e=>!Number.isFinite(e?.ts)||!e.kind)) throw Error('Нужен экспорт аналитики с непустым журналом событий');
  const log=[...data.studyLog].sort((a,b)=>a.ts-b.ts);
  const versions=new Map();
  // Disputes refer to the last matching answer on the displayed quiz screen.
  let latest;
  for (const [i,e] of log.entries()) {
    if (answer(e)) latest=i;
    if (e.kind==='quiz_finish') latest=undefined;
    if (e.kind==='quiz_dispute' && latest!==undefined &&
        ['word','kanji','chapterId','partIdx','mode'].every(k=>log[latest][k]===e[k])) {
      log[latest]={...log[latest],disputed:true};
    }
  }
  const probes=log.filter(e=>e.kind==='scene_probe' && [0,1,2].includes(e.score));
  let sessions=0,last;
  for (const e of log) {
    if (!last || e.ts-last.ts>=1800000) sessions++;
    last=e;
    if (!lookup(e) && !answer(e) && !['help_offer','help_open','quiz_finish'].includes(e.kind)) continue;
    const version=e.version || 'unversioned';
    if (!versions.has(version)) versions.set(version,[]);
    versions.get(version).push(e);
  }
  return {events:log.length,sessionsEstimate:sessions,probesByScore:[0,1,2].map(n=>count(probes,e=>e.score===n)),
    versions:Object.fromEntries([...versions].map(([v,a])=>[v,cohort(a)]))};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  for (const file of process.argv.slice(2)) console.log(JSON.stringify(report(JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''))),null,2));
  if (!process.argv[2]) throw Error('node scripts/reading-results.mjs <analytics.json>');
}
