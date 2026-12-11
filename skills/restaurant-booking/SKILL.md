---
name: restaurant-booking
description: Find a restaurant and prepare a reservation in a browser tab, stopping for confirmation before booking.
---

Use this skill whenever the user asks to book a table at a restaurant.

1. Make sure the `restaurant_booking` plugin is installed (`wasm_ui_plugin__catalog`; install from `/workspace/examples/restaurant-booking/manifest.json` if it is missing). It needs a Google Places API key in its Launch Settings (`googlePlacesKey`, a Vault `!secret.google-places-key`); if the search reports a missing key, tell the user and stop.
2. Call the plugin tool `wasm_ui_restaurant_booking__js_search_restaurants` with the cuisine or restaurant name and the area. Present the candidates (name, address, rating, price level, open now) and let the user pick one.
3. Call `wasm_ui_restaurant_booking__js_booking_links` for the chosen restaurant, then open the booking link with `browser_open` using the configured browser companion, following the `browser-tab` skill: snapshot before acting, verify the page matches, one action at a time, snapshot again after every action.
4. Fill in date, time and party size on the booking site and proceed to the confirmation page. Do NOT submit the reservation.
5. Show the user the exact reservation details (restaurant, date, time, party size) and ask for explicit confirmation. Only submit after the user confirms. If the site needs login, CAPTCHA, OTP or payment details, stop and say exactly what is blocking.
