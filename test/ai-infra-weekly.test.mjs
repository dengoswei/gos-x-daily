import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { collectReleases } from '../ai-infra-weekly/collect.mjs';
import {
  buildAntigravityPrompt,
  buildFollowupPrompt,
  catchUpComments,
  extractCommentText,
  extractDocExcerpt,
  extractDocTitle,
  handleCommentEvent,
  replyMentionsUser,
  watchComments,
} from '../ai-infra-weekly/comment-bridge.mjs';
import { publishWeeklyDoc, renderWeeklyDocMarkdown } from '../ai-infra-weekly/doc.mjs';
import { completedWeek, previewReport, roster } from '../ai-infra-weekly/report.mjs';
import { deliverReport, main as weeklyMain } from '../ai-infra-weekly/run.mjs';
import { initializeDeliveryLedger } from '../delivery-ledger.mjs';
import { normalizedReadback } from '../deployment/mac/transport.mjs';

const week = completedWeek(new Date('2026-11-30T01:30:00Z'));
const report = () => ({
  weekEnding: week.end,
  coverage: Object.fromEntries(roster.weekly.map(project => [project.name, 'checked'])),
  items: [{
    project: 'vLLM', state: 'released', version: 'v0.0.0-test', date: '2026-11-23', title: '修复缓存容量计算',
    change: '覆盖了缓存满时的回退分支。', impact: '影响启用扩展缓存的 rollout。', action: '用现有并发重跑缓存测试。',
    url: 'https://github.com/vllm-project/vllm/releases/tag/v0.0.0-test',
  }],
});

test('weekly window turns over at Shanghai midnight on Monday', () => {
  assert.deepEqual(week, { start: '2026-11-23', lastDay: '2026-11-29', end: '2026-11-30', timezone: 'Asia/Shanghai' });
  assert.equal(completedWeek(new Date('2026-11-29T15:59:59Z')).end, '2026-11-23');
  assert.equal(completedWeek(new Date('2026-11-29T16:00:00Z')).end, '2026-11-30');
});

test('GitHub collection filters by published_at and exposes unavailable sources', async () => {
  const data = await collectReleases(week, async url => {
    if (url.includes('Megatron-LM')) return new Response('', { status: 403 });
    const rows = [
      ['start', '2026-11-22T16:00:00Z', false], ['end', '2026-11-29T16:00:00Z', false],
      ['old', '2026-11-22T15:59:59Z', false], ['rc', '2026-11-23T00:00:00Z', true],
    ];
    return Response.json(rows.map(([tag, published_at, prerelease]) => ({
      tag_name: tag, published_at, prerelease, html_url: `https://github.com/test/test/releases/tag/${tag}`,
      created_at: '2026-01-01T00:00:00Z',
    })));
  });
  assert.equal(data.github.find(result => result.project === 'Megatron Core').status, 'needs_web');
  assert.deepEqual(data.github.find(result => result.project === 'vLLM').releases.map(release => release.tag), ['start']);
});

test('report binds an in-window official source in the native post', () => {
  const data = report();
  data.coverage.NCCL = '发布时间待核实';
  const preview = previewReport(data);
  assert.equal(preview.coverageGaps, 1);
  assert.match(preview.visible, /NCCL.*发布时间待核实/);
  assert.match(preview.visible, /官方来源.*github\.com/);
  assert.throws(() => previewReport({ ...data, items: [{ ...data.items[0], date: week.end }] }), /outside/);
  assert.throws(() => previewReport({ ...data, items: [{ ...data.items[0], url: 'https://github.com/other/repo/releases/tag/v0' }] }), /does not match/);
  assert.throws(() => previewReport({ ...data, items: [{ ...data.items[0], state: 'merged' }] }), /does not match/);
});

test('Feishu delivery reserves one send and never resends after a failed readback', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-weekly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'ledger');
  initializeDeliveryLedger(directory, { notBeforeDate: week.end, createdBy: 'test' });
  const preview = previewReport(report());
  const config = { userId: 'test-user', chatId: 'test-chat', profile: 'test-bot' };
  let sends = 0;
  let readbackMatches = false;
  const deps = { week, config, directory, identity() {}, runCli(_config, args) {
    if (args[1] === '+messages-send') {
      sends++;
      assert.equal(args[args.indexOf('--content') + 1], preview.content);
      assert.equal(args.at(-1), 'ai-infra-weekly-2026-11-30');
      return { ok: true, data: { message_id: 'om_weekly' } };
    }
    return { ok: true, data: { messages: [{ message_id: 'om_weekly', chat_id: 'test-chat', sender: { id: 'test-bot' },
      content: readbackMatches ? preview.visible : 'different source link' }] } };
  } };
  assert.throws(() => deliverReport(preview, 'changed hash', deps), /reviewed payload/);
  assert.equal(sends, 0);
  assert.throws(() => deliverReport(preview, preview.sha256, deps), /readback failed/);
  readbackMatches = true;
  assert.equal(deliverReport(preview, preview.sha256, deps).status, 'sent_and_verified');
  assert.equal(sends, 1);
});

test('uncertain Feishu acceptance blocks subsequent sends', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-weekly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'ledger');
  initializeDeliveryLedger(directory, { notBeforeDate: week.end, createdBy: 'test' });
  const preview = previewReport(report());
  let sends = 0;
  const deps = { week, directory, config: {}, identity() {}, runCli() { sends++; throw new Error('synthetic transport timeout'); } };
  assert.throws(() => deliverReport(preview, preview.sha256, deps), /outcome is uncertain/);
  assert.throws(() => deliverReport(preview, preview.sha256, deps), /Prior delivery attempt/);
  assert.equal(sends, 1);
});

