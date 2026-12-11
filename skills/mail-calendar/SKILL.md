---
name: mail-calendar
description: Work with Gmail and Google Calendar through their web pages in a browser tab; there is no direct mail or calendar connector.
---

Use this skill whenever the user asks about email or calendar events. Be explicit up front: the agent has NO direct Gmail or Google Calendar connector. Everything below happens by operating the web pages in a browser tab, as the signed-in user.

1. Open the web app with `browser_open` (`https://mail.google.com` for Gmail, `https://calendar.google.com` for Google Calendar) using the configured browser companion, then follow the `browser-tab` skill: snapshot before acting, verify the page matches, one action at a time, snapshot again after every action.
2. For email: read, search and draft in the Gmail page. To send, prepare the draft and the exact recipients/subject/body, then stop for explicit confirmation before sending. Never send mail the user has not approved word for word.
3. For calendar: read events and free/busy times from the Calendar page, and prepare a new event (title, time with timezone, guests) up to the confirmation step. Stop for explicit confirmation before creating, changing or cancelling any event.
4. Stop immediately and say exactly what is blocking if the page asks for login, a password, 2FA/OTP, CAPTCHA, or account recovery. Never ask the user to paste a password or OTP into the chat, and never type credentials the user has not supplied through the browser's own login flow.
5. Limitations — say these when they matter:
   - No background mail: the agent cannot receive mail, get push notifications, or watch an inbox while the browser is closed or the tab is gone.
   - No offline access: if the user is not signed in in the browser, there is nothing to read.
   - No attachments handling beyond what the web page itself can open or download; downloaded files land in the browser's download flow, not in the workspace, unless the user saves them there.
   - Search is the web page's own search, not a semantic search over the mailbox.
