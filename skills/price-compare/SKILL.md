---
name: price-compare
description: Compare live prices for a product across merchants using only browser tabs and deterministic JavaScript, no plugin.
---

Use this skill whenever the user asks to compare prices, find the cheapest offer, or check what a product costs at different stores. There is no price-compare plugin: this skill uses only the built-in browser tools and `run_javascript`.

1. Ask the user for the exact product name (and ISBN for books, model number for electronics) if it is ambiguous. Do not guess a different product.
2. For books and media, use `browser_open` to open the no-key GET endpoint directly, then `browser_snapshot` to read the JSON text:
   - Google Books: `https://www.googleapis.com/books/v1/volumes?q=<URL-encoded title or ISBN>` (price appears under `saleInfo.listPrice` when the book is for sale; many books have no list price — say so, do not invent one).
   - iTunes Store: `https://itunes.apple.com/search?term=<URL-encoded title>&media=music` (or `media=audiobook`, `media=movie`; price is `collectionPrice` / `trackPrice` with `currency`).
   Do NOT put any API key in a `browser_open` URL.
3. For other merchants, open the merchant's own search page with `browser_open` following the `browser-tab` skill (snapshot before acting, one action at a time, snapshot again after every action) and read the price, currency and link from the page. Never present a price without its currency and link, and say which source each price came from.
4. Collect every offer as JSON and pass it to `run_javascript` with explicit JSON input to sort cheapest-first, convert currencies only when the user supplies a rate (never invent an exchange rate), and build the comparison table. Verify the tool output before reporting it.
5. Present the comparison as a table: merchant, title, price with currency, link, plus the cheapest offer. State that prices are live page/API responses at the time of the check, not stored data.
6. Limitation — no direct HTTP/fetch tool: `browser_open` can only GET a page and read its DOM, so a crafted POST request, custom headers or an API key cannot be sent. A merchant search FORM on the page is different: fill it and submit it with `browser_action` (fill/submit, confirmation-gated) following the `browser-tab` skill, even when that form itself POSTs. Only merchants with neither a GET search page nor a usable search form cannot be queried this way. Say this plainly when a merchant cannot be reached either way, and do not claim the comparison covers it.
7. Do not buy anything. If the user wants to buy, open the merchant link in the browser controller and stop for explicit confirmation before any payment or order step.