const structuredItem = (overrides = {}) => ({
  project: 'vLLM',
  state: 'released',
  version: 'v0.35.0',
  date: '2026-11-24',
  title: '原生权重重载与 Mamba 状态修复',
  details: [
    { label: '架构与能力', text: '默认启用原地权重重载，减少同步峰值内存。' },
    { label: '关键修复', text: '修复抢占恢复后 Mamba 前缀状态误匹配问题。' },
  ],
  url: 'https://github.com/vllm-project/vllm/releases/tag/v0.35.0',
  ...overrides,
});

const structuredReport = (items = [structuredItem()]) => ({
  weekEnding: week.end,
  coverage: Object.fromEntries(roster.weekly.map(project => [project.name, 'checked'])),
  items,
});

test('GitHub collection retains up to 64,000-character release bodies', async () => {
  const exact64k = 'a'.repeat(64_000);
  const over64k = 'b'.repeat(64_001);
  const data = await collectReleases(week, async url => {
    if (url.includes('sgl-project/sglang')) {
      return Response.json([
        { tag_name: 'v1.0.0', published_at: '2026-11-24T00:00:00Z', prerelease: false, html_url: 'https://github.com/sgl-project/sglang/releases/tag/v1.0.0', body: exact64k },
        { tag_name: 'v1.0.1', published_at: '2026-11-25T00:00:00Z', prerelease: false, html_url: 'https://github.com/sgl-project/sglang/releases/tag/v1.0.1', body: over64k },
      ]);
    }
    return Response.json([]);
  });
  const sglangReleases = data.github.find(result => result.project === 'SGLang').releases;
  assert.equal(sglangReleases[0].notes.length, 64_000);
  assert.equal(sglangReleases[0].notesTruncated, false);
  assert.equal(sglangReleases[1].notes.length, 64_000);
  assert.equal(sglangReleases[1].notesTruncated, true);
});

test('structured v2 report renders sections, multi-row details, optional action, and up to 10 items', () => {
  const merged = structuredItem({
    project: 'Megatron Core',
    state: 'merged',
    version: '#8194',
    date: '2026-11-25',
    title: 'packed THD 补齐确定性路径',
    details: [{ label: '根因与修复', text: '主分支传递确定性标志到 packed Top-K 反向。' }],
    action: '用同一 packed 批次验证重复前向和反向的 Top-K 索引。',
    url: 'https://github.com/NVIDIA/Megatron-LM/pull/8194',
  });
  const preview = previewReport(structuredReport([structuredItem(), merged]));
  const parsed = JSON.parse(preview.content);
  const rows = parsed.zh_cn.content.map(row => row.map(node => node.text).join(''));
  assert.ok(rows.includes('重点发版与底层更新'));
  assert.ok(rows.includes('主线关键 PR'));
  assert.ok(rows.some(row => row.startsWith('▸ 架构与能力：')));
  assert.ok(rows.some(row => row.startsWith('▸ 关键修复：')));
  assert.ok(rows.some(row => row.startsWith('▸ 根因与修复：')));
  assert.ok(rows.some(row => row.startsWith('▸ 建议检查：用同一 packed 批次')));
  assert.equal(rows.filter(row => row.startsWith('▸ 建议检查：')).length, 1);
  assert.match(preview.visible, /\[官方来源\]\(https:\/\/github\.com\/vllm-project\/vllm\/releases\/tag\/v0\.35\.0\)/);
  assert.ok(normalizedReadback(preview.visible).includes('重点发版与底层更新'));

  const releasedOnly = previewReport(structuredReport([structuredItem()]));
  assert.doesNotMatch(releasedOnly.visible, /主线关键 PR/);

  const tenItems = Array.from({ length: 10 }, (_, idx) => structuredItem({
    version: `v0.35.${idx}`,
    url: `https://github.com/vllm-project/vllm/releases/tag/v0.35.${idx}`,
  }));
  assert.equal(previewReport(structuredReport(tenItems)).items, 10);
});

test('structured v2 report fails closed on invalid shapes, limits, mixing, and escaping', () => {
  const legacySix = Array.from({ length: 6 }, (_, idx) => ({
    ...report().items[0],
    version: `v0.0.${idx}`,
    url: `https://github.com/vllm-project/vllm/releases/tag/v0.0.${idx}`,
  }));
  assert.throws(() => previewReport({ ...report(), items: legacySix }), /at most 5/);

  const v2Eleven = Array.from({ length: 11 }, (_, idx) => structuredItem({
    version: `v0.35.${idx}`,
    url: `https://github.com/vllm-project/vllm/releases/tag/v0.35.${idx}`,
  }));
  assert.throws(() => previewReport(structuredReport(v2Eleven)), /at most 10/);

  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [] })])), /1 to 6/);
  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: Array.from({ length: 7 }, (_, i) => ({ label: `项${i}`, text: '内容' })),
  })])), /1 to 6/);

  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: '', text: '内容' }] })])), /Invalid detail label/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: '标签', text: '' }] })])), /Invalid detail text/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: 'a'.repeat(31), text: '内容' }] })])), /Invalid detail label/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: '标签', text: 'a'.repeat(481) }] })])), /Invalid detail text/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: '标签', text: '含\n换行' }] })])), /Invalid detail text/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ details: [{ label: '标签', text: '含<script>' }] })])), /Invalid detail text/);

  assert.throws(() => previewReport(structuredReport([structuredItem({ change: '混合旧字段' })])), /Invalid report item shape/);
  assert.throws(() => previewReport({ ...report(), items: [{ ...report().items[0], details: [{ label: 'x', text: 'y' }] }] }), /Invalid report item shape/);
  assert.throws(() => previewReport(structuredReport([report().items[0], structuredItem()])), /Cannot mix/);
  assert.throws(() => previewReport(structuredReport([structuredItem(), report().items[0]])), /Cannot mix/);

  const escaped = previewReport(structuredReport([structuredItem({
    details: [{ label: '语法*测试', text: '含 [伪链接](https://evil.example) 与 `反引号`' }],
  })]));
  const parsedEscaped = JSON.parse(escaped.content);
  const allLinks = parsedEscaped.zh_cn.content.flat().filter(node => node.tag === 'a');
  assert.deepEqual(allLinks.map(node => node.href), ['https://github.com/vllm-project/vllm/releases/tag/v0.35.0']);

  assert.throws(() => previewReport(structuredReport([structuredItem(), structuredItem()])), /Duplicate source event/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ date: week.end })])), /outside/);
  assert.throws(() => previewReport(structuredReport([structuredItem({ state: 'merged' })])), /does not match/);
});

