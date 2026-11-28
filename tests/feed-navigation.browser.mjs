// From app/: EXACT_BACKEND_ORIGIN=http://127.0.0.1:4497 bun exact.mjs web-build --out ../.local/fixture-web
// From the Jera root: bun tests/feed-navigation.browser.mjs .local/fixture-web .local/feed-timing.json
// Requires free fixture ports 4497/4498 and the matching JERA_BACKEND_DIR.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '../tooling/exact/node_modules/playwright-core/index.mjs';
import { chromium as browserBinary } from '../tooling/exact/scripts/agent-launch.mjs';
import { JeraClient, intentId } from '../scripts/client.mjs';
import { backendDirectory } from '../scripts/backend-location.mjs';

const root = resolve(import.meta.dirname, '..');
const [build, report] = process.argv.slice(2);
if (!build || !report) throw Error('Supply a web build directory and report JSON path.');
const site = resolve(build);
const gatewayOrigin = 'http://127.0.0.1:4497';
const storeOrigin = 'http://127.0.0.1:4498';
const types = { '.html':'text/html', '.js':'text/javascript', '.mjs':'text/javascript', '.css':'text/css', '.wasm':'application/wasm', '.json':'application/json', '.svg':'image/svg+xml' };
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const file = resolve(site, '.' + (path === '/' ? '/index.html' : path.startsWith('/thread/') ? '/shell.html' : path));
  try {
    if (!file.startsWith(site + sep)) throw Error('Invalid path');
    const body = await readFile(file);
    const type = types[extname(file)] || (path.endsWith('/auth/callback') ? 'text/html' : 'application/octet-stream');
    res.writeHead(200, { 'Content-Type':type, 'Cross-Origin-Opener-Policy':'same-origin-allow-popups',
      'Cross-Origin-Embedder-Policy':'credentialless', 'Cache-Control':'no-store' }).end(body);
  } catch { res.writeHead(404).end(); }
});

const postCounts = { private:4, public:336 };
async function seed(tmp) {
  const stores = (await readdir(tmp)).filter(n => n.startsWith('jera-browser-'));
  assert.equal(stores.length, 1, 'Expected exactly one disposable fixture');
  const token = execFileSync(resolve(root, 'node_modules/.bin/snapback4'), ['token','--service','atproto-auth'], {
    cwd:resolve(tmp, stores[0]), encoding:'utf8', stdio:['ignore','pipe','pipe']
  }).trim();
  const service = new JeraClient(storeOrigin, token);
  const {session} = await service.request('/auth/session', {principal:'did:plc:' + 'a'.repeat(24), days:1});
  const owner = new JeraClient(storeOrigin, session.token);
  const audience = (await owner.mutate('ensureAudience', {})).result.id;
  const latest = {};
  // A global first page has no Personal posts in this fixture.
  for (const [mode, count] of Object.entries(postCounts)) {
    for (let i = 0; i < count; i++) {
      const {result} = await owner.mutate('publishPost', {intent:intentId(), body:'Synthetic ' + mode + ' ' + i,
        visibility:mode, audience:mode === 'private' ? audience : null, parent:null});
      latest[mode] = result.id;
    }
  }
  const {result: reply} = await owner.mutate('publishPost', {intent:intentId(), body:'Synthetic nested reply',
    visibility:'public', audience:null, parent:latest.public});
  latest.reply = reply.id;
  const reader = 'did:plc:' + 'a'.repeat(24);
  const otherSession = await service.request('/auth/session', {principal:'did:plc:' + 'b'.repeat(24), days:1});
  const other = new JeraClient(storeOrigin, otherSession.session.token);
  const shared = (await other.mutate('createAudience', {name:'Thread test', kind:'shared'})).result.id;
  await other.mutate('setAudienceMember', {audience:shared, principal:reader, access:'read'});
  latest.shared = (await other.mutate('publishPost', {intent:intentId(), body:'Synthetic shared post', visibility:'private', audience:shared, parent:null})).result.id;
  latest.revokeShared = () => other.mutate('removeAudienceMember', {audience:shared, principal:reader});
  return latest;
}

