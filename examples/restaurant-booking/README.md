# Restaurant Booking plugin

A workspace Web UI plugin that finds restaurants and prepares booking
links. It never books anything by itself: the actual reservation runs in
a real browser tab through the `restaurant-booking` skill, and the agent
stops for explicit user confirmation before the final step.

## What it does

| Tool | What it returns |
|---|---|
| `js_search_restaurants` | Live Google Places results: name, address, rating, price level, open-now |
| `js_booking_links` | OpenTable search link + Google Maps link for a chosen restaurant |

## Install

1. Copy this folder into the agent workspace, e.g.
   `/workspace/examples/restaurant-booking/`.
2. Create a Vault secret named `google-places-key` holding a Google Places
   API key (Settings → Auth → Secrets). The manifest's
   `workspaceLaunchDefaults` already points at `!secret.google-places-key`;
   the host resolves it at mount time. Without the key,
   `js_search_restaurants` reports the missing key instead of failing
   silently.
3. Settings → Extensions → WASM Plugin → install
   `/workspace/examples/restaurant-booking/manifest.json`.
4. Load the `restaurant-booking` skill and ask for a restaurant.

## Booking flow

1. Agent calls `js_search_restaurants` and picks candidates with the user.
2. Agent calls `js_booking_links`, opens the link with `browser_open`
   (extension or userscript transport), and drives the site with
   `browser_snapshot` / `browser_action` following the `browser-tab` skill.
3. The agent prepares everything up to the confirmation page, then asks
   the user to confirm before submitting. No unattended payment or
   booking ever happens inside the plugin (its iframe also forbids
   payment: `payment 'none'`).
