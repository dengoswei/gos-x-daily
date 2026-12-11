import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import {
  X_EXTRACT_SCRIPT,
  collectMacRun,
  createAppleEventsBrowserDriver,
  inferBlogPublishedAt,
  parseCollectFlags,
  sanitizeXItems,
  validateGmailConfig,
} from '../deployment/mac/mac-collect.mjs';
import { macHome } from './helpers/mac-fixture.mjs';
import { buildReviewSnapshot } from '../review.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function makeCollectRunFixture(t, {
  withCaptcha = false,
  gmail = { account: 'newsletter@example.com', mode: 'browser' },
  mailEmails = ['newsletter@example.com'],
  blogLinks = ['https://example.com/blog/post-one'],
  blockedBlog = false,
  karpathyTime = null,
} = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-mac-collect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runDir = path.join(root, '2026-11-14-synth');
  fs.mkdirSync(runDir, { recursive: true });
  const startedAt = '2026-11-14T02:35:00.000Z';
  const postTime = '2026-11-14T01:00:00.000Z';
  const writeJson = (file, val) => fs.writeFileSync(path.join(runDir, file), JSON.stringify(val, null, 2) + '\n');

  writeJson('run.json', { date: '2026-11-14', startedAt, lookbackHours: 48, sourceRoster: 'sources.frozen.json' });
  const frozenSources = {
    watchProfiles: [{ handle: 'karpathy', name: 'Karpathy', required: true, latest: 10 }],
    xiaohongshuProfiles: [{ name: 'synth-xhs', url: 'https://www.xiaohongshu.com/user/profile/abc123', profileId: 'abc123', maxNotes: 2 }],
    blogs: [{ name: 'Synth Blog', type: 'html-index', indexUrl: 'https://example.com/blog', articleBaseUrl: 'https://example.com/blog/', maxArticles: 2 }],
    feeds: [{ name: 'Synth Feed', url: 'https://example.com/rss.xml', kind: 'rss', maxItems: 5 }],
    ...(gmail ? { gmail } : {}),
  };
  writeJson('sources.frozen.json', frozenSources);
  writeJson('runtime.json', { dataDir: path.join(root, 'data'), lookbackHours: 48, collectionEnabled: false, sourcesFile: path.join(runDir, 'sources.frozen.json') });

  let currentUrl = 'about:blank';
  let scrollCount = 0;
  let mailClicked = false;
  const openedUrls = [];
  const evidence = [];
  const evalLog = [];

  const browser = {
    async init() {},
    async openUrl(url) {
      openedUrls.push(url);
      currentUrl = url;
      scrollCount = 0;
      mailClicked = false;
    },
    async evalJson(jsBody) {
      evalLog.push({ url: currentUrl, jsBody: jsBody.slice(0, 80) });
      if (jsBody.includes('tabInfo') || jsBody.includes('loginWall')) {
        return { href: currentUrl, loginWall: false, tabs: [{ idx: 0, text: 'Following', selected: true }] };
      }
      if (jsBody.includes('window.scrollBy')) { scrollCount += 1; return true; }
      if (jsBody.includes('window.scrollTo')) return true;
      if (jsBody.includes('location.pathname') && jsBody.length < 40) return '/home';
      if (currentUrl.startsWith('https://x.com/home')) {
        return {
          href: currentUrl,
          pathname: '/home',
          items: [{
            url: 'https://x.com/alice/status/1001',
            text: `Synthetic Following item page ${scrollCount}`,
            publishedAt: postTime,
            links: [{ href: 'https://t.co/synthshort', text: 'example.com/paper' }],
          }],
        };
      }
      if (currentUrl.startsWith('https://x.com/search')) {
        return {
          href: currentUrl,
          pathname: '/search',
          items: [{ url: 'https://x.com/bob/status/1002', text: 'Synthetic search tweet', publishedAt: postTime, links: [] }],
        };
      }
      if (currentUrl.startsWith('https://x.com/karpathy')) {
        return {
          href: currentUrl,
          pathname: '/karpathy',
          items: [{ url: 'https://x.com/karpathy/status/1003', text: 'Synthetic Karpathy post', publishedAt: karpathyTime ?? postTime, links: [] }],
        };
      }
      if (currentUrl.startsWith('https://substack.com/')) {
        if (jsBody.includes('isLogin')) return { href: currentUrl, hostname: 'substack.com', pathname: '/home/secondary/subscribed', isLogin: false };
        return [{ url: 'https://synthpub.substack.com/p/issue-1', text: 'Synthetic Substack post summary', publishedAt: postTime, links: [] }];
      }
      if (currentUrl.startsWith('https://www.xiaohongshu.com/user/profile/')) {
        if (withCaptcha) return { href: currentUrl, pathname: '/user/profile/abc123', hasCaptcha: true, candidates: [] };
        return { href: currentUrl, pathname: '/user/profile/abc123', hasCaptcha: false, candidates: [{ noteId: '0123456789abcdef', navUrl: 'https://www.xiaohongshu.com/explore/0123456789abcdef', canonicalUrl: 'https://www.xiaohongshu.com/explore/0123456789abcdef' }] };
      }
      if (currentUrl.startsWith('https://www.xiaohongshu.com/explore/')) {
        return { hasCaptcha: false, text: 'Synthetic XHS note body' };
      }
      if (currentUrl === 'https://example.com/blog') {
        if (jsBody.includes('blocked') && jsBody.includes('candidates')) {
          return {
            href: currentUrl,
            title: blockedBlog ? 'Just a moment...' : 'Synth Blog',
            blocked: blockedBlog,
            textSample: blockedBlog ? 'Verify you are human' : 'Engineering index',
            candidates: [{ tag: 'button', text: 'Load more', href: null, x: 120, y: 340 }],
          };
        }
        return blogLinks;
      }
      if (currentUrl === 'https://example.com/blog/post-one') {
        return { canonicalHref: currentUrl, text: 'Full blog article body '.repeat(12), pub: postTime, links: [] };
      }
      if (currentUrl.startsWith('https://mail.google.com/')) {
        if (jsBody.includes('loggedIn')) return { loggedIn: true, href: currentUrl, emails: mailEmails, rows: 1 };
        if (jsBody.includes('tr.zA')) { mailClicked = true; return true; }
        assert.equal(mailClicked, true);
        return ['https://example.com/newsletter-public-original'];
      }
      throw new Error(`Unhandled synthetic eval on ${currentUrl}: ${jsBody.slice(0, 80)}`);
    },
    async captureViewBase64() {
      return Buffer.from('SYNTHETIC-CUA-VIEW').toString('base64');
    },
    async screenshot(id, url) {
      if (url.includes('mail.google.com')) throw new Error('Must never screenshot private Gmail');
      const rel = `evidence/${id}.jpg`;
      const buf = Buffer.from(`SYNTHETIC-JPEG-${id}`);
      fs.mkdirSync(path.join(runDir, 'evidence'), { recursive: true });
      fs.writeFileSync(path.join(runDir, rel), buf);
      const entry = { id, kind: 'screenshot', url, capturedAt: '2026-11-14T02:36:00.000Z', path: rel, sha256: sha256(buf) };
      evidence.push(entry);
      return entry;
    },
    getEvidence: () => evidence,
    async close() {},
  };

  const fetchFeeds = async (_sources, outDir) => {
    fs.mkdirSync(path.join(outDir, 'feeds'), { recursive: true });
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Synth</title><item><title>Feed Item</title><link>https://example.com/feed-item</link><pubDate>${postTime}</pubDate><description>Feed item summary text</description></item></channel></rss>`;
    const rel = 'feeds/feed-1.xml';
    fs.writeFileSync(path.join(outDir, rel), xml);
    const bundle = {
      schemaVersion: 1,
      transport: 'fetched-documents',
      startedAt,
      fetchedAt: '2026-11-14T02:36:30.000Z',
      documents: [{ id: 'feed-1', feed: 'Synth Feed', url: 'https://example.com/rss.xml', finalUrl: 'https://example.com/rss.xml', path: rel, sha256: sha256(xml), fetchedAt: '2026-11-14T02:36:30.000Z', contentType: 'application/rss+xml' }],
      failures: [],
    };
    fs.writeFileSync(path.join(outDir, 'feed-capture.json'), JSON.stringify(bundle, null, 2) + '\n');
    return { output: path.join(outDir, 'feed-capture.json'), documents: 1, failures: 0 };
  };

  const fetchImpl = async url => {
    const dest = url === 'https://t.co/synthshort' ? 'https://arxiv.org/abs/2611.99999' : url;
    const html = `<html><head><title>Public Article</title><meta property="article:published_time" content="${postTime}"></head><body><article>${'Public research details from verified original article. '.repeat(14)}</article></body></html>`;
    const res = new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    Object.defineProperty(res, 'url', { value: dest });
    return res;
  };

  const clock = () => Date.parse('2026-11-14T02:40:00.000Z');
  const sleep = async () => {};
  return { root, runDir, startedAt, browser, evalLog, fetchFeeds, fetchImpl, clock, sleep };
}

