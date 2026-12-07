import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { larkPostJson } from '../lark-post.mjs';
import { previewReport, roster, sha256 } from './report.mjs';

export const defaultDocStateFile = fileURLToPath(new URL('../.local/ai-infra-weekly/doc-state.json', import.meta.url));

const docPlain = value => String(value).trim().replace(/[\\`*_\[\]$~<]/g, '\\$&');

export function renderWeeklyDocMarkdown(report) {
  const preview = previewReport(report);
  const { week } = preview;
  const gaps = [];
  for (const project of roster.weekly) {
    const check = report.coverage[project.name];
    if (check !== 'checked') gaps.push(`${project.name}（${docPlain(check)}）`);
  }
  const lines = [
    `## ${week.start} 至 ${week.lastDay}`,
    '',
    `> 本周收录 ${report.items.length} 项更新 · 覆盖缺口 ${gaps.length} 项`,
  ];
  if (gaps.length) lines.push(`> 覆盖缺口：${gaps.join('、')}`);

  if (!report.items.length) {
    lines.push('', gaps.length ? '已核实信源中暂无入选更新，部分信源未能确认。' : '本周没有需要关注的更新。');
  } else if (Array.isArray(report.items[0].details)) {
    const sections = [
      ['重点发版与底层更新', report.items.filter(item => item.state === 'released')],
      ['主线关键 PR', report.items.filter(item => item.state === 'merged')],
    ];
    for (const [heading, items] of sections) {
      if (!items.length) continue;
      lines.push('', `### ${heading}`);
      for (const item of items) {
        const stateLabel = item.state === 'released' ? '已发版' : '已合并，发版未确认';
        lines.push(
          '',
          `#### ${docPlain(item.project)} ${docPlain(item.version)} · ${docPlain(item.title)}`,
          `- **状态**：${stateLabel}（${item.date}） · [官方来源](${item.url})`,
          ...item.details.flatMap(detail => Array.isArray(detail.points)
            ? [`- **${docPlain(detail.label)}**`, ...detail.points.map(point => `  - ${docPlain(point)}`)]
            : [`- **${docPlain(detail.label)}**：${docPlain(detail.text)}`]),
          ...(item.action === undefined ? [] : [`- **建议检查**：${docPlain(item.action)}`]),
        );
      }
    }
  } else {
    for (const item of report.items) {
      const stateLabel = item.state === 'released' ? '已发版' : '已合并，发版未确认';
      lines.push(
        '',
        `#### ${docPlain(item.project)} ${docPlain(item.version)} · ${docPlain(item.title)}`,
        `- **状态**：${stateLabel}（${item.date}） · [官方来源](${item.url})`,
        `- **变化**：${docPlain(item.change)}`,
        `- **影响**：${docPlain(item.impact)}`,
        `- **建议检查**：${docPlain(item.action)}`,
      );
    }
  }

  const markdown = lines.join('\n') + '\n';
  return { week, items: preview.items, coverageGaps: preview.coverageGaps, sha256: sha256(markdown), markdown };
}

export function cliWithStdin(config, args, { input, timeout = 45_000 } = {}) {
  const result = spawnSync(config.cli.path, ['--profile', config.profile, ...args], {
    input,
    encoding: 'utf8',
    shell: false,
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.signal || result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 300);
    throw new Error(`Lark operation failed: ${args.slice(0, 2).join(' ')} (${result.error?.code ?? result.status})${detail ? `: ${detail}` : ''}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('Lark returned invalid JSON');
  }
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

export function sendDocReminder({
  config,
  title,
  bodyLines = [],
  docLabel,
  docUrl,
  idempotencyKey,
  runCli = cliWithStdin,
}) {
  const safeTitle = String(title).trim().replace(/[`*\[\]]/g, '');
  const cleanLines = bodyLines.map(line => String(line).trim()).filter(Boolean);
  const linkLine = `[${String(docLabel).trim().replace(/[\[\]\n]/g, '')}](${docUrl})`;
  const markdown = [`# ${safeTitle}`, ...cleanLines, linkLine].join('\n');
  const content = larkPostJson(markdown);
  const response = runCli(config, [
    'im', '+messages-send', '--as', 'bot',
    '--user-id', config.userId,
    '--msg-type', 'post',
    '--content', content,
    '--idempotency-key', idempotencyKey,
  ], { timeout: 30_000 });
  const messageId = response?.data?.message_id;
  if (response?.ok !== true || !/^om_[a-z0-9]+$/.test(messageId ?? '')) {
    throw new Error('Feishu doc reminder send unconfirmed');
  }
  return { status: 'notified', messageId };
}

export function createDocReviewTask({
  config,
  summary,
  description,
  due,
  idempotencyKey,
  runCli = cliWithStdin,
}) {
  const response = runCli(config, [
    'task', '+create', '--as', 'bot',
    '--summary', summary,
    '--assignee', config.userId,
    '--due', due,
    '--description', description,
    '--idempotency-key', idempotencyKey,
  ], { timeout: 30_000 });
  const task = response?.data?.task ?? response?.data ?? {};
  const taskGuid = task.guid ?? task.task_guid;
  const taskUrl = task.url ?? task.task_url;
  if (response?.ok !== true || !taskGuid) {
    throw new Error('Feishu task +create did not return a valid task GUID');
  }
  return { status: 'task_created', taskGuid, ...(taskUrl ? { taskUrl } : {}) };
}

