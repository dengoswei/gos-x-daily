import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  backfillDailyDoc,
  formatDailyDigestForLarkDoc,
  loadAcceptedDailyDigests,
  syncDailyDoc,
} from '../deployment/mac/daily-doc.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');

function writeLedgerDay(ledgerDir, { date, revision = false, messageId = 'om_test', markdown }) {
  const key = `xdaily-gos-daily-${date}${revision ? '-revision' : ''}`;
  const prefix = path.join(ledgerDir, hash(key));
  fs.writeFileSync(`${prefix}.receipt.json`, JSON.stringify({
    date,
    idempotencyKey: key,
    messageId,
  }));
  fs.writeFileSync(`${prefix}.plan.json`, JSON.stringify({
    args: ['im', '+messages-send', '--as', 'bot', '--user-id', 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '--markdown', markdown, '--idempotency-key', key],
  }));
}

test('formatDailyDigestForLarkDoc shifts headings down and escapes literal angle brackets outside code spans', () => {
  const raw = '# X AI 日报 2026-12-07\n\n## Frameworks / Infra\n\n- **测试**：当 a < b 且 `<tag>` 保留字面量，[原文](https://example.com) 不变。';
  const formatted = formatDailyDigestForLarkDoc(raw, '2026-12-07');
  assert.match(formatted.markdown, /^## X AI 日报 2026-12-07/m);
  assert.match(formatted.markdown, /^### Frameworks \/ Infra/m);
  assert.match(formatted.markdown, /当 a \\< b 且 `<tag>` 保留字面量/);
  assert.match(formatted.markdown, /\[原文\]\(https:\/\/example\.com\)/);
});

test('loadAcceptedDailyDigests filters 30-day window, prefers revisions, ignores alerts, and sorts newest-first', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-doc-ledger-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writeLedgerDay(root, { date: '2026-11-07', markdown: '# X AI 日报 2026-11-07\n\n## Quick Hits\n\n- 旧闻' });
  writeLedgerDay(root, { date: '2026-11-08', markdown: '# X AI 日报 2026-11-08\n\n## Quick Hits\n\n- 边界日' });
  writeLedgerDay(root, { date: '2026-11-10', markdown: '# X AI 日报 2026-11-10\n\n## Quick Hits\n\n- 原版' });
  writeLedgerDay(root, { date: '2026-11-10', revision: true, messageId: 'om_rev', markdown: '# X AI 日报 2026-11-10\n\n## Quick Hits\n\n- 修订版' });
  writeLedgerDay(root, { date: '2026-12-07', markdown: '# X AI 日报 2026-12-07\n\n## Quick Hits\n\n- 最新' });

  const alertPrefix = path.join(root, hash('xdaily-gos-daily-2026-12-07-failure-alert'));
  fs.writeFileSync(`${alertPrefix}.receipt.json`, JSON.stringify({
    date: '2026-12-07',
    idempotencyKey: 'xdaily-gos-daily-2026-12-07-failure-alert',
    messageId: 'om_alert',
  }));

  const loaded = loadAcceptedDailyDigests(root, { days: 30, endDate: '2026-12-07' });
  assert.deepEqual(loaded.map(item => item.date), ['2026-12-07', '2026-11-10', '2026-11-08']);
  assert.match(loaded[1].markdown, /修订版/);
  assert.equal(loaded[1].isRevision, true);
});

test('backfillDailyDoc creates doc in newest-first batches and syncDailyDoc prepends new days idempotently', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-doc-pub-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, 'ledger');
  fs.mkdirSync(ledgerDir);
  const stateFile = path.join(root, 'daily-doc-state.json');
  const config = { profile: 'cli_test_app', ledgerDir, cli: { path: '/usr/bin/true' } };

  writeLedgerDay(ledgerDir, { date: '2026-12-05', markdown: `# X AI 日报 2026-12-05\n\n${'x'.repeat(120)}` });
  writeLedgerDay(ledgerDir, { date: '2026-12-06', markdown: `# X AI 日报 2026-12-06\n\n${'y'.repeat(120)}` });

  const calls = [];
  const runCli = (_config, args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[1] === '+create') {
      return { ok: true, data: { document: { document_id: 'doxcnDaily1', url: 'https://example.feishu.cn/docx/doxcnDaily1' } } };
    }
    return { ok: true, data: { document: { revision_id: calls.length + 1 } } };
  };

  const backfilled = backfillDailyDoc({
    config,
    ledgerDir,
    stateFile,
    days: 30,
    endDate: '2026-12-06',
    batchMaxChars: 160,
    runCli,
  });
  assert.equal(backfilled.status, 'doc_created');
  assert.equal(backfilled.count, 2);
  assert.equal(backfilled.newestDate, '2026-12-06');
  assert.equal(backfilled.oldestDate, '2026-12-05');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args[1], '+create');
  assert.match(calls[0].input, /^## X AI 日报 2026-12-06/m);
  assert.equal(calls[1].args[calls[1].args.indexOf('--command') + 1], 'append');
  assert.match(calls[1].input, /^## X AI 日报 2026-12-05/m);

  const dupSync = syncDailyDoc({ config, date: '2026-12-06', ledgerDir, stateFile, runCli });
  assert.equal(dupSync.status, 'already_published');
  assert.equal(calls.length, 2);

  writeLedgerDay(ledgerDir, { date: '2026-12-07', markdown: '# X AI 日报 2026-12-07\n\n## Quick Hits\n\n- 新一日' });
  const nextSync = syncDailyDoc({ config, date: '2026-12-07', ledgerDir, stateFile, runCli });
  assert.equal(nextSync.status, 'doc_updated');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args[calls[2].args.indexOf('--command') + 1], 'block_insert_after');
  assert.equal(calls[2].args[calls[2].args.indexOf('--block-id') + 1], '0');
  assert.match(calls[2].input, /^## X AI 日报 2026-12-07/m);
});