test('apple-events collector builds valid browser-capture, imports sources, and excludes private Gmail screenshots/prose', async t => {
  const f = makeCollectRunFixture(t);
  const res = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 2,
    maxSearchPages: 1,
    deps: { browser: f.browser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep },
  });

  assert.equal(res.status, 'collection_imported');
  assert.equal(res.backend, 'apple-events');
  const bundle = JSON.parse(fs.readFileSync(path.join(f.runDir, 'browser-capture.json'), 'utf8'));
  assert.equal(bundle.transport, 'gos-supported-browser');
  assert.ok(!bundle.evidence.some(e => e.url.includes('mail.google.com')));
  assert.equal(bundle.blogs.length, 1);
  assert.equal(Object.values(bundle.blogChecks).filter(check => check.attempted && check.items === 1 && check.status === 'ok').length, 1);
  assert.equal(bundle.xiaohongshu.length, 1);

  const merged = JSON.parse(fs.readFileSync(path.join(f.runDir, 'sources.merged.json'), 'utf8'));
  assert.equal(merged.stats.xFollowing, 2);
  assert.equal(merged.stats.karpathy, 1);
  assert.equal(merged.stats.blogs, 1);
  assert.equal(merged.stats.feeds, 1);

  const supplements = JSON.parse(fs.readFileSync(path.join(f.runDir, 'supplements.public.json'), 'utf8'));
  const supUrls = supplements.map(s => s.url).sort();
  assert.ok(supUrls.includes('https://arxiv.org/abs/2611.99999'));
  assert.ok(supUrls.includes('https://example.com/newsletter-public-original'));
  assert.ok(!JSON.stringify(supplements).includes('mail.google.com'));
});

test('Xiaohongshu CAPTCHA / verification prompt is skipped without interaction and logged as a limitation', async t => {
  const f = makeCollectRunFixture(t, { withCaptcha: true });
  const res = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: f.browser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep },
  });

  const bundle = JSON.parse(fs.readFileSync(path.join(f.runDir, 'browser-capture.json'), 'utf8'));
  assert.deepEqual(bundle.xiaohongshu, []);
  assert.ok(res.limitations.some(msg => /verification prompt \(not interacted per anti-bot policy\)/.test(msg)));
  assert.ok(!f.evalLog.some(e => e.url.startsWith('https://www.xiaohongshu.com/explore/')));
});

