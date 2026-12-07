import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { larkPostJson, larkPostVisibleText, safeHref } from '../lark-post.mjs';

export const roster = JSON.parse(fs.readFileSync(new URL('./sources.json', import.meta.url), 'utf8'));
const projects = new Map([...roster.weekly, ...roster.onDemand].map(project => [project.name, project]));
const timezone = 'Asia/Shanghai';
const shanghaiDate = new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
const dayMs = 86_400_000;
const isoDate = date => new Date(date).toISOString().slice(0, 10);
export const sha256 = value => createHash('sha256').update(value).digest('hex');

export function weekEnding(end) {
  const midnight = Date.parse(end + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || !Number.isFinite(midnight) || isoDate(midnight) !== end || new Date(midnight).getUTCDay() !== 1) {
    throw new Error('weekEnding must be a Monday in YYYY-MM-DD format');
  }
  return { start: isoDate(midnight - 7 * dayMs), lastDay: isoDate(midnight - dayMs), end, timezone };
}

export function completedWeek(now = new Date()) {
  const localDate = new Date(shanghaiDate.format(now) + 'T00:00:00Z');
  const daysSinceMonday = (localDate.getUTCDay() + 6) % 7;
  return weekEnding(isoDate(localDate.getTime() - daysSinceMonday * dayMs));
}

