import type { BlueskyDraft } from './bluesky.ts';
import type { ExperienceMode } from './experience-store.ts';
import { type Composition, type Definition, newComposition, compositionError } from './composition.ts';
// Durable local drafts and posting intents; authoritative records/ACLs live in Snapback.
// The host filesystem is account+origin scoped. A network timeout never means sent.
export type Mode = 'private' | 'public';
export type PostRecord = { id: string; author: string; body: string; deleted: boolean; visibility: Mode; audience: string | null; parent: string | null; root: string | null; at: number; intent: string; lexicon?:string|null; lexiconDigest?:string|null; payloadJson?:string|null };
export type Posting = { intent: string; body: string; visibility: Mode; audience: string | null; parent: string | null; draftDevice?: string; draftRevision?: number; draftScope?: string; composition?:Composition };
export type Draft = { body: string; revision: number; intent: string; sealed: Posting | null; posted?: string; syncedRevision?: number; cloudRevision?: number; composition?:Composition; viewContext?:string; alternatives?:Record<string,Composition> };
type Vault = { version: 1; principal: string; origin: string; mode: Mode; selectedFeed?: ExperienceMode; bluesky?: BlueskyDraft; device: string; drafts: Record<string, Draft> };
export type Files = { readFile(path: string): Promise<ArrayBuffer>; atomicWriteFile(path: string, data: Uint8Array): Promise<unknown>; readdir(path: string): Promise<string[]> };
export type Request = (kind: 'q' | 'm', operation: string, args: Record<string, unknown>, id?: string) => Promise<any>;
const queues = new Map<string, Promise<unknown>>();
export function newIntent(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  // Encode 128 random bits in the server's 26-character Crockford alphabet.
  let value = 0n; for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; let result = '';
  for (let i = 0; i < 26; i++) { result = alphabet[Number(value & 31n)] + result; value >>= 5n; }
  return result;
}
export const draftScope = (viewId: string, parent: string) => parent ? (viewId === 'private' ? `reply:${parent}` : `view:${viewId}:reply:${parent}`) : `root:${viewId}`;
function emptyDraft(): Draft { return { body: '', revision: 0, intent: newIntent(), sealed: null }; }
export class Drafts {
  constructor(private fs: Files, readonly origin: string, readonly principal: string) {
    if (!/^did:(plc|web):/.test(principal)) throw new Error('Sign in before opening drafts.');
  }
  private async path() {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(this.origin + '\n' + this.principal)));
    return 'app:/data/jera-social-' + [...hash].map(x => x.toString(16).padStart(2, '0')).join('') + '.json';
  }
  async use<T>(work: (vault: Vault) => T | Promise<T>, save = false): Promise<T> {
    const path = await this.path();
    const previous = queues.get(path) ?? Promise.resolve();
    // Reserve the queue position synchronously, but await in this answer's
    // async frame. A .then(async work) starts in the settling answer's context
    // on native Exact, where randomness/native calls may already be retired.
    let release!: () => void;
    const next = new Promise<void>(resolve => {release=resolve;});
    queues.set(path, next);
    try {
      await previous.catch(() => undefined);
      const names = await this.fs.readdir('app:/data');
      let vault: Vault = {version:1, principal:this.principal, origin:this.origin, mode:'private', device:newIntent(), drafts:{}};
      const existed=names.includes(path.slice(path.lastIndexOf('/')+1));
      if (existed) {
        vault = JSON.parse(new TextDecoder().decode(await this.fs.readFile(path)));
        if (vault.version !== 1 || vault.principal !== this.principal || vault.origin !== this.origin || !['public','private'].includes(vault.mode) || !vault.drafts || typeof vault.drafts !== 'object') throw new Error('Could not restore this account’s drafts. Existing data was kept.');
      }
      const needsDevice = !vault.device;
      if (needsDevice) vault.device = newIntent();
      const result = await work(vault);
      if (save || needsDevice || !existed) await this.fs.atomicWriteFile(path, new TextEncoder().encode(JSON.stringify(vault)));
      return result;
    } finally {
      release();
      if (queues.get(path) === next) queues.delete(path);
    }
  }
  get(scope: string) { return this.use(v => v.drafts[scope] ?? emptyDraft()); }
  save(scope: string, body: string, revision: number, composition?:Composition) {
    if ([...body].length > 12000 || !Number.isSafeInteger(revision) || revision < 1) throw new Error('Invalid draft.');
    return this.use(v => {
      const old = v.drafts[scope] ?? emptyDraft();
      if (revision <= old.revision) return old;
      if (old.sealed) throw new Error('Confirm the pending post before changing its text.');
      if (revision > old.revision) v.drafts[scope] = {...old, body, revision, composition};
      return v.drafts[scope] ?? old;
    }, true);
  }
  device() { return this.use(v => v.device); }
  // Launch chrome can read the preference without initializing or migrating a vault.
  async rememberedMode(): Promise<ExperienceMode | null> {
    try {
      const vault: Vault = JSON.parse(new TextDecoder().decode(await this.fs.readFile(await this.path())));
      if (vault.version === 1 && vault.origin === this.origin && vault.principal === this.principal &&
          (vault.selectedFeed === 'public' || vault.selectedFeed === 'private' || vault.selectedFeed === 'bluesky')) return vault.selectedFeed;
    } catch { /* A first launch has no saved selection. */ }
    return null;
  }
  mode() { return this.use(v => v.selectedFeed ?? 'bluesky'); }
  setMode(mode: ExperienceMode) {
    if (!['public','private','bluesky'].includes(mode)) throw new Error('Unknown experience.');
    return this.use(v => {v.selectedFeed=mode; if (mode !== 'bluesky') v.mode=mode; return mode;}, true);
  }
}
export async function allRows(request: Request, operation: string, args: Record<string, unknown> = {}) {
  const rows: any[] = [], seen = new Set<string>(); let c: string | null = null;
  do {
    const response = await request('q', operation, {...args, ...(c ? {c} : {})});
    if (!Array.isArray(response.data)) throw new Error('The server did not return a readable page.');
    rows.push(...response.data);
    if (rows.length > 5000) throw new Error('This view needs pagination before more posts can be loaded.');
    c = response.next ?? null;
    if (c) { if (seen.has(c)) throw new Error('The server repeated a page.'); seen.add(c); }
  } while (c);
  return rows;
}

