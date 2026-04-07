import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

const CLIENT_ID = process.env.X_CLIENT_ID;
const CLIENT_SECRET = process.env.X_CLIENT_SECRET;
const REDIRECT_URI = process.env.X_REDIRECT_URI || 'http://127.0.0.1:8787/callback';

const TOKEN_PATH = path.join(process.cwd(), '.secrets', 'x_tokens.json');

function readTokensFile() {
  if (!fs.existsSync(TOKEN_PATH)) return null;
  return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
}

function writeTokensFile(payload) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(payload, null, 2));
}

async function refreshToken(refreshToken) {
  if (!CLIENT_ID) throw new Error('Missing X_CLIENT_ID');

  const body = new URLSearchParams();
  body.set('grant_type', 'refresh_token');
  body.set('refresh_token', refreshToken);
  body.set('client_id', CLIENT_ID);

  const resp = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`Refresh failed (${resp.status}): ${text}`);
  return JSON.parse(text);
}

export async function getAccessToken() {
  const file = readTokensFile();
  if (!file?.tokens) throw new Error('Missing tokens; run `npm run auth` first.');

  const t = file.tokens;
  const now = Math.floor(Date.now() / 1000);
  const obtainedAt = file.obtainedAt ? Math.floor(new Date(file.obtainedAt).getTime() / 1000) : null;
  const fetchedAt = Math.floor(new Date(file.fetchedAt).getTime() / 1000);
  const baseAt = obtainedAt ?? fetchedAt;

  const expiresIn = Number(t.expires_in ?? 0);
  const expiresAt = baseAt + expiresIn;

  // Refresh if within 60s of expiry.
  if (t.refresh_token && expiresIn && now > expiresAt - 60) {
    const newTokens = await refreshToken(t.refresh_token);
    writeTokensFile({ fetchedAt: new Date().toISOString(), obtainedAt: new Date().toISOString(), tokens: newTokens });
    return newTokens.access_token;
  }

  return t.access_token;
}

function appendJsonl(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {}
  try {
    fs.appendFileSync(filePath, JSON.stringify(obj) + '\n');
  } catch {}
}

export async function xFetchJson(url) {
  const runId = process.env.BOOKMARY_RUN_ID || null;
  const xLogPath = process.env.BOOKMARY_X_LOG || path.join(process.cwd(), 'out', 'x_api_log.jsonl');

  const token = await getAccessToken();
  const startedAt = Date.now();

  appendJsonl(xLogPath, {
    ts: new Date().toISOString(),
    kind: 'x_request',
    runId,
    url,
  });

  const resp = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });
  const text = await resp.text();
  const durationMs = Date.now() - startedAt;

  appendJsonl(xLogPath, {
    ts: new Date().toISOString(),
    kind: 'x_response',
    runId,
    url,
    httpStatus: resp.status,
    ok: resp.ok,
    durationMs,
    respChars: text.length,
  });

  if (!resp.ok) throw new Error(`X HTTP ${resp.status} for ${url}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}
