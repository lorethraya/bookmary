import 'dotenv/config';
import { DateTime } from 'luxon';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { xFetchJson } from './x-client.js';
import { readState, writeState } from './state.js';
import { summarizeBatch } from './summarize-openai.js';
import { extractFirstUrlFromTweet, isLinkOnlyText, unfurlTitle, domainLabel } from './unfurl.js';

const TZ = process.env.TIMEZONE || 'America/Los_Angeles';
const RUN_LOG_PATH = process.env.BOOKMARY_RUN_LOG || 'out/run_log.jsonl';

function appendJsonl(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {}
  try {
    fs.appendFileSync(filePath, JSON.stringify(obj) + '\n');
  } catch {}
}

function ptYesterdayWindow() {
  const now = DateTime.now().setZone(TZ);
  const start = now.minus({ days: 1 }).startOf('day');
  const end = start.endOf('day');
  return { start, end };
}

function parseArgs() {
  const args = process.argv.slice(2);
  const out = {
    yesterday: false,
    limit: 200,
    sinceLast: false,
    batchSize: Number(process.env.SUMMARY_BATCH_SIZE || 30),
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--yesterday') out.yesterday = true;
    if (a === '--since-last') out.sinceLast = true;
    if (a === '--limit') out.limit = Number(args[i + 1] ?? out.limit);
    if (a === '--batch') out.batchSize = Number(args[i + 1] ?? out.batchSize);
  }
  return out;
}

function headerFromText(text) {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return 'Bookmark';
  const words = t.split(' ').slice(0, 8).join(' ');
  return words.length < t.length ? `${words}…` : words;
}

function oneSentence(text) {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '';
  // naive sentence split
  const m = t.match(/^(.+?[\.!?])(\s|$)/);
  return (m ? m[1] : t).trim();
}