function equalJSON(a:unknown,b:unknown):boolean {
  if(a===b)return true;
  if(!a||!b||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&equalJSON((a as any)[k],(b as any)[k]));
}
export function matchesPublication(post: PostRecord, payload: Posting, principal: string) {
  return typeof post.id==='string' && post.id!=='' && post.author===principal && post.intent===payload.intent &&
    (post.deleted ? post.body==='' : post.body===payload.body) && post.parent===payload.parent &&
    post.visibility===payload.visibility && post.audience===payload.audience && (!payload.composition || (post.lexicon===payload.composition.lexicon.ref && post.lexiconDigest===payload.composition.lexicon.digest && (post.deleted || equalJSON(JSON.parse(post.payloadJson||'null'),payload.composition.payload))));
}

// Opening a writing session is the retirement boundary. A confirmed post is
// retained locally until then; ambiguous/offline publication stays recoverable.
// Keep this lookup behind Request so a future indexer can supply the evidence.
export async function beginDraft(request: Request, drafts: Drafts, mode: Mode, parent: string, viewId: string = mode) {
  const scope=draftScope(viewId,parent), draft=await drafts.get(scope), payload=draft.sealed;
  if (!payload) return draft;
  let post: PostRecord | null;
  try {post=(await request('q','postForIntent',{intent:payload.intent})).data;}
  catch {return draft;}
  if (!post) return draft;
  if (!matchesPublication(post,payload,drafts.principal) || (draft.posted && draft.posted!==post.id)) throw new Error('Could not verify the previous post. Your draft is kept.');
  return drafts.use(v=>{
    const current=v.drafts[scope];
    if (!current || current.sealed?.intent!==payload.intent) return current??emptyDraft();
    const revision=current.revision+1;
    const next: Draft={body:'',revision,intent:newIntent(),sealed:null,syncedRevision:revision,cloudRevision:Math.max(current.cloudRevision||0,(payload.draftRevision||0)+1)};
    v.drafts[scope]=next;
    return next;
  },true);
}

