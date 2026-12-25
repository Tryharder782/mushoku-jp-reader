// What a reader sees on the word cards of given chapters, and what may leak into quizzes.
// Counts data along the path of the real card. It does not judge whether a translation is right.
// node scripts/audit-chapter.mjs mt-218 mt-219 [--dist=DIR] [--base=DIR] [--list[=category,...|all]] [--json]
// Offline and read-only: works on a finished build with the code of that same build.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
// The limit lives in verify.mjs, this script only reports what is left of it.
const historyLimit=()=>fs.readFileSync(path.join(ROOT,'scripts/verify.mjs'),'utf8').match(/nhPath\)\.size < (\d+) \* 1024/)?.[1]*1024;

// One token falls into exactly one category, in the order the card decides.
export const CATEGORIES={
  checked:'Смысл выбран разметкой',
  single:'В словаре одно значение',
  rule:'Смысл выбран правилом',
  idiom:'Показан смысл оборота',
  phrase:'Часть выражения',
  likely:'Вероятный смысл по форме',
  list:'Список значений',
  gap:'Нет русской подсказки',
  glossary:'Глоссарий',
  noArticle:'Нет словарной статьи'
};
// Independent of the categories, one token may have several.
export const FLAGS={
  unread:'Чтение не подтверждено',
  severalReadings:'Чтение выбрано автоматически',
  oddReading:'Чтения нет в статье',
  oddArticle:'В статье другие кандзи',
  author:'Чтение от автора'
};
const QUEUE=['rule','idiom','likely','list','gap','noArticle','unread','oddReading','oddArticle'];

// Loads code and data of one build. fetch is replaced by reading files, nothing leaves the computer.
export async function openBuild(dir) {
  const dist=path.resolve(dir), at=f=>path.join(dist,f), text=f=>fs.readFileSync(at(f),'utf8');
  const load=f=>import(pathToFileURL(at('js/'+f)).href);
  const [store,study,context,practice,analyzer,db]=await Promise.all(
    ['dict.js','study-engine.js','context-helper.js','practice.js','jp-analyzer.js','db.js'].map(load));
  const network=globalThis.fetch;
  globalThis.fetch=async u=>new Response(fs.readFileSync(at(u)));
  // Builds up to v21.12 keep the index of earlier places under another name.
  const history='data/'+(store.HISTORY_FILE || 'novel-history.json.gz');
  const dict=new store.DictionaryStore();
  try { await dict.init(); } finally { globalThis.fetch=network; }
  // The heading of the card takes its reading from this line of the app.
  const heading=text('js/app.js').match(/const dispRead = ([^\n]+);/);
  if (!heading) throw Error('Reading line of app.js moved, update audit-chapter.mjs');
  return {dist,dict,...analyzer,...context,...practice,...study,settings:db.DEFAULT_SETTINGS,
    version:text('sw.js').match(/mt-jp-reader-(v[\d.]+)/)?.[1] || '?',
    headingReading:new Function('tok','entry','gl','isKanaGrammarToken','return '+heading[1]),
    chapter:id=>JSON.parse(text('data/chapters/'+id+'.json')),
    history,historyBytes:fs.statSync(at(history)).size};
}

