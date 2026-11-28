// One bounded first-page preview per backend. The grant fingerprint prevents a
// later sign-in (even to the same DID) from adopting an earlier session's copy.
import type { Sources, Storage } from './app.contract.d.ts';

type Timeline = Awaited<ReturnType<Sources['loadPosts']>>;
const limit = 192 * 1024;
let generation = 0;
let writing = Promise.resolve();
let lastWritten = '';

export function postAge(at: number, now: number) {
  const minutes = Math.floor(Math.max(0, now - at) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}

export const beginPublicRead = () => ++generation;
export async function grantFingerprint(grant: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(grant));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
}
export async function readPublicPage(storage: Storage, path: string, grant: string, principal: string, visit: number, now: number): Promise<Timeline | null> {
  try {
    const bytes = await storage.fs.readFile(path);
    if (bytes.byteLength > limit) return null;
    const saved = JSON.parse(new TextDecoder().decode(bytes));
    const page: Timeline = saved.page;
    if (saved.version !== 1 || saved.grant !== grant || page.principal !== principal || page.viewId !== 'public' ||
        page.focus !== '' || page.cursor !== '' || !page.available || !Array.isArray(page.posts) ||
        !page.posts.every(post => post.visibility === 'public' && !post.audience)) return null;
    return {...page, visit, posts:page.posts.map(post => ({...post, stamp:postAge(post.at,now)}))};
  } catch { return null; }
}
export async function writePublicPage(storage: Storage, path: string, grant: string, ticket: number, page: Timeline | null) {
  const previous = writing;
  let release!: () => void;
  writing = new Promise<void>(resolve => { release = resolve; });
  try {
    await previous;
    if (ticket !== generation) return;
    let bytes = new TextEncoder().encode('{}');
    if (page && page.posts.every(post => post.visibility === 'public' && !post.audience)) {
      // A cached preview has no paging authority until the fresh page arrives.
      const preview = {...page, readAt:0, visit:0, entry:0, next:'', authorIds:[],
        posts:page.posts.slice(-25).map(post => ({...post, stamp:''}))};
      do {
        bytes = new TextEncoder().encode(JSON.stringify({version:1, grant, page:preview}));
        if (bytes.byteLength <= limit) break;
        preview.posts.shift();
      } while (preview.posts.length);
      if (bytes.byteLength > limit) bytes = new TextEncoder().encode('{}');
    }
    const serialized = new TextDecoder().decode(bytes);
    if (serialized === lastWritten) return;
    await storage.fs.atomicWriteFile(path, bytes);
    lastWritten = serialized;
  } catch { /* A failed cache write leaves the live answer usable. */ }
  finally { release(); }
}
