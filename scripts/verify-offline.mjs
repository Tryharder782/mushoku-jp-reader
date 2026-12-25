// Simulate a cache upgrade and a subsequent disconnected fetch in Node.
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
import {DictionaryStore,HISTORY_FILE} from '../dist/js/dict.js';
import {readHistory} from './history-format.mjs';
import {simResponse,takeResponse,storedResponse} from './sim-response.mjs';

const origin='https://reader.test';
const url=x=>new URL(x.url || x,origin).href;
const distSw=fs.readFileSync('dist/sw.js','utf8');
assert.equal(distSw,fs.readFileSync('app/sw.js','utf8'),'dist/sw.js must match app/sw.js (run npm run build)');

function createSim({withResponse=false}={}) {
  const stores=new Map();
  const caches={
    async keys(){return [...stores.keys()]},
    async delete(k){return stores.delete(k)},
    async open(k){
      if (!stores.has(k)) stores.set(k,new Map());
      const map=stores.get(k);
      return {
        async keys(){return [...map.keys()].map(u=>new Request(u))},
        async match(req){return storedResponse(map.get(url(req)))},
        async put(req,res){map.set(url(req),await takeResponse(res))}
      };
    },
    async match(req){
      for (const map of stores.values()) if (map.has(url(req))) return storedResponse(map.get(url(req)));
    }
  };
  const handlers={};
  const self={location:{origin},clients:{claim(){}},skipWaiting(){},addEventListener(k,h){handlers[k]=h}};
  let online=true;
  const fetchedPaths=[];
  const fetch=async req=>{
    const pathname=new URL(url(req)).pathname;
    fetchedPaths.push(pathname);
    if (!online) throw Error('offline');
    return simResponse(fs.readFileSync('dist'+(pathname==='/'?'/index.html':pathname)));
  };
  const sandbox={self,caches,fetch,URL,
    Request:class extends Request {constructor(req,opts){super(url(req),opts)}}};
  if (withResponse) sandbox.Response=Response;
  vm.runInNewContext(distSw,sandbox);
  async function runLifecycle(step) {
    let work;
    handlers[step]({waitUntil:p=>{work=p}});
    await work;
  }
  async function request(file,{mode='cors'}={}) {
    const req=new Request(url(file));
    Object.defineProperty(req,'mode',{value:mode});
    let promise;
    const waits=[];
    const ev={request:req,respondWith:p=>{promise=p}};
    if (withResponse) ev.waitUntil=p=>{waits.push(Promise.resolve(p))};
    handlers.fetch(ev);
    const response=await promise;
    await Promise.all(waits);
    assert(response?.ok,file);
    return Buffer.from(await response.arrayBuffer());
  }
  return {stores,caches,fetchedPaths,runLifecycle,request,setOnline(v){online=v}};
}

// 1. Online upgrade & legacy migration: untouched mt-220 stays preserved, affected mt-218 updates to fresh dist,
// uncached mt-219 is not downloaded proactively, and DictionaryStore boots purely from offline cache.
{
  const sim=createSim();
  const old=await sim.caches.open('mt-jp-reader-v21.7');
  await old.put('./data/chapters/mt-218.json',new Response('saved chapter 218'));
  await old.put('./data/chapters/mt-220.json',new Response('saved chapter 220'));
  await old.put('./data/novel-history.json.gz',new Response('outdated'));
  await sim.runLifecycle('install');
  await sim.runLifecycle('activate');
  assert(!sim.stores.has('mt-jp-reader-v21.7'));
  assert(sim.fetchedPaths.includes('/data/chapters/mt-218.json'),'affected cached mt-218 must refresh online');
  assert(!sim.fetchedPaths.includes('/data/chapters/mt-220.json'),'untouched mt-220 must not be re-fetched');
  assert(!sim.fetchedPaths.includes('/data/chapters/mt-219.json'),'uncached mt-219 must not be fetched proactively');
  await sim.request('data/chapters/mt-219.json');
  sim.setOnline(false);
  assert.equal((await sim.request('data/chapters/mt-220.json')).toString(),'saved chapter 220');
  assert((await sim.request('data/chapters/mt-218.json')).equals(fs.readFileSync('dist/data/chapters/mt-218.json')),'data/chapters/mt-218.json');
  for (const file of ['index.html','js/app.js','js/context-helper.js','data/'+HISTORY_FILE,
    'data/word-positions.json.gz','data/chapters/mt-219.json']) {
    assert((await sim.request(file)).equals(fs.readFileSync('dist/'+file)),file);
  }
  const positions=JSON.parse(gunzipSync(await sim.request('data/word-positions.json.gz')));
  assert.equal(positions['1498190|赴く|おもむく'].length,17);
  // The reader starts from this cache alone and restores the whole index of earlier places.
  globalThis.fetch=async u=>new Response(await sim.request(u.replace('./','')));
  const dict=new DictionaryStore();
  await dict.init();
  assert.deepEqual(dict.novelHistory,{...readHistory('dist/data'),positions});
}

// 2. Offline during activate: both affected mt-218 and untouched mt-220 are preserved without losing offline text;
// once online returns on a later navigation, mt-218 updates to fresh dist while untouched mt-220 still stays intact.
{
  const sim=createSim({withResponse:true});
  const old=await sim.caches.open('mt-jp-reader-v21.7');
  await old.put('./data/chapters/mt-218.json',new Response('saved chapter 218 offline'));
  await old.put('./data/chapters/mt-220.json',new Response('saved chapter 220 offline'));
  await old.put('./data/novel-history.json.gz',new Response('outdated'));
  await sim.runLifecycle('install');
  sim.setOnline(false);
  await sim.runLifecycle('activate');
  assert(!sim.stores.has('mt-jp-reader-v21.7'));
  assert.equal((await sim.request('data/chapters/mt-218.json')).toString(),'saved chapter 218 offline');
  assert.equal((await sim.request('data/chapters/mt-220.json')).toString(),'saved chapter 220 offline');
  for (const file of ['index.html','js/app.js','data/'+HISTORY_FILE]) {
    assert((await sim.request(file)).equals(fs.readFileSync('dist/'+file)),file);
  }
  sim.setOnline(true);
  await sim.request('./',{mode:'navigate'});
  sim.setOnline(false);
  assert((await sim.request('data/chapters/mt-218.json')).equals(fs.readFileSync('dist/data/chapters/mt-218.json')),'mt-218 must refresh after returning online');
  assert.equal((await sim.request('data/chapters/mt-220.json')).toString(),'saved chapter 220 offline');
}

console.log('Offline simulation passed: upgrade, cached chapters, offline preservation, lookup index.');