export function auditChapter(app,id,chapter=app.chapter(id)) {
  const {dict,hasKanji,katakanaToHiragana:hira,briefSense,selectedSense,analyzeWordContext}=app;
  const rows=[], errors=[], checks=[];
  // An error breaks a rule of the app. A check needs a look: the text may still be fine.
  const add=(list,kind,x,detail)=>list.some(y=>y.kind===kind && y.p===x.p && y.t===x.t) || list.push({kind,p:x.p,t:x.t,s:x.s,detail});
  const error=(...a)=>add(errors,...a), check=(...a)=>add(checks,...a);
  const signs=s=>[...s].filter(hasKanji);

  for (const [p,para] of chapter.paragraphs.entries()) for (const [t,tok] of para.t.entries()) {
    if (tok.p) continue;
    const han=hasKanji(tok.s), entry=dict.getEntry(tok.d), gl=dict.getGlossary(tok.g || tok.s), idiom=dict.getIdiom(tok.idm);
    // Same arguments as inspectToken in app.js.
    const ctx=analyzeWordContext({tok,entry,para,tIdx:t,idiom,glossary:gl});
    const sense=selectedSense(ctx,entry), preview=app.readingPreview(ctx,entry,tok,para,t);
    const grammar=!han && ['prt','aux-v','aux','conj','int','suf'].includes(entry?.pos);
    const category=gl ? 'glossary' : !entry ? idiom ? 'idiom' : 'noArticle' : ctx.phraseHint ? 'phrase'
      : sense ? tok.reviewSense ? 'checked' : idiom && ctx.contextGlosses[0]===idiom.meaning_ru ? 'idiom'
        : entry.ru.length===1 ? 'single' : 'rule'
      : !preview ? 'gap' : preview.label.startsWith('Вероятный') ? 'likely' : 'list';
    const reading=app.headingReading(tok,entry,gl,grammar), warning=app.automaticReadingWarning(tok,dict);
    const flags=[];
    if (han) {
      if (tok.uncertain || !reading && !tok.r) flags.push('unread');
      else if (warning && !gl) flags.push('severalReadings');
      if (tok.author) flags.push('author');
      else if (entry && !gl && !tok.b && !tok.uncertain && tok.r && ![entry.r,...entry.ra || []].some(r=>hira(r)===hira(tok.r))) flags.push('oddReading');
      if (entry && !gl && !entry.k?.some(k=>signs(k).join('')===signs(tok.s).join(''))) flags.push('oddArticle');
    }
    const row={p,t,s:tok.s,r:tok.uncertain ? '' : tok.r || '',b:tok.b || '',d:tok.d || '',han,grammar,category,flags,tok,
      shown:sense || tok.hint || preview?.lines.join(' / ') || gl?.meaning_ru || '',
      phrase:para.t.slice(Math.max(0,t-3),t+4).map(x=>x.s).join('')};
    // A quiz asks for the same sense. An expression or a term may replace the dictionary answer, never add one.
    row.answer=briefSense(selectedSense(analyzeWordContext({tok,entry,para,tIdx:t}),entry)) && briefSense(sense);
    rows.push(row);

    // The card this tap would save, and the task made of it.
    const card=app.lookupWordCard({id:tok.d || (tok.g ? 'g:'+tok.g : 's:'+tok.s),tok,entry,glossary:gl,chapterId:id,pIdx:p,para,tIdx:t,now:0},dict);
    const task=card && app.studyCard(card,dict);
    if (tok.hint && tok.reviewSense) error('подсказка и выбранный смысл вместе',row,tok.reviewSense);
    if (tok.hint && (card?.ru || task?.ru)) error('часть выражения стала ответом карточки',row,card.ru || task.ru);
    if (tok.reviewSense && !sense) error('выбранный смысл не показан',row,tok.reviewSense);
    if (!tok.hint && task?.ru && task.ru!==briefSense(sense) && task.ru!==briefSense(gl?.meaning_ru))
      (idiom && !tok.reviewSense ? check : error)('карточка спросит не то, что показано',row,'спросит «'+task.ru+'», показано «'+(sense || CATEGORIES[category])+'»');
    if (han && card && hira(card.reading || '')!==hira(row.r || (!tok.uncertain && !tok.b && reading) || '')) error('карточка берёт другое чтение',row,card.reading);
    if (han && tok.uncertain && task) error('задание с неподтверждённым чтением',row,task.reading);
  }

  // Every question the app could build here: parts read for the first time, then a review of the whole chapter.
  const chIdx=dict.manifest.chapters.findIndex(c=>c.id===id);
  const now=Date.UTC(2026,0,1), settings={...app.settings,checkpointOnly:true,lastChapterId:id,
    readScope:new Map([[id,new Set(chapter.paragraphs.keys())]])};
  const parts=app.computeAdaptiveChapterParts(chapter,dict.kanjiMap,new Map(),null,{targetNewKanji:settings.partKanjiTarget,skipJlpt:0});
  const due=new Map([...new Set(rows.flatMap(r=>signs(r.s)))]
    .map(ch=>[ch,{ch,status:'learning',nextReviewAt:now-1,firstChapterId:id,firstPartStart:0}]));
  const places=new Map(dict.novelHistory.studyPairs.map(([w,r,,c,p,,,alone])=>[w+'|'+r,{first:[c,p],alone}]));
  const decks=[...parts.map(part=>[part,app.buildPartQuizDeck({chapter,part,dict,kanjiStates:new Map(),settings,now})]),
    [null,app.buildSrsReviewDeck({dict,kanjiStates:due,limit:Infinity,settings,now})]];
  let questions=0, traced=0;
  for (const [part,deck] of decks) for (const q of new Set([...deck.groups || [],...deck.questions])) {
    questions++;
    const word=q.word || q.transferWord, reading=hira(q.wordReading || q.transferReading || '');
    const told=/meaning/.test(q.type) ? q.correct : q.wordMeaning, place=places.get(word+'|'+reading);
    // A word that came first inside an expression is asked by its first place on its own.
    const [c,p]=q.sourceOrigin==='part' ? [chIdx] : told && place?.alone?.length ? place.alone : place?.first || [];
    if (c!==chIdx) continue; // From another chapter, audited there.
    let from=rows.filter(r=>r.s===word && (p===undefined ? r.p>=part.start && r.p<part.end : r.p===p));
    if (q.phrase && from.some(r=>r.phrase===q.phrase)) from=from.filter(r=>r.phrase===q.phrase);
    if (!from.length) continue; // Only inside a longer word.
    traced++;
    const read=from.filter(r=>!r.tok.uncertain && hira(r.r)===reading);
    if (!read.length) error('вопрос с чтением, которого нет в тексте',from[0],reading);
    else if (told && read.every(r=>r.tok.hint)) check('вопрос берёт дословный смысл части выражения',read[0],told+(q.phrase ? ' · вместе с фразой' : ''));
    else if (told && !read.some(r=>r.answer===told)) {
      // The gloss came from the first place of this word in the book. Here another one was chosen, or none.
      const chosen=read.find(r=>r.answer);
      if (chosen) error('вопрос берёт не тот смысл, что выбран',chosen,told+' ≠ '+chosen.answer);
      else check('вопрос берёт смысл из другого места',read[0],told);
    }
    else if (told && read.every(r=>r.category==='glossary' && r.answer!==briefSense(r.shown))) check('вопрос не учитывает глоссарий',read[0],told);
  }
  // Words offered before the chapter are saved with their meaning.
  for (const w of app.chapterPlan(chapter,dict,new Map(),(tok,entry)=>entry?.id || 's:'+tok.s).top) {
    const from=rows.filter(r=>r.han && r.d===w.id && (r.b || r.s)===w.surface);
    if (from.length && from.every(r=>r.tok.hint)) check('подготовка к главе берёт дословный смысл части выражения',from[0],w.ru);
  }

  const count=(list,names,test)=>Object.fromEntries(Object.keys(names).map(k=>[k,list.filter(r=>test(r,k)).length]));
  const kanji=rows.filter(r=>r.han), kana=rows.filter(r=>!r.han && !r.grammar);
  const byCategory=(r,k)=>r.category===k;
  return {id,rows,errors,checks,
    summary:{id,version:app.version,kanjiWords:kanji.length,categories:count(kanji,CATEGORIES,byCategory),
      // The text does not change, so this denominator survives joining and splitting of words.
      kanjiSigns:kanji.reduce((n,r)=>n+signs(r.s).length,0),
      signs:Object.fromEntries(Object.keys(CATEGORIES).map(k=>[k,kanji.reduce((n,r)=>n+(r.category===k ? signs(r.s).length : 0),0)])),
      flags:count(kanji,FLAGS,(r,k)=>r.flags.includes(k)),
      kanaWords:kana.length,kana:count(kana,CATEGORIES,byCategory),
      parts:parts.length,questions,traced,errors:errors.length,checks:checks.length,
      cardFixes:dict.novelHistory.reviewed.filter(r=>r.chapter===chIdx).length}};
}

