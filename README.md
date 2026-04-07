# Bookmary

Daily X (Twitter) bookmarks → a clean summary you can post/share.

## What it does
- Fetches your recent bookmarks (requires **user context**)
- Unfurls links (title/description + preview image when available)
- Produces a short list: **headline + 1-sentence takeaway + link**

## Quickstart

```bash
cd bookmary
npm i

cp .env.example .env
# fill in X + OpenAI creds

npm run auth
npm run run -- --yesterday --limit 50
```

## CLI

```bash
npm run auth
npm run run -- --since-last --limit 200 --telegram
npm run run -- --yesterday --limit 200
```

## Config
All config is via environment variables.

- `.env` is gitignored.
- `.secrets/` is gitignored.

## Safety / ToS
- Bring your own X credentials and use the official API.
- Don’t commit tokens. Rotate tokens if you ever accidentally do.

## License
MIT
