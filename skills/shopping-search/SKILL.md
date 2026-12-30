---
name: shopping-search
description: Search for a product, compare merchant offers in a browser tab, and present a price table with links.
---

Use this skill whenever the user asks to find a product, compare where to buy it, or check a price. There is no shopping plugin: this skill uses only the built-in browser tools and `run_javascript`. For books and media, the `price-compare` skill has the no-key GET endpoints; use it instead.

1. Ask for the exact product name and model/variant if it matters (size, colour, storage). Do not substitute a different model.
2. Open a search page with `browser_open` — a general search or the merchant's own search page — and follow the `browser-tab` skill: snapshot before acting, one action at a time, snapshot again after every action. Read price, currency, shipping note, stock note and link from each merchant page.
3. Collect every offer as JSON and pass it to `run_javascript` with explicit JSON input to sort cheapest-first (including shipping when the page states it) and build the comparison table. Verify the tool output before reporting it.
4. Present the comparison as a table: merchant, title/variant, price with currency, shipping, link, plus the cheapest offer. Say which source each price came from and that prices are live page responses at the time of the check, not stored data. Never present a price without its currency and link.
5. Limitation — no direct HTTP/fetch tool: `browser_open` can only GET a page and read its DOM, so a crafted POST request, custom headers or an API key cannot be sent. A merchant search FORM on the page is different: fill it and submit it with `browser_action` (fill/submit, confirmation-gated) following the `browser-tab` skill, even when that form itself POSTs. Only merchants with neither a GET search page nor a usable search form cannot be queried this way; say so plainly instead of claiming the comparison covers them.
6. Do not buy anything. If the user wants to buy, open the merchant link in the browser controller and stop for explicit confirmation before any payment or order step.
