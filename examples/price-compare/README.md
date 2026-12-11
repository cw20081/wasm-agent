# Price Compare plugin

A workspace Web UI plugin that compares live prices for books and media
across two real storefronts that need no API key, and can query extra
merchants the user configures.

## What it does

| Tool | Source | Auth |
|---|---|---|
| `js_compare` | Google Books + iTunes Store (TW), merged and sorted cheapest-first | none |
| `js_search_books` | `https://www.googleapis.com/books/v1/volumes` (GET) | none |
| `js_search_itunes` | `https://itunes.apple.com/search` (GET) | none |
| `js_custom_search` | Any merchant from `customProviders` in Launch Settings | per provider |

`js_compare` returns `{query, comparedAt, results[], cheapest, errors[]}`.
Each result is `{source, title, authors[], price: {amount, currency} | null, url}`.
Prices are live API responses, never hard-coded. Offers without a price are
kept in the list and sorted last.

## Install

1. Copy this folder into the agent workspace, e.g. `/workspace/examples/price-compare/`.
2. Settings → Extensions → WASM Plugin → Manifest URL or `/workspace/` path →
   `/workspace/examples/price-compare/manifest.json` → Install.
3. Ask the agent to compare a title, or load the `price-compare` skill.

## Custom merchants (GET or POST)

In the plugin's Launch Settings, add entries to `customProviders`:

```json
{
  "customProviders": [
    {
      "id": "my-shop",
      "url": "https://shop.example.com/api/search?q={query}",
      "method": "GET",
      "headers": {"Authorization": "Bearer {apiKey}"},
      "apiKey": "!secret.my-shop-key"
    },
    {
      "id": "post-shop",
      "url": "https://shop.example.com/api/search",
      "method": "POST",
      "headers": {"Content-Type": "application/json"},
      "bodyTemplate": "{\"q\": \"{query}\"}",
      "apiKey": ""
    }
  ]
}
```

- `{query}` is URL-encoded, `{apiKey}` is replaced with the provider's
  `apiKey`. A `!secret.<name>` value is resolved from the Vault at mount
  time, so the key never lives in the manifest.
- The first connection to each merchant origin asks for permission once
  (GET and POST are granted separately). POST bodies are text, capped at
  1 MiB; only allowlisted headers are forwarded (`authorization`,
  `content-type`, `accept`, `x-api-key`, `x-goog-api-key`,
  `anthropic-version`). Redirects fail closed.
- This exercises the plugin POST broker (`app/src-web/plugin-network.js`):
  the same request works through the extension provider route or direct
  `fetch`, depending on what companion is available.
