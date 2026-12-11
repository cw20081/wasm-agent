---
name: restaurant-booking
description: Find a restaurant and prepare a reservation in a browser tab, stopping for confirmation before booking.
---

Use this skill whenever the user asks to book a table at a restaurant. There is no restaurant-booking plugin: this skill uses only the built-in browser tools.

1. Ask for the restaurant name (or cuisine + area), date, time and party size. Do not guess the date or party size.
2. Search for the restaurant with `browser_open`, following the `browser-tab` skill: open a Google Maps search URL built from the name and address, or a general search for the restaurant. Snapshot before acting, verify the page matches, one action at a time, snapshot again after every action.
3. Build the booking links directly from the restaurant name and address (no API key is needed for these, and never put an API key in a `browser_open` URL):
   - OpenTable: `https://www.opentable.com/s/?query=<URL-encoded "name address">`
   - Google Maps: `https://www.google.com/maps/search/?api=1&query=<URL-encoded "name address">`
   Open the booking link with `browser_open` using the configured browser companion.
4. Fill in date, time and party size on the booking site and proceed to the confirmation page. Do NOT submit the reservation.
5. Show the user the exact reservation details (restaurant, date, time, party size) and ask for explicit confirmation. Only submit after the user confirms. If the site needs login, CAPTCHA, OTP or payment details, stop and say exactly what is blocking.
6. Limitation: availability, menus and reviews come from the live pages the browser can open. If a restaurant only takes bookings by phone or through an app the browser cannot operate, say so and stop at the information found.