test('codex-exec backend disables codex_apps and fails closed when bundle is missing or invalid', async t => {
  const f = makeCollectRunFixture(t);
  let capturedArgs = null;
  await assert.rejects(
    collectMacRun({
      runDir: f.runDir,
      backend: 'codex-exec',
      deps: {
        fetchFeeds: f.fetchFeeds,
        clock: f.clock,
        codexExec: (_bin, args) => {
          capturedArgs = args;
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    }),
    /without writing browser-capture\.json/,
  );
  assert.ok(capturedArgs.includes('exec'));
  assert.ok(capturedArgs.includes('--disable') && capturedArgs[capturedArgs.indexOf('--disable') + 1] === 'apps');
  assert.ok(capturedArgs.includes('--skip-git-repo-check'));

  const buf = Buffer.from('SYNTHETIC-SHOT');
  const writeValid = validXFollowing => () => {
    fs.mkdirSync(path.join(f.runDir, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(f.runDir, 'evidence/shot.jpg'), buf);
    const ev = { id: 'shot', kind: 'screenshot', url: validXFollowing ? 'https://x.com/home' : 'https://x.com/home', capturedAt: '2026-11-14T02:36:00.000Z', path: 'evidence/shot.jpg', sha256: sha256(buf) };
    const kEv = { id: 'kshot', kind: 'screenshot', url: 'https://x.com/karpathy', capturedAt: '2026-11-14T02:36:00.000Z', path: 'evidence/shot.jpg', sha256: sha256(buf) };
    fs.writeFileSync(path.join(f.runDir, 'browser-capture.json'), JSON.stringify({
      schemaVersion: 1,
      transport: 'gos-supported-browser',
      startedAt: f.startedAt,
      capturedAt: '2026-11-14T02:37:00.000Z',
      evidence: [ev, kEv],
      feeds: {
        xFollowing: { status: 'ok', view: 'following', pages: [{ evidenceId: 'shot', items: validXFollowing ? [{ url: 'https://x.com/a/status/1', text: 'Post', publishedAt: '2026-11-14T01:00:00.000Z', links: [] }] : [] }] },
        karpathy: { status: 'page_error', pages: [{ evidenceId: 'kshot', items: [] }] },
      },
    }));
    return { status: 0, stdout: '', stderr: '' };
  };

  await assert.rejects(
    collectMacRun({ runDir: f.runDir, backend: 'codex-exec', deps: { fetchFeeds: f.fetchFeeds, clock: f.clock, codexExec: writeValid(false) } }),
    /X Following produced 0 usable items/,
  );

  const ok = await collectMacRun({
    runDir: f.runDir,
    backend: 'codex-exec',
    deps: { fetchFeeds: f.fetchFeeds, clock: f.clock, codexExec: writeValid(true) },
  });
  assert.equal(ok.status, 'collection_imported');
});

test('collectMacRun resumes cleanly without re-invoking browser, feed fetch, or CLI when artifacts already exist', async t => {
  const f = makeCollectRunFixture(t);
  await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: f.browser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep },
  });

  const resumed = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    deps: {
      clock: () => Date.parse('2026-11-14T09:00:00.000Z'),
      browser: { openUrl() { throw new Error('Should not reopen browser'); } },
      fetchFeeds() { throw new Error('Should not refetch feeds'); },
      runCli() { throw new Error('Should not re-import existing files'); },
    },
  });
  assert.equal(resumed.status, 'collection_imported');
});

test('local collect/auto CLI gates invalid flags, outside run dirs, already accepted days, and uncertain attempts', t => {
  assert.throws(() => parseCollectFlags(['--backend', 'invalid'], { requireRun: false }), /Unsupported collection backend/);
  const f = macHome(t);
  assert.notEqual(f.local(['auto', '--bogus']).status, 0);
  assert.equal(fs.existsSync(path.join(f.home, 'runs')), false);
  assert.match(f.local(['collect', '--run', f.home]).stderr, /existing frozen run/);

  const sent = f.local(['publish', '--publication', f.publication]);
  assert.equal(sent.status, 0);
  const autoReconciled = f.local(['auto']);
  assert.equal(autoReconciled.status, 0, autoReconciled.stderr);
  assert.equal(autoReconciled.json.status, 'sent_and_verified');
  assert.equal(f.sends().length, 1);

  const f2 = macHome(t);
  f2.stubWith({ send: 'fail' });
  assert.notEqual(f2.local(['publish', '--publication', f2.publication]).status, 0);
  f2.stubWith({});
  assert.match(f2.local(['auto']).stderr, /requires reconciliation/);
  assert.equal(f2.sends().length, 1);
});

test('Gmail discovery stays disabled without explicit account and aborts before opening mail on wrong mailbox', async t => {
  assert.equal(validateGmailConfig(undefined), null);
  assert.equal(validateGmailConfig({ enabled: false }), null);
  assert.throws(() => validateGmailConfig({ enabled: true }), /sources\.gmail\.account must be an explicit email address/);

  const noGmail = makeCollectRunFixture(t, { gmail: null });
  const r1 = await collectMacRun({
    runDir: noGmail.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: noGmail.browser, fetchFeeds: noGmail.fetchFeeds, fetchImpl: noGmail.fetchImpl, clock: noGmail.clock, sleep: noGmail.sleep },
  });
  assert.equal(r1.status, 'collection_imported');
  const sups1 = JSON.parse(fs.readFileSync(path.join(noGmail.runDir, 'supplements.public.json'), 'utf8'));
  assert.equal(sups1.some(s => s.url.includes('newsletter-public-original')), false);

  const wrongBox = makeCollectRunFixture(t, {
    gmail: { account: 'newsletter@example.com', mode: 'browser' },
    mailEmails: ['other@example.com'],
  });
  let clickedRows = false;
  const origEval = wrongBox.browser.evalJson;
  wrongBox.browser.evalJson = async js => {
    if (js.includes('tr.zA') && !js.includes('loggedIn')) clickedRows = true;
    return origEval(js);
  };
  const r2 = await collectMacRun({
    runDir: wrongBox.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: wrongBox.browser, fetchFeeds: wrongBox.fetchFeeds, fetchImpl: wrongBox.fetchImpl, clock: wrongBox.clock, sleep: wrongBox.sleep },
  });
  assert.equal(clickedRows, false);
  assert.ok(r2.limitations.some(msg => msg.includes('Gmail account verification failed for newsletter@example.com')));
  const sups2 = JSON.parse(fs.readFileSync(path.join(wrongBox.runDir, 'supplements.public.json'), 'utf8'));
  assert.equal(sups2.some(s => s.url.includes('newsletter-public-original')), false);
});

test('Gmail gmail-cli mode isolates target mailbox via AGY_ACCOUNT without touching browser', async t => {
  const f = makeCollectRunFixture(t, {
    gmail: { account: 'newsletter@example.com', mode: 'gmail-cli', query: 'from:news@alphasignal.ai newer_than:2d', maxMessages: 2 },
  });
  const fakeCliPath = path.join(f.runDir, 'fake-gmail.sh');
  const htmlBody = Buffer.from('<p>Lead <a href="https://example.com/newsletter-public-original">Story</a></p>').toString('base64url');
  fs.writeFileSync(fakeCliPath, `#!/bin/sh
if [ "$AGY_ACCOUNT" != "newsletter@example.com" ]; then
  echo "wrong account: $AGY_ACCOUNT" >&2
  exit 2
fi
if [ "$1" = "readonly" ] && [ "$2" = "sendas" ]; then
  echo '{"sendAs":[{"sendAsEmail":"newsletter@example.com"}]}'
  exit 0
fi
echo '{"messages":[{"payload":{"mimeType":"text/html","body":{"data":"${htmlBody}"}}}]}'
`, { mode: 0o755 });

  let openedMailUrl = false;
  const origOpen = f.browser.openUrl;
  f.browser.openUrl = async url => {
    if (url.includes('mail.google.com')) openedMailUrl = true;
    return origOpen(url);
  };

  const prevEnv = process.env.GOS_GMAIL_CLI;
  process.env.GOS_GMAIL_CLI = fakeCliPath;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.GOS_GMAIL_CLI;
    else process.env.GOS_GMAIL_CLI = prevEnv;
  });

  const res = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: f.browser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep },
  });
  assert.equal(openedMailUrl, false);
  assert.equal(res.status, 'collection_imported');
  const sups = JSON.parse(fs.readFileSync(path.join(f.runDir, 'supplements.public.json'), 'utf8'));
  assert.ok(sups.some(s => s.url === 'https://example.com/newsletter-public-original'));
});