// Reviewing meanings must leave the text and the author's own readings alone.
export function sameText(before,after) {
  const text=c=>c.paragraphs.map(p=>p.t.map(t=>t.s).join('')).join('\n');
  const ruby=c=>JSON.stringify(c.paragraphs.map(p=>p.t.filter(t=>t.author).map(t=>[t.s,t.r])));
  return {text:text(before)===text(after),author:ruby(before)===ruby(after)};
}

async function main(argv) {
  const ids=argv.filter(a=>!a.startsWith('--')), option=name=>{
    const hit=argv.find(a=>a===name || a.startsWith(name+'='));
    return hit && (hit.slice(name.length+1) || true);
  };
  const unknown=argv.filter(a=>a.startsWith('--') && !/^--(?:(?:dist|base)=.+|list(?:=.+)?|json)$/.test(a));
  if (!ids.length || unknown.length) throw Error((unknown.length ? 'Unknown option '+unknown.join(' ')+'\n' : '')+
    'Usage: node scripts/audit-chapter.mjs mt-218 [mt-219 ...] [--dist=DIR] [--base=DIR] [--list[=category,...|all]] [--json]');
  const app=await openBuild(option('--dist') || path.join(ROOT,'dist')), base=option('--base') && await openBuild(option('--base'));
  for (const id of ids) if (!app.dict.manifest.chapters.some(c=>c.id===id)) throw Error('No such chapter in the build: '+id);
  const wanted=option('--list'), names={...CATEGORIES,...FLAGS};
  const list=wanted===true ? QUEUE : wanted==='all' ? Object.keys(names) : wanted ? wanted.split(',') : [];
  for (const k of list) if (!names[k]) throw Error('Unknown category '+k+'. Known: '+Object.keys(names).join(', '));

  const done=ids.map(id=>({now:auditChapter(app,id),was:base && auditChapter(base,id),same:base && sameText(base.chapter(id),app.chapter(id))}));
  if (option('--json')) {
    console.log(JSON.stringify(done.map(({now,was,same})=>({...now.summary,errorList:now.errors,checkList:now.checks,...(was && {base:was.summary,same})})),null,1));
  } else for (const {now,was,same} of done) {
    const a=now.summary, b=was?.summary, line=(name,get)=>console.log('  '+name.padEnd(32)+(b ? String(get(b)).padStart(12)+' → ' : '')+String(get(a)).padStart(12));
    console.log(`\n${a.id} · ${b ? b.version+' → ' : ''}${a.version}`);
    line('Слов с кандзи (в них знаков)',s=>s.kanjiWords+' ('+s.kanjiSigns+')');
    for (const [k,name] of Object.entries(CATEGORIES)) line(name,s=>s.categories[k]+' ('+s.signs[k]+')');
    line('= один смысл, без глоссария',s=>s.categories.checked+s.categories.single+s.categories.rule+s.categories.idiom);
    console.log('  Чтения слов с кандзи, могут пересекаться');
    for (const [k,name] of Object.entries(FLAGS)) line(name,s=>s.flags[k]);
    console.log('  Слова каной без частиц и служебных');
    line('Всего',s=>s.kanaWords);
    for (const [k,name] of Object.entries(CATEGORIES)) if (a.kana[k] || b?.kana[k]) line(name,s=>s.kana[k]);
    console.log('  Вопросы и карточки');
    line('Построено (прослежено до места)',s=>s.questions+' ('+s.traced+')');
    line('Ошибок',s=>s.errors);
    line('Мест проверить',s=>s.checks);
    line('Исправлений старых карточек',s=>s.cardFixes);
    if (same) console.log('  Текст '+(same.text ? 'совпадает' : 'ИЗМЕНИЛСЯ')+', авторские чтения '+(same.author ? 'совпадают' : 'ИЗМЕНИЛИСЬ'));
    // Same word with the same trouble goes on one line.
    const lines=new Map();
    for (const [mark,found] of [['ОШИБКА',now.errors],['проверить',now.checks]]) for (const x of found) {
      const key=['  '+mark,x.kind,x.s,x.detail].join('\t');
      lines.set(key,(lines.get(key) || '')+' p'+x.p+':t'+x.t);
    }
    for (const [key,at] of lines) console.log(key+'\t'+at.trim());
    if (list.length) console.log(['категория','глава','p','t','слово','чтение','форма от','статья','фраза','что показано'].join('\t'));
    for (const k of list) for (const r of now.rows) if (r.han && (r.category===k || r.flags.includes(k)))
      console.log([k,a.id,r.p,r.t,r.s,r.r,r.b,r.d,r.phrase.replace(/\s+/g,' '),r.shown.replace(/\s+/g,' ')].join('\t'));
  }
  const limit=historyLimit();
  if (!option('--json')) console.log(`\n${app.history}: ${app.historyBytes} из ${limit} байт, свободно ${limit-app.historyBytes}`+
    (base ? `, было ${base.historyBytes}` : '')+'\nЭто подсчёт данных. Верность переводов он не проверяет.');
  // Errors stop a script. Remaining work and places to check do not.
  if (done.some(({now,same})=>now.errors.length || same && !(same.text && same.author))) process.exitCode=1;
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(e=>{ console.error(e.message); process.exitCode=2; });
