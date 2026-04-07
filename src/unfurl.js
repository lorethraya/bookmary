import { URL } from 'node:url';

function clean(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

export function extractFirstUrlFromTweet({ text, entities }) {
  // Prefer API entities (expanded_url)
  const entUrl = entities?.urls?.[0]?.expanded_url || entities?.urls?.[0]?.url;
  if (entUrl) return entUrl;

  const t = String(text || '');
  const m = t.match(/https?:\/\/\S+/i);
  return m ? m[0].replace(/[\)\]\}>.,!?:;]+$/g, '') : null;
}

export function isLinkOnlyText(text) {
  const t = clean(text);
  if (!t) return true;
  // Remove URLs and see if anything meaningful remains
  const without = t.replace(/https?:\/\/\S+/gi, '').replace(/\s+/g, ' ').trim();
  return without.length < 12;
}

export async function unfurlTitle(url, { timeoutMs = 3500 } = {}) {
  if (!url) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol)) return null;

  const ac = new AbortController();
  const to = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetch(u.toString(), {
      redirect: 'follow',
      signal: ac.signal,
      headers: {
        // Keep it simple; many sites block empty UA.
        'User-Agent': 'Mozilla/5.0 (Bookmary; +https://github.com/comradzilla)'
      },
    });
    const html = await resp.text();
    const m = html.match(/<title[^>]*>([^<]{1,300})<\/title>/i);
    const title = m ? clean(m[1]) : null;
    return title && title.length ? title : null;
  } catch {
    return null;
  } finally {
    clearTimeout(to);
  }
}

export function domainLabel(url) {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '');
  } catch {
    return null;
  }
}
