#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeDeliveryLedger, recordDeliveryAttempt, recordDeliveryReceipt, recordDeliveryUncertain } from '../delivery-ledger.mjs';
import { cli, loadLocalConfig, verifyIdentity } from '../deployment/mac/mac-local.mjs';
import { normalizedReadback } from '../deployment/mac/transport.mjs';
import { collectReleases } from './collect.mjs';
import { catchUpComments, watchComments } from './comment-bridge.mjs';
import { publishWeeklyDoc, renderWeeklyDocMarkdown } from './doc.mjs';
import { completedWeek, previewReport, sha256 } from './report.mjs';

const ledger = fileURLToPath(new URL('../.local/ai-infra-weekly/ledger', import.meta.url));
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const keyFor = week => `ai-infra-weekly-${week.end}`;
const prefixFor = (directory, week) => path.join(directory, sha256(keyFor(week)));

function sendArgs(config, preview) {
  return ['im', '+messages-send', '--as', 'bot', '--user-id', config.userId,
    '--msg-type', 'post', '--content', preview.content, '--idempotency-key', keyFor(preview.week)];
}

export function deliverReport(preview, reviewedHash, { config, directory = ledger, runCli = cli, identity = verifyIdentity, week = completedWeek() }) {
  if (preview.week.end !== week.end || preview.sha256 !== reviewedHash || sha256(preview.content) !== reviewedHash) {
    throw new Error('Delivery requires a reviewed payload for the current report week');
  }
  if (!preview.items) throw new Error('An empty report is recorded locally and does not generate a Feishu message');
  const idempotencyKey = keyFor(week);
  const target = { deploymentId: 'ai-infra-weekly', chatId: config.chatId, userId: config.userId, profile: config.profile };
  const receiptFile = prefixFor(directory, week) + '.receipt.json';
  let accepted;
  if (fs.existsSync(receiptFile)) {
    accepted = readJson(receiptFile);
    if (accepted.idempotencyKey !== idempotencyKey || accepted.date !== week.end || accepted.planSha256 !== reviewedHash ||
      !Object.entries(target).every(([name, value]) => accepted.target?.[name] === value) || !/^om_[a-z0-9]+$/.test(accepted.messageId ?? '')) {
      throw new Error('Previous Feishu acceptance does not match this exact reviewed report and target');
    }
  } else {
    identity(config, 10_000);
    const attempt = recordDeliveryAttempt(directory, { date: week.end, idempotencyKey, planSha256: reviewedHash, target });
    let messageId;
    try {
      const result = runCli(config, sendArgs(config, preview), 40_000);
      messageId = result.data?.message_id;
      if (result.ok !== true || !/^om_[a-z0-9]+$/.test(messageId ?? '')) throw new Error('Feishu API acceptance unconfirmed');
    } catch {
      recordDeliveryUncertain(attempt, 'weekly_post_acceptance_unconfirmed');
      throw new Error('Feishu send outcome is uncertain. Reconcile the attempt before any further delivery for this week.');
    }
    accepted = recordDeliveryReceipt(attempt, { messageId });
  }

  const result = runCli(config, ['im', '+messages-mget', '--as', 'bot', '--message-ids', accepted.messageId], 30_000);
  const message = result.data?.messages?.find(item => item.message_id === accepted.messageId);
  if (result.ok !== true || message?.chat_id !== config.chatId || message.deleted || message.sender?.id !== config.profile ||
    typeof message.content !== 'string' || normalizedReadback(message.content) !== normalizedReadback(preview.visible)) {
    throw new Error('Feishu accepted the report, but exact recipient/content readback failed. Use the original report for readback only.');
  }
  return { status: 'sent_and_verified', week, messageId: accepted.messageId, sha256: reviewedHash };
}