test('weekly doc renderer formats structured and legacy reports and enforces validation', () => {
  const docV2 = renderWeeklyDocMarkdown(structuredReport([
    structuredItem({ details: [{ label: '架构与能力', text: '支持 $100 与 _下划线_ 字面量。' }] }),
  ]));
  assert.match(docV2.markdown, /^## 2026-11-23 至 2026-11-29/m);
  assert.match(docV2.markdown, /^### 重点发版与底层更新/m);
  assert.match(docV2.markdown, /\\\$100 与 \\_下划线\\_/);
  assert.match(docV2.markdown, /\[官方来源\]\(https:\/\/github\.com\/vllm-project\/vllm\/releases\/tag\/v0\.35\.0\)/);

  const docLegacy = renderWeeklyDocMarkdown(report());
  assert.match(docLegacy.markdown, /- \*\*变化\*\*：/);
  assert.throws(() => renderWeeklyDocMarkdown({ ...structuredReport(), items: [structuredItem({ date: week.end })] }), /outside/);
});

test('weekly doc publisher creates once, skips identical week hash, and prepends new weeks', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-doc-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'doc-state.json');
  const config = { profile: 'cli_test_app', userId: 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', cli: { path: '/usr/bin/true' } };
  const calls = [];
  const runCli = (_config, args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[1] === '+create') {
      return { ok: true, data: { document: { document_id: 'doxcnTestDoc1', url: 'https://example.feishu.cn/docx/doxcnTestDoc1' } } };
    }
    return { ok: true, data: { document: { revision_id: 2 } } };
  };

  const doc1 = renderWeeklyDocMarkdown(structuredReport([structuredItem()]));
  const first = publishWeeklyDoc(doc1, { config, stateFile, runCli });
  assert.equal(first.status, 'doc_created');
  assert.equal(first.docToken, 'doxcnTestDoc1');
  assert.equal(calls.length, 1);

  const repeat = publishWeeklyDoc(doc1, { config, stateFile, runCli });
  assert.equal(repeat.status, 'already_published');
  assert.equal(calls.length, 1);

  const nextWeek = completedWeek(new Date('2026-12-07T01:30:00Z'));
  const doc2 = renderWeeklyDocMarkdown({
    weekEnding: nextWeek.end,
    coverage: Object.fromEntries(roster.weekly.map(project => [project.name, 'checked'])),
    items: [structuredItem({ date: '2026-12-02' })],
  });
  const updated = publishWeeklyDoc(doc2, { config, stateFile, runCli });
  assert.equal(updated.status, 'doc_updated');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[1], '+update');
  assert.equal(argsIndexAfter(calls[1].args, '--block-id'), '0');

  const overwritten = publishWeeklyDoc(doc2, { config, stateFile, runCli, overwrite: true });
  assert.equal(overwritten.status, 'doc_overwritten');
  assert.equal(calls.length, 3);
  assert.equal(argsIndexAfter(calls[2].args, '--command'), 'overwrite');
  assert.equal(calls[2].args.includes('--block-id'), false);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.deepEqual(Object.keys(saved.publishedWeeks), [nextWeek.end]);
});

