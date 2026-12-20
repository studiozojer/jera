import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { JeraClient, intentId } from '../scripts/client.mjs';
import { lexicons } from '../contracts/registry.mjs';
import { backendDirectory } from '../scripts/backend-location.mjs';
import { evaluateView } from '../views/evaluate.mjs';
import { snapbackSnapshot } from '../views/sources.mjs';

const root = new URL('../', import.meta.url).pathname, cli = resolve(root, 'node_modules/.bin/snapback4');
const {ref,digest} = lexicons[0], lexicon = {ref,digest};
const view = {schemaVersion:1,id:'studio-work',version:1,sources:['network','notes'],select:{lexicons:[]},presentation:{order:'newest-first',group:'thread'},compose:{destination:'network',audience:'circle',lexicons:[lexicon],defaultLexicon:ref}};
async function temporary(t) {
  const dir=await realpath(await mkdtemp(resolve(tmpdir(),'jera-views-')));
  t.after(()=>rm(dir,{recursive:true,force:true}));return dir;
}
async function start(dir) {
  const child=spawn(cli,['dev','--port','0','--no-watch'],{cwd:dir,stdio:['ignore','pipe','pipe']});
  let output='',errors='';child.stderr.on('data',d=>errors+=d);
  const url=await new Promise((yes,no)=>{
    const timer=setTimeout(()=>{child.kill();no(new Error(errors||'Server timed out'));},30000);
    child.once('error',e=>{clearTimeout(timer);no(e);});
    child.once('exit',code=>{clearTimeout(timer);no(new Error(`Store exited ${code}: ${errors}`));});
    child.stdout.on('data',d=>{output+=d;const match=output.match(/http:\/\/127\.0\.0\.1:\d+/);if(match){clearTimeout(timer);yes(match[0]);}});
  });
  return {url,async stop(){const done=once(child,'exit');child.kill();await done;}};
}