test('createAppleEventsBrowserDriver opens dedicated background window without activate/focus and closes it cleanly', async t => {
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-driver-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));

  const scripts = [];
  let markerSeen = '';
  let closedWinId = null;
  let tabSeq = 100;
  const driver = createAppleEventsBrowserDriver({
    browserApp: 'Dia',
    runDir,
    startedAt: '2026-11-14T02:35:00.000Z',
    evidenceMode: 'screenshot',
    clock: () => Date.parse('2026-11-14T02:36:00.000Z'),
    sleep: async () => {},
    osascript: (script, argv) => {
      scripts.push({ script, argv });
      if (script.includes('make new window')) {
        const m = String(argv[0] || '').match(/gos-xdaily-bg-[a-f0-9]+/);
        markerSeen = m ? m[0] : '';
        tabSeq += 1;
        return `win-900\ntab-${tabSeq}\ntab-init`;
      }
      if (script.includes('make new tab')) {
        tabSeq += 1;
        return `tab-${tabSeq}`;
      }
      if (script.includes('loading of tab id')) return 'false';
      if (script.includes('close window id')) {
        closedWinId = argv[0];
        return 'ok';
      }
      if (script.includes('close tab id')) return 'ok';
      if (script.includes('javascript')) {
        const js = argv[2] || '';
        if (js.includes('1 + 1 === 2')) return JSON.stringify({ __ok: true, value: { ok: true, title: markerSeen, ready: 'complete' } });
        if (js.includes('readyState')) return JSON.stringify({ __ok: true, value: { readyState: 'complete', href: 'https://example.com/' } });
        return JSON.stringify({ __ok: true, value: 42 });
      }
      return '';
    },
    findCgWindowId: (app, marker) => {
      assert.equal(app, 'Dia');
      assert.equal(marker, markerSeen);
      return '5126';
    },
    screencapture: (cgId, absPath) => {
      assert.equal(cgId, '5126');
      fs.writeFileSync(absPath, Buffer.alloc(5000, 0x41));
    },
  });

  await driver.init();
  await driver.openUrl('https://example.com/', { settleMs: 1 });
  assert.equal(await driver.evalJson('return 42;'), 42);
  const b64 = await driver.captureViewBase64();
  assert.equal(Buffer.from(b64, 'base64').length, 5000);
  await driver.screenshot('x-following-01', 'https://example.com/');
  await driver.close();

  assert.equal(closedWinId, 'win-900');
  assert.equal(fs.readdirSync(runDir).some(f => f.startsWith('.tmp-cua-')), false);
  for (const call of scripts) {
    assert.equal(/\bactivate\b/i.test(call.script), false, `Script must not call activate:\n${call.script}`);
    assert.equal(/\bfocus\b/i.test(call.script), false, `Script must not call focus:\n${call.script}`);
    assert.ok(call.script.includes('tell application "Dia"'), `Script must use static Dia target:\n${call.script}`);
    assert.equal(call.script.includes('tell application (item'), false, `Script must not use dynamic target:\n${call.script}`);
  }
});