test('weekly doc publisher sends idempotent doc-link reminders and non-fatal Feishu tasks', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-doc-notify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'doc-state.json');
  const config = { profile: 'cli_test_app', userId: 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', cli: { path: '/usr/bin/true' } };
  let taskShouldFail = true;
  const calls = [];
  const runCli = (_config, args) => {
    calls.push(args);
    if (args[1] === '+create' && args[0] === 'docs') {
      return { ok: true, data: { document: { document_id: 'doxcnNotify1', url: 'https://example.feishu.cn/docx/doxcnNotify1' } } };
    }
    if (args[0] === 'im' && args[1] === '+messages-send') {
      return { ok: true, data: { message_id: 'om_docnotify1' } };
    }
    if (args[0] === 'task' && args[1] === '+create') {
      if (taskShouldFail) throw new Error('missing scope task:task:write');
      return { ok: true, data: { task: { guid: 'task-guid-1', url: 'https://example.feishu.cn/task/task-guid-1' } } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const doc = renderWeeklyDocMarkdown(structuredReport([structuredItem()]));
  const first = publishWeeklyDoc(doc, { config, stateFile, runCli, notify: true, createTask: true });
  assert.equal(first.status, 'doc_created');
  assert.equal(first.notification.status, 'notified');
  assert.equal(first.notification.messageId, 'om_docnotify1');
  assert.equal(first.task.status, 'task_failed');
  assert.match(first.task.error, /task:task:write/);

  taskShouldFail = false;
  const second = publishWeeklyDoc(doc, { config, stateFile, runCli, notify: true, createTask: true });
  assert.equal(second.status, 'already_published');
  assert.equal(second.notification.status, 'already_notified');
  assert.equal(second.task.status, 'task_created');
  assert.equal(second.task.taskGuid, 'task-guid-1');

  const third = publishWeeklyDoc(doc, { config, stateFile, runCli, notify: true, createTask: true });
  assert.equal(third.notification.status, 'already_notified');
  assert.equal(third.task.status, 'already_created');
  assert.equal(calls.filter(args => args[0] === 'im').length, 1);
  assert.equal(calls.filter(args => args[0] === 'task').length, 2);
});

function argsIndexAfter(args, flag) {
  return args[args.indexOf(flag) + 1];
}

test('comment bridge replies in-place with Antigravity conversation continuity and fail-closed guards', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };
  const allowedDocs = new Set(['doxcnWeekly1']);

  assert.equal(extractCommentText({ content: { elements: [{ type: 'text_run', text_run: { text: '请解释 ' } }, { type: 'person', person: { user_id: botId } }] } }), `请解释 @${botId}`);

  const agyCalls = [];
  const replyCalls = [];
  const fetchCalls = [];
  let replies = [
    { reply_id: 'r1', user_id: ownerId, create_time: 100, content: { elements: [{ type: 'text_run', text_run: { text: '具体哪些参数变了？' } }] } },
  ];
  const runAgy = ({ prompt, conversationId }) => {
    agyCalls.push({ prompt, conversationId });
    return {
      conversationId: conversationId ?? 'conv-123',
      response: conversationId ? '补充说明：仅影响开启统一内存池的场景。' : '核心原因是 1.0 移除了旧参数并拆分了管理密钥。',
    };
  };
  const runCli = (_config, args) => {
    if (args[1] === '+list-comments') {
      return {
        ok: true,
        data: {
          items: [
            { comment_id: 'c_partial', is_whole: false, is_solved: false, quote: 'SGLang v1.0.0 移除了 0.5 弃用参数' },
            { comment_id: 'c_whole', is_whole: true, is_solved: false, quote: '' },
            { comment_id: 'c_solved', is_whole: false, is_solved: true, quote: 'resolved' },
          ],
        },
      };
    }
    if (args[1] === '+list-replies') {
      return { ok: true, data: { items: replies } };
    }
    if (args[1] === '+fetch') {
      fetchCalls.push(args);
      return { ok: true, data: { document: { title: 'AI Infra Weekly Progress' }, content: '## 2026-11-30 至 2026-12-06\nSGLang v1.0.0 ...' } };
    }
    if (args[1] === '+add-reply') {
      replyCalls.push(args);
      return { ok: true, data: { reply_id: `r_bot_${replyCalls.length}` } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const baseEvent = {
    type: 'drive.notice.comment_add_v1',
    event_id: 'evt_1',
    reply_id: 'r1',
    file_token: 'doxcnWeekly1',
    file_type: 'docx',
    comment_id: 'c_partial',
    from_open_id: ownerId,
    from_user_type: 'user',
    to_open_id: botId,
    is_mentioned: true,
  };

  const first = handleCommentEvent(baseEvent, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(first.status, 'replied');
  assert.equal(first.conversationId, 'conv-123');
  assert.equal(agyCalls[0].conversationId, undefined);
  assert.match(agyCalls[0].prompt, /SGLang v1\.0\.0 移除了 0\.5 弃用参数/);
  assert.match(agyCalls[0].prompt, /\/eli5/);
  assert.match(agyCalls[0].prompt, /\/show-me/);
  assert.equal(replyCalls.length, 1);

  const dup = handleCommentEvent(baseEvent, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(dup.status, 'ignored');
  assert.equal(dup.reason, 'duplicate_event');

  const fetchCountBeforeFollowup = fetchCalls.length;
  replies = [
    ...replies,
    { reply_id: 'r_bot_1', user_id: botId, create_time: 150, content: { elements: [{ type: 'text_run', text_run: { text: 'bot first answer' } }] } },
    { reply_id: 'r2', user_id: ownerId, create_time: 200, content: { elements: [{ type: 'text_run', text_run: { text: '/eli5 给我用一句话解释统一内存池' } }] } },
  ];
  const follow = handleCommentEvent({ ...baseEvent, event_id: 'evt_2', reply_id: 'r2', is_mentioned: false }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(follow.status, 'replied');
  assert.equal(agyCalls[1].conversationId, 'conv-123');
  assert.equal(fetchCalls.length, fetchCountBeforeFollowup);
  assert.doesNotMatch(agyCalls[1].prompt, /\[文档相关正文节选\]/);
  assert.match(agyCalls[1].prompt, /\/eli5 给我用一句话解释统一内存池/);
  assert.doesNotMatch(agyCalls[1].prompt, /具体哪些参数变了？/);
  assert.doesNotMatch(agyCalls[1].prompt, /bot first answer/);
  assert.equal(replyCalls.length, 2);

  const guardBase = { ...baseEvent, reply_id: undefined };
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_bot', from_user_type: 'bot' }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'bot_or_self_event');
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_other_user', from_open_id: 'ou_other_user_test' }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'unauthorized_sender');
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_other_doc', file_token: 'doxcnOther' }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'untracked_document');
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_no_mention', comment_id: 'c_new', is_mentioned: false }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'not_mentioned');
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_whole', comment_id: 'c_whole' }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'whole_document_comment');
  assert.equal(handleCommentEvent({ ...guardBase, event_id: 'evt_solved', comment_id: 'c_solved' }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root }).reason, 'solved_comment');
  assert.equal(replyCalls.length, 2);
});

test('nested sub-bullets render in IM and doc Markdown and fail closed on invalid detail entries', () => {
  const withPoints = structuredItem({
    details: [
      { label: '架构与能力', points: ['特性 A：独立路由发版。', '特性 B：统一内存池（实验）。'] },
      { label: '适用范围', text: '仅影响混合模型。' },
    ],
  });
  const preview = previewReport(structuredReport([withPoints]));
  const parsed = JSON.parse(preview.content);
  const rows = parsed.zh_cn.content.map(row => row.map(node => node.text).join(''));
  assert.ok(rows.includes('▸ 架构与能力'));
  assert.ok(rows.includes('· 特性 A：独立路由发版。'));
  assert.ok(rows.includes('· 特性 B：统一内存池（实验）。'));
  assert.ok(rows.includes('▸ 适用范围：仅影响混合模型。'));

  const doc = renderWeeklyDocMarkdown(structuredReport([withPoints]));
  assert.match(doc.markdown, /- \*\*架构与能力\*\*\n  - 特性 A：独立路由发版。\n  - 特性 B：统一内存池（实验）。/);
  assert.match(doc.markdown, /- \*\*适用范围\*\*：仅影响混合模型。/);

  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: [{ label: '冲突', text: 'a', points: ['b'] }],
  })])), /either text or points/);
  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: [{ label: '缺失' }],
  })])), /either text or points/);
  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: [{ label: '空列表', points: [] }],
  })])), /1 to 6/);
  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: [{ label: '超长列表', points: ['1', '2', '3', '4', '5', '6', '7'] }],
  })])), /1 to 6/);
  assert.throws(() => previewReport(structuredReport([structuredItem({
    details: [{ label: '超长条目', points: ['a'.repeat(241)] }],
  })])), /Invalid detail point/);

  const withDocUrl = previewReport({
    ...structuredReport([structuredItem()]),
    docUrl: 'https://example.feishu.cn/docx/doxcnExampleWeeklyDocToken01',
  });
  assert.match(withDocUrl.visible, /完整云文档（支持划词 @Bot 追问）：\[AI Infra Weekly Progress\]\(https:\/\/example\.feishu\.cn\/docx\/doxcnExampleWeeklyDocToken01\)/);
  assert.throws(() => previewReport({ ...structuredReport([structuredItem()]), docUrl: 'https://evil.example/docx/123' }), /Invalid Feishu docUrl/);
  assert.throws(() => previewReport({ ...report(), docUrl: 'https://example.feishu.cn/docx/doxcnExampleWeeklyDocToken01' }), /only supported on structured v2/);
});