test('syncDailyDoc sends idempotent doc-link reminders and Feishu tasks with non-fatal task fallback', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-doc-notify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, 'ledger');
  fs.mkdirSync(ledgerDir);
  const stateFile = path.join(root, 'daily-doc-state.json');
  const config = {
    profile: 'cli_test_app',
    userId: 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ledgerDir,
    cli: { path: '/usr/bin/true' },
  };
  writeLedgerDay(ledgerDir, { date: '2026-12-07', markdown: '# X AI 日报 2026-12-07\n\n## Quick Hits\n\n- 提醒测试' });

  let failTask = true;
  const calls = [];
  const runCli = (_config, args) => {
    calls.push(args);
    if (args[0] === 'docs' && args[1] === '+create') {
      return { ok: true, data: { document: { document_id: 'doxcnDailyNotify', url: 'https://example.feishu.cn/docx/doxcnDailyNotify' } } };
    }
    if (args[0] === 'im' && args[1] === '+messages-send') {
      assert.equal(args[args.indexOf('--idempotency-key') + 1], 'gos-x-daily-doc-notify-2026-12-07');
      assert.match(args[args.indexOf('--content') + 1], /https:\/\/example\.feishu\.cn\/docx\/doxcnDailyNotify/);
      return { ok: true, data: { message_id: 'om_dailynotify1' } };
    }
    if (args[0] === 'task' && args[1] === '+create') {
      if (failTask) throw new Error('missing scope task:task:write');
      assert.equal(args[args.indexOf('--assignee') + 1], 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      assert.equal(args[args.indexOf('--idempotency-key') + 1], 'gos-x-daily-task-2026-12-07');
      return { ok: true, data: { task: { guid: 'daily-task-1', url: 'https://example.feishu.cn/task/daily-task-1' } } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const first = syncDailyDoc({ config, date: '2026-12-07', ledgerDir, stateFile, notify: true, createTask: true, runCli });
  assert.equal(first.status, 'doc_created');
  assert.equal(first.notification.status, 'notified');
  assert.equal(first.task.status, 'task_failed');

  failTask = false;
  const second = syncDailyDoc({ config, date: '2026-12-07', ledgerDir, stateFile, notify: true, createTask: true, runCli });
  assert.equal(second.status, 'already_published');
  assert.equal(second.notification.status, 'already_notified');
  assert.equal(second.task.status, 'task_created');
  assert.equal(second.task.taskGuid, 'daily-task-1');

  const third = syncDailyDoc({ config, date: '2026-12-07', ledgerDir, stateFile, notify: true, createTask: true, runCli });
  assert.equal(third.notification.status, 'already_notified');
  assert.equal(third.task.status, 'already_created');
  assert.equal(calls.filter(args => args[0] === 'im').length, 1);
  assert.equal(calls.filter(args => args[0] === 'task').length, 2);
});

test('syncDailyDoc accepts direct markdown input without an existing ledger receipt and stays idempotent', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'daily-doc-direct-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ledgerDir = path.join(root, 'empty-ledger');
  fs.mkdirSync(ledgerDir);
  const stateFile = path.join(root, 'daily-doc-state.json');
  const config = {
    profile: 'cli_test_app',
    userId: 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ledgerDir,
    cli: { path: '/usr/bin/true' },
  };
  const markdown = '# X AI 日报 2026-12-08\n\n## Frameworks / Infra\n\n- **Direct sync**：直接同步 Markdown。[原文](https://example.com/direct)';
  const calls = [];
  const runCli = (_config, args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[0] === 'docs' && args[1] === '+create') {
      return { ok: true, data: { document: { document_id: 'doxcnDirect1', url: 'https://example.feishu.cn/docx/doxcnDirect1' } } };
    }
    if (args[0] === 'im' && args[1] === '+messages-send') {
      return { ok: true, data: { message_id: 'om_directnotify1' } };
    }
    if (args[0] === 'task' && args[1] === '+create') {
      return { ok: true, data: { task: { guid: 'direct-task-1', url: 'https://example.feishu.cn/task/direct-task-1' } } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const first = syncDailyDoc({
    config,
    date: '2026-12-08',
    markdown,
    ledgerDir,
    stateFile,
    notify: true,
    createTask: true,
    runCli,
  });
  assert.equal(first.status, 'doc_created');
  assert.equal(first.notification.status, 'notified');
  assert.equal(first.task.status, 'task_created');
  assert.match(calls[0].input, /^## X AI 日报 2026-12-08/m);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.publishedDates['2026-12-08'].messageId, 'om_directnotify1');

  const second = syncDailyDoc({
    config,
    date: '2026-12-08',
    markdown,
    ledgerDir,
    stateFile,
    notify: true,
    createTask: true,
    runCli,
  });
  assert.equal(second.status, 'already_published');
  assert.equal(second.notification.status, 'already_notified');
  assert.equal(second.task.status, 'already_created');
  assert.equal(calls.length, 3);
});