test('gpt-6.1-terra Responses API assists empty dynamic blog indexes statelessly and skips CAPTCHAs', async t => {
  const f = makeCollectRunFixture(t, { blogLinks: [] });
  const calls = [];
  const responsesFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    if (calls.length === 1) {
      return new Response(JSON.stringify({
        output: [
          { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC_TOKEN_1' },
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'inspect_blog_index',
            arguments: JSON.stringify({ action: 'scroll', selector: null, scroll_y: 600, article_urls: [] }),
          },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      output: [
        {
          type: 'function_call',
          call_id: 'call_2',
          name: 'inspect_blog_index',
          arguments: JSON.stringify({
            action: 'done',
            selector: null,
            scroll_y: null,
            article_urls: ['https://example.com/blog/post-one', 'https://untrusted.example.org/blog/evil'],
          }),
        },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const res = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    cuaModel: 'gpt-6.1-terra',
    deps: {
      browser: f.browser,
      fetchFeeds: f.fetchFeeds,
      fetchImpl: f.fetchImpl,
      clock: f.clock,
      sleep: f.sleep,
      apiKey: 'test-openai-key',
      responsesFetch,
    },
  });
  assert.equal(res.status, 'collection_imported');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(calls[0].headers.Authorization, 'Bearer test-openai-key');
  assert.equal(calls[0].body.model, 'gpt-6.1-terra');
  assert.equal(calls[0].body.store, false);
  assert.equal(calls[0].body.previous_response_id, undefined);
  assert.equal(calls[0].body.temperature, undefined);
  assert.deepEqual(calls[0].body.include, ['reasoning.encrypted_content']);
  assert.equal(calls[0].body.reasoning.effort, 'low');
  assert.ok(calls[0].body.input[0].content.some(c => c.type === 'input_image'));
  assert.ok(calls[1].body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'ENC_TOKEN_1'));
  assert.ok(calls[1].body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_1'));

  const bundle = JSON.parse(fs.readFileSync(path.join(f.runDir, 'browser-capture.json'), 'utf8'));
  assert.deepEqual(bundle.blogs.map(b => b.url), ['https://example.com/blog/post-one']);

  const fBlocked = makeCollectRunFixture(t, { blogLinks: [], blockedBlog: true });
  let blockedCalls = 0;
  const blockedRes = await collectMacRun({
    runDir: fBlocked.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: {
      browser: fBlocked.browser,
      fetchFeeds: fBlocked.fetchFeeds,
      fetchImpl: fBlocked.fetchImpl,
      clock: fBlocked.clock,
      sleep: fBlocked.sleep,
      apiKey: 'test-openai-key',
      responsesFetch: async () => { blockedCalls += 1; throw new Error('Should not call CUA on CAPTCHA'); },
    },
  });
  assert.equal(blockedCalls, 0);
  assert.ok(blockedRes.limitations.some(msg => msg.includes('anti-bot/CAPTCHA')));
});

const baseDeps = f => ({ browser: f.browser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep });

test('Gmail CLI reads no mail unless sendAs positively lists the configured account', async t => {
  const prevEnv = process.env.GOS_GMAIL_CLI;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.GOS_GMAIL_CLI;
    else process.env.GOS_GMAIL_CLI = prevEnv;
  });
  for (const sendAsJson of ['{"sendAs":[]}', '{}', '{"sendAs":[{"sendAsEmail":"other@example.com"}]}']) {
    const f = makeCollectRunFixture(t, { gmail: { account: 'newsletter@example.com', mode: 'gmail-cli' } });
    const readMarker = path.join(f.root, 'read-invoked');
    const fakeCliPath = path.join(f.root, 'fake-gmail.sh');
    fs.writeFileSync(fakeCliPath, `#!/bin/sh
if [ "$2" = "sendas" ]; then echo '${sendAsJson}'; exit 0; fi
touch "${readMarker}"
echo '{"urls":["https://example.com/newsletter-public-original"]}'
`, { mode: 0o755 });
    process.env.GOS_GMAIL_CLI = fakeCliPath;
    const res = await collectMacRun({ runDir: f.runDir, backend: 'apple-events', maxFollowingPages: 1, maxSearchPages: 1, deps: baseDeps(f) });
    assert.equal(fs.existsSync(readMarker), false, `mail was read for sendAs ${sendAsJson}`);
    assert.ok(res.limitations.some(msg => msg.includes('did not confirm newsletter@example.com')), sendAsJson);
    const sups = JSON.parse(fs.readFileSync(path.join(f.runDir, 'supplements.public.json'), 'utf8'));
    assert.equal(sups.some(s => s.url.includes('newsletter-public-original')), false);
  }
});

function markerDriver(t, { findCgWindowId, screencapture }) {
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-driver-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const state = { probe: '', title: 'User Visible Page Title', closed: false, titles: [] };
  const driver = createAppleEventsBrowserDriver({
    browserApp: 'Dia', runDir, startedAt: '2026-11-14T02:35:00.000Z', evidenceMode: 'screenshot',
    clock: () => Date.parse('2026-11-14T02:36:00.000Z'), sleep: async () => {},
    osascript: (script, argv) => {
      if (script.includes('make new window')) {
        state.probe = String(argv[0]).match(/gos-xdaily-bg-[a-f0-9]+/)[0];
        return 'win-1\ntab-1\n';
      }
      if (script.includes('close window id')) { state.closed = true; return 'ok'; }
      if (script.includes('javascript')) {
        const js = argv[2];
        if (js.includes('1 + 1 === 2')) return JSON.stringify({ __ok: true, value: { ok: true, title: state.probe, ready: 'complete' } });
        const set = js.match(/document\.title = ("(?:[^"\\]|\\.)*")/);
        if (set) {
          const prev = state.title;
          state.title = JSON.parse(set[1]);
          state.titles.push(state.title);
          return JSON.stringify({ __ok: true, value: js.includes('return prev') ? prev : true });
        }
        return JSON.stringify({ __ok: true, value: true });
      }
      return '';
    },
    findCgWindowId: (app, marker) => findCgWindowId(marker, state),
    screencapture,
  });
  return { driver, state, runDir };
}

test('background driver fails closed instead of binding or capturing a window without its own marker', async t => {
  const unbound = markerDriver(t, { findCgWindowId: () => null, screencapture: () => { throw new Error('must not capture'); } });
  await assert.rejects(unbound.driver.init(), /No capturable background window/);
  assert.equal(unbound.state.closed, true);

  const markers = [];
  const captured = [];
  const rebound = markerDriver(t, {
    findCgWindowId: (marker, state) => { markers.push(marker); return marker === state.probe ? '11' : '22'; },
    screencapture: (cgId, absPath) => {
      captured.push(cgId);
      if (cgId === '11') throw new Error('stale window id');
      fs.writeFileSync(absPath, Buffer.alloc(5000, 0x41));
    },
  });
  await rebound.driver.init();
  await rebound.driver.screenshot('shot-01', 'https://example.com/');
  assert.deepEqual(captured, ['11', '22']);
  assert.match(markers[1], /^gos-xdaily-bg-[a-f0-9]{8}$/);
  assert.notEqual(markers[1], rebound.state.probe);
  assert.ok(!markers.includes('User Visible Page Title'));
  assert.equal(rebound.state.title, 'User Visible Page Title');

  const lost = markerDriver(t, {
    findCgWindowId: (marker, state) => (marker === state.probe ? '11' : null),
    screencapture: () => { throw new Error('stale window id'); },
  });
  await lost.driver.init();
  await assert.rejects(lost.driver.screenshot('shot-01', 'https://example.com/'), /refusing to capture another window/);
  assert.equal(lost.state.title, 'User Visible Page Title');
  assert.equal(fs.existsSync(path.join(lost.runDir, 'evidence', 'shot-01.jpg')), false);
});

test('CUA assist stops without another request once a click leaves the blog origin', async t => {
  const f = makeCollectRunFixture(t, { blogLinks: [] });
  let clicked = false;
  const origEval = f.browser.evalJson;
  f.browser.evalJson = async js => {
    if (js.includes('el.click()')) { clicked = true; return true; }
    if (clicked && js.includes('blocked') && js.includes('candidates')) {
      return { href: 'https://accounts.example.org/private', title: 'Private', blocked: false, textSample: 'PRIVATE-PAGE-TEXT', candidates: [] };
    }
    return origEval(js);
  };
  let views = 0;
  f.browser.captureViewBase64 = async () => { views += 1; return Buffer.from('VIEW').toString('base64'); };
  const bodies = [];
  const res = await collectMacRun({
    runDir: f.runDir, backend: 'apple-events', maxFollowingPages: 1, maxSearchPages: 1,
    deps: { ...baseDeps(f), apiKey: 'test-openai-key',
      responsesFetch: async (_url, init) => {
        bodies.push(init.body);
        return new Response(JSON.stringify({ output: [{ type: 'function_call', call_id: 'c1', name: 'inspect_blog_index',
          arguments: JSON.stringify({ action: 'click', selector: 'a.external', scroll_y: null, article_urls: [] }) }] }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      } },
  });
  assert.equal(clicked, true);
  assert.equal(bodies.length, 1);
  assert.equal(views, 1);
  assert.ok(!bodies.join('').includes('PRIVATE-PAGE-TEXT'));
  assert.ok(res.limitations.some(msg => msg.includes('navigated outside its configured origin')));
});

test('unusable CUA key is a recorded limitation that survives resume, and observed post times are not rewritten', async t => {
  const saved = {};
  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_API_KEY_FILE']) { saved[name] = process.env[name]; delete process.env[name]; }
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value; });

  const futureTime = '2026-11-14T02:50:00.000Z';
  const f = makeCollectRunFixture(t, { blogLinks: [], karpathyTime: futureTime });
  const jsonKeyFile = path.join(f.root, 'auth.json');
  fs.writeFileSync(jsonKeyFile, JSON.stringify({ OPENAI_API_KEY: 'not-a-codex-key-line' }));
  const res = await collectMacRun({
    runDir: f.runDir, backend: 'apple-events', maxFollowingPages: 1, maxSearchPages: 1, apiKeyFile: jsonKeyFile,
    deps: { ...baseDeps(f), responsesFetch: async () => { throw new Error('no key, no request'); } },
  });
  assert.ok(res.limitations.some(msg => /had no usable API key \(auth\.json: Expected one CODEX_API_KEY/.test(msg)), JSON.stringify(res.limitations));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.runDir, 'collection-limitations.json'), 'utf8')), res.limitations);

  const bundle = JSON.parse(fs.readFileSync(path.join(f.runDir, 'browser-capture.json'), 'utf8'));
  assert.equal(bundle.feeds.karpathy.pages[0].items[0].publishedAt, futureTime);

  const resumed = await collectMacRun({ runDir: f.runDir, backend: 'apple-events', deps: { clock: f.clock } });
  assert.deepEqual(resumed.limitations, res.limitations);
});

