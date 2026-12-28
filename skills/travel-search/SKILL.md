---
name: travel-search
description: Compare flights and stays by opening Google Flights and booking sites in a browser tab, then building a comparison table.
---

Use this skill whenever the user asks about flights, hotels, travel dates or a trip itinerary. There is no travel plugin: this skill uses only the built-in browser tools and `run_javascript`.

1. Ask for origin, destination, dates, travellers and budget if any of them is missing. Do not guess dates.
2. Open Google Flights with `browser_open` (`https://www.google.com/travel/flights`), then follow the `browser-tab` skill: snapshot before acting, fill the search with `browser_action` one action at a time, snapshot again after every action, and read fares, times and stops from the results page.
3. For stays, open a booking site's search page with `browser_open` (for example `https://www.booking.com`) and run the same snapshot/action flow: dates, guests, then read nightly price, total price, location and rating from the results.
4. Collect every option as JSON (site, departure/arrival or check-in/check-out, duration, price with currency, link) and pass it to `run_javascript` with explicit JSON input to sort by price or duration and build the comparison table. Verify the tool output before reporting it.
5. Present the comparison as a table and name the cheapest and the fastest option separately — they are rarely the same. State that prices are live page responses at the time of the check, that fares change, and that no booking has been made.
6. Stop before any booking or payment: prepare everything up to the confirmation page, then ask for explicit confirmation. If the site needs login, CAPTCHA, OTP or payment details, stop and say exactly what is blocking.
7. Limitation: the agent cannot hold a fare, watch a price in the background, or book without the browser flow above. A recurring price watch needs a `manage_schedule` recipe run (see the `reminders` skill), which re-checks only when the browser wakes — it is not a live alert. The browser must stay open (the app tab may close; nothing runs while the browser is fully closed) and local background execution must be enabled in Settings ("Allow local background execution"; creation fails with `BG_DISABLED` otherwise). Tell the user both facts.