export async function publish(request: Request, drafts: Drafts, mode: Mode, parent: string, revision: number, body?: string, composition?:Composition, publishRecord?:(envelope:unknown)=>Promise<any>, defaultDefinition?:Definition, viewId:string = mode) {
  const scope = draftScope(viewId, parent);
  // Seal the exact payload before sending. A retry after a lost response uses
  // the same intent, audience and bytes, even after a process restart.
  let draft = await drafts.get(scope);
  // Post stays visually stable while autosaves run. On press, persist the exact
  // editor snapshot through the same queue before sealing/sending it. Older queued
  // saves cannot overwrite this revision, and sealed retries retain their payload.
  if (body !== undefined && !draft.sealed) {
    revision=Math.max(1,revision);
    draft=await drafts.save(scope,body,revision,composition);
    if (draft.revision!==revision || draft.body!==body || !equalJSON(draft.composition,composition)) throw new Error('The draft changed before posting. Your text is kept.');
  }
  if (!draft.sealed) {
    if (draft.revision !== revision || !draft.body.trim()) throw new Error('Wait for your draft to finish saving.');
    let audience: string | null = null;
    if (parent) {
      const p = (await request('q', 'postById', {id:parent})).data as PostRecord | null;
      if (!p || p.deleted) throw new Error('This post is no longer available for replies. Your draft is kept.');
      if (p.visibility === 'private') {
        if (mode !== 'private') throw new Error('Replies to private posts must stay private.');
        audience=p.audience;
      }
    }
    if(draft.composition){
      if(draft.composition.audience===''){
        if(mode!=='private')throw new Error('The saved audience does not match this writing context.');
        if(!audience){const result=await request('m','ensureAudience',{},newIntent());if(result.state!=='sent'||!result.result?.id)throw new Error('Could not prepare your Personal audience. Your draft is kept.');audience=result.result.id;}
        draft={...draft,composition:{...draft.composition,audience}};
      }
      const invalid=compositionError(draft.composition!);if(invalid)throw new Error(invalid);
      if((mode==='public') !== (draft.composition!.audience===null))throw new Error('The saved audience does not match this writing context. Your draft is kept.');
      if(audience && audience!==draft.composition!.audience)throw new Error('Replies keep the original audience.');
      audience=draft.composition!.audience;
    }
    if (mode === 'private' && !audience) {
      const response = await request('m','ensureAudience',{},newIntent());
      if (response.state !== 'sent' || !response.result?.id) throw new Error('Could not prepare your private audience. Your draft is kept.');
      audience=response.result.id;
    }
    if (!draft.composition && defaultDefinition) {
      draft={...draft,composition:newComposition(defaultDefinition,audience,draft.body)};
      const invalid=compositionError(draft.composition!);if(invalid)throw new Error(invalid);
    }
    const payload: Posting = {intent:draft.intent, body:draft.body, visibility:mode, audience, parent:parent||null, draftDevice:await drafts.device(), draftRevision:draft.cloudRevision||0, draftScope:scope,...(draft.composition?{composition:draft.composition}:{})};
    draft=await drafts.use(v => {
      const current=v.drafts[scope];
      if (!current || current.revision !== revision || current.body !== payload.body) throw new Error('The draft changed before posting.');
      if (!current.sealed) {payload.draftRevision=current.cloudRevision||0;current.composition=payload.composition;current.sealed=payload;}
      return current;
    },true);
  }
  const payload=draft.sealed!;
  try {
    const response=payload.composition ? await publishRecord!({intent:payload.intent,lexicon:payload.composition.lexicon,audience:payload.audience,parent:payload.parent,payload:payload.composition.payload,draft:{device:payload.draftDevice,revision:payload.draftRevision,scope:payload.draftScope}}) : await request('m','publishPost',payload,payload.intent);
    if (response.state === 'failed') {
      await drafts.use(v => {const d=v.drafts[scope]; if(d?.sealed?.intent===payload.intent){d.sealed=null;d.intent=newIntent();}},true);
      throw Object.assign(new Error(response.why?.message || 'Could not post. Your draft is kept.'), {definite:true});
    }
    if (response.state !== 'sent') return {state:'pending',id:'',visibility:payload.visibility,parent:parent};
    // Mutation receipts can predate deletion on another device. Read the current
    // record before settling a sealed draft; never render a historical receipt.
    const post = (await request('q','postForIntent',{intent:payload.intent})).data;
    if (!post?.id) return {state:'pending',id:'',visibility:payload.visibility,parent:parent};
    if (!matchesPublication(post,payload,drafts.principal)) throw new Error('Could not verify the posted result.');
    // Mark success without unloading the cache. The next explicit opening
    // verifies publication again and retires this intent before showing a form.
    await drafts.use(v => {const d=v.drafts[scope];if(d?.sealed?.intent===payload.intent)d.posted=post.id;},true);
    return {state:post.deleted?'deleted':'sent',id:post.id as string,visibility:payload.visibility,parent:parent};
  } catch(error) {
    if ((error as {definite?:boolean}).definite) throw error;
    return {state:'pending',id:'',visibility:payload.visibility,parent:parent};
  }
}