test('subscribed posts keep a reserved share of the supplement queue ahead of timeline links', async () => {
  const { orderSupplementQueue } = await import('../deployment/mac/mac-collect.mjs');
  const subscriptionUrls = Array.from({ length: 6 }, (_, i) => `https://writer${i}.substack.com/p/post`);
  const timelineUrls = Array.from({ length: 30 }, (_, i) => `https://news.example/story/${i}`);
  const queue = orderSupplementQueue({ subscriptionUrls, timelineUrls, mailUrls: ['https://mail.example/a'], limit: 12 });
  assert.deepEqual(queue.slice(0, 4), subscriptionUrls.slice(0, 4));
  assert.equal(queue[4], timelineUrls[0]);
  assert.deepEqual(queue.slice(-3), [...subscriptionUrls.slice(4), 'https://mail.example/a']);
  assert.equal(queue.length, 37);
});

test('sanitizeXItems retains non-negative engagement metrics and rejects malformed fields', () => {
  const cleaned = sanitizeXItems([
    {
      url: 'https://x.com/alice/status/1',
      text: 'Post with engagement',
      publishedAt: '2026-11-14T01:00:00Z',
      links: [{ href: 'https://example.com/a', text: 'a' }],
      metrics: { replies: 12, reposts: 34, likes: 120, bookmarks: 45, views: 5200, ignored: 99 },
    },
    {
      url: 'https://x.com/bob/status/2',
      text: 'Post with invalid metrics',
      publishedAt: null,
      links: [],
      metrics: { bookmarks: -3, likes: 1.5, views: '500' },
    },
  ]);
  assert.deepEqual(cleaned[0].metrics, { replies: 12, reposts: 34, likes: 120, bookmarks: 45, views: 5200 });
  assert.equal(cleaned[1].metrics, undefined);
});

test('inferBlogPublishedAt parses DeepSeek newsYYMMDD and Hazy ISO path slugs when DOM lacks dates', () => {
  const now = Date.parse('2026-11-14T10:00:00.000Z');
  assert.equal(inferBlogPublishedAt('2026-11-13T12:30:00Z', '/news/news261101', now), '2026-11-13T12:30:00.000Z');
  assert.equal(inferBlogPublishedAt(null, '/news/news261113', now), '2026-11-13T00:00:00.000Z');
  assert.equal(inferBlogPublishedAt(null, '/blog/2026-10-12-ncm', now), '2026-10-12T00:00:00.000Z');
  assert.equal(inferBlogPublishedAt(null, '/news/news261120', now), null);
  assert.equal(inferBlogPublishedAt(null, '/news/news260231', now), null);
});

test('Anthropic Engineering blog pattern covers both /engineering/ and /research/ paths', () => {
  const cfg = JSON.parse(fs.readFileSync(new URL('../config/sources.json', import.meta.url), 'utf8'));
  const anthropic = cfg.blogs.find(b => b.name === 'Anthropic Engineering');
  const re = new RegExp(anthropic.articlePattern);
  assert.equal(re.test('/engineering/claude-code-sandboxing'), true);
  assert.equal(re.test('/research/constitutional-classifiers'), true);
  assert.equal(re.test('/research/team/alignment'), false);
  assert.equal(re.test('/news/claude-4'), false);
});

test('createAppleEventsBrowserDriver rejects unsafe browserApp names', t => {
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-appname-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  for (const badApp of ['Dia" & do shell script "id', '', 'Dia\nquit']) {
    assert.throws(
      () => createAppleEventsBrowserDriver({ browserApp: badApp, runDir, startedAt: '2026-11-14T02:35:00.000Z' }),
      /Invalid browser application name/,
    );
  }
});

test('Dia AppleScript templates compile cleanly against Dia.app dictionary via osacompile', async t => {
  if (process.platform !== 'darwin' || !fs.existsSync('/Applications/Dia.app')) {
    t.skip('Requires macOS with /Applications/Dia.app');
    return;
  }
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-osacompile-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const scripts = [];
  let marker = '';
  let tabSeq = 0;
  const driver = createAppleEventsBrowserDriver({
    browserApp: 'Dia',
    runDir,
    startedAt: '2026-11-14T02:35:00.000Z',
    evidenceMode: 'screenshot',
    clock: () => Date.parse('2026-11-14T02:36:00.000Z'),
    sleep: async () => {},
    osascript: (script, argv) => {
      scripts.push(script);
      if (script.includes('make new window')) {
        marker = String(argv[0] || '').match(/gos-xdaily-bg-[a-f0-9]+/)?.[0] ?? '';
        tabSeq += 1;
        return `win-1\ntab-${tabSeq}\ntab-init`;
      }
      if (script.includes('make new tab')) {
        tabSeq += 1;
        return `tab-${tabSeq}`;
      }
      if (script.includes('loading of tab id')) return 'false';
      if (script.includes('javascript')) {
        const js = argv[2] || '';
        if (js.includes('1 + 1 === 2')) return JSON.stringify({ __ok: true, value: { ok: true, title: marker, ready: 'complete' } });
        if (js.includes('readyState')) return JSON.stringify({ __ok: true, value: { readyState: 'complete', href: 'https://example.com/' } });
        return JSON.stringify({ __ok: true, value: 1 });
      }
      return 'ok';
    },
    findCgWindowId: () => '999',
    screencapture: () => {},
  });

  await driver.init();
  await driver.openUrl('https://example.com/', { settleMs: 1 });
  await driver.evalJson('return 1;');
  await driver.close();

  const uniqueScripts = [...new Set(scripts)];
  assert.equal(uniqueScripts.length, 6);
  uniqueScripts.forEach((script, idx) => {
    const outPath = path.join(runDir, `script-${idx}.scpt`);
    const res = spawnSync('/usr/bin/osacompile', ['-o', outPath, '-e', script], { encoding: 'utf8' });
    assert.equal(res.status, 0, `osacompile failed for script ${idx}: ${res.stderr}\n${script}`);
  });
});