export async function main(args = process.argv.slice(2)) {
  const [command, input, reviewedHash] = args;
  const week = completedWeek();
  if (args.length === 1) {
    if (command === 'window') return week;
    if (command === 'collect') return collectReleases(week);
    if (command === 'init') {
      fs.mkdirSync(path.dirname(ledger), { recursive: true, mode: 0o700 });
      initializeDeliveryLedger(ledger, { notBeforeDate: week.end, createdBy: 'AI Infra Weekly Progress local setup' });
      return { status: 'ledger_initialized', week };
    }
    if (command === 'status') {
      fs.accessSync(path.join(ledger, 'ledger.json'), fs.constants.R_OK);
      const prefix = prefixFor(ledger, week);
      const receiptFile = prefix + '.receipt.json';
      if (fs.existsSync(receiptFile)) return { status: 'api_accepted', week, messageId: readJson(receiptFile).messageId };
      return { status: fs.existsSync(prefix + '.attempt.json') ? 'attempt_requires_reconciliation' : 'no_attempt', week };
    }
  }
  if (command === 'preview' && args.length === 2) {
    const { content, ...preview } = previewReport(readJson(input));
    return preview;
  }
  if (command === 'doc-preview' && args.length === 2) {
    return renderWeeklyDocMarkdown(readJson(input));
  }
  if (command === 'doc-publish' && args.length >= 2) {
    const allowedFlags = new Set(['--force', '--overwrite', '--notify', '--task']);
    for (const flag of args.slice(2)) {
      if (!allowedFlags.has(flag)) throw new Error(`Unknown doc-publish argument: ${flag}`);
    }
    const docPreview = renderWeeklyDocMarkdown(readJson(input));
    const config = loadLocalConfig();
    return publishWeeklyDoc(docPreview, {
      config,
      force: args.includes('--force'),
      overwrite: args.includes('--overwrite'),
      notify: args.includes('--notify'),
      createTask: args.includes('--task'),
    });
  }
  if (command === 'watch-comments' || command === 'sync-comments') {
    const docTokens = [];
    let model;
    let once = false;
    let catchUpIntervalMs;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--doc' && args[i + 1]) docTokens.push(args[++i]);
      else if (args[i] === '--model' && args[i + 1]) model = args[++i];
      else if (args[i] === '--once' && command === 'watch-comments') once = true;
      else if (args[i] === '--catchup-interval' && command === 'watch-comments' && args[i + 1] !== undefined) {
        const seconds = Number(args[++i]);
        if (!Number.isFinite(seconds) || seconds < 0) {
          throw new Error(`Invalid --catchup-interval seconds: ${args[i]}`);
        }
        catchUpIntervalMs = Math.round(seconds * 1000);
      } else throw new Error(`Unknown ${command} argument: ${args[i]}`);
    }
    const config = loadLocalConfig();
    if (command === 'sync-comments') return { status: 'synced', results: catchUpComments({ config, docTokens, model }) };
    return watchComments({ config, docTokens, model, once, ...(catchUpIntervalMs !== undefined ? { catchUpIntervalMs } : {}) });
  }
  if ((command === 'deliver' || command === 'dry-run') && args.length === 3) {
    const preview = previewReport(readJson(input));
    const config = loadLocalConfig();
    if (command === 'deliver') return deliverReport(preview, reviewedHash, { config, week });
    if (preview.sha256 !== reviewedHash || !preview.items) throw new Error('Dry run requires a nonempty reviewed payload');
    cli(config, [...sendArgs(config, preview), '--dry-run'], 15_000);
    return { status: 'dry_run_passed', week: preview.week, sha256: reviewedHash };
  }
  throw new Error('Use window, status, init, collect, preview REPORT.json, doc-preview REPORT.json, doc-publish REPORT.json [--force|--overwrite] [--notify] [--task], sync-comments [--doc TOKEN], watch-comments [--doc TOKEN], dry-run REPORT.json SHA256, or deliver REPORT.json SHA256');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await main(), null, 2)); }
  catch (error) { console.error(JSON.stringify({ status: 'blocked', error: error.message })); process.exitCode = 1; }
}
