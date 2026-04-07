import 'dotenv/config';
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import open from 'open';

const CLIENT_ID = process.env.X_CLIENT_ID;
const CLIENT_SECRET = process.env.X_CLIENT_SECRET; // may be present, but not required for Native/Public PKCE clients
const REDIRECT_URI = process.env.X_REDIRECT_URI || 'http://127.0.0.1:8787/callback';

if (!CLIENT_ID) {
  console.error('Missing X_CLIENT_ID in .env');
  process.exit(1);
}

const TOKEN_PATH = path.join(process.cwd(), '.secrets', 'x_tokens.json');
fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });

function b64url(buf) {
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function pkceVerifier() {
  return b64url(randomBytes(32));
}

function pkceChallenge(verifier) {
  return b64url(createHash('sha256').update(verifier).digest());
}

function parseRedirectUri(uri) {
  const u = new URL(uri);
  return {
    hostname: u.hostname,
    port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
    pathname: u.pathname,
    protocol: u.protocol,
  };
}

async function exchangeCode({ code, codeVerifier }) {
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', code);
  body.set('redirect_uri', REDIRECT_URI);
  // Native/Public client: authenticate with PKCE + client_id in body (no Basic auth header).
  body.set('client_id', CLIENT_ID);
  body.set('code_verifier', codeVerifier);

  const resp = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`Token exchange failed (${resp.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function main() {
  const state = b64url(randomBytes(16));
  const codeVerifier = pkceVerifier();
  const codeChallenge = pkceChallenge(codeVerifier);

  const scopes = [
    'bookmark.read',
    'tweet.read',
    'users.read',
    'offline.access',
  ];

  const authUrl = new URL('https://x.com/i/oauth2/authorize');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', CLIENT_ID);
  authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
  authUrl.searchParams.set('scope', scopes.join(' '));
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const { hostname, port, pathname } = parseRedirectUri(REDIRECT_URI);

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${hostname}:${port}`);
      if (reqUrl.pathname !== pathname) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const returnedState = reqUrl.searchParams.get('state');
      const code = reqUrl.searchParams.get('code');
      const error = reqUrl.searchParams.get('error');

      if (error) {
        res.writeHead(400);
        res.end(`OAuth error: ${error}`);
        return;
      }

      if (!code || returnedState !== state) {
        res.writeHead(400);
        res.end('Missing code or invalid state');
        return;
      }

      const tokens = await exchangeCode({ code, codeVerifier });
      const nowIso = new Date().toISOString();
      fs.writeFileSync(TOKEN_PATH, JSON.stringify({
        fetchedAt: nowIso,
        obtainedAt: nowIso,
        tokens,
      }, null, 2));

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK — tokens saved. You can close this tab.');

      console.log(`Saved tokens to ${TOKEN_PATH}`);
      server.close();
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Error: ${(e && e.message) || e}`);
      console.error(e);
      server.close();
    }
  });

  server.listen(port, hostname, async () => {
    console.log(`Listening for OAuth callback at ${REDIRECT_URI}`);
    console.log('Opening browser for X OAuth consent…');
    await open(authUrl.toString());
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