test('real store: mixed sources, RLS, exact payloads, deletion, revocation and restart', {timeout:120000},async t=>{
  const dir=await temporary(t);await mkdir(resolve(dir,'snapback'));await mkdir(resolve(dir,'notes'));
  await copyFile(resolve(backendDirectory(), 'snapback/schema.q'),resolve(dir,'snapback/schema.q'));
  const server=await start(dir);t.after(()=>server.stop());
  const serviceToken=execFileSync(cli,['token','--service','atproto-auth'],{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const service=new JeraClient(server.url,serviceToken), people=[];
  for(const letter of ['a','b','c']){
    const did='did:plc:'+letter.repeat(24), {session}=await service.request('/auth/session',{principal:did,days:1});
    people.push({did,token:session.token,client:new JeraClient(server.url,session.token)});
  }
  const [owner,reader,outsider]=people;
  const audience=(await owner.client.mutate('ensureAudience',{})).result.id;
  await owner.client.mutate('setAudienceMember',{audience,principal:reader.did,access:'read'});
  const post=(await owner.client.mutate('publishPost',{intent:intentId(),body:'Shared source',visibility:'private',audience,parent:null})).result;
  const personal=(await owner.client.mutate('createAudience',{name:'Only me',kind:'owner'})).result.id;
  await owner.client.mutate('publishPost',{intent:intentId(),body:'Owner secret',visibility:'private',audience:personal,parent:null});
  const payload={purpose:'reflect',body:'An exact structured source ♍︎ ♍️',references:[{uri:'repo:notes/source.yao',revision:'rev1'}]};
  const structured=(await service.mutate('commitStructuredPost',{author:owner.did,intent:intentId(),body:payload.body,audience,parent:null,lexicon:ref,lexiconDigest:digest,payloadJson:JSON.stringify(payload),draftDevice:null,draftRevision:null,draftScope:null})).result;
  await writeFile(resolve(dir,'notes/idea.yao'),'Local source');
  const config={reader:reader.did,sources:{network:{type:'snapback',origin:server.url,principal:reader.did,tokenEnv:'JERA_VIEW_TOKEN'},notes:{type:'folder',root:resolve(dir,'notes')}},audiences:{circle:{source:'network',id:audience}}};
  const env={JERA_VIEW_TOKEN:reader.token};
  let run=await evaluateView(view,config,null,env);
  assert.deepEqual(run.output.sources.map(s=>s.state),['complete','complete']);
  assert.equal(run.output.records.length,3);
  assert.ok(!JSON.stringify(run.output).includes('Owner secret'));
  assert.deepEqual(run.output.records.find(r=>r.id===structured.id).record.payload,payload);
  assert.equal(run.output.writing.audienceId,audience);
  const publicOnly=await evaluateView({...view,select:{lexicons:[],visibility:'public'}},config,null,env);
  assert.deepEqual(publicOnly.output.records,[],'Public view excludes authorized private posts and local files');
  const first=run.checkpoint;
  const narrowed=await evaluateView({...view,select:{lexicons:[lexicon]}},config,null,env);
  assert.equal(narrowed.output.records.length,1);assert.equal(narrowed.output.records[0].id,structured.id);
  run=await evaluateView(view,config,JSON.parse(JSON.stringify(first)),env);assert.deepEqual(run.output.changes,[]);
  await owner.client.mutate('deletePost',{id:post.id});
  run=await evaluateView(view,config,first,env);
  assert.equal(run.output.records.find(r=>r.id===post.id).deleted,true);assert.equal(run.output.changes.length,1);
  const tombstone=run.checkpoint;
  await owner.client.mutate('removeAudienceMember',{audience,principal:reader.did});
  run=await evaluateView(view,config,tombstone,env);
  assert.equal(run.output.records.length,1);assert.equal(run.output.changes.filter(c=>c.kind==='withdraw').length,2);
  assert.ok(!JSON.stringify(run.output).includes(payload.body));
  const mismatch=await evaluateView(view,config,first,{JERA_VIEW_TOKEN:outsider.token});
  assert.deepEqual(mismatch.output.sources[0],{source:'network',state:'unavailable'});
  assert.equal(mismatch.output.records.length,1);assert.deepEqual(mismatch.checkpoint.sources.network,first.sources.network);
  assert.ok(!JSON.stringify(mismatch.output).includes(payload.body));
  const noToken=await evaluateView(view,config,first,{});assert.equal(noToken.output.sources[0].state,'unavailable');
  assert.deepEqual(noToken.output.changes,[]);
  // Walk beyond one query page; complete means the page is authoritative,
  // while next represents ordinary pagination, not a failed scan.
  await owner.client.mutate('setAudienceMember',{audience,principal:reader.did,access:'read'});
  for(let i=0;i<101;i++) await owner.client.mutate('publishPost',{intent:intentId(),body:`Page row ${i}`,visibility:'private',audience,parent:null});
  const paged=await snapbackSnapshot('network',config.sources.network,env);
  assert.equal(paged.length,103);assert.equal(new Set(paged.map(r=>r.key)).size,103);
  // Fault-inject only the second page of a real store read. Partial results
  // must not become a snapshot or retire records from the previous checkpoint.
  let truncate=false;
  const proxy=createServer(async(req,res)=>{
    const chunks=[];for await(const part of req)chunks.push(part);
    const body=Buffer.concat(chunks), args=JSON.parse(body).args;
    const response=await fetch(server.url+req.url,{method:'POST',headers:{authorization:req.headers.authorization,'content-type':'application/json'},body});
    const result=await response.json();
    if(truncate && req.url==='/q/postsList' && args?.c)result.complete=false;
    res.writeHead(response.status,{'content-type':'application/json'});res.end(JSON.stringify(result));
  });
  await new Promise(done=>proxy.listen(0,'127.0.0.1',done));
  t.after(()=>new Promise(done=>{proxy.closeAllConnections();proxy.close(done);}));
  const interruptedConfig={...config,sources:{...config.sources,network:{...config.sources.network,origin:`http://127.0.0.1:${proxy.address().port}`}}};
  const beforeInterruption=await evaluateView(view,interruptedConfig,null,env);
  assert.equal(beforeInterruption.output.sources[0].state,'complete');
  truncate=true;
  const interrupted=await evaluateView(view,interruptedConfig,beforeInterruption.checkpoint,env);
  assert.equal(interrupted.output.sources[0].state,'unavailable');assert.equal(interrupted.output.records.length,1);
  assert.deepEqual(interrupted.output.changes,[]);assert.deepEqual(interrupted.checkpoint,beforeInterruption.checkpoint);
  truncate=false;
  const resumed=await evaluateView(view,interruptedConfig,interrupted.checkpoint,env);
  assert.equal(resumed.output.sources[0].state,'complete');assert.deepEqual(resumed.output.changes,[]);
  await owner.client.mutate('removeAudienceMember',{audience,principal:reader.did});
  const definitionPath=resolve(dir,'view.json'),bindingsPath=resolve(dir,'bindings.json'),checkpointPath=resolve(dir,'checkpoint.json');
  await writeFile(definitionPath,JSON.stringify(view));await writeFile(bindingsPath,JSON.stringify(config));
  const observe=()=>JSON.parse(execFileSync(process.execPath,[resolve(root,'scripts/view.mjs'),definitionPath,bindingsPath,checkpointPath],{env:{...process.env,...env},encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  assert.equal(observe().records.length,1);assert.deepEqual(observe().changes,[]);
  const saved=JSON.parse(await readFile(checkpointPath,'utf8'));assert.ok(saved.sources.notes);
  await writeFile(checkpointPath+'.lock','');
  assert.throws(observe,'a concurrent observer must not overwrite the checkpoint');
});

test('agent graph: distinct actors, pinned private citations, replay, deletion and revocation', async t => {
  const { graphRequest } = await import('../graph/api.mjs');
  const { createHandler } = await import(resolve(backendDirectory(), 'auth/service.mjs'));
  const dir = await temporary(t);
  await mkdir(resolve(dir, 'snapback'));
  await copyFile(resolve(backendDirectory(), 'snapback/schema.q'), resolve(dir, 'snapback/schema.q'));
  const server = await start(dir);
  t.after(() => server.stop());
  const serviceToken = execFileSync(cli, ['token', '--service', 'atproto-auth'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const service = new JeraClient(server.url, serviceToken);
  // Same origin as production. Forward read queries to the disposable store.
  // Only OAuth restoration is simulated. The publication handler is real.
  const publish = createHandler({ client: { restore: async did => ({ did }) }, store: {},
    publicOrigin: server.url, callbacks: [], snapbackOrigin: server.url, serviceToken });
  const gateway = createServer(async (req, res) => {
    if (!req.url.startsWith('/q/')) return publish(req, res);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = await fetch(server.url + req.url, { method: 'POST', body: Buffer.concat(chunks),
      headers: { authorization: req.headers.authorization, 'content-type': 'application/json' } });
    res.writeHead(reply.status); res.end(await reply.text());
  });
  gateway.listen(0, '127.0.0.1'); await once(gateway, 'listening');
  t.after(() => new Promise(done => gateway.close(done)));
  const origin = 'http://127.0.0.1:' + gateway.address().port;
  async function actor(letter) {
    const did = 'did:plc:' + letter.repeat(24);
    const { session } = await service.request('/auth/session', { principal: did, days: 1 });
    return { did, token: session.token, client: new JeraClient(server.url, session.token) };
  }
  const owner = await actor('a'), agent = await actor('b'), peer = await actor('c');
  const audience = (await owner.client.mutate('ensureAudience', {})).result.id;
  const add = (who, access) => owner.client.mutate('setAudienceMember', { audience, principal: who.did, access });
  await add(agent, 'reply');
  await add(peer, 'read');
  const parent = (await owner.client.mutate('publishPost', { intent: intentId(), body: 'First idea',
    visibility: 'private', audience, parent: null })).result;
  await owner.client.mutate('publishPost', { intent: intentId(), body: 'Shared outside', visibility: 'public',
    audience: null, parent: null });

  const note = '---\nid: study/one\n---\nNever copy this text';
  async function reader(who) {
    const root = resolve(dir, who.did.slice(-1));
    await mkdir(root); await writeFile(resolve(root, 'source.爻'), note);
    const config = { bindings: { reader: who.did, sources: {
      network: { type: 'snapback', origin, principal: who.did, tokenEnv: 'SESSION' },
      notes: { type: 'folder', root },
    }, audiences: { circle: { source: 'network', id: audience } } }, share: { notes: ['circle'] } };
    const run = (op, arg) => graphRequest(config, op, arg, { SESSION: who.token });
    return { config, run, find: async text => (await run('search', { text })).hits[0]?.ref };
  }
  const a = await reader(agent), b = await reader(peer);
  const source = await a.find('study/one');
  const root = await a.find('First idea'), outside = await a.find('Shared outside');
  const request = { parent: root, body: 'Consider this source', links: [{ relation: 'extends', ref: source }] };
  await assert.rejects(a.run('prepare', { ...request, parent: outside }), /private destination/);
  await assert.rejects(a.run('prepare', { ...request, links: [{ relation: 'supports', ref: outside }] }), /same post audience/);
  const destinations = a.config.bindings.audiences;
  a.config.bindings.audiences = {};
  await assert.rejects(a.run('prepare', { ...request, links: [] }), /private destination/);
  a.config.bindings.audiences = destinations;
  const { plan } = await a.run('prepare', request);
  const altered = structuredClone(plan);
  altered.request.body = 'After review';
  await assert.rejects(a.run('publish', altered), { code: 'PLAN_CHANGED' });
  assert.equal(plan.preview.author, agent.did);
  assert.equal(plan.preview.audience, audience);
  assert.equal(await b.find('Consider'), undefined);
  a.config.share.notes = [];
  await assert.rejects(a.run('publish', plan), /not granted/);
  a.config.share.notes = ['circle'];
  await assert.rejects(b.run('publish', plan), /context changed/);
  const { plan: refused } = await b.run('prepare', request);
  await assert.rejects(b.run('publish', refused), { code: 'AUDIENCE_UNAVAILABLE' });
  const { receipt } = await a.run('publish', plan);
  assert.equal(receipt.author, agent.did);
  assert.equal(receipt.parent, parent.id);
  assert.deepEqual((await a.run('publish', plan)).receipt, receipt);
  const reply = await b.find('Consider');
  assert.deepEqual(receipt.ref, reply);
  const { record } = await b.run('read', reply);
  assert.equal(record.author, agent.did);
  assert.equal(record.payload.references[0].revision, source.revision);
  for (const hidden of ['source.爻', 'study/one', 'Never copy', dir]) assert.ok(!JSON.stringify(record).includes(hidden));
  const { links } = await b.run('links', reply);
  assert.deepEqual(links.map(l => l.relation), ['reply', 'extends']);
  assert.deepEqual((await b.run('links', source)).links[0].from, reply);
  await writeFile(resolve(dir, 'b/source.爻'), note + ' changed');
  const stale = (await a.run('links', reply)).links.find(link => link.relation === 'extends');
  assert.deepEqual(stale.to, source);
  assert.equal(stale.current.id, source.id);
  assert.notEqual(stale.current.revision, source.revision);
  await assert.rejects(a.run('publish', plan), /revision changed/);
  // A word is an addressable starting point, even if nobody agrees on its definition.
  const host = await reader(owner);
  const post = async (who, request) => {
    const { plan } = await who.run('prepare', request);
    return (await who.run('publish', plan)).receipt;
  };
  const word = { destination: 'circle', body: 'Provenance', links: [] };
  await post(host, word);
  const concept = await a.find('Provenance');
  await post(host, word);
  const words = (await a.run('search', { text: 'Provenance' })).hits;
  assert.equal(words.length, 2);
  assert.notEqual(words[0].ref.id, words[1].ref.id);
  const description = { parent: concept, links: [{ relation: 'describes', ref: concept }] };
  await post(a, { ...description, body: 'How an idea got here' });
  await post(host, { ...description, body: 'A record of who contributed' });
  await post(a, { parent: concept, body: 'A passing remark', links: [] });
  const fromPhrase = await b.run('search', { text: 'idea got here' });
  assert.equal(fromPhrase.describes.length, 1);
  assert.deepEqual(fromPhrase.describes[0].subject.ref, concept);
  assert.equal(fromPhrase.describes[0].edge.author, agent.did);
  assert.equal((await b.run('search', { text: 'passing remark' })).describes.length, 0);
  const related = (await b.run('links', concept)).links;
  assert.deepEqual(new Set(related.filter(e => e.relation === 'describes').map(e => e.author)),
    new Set([owner.did, agent.did]));
  assert.equal(related.filter(e => e.kind === 'thread').length, 3);
  await owner.client.mutate('removeAudienceMember', { audience, principal: peer.did });
  assert.equal((await b.run('search', { text: 'idea got here' })).describes.length, 0);
  assert.equal((await b.run('links', source)).links.length, 0);
  await assert.rejects(b.run('read', reply), /unavailable/);
  await agent.client.mutate('deletePost', { id: receipt.post });
  assert.equal(await a.find('Consider'), undefined);
  assert.equal((await a.run('links', root)).links.length, 0);
});