test('apple-events defaults to dom_snapshot without calling findCgWindowId or screencapture and degrades captureViewBase64 cleanly', async t => {
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-dom-driver-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  let marker = '';
  let tabSeq = 0;
  const driver = createAppleEventsBrowserDriver({
    browserApp: 'Dia',
    runDir,
    startedAt: '2026-11-14T02:35:00.000Z',
    clock: () => Date.parse('2026-11-14T02:36:00.000Z'),
    sleep: async () => {},
    osascript: (script, argv) => {
      if (script.includes('make new window')) {
        marker = String(argv[0] || '').match(/gos-xdaily-bg-[a-f0-9]+/)?.[0] ?? '';
        tabSeq += 1;
        return `win-1\ntab-${tabSeq}\ntab-init`;
      }
      if (script.includes('make new tab')) { tabSeq += 1; return `tab-${tabSeq}`; }
      if (script.includes('loading of tab id')) return 'false';
      if (script.includes('javascript')) {
        const js = argv[2] || '';
        if (js.includes('1 + 1 === 2')) return JSON.stringify({ __ok: true, value: { ok: true, title: marker, ready: 'complete' } });
        if (js.includes('readyState')) return JSON.stringify({ __ok: true, value: { readyState: 'complete', href: 'https://x.com/home' } });
        if (js.includes('textLength')) {
          return JSON.stringify({ __ok: true, value: { href: 'https://x.com/home', title: 'Home / X', textLength: 21, text: 'SYNTHETIC dom content' } });
        }
        return JSON.stringify({ __ok: true, value: true });
      }
      return 'ok';
    },
    findCgWindowId: () => { throw new Error('findCgWindowId must not run in dom_snapshot mode'); },
    screencapture: () => { throw new Error('screencapture failed on locked screen'); },
  });

  await driver.init();
  await driver.openUrl('https://x.com/home', { settleMs: 1 });
  const entry = await driver.screenshot('xFollowing-01', 'https://x.com/home');
  assert.equal(entry.kind, 'dom_snapshot');
  assert.equal(entry.path, 'evidence/xFollowing-01.dom.json');
  const savedBytes = fs.readFileSync(path.join(runDir, entry.path));
  assert.equal(sha256(savedBytes), entry.sha256);
  const parsed = JSON.parse(savedBytes.toString('utf8'));
  assert.equal(parsed.text, 'SYNTHETIC dom content');
  assert.equal(parsed.observedHref, 'https://x.com/home');
  assert.equal(await driver.captureViewBase64(), null);
  await driver.close();
});

test('collectMacRun end-to-end with dom_snapshot evidence passes import and buildReviewSnapshot', async t => {
  const f = makeCollectRunFixture(t, { karpathyTime: '2026-11-14T01:30:00.000Z' });
  const domBrowser = {
    ...f.browser,
    async captureViewBase64() { return null; },
    async screenshot(id, url) {
      if (url.includes('mail.google.com')) throw new Error('Must never capture private Gmail');
      const rel = `evidence/${id}.dom.json`;
      const payload = JSON.stringify({ schemaVersion: 1, kind: 'dom_snapshot', id, url, text: `SYNTHETIC DOM ${id}` });
      fs.mkdirSync(path.join(f.runDir, 'evidence'), { recursive: true });
      fs.writeFileSync(path.join(f.runDir, rel), payload);
      const entry = { id, kind: 'dom_snapshot', url, capturedAt: '2026-11-14T02:36:00.000Z', path: rel, sha256: sha256(payload) };
      const all = f.browser.getEvidence();
      all.push(entry);
      return entry;
    },
  };
  const res = await collectMacRun({
    runDir: f.runDir,
    backend: 'apple-events',
    maxFollowingPages: 1,
    maxSearchPages: 1,
    deps: { browser: domBrowser, fetchFeeds: f.fetchFeeds, fetchImpl: f.fetchImpl, clock: f.clock, sleep: f.sleep },
  });
  assert.equal(res.status, 'collection_imported');
  const merged = JSON.parse(fs.readFileSync(res.sourcesMerged, 'utf8'));
  assert.ok(merged.provenance.evidence.some(ev => ev.kind === 'dom_snapshot'));
  fs.writeFileSync(path.join(f.runDir, 'digest.md'), '# X AI 日报 2026-11-14\n\n## Frameworks / Infra\n- **Synth**：https://x.com/alice/status/1\n');
  fs.writeFileSync(path.join(f.runDir, 'canonical-materials.json'), '{"sources":[]}\n');
  const snapshot = buildReviewSnapshot({
    rootDir: f.runDir,
    digestPath: 'digest.md',
    sourcesPath: 'sources.merged.json',
    materialsPaths: ['canonical-materials.json'],
    evidencePaths: merged.provenance.evidence.map(ev => ev.path),
    renderedMarkdown: '# X AI 日报 2026-11-14',
    authorId: 'pipeline:test',
  });
  assert.match(snapshot.snapshotSha256, /^[a-f0-9]{64}$/);
});

test('captureViewBase64 returns null in dom_snapshot mode when screencapture exits without writing a file', async t => {
  const runDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'xdaily-noop-sc-'));
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  let marker = '';
  const driver = createAppleEventsBrowserDriver({
    browserApp: 'Dia',
    runDir,
    startedAt: '2026-11-14T02:35:00.000Z',
    clock: () => Date.parse('2026-11-14T02:36:00.000Z'),
    sleep: async () => {},
    osascript: (script, argv) => {
      if (script.includes('make new window')) {
        marker = String(argv[0] || '').match(/gos-xdaily-bg-[a-f0-9]+/)?.[0] ?? '';
        return 'win-1\ntab-1\n';
      }
      if (script.includes('javascript')) {
        const js = argv[2] || '';
        if (js.includes('1 + 1 === 2')) return JSON.stringify({ __ok: true, value: { ok: true, title: marker, ready: 'complete' } });
        if (js.includes('document.title =')) return JSON.stringify({ __ok: true, value: 'Blog Index' });
        return JSON.stringify({ __ok: true, value: true });
      }
      return 'ok';
    },
    findCgWindowId: () => '999',
    screencapture: () => {},
  });
  await driver.init();
  assert.equal(await driver.captureViewBase64(), null);
  await driver.close();
});

