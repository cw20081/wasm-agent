---
name: price-compare
description: Compare live prices for a product across merchants with the Price Compare plugin.
---

Use this skill whenever the user asks to compare prices, find the cheapest offer, or check what a product costs at different stores.

1. Make sure the `price_compare` plugin is installed (`wasm_ui_plugin__catalog`; install from `/workspace/examples/price-compare/manifest.json` if it is missing).
2. For books and media, call the plugin tool `wasm_ui_price_compare__js_compare` with the product title or ISBN. It queries Google Books and the iTunes Store live and returns every priced offer sorted cheapest-first, plus the cheapest offer.
3. For other merchants, check the plugin's Launch Settings for `customProviders`. Call `wasm_ui_price_compare__js_custom_search` with the provider id and the query. If the merchant the user wants is not configured, explain what is needed (base URL, GET or POST, API key as a Vault `!secret.<name>`) and offer to add it.
4. Present the comparison as a table: merchant, title, price with currency, link. Say which source each price came from and that prices are live API responses, not stored data. Never present a price without its currency and link.
5. Do not buy anything. If the user wants to buy, open the merchant link in the browser controller (see the `browser-tab` skill) and stop for explicit confirmation before any payment or order step.