export function publishWeeklyDoc(docPreview, {
  config,
  stateFile = defaultDocStateFile,
  runCli = cliWithStdin,
  title = 'AI Infra Weekly Progress',
  force = false,
  overwrite = false,
  notify = false,
  createTask = false,
} = {}) {
  if (!docPreview?.week?.end || !docPreview?.markdown || !docPreview?.sha256) {
    throw new Error('A rendered weekly doc preview is required');
  }
  const existing = readState(stateFile) ?? { title, publishedWeeks: {} };
  const priorWeek = existing.publishedWeeks?.[docPreview.week.end];
  const alreadyMatches = Boolean(existing.docToken && priorWeek?.sha256 === docPreview.sha256 && !force && !overwrite);

  let docToken = existing.docToken;
  let docUrl = existing.docUrl;
  let status = 'already_published';
  let weekRecord = overwrite ? undefined : (priorWeek ? { ...priorWeek } : undefined);

  if (!alreadyMatches) {
    const creating = !docToken;
    if (creating) {
      const response = runCli(config, ['docs', '+create', '--as', 'bot', '--title', title, '--doc-format', 'markdown', '--content', '-'], {
        input: docPreview.markdown,
        timeout: 45_000,
      });
      const doc = response?.data?.document ?? response?.data ?? {};
      docToken = doc.document_id ?? doc.doc_token ?? doc.token;
      docUrl = doc.url ?? doc.doc_url;
      if (response?.ok !== true || !docToken || !docUrl) {
        throw new Error('Feishu docs +create did not return a valid document token and URL');
      }
      status = 'doc_created';
    } else {
      const updateArgs = overwrite
        ? ['docs', '+update', '--as', 'bot', '--doc', docToken, '--command', 'overwrite', '--doc-format', 'markdown', '--content', '-']
        : ['docs', '+update', '--as', 'bot', '--doc', docToken, '--command', 'block_insert_after', '--block-id', '0', '--doc-format', 'markdown', '--content', '-'];
      const response = runCli(config, updateArgs, {
        input: docPreview.markdown,
        timeout: 45_000,
      });
      if (response?.ok !== true) {
        throw new Error('Feishu docs +update failed');
      }
      status = overwrite ? 'doc_overwritten' : 'doc_updated';
    }
    weekRecord = {
      ...(weekRecord ?? {}),
      week: docPreview.week,
      sha256: docPreview.sha256,
      items: docPreview.items,
      updatedAt: new Date().toISOString(),
    };
  }

  const nextState = {
    docToken,
    docUrl,
    title: existing.title ?? title,
    publishedWeeks: {
      ...(overwrite ? {} : (existing.publishedWeeks ?? {})),
      [docPreview.week.end]: weekRecord,
    },
  };
  if (!alreadyMatches) writeState(stateFile, nextState);

  const botMention = config?.botName ? `@${config.botName}` : '@Bot';
  let notification;
  if (notify) {
    if (weekRecord.notifyMessageId) {
      notification = { status: 'already_notified', messageId: weekRecord.notifyMessageId };
    } else {
      notification = sendDocReminder({
        config,
        title: `AI Infra Weekly Progress 已更新 · ${docPreview.week.start} 至 ${docPreview.week.lastDay}`,
        bodyLines: [
          `本期共收录 ${docPreview.items} 项更新（覆盖缺口 ${docPreview.coverageGaps} 项），已置顶更新至云文档，欢迎查看并随时划词 ${botMention} 追问。`,
        ],
        docLabel: '打开 AI Infra Weekly Progress 云文档',
        docUrl,
        idempotencyKey: `ai-infra-weekly-doc-notify-${docPreview.week.end}`,
        runCli,
      });
      weekRecord.notifyMessageId = notification.messageId;
      weekRecord.notifiedAt = new Date().toISOString();
      writeState(stateFile, nextState);
    }
  }

  let task;
  if (createTask) {
    if (weekRecord.taskGuid) {
      task = { status: 'already_created', taskGuid: weekRecord.taskGuid, ...(weekRecord.taskUrl ? { taskUrl: weekRecord.taskUrl } : {}) };
    } else {
      try {
        task = createDocReviewTask({
          config,
          summary: `查看 AI Infra Weekly Progress（${docPreview.week.start} 至 ${docPreview.week.lastDay}）`,
          description: `本期收录 ${docPreview.items} 项更新，点击云文档查看并可随时划词 ${botMention} 追问：${docUrl}`,
          due: `${docPreview.week.end}T21:00:00+08:00`,
          idempotencyKey: `ai-infra-weekly-task-${docPreview.week.end}`,
          runCli,
        });
        weekRecord.taskGuid = task.taskGuid;
        if (task.taskUrl) weekRecord.taskUrl = task.taskUrl;
        weekRecord.taskCreatedAt = new Date().toISOString();
        writeState(stateFile, nextState);
      } catch (error) {
        task = { status: 'task_failed', error: error.message };
      }
    }
  }

  return {
    status,
    week: docPreview.week,
    docToken,
    docUrl,
    sha256: docPreview.sha256,
    ...(notification ? { notification } : {}),
    ...(task ? { task } : {}),
  };
}