test('catchUpComments processes unreplied owner mentions once and deduplicates overlapping reply_id events', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-catchup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };
  const allowedDocs = new Set(['doxcnWeekly1']);

  assert.equal(replyMentionsUser({ content: { elements: [{ type: 'person', person: { user_id: botId } }] } }, botId), true);
  assert.equal(replyMentionsUser({ content: { elements: [{ type: 'text_run', text_run: { text: 'no mention' } }] } }, botId), false);

  const agyCalls = [];
  const addedReplies = [];
  const runAgy = ({ prompt, conversationId }) => {
    agyCalls.push({ prompt, conversationId });
    return { conversationId: conversationId ?? 'conv-catchup-1', response: '该 PR 启用了预填充/解码分离批处理。' };
  };
  const commentsData = [
    {
      comment_id: 'c_pending',
      is_whole: false,
      is_solved: false,
      quote: 'DeepSeek-V4.1-Flash PD（GB300）多轮 agentic 吞吐每卡最高 +59%（#46812）',
      reply_list: {
        replies: [{
          reply_id: 'rep_pending_1',
          user_id: ownerId,
          content: { elements: [{ type: 'person', person: { user_id: botId } }, { type: 'text_run', text_run: { text: ' 主要做了什么优化 ?' } }] },
        }],
      },
    },
    {
      comment_id: 'c_bot_last',
      is_whole: false,
      is_solved: false,
      quote: '已回复过的评论',
      reply_list: {
        replies: [
          { reply_id: 'rep_old_b', user_id: botId, create_time: 200, content: { elements: [{ type: 'text_run', text_run: { text: '已回答' } }] } },
          { reply_id: 'rep_old_u', user_id: ownerId, create_time: 100, content: { elements: [{ type: 'person', person: { user_id: botId } }] } },
        ],
      },
    },
    {
      comment_id: 'c_no_mention',
      is_whole: false,
      is_solved: false,
      quote: '普通笔记',
      reply_list: {
        replies: [{ reply_id: 'rep_plain', user_id: ownerId, content: { elements: [{ type: 'text_run', text_run: { text: '自己记一笔' } }] } }],
      },
    },
  ];

  const runCli = (_config, args) => {
    if (args[0] === 'api' && args[2] === '/open-apis/bot/v3/info') {
      return { ok: true, data: { open_id: botId } };
    }
    if (args[1] === '+list-comments') {
      return { ok: true, data: { items: commentsData, has_more: false } };
    }
    if (args[1] === '+list-replies') {
      const commentId = args[args.indexOf('--comment-id') + 1];
      const match = commentsData.find(item => item.comment_id === commentId);
      return { ok: true, data: { items: match?.reply_list?.replies ?? [] } };
    }
    if (args[1] === '+fetch') {
      return { ok: true, data: { document: { title: 'AI Infra Weekly Progress' }, content: '## 2026-11-30 至 2026-12-06' } };
    }
    if (args[1] === '+add-reply') {
      addedReplies.push(args);
      return { ok: true, data: { reply_id: 'rep_bot_new' } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const results = catchUpComments({ config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'replied');
  assert.equal(results[0].commentId, 'c_pending');
  assert.equal(addedReplies.length, 1);
  assert.equal(agyCalls.length, 1);

  const repeatCatchup = catchUpComments({ config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(repeatCatchup.length, 0);

  const overlappingEvent = handleCommentEvent({
    type: 'drive.notice.comment_add_v1',
    event_id: 'evt_realtime_after_catchup',
    reply_id: 'rep_pending_1',
    file_token: 'doxcnWeekly1',
    file_type: 'docx',
    comment_id: 'c_pending',
    from_open_id: ownerId,
    from_user_type: 'user',
    to_open_id: botId,
    is_mentioned: true,
  }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });
  assert.equal(overlappingEvent.status, 'ignored');
  assert.equal(overlappingEvent.reason, 'duplicate_reply');
  assert.equal(addedReplies.length, 1);
});

test('extractDocExcerpt precision-slices daily and weekly docs and omits unrelated sections', () => {
  const dailyDoc = [
    '# Gos X Daily',
    '',
    '## X AI 日报 2026-12-07',
    '',
    '### Frameworks / Infra',
    '- **MFlashKV 下沉 NVMe SSD**：将冷 KV cache 下沉至 NVMe SSD 并保持 14.2 ms 中位延迟。',
    '- **无关新闻 B**：另一条同一天但完全无关的新闻，不应或尽量少带入。',
    '',
    '## X AI 日报 2026-12-06',
    '',
    '### Models',
    ...Array.from({ length: 20 }, (_, i) => `- 历史新闻 ${i}：${'历史正文填充 '.repeat(25)}`),
  ].join('\n');

  const dailySlice = extractDocExcerpt(dailyDoc, 'MFlashKV 下沉 NVMe SSD', { docKind: 'daily' });
  assert.ok(dailySlice.length <= 2_500);
  assert.ok(dailySlice.includes('## X AI 日报 2026-12-07'));
  assert.ok(dailySlice.includes('### Frameworks / Infra'));
  assert.ok(dailySlice.includes('MFlashKV 下沉 NVMe SSD'));
  assert.ok(!dailySlice.includes('## X AI 日报 2026-12-06'));
  assert.ok(!dailySlice.includes('无关新闻 B'));

  const weeklyDoc = [
    '# AI Infra Weekly Progress',
    '',
    '## 2026-11-30 至 2026-12-06',
    '',
    '### 重点发版与底层更新',
    '',
    '#### SGLang v1.0.0 · 统一内存池',
    '- **变化**：新增 `--enable-unified-memory`（实验）。',
    '  - 让混合模型共享缓冲池。',
    '',
    '#### vLLM v0.99.0 · 无关更新',
    ...Array.from({ length: 30 }, (_, i) => `- 其他条目 ${i}：${'冗长细节 '.repeat(40)}`),
  ].join('\n');

  const weeklySlice = extractDocExcerpt(weeklyDoc, '新增 `--enable-unified-memory`', { docKind: 'weekly' });
  assert.ok(weeklySlice.length <= 4_000);
  assert.ok(weeklySlice.includes('## 2026-11-30 至 2026-12-06'));
  assert.ok(weeklySlice.includes('#### SGLang v1.0.0'));
  assert.ok(weeklySlice.includes('--enable-unified-memory'));
  assert.ok(!weeklySlice.includes('vLLM v0.99.0'));

  const plainSlice = extractDocExcerpt('前置文本 '.repeat(600) + '核心目标段落ABC' + ' 后续文本'.repeat(400), '核心目标段落ABC', 2_500);
  assert.ok(plainSlice.length <= 2_500);
  assert.ok(plainSlice.includes('核心目标段落ABC'));
});

test('Gos X Daily doc comments detect docTitle, skip weekly releases.json, use keyword fetch fallback, and embed skill meta', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-daily-comment-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const weekDir = path.join(root, '2026-12-07');
  fs.mkdirSync(weekDir, { recursive: true });
  fs.writeFileSync(path.join(weekDir, 'releases.json'), JSON.stringify({
    github: [{ project: 'vLLM', releases: [{ tag: 'v9.9.9', url: 'https://example.test/v9', notes: 'SHOULD_NOT_LEAK_WEEKLY_NOTES' }] }],
  }));

  assert.equal(extractDocTitle({ data: { document: {} } }, '# Gos X Daily\n\n## X AI 日报 2026-12-07'), 'Gos X Daily');
  assert.equal(
    extractDocTitle({ data: { document: {} } }, '<fragment mode="keyword">\n<title id="doc1">Gos X Daily</title>\n## X AI 日报 2026-12-07\n</fragment>'),
    'Gos X Daily',
  );
  assert.equal(extractDocTitle({ data: { document: {} } }, '## plain section without h1'), '');

  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };
  const allowedDocs = new Set(['doxcnDaily1']);

  const fetchArgsLog = [];
  const agyPrompts = [];
  const runAgy = ({ prompt, conversationId }) => {
    agyPrompts.push(prompt);
    return { conversationId: conversationId ?? 'conv-daily-1', response: '用一句话来说就是省显存。' };
  };
  const runCli = (_config, args) => {
    if (args[1] === '+list-comments') {
      return { ok: true, data: { items: [{ comment_id: 'c_daily_1', is_whole: false, is_solved: false, quote: 'TensorWave 推出新一代推理引擎优化' }] } };
    }
    if (args[1] === '+list-replies') {
      return { ok: true, data: { items: [{ reply_id: 'r_d1', user_id: ownerId, content: { elements: [{ type: 'text_run', text_run: { text: '/show-me 画出架构变化' } }] } }] } };
    }
    if (args[1] === '+fetch') {
      fetchArgsLog.push(args);
      if (args.includes('--scope')) {
        return { ok: true, data: { document: { content: '<fragment mode="keyword" hit-block-ids="">\n</fragment>' } } };
      }
      return {
        ok: true,
        data: {
          document: {
            content: [
              '# Gos X Daily',
              '',
              '## X AI 日报 2026-12-07',
              '',
              '### Frameworks / Infra',
              '- TensorWave 推出新一代推理引擎优化，吞吐提升 2x。',
              '',
              '## X AI 日报 2026-12-06',
              '- 昨天的无关内容不应进入节选。',
            ].join('\n'),
          },
        },
      };
    }
    if (args[1] === '+add-reply') {
      return { ok: true, data: { reply_id: 'r_d_bot_1' } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  const res = handleCommentEvent({
    type: 'drive.notice.comment_add_v1',
    event_id: 'evt_daily_1',
    reply_id: 'r_d1',
    file_token: 'doxcnDaily1',
    file_type: 'docx',
    comment_id: 'c_daily_1',
    from_open_id: ownerId,
    from_user_type: 'user',
    to_open_id: botId,
    is_mentioned: true,
  }, { config, allowedDocs, stateFile, runCli, runAgy, localRoot: root });

  assert.equal(res.status, 'replied');
  assert.equal(fetchArgsLog.length, 2);
  assert.ok(fetchArgsLog[0].includes('--scope') && fetchArgsLog[0].includes('keyword'));
  assert.ok(!fetchArgsLog[1].includes('--scope'));
  assert.match(agyPrompts[0], /^你是 AI 领域与技术资讯助理。/);
  assert.match(agyPrompts[0], /\[文档标题\] Gos X Daily/);
  assert.doesNotMatch(agyPrompts[0], /SHOULD_NOT_LEAK_WEEKLY_NOTES/);
  assert.doesNotMatch(agyPrompts[0], /本地已存档原始 Release Notes/);
  assert.match(agyPrompts[0], /\/eli5/);
  assert.match(agyPrompts[0], /\/show-me/);

  const weeklyPrompt = buildAntigravityPrompt({ docTitle: 'AI Infra Weekly Progress', isWeeklyDoc: true, quote: 'q', docExcerpt: 'd' });
  assert.match(weeklyPrompt, /^你是 AI Infra 技术助理。/);
  const followup = buildFollowupPrompt({ newReplies: [{ text: '继续解释下细节' }] });
  assert.match(followup, /继续解释下细节/);
  assert.doesNotMatch(followup, /\[文档相关正文节选\]/);
});

function createFakeConsumeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin.on('finish', () => {
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0);
  });
  return child;
}

test('watchComments runs periodic catchUpComments sweeps, caches bot info, and deduplicates late WS events', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-watch-periodic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };
  const allowedDocs = new Set(['doxcnWeekly1']);
  const docStateFile = path.join(root, 'doc-state.json');
  fs.writeFileSync(docStateFile, JSON.stringify({ docToken: 'doxcnWeekly1' }));

  const commentsData = [];
  let botInfoCalls = 0;
  const addedReplies = [];
  const runAgy = ({ conversationId }) => ({
    conversationId: conversationId ?? 'conv-periodic-1',
    response: '已通过定期兜底补拉回复。',
  });
  const runCli = (_config, args) => {
    if (args[0] === 'event' && args.includes('--dry-run')) {
      return { ok: true, data: { decision: { status: 'ready' } } };
    }
    if (args[0] === 'api' && args[2] === '/open-apis/bot/v3/info') {
      botInfoCalls += 1;
      return { ok: true, data: { open_id: botId } };
    }
    if (args[1] === '+list-comments') {
      return { ok: true, data: { items: commentsData, has_more: false } };
    }
    if (args[1] === '+list-replies') {
      const commentId = args[args.indexOf('--comment-id') + 1];
      const match = commentsData.find(item => item.comment_id === commentId);
      return { ok: true, data: { items: match?.reply_list?.replies ?? [] } };
    }
    if (args[1] === '+fetch') {
      return { ok: true, data: { document: { title: 'AI Infra Weekly Progress' }, content: '## 2026-12-07 至 2026-12-13' } };
    }
    if (args[1] === '+add-reply') {
      addedReplies.push(args);
      return { ok: true, data: { reply_id: 'rep_bot_periodic' } };
    }
    throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
  };

  let fakeChild;
  const results = [];
  const watchPromise = watchComments({
    config,
    docTokens: ['doxcnWeekly1'],
    docStateFile,
    stateFile,
    catchUpIntervalMs: 30,
    runCli,
    runAgy,
    spawnImpl: () => {
      fakeChild = createFakeConsumeChild();
      return fakeChild;
    },
    onResult: res => results.push(res),
  });

  // Trigger initial [event] ready and verify startup sweep runs with 0 pending comments.
  fakeChild.stderr.write('[event] ready\n');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(botInfoCalls, 1);

  // Simulate a comment created during a silent WS drop (never pushed over stdout).
  commentsData.push({
    comment_id: 'c_missed_ws',
    is_whole: false,
    is_solved: false,
    quote: '一条掉线窗口内新增的划词评论',
    reply_list: {
      replies: [{
        reply_id: 'rep_missed_1',
        user_id: ownerId,
        content: { elements: [{ type: 'person', person: { user_id: botId } }, { type: 'text_run', text_run: { text: ' 解释一下' } }] },
      }],
    },
  });

  // Wait for periodic catchUpComments sweep to pick it up.
  const deadline = Date.now() + 2000;
  while (addedReplies.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(addedReplies.length, 1);
  assert.equal(botInfoCalls, 1);

  // If the same WS event arrives later, it should be ignored as duplicate_reply.
  fakeChild.stdout.write(JSON.stringify({
    type: 'drive.notice.comment_add_v1',
    event_id: 'evt_late_dup',
    reply_id: 'rep_missed_1',
    file_token: 'doxcnWeekly1',
    file_type: 'docx',
    comment_id: 'c_missed_ws',
    from_open_id: ownerId,
    from_user_type: 'user',
    to_open_id: botId,
    is_mentioned: true,
  }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 20));

  fakeChild.stdin.end();
  const stopResult = await watchPromise;
  assert.deepEqual(stopResult, { status: 'stopped', code: 0 });
  assert.equal(addedReplies.length, 1);
  assert.ok(results.some(item => item.status === 'listening'));
  assert.ok(results.some(item => item.status === 'replied' && item.commentId === 'c_missed_ws'));
  assert.ok(results.some(item => item.status === 'ignored' && item.reason === 'duplicate_reply'));
  assert.equal(allowedDocs.size, 1);
});

test('watchComments disables periodic catch-up when catchUpIntervalMs is 0 or once is true, and CLI validates interval', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-watch-nopoll-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };

  for (const opts of [{ catchUpIntervalMs: 0, once: false }, { catchUpIntervalMs: 25, once: true }]) {
    let listCalls = 0;
    let fakeChild;
    const promise = watchComments({
      config,
      docTokens: ['doxcnWeekly1'],
      stateFile,
      ...opts,
      runCli: (_config, args) => {
        if (args[0] === 'event' && args.includes('--dry-run')) return { ok: true, data: { decision: { status: 'ready' } } };
        if (args[0] === 'api' && args[2] === '/open-apis/bot/v3/info') return { ok: true, data: { open_id: botId } };
        if (args[1] === '+list-comments') {
          listCalls += 1;
          return { ok: true, data: { items: [], has_more: false } };
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
      },
      spawnImpl: () => {
        fakeChild = createFakeConsumeChild();
        return fakeChild;
      },
      onResult: () => {},
    });
    fakeChild.stderr.write('[event] ready\n');
    await new Promise(resolve => setTimeout(resolve, 90));
    fakeChild.stdin.end();
    await promise;
    assert.equal(listCalls, 1);
  }

  await assert.rejects(
    () => weeklyMain(['watch-comments', '--catchup-interval', '-5']),
    /Invalid --catchup-interval seconds/,
  );
});

