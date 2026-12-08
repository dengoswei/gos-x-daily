#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { cliWithStdin, createDocReviewTask, sendDocReminder } from '../../ai-infra-weekly/doc.mjs';
import { deploymentHome } from './paths.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const validDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') && new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
const todayInShanghai = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

export const defaultDailyDocStateFile = (base = deploymentHome()) => path.join(base, 'daily-doc-state.json');

function escapeAngleOutsideCode(line) {
  let out = '';
  for (let i = 0; i < line.length;) {
    if (line[i] === '`') {
      const fence = line.slice(i).match(/^`+/)[0];
      const end = line.indexOf(fence, i + fence.length);
      if (end >= 0) {
        out += line.slice(i, end + fence.length);
        i = end + fence.length;
        continue;
      }
    }
    out += line[i] === '<' ? '\\<' : line[i];
    i++;
  }
  return out;
}

export function formatDailyDigestForLarkDoc(markdown, date) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    throw new Error('Daily digest markdown must be nonempty');
  }
  if (!validDate(date)) throw new Error('Valid YYYY-MM-DD date is required');
  const lines = markdown.replace(/\r\n?/g, '\n').trim().split('\n').map(line => {
    const heading = line.match(/^(#{1,5})\s+(.*)$/);
    if (heading) return `${heading[1]}# ${escapeAngleOutsideCode(heading[2])}`;
    return escapeAngleOutsideCode(line);
  });
  const formatted = lines.join('\n').trim() + '\n';
  return { date, sha256: sha256(formatted), markdown: formatted };
}

export function loadAcceptedDailyDigests(ledgerDir, { days = 30, endDate = todayInShanghai() } = {}) {
  if (!validDate(endDate) || !Number.isInteger(days) || days < 1) {
    throw new Error('Valid endDate and positive integer days are required');
  }
  if (!fs.existsSync(ledgerDir)) return [];
  const startDate = new Date(Date.parse(endDate + 'T00:00:00Z') - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const byDate = new Map();

  for (const name of fs.readdirSync(ledgerDir)) {
    if (!name.endsWith('.receipt.json')) continue;
    const receipt = JSON.parse(fs.readFileSync(path.join(ledgerDir, name), 'utf8'));
    const match = String(receipt.idempotencyKey ?? '').match(/^xdaily-gos-daily-(\d{4}-\d{2}-\d{2})(-revision)?$/);
    if (!match) continue;
    const [, date, revisionSuffix] = match;
    if (date < startDate || date > endDate) continue;

    const prefix = name.slice(0, -'.receipt.json'.length);
    const planFile = path.join(ledgerDir, `${prefix}.plan.json`);
    if (!fs.existsSync(planFile)) continue;
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    const markdown = plan?.args?.[7];
    if (typeof markdown !== 'string' || !markdown.trim().startsWith('# X AI 日报')) continue;

    const isRevision = Boolean(revisionSuffix);
    const prev = byDate.get(date);
    if (!prev || (isRevision && !prev.isRevision)) {
      byDate.set(date, {
        date,
        key: receipt.idempotencyKey,
        isRevision,
        messageId: receipt.messageId,
        markdown,
        sha256: sha256(markdown),
      });
    }
  }

  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
}

function readState(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

function extractCreatedDoc(response) {
  const doc = response?.data?.document ?? response?.data ?? {};
  const docToken = doc.document_id ?? doc.doc_token ?? doc.token;
  const docUrl = doc.url ?? doc.doc_url;
  if (response?.ok !== true || !docToken || !docUrl) {
    throw new Error('Feishu docs +create did not return a valid document token and URL');
  }
  return { docToken, docUrl };
}

export function backfillDailyDoc({
  config,
  ledgerDir = config?.ledgerDir,
  stateFile = defaultDailyDocStateFile(),
  days = 30,
  endDate = todayInShanghai(),
  title = 'Gos X Daily',
  batchMaxChars = 24_000,
  overwrite = false,
  runCli = cliWithStdin,
} = {}) {
  const digests = loadAcceptedDailyDigests(ledgerDir, { days, endDate });
  if (!digests.length) {
    throw new Error(`No accepted Gos X Daily digests found in the last ${days} days`);
  }
  const formatted = digests.map(item => ({
    ...formatDailyDigestForLarkDoc(item.markdown, item.date),
    messageId: item.messageId,
    isRevision: item.isRevision,
  }));

  const existing = readState(stateFile);
  let docToken = existing?.docToken;
  let docUrl = existing?.docUrl;
  let status;
  let updatedItems = formatted;

  if (docToken && !overwrite) {
    const missing = formatted.filter(item => existing.publishedDates?.[item.date]?.sha256 !== item.sha256);
    if (!missing.length) {
      return {
        status: 'already_up_to_date',
        docToken,
        docUrl,
        count: 0,
        newestDate: formatted[0].date,
        oldestDate: formatted.at(-1).date,
        dates: [],
      };
    }
    for (const item of [...missing].reverse()) {
      const response = runCli(config, [
        'docs', '+update', '--as', 'bot', '--doc', docToken,
        '--command', 'block_insert_after', '--block-id', '0',
        '--doc-format', 'markdown', '--content', '-',
      ], { input: item.markdown + '\n', timeout: 45_000 });
      if (response?.ok !== true) throw new Error(`Feishu docs +update failed for ${item.date}`);
    }
    status = 'doc_backfilled';
    updatedItems = missing;
  } else {
    const batches = [];
    let current = [];
    let currentLen = 0;
    for (const item of formatted) {
      const chunk = item.markdown + '\n';
      if (current.length && currentLen + chunk.length > batchMaxChars) {
        batches.push(current.join('\n'));
        current = [chunk];
        currentLen = chunk.length;
      } else {
        current.push(chunk);
        currentLen += chunk.length;
      }
    }
    if (current.length) batches.push(current.join('\n'));

    if (!docToken) {
      const created = extractCreatedDoc(runCli(config, [
        'docs', '+create', '--as', 'bot', '--title', title, '--doc-format', 'markdown', '--content', '-',
      ], { input: batches[0], timeout: 45_000 }));
      docToken = created.docToken;
      docUrl = created.docUrl;
      status = 'doc_created';
    } else {
      const response = runCli(config, [
        'docs', '+update', '--as', 'bot', '--doc', docToken,
        '--command', 'overwrite', '--doc-format', 'markdown', '--content', '-',
      ], { input: batches[0], timeout: 45_000 });
      if (response?.ok !== true) throw new Error('Feishu docs +update overwrite failed');
      status = 'doc_overwritten';
    }

    for (let i = 1; i < batches.length; i++) {
      const response = runCli(config, [
        'docs', '+update', '--as', 'bot', '--doc', docToken,
        '--command', 'append', '--doc-format', 'markdown', '--content', '-',
      ], { input: batches[i], timeout: 45_000 });
      if (response?.ok !== true) throw new Error(`Feishu docs +update append failed on batch ${i + 1}`);
    }
  }

  const now = new Date().toISOString();
  const nextDates = overwrite ? {} : { ...(existing?.publishedDates ?? {}) };
  for (const item of updatedItems) {
    nextDates[item.date] = {
      sha256: item.sha256,
      messageId: item.messageId,
      isRevision: item.isRevision,
      updatedAt: now,
    };
  }
  writeState(stateFile, {
    docToken,
    docUrl,
    title: existing?.title ?? title,
    publishedDates: nextDates,
  });

  return {
    status,
    docToken,
    docUrl,
    count: updatedItems.length,
    newestDate: updatedItems[0].date,
    oldestDate: updatedItems.at(-1).date,
    dates: updatedItems.map(item => item.date),
  };
}

export function syncDailyDoc({
  config,
  date,
  markdown,
  messageId = null,
  isRevision = false,
  ledgerDir = config?.ledgerDir,
  stateFile = defaultDailyDocStateFile(),
  title = 'Gos X Daily',
  notify = false,
  createTask = false,
  runCli = cliWithStdin,
} = {}) {
  if (!validDate(date)) throw new Error('A valid --date YYYY-MM-DD is required');
  let digest;
  if (typeof markdown === 'string' && markdown.trim()) {
    digest = { date, markdown, messageId, isRevision };
  } else {
    const digests = loadAcceptedDailyDigests(ledgerDir, { days: 1, endDate: date });
    if (!digests.length) {
      throw new Error(`No accepted Gos X Daily digest found for ${date}`);
    }
    digest = digests[0];
  }
  const formatted = formatDailyDigestForLarkDoc(digest.markdown, date);
  const existing = readState(stateFile);
  const priorDay = existing?.publishedDates?.[date];
  const alreadyMatches = Boolean(existing?.docToken && priorDay?.sha256 === formatted.sha256);

  let docToken = existing?.docToken;
  let docUrl = existing?.docUrl;
  let status = 'already_published';
  let dayRecord = priorDay ? { ...priorDay } : undefined;

  if (!alreadyMatches) {
    const creating = !docToken;
    if (creating) {
      const created = extractCreatedDoc(runCli(config, [
        'docs', '+create', '--as', 'bot', '--title', title, '--doc-format', 'markdown', '--content', '-',
      ], { input: formatted.markdown, timeout: 45_000 }));
      docToken = created.docToken;
      docUrl = created.docUrl;
      status = 'doc_created';
    } else {
      const response = runCli(config, [
        'docs', '+update', '--as', 'bot', '--doc', docToken,
        '--command', 'block_insert_after', '--block-id', '0',
        '--doc-format', 'markdown', '--content', '-',
      ], { input: formatted.markdown, timeout: 45_000 });
      if (response?.ok !== true) throw new Error(`Feishu docs +update failed for ${date}`);
      status = 'doc_updated';
    }
    dayRecord = {
      ...(dayRecord ?? {}),
      sha256: formatted.sha256,
      messageId: digest.messageId,
      isRevision: digest.isRevision,
      updatedAt: new Date().toISOString(),
    };
  }

  const nextState = {
    docToken,
    docUrl,
    title: existing?.title ?? title,
    publishedDates: {
      ...(existing?.publishedDates ?? {}),
      [date]: dayRecord,
    },
  };
  if (!alreadyMatches) writeState(stateFile, nextState);

  const botMention = config?.botName ? `@${config.botName}` : '@Bot';
  let notification;
  if (notify) {
    if (dayRecord.notifyMessageId) {
      notification = { status: 'already_notified', messageId: dayRecord.notifyMessageId };
    } else {
      notification = sendDocReminder({
        config,
        title: `Gos X Daily 已更新 · ${date}`,
        bodyLines: [
          `今日 X AI 日报已置顶更新至云文档，欢迎查看并可随时在任意条目划词 ${botMention} 追问。`,
        ],
        docLabel: '打开 Gos X Daily 云文档',
        docUrl,
        idempotencyKey: `gos-x-daily-doc-notify-${date}`,
        runCli,
      });
      dayRecord.notifyMessageId = notification.messageId;
      if (!dayRecord.messageId) dayRecord.messageId = notification.messageId;
      dayRecord.notifiedAt = new Date().toISOString();
      writeState(stateFile, nextState);
    }
  }

  let task;
  if (createTask) {
    if (dayRecord.taskGuid) {
      task = { status: 'already_created', taskGuid: dayRecord.taskGuid, ...(dayRecord.taskUrl ? { taskUrl: dayRecord.taskUrl } : {}) };
    } else {
      try {
        task = createDocReviewTask({
          config,
          summary: `查看 Gos X Daily · ${date}`,
          description: `今日日报已置顶更新至云文档，点击查看并可随时划词 ${botMention} 追问：${docUrl}`,
          due: `${date}T21:00:00+08:00`,
          idempotencyKey: `gos-x-daily-task-${date}`,
          runCli,
        });
        dayRecord.taskGuid = task.taskGuid;
        if (task.taskUrl) dayRecord.taskUrl = task.taskUrl;
        dayRecord.taskCreatedAt = new Date().toISOString();
        writeState(stateFile, nextState);
      } catch (error) {
        task = { status: 'task_failed', error: error.message };
      }
    }
  }

  return {
    status,
    date,
    docToken,
    docUrl,
    sha256: formatted.sha256,
    ...(notification ? { notification } : {}),
    ...(task ? { task } : {}),
  };
}

async function runCliEntry(args = process.argv.slice(2)) {
  const { loadLocalConfig } = await import('./mac-local.mjs');
  const config = loadLocalConfig();
  const [command, ...rest] = args;
  const value = flag => {
    const idx = rest.indexOf(flag);
    return idx >= 0 ? rest[idx + 1] : undefined;
  };
  if (command === 'sync') {
    const date = value('--date');
    return syncDailyDoc({
      config,
      date,
      notify: rest.includes('--notify'),
      createTask: rest.includes('--task'),
    });
  }
  if (command === 'backfill') {
    const rawDays = value('--days');
    const days = rawDays === undefined ? 30 : Number.parseInt(rawDays, 10);
    const overwrite = rest.includes('--overwrite');
    return backfillDailyDoc({ config, days, overwrite });
  }
  throw new Error('Use sync --date YYYY-MM-DD [--notify] [--task] or backfill [--days 30] [--overwrite]');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCliEntry()
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(JSON.stringify({ status: 'blocked', error: error.message })); process.exitCode = 1; });
}
