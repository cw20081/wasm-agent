---
name: places-map
description: Find places, compare nearby options and build Google Maps search and directions links without any API key.
---

Use this skill whenever the user asks where something is, for nearby restaurants/shops/attractions, or how to get somewhere. There is no places plugin and no Places API key: this skill builds Google Maps URLs and reads them in a browser tab.

1. Pin down what the user needs: place type or name, area or address, and constraints (open now, rating, price, distance). Ask instead of guessing the area.
2. Build the search link directly (no key needed, never put an API key in a URL): `https://www.google.com/maps/search/?api=1&query=<URL-encoded "type near area">`. For a named place use its name plus address. Open it with `browser_open` and read results with `browser_snapshot`, following the browser-tab skill: snapshot before acting, one action at a time.
3. Extract only what the page actually shows — name, rating and review count, address, opening hours, price level. If the snapshot is a consent or verification page, say so and give the user the link instead of inventing results.
4. Compare options with `run_javascript` when there are several: pass the extracted rows as JSON input, sort by rating or review count, and verify the output before presenting a table with name, rating, address and the Maps link for each.
5. Directions: build `https://www.google.com/maps/dir/?api=1&origin=<URL-encoded origin>&destination=<URL-encoded destination>&travelmode=transit` (travelmode: driving, walking, bicycling, transit). Give the link; live travel time comes from opening it, so quote times only from a snapshot you actually read, with the time of the check.
6. To remember a favourite place or the user's home/office area for later, offer `remember` with a short key — only with the user's agreement, and never store a precise home address unless the user explicitly asks.
7. Limitations: no live traffic, no real-time transit departures, and no booking from this skill (use the restaurant-booking skill for tables). Results are what Google Maps shows this browser session; ratings and hours change.
