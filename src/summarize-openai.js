import 'dotenv/config';

// Uses OpenAI Responses API.
// Input: array of { id, text, url }
// Output: map { [id]: { headline, takeaway } }

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
// Use a smaller, faster model for daily summarization by default.
const OPENAI_MODEL = process.env.OPENAI_SUMMARY_MODEL || process.env.OPENAI_MODEL || 'gpt-4.1-mini';

if (!OPENAI_API_KEY) {
  throw new Error('Missing OPENAI_API_KEY in environment (set in bookmary/.env)');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

import fs from 'node:fs';

import path from 'node:path';

function appendJsonl(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {}
  try {
    fs.appendFileSync(filePath, JSON.stringify(obj) + '\n');
  } catch {}
}

export async function summarizeBatch({
  items,
  runId = null,
  batchIndex = null,
  maxRetries = 5,
  minDelayMs = 150,
  maxDelayMs = 300,
  usageLogPath = process.env.BOOKMARY_USAGE_LOG || 'out/usage_log.jsonl',
}) {
  const prompt = [
    'You are an executive assistant summarizing X bookmarks for a busy reader.',
    'For EACH post, produce:',
    '- headline: a short title (max 10 words)',
    '- takeaway: ONE sentence that captures the key point + why it matters (max 25 words)',
    'Rules:',
    '- Be specific; include numbers/time/cost when present.',
    '- No fluff, no hedging, no emojis.',
    '- Output STRICT JSON: {"items":[{"id":"...","headline":"...","takeaway":"..."}]}.',
    '',
    'POSTS:',
    ...items.map((it) => `- id=${it.id}\n  text=${clean(it.text).slice(0, 500)}`),
  ].join('\n');

  let attempt = 0;
  // Basic backoff on 429/5xx
  while (true) {
    attempt++;
    try {
      const startedAt = Date.now();
      const reqBody = {
        model: OPENAI_MODEL,
        input: prompt,
        // Keep outputs short; we want JSON only.
        max_output_tokens: 1600,
        // Force strict JSON to avoid parsing failures.
        text: { format: { type: 'json_object' } },
      };

      appendJsonl(usageLogPath, {
        ts: new Date().toISOString(),
        kind: 'openai_request',
        runId,
        batchIndex,
        attempt,
        items: items.length,
        inputChars: prompt.length,
        model: OPENAI_MODEL,
        max_output_tokens: reqBody.max_output_tokens,
      });

      const resp = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
        body: JSON.stringify(reqBody),
      });

      const text = await resp.text();
      const durationMs = Date.now() - startedAt;
      appendJsonl(usageLogPath, {
        ts: new Date().toISOString(),
        kind: 'openai_response',
        runId,
        batchIndex,
        attempt,
        httpStatus: resp.status,
        ok: resp.ok,
        durationMs,
        respChars: text.length,
      });
      if (!resp.ok) {
        const retryable = resp.status === 429 || (resp.status >= 500 && resp.status <= 599);
        if (retryable && attempt <= maxRetries) {
          const backoff = Math.min(10_000, 500 * 2 ** (attempt - 1));
          await sleep(backoff);
          continue;
        }
        throw new Error(`OpenAI HTTP ${resp.status}: ${text.slice(0, 500)}`);
      }

      const j = JSON.parse(text);
      // Usage accounting (when present)
      if (j?.usage) {
        appendJsonl(usageLogPath, {
          ts: new Date().toISOString(),
          kind: 'openai_usage',
          runId,
          batchIndex,
          attempt,
          usage: j.usage,
          model: j.model,
        });
      }

      // Responses API shape varies; for JSON mode, the response often comes back in j.output[...].content[...].text
      let outText = j.output_text;
      if (!outText && Array.isArray(j.output)) {
        const msg = j.output.find((o) => o.type === 'message');
        const partText = msg?.content?.find((c) => c.type === 'output_text')?.text;
        if (partText) outText = partText;

        // Additional fallbacks seen in some models
        const anyText = msg?.content?.find((c) => typeof c.text === 'string')?.text;
        if (!outText && anyText) outText = anyText;
      }

      if (!outText && typeof j.text === 'string') outText = j.text;

      outText = clean(outText);
      if (!outText) {
        // Include minimal debug to help diagnose provider/model differences.
        const dbg = {
          model: j.model,
          status: j.status,
          outputTypes: Array.isArray(j.output) ? j.output.map((o) => o.type) : null,
          firstOutput: Array.isArray(j.output) ? j.output[0] : null,
        };
        throw new Error('OpenAI returned empty output text. Debug: ' + JSON.stringify(dbg).slice(0, 800));
      }

      // Strip code fences if any
      outText = outText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();

      let parsed;
      try {
        parsed = JSON.parse(outText);
      } catch (e) {
        throw new Error(`Failed to parse OpenAI JSON. First 300 chars: ${outText.slice(0, 300)}`);
      }
      const map = {};
      for (const r of parsed.items || []) {
        if (!r?.id) continue;
        map[r.id] = { headline: clean(r.headline), takeaway: clean(r.takeaway) };
      }

      // gentle jitter to avoid burstiness
      const jitter = Math.floor(minDelayMs + Math.random() * (maxDelayMs - minDelayMs));
      await sleep(jitter);

      return map;
    } catch (e) {
      if (attempt <= maxRetries) {
        const backoff = Math.min(10_000, 500 * 2 ** (attempt - 1));
        await sleep(backoff);
        continue;
      }
      throw e;
    }
  }
}
