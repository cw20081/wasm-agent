// Cross-site transport using only userscript APIs. GM storage holds public keys
// and authenticated ciphertext; each document derives a new key in memory.
function createUserscriptBrowser(isApp, isTarget) {
  const gm = gmApi;
  const manager = typeof GM_info === 'object' ? GM_info : gm?.info;
  const get = typeof gm?.getValue === 'function' ? gm.getValue.bind(gm) : (typeof GM_getValue === 'function' ? GM_getValue : null);
  const set = typeof gm?.setValue === 'function' ? gm.setValue.bind(gm) : (typeof GM_setValue === 'function' ? GM_setValue : null);
  const del = typeof gm?.deleteValue === 'function' ? gm.deleteValue.bind(gm) : (typeof GM_deleteValue === 'function' ? GM_deleteValue : null);
  const openTab = typeof gm?.openInTab === 'function' ? gm.openInTab.bind(gm) : (typeof GM_openInTab === 'function' ? GM_openInTab : null);
  const getTab = typeof GM_getTab === 'function' && typeof GM_saveTab === 'function'
    ? () => new Promise(resolve => GM_getTab(resolve))
    : (gm?.getTab && gm?.saveTab ? gm.getTab.bind(gm) : null);
  const saveTab = typeof GM_getTab === 'function' && typeof GM_saveTab === 'function'
    ? tab => GM_saveTab(tab) : gm?.saveTab?.bind(gm);
  const safariUserscripts = safariManager;
  const openSafariTab = safariUserscripts && typeof gm?.openInTab === 'function'
    ? gm.openInTab.bind(gm) : null;
  const unavailable = reason => ({version:1, available:false, actions:[], reason});
  // Diagnostics are console-only; never insert a status banner into target pages.
  const status = text => {
    if (verbose && !isApp) console.info('[browser-controller] ' + text);
  };
  // The app cannot close a window whose opener it severed (Chromium refuses and logs a navigation
  // warning); a paired target closes itself on "end", an unpaired one is left for the user to close.
  const closeHandle = async t => { if (!t.popup) { try { if (safariUserscripts && Number.isInteger(t.handle?.id ?? t.handle?.tabId ?? t.handle) && gm?.closeTab) await gm.closeTab(t.handle?.id ?? t.handle?.tabId ?? t.handle); else await t.handle?.close?.(); } catch { /* Manager may not allow closing it. */ } } };
  if (!get || !set || !del || !globalThis.crypto?.subtle) {
    return async ({op}) => {
      const reason = 'USERSCRIPT_NEEDS_GM_STORAGE_AND_WEB_CRYPTO';
      if (op === 'capabilities') return unavailable(reason);
      throw Error(reason);
    };
  }

  const marker = '__wasm_agent_tab_v2';
  let startupHash = initialBrowserHash;
  const encoder = new TextEncoder(), decoder = new TextDecoder();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
  const prefix = id => 'wasm-agent-browser-v2:' + id + ':';
  const index = id => parseInt(id.slice(0, 8), 16);
  const validId = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
  const ttl = 15 * 60 * 1000;
  const curve = {name:'ECDH', namedCurve:'P-256'};
  const pairKeys = () => crypto.subtle.generateKey(curve, false, ['deriveKey']);
  const publicKey = keys => crypto.subtle.exportKey('jwk', keys.publicKey);
  const toBase64 = data => {
    let binary = '';
    for (const byte of new Uint8Array(data)) binary += String.fromCharCode(byte);
    return btoa(binary);
  };
  const fromBase64 = data => Uint8Array.from(atob(data), c => c.charCodeAt(0));
  async function wire(keys, remote, base) {
    const publicPart = await crypto.subtle.importKey('jwk', remote, curve, false, []);
    const key = await crypto.subtle.deriveKey({name:'ECDH',public:publicPart}, keys.privateKey,
      {name:'AES-GCM',length:256}, false, ['encrypt','decrypt']);
    const slot = dir => base + dir;
    const cipher = (dir, iv) => ({name:'AES-GCM',iv,additionalData:encoder.encode(slot(dir))});
    return {
      async send(dir, value) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const data = await crypto.subtle.encrypt(cipher(dir, iv), key, encoder.encode(JSON.stringify(value)));
        await set(slot(dir), toBase64(iv) + toBase64(data));
      },
      async read(dir) {
        const raw = await get(slot(dir), '');
        if (typeof raw !== 'string' || raw.length < 40 || raw.length > 240000) return null;
        try {
          const value = await crypto.subtle.decrypt(cipher(dir, fromBase64(raw.slice(0, 16))), key, fromBase64(raw.slice(16)));
          return JSON.parse(decoder.decode(value));
        } catch { return null; }
      },
      clear: () => Promise.all(['in','out'].map(dir => del(slot(dir)))),
    };
  }

  function validateUrl(url) {
    if (!isTarget(url)) throw Error('USERSCRIPT_TARGET_ORIGIN_NOT_ALLOWED');
  }
  function routedUrl(url, id, ticket) {
    const reserved = new RegExp('(?:^#|&)' + marker + '=');
    if (reserved.test(url.hash)) throw Error('INVALID_BROWSER_URL');
    const routed = new URL(url.href);
    routed.hash = (routed.hash ? routed.hash.slice(1) + '&' : '') + marker + '=' + id + '.' + ticket;
    return routed.href;
  }
  // Safari wakes the manager's event page lazily. A document must not announce
  // itself before its tab identity is saved or the next origin loses the claim.
  // Leave time for the ticket and the encrypted handshake inside contact's deadline.
  async function tabOperation(operation) {
    let timeout;
    try {
      return await Promise.race([operation,new Promise((_,reject)=>{
        timeout=setTimeout(()=>reject(Error('TAB_STORAGE_TIMEOUT')),safariUserscripts ? 8000 : 2000);
      })]);
    } finally { clearTimeout(timeout); }
  }

  async function claimTab() {
    const url = new URL(location.href);
    // Not anchored to the end of the fragment: injection is asynchronous on
    // some managers (Userscripts fetches the script from its native layer
    // after document-start), so page code may already have appended its own
    // hash parameters after the marker by the time this runs.
    const markerPattern = new RegExp('(?:^#|&)' + marker + '=([a-f0-9]{32})[.]([a-f0-9]{32})(?=&|$)');
    const currentMatch = url.hash.match(markerPattern);
    const match = currentMatch ?? startupHash.match(markerPattern);
    startupHash = '';
    let tab;
    if (match) {
      const [,id,locator] = match;
      const key = prefix(id) + 'ticket';
      let ticket = await get(key);
      for (let attempt = 0; !ticket && attempt < 8; attempt++) { await sleep(250); ticket = await get(key); }
      // A same-site redirect can change the host before document-start (for example,
      // google.com -> www.google.com). Preserve the single-use secret and prohibit
      // HTTPS downgrades, arbitrary sibling domains and changes to the port.
      let redirectedWithinHost = false;
      let why = ticket ? 'unknown' : 'ticket_not_found_in_gm_storage';
      try {
        const expected = new URL(ticket.origin);
        const bare = host => host.replace(/^www\./, '');
        if (bare(url.hostname) === bare(expected.hostname)) {
          redirectedWithinHost = url.protocol === expected.protocol && url.port === expected.port;
          if (!redirectedWithinHost) why = 'scheme_or_port_changed';
        } else if (!allowCrossHostRedirects) {
          why = 'host_changed:' + expected.hostname + '->' + url.hostname + ' (allowCrossHostRedirects is off)';
        } else if (expected.protocol !== 'https:' || url.protocol !== 'https:') {
          why = 'https_downgrade';
        } else if (!isTarget(url)) {
          why = 'redirect_to_disallowed_site:' + url.hostname;
        } else {
          redirectedWithinHost = true;
        }
      } catch { /* Invalid or absent ticket. */ }
      if (ticket && ticket.id !== locator) { redirectedWithinHost = false; why = 'ticket_mismatch'; }
      else if (ticket && !(ticket.expiry > Date.now())) { redirectedWithinHost = false; why = 'ticket_expired'; }
      if (ticket?.id === locator && redirectedWithinHost && ticket.expiry > Date.now()) {
        await del(key);
        // If the site already replaced the fragment, leave its new URL alone.
        if (currentMatch && location.href === url.href) {
          const rest = url.hash.slice(match.index + match[0].length).replace(/^&/, '');
          const before = url.hash.slice(0, match.index).replace(/&$/, '');
          url.hash = before && rest ? before + '&' + rest : (before || (rest ? '#' + rest : ''));
          try { history.replaceState(history.state, '', url.href); } catch { /* keep tab */ }
        }
        tab = id;
        status('ticket accepted');
      } else {
        status('ticket REJECTED: ' + why);
        // No identifiers, tickets, DOM content or URLs are logged.
        console.warn(debug ? '[browser-controller] target pairing ticket rejected: ' + why
          : '[browser-controller] target pairing ticket unavailable, expired, or redirect not allowed');
      }
    }
    // Manager tab storage follows the physical tab even on an unmarked
    // navigation (a click whose destination the driver cannot see, a form
    // submit, or page JS calling location.assign). This is the only claim
    // path that survives a cross-origin unmarked navigation: sessionStorage
    // below is per-origin. Userscripts (Safari) resolves GM.getTab() with
    // null until something is saved, so the record must be created here on
    // the first claimed document; only saving when a record already exists
    // (pre-1.5.0) meant saveTab was never called on Safari and every
    // unmarked cross-origin navigation lost the pairing.
    if (getTab && saveTab) {
      try {
        const record = await tabOperation(getTab());
        const claimed = tab ?? (validId(record?.[marker]) ? record[marker] : undefined);
        if (claimed) {
          const base = record && typeof record === 'object' ? record : {};
          if (base[marker] !== claimed) await tabOperation(saveTab({...base, [marker]:claimed}));
          tab = claimed;
        }
      } catch { /* Use the portable tab-scoped storage below. */ }
    }
    try {
      if (tab) sessionStorage.setItem(marker, tab);
      const stored = sessionStorage.getItem(marker);
      return tab ?? (validId(stored) ? stored : undefined);
    } catch { return tab; }
  }

  async function prepareNavigation(url, id) {
    const ticket = random();
    await set(prefix(id) + 'ticket', {id:ticket, origin:url.origin, expiry:Date.now()+(safariUserscripts ? 120000 : 60000)});
    return routedUrl(url, id, ticket);
  }

  async function runTarget(id, signal, frame) {
    if (!validId(id)) return;
    validateUrl(new URL(location.href));
    const base = prefix(id);
    const registration = await get(base + 'registration');
    if (!registration || registration.expiry <= Date.now() || signal.aborted) {
      if (debug && !signal.aborted) console.warn('[browser-controller] target read its ticket but the registration is missing or expired');
      status('registration missing or expired');
      return;
    }
    const doc = random(), keys = await pairKeys();
    const channel = await wire(keys, registration.publicKey, base + doc + ':');
    const key = await publicKey(keys);
    if (signal.aborted) return;
    let resnapshotAfter = 0, navigation;
    const page = globalThis.createWasmAgentBrowserPage({
      crossOrigin:true, validateNavigation:validateUrl, describeNavigation:true, blockPopups:true, riskPolicy:{enabled:browserRiskEnabled},
      handoff: url => {
        if (navigation?.destination !== url.href) throw Error('TARGET_URL_CHANGED');
        if (navigation.routed) resnapshotAfter = Date.now() + 900;
        return navigation.routed;
      },
    });
    const sameDocument = url => {
      const current = new URL(location.href);
      return url.origin === current.origin && url.pathname === current.pathname && url.search === current.search;
    };
    let last, owner;
    if (signal.aborted) return;
    await set(base + 'hello', {doc, origin:location.origin, publicKey:key});
    status('hello sent, waiting for the app');
    // Mark as soon as the authenticated target is connected, not only after snapshot.
    if (registration.owner) {
      owner = registration.owner;
      const mark = () => { if (!signal.aborted) frame.mark(owner); };
      if (document.documentElement) mark();
      else document.addEventListener('DOMContentLoaded', mark, {once:true});
    }
    while (!signal.aborted) {
      const active = await get(base + 'registration');
      if (!(active?.expiry > Date.now())) break;
      const msg = await channel.read('in');
      if (!signal.aborted && msg?.deadline > Date.now() && validId(msg.id) && msg.id !== last &&
          (msg.op !== 'snapshot' || (document.readyState !== 'loading' && Date.now() >= resnapshotAfter))) {
        last = msg.id;
        let reply, navigateTo;
        try {
          if (msg.op === 'navigate') {
            const url = new URL(msg.request.url);
            validateUrl(url);
            owner = msg.turn;
            frame.mark(owner);
            const isSameDocument = sameDocument(url);
            navigateTo = isSameDocument ? url.href : await prepareNavigation(url, id);
            reply = {value:{version:1, tab_id:index(id), url:url.origin + url.pathname, waitForDocument:!isSameDocument}};
          } else if (msg.op === 'end' && owner !== msg.turn) {
            reply = {value:null};
          } else {
            if (['inspect','action'].includes(msg.op) && owner !== msg.turn) throw Error('STALE_SNAPSHOT');
            navigation = undefined;
            if (msg.op === 'action') {
              const {risk, destination} = page(index(id), 'inspect', msg.request);
              if (risk !== null && risk !== msg.request?.approved_risk) throw Error('BROWSER_CONFIRMATION_REQUIRED');
              if (destination) {
                const url = new URL(destination);
                navigation = {destination, routed:sameDocument(url) ? undefined : await prepareNavigation(url, id)};
              }
              if (signal.aborted || Date.now() >= msg.deadline ||
                  (await channel.read('in'))?.id !== msg.id) throw Error('BROWSER_CANCELLED');
            }
            const value = page(index(id), msg.op, msg.request);
            // A click/submit/back may navigate without a known destination
            // (page JS, form submit, history). Hold snapshots briefly so
            // the app does not read this document again before it unloads;
            // if navigation happens, the new document answers instead
            // (its resnapshotAfter starts at 0 and the app re-sends there).
            if (msg.op === 'action' &&
                ['click','submit','navigate','back'].includes(msg.request?.request?.action?.type))
              resnapshotAfter = Math.max(resnapshotAfter, Date.now() + 900);
            if (msg.op === 'snapshot' || msg.op === 'action') { owner = msg.turn; frame.mark(owner); }
            if (msg.op === 'end') { owner = undefined; frame.clear(); }
            reply = {value:msg.op === 'inspect' ? {risk:value.risk, destination:value.destination ?? null} : value};
          }
        } catch (error) { reply = {error:error.message}; }
        await channel.send('out', {id:msg.id, ...reply});
        status('paired (' + msg.op + ')');
        if (navigateTo) { setTimeout(() => { if (!signal.aborted && owner === msg.turn) location.assign(navigateTo); }, 300); }
        if (msg.op === 'end' && owner === undefined && !reply.error) {
          // The popup may be separated by COOP, so close from its own document.
          setTimeout(() => window.close(), 300);
        }
      }
      await sleep(275);
    }
  }

  if (!isApp) {
    let controller, hidden = false;
    const frame = globalThis.createWasmAgentBrowserFrame();
    function startTarget() {
      // One live target loop per document. A pageshow restart is only for a
      // BFCache restore after pagehide aborted the loop; restarting a live
      // loop races two hello writers and the app then sees the snapshot's
      // document replaced under it (STALE_SNAPSHOT on the next action).
      if (controller && !hidden) return;
      hidden = false;
      const hasMarker = new RegExp('(?:^#|&)' + marker + '=').test(location.hash);
      if (verbose) console.info('[browser-controller] userscript active on ' + location.hostname +
        ' (manager=' + (manager?.scriptHandler ?? 'unknown') + ', marker=' + (hasMarker ? 'present' : 'absent') + ')');
      status('script active on ' + location.hostname + ', marker=' + (hasMarker ? 'present' : 'ABSENT (hash dropped)'));
      controller?.abort();
      controller = new AbortController();
      const {signal} = controller;
      void claimTab().then(id => runTarget(id, signal, frame)).finally(() => { if (!signal.aborted) frame.clear(); }).catch(() => { status('target initialization failed'); console.warn('[browser-controller] target initialization failed'); });
    }
    window.addEventListener('pagehide', () => { hidden = true; controller?.abort(); frame.clear(); });
    window.addEventListener('pageshow', event => { if (event.persisted) startTarget(); });
    startTarget();
    return;
  }

  const sessions = new Map();
  let epoch = 0;
  const remove = async target => {
    clearTimeout(target.timer);
    const base = prefix(target.id);
    await Promise.all(['registration','hello','ticket'].map(key => del(base + key)));
  };
  const dispose = async target => {
    await Promise.all([closeHandle(target), remove(target).catch(() => {})]);
  };
  function disconnect() {
    epoch++;
    for (const target of sessions.values()) void dispose(target);
    sessions.clear();
  }
  window.addEventListener('pagehide', disconnect);
  window.addEventListener('wasm-agent-browser-lock-v1', disconnect);

  async function refresh(target, session) {
    const activeEpoch = epoch;
    const expires = Date.now() + ttl;
    await set(prefix(target.id) + 'registration', {publicKey:target.publicKey, expiry:expires, owner:target.owner});
    if (epoch !== activeEpoch || sessions.get(session) !== target) {
      await remove(target);
      throw Error('BROWSER_CANCELLED');
    }
    target.expiry = expires;
    clearTimeout(target.timer);
    target.timer = setTimeout(() => {
      if (sessions.get(session) === target) sessions.delete(session);
      void dispose(target);
    }, ttl);
  }

  async function contact(target, op, request, turn, isClosed) {
    const deadline = Date.now() + (op === 'end' ? 1500 : (safariUserscripts ? 20000 : 8000));
    const base = prefix(target.id), id = random();
    let sentDoc, channel, navigatedAt = 0;
    try {
      while (!isClosed() && Date.now() < deadline) {
        const peer = await get(base + 'hello');
        if (sentDoc && validId(peer?.doc) && peer.doc !== sentDoc &&
            !['snapshot','capabilities'].includes(op)) {
          // The action navigated the target before its reply was polled.
          // Give the old document's reply a grace period instead of
          // misreporting the snapshot as stale.
          navigatedAt ||= Date.now();
          const result = await channel?.read('out');
          if (!isClosed() && result?.id === id) {
            if (result.error) throw Error(result.error);
            return result.value;
          }
          if (Date.now() - navigatedAt > 3000) throw Error('TARGET_NAVIGATED');
          await sleep(175);
          continue;
        }
        if (validId(peer?.doc) && isTarget(new URL(peer.origin)) && peer.doc !== sentDoc) {
          if (['inspect','action'].includes(op) &&
              (peer.doc !== target.snapshot || peer.origin !== request?.request?.binding?.origin ||
               request.request.binding.tab_id !== index(target.id))) throw Error('STALE_SNAPSHOT');
          await channel?.clear();
          channel = await wire(target.keys, peer.publicKey, base + peer.doc + ':');
          if (isClosed()) break;
          sentDoc = peer.doc;
          await channel.send('in', {id, deadline, op, request, turn});
        }
        const result = await channel?.read('out');
        if (!isClosed() && result?.id === id) {
          if (result.error) throw Error(result.error);
          if (op === 'snapshot') {
            if ((await get(base + 'hello'))?.doc !== sentDoc) continue;
            target.snapshot = sentDoc;
          }
          return result.value;
        }
        await sleep(175);
      }
      if (!isClosed() && debug) {
        const unclaimed = (await get(base + 'ticket')) != null;
        console.warn('[browser-controller] pairing timeout: ' + (unclaimed
          ? 'the target never consumed its ticket (script not running in the popup, GM storage not shared across sites, or the page redirected to another host: see the popup console)'
          : 'the ticket was consumed but the target never answered'));
      }
      throw Error(isClosed() ? 'BROWSER_CANCELLED' : 'USERSCRIPT_TARGET_TIMEOUT');
    } finally {
      await channel?.clear().catch(() => {});
    }
  }

  return async ({op, request, turn, session, window_options}, isClosed, step) => {
    if (!validId(turn) || typeof session !== 'string' || !session || session.length > 128)
      throw Error('INVALID_BROWSER_REQUEST');
    const existing = sessions.get(session);
    if (op === 'open' || op === 'inspect_open') {
      if (typeof request?.url !== 'string' || request.url.length > 4096) throw Error('INVALID_BROWSER_URL');
      const url = new URL(request.url);
      validateUrl(url);
      const risk = globalThis.wasmAgentBrowserNavigationRisk(url, {enabled:browserRiskEnabled});
      if (op === 'inspect_open') return {risk};
      if (risk !== null && risk !== request.approved_risk) throw Error('BROWSER_CONFIRMATION_REQUIRED');
      if (window_options?.private === true && /adguard/i.test(manager?.scriptHandler || '')) throw Error('USERSCRIPT_PRIVATE_UNSUPPORTED_ADGUARD');
      if (window_options?.private === true && safariUserscripts) throw Error('USERSCRIPT_PRIVATE_WINDOW_UNAVAILABLE');
      if (window_options?.private === true && !openTab) throw Error('USERSCRIPT_PRIVATE_WINDOW_UNAVAILABLE');
      if (existing?.busy) throw Error('BROWSER_BUSY');
      if (existing) {
        if (!!existing.private !== !!window_options?.private) throw Error('USERSCRIPT_WINDOW_OPTIONS_CHANGE_REQUIRES_CLOSE');
        existing.busy = true;
        try {
          existing.owner = turn;
          await refresh(existing, session);
          // A slow userscript manager or page may finish starting after the first
          // request timed out. Retry the existing window's handshake before
          // navigating; never open another window merely because it was slow.
          if (!existing.paired) {
            try {
              await contact(existing, 'capabilities', null, turn, () => isClosed() || sessions.get(session) !== existing);
              existing.paired = true;step?.('browser-target-ready');
            } catch (error) {
              if (error.message === 'USERSCRIPT_TARGET_TIMEOUT') {step?.('browser-target-timeout');throw Error('USERSCRIPT_TARGET_NOT_PAIRED_REUSE_BLOCKED');}
              throw error;
            }
          }
          const previousDoc = (await get(prefix(existing.id) + 'hello'))?.doc;
          const result = await contact(existing, 'navigate', {url:url.href}, turn, () => isClosed() || sessions.get(session) !== existing);
          if (result.waitForDocument) {
            const deadline = Date.now() + (safariUserscripts ? 20000 : 8000);
            let ready = false;
            while (Date.now() < deadline) {
              const peer = await get(prefix(existing.id) + 'hello');
              if (isClosed() || sessions.get(session) !== existing) throw Error('BROWSER_CANCELLED');
              if (validId(peer?.doc) && peer.doc !== previousDoc) {
                ready = true;
                break;
              }
              await sleep(175);
            }
            if (!ready) throw Error('USERSCRIPT_TARGET_TIMEOUT');
          }
          delete result.waitForDocument;
          return result;
        } finally { existing.busy = false; }
      }
      const openedAt = epoch, keys = await pairKeys();
      const target = {id:random(), keys, publicKey:await publicKey(keys), busy:true, owner:turn, private:!!window_options?.private};
      if (isClosed() || openedAt !== epoch) throw Error('BROWSER_CANCELLED');
      if (sessions.get(session) !== existing || existing?.busy) throw Error('BROWSER_BUSY');
      sessions.set(session, target);
      try {
        await refresh(target, session);
        const href = await prepareNavigation(url, target.id);
        if (isClosed() || openedAt !== epoch) throw Error('BROWSER_CANCELLED');
        if (window_options?.private === true) {
          // Manager-specific capability: some implementations ignore incognito.
          target.handle = await openTab(href, {active:!!window_options?.foreground, incognito:true, setParent:true});
        } else if (openSafariTab) {
          // Userscripts takes a boolean. Its native tab API avoids moving
          // the app into the background when background mode is requested.
          target.handle = await openSafariTab(href, window_options?.foreground !== true);
        } else if (useManagerTabInBackground && !safariUserscripts && openTab && !window_options?.foreground) {
          target.handle = await openTab(href, {active:false, insert:true, setParent:true});
        } else {
          // Open straight at the final URL: the browser itself performs the navigation. The previous
          // "open about:blank, set opener = null, then navigate it from here" sequence is rejected by
          // Chromium ("Unsafe attempt to initiate navigation for frame with origin 'null'"), which left a
          // blank window that never paired. The opener is severed right after, while the new window is
          // still its same-origin initial document. Unlike noopener, the handle still tells us when the
          // browser blocked the popup (agent-triggered opens have no user gesture).
          const popup = window.open(href, '_blank', 'popup,width=900,height=720');
          if (!popup) throw Error('USERSCRIPT_POPUP_BLOCKED');
          try { popup.opener = null; } catch { /* already isolated by COOP */ }
          if (debug) console.info('[browser-controller] target window opened, waiting for pairing');
          target.handle = popup;
          target.popup = true;
          // Safari: match the tested V5 window.open path without an extra focus request.
          if (!safariUserscripts && !window_options?.foreground) { try { window.focus(); } catch {} }
        }
        if (isClosed() || openedAt !== epoch) throw Error('BROWSER_CANCELLED');
        step?.('browser-target-opened');
        await contact(target, 'capabilities', null, turn, () => isClosed() || sessions.get(session) !== target);
        target.paired = true;step?.('browser-target-ready');
        if (existing) void remove(existing).catch(() => {});
        return {version:1, tab_id:index(target.id), url:url.origin + url.pathname};
      } catch (error) {
        // Keep the one window registered until turn cleanup after a pairing timeout.
        // Otherwise an agent retry can repeatedly create orphan windows, especially
        // when COOP has severed the browser's handle to the original popup.
        if (error.message === 'USERSCRIPT_TARGET_TIMEOUT' && target.handle != null) {
          step?.('browser-target-timeout');throw Error('USERSCRIPT_TARGET_PAIRING_TIMEOUT');
        }
        if (sessions.get(session) === target) sessions.delete(session);
        await dispose(target);
        throw error;
      } finally {
        target.busy = false;
      }
    }
    if (!existing || existing.expiry <= Date.now()) {
      if (op === 'capabilities') return {version:1, available:true, actions:['open'], reason:null};
      if (op === 'end') return null;
      throw Error('USERSCRIPT_OPEN_TAB_FIRST');
    }
    if (op === 'end') {
      if (existing.owner !== turn) return null;
      if (!existing.paired) {
        sessions.delete(session);
        await dispose(existing);
        return null;
      }
      const deadline = Date.now() + 1500;
      while (existing.busy && Date.now() < deadline) await sleep(50);
      if (existing.busy || sessions.get(session) !== existing) return null;
    } else if (existing.busy) throw Error('BROWSER_BUSY');
    existing.busy = true;
    try {
      if (op !== 'end') await refresh(existing, session);
      if (op === 'snapshot') existing.owner = turn;
      return await contact(existing, op, request, turn, () => isClosed() || sessions.get(session) !== existing);
    } catch (error) {
      if (op === 'capabilities') return unavailable(error.message);
      if (op === 'end' && error.message === 'USERSCRIPT_TARGET_TIMEOUT') return null;
      throw error;
    } finally {
      existing.busy = false;
      if (op === 'end' && existing.owner === turn && sessions.get(session) === existing) {
        sessions.delete(session);
        await dispose(existing);
      }
    }
  };
}
