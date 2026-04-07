import 'dotenv/config';
import crypto from 'node:crypto';

const CONSUMER_KEY = process.env.X_OAUTH1_CONSUMER_KEY;
const CONSUMER_SECRET = process.env.X_OAUTH1_CONSUMER_SECRET;
const ACCESS_TOKEN = process.env.X_OAUTH1_ACCESS_TOKEN;
const ACCESS_TOKEN_SECRET = process.env.X_OAUTH1_ACCESS_TOKEN_SECRET;

if (!CONSUMER_KEY || !CONSUMER_SECRET || !ACCESS_TOKEN || !ACCESS_TOKEN_SECRET) {
  throw new Error(
    'Missing OAuth 1.0a env vars. Need X_OAUTH1_CONSUMER_KEY, X_OAUTH1_CONSUMER_SECRET, X_OAUTH1_ACCESS_TOKEN, X_OAUTH1_ACCESS_TOKEN_SECRET',
  );
}

function enc(s) {
  return encodeURIComponent(s)
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/'/g, '%27');
}

function nonce() {
  return crypto.randomBytes(16).toString('hex');
}

function hmacSha1Base64(key, msg) {
  return crypto.createHmac('sha1', key).update(msg).digest('base64');
}

function normalizeParams(params) {
  const pairs = [];
  for (const [k, v] of Object.entries(params)) {
    if (v == null) continue;
    pairs.push([enc(k), enc(String(v))]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join('&');
}

export function oauth1Header(method, url, queryParams = {}) {
  const u = new URL(url);
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;

  // include query params from URL + provided
  const allQuery = {};
  for (const [k, v] of u.searchParams.entries()) allQuery[k] = v;
  for (const [k, v] of Object.entries(queryParams)) allQuery[k] = v;

  const oauth = {
    oauth_consumer_key: CONSUMER_KEY,
    oauth_nonce: nonce(),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: ACCESS_TOKEN,
    oauth_version: '1.0',
  };

  const sigParams = { ...allQuery, ...oauth };
  const paramString = normalizeParams(sigParams);
  const baseString = [method.toUpperCase(), enc(baseUrl), enc(paramString)].join('&');
  const signingKey = `${enc(CONSUMER_SECRET)}&${enc(ACCESS_TOKEN_SECRET)}`;
  const signature = hmacSha1Base64(signingKey, baseString);

  const oauthHeaderParams = { ...oauth, oauth_signature: signature };
  const header =
    'OAuth ' +
    Object.entries(oauthHeaderParams)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${enc(k)}="${enc(String(v))}"`)
      .join(', ');

  return header;
}

export async function xFetchJsonOAuth1(url) {
  const auth = oauth1Header('GET', url);
  const resp = await fetch(url, { headers: { Authorization: auth } });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`X HTTP ${resp.status} for ${url}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}