async function measure(browser, siteOrigin, latest, delayMs) {
  const context = await browser.newContext({viewport:{width:390,height:844},serviceWorkers:'block'});
  // Apply transport latency only to the real fixture API. Block external profile/analytics traffic.
  await context.route('https://**/*', route => route.abort());
  await context.route(gatewayOrigin + '/**', async route => {
    if (delayMs && route.request().method() === 'POST') await sleep(delayMs);
    await route.continue();
  });
  try {
    const page = await context.newPage();
    const events = [], started = new Map();
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === gatewayOrigin && request.method() === 'POST') {
        started.set(request, {endpoint:url.pathname,start:performance.now()});
      }
    });
    page.on('requestfinished', request => {
      if (started.has(request)) events.push({...started.get(request),end:performance.now()});
      started.delete(request);
    });
    await page.goto(siteOrigin);
    await page.getByTestId('handle').fill('owner.test');
    await page.getByTestId('login').click();
    const tab = mode => page.getByTestId('header-experience-' + mode);
    await tab('public').click();
    await page.getByTestId('post-row-' + latest.public).waitFor();
    const samples = [];
    for (let pass = 1; pass <= 2; pass++) {
      for (const [journey, mode] of [['reload','public'],['first-switch','private'],['switch-back','public']]) {
        const start = performance.now();
        if (journey === 'reload') await page.reload({waitUntil:'commit'});
        else await tab(mode).evaluate(el => el.click());
        // Observe the newest root of the requested tab inside the viewport.
        // A spinner or a stale row from the preceding tab cannot end the measurement.
        await page.waitForFunction(id => {
          const rect = document.querySelector('[data-testid="post-row-' + id + '"]')?.getBoundingClientRect();
          return rect && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0;
        }, latest[mode], {polling:'raf'});
        const firstRowMs = Math.round(performance.now() - start);
        const requests = events.filter(e => e.start >= start).map(e => ({
          endpoint:e.endpoint, startMs:Math.round(e.start - start), endMs:Math.round(e.end - start)
        }));
        samples.push({pass, delayMs, journey, firstRowMs, requests});
        console.log(JSON.stringify({pass,delayMs,journey,firstRowMs}));
        // Let independent resources finish before the next navigation.
        await page.waitForLoadState('networkidle');
      }
    }
    return samples;
  } finally { await context.close(); }
}

// Time a normal tap with real authorized responses. Route delays isolate dependencies.
async function measureConversation(browser, siteOrigin, latest) {
  const context = await browser.newContext({viewport:{width:390,height:844}, serviceWorkers:'block'});
  await context.route('https://**/*', route => route.abort());
  const samples = [];
  let slow = '';
  await context.route(gatewayOrigin + '/q/**', async route => {
    const operation = new URL(route.request().url()).pathname.slice(3);
    if (slow === operation || slow === 'all') await sleep(100);
    await route.continue();
  });
  try {
    const page = await context.newPage();
    await page.goto(siteOrigin);
    await page.getByTestId('handle').fill('owner.test');
    await page.getByTestId('login').click();
    await page.getByTestId('header-experience-public').click();
    const row = page.getByTestId('post-row-' + latest.public);
    await row.waitFor();
    for (let pass = 1; pass <= 5; pass++) {
      for (const condition of ['', 'postById', 'threadPosts', 'availableAudiences', 'all']) {
        await page.waitForLoadState('networkidle');
        slow = condition;
        const sample = await row.evaluate((el, {id, reply}) => new Promise((resolve, reject) => {
          const start = performance.now();
          let bodyMs;
          const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Thread did not render')); }, 10000);
          const observer = new MutationObserver(() => {
            const elapsed = Math.round(performance.now() - start);
            if (bodyMs === undefined && document.querySelector('[data-testid="thread-body-' + id + '"]')) bodyMs = elapsed;
            if (bodyMs === undefined || !document.querySelector('[data-testid="thread-body-' + reply + '"]')) return;
            clearTimeout(timer);
            observer.disconnect();
            const requests = performance.getEntriesByType('resource').filter(r => r.startTime >= start && new URL(r.name).pathname.startsWith('/q/')).map(r => ({
              operation:new URL(r.name).pathname.slice(3), startMs:Math.round(r.startTime - start), endMs:Math.round(r.responseEnd - start)
            }));
            resolve({bodyMs, repliesMs:elapsed, requests});
          });
          observer.observe(document.body, {childList:true,subtree:true});
          el.click();
        }), {id:latest.public,reply:latest.reply});
        samples.push({pass,condition:condition || 'loopback',...sample});
        slow = '';
        await page.getByTestId('back').click();
        await row.waitFor();
      }
    }
    return samples;
  } finally { await context.close(); }
}

