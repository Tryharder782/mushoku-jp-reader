// Simulate a cache upgrade and a subsequent disconnected fetch in Node.
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {gunzipSync} from 'node:zlib';
const origin='https://reader.test';
const url=x=>new URL(x.url || x,origin).href;
const stores=new Map();
const caches={
  async keys(){return [...stores.keys()]},
  async delete(k){return stores.delete(k)},
  async open(k){
    if (!stores.has(k)) stores.set(k,new Map());
    const map=stores.get(k);
    return {
      async keys(){return [...map.keys()].map(u=>new Request(u))},
      async match(req){return map.get(url(req))?.clone()},
      async put(req,res){map.set(url(req),res)}
    };
  },
  async match(req){
    for (const map of stores.values()) if (map.has(url(req))) return map.get(url(req)).clone();
  }
};
const handlers={};
const self={location:{origin},clients:{claim(){}},skipWaiting(){},addEventListener(k,h){handlers[k]=h}};
let online=true;
const fetch=async req=>{
  if (!online) throw Error('offline');
  const pathname=new URL(url(req)).pathname;
  return new Response(fs.readFileSync('dist'+(pathname==='/'?'/index.html':pathname)));
};
const old=await caches.open('mt-jp-reader-v21.7');
await old.put('./data/chapters/mt-218.json',new Response('saved chapter'));
await old.put('./data/novel-history.json.gz',new Response('outdated'));
vm.runInNewContext(fs.readFileSync('dist/sw.js','utf8'),{self,caches,fetch,URL,
  Request:class extends Request {constructor(req,opts){super(url(req),opts)}}});
for (const step of ['install','activate']) {
  let work;
  handlers[step]({waitUntil:p=>{work=p}});
  await work;
}
assert(!stores.has('mt-jp-reader-v21.7'));
async function request(file) {
  let promise;
  handlers.fetch({request:new Request(url(file)),respondWith:p=>{promise=p}});
  const response=await promise;
  assert(response?.ok,file);
  return Buffer.from(await response.arrayBuffer());
}
await request('data/chapters/mt-219.json');
online=false;
assert.equal((await request('data/chapters/mt-218.json')).toString(),'saved chapter');
for (const file of ['index.html','js/app.js','js/context-helper.js','data/novel-history.json.gz',
  'data/word-positions.json.gz','data/chapters/mt-219.json']) {
  assert((await request(file)).equals(fs.readFileSync('dist/'+file)),file);
}
const positions=JSON.parse(gunzipSync(await request('data/word-positions.json.gz')));
assert.equal(positions['1498190|赴く|おもむく'].length,17);
console.log('Offline simulation passed: upgrade, cached chapters, lookup index.');