test('catchUpComments isolates per-comment errors and continues answering subsequent comments', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'infra-catchup-isolate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateFile = path.join(root, 'comment-state.json');
  const ownerId = 'ou_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const botId = 'ou_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const config = { profile: 'cli_test_app', userId: ownerId, cli: { path: '/usr/bin/true' } };
  const allowedDocs = new Set(['doxcnWeekly1']);

  const commentsData = [
    {
      comment_id: 'c_fail_first',
      is_whole: false,
      is_solved: false,
      quote: '第一条会失败的划词',
      reply_list: {
        replies: [{
          reply_id: 'rep_fail_1',
          user_id: ownerId,
          content: { elements: [{ type: 'person', person: { user_id: botId } }, { type: 'text_run', text_run: { text: ' 问题1' } }] },
        }],
      },
    },
    {
      comment_id: 'c_succeed_second',
      is_whole: false,
      is_solved: false,
      quote: '第二条应继续成功的划词',
      reply_list: {
        replies: [{
          reply_id: 'rep_ok_2',
          user_id: ownerId,
          content: { elements: [{ type: 'person', person: { user_id: botId } }, { type: 'text_run', text_run: { text: ' 问题2' } }] },
        }],
      },
    },
  ];

  const addedReplies = [];
  const results = catchUpComments({
    config,
    allowedDocs,
    stateFile,
    runCli: (_config, args) => {
      if (args[0] === 'api' && args[2] === '/open-apis/bot/v3/info') return { ok: true, data: { open_id: botId } };
      if (args[1] === '+list-comments') return { ok: true, data: { items: commentsData, has_more: false } };
      if (args[1] === '+list-replies') {
        const cid = args[args.indexOf('--comment-id') + 1];
        return { ok: true, data: { items: commentsData.find(c => c.comment_id === cid)?.reply_list?.replies ?? [] } };
      }
      if (args[1] === '+fetch') return { ok: true, data: { document: { title: 'AI Infra Weekly Progress' }, content: '正文' } };
      if (args[1] === '+add-reply') {
        addedReplies.push(args);
        return { ok: true, data: { reply_id: 'rep_bot_2' } };
      }
      throw new Error(`Unexpected CLI call: ${args.join(' ')}`);
    },
    runAgy: ({ prompt }) => {
      if (prompt.includes('第一条会失败的划词')) throw new Error('Antigravity execution failed (1): timed out');
      return { conversationId: 'conv-ok-2', response: '第二条成功回复。' };
    },
    localRoot: root,
  });

  assert.equal(results.length, 2);
  assert.equal(results[0].status, 'error');
  assert.equal(results[0].stage, 'catchup');
  assert.equal(results[0].commentId, 'c_fail_first');
  assert.match(results[0].error, /timed out/);
  assert.equal(results[1].status, 'replied');
  assert.equal(results[1].commentId, 'c_succeed_second');
  assert.equal(addedReplies.length, 1);
});