async function holdNextPostRead(context) {
  let release, started;
  const held = new Promise(resolve => { release = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  await context.route(gatewayOrigin + '/q/postById', async route => {
    started();
    await held;
    await route.continue().catch(() => {});
  }, {times:1});
  return {requested, release};
}

async function checkThreadHandoff(browser, siteOrigin, latest) {
  const context = await browser.newContext({viewport:{width:390,height:844}, serviceWorkers:'block'});
  await context.route('https://**/*', route => route.abort());
  let failReplies = true;
  let releaseReplies;
  const held = new Promise(resolve => { releaseReplies = resolve; });
  let sawReplies;
  const requested = new Promise(resolve => { sawReplies = resolve; });
  await context.route(gatewayOrigin + '/q/threadPosts', async route => {
    sawReplies();
    await held;
    if (failReplies) await route.abort();
    else await route.continue();
  });
  try {
    const page = await context.newPage();
    const at = id => page.getByTestId(id);
    await page.goto(siteOrigin);
    await at('handle').fill('owner.test');
    await at('login').click();
    await at('header-experience-public').click();
    const row = at('post-row-' + latest.public);
    await row.waitFor();
    const head = await holdNextPostRead(context);
    await page.evaluate(id => {
      window.threadFirstFrame = new Promise(resolve => {
        const observer = new MutationObserver(() => {
          const frame = document.querySelector('[data-testid="thread-frame"]');
          if (!frame) return;
          observer.disconnect();
          resolve(Boolean(frame.querySelector(`[data-testid="thread-body-${id}"]`)));
        });
        observer.observe(document.body, {childList:true, subtree:true});
      });
    }, latest.public);
    try {
      await row.click();
      await head.requested;
      await page.waitForURL('**/thread/' + latest.public, {timeout:3000});
      await at('thread-body-' + latest.public).waitFor({timeout:3000});
      assert.equal(await page.evaluate(() => window.threadFirstFrame), true, 'the first thread DOM includes the tapped body before the lookup returns');
      assert.equal(await at('thread-loading').count(), 0);
      assert.equal(await at('opening-conversation').count(), 0);
      assert.equal(await at('reply').isDisabled(), true);
      assert.equal(await at('thread-reply-entry-' + latest.public).isDisabled(), true);
    } finally {
      head.release();
    }
    await requested;
    await at('replies-loading').waitFor();
    assert.equal(await at('thread-body-' + latest.reply).count(), 0);
    releaseReplies();
    await at('retry-thread').waitFor();
    assert.equal(await at('thread-body-' + latest.public).isVisible(), true, 'a failed replies request preserves the separately authorized post');
    failReplies = false;
    await at('retry-thread').click();
    await at('reply-to-' + latest.reply).click();
    await at('reply-context').waitFor();
    assert.equal(await at('reply-context').textContent(), 'Synthetic nested reply');
    assert.equal(await at('thread-body-' + latest.public).count(), 1, 'the reply sheet preserves the underlying thread');
    await at('cancel').click();
    await at('composer').waitFor({state:'hidden'});
    await at('back').click();
    await row.waitFor();

    await context.unroute(gatewayOrigin + '/q/threadPosts');
    const cancelled = await holdNextPostRead(context);
    try {
      await row.click();
      await cancelled.requested;
      await at('thread-body-' + latest.public).waitFor();
      assert.equal(await at('reply').isDisabled(), true, 'opening the same row again needs its own verdict');
      await at('back').click();
      await at('header-experience-private').click();
      await at('post-row-' + latest.private).waitFor();
    } finally {
      cancelled.release();
    }
    await page.waitForLoadState('networkidle');
    assert.equal(new URL(page.url()).pathname, '/', 'a late head cannot reopen a dismissed thread');
    assert.equal(await at('thread-frame').count(), 0);

    const privateHead = await holdNextPostRead(context);
    try {
      await at('post-row-' + latest.shared).click();
      await privateHead.requested;
      await at('thread-body-' + latest.shared).waitFor({timeout:3000});
      await latest.revokeShared();
    } finally {
      privateHead.release();
    }
    await at('thread-unavailable').waitFor();
    assert.equal(await at('thread-body-' + latest.shared).count(), 0, 'revoking the grant withdraws the preview');
    await at('back').click();
    await at('post-row-' + latest.shared).waitFor({state:'hidden'});

    await at('header-experience-public').click();
    await row.waitFor();
    const direct = await holdNextPostRead(context);
    try {
      await page.goto(siteOrigin + '/thread/' + latest.public, {waitUntil:'commit'});
      await direct.requested;
      await at('thread-loading').waitFor({timeout:3000});
      assert.equal(await at('thread-body-' + latest.public).count(), 0, 'an unverified direct link has no feed-tap preview');
    } finally {
      direct.release();
    }
    await at('thread-body-' + latest.public).waitFor();
    await at('back').click();
    await at('header-experience-bluesky').click();
    await page.waitForURL('**/');
    await page.getByRole('tab', {name:'Bluesky', selected:true}).waitFor();
    await page.goto(siteOrigin + '/thread/01ZZZZZZZZZZZZZZZZZZZZZZZZ');
    await at('thread-unavailable').waitFor();
    assert.equal(await at('thread-loading').count(), 0, 'an unresolved deep link leaves the loading state');
    console.log('PASS: immediate feed-to-thread DOM, delayed replies and retry, reply sheet, dismissal, private revocation and deep link.');
  } finally {
    releaseReplies();
    await context.close();
  }
}

// Never borrow a live preview or modify its store. Check both ports before spawning.
for (const port of [4497,4498]) {
  const probe = createServer().listen(port, '127.0.0.1');
  await once(probe, 'listening');
  await new Promise(resolve => probe.close(resolve));
}
const tmp = await mkdtemp(resolve(tmpdir(), 'jera-feed-measure-'));
const gateway = spawn('node', ['app/test-server.mjs'], {
  cwd:root, env:{...process.env, PORT:'4497', TMPDIR:tmp, JERA_BACKEND_DIR:backendDirectory(), JERA_FIXTURE_DIRECTORY:''},
  stdio:['ignore','ignore','inherit']
});
const stopped = once(gateway, 'exit');
let browser;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const deadline = Date.now() + 15000;
  while (!await fetch(gatewayOrigin + '/oauth/health').then(r => r.ok).catch(() => false)) {
    if (gateway.exitCode !== null || Date.now() > deadline) throw Error('Disposable gateway did not start');
    await sleep(100);
  }
  const latest = await seed(tmp);
  browser = await chromium.launch({executablePath:browserBinary().executable});
  await checkThreadHandoff(browser, 'http://127.0.0.1:' + server.address().port, latest);
  const conversationSamples = await measureConversation(browser, 'http://127.0.0.1:' + server.address().port, latest);
  const samples = [];
  for (const delayMs of [0,50]) {
    samples.push(...await measure(browser, 'http://127.0.0.1:' + server.address().port, latest, delayMs));
  }
  await writeFile(report, JSON.stringify({postCounts, conversationSamples, samples}, null, 2) + '\n');
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
  if (gateway.exitCode === null) gateway.kill('SIGTERM');
  await stopped;
  await rmdir(tmp);
}