// Cloud rows are authoritative private draft copies. The local journal retains
// unconfirmed edits. Network I/O stays outside the file queue so typing can save
// immediately even when a cloud request is slow or offline.
export async function syncScope(request: Request, drafts: Drafts, scope: string) {
  const device=await drafts.device();
  let local=await drafts.get(scope);
  const priorRevision=local.revision;
  if (local.sealed) return {draft:local,priorRevision};
  if (local.revision===0 && !local.body) {
    const own=(await request('q','draftForDevice',{deviceKey:device,scope})).data;
    const latest=own || (await request('q','latestDraft',{scope})).data?.[0];
    if(latest) {
      local=await drafts.use(v=>{
        const current=v.drafts[scope]||emptyDraft();
        if(current.revision===0 && !current.body && !current.sealed) {
          // Cloud and editor revisions have different jobs. Pulling must not
          // advance the editor's counter while its user is already typing.
          v.drafts[scope]={...current,body:latest.body,viewContext:undefined,...(latest.compositionJson?JSON.parse(latest.compositionJson):{}),syncedRevision:0,cloudRevision:own?latest.revision:0};
        }
        return v.drafts[scope]||current;
      },true);
    }
  }
  if(local.revision>(local.syncedRevision||0) && !local.sealed) {
    const sending=await drafts.use(v=>{
      const d=v.drafts[scope];
      if(!d||d.sealed||d.revision<=(d.syncedRevision||0))return null;
      // Reserve before networking so publication can tombstone all outstanding
      // saves, even one whose response has not arrived yet.
      d.cloudRevision=(d.cloudRevision||0)+1;
      return {body:d.body,compositionJson:d.composition||d.alternatives||d.viewContext?JSON.stringify({composition:d.composition,alternatives:d.alternatives,viewContext:d.viewContext}):null,editorRevision:d.revision,cloudRevision:d.cloudRevision};
    },true);
    if(sending){
      const response=await request('m',sending.compositionJson?'saveStructuredDraft':'saveSocialDraft',{deviceKey:device,scope,body:sending.body,revision:sending.cloudRevision,...(sending.compositionJson?{compositionJson:sending.compositionJson}:{})},newIntent());
      if(response.state!=='sent'||!response.result)throw new Error('Draft sync is waiting for a connection.');
      await drafts.use(v=>{const d=v.drafts[scope];if(d){d.cloudRevision=Math.max(d.cloudRevision||0,response.result.revision);if(d.revision===sending.editorRevision&&d.body===sending.body&&response.result.body===sending.body&&(response.result.compositionJson??null)===sending.compositionJson)d.syncedRevision=sending.editorRevision;}},true);
      if(response.result.body!==sending.body || (response.result.compositionJson??null)!==sending.compositionJson){
        const current=await drafts.get(scope);
        // The server already retired the active cloud branch on publication.
        // Its empty tombstone is compatible with our retained posted cache.
        const publishedTombstone=current.posted && current.sealed && response.result.body==='' && response.result.revision>=(current.sealed.draftRevision||0)+1;
        const currentJson=current.composition||current.alternatives||current.viewContext?JSON.stringify({composition:current.composition,alternatives:current.alternatives,viewContext:current.viewContext}):null;
        if((current.body!==response.result.body || currentJson!==(response.result.compositionJson??null)) && !publishedTombstone)throw new Error('A newer cloud draft was kept; your local copy is preserved too.');
      }
    }
  }
  return {draft:await drafts.get(scope),priorRevision};
}
export async function syncDrafts(request: Request, drafts: Drafts) {
  const scopes=await drafts.use(v=>Object.keys(v.drafts).filter(key=>{const d=v.drafts[key];return !d.sealed && d.revision>(d.syncedRevision||0);}));
  for(const scope of scopes)await syncScope(request,drafts,scope);
  return scopes.length;
}