function plain(value, field, max = 240) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f<>]/.test(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value.trim().replace(/[\\*`\[\]]/g, '\\$&');
}

function sourceUrl(value, project, state) {
  if (!safeHref(value)) throw new Error('Invalid official source URL');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.port || url.search || /[()]/.test(value)) throw new Error('Invalid official source URL');
  if (project.repo) {
    const base = `/${project.repo.toLowerCase()}/`;
    const suffix = url.pathname.slice(base.length);
    const validPath = state === 'released' ? /^releases\/tag\/[^/]+$/ : /^pull\/[1-9]\d*$/;
    if (url.hostname === 'github.com' && url.pathname.toLowerCase().startsWith(base) && validPath.test(suffix)) return url.href;
  } else if (state === 'released' && url.hostname === 'docs.nvidia.com' && url.pathname.startsWith(project.path)) {
    return url.href;
  }
  throw new Error(`Source URL does not match the publication state for ${project.name}`);
}

const isLegacyItem = item => Boolean(item && typeof item === 'object' && item.details === undefined &&
  typeof item.change === 'string' && typeof item.impact === 'string' && typeof item.action === 'string');

const isStructuredItem = item => Boolean(item && typeof item === 'object' && Array.isArray(item.details) &&
  item.change === undefined && item.impact === undefined);

function validateBaseItem(item, week, urls) {
  const project = projects.get(item?.project);
  if (!project || !['released', 'merged'].includes(item.state)) throw new Error('Invalid project or publication state');
  const date = item.date;
  const parsed = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(parsed) || isoDate(parsed) !== date || date < week.start || date >= week.end) {
    throw new Error(`Source event is outside the report week for ${project.name}`);
  }
  const url = sourceUrl(item.url, project, item.state);
  if (urls.has(url)) throw new Error('Duplicate source event');
  urls.add(url);
  return {
    projectName: project.name,
    rawState: item.state,
    stateLabel: item.state === 'released' ? '已发版' : '已合并，发版未确认',
    date,
    version: plain(item.version, 'version or PR', 60),
    url,
  };
}

function validateStructuredItem(item, week, urls) {
  const base = validateBaseItem(item, week, urls);
  const title = plain(item.title, 'title', 120);
  if (item.details.length < 1 || item.details.length > 6) {
    throw new Error(`Structured item details for ${base.projectName} must contain 1 to 6 entries`);
  }
  const details = item.details.map(entry => {
    const label = plain(entry?.label, 'detail label', 30);
    const hasText = entry?.text !== undefined;
    const hasPoints = entry?.points !== undefined;
    if (hasText === hasPoints) {
      throw new Error(`Detail entry for ${base.projectName} must specify either text or points`);
    }
    if (hasPoints) {
      if (!Array.isArray(entry.points) || entry.points.length < 1 || entry.points.length > 6) {
        throw new Error(`Detail points for ${base.projectName} must contain 1 to 6 entries`);
      }
      return { label, points: entry.points.map(point => plain(point, 'detail point', 240)) };
    }
    return { label, text: plain(entry.text, 'detail text', 480) };
  });
  const action = item.action === undefined ? undefined : plain(item.action, 'action', 300);
  return { ...base, title, details, action };
}

function validateDocUrl(value) {
  if (!safeHref(value)) throw new Error('Invalid Feishu docUrl');
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  const validHost = host === 'feishu.cn' || host.endsWith('.feishu.cn') || host === 'larkoffice.com' || host.endsWith('.larkoffice.com');
  if (url.protocol !== 'https:' || url.port || url.search || /[()]/.test(value) || !validHost || !/^\/(?:docx|wiki)\/[^/]+$/.test(url.pathname)) {
    throw new Error('Invalid Feishu docUrl');
  }
  return url.href;
}

export function previewReport(report) {
  if (!report || typeof report !== 'object') throw new Error('A report object is required');
  const week = weekEnding(report.weekEnding);
  if (!report.coverage || Object.keys(report.coverage).length !== roster.weekly.length || !Array.isArray(report.items)) {
    throw new Error('Report requires coverage of every weekly source and an items array');
  }
  const docUrl = report.docUrl === undefined ? undefined : validateDocUrl(report.docUrl);
  const gaps = [];
  for (const project of roster.weekly) {
    const check = report.coverage[project.name];
    if (check === 'checked') continue;
    gaps.push(`${project.name}（${plain(check, `coverage for ${project.name}`, 100)}）`);
  }
  const lines = [`# AI Infra Weekly Progress · ${week.start} 至 ${week.lastDay}`];
  if (docUrl && (!report.items.length || isStructuredItem(report.items[0]))) {
    lines.push('', `完整云文档（支持划词 @Bot 追问）：[AI Infra Weekly Progress](${docUrl})`);
  }
  const urls = new Set();
  if (report.items.length) {
    const first = report.items[0];
    const structured = isStructuredItem(first);
    if (!structured && !isLegacyItem(first)) throw new Error('Invalid report item shape');
    if (docUrl && !structured) throw new Error('docUrl is only supported on structured v2 reports');
    const maxItems = structured ? 10 : 5;
    if (report.items.length > maxItems) {
      throw new Error(`Report requires at most ${maxItems} items`);
    }
    if (structured) {
      if (!report.items.every(isStructuredItem)) throw new Error('Cannot mix structured and legacy report items');
      const validated = report.items.map(item => validateStructuredItem(item, week, urls));
      const sections = [
        ['重点发版与底层更新', validated.filter(item => item.rawState === 'released')],
        ['主线关键 PR', validated.filter(item => item.rawState === 'merged')],
      ];
      for (const [heading, items] of sections) {
        if (!items.length) continue;
        lines.push(`## ${heading}`);
        for (const item of items) {
          lines.push(`- **${item.projectName} ${item.version} · ${item.title}**（${item.stateLabel}，${item.date}） [官方来源](${item.url})`);
          for (const detail of item.details) {
            if (detail.points) {
              lines.push('', `▸ **${detail.label}**`);
              for (const point of detail.points) lines.push('', `· ${point}`);
            } else {
              lines.push('', `▸ **${detail.label}**：${detail.text}`);
            }
          }
          if (item.action !== undefined) {
            lines.push('', `▸ **建议检查**：${item.action}`);
          }
        }
      }
    } else {
      if (!report.items.every(isLegacyItem)) throw new Error('Cannot mix structured and legacy report items');
      for (const item of report.items) {
        const base = validateBaseItem(item, week, urls);
        const title = plain(item.title, 'title', 100);
        lines.push(`- **${base.projectName} ${base.version} · ${title}**（${base.stateLabel}，${base.date}）`,
          `${plain(item.change, 'change')} ${plain(item.impact, 'impact')} ${plain(item.action, 'action')} [官方来源](${base.url})`);
      }
    }
  }
  if (!report.items.length) lines.push(gaps.length ? '已核实信源中暂无入选更新，部分信源未能确认。' : '本周没有需要关注的更新。');
  if (gaps.length) lines.push('', `覆盖缺口 ${gaps.join('、')}。`);
  const markdown = lines.join('\n');
  const content = larkPostJson(markdown);
  return { week, items: report.items.length, coverageGaps: gaps.length, sha256: sha256(content), markdown, content, visible: larkPostVisibleText(markdown) };
}