async function main() {
  // Always release lock even on errors.
  let releaseLock = () => {};
  try {
    const { yesterday, sinceLast, limit, batchSize } = parseArgs();
  const runId = crypto.randomUUID();
  // Make runId available to lower-level modules (x-client, etc.) without invasive plumb-through.
  process.env.BOOKMARY_RUN_ID = runId;

  // Concurrency / runaway guardrails.
  const lockPath = process.env.BOOKMARY_LOCK || path.join(process.cwd(), 'out', 'run.lock');
  const lockTtlMs = Number(process.env.BOOKMARY_LOCK_TTL_MS || 15 * 60 * 1000); // 15 min

  const startedAt = Date.now();

  function acquireLock() {
    try {
      if (fs.existsSync(lockPath)) {
        const st = fs.statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs < lockTtlMs) {
          throw new Error(`Refusing to run: lock exists and is recent (${Math.round(ageMs / 1000)}s old). (${lockPath})`);
        }
      }
    } catch (e) {
      // If stat fails, proceed to (re)create lock.
    }

    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ runId, startedAt: new Date().toISOString(), pid: process.pid }, null, 2));
  }

  releaseLock = () => {
    try {
      if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
    } catch {}
  };

  acquireLock();

  appendJsonl(RUN_LOG_PATH, {
    ts: new Date().toISOString(),
    kind: 'run_start',
    runId,
    sinceLast,
    limit,
    batchSize,
    cwd: process.cwd(),
    lockPath,
    lockTtlMs,
  });

  if (yesterday) {
    throw new Error('The --yesterday mode based on tweet.created_at was misleading. Use --since-last (recommended).');
  }

  // Step 1: resolve user id (cache in state)
  const state0 = readState() ?? { schema_version: 1 };
  let userId = state0.userId;
  if (!userId) {
    const me = await xFetchJson('https://api.x.com/2/users/me');
    userId = me?.data?.id;
    if (!userId) throw new Error('Could not resolve /2/users/me');
    writeState({ ...state0, userId });
  }

  // Step 2: fetch bookmarks newest-first; stop at anchor if sinceLast
  const tweetFields = ['id', 'text', 'created_at', 'entities'].join(',');
  const expansions = 'author_id';
  const userFields = 'username,name';

  const state = readState() ?? { schema_version: 1, userId };
  const anchorId = sinceLast ? state.lastAnchorId : null;

  let pagination_token = undefined;
  const rows = [];
  let newestIdSeen = null;
  let hitAnchor = false;

  // Cost control: X appears to meter "posts" returned. On days with 0 new bookmarks,
  // fetching 100 just to discover we hit the anchor is wasteful. So we fetch a small
  // first page, then expand to 100 only if needed.
  const firstPageMax = Number(process.env.X_BOOKMARKS_FIRST_PAGE_MAX || 20);

  const maxPages = Number(process.env.X_BOOKMARKS_MAX_PAGES || 5);
  let pages = 0;

  while (rows.length < limit) {
    pages++;
    if (pages > maxPages) {
      throw new Error(`X bookmarks pagination exceeded max pages (${maxPages}). Refusing to continue (cost guard).`);
    }

    const url = new URL(`https://api.x.com/2/users/${userId}/bookmarks`);
    const pageMax = (!pagination_token ? firstPageMax : 100);
    url.searchParams.set('max_results', String(pageMax));
    url.searchParams.set('tweet.fields', tweetFields);
    url.searchParams.set('expansions', expansions);
    url.searchParams.set('user.fields', userFields);
    if (pagination_token) url.searchParams.set('pagination_token', pagination_token);

    const resp = await xFetchJson(url.toString());
    const data = resp?.data ?? [];
    const users = resp?.includes?.users ?? [];
    const userById = Object.fromEntries(users.map((u) => [u.id, u]));

    for (const t of data) {
      if (!newestIdSeen) newestIdSeen = t.id;

      if (anchorId && t.id === anchorId) {
        hitAnchor = true;
        break;
      }

      const author = t.author_id ? userById[t.author_id] : null;
      const username = author?.username ?? null;
      const authorLabel = username ? `@${username}` : (author?.name ?? null);

      const permalink = username ? `https://x.com/${username}/status/${t.id}` : `https://x.com/i/web/status/${t.id}`;
      const firstUrl = extractFirstUrlFromTweet({ text: t.text, entities: t.entities });

      rows.push({
        id: t.id,
        created_at: t.created_at,
        text: t.text,
        entities: t.entities ?? null,
        author_id: t.author_id ?? null,
        author_username: username,
        author_name: author?.name ?? null,
        author: authorLabel,
        url: permalink,
        first_url: firstUrl,
      });

      if (rows.length >= limit) break;
    }

    if (hitAnchor) break;

    pagination_token = resp?.meta?.next_token;
    if (!pagination_token) break;

    // Safety: if sinceLast but we never hit anchor, we might be doing a deep backscan.
    // Keep it bounded by limit and let the summary note it.
  }

  appendJsonl(RUN_LOG_PATH, {
    ts: new Date().toISOString(),
    kind: 'bookmarks_fetched',
    runId,
    rows: rows.length,
    newestIdSeen,
    anchorId,
    hitAnchor,
    pages,
    maxPages,
    pagination_token: pagination_token ?? null,
  });

  // Step 3: summarize in batches (OpenAI)
  const chunks = [];
  for (let i = 0; i < rows.length; i += batchSize) chunks.push(rows.slice(i, i + batchSize));

  const enriched = [];
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const ch = chunks[chunkIndex];
    // Summarize only posts with meaningful text; link-only will be handled via unfurl.
    const toSummarize = ch
      .filter((r) => !isLinkOnlyText(r.text))
      .map(({ id, text, url }) => ({ id, text, url }));

    appendJsonl(RUN_LOG_PATH, {
      ts: new Date().toISOString(),
      kind: 'summarize_chunk_start',
      runId,
      chunkIndex,
      chunkSize: ch.length,
      toSummarize: toSummarize.length,
    });

    const map = toSummarize.length
      ? await summarizeBatch({ items: toSummarize, runId, batchIndex: chunkIndex })
      : {};

    for (const r of ch) {
      const s = map[r.id] || {};

      let headline = s.headline || headerFromText(r.text);
      let takeaway = s.takeaway || oneSentence(r.text);

      // Link-only fallback: unfurl first URL and synthesize headline/takeaway.
      if (isLinkOnlyText(r.text)) {
        const u = r.first_url;
        const title = await unfurlTitle(u);
        const dom = domainLabel(u);
        headline = title || (dom ? `Link: ${dom}` : 'Link');
        takeaway = title ? `Saved link: ${title}.` : 'Saved link; open to view details.';
      }

      enriched.push({
        ...r,
        headline,
        takeaway,
      });
    }

    appendJsonl(RUN_LOG_PATH, {
      ts: new Date().toISOString(),
      kind: 'summarize_chunk_done',
      runId,
      chunkIndex,
      enrichedSoFar: enriched.length,
    });
  }

  // Step 4: write output + update anchor
  const outDir = path.join(process.cwd(), 'out');
  fs.mkdirSync(outDir, { recursive: true });

  const now = DateTime.now().setZone(TZ);
  const stamp = now.minus({ days: 1 }).toFormat('yyyy-LL-dd');
  const outPath = path.join(outDir, `bookmarks_${stamp}.json`);

  const payload = {
    schema_version: 2,
    timezone: TZ,
    mode: sinceLast ? 'since_last' : 'all',
    since_last: sinceLast ? { lastAnchorId: anchorId ?? null, hitAnchor } : null,
    run_at: now.toISO(),
    count: enriched.length,
    bookmarks: enriched,
  };

  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));

  if (newestIdSeen) {
    writeState({ ...state, lastAnchorId: newestIdSeen, lastRunAt: now.toISO() });
  }

  appendJsonl(RUN_LOG_PATH, {
    ts: new Date().toISOString(),
    kind: 'run_done',
    runId,
    outPath,
    count: payload.count,
    durationMs: Date.now() - startedAt,
  });

  function summarizeOpenAIUsageForRun(runId) {
    const usagePath = process.env.BOOKMARY_USAGE_LOG || path.join(process.cwd(), 'out', 'usage_log.jsonl');
    if (!fs.existsSync(usagePath)) return null;

    let input_tokens = 0;
    let output_tokens = 0;
    let total_tokens = 0;
    let saw = false;

    try {
      const lines = fs.readFileSync(usagePath, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j?.kind !== 'openai_usage') continue;
        if (j?.runId !== runId) continue;
        const u = j.usage || {};

        // Responses API typically returns input_tokens/output_tokens/total_tokens
        const it = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0;
        const ot = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0;
        const tt = Number(u.total_tokens ?? 0) || 0;

        input_tokens += it;
        output_tokens += ot;
        total_tokens += tt || it + ot;
        saw = true;
      }
    } catch {
      return null;
    }

    return saw ? { input_tokens, output_tokens, total_tokens } : null;
  }

  function countXApiRequestsForRun(runId) {
    const xLogPath = process.env.BOOKMARY_X_LOG || path.join(process.cwd(), 'out', 'x_api_log.jsonl');
    if (!fs.existsSync(xLogPath)) return null;

    let count = 0;
    let saw = false;
    try {
      const lines = fs.readFileSync(xLogPath, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let j;
        try {
          j = JSON.parse(line);
        } catch {
          continue;
        }
        if (j?.kind !== 'x_request') continue;
        if (j?.runId !== runId) continue;
        count++;
        saw = true;
      }
    } catch {
      return null;
    }

    return saw ? count : null;
  }

  // Optional: print a Telegram-ready summary (single message)
  const wantTelegram = process.argv.includes('--telegram');
  if (wantTelegram) {
    const lines = [];
    const title = `Bookmary — New bookmarks since last run (count: ${payload.count})`;
    lines.push(title, '');

    for (const x of payload.bookmarks) {
      const headline = (x.headline || 'Bookmark').replace(/\s+/g, ' ').trim();
      const takeaway = (x.takeaway || 'Saved for later.').replace(/\s+/g, ' ').trim();
      const author = x.author || '';
      const link = x.url || '';
      lines.push(`• ${headline} — ${takeaway} — ${author} — ${link}`);
    }

    const xReqs = countXApiRequestsForRun(runId);
    if (typeof xReqs === 'number') {
      lines.push('', `X API requests: ${xReqs}`);
    }

    const usage = summarizeOpenAIUsageForRun(runId);
    if (usage) {
      lines.push('', `Usage (OpenAI): in ${usage.input_tokens} | out ${usage.output_tokens} | total ${usage.total_tokens}`);
    }

    // Keep under typical Telegram message size (~4096). Trim if needed.
    let msg = lines.join('\n');
    if (msg.length > 3900) {
      msg = msg.slice(0, 3850).trimEnd() + `\n…(truncated)`;
    }

    console.log(msg);
  } else {
    console.log(outPath);
  }
  } finally {
    // Best-effort cleanup.
    releaseLock();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