test('X_EXTRACT_SCRIPT supports new X.com Tailwind/Base-UI DOM with snowflake timestamps, quotes, metrics, and ad skip', () => {
  const makeNode = (tag, attrs = {}, children = [], text = '') => {
    const node = {
      tagName: tag.toUpperCase(),
      id: attrs.id ?? '',
      className: attrs.className ?? '',
      innerText: text,
      attrs,
      children,
      parentElement: null,
      clicked: false,
      click() { node.clicked = true; },
      getAttribute: k => (k === 'id' ? (node.id || null) : k === 'class' ? (node.className || null) : (attrs[k] ?? null)),
      closest(sel) {
        for (let cur = node; cur; cur = cur.parentElement) {
          if (matches(cur, sel)) return cur;
        }
        return null;
      },
      querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const walk = cur => {
          for (const ch of cur.children) {
            if (parts.some(p => matches(ch, p))) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      querySelector(sel) { return node.querySelectorAll(sel)[0] ?? null; },
    };
    for (const ch of children) ch.parentElement = node;
    return node;
  };
  const matches = (el, sel) => {
    if (sel === 'article') return el.tagName === 'ARTICLE';
    if (sel === 'article button') return el.tagName === 'BUTTON' && Boolean(el.parentElement?.closest('article'));
    if (sel === 'article[data-testid="tweet"]') return el.tagName === 'ARTICLE' && el.getAttribute('data-testid') === 'tweet';
    if (sel === 'article[data-testid="tweet"] button[data-testid="tweet-text-show-more-link"]') return false;
    if (sel === '[data-slot="embedded-tweet-frame"]') return el.getAttribute('data-slot') === 'embedded-tweet-frame';
    if (sel === 'span') return el.tagName === 'SPAN';
    if (sel === 'div') return el.tagName === 'DIV';
    if (sel === 'span, div') return el.tagName === 'SPAN' || el.tagName === 'DIV';
    if (sel === 'a[href*="/status/"]') return el.tagName === 'A' && String(el.getAttribute('href') || '').includes('/status/');
    if (sel === 'time[datetime]') return el.tagName === 'TIME' && el.getAttribute('datetime') != null;
    if (sel === '[data-testid="tweetText"]') return el.getAttribute('data-testid') === 'tweetText';
    if (sel === 'div[dir="auto"]') return el.tagName === 'DIV' && el.getAttribute('dir') === 'auto';
    if (sel === 'a[href]') return el.tagName === 'A' && el.getAttribute('href') != null;
    if (sel === 'a[href$="/analytics"]') return el.tagName === 'A' && String(el.getAttribute('href') || '').endsWith('/analytics');
    if (sel === '[role="group"][aria-label]') return el.getAttribute('role') === 'group' && el.getAttribute('aria-label') != null;
    const eng = sel.match(/^\[data-engagement-action="([^"]+)"\]$/);
    if (eng) return el.getAttribute('data-engagement-action') === eng[1];
    return false;
  };

  const showMoreBtn = makeNode('button', {}, [], 'Show more');
  const quoteArticle = makeNode('article', { role: 'none' }, [
    makeNode('a', { id: '_r_q_', href: '/quoted_author/status/2131199518591070592' }, [], '1h'),
    makeNode('div', { dir: 'auto', className: 'text-body line-clamp-5' }, [], 'Quoted claim text'),
  ]);
  const quoteFrame = makeNode('div', { 'data-slot': 'embedded-tweet-frame', 'data-href': '/quoted_author/status/2131199518591070592' }, [quoteArticle]);
  const nestedWrapper = makeNode('article', { role: 'none' }, [
    makeNode('div', { dir: 'auto', className: 'font-semibold truncate' }, [], 'Alice'),
    makeNode('a', { id: '_r_3f_-time', href: '/alice/status/2131226901536792776' }, [], '1m'),
    makeNode('div', { dir: 'auto', className: 'font-normal whitespace-pre-wrap' }, [], 'Main post body about kernels'),
    makeNode('a', { href: 'https://arxiv.org/abs/2612.00001' }, [], 'Paper'),
    showMoreBtn,
    quoteFrame,
    makeNode('button', { 'data-engagement-action': 'reply' }, [], '12'),
    makeNode('button', { 'data-engagement-action': 'retweet' }, [], '34'),
    makeNode('button', { 'data-engagement-action': 'like' }, [], '1.2K'),
    makeNode('button', { 'data-engagement-action': 'bookmark' }, [], '45'),
    makeNode('a', { href: '/alice/status/2131226901536792776/analytics', 'aria-label': '5200 views. View post analytics' }, [], '5.2K'),
  ]);
  const topPost = makeNode('article', { role: 'none' }, [nestedWrapper]);
  const adPost = makeNode('article', { role: 'none' }, [
    makeNode('a', { id: '_r_ad_-time', href: '/sponsor/status/2091995857826590782' }, [], 'Ad'),
    makeNode('span', {}, [], 'Ad from sponsor.example'),
    makeNode('div', { dir: 'auto', className: 'whitespace-pre-wrap' }, [], 'Buy something'),
  ]);
  const root = makeNode('body', {}, [topPost, adPost]);
  const document = {
    querySelectorAll: sel => root.querySelectorAll(sel),
    querySelector: sel => root.querySelector(sel),
  };
  const result = JSON.parse(JSON.stringify(vm.runInNewContext(`(() => { ${X_EXTRACT_SCRIPT} })()`, {
    document,
    location: { href: 'https://x.com/home', pathname: '/home' },
    URL,
    BigInt,
    Date,
    Number,
    String,
    Object,
    Array,
    Set,
    Map,
  })));
  assert.equal(showMoreBtn.clicked, true);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].url, 'https://x.com/alice/status/2131226901536792776');
  assert.equal(result.items[0].publishedAt, '2026-12-11T03:17:44.264Z');
  assert.equal(result.items[0].text, 'Main post body about kernels\n\n[Quote] Quoted claim text');
  assert.deepEqual(result.items[0].links, [{ href: 'https://arxiv.org/abs/2612.00001', text: 'Paper' }]);
  assert.deepEqual(result.items[0].metrics, { replies: 12, reposts: 34, likes: 1200, bookmarks: 45, views: 5200 });
});
