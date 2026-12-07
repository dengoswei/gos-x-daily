import { roster } from './report.mjs';

const pageSize = 30;
const pageBudget = 3;
const notesLimit = 64_000;

async function releasesFor(project, start, end, fetchImpl) {
  const releases = new Map();
  let status = 'checked';
  let reason;
  try {
    for (let page = 1; page <= pageBudget; page++) {
      const response = await fetchImpl(`https://api.github.com/repos/${project.repo}/releases?per_page=${pageSize}&page=${page}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'gos-x-daily-ai-infra-weekly' },
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(`GitHub Releases API HTTP ${response.status}`);
      const rows = await response.json();
      if (!Array.isArray(rows)) throw new Error('Unexpected GitHub Releases response');
      let reachedStart = false;
      for (const row of rows) {
        if (row.draft) continue;
        const timestamp = Date.parse(row.published_at);
        if (!Number.isFinite(timestamp) || !row.tag_name || !row.html_url) throw new Error('Incomplete GitHub release metadata');
        reachedStart ||= timestamp < start;
        if (row.prerelease || timestamp < start || timestamp >= end) continue;
        releases.set(row.tag_name, {
          tag: row.tag_name, publishedAt: row.published_at, url: row.html_url,
          notes: typeof row.body === 'string' ? row.body.slice(0, notesLimit) : '',
          notesTruncated: row.body?.length > notesLimit,
        });
      }
      if (rows.length < pageSize || reachedStart) break;
      if (page === pageBudget) throw new Error('Release scan did not reach the start of the week');
    }
  } catch (error) {
    status = 'needs_web';
    reason = error.message;
  }
  return { project: project.name, repo: project.repo, status, ...(reason && { reason }), releases: [...releases.values()] };
}

export async function collectReleases(week, fetchImpl = globalThis.fetch) {
  const start = Date.parse(week.start + 'T00:00:00+08:00');
  const end = Date.parse(week.end + 'T00:00:00+08:00');
  const github = await Promise.all(roster.weekly.filter(project => project.repo).map(project => releasesFor(project, start, end, fetchImpl)));
  return { week, github, releaseNotes: roster.weekly.filter(project => project.notes) };
}
