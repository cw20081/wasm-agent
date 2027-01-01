// ==UserScript==
// @name         wasm-agent provider bridge
// @namespace    wasm-agent
// @version      1.5.14
// @downloadURL  https://raw.githubusercontent.com/cw20081/wasm-agent/main/userscript/wasm-agent.user.js
// @updateURL    https://raw.githubusercontent.com/cw20081/wasm-agent/main/userscript/wasm-agent.user.js
// @description  OAuth and HTTP bridge for the wasm-agent application
// @match        http://*/*
// @match        https://*/*
// @run-at       document-start
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM.closeTab
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_openInTab
// @grant        GM_info
// @grant        GM.openInTab
// @grant        GM.info
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM.getTab
// @grant        GM.saveTab
// @grant        GM_registerMenuCommand
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.registerMenuCommand
// @connect      *
// ==/UserScript==
void (async () => {
  'use strict';
  const catalogs = {"zh-Hant": {"userscript.callback.prompt": "完成授權後，將網址列的完整 callback 網址貼在此處。", "userscript.callback.open": "開啟授權頁", "userscript.callback.verify": "驗證 callback", "userscript.callback.cancel": "取消"}, "en": {"userscript.callback.prompt": "After authorizing, paste the full callback URL from the address bar here.", "userscript.callback.open": "Open authorization page", "userscript.callback.verify": "Verify callback", "userscript.callback.cancel": "Cancel"}};
  const text = (locale, id) => catalogs[locale]?.[id] ?? catalogs.en[id] ?? id;
  // App origins live in GM storage (menu commands below), not in this file, so the official
  // file stays byte-identical for everyone and can be hash-verified as-is. The constants are
  // only the factory defaults; never edit them to add an origin, use the menu instead.
  // @downloadURL/@updateURL above pin the official HTTPS source; they only take effect once
  // this file is pushed to that repository path.
  const defaultAllowedOrigins = ['http://localhost:8080', 'http://127.0.0.1:8080', 'https://cw20081.github.io'];
  // Set to false to disable browser action risk prompts in this userscript.
  const browserRiskEnabled = true;
  // Optional restriction to exact HTTPS origins. An empty list uses the manager's site permissions.
  const defaultTargetOrigins = [];
  const validOrigin = value => {
    try { const url = new URL(value); return url.origin === value &&
      (url.protocol === 'https:' || (url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))); } catch { return false; }
  };
  // GM storage access differs by manager: Tampermonkey/Violentmonkey expose
  // synchronous GM_getValue/GM_setValue, while Userscripts (Safari, quoid)
  // only provides asynchronous GM.getValue/GM.setValue and silently drops
  // @grant GM_getValue etc. Reading only the synchronous form (the pre-1.5.0
  // behaviour) meant a configured app origin was never seen on Safari, so
  // boot is async and awaits whichever form the manager actually provides.
  const gmApi = typeof GM !== 'undefined' ? GM : globalThis.GM;
  const gmGet = async key => {
    if (typeof GM_getValue === 'function') return GM_getValue(key);
    if (typeof gmApi?.getValue === 'function') return gmApi.getValue(key);
    return undefined;
  };
  const gmSet = async (key, value) => {
    if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
    if (typeof gmApi?.setValue === 'function') await gmApi.setValue(key, value);
  };
  const storedOrigins = async (key, fallback) => {
    try {
      const value = await gmGet(key);
      const parsed = typeof value === 'string' ? JSON.parse(value) : value;
      return Array.isArray(parsed) && parsed.length && parsed.every(validOrigin) ? parsed : fallback;
    } catch { return fallback; }
  };
  if (window.top !== window.self) return;
  // The site may replace its fragment while the manager reads GM settings.
  const initialBrowserHash = location.hash;
  // Boot awaits GM storage, but the app may post its connect message as soon
  // as it parses. Capture connects synchronously at document-start and replay
  // them once origins are known and the real handler is installed; dropping
  // the first connect would fail the app's first probe/call after page load.
  const pendingConnects = [];
  let connectHandler = null;
  window.addEventListener('message', event => {
    if (event.origin !== location.origin || event.data?.type !== 'wasm-agent-userscript-connect-v1' ||
        event.ports.length !== 1) return;
    if (connectHandler) connectHandler(event);
    else pendingConnects.push(event);
  });
  const allowedOrigins = await storedOrigins('wasm-agent:allowedOrigins', defaultAllowedOrigins);
  const targetOrigins = await storedOrigins('wasm-agent:targetOrigins', defaultTargetOrigins);
  const zh = (navigator.language || '').toLowerCase() === 'zh-tw';
  const L = (en, tw) => zh ? tw : en;
  const configureOrigins = async (key, current, label) => {
    const input = prompt(label + L(' (exact origins, comma separated; empty = defaults)', '（完整來源，逗號分隔；留空 = 預設值）'), current.join(', '));
    if (input === null) return false;
    const origins = input.split(/[\s,]+/).filter(Boolean);
    if (!origins.every(validOrigin)) { alert(L('Invalid origin: use exact https origins (http only for loopback).', '來源格式不正確：請填完整 https 來源（http 僅限本機）。')); return false; }
    await gmSet(key, JSON.stringify(origins));
    return true;
  };
  // Managers without menu commands (Userscripts on Safari has no
  // GM_registerMenuCommand) configure origins by visiting the app URL with
  // this exact fragment; the prompts show the current values and nothing is
  // saved without the user confirming the edit.
  if (location.hash === '#wasm-agent-userscript-config') {
    const savedApp = await configureOrigins('wasm-agent:allowedOrigins', allowedOrigins,
      L('wasm-agent app origins (allowedOrigins)', 'wasm-agent 應用程式來源 (allowedOrigins)'));
    const savedTarget = await configureOrigins('wasm-agent:targetOrigins', targetOrigins,
      L('wasm-agent target origins (targetOrigins, empty = any https)', 'wasm-agent 目標來源 (targetOrigins，留空 = 任意 https)'));
    if (savedApp || savedTarget) alert(L('Saved. Reload the app and target pages without the config fragment.', '已儲存。請移除設定片段後重新載入應用程式與目標頁面。'));
    return;
  }
  const registerMenu = typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand
    : (typeof GM !== 'undefined' && typeof GM.registerMenuCommand === 'function' ? GM.registerMenuCommand.bind(GM) : null);
  registerMenu?.(L('wasm-agent: set app origins', 'wasm-agent：設定應用程式來源'), () =>
    void configureOrigins('wasm-agent:allowedOrigins', allowedOrigins, L('wasm-agent app origins (allowedOrigins)', 'wasm-agent 應用程式來源 (allowedOrigins)'))
      .then(saved => { if (saved) alert(L('Saved. Reload the app and target pages.', '已儲存。請重新載入應用程式與目標頁面。')); }));
  registerMenu?.(L('wasm-agent: set target origins', 'wasm-agent：設定目標來源'), () =>
    void configureOrigins('wasm-agent:targetOrigins', targetOrigins, L('wasm-agent target origins (targetOrigins, empty = any https)', 'wasm-agent 目標來源 (targetOrigins，留空 = 任意 https)'))
      .then(saved => { if (saved) alert(L('Saved. Reload the app and target pages.', '已儲存。請重新載入應用程式與目標頁面。')); }));
  // A target page may redirect to another host (renamed or regional sites, login hops, CDNs). The agent can
  // already navigate to any https site, so following a redirect grants it nothing extra. Redirects are still
  // refused when they downgrade https to http or land on the app itself / OpenAI. Set to false to require
  // the same host (or its www. variant) as before.
  const allowCrossHostRedirects = true;
  // Console diagnostics: host names and failure reasons only, never tickets, keys, URLs paths or page content.
  const debug = false;
  // Also log one line on every https page this script runs on (host name only), so a popup that "never
  // pairs" can be told apart from "the script did not run there". Turn off after debugging.
  const verbose = false;
  // Open a background target with the manager's GM_openInTab (active:false) instead of a popup, when the
  // manager supports it. Off by default because support differs per manager.
  const useManagerTabInBackground = false;
  const isApp = allowedOrigins.includes(location.origin);
  const isTarget = url => url.protocol === 'https:' && !url.username && !url.password &&
    !allowedOrigins.includes(url.origin) && !['auth.openai.com','chatgpt.com'].includes(url.hostname) &&
    (!targetOrigins.length || targetOrigins.includes(url.origin));
  if (!isApp && !isTarget(location)) return;
  if (verbose) console.info('[browser-controller] bridge entry on ' + location.hostname);
  const safariManager = /(?:^|\b)userscripts(?:\b|$)/i.test((typeof GM_info === 'object' ? GM_info : gmApi?.info)?.scriptHandler || '');
  // Tampermonkey documents redirect:error starting with build 6180.
  // Unknown managers and versions must not receive guest requests: some
  // silently follow redirects before reporting the final URL.
  const managerInfo = (typeof GM_info === 'object' ? GM_info : gmApi?.info) || {};
  const managerVersion = String(managerInfo.version || '').match(/^(\d+)\.(\d+)\.(\d+)(?:\D|$)/);
  const guestRedirectSafe = /^tampermonkey$/i.test(managerInfo.scriptHandler || '') && !!managerVersion &&
    (Number(managerVersion[1]) > 4 || (Number(managerVersion[1]) === 4 &&
      (Number(managerVersion[2]) > 19 || (Number(managerVersion[2]) === 19 && Number(managerVersion[3]) >= 6180))));
  const xhrApi = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : gmApi?.xmlHttpRequest?.bind(gmApi);
  function bridgeXHR(options) {
    if (!xhrApi) throw Error('USERSCRIPT_XHR_UNAVAILABLE');
    // Preserve the original GM XHR behavior on Safari as well. Managers may
    // ignore anonymous or redirect:error; these options are best-effort there.
    const result = xhrApi(options);
    // Some managers return a thenable with abort; consume rejection without duplicating onload.
    if (typeof result?.catch === 'function') result.catch(() => options.onerror?.());
    return result;
  }
  // Managers disagree on the final-URL field: Tampermonkey reports finalUrl,
  // Userscripts (Safari) reports responseURL (the XHR property name).
  const finalUrlOf = response => response?.finalUrl || response?.responseURL || null;
  // Generated by tools/build-companion-manifest.py; do not edit by hand. This is a runtime
  // self-report: it lets the app tell native/outdated/unknown apart, but a forged script can
  // copy these strings, so it does not prove authenticity. Real verification is the app's
  // file verifier (SHA-256 + size against the manifest built into the app) before install.
  const companionBuildHash = '1519c83611b4778ab5a7a8466ff7a3339e63d5842d0e8f5cac0970c77c234525';
  const companionIdentity = () => ({kind: 'userscript',
    version: (typeof GM_info === 'object' ? GM_info : gmApi?.info)?.script?.version ?? '1.5.14',
    buildHash: companionBuildHash, protocol: 1, integrity: null});
// Shared by the extension content script and the bundled userscript.
(() => {
  'use strict';
  const actions = ['click', 'fill', 'select', 'scroll', 'navigate', 'submit', 'back'];
  const controls = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=checkbox],[role=radio]';
  const textBlocks = 'h1,h2,h3,h4,h5,h6,p,li,td,dt,dd,legend,label,[role=status],[role=alert]';
  const clip = (value, limit = 120) => String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, limit);
  const random = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const sensitive = el => el.matches('input[type=password],input[type=file],input[type=hidden],[autocomplete^="cc-" i],[autocomplete="one-time-code" i],[autocomplete$="password" i]');
  function* shadowHosts(el) {
    for (let host = el.getRootNode?.().host; host; host = host.getRootNode().host) yield host;
  }
  const box = el => {
    for (const host of shadowHosts(el)) {
      if (host.closest('[hidden],[inert],[aria-hidden=true],[data-wasm-agent-browser-ui]') ||
          Number(getComputedStyle(host).opacity) === 0) return null;
    }
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.right <= 0 || r.bottom <= 0 ||
        r.left >= innerWidth || r.top >= innerHeight || el.closest('[hidden],[inert],[aria-hidden=true]')) return null;
    const css = getComputedStyle(el);
    if (css.visibility !== 'visible' || Number(css.opacity) === 0) return null;
    return {x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height)};
  };
  const referencedLabel = el => (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/, 8)
    .filter(Boolean).map(id => {
      const ref = el.getRootNode().getElementById(id);
      return ref && !sensitive(ref) && !ref.matches('script,style,template') ? clip(ref.textContent) : '';
    }).filter(Boolean).join(' ');
  const label = el => clip(el.getAttribute('aria-label') ||
    [...(el.labels ?? [])].map(label => label.textContent).join(' ') ||
    el.getAttribute('placeholder') || (el instanceof HTMLInputElement ?
      (['button','submit','reset'].includes(el.type) ? el.value : '') : el.textContent?.trim()) || referencedLabel(el));
  const disabled = el => el.matches(':disabled') || !!el.closest('[aria-disabled=true]');
  // Use the IDL properties, which the browser resolves exactly as it
  // will submit: formaction="" means the document URL (not form.action),
  // and relative values resolve against <base href>, not location.
  // Reading raw attributes here let both shapes misreport the
  // destination origin/query to the risk and stranger-origin gates.
  const formDestination = el =>
    (el.hasAttribute?.('formaction') ? el.formAction : el.form?.action) || '';
  const target = el => el instanceof HTMLAnchorElement
    ? el.href : (el.form ? formDestination(el) : '');
  const isObscured = el => {
    const rect = el.getBoundingClientRect();
    const x = (Math.max(rect.left, 0) + Math.min(rect.right, innerWidth)) / 2;
    const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
    let at = document.elementFromPoint(x, y);
    for (const host of [...shadowHosts(el)].reverse()) {
      if (at !== host) return true;
      at = host.shadowRoot?.elementFromPoint?.(x, y);
    }
    return !at || !el.contains(at);
  };
  const personal = /\b(?:e[ -]?mail|phone|mobile|first[ _-]?name|last[ _-]?name|full[ _-]?name|given[ _-]?name|family[ _-]?name|street|bday|address|postal|zip|passport|birthday|birth|identity|username|contact)\b|姓名|名字|姓氏|電話|手機|郵件|信箱|地址|郵遞區號|護照|生日|身分證|身份證|聯絡|个人资料|氏名|住所|電話番号/i;
  const transaction = /\b(?:pay(?:ment)?|purchase|checkout|place[ _-]+order|submit[ _-]+order|confirm[ _-]+(?:order|booking|reservation)|cancel[ _-]+(?:order|booking|reservation)|buy|book[ _-]+now|reserve[ _-]+now|credit[ _-]+card|billing)\b|付款|支付|下單|下单|結帳|结账|購買|购买|刷卡|信用卡|(?:確認|取消|完成)(?:訂位|訂房|預約|訂單|訂票)|立即(?:預訂|訂位|訂房|訂票)|注文確定|決済/i;
  const search = /\b(?:search|filter|apply filters|find|availability|check availability)\b|搜尋|搜索|查詢|篩選|查看空位|空き状況|検索/i;
  const transactionExact = /^(?:book|reserve|order|confirm booking|預訂|預約|訂位|訂票|訂房|预约)$/i;
  const defaults = Object.freeze({personal:personal.source, transaction:transaction.source, transactionExact:transactionExact.source, search:search.source});
  globalThis.wasmAgentBrowserRiskDefaults = defaults;
  const patterns = policy => {
    const compile = (key, fallback) => {
      try { return typeof policy?.[key] === 'string' ? new RegExp(policy[key], 'i') : fallback; }
      catch { return fallback; }
    };
    return {personal:compile('personal', personal), transaction:compile('transaction', transaction), transactionExact:compile('transactionExact', transactionExact), search:compile('search', search)};
  };
  // A display name chooses one accessible label. Risk checks must not make
  // the same choice: every independent description can indicate intent.
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
  const riskNames = el => {
    const text = node => [node.innerText, node.textContent];
    const names = [label(el), el.getAttribute('aria-label'), el.getAttribute('placeholder'),
      el.getAttribute('title'), el.getAttribute('alt')];
    for (const associated of el.labels ?? []) names.push(...text(associated));
    for (const id of (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean)) {
      const ref = el.getRootNode?.()?.getElementById?.(id);
      if (ref && !sensitive(ref) && !ref.matches('script,style,template')) names.push(...text(ref));
    }
    if (el.tagName === 'INPUT' || el instanceof HTMLInputElement) {
      if (['button','submit','reset'].includes(el.type)) names.push(el.value);
    } else if (!['TEXTAREA','SELECT'].includes(el.tagName)) {
      names.push(...text(el));
    }
    return [...new Set(names.map(normalize).filter(Boolean))];
  };
  const fieldMetadata = el => [...riskNames(el), el.name, el.id, el.getAttribute('autocomplete')]
    .join(' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  const isPersonalField = (field, matcher = personal) => matcher.test(fieldMetadata(field)) ||
    riskNames(field).some(name => matcher.test(name)) ||
    riskNames(field).some(name => /^(?:name|姓名|聯絡人|联系人)$/i.test(name)) ||
    field.matches('input[type=email],input[type=tel]');
  const isSubmitter = el => !!el.form &&
    ((el.tagName === 'BUTTON' && el.type === 'submit') ||
      (el.tagName === 'INPUT' && ['submit','image'].includes(el.type)));
  // Form method is chosen by the submitter override when specified. Use
  // the reflected browser properties (including the default GET method).
  const effectiveMethod = el => el.hasAttribute?.('formmethod')
    ? (el.formMethod || 'get').toLowerCase() : (el.form?.method || 'get').toLowerCase();
  function successful(field, submitter) {
    if (field.matches(':disabled') || field.closest('datalist')) return false;
    if (['FIELDSET','OUTPUT'].includes(field.tagName)) return false;
    // Form-associated custom elements may contribute FormData through
    // ElementInternals without exposing a native name or value property.
    if (!['INPUT','BUTTON','TEXTAREA','SELECT'].includes(field.tagName)) return true;
    if (!field.name) return false;
    if (field.tagName === 'BUTTON') return field === submitter && field.type === 'submit';
    if (field.tagName === 'INPUT') {
      if (['button','reset'].includes(field.type)) return false;
      if (['submit','image'].includes(field.type)) return field === submitter;
      if (['checkbox','radio'].includes(field.type) && !field.checked) return false;
    }
    return true;
  }
  // Never serialize FormData (it can fire page handlers) or reveal raw
  // values. A recognizable visible search input is the narrow exception;
  // other populated controls may carry information not evident in labels.
  function carriesNonQueryData(field) {
    if (field.tagName === 'SELECT') {
      return Array.from(field.selectedOptions ?? []).some(option =>
        !option.disabled && !option.closest('optgroup[disabled]') && !!option.value);
    }
    if (field.tagName === 'INPUT' && field.type === 'file') return !!field.files?.length;
    // Form-associated custom elements can supply entries inaccessible via
    // .value; treat them as opaque rather than assume empty.
    if (!['INPUT','BUTTON','TEXTAREA'].includes(field.tagName)) return true;
    if (!field.value) return false;
    return !(field.tagName === 'INPUT' && ['search','text'].includes(field.type) &&
      /^(?:q|query|search|keyword|keywords|search[_-]?query)$/i.test(field.name) &&
      !sensitive(field) && !!box(field) && !containsEmail(field.value));
  }
  const containsEmail = value => /[^\s@]+@[^\s@]+\.[^\s@]+/.test(String(value));
  function navigationRisk(url, policy) {
    if (policy?.enabled === false) return null;
    if (patterns(policy).transaction.test(url.pathname)) return 'transaction';
    // Any query string can carry exfiltrated data (/collect?x=<secret>), not
    // only recognisably personal keys, so every query navigation needs the
    // user's approval card (which shows the full URL). This also covers
    // click-a-link destinations, whose href the agent side cannot see.
    if (url.search) return 'personal_data';
    return null;
  }
  globalThis.wasmAgentBrowserNavigationRisk = navigationRisk;
  function actionRisk(action, el, policy) {
    if (policy?.enabled === false) return null;
    const {personal, transaction, transactionExact, search} = patterns(policy);
    if (action.type === 'scroll') return null;
    // Back returns to a page the user already visited; it sends no new data,
    // but the destination origin/query is unknown to the companion, so it
    // always needs the confirmation card like a query navigation.
    if (action.type === 'back') return 'personal_data';
    if (action.type === 'navigate') {
      let url; try { url = new URL(action.url); } catch { return null; }
      return navigationRisk(url, policy);
    }
    if (action.type === 'click' && el instanceof HTMLAnchorElement) {
      const risk = navigationRisk(new URL(el.href), policy);
      if (risk) return risk;
    }
    const own = fieldMetadata(el) + ' ' + target(el);
    if (riskNames(el).some(name => transactionExact.test(name)))
      return 'transaction';
    if (transaction.test(own) || riskNames(el).some(name => transaction.test(name))) return 'transaction';
    if (['fill', 'select'].includes(action.type)) {
      if (isPersonalField(el, personal) || containsEmail(action.value)) return 'personal_data';
      return null;
    }
    const submits = action.type === 'submit' || (action.type === 'click' && isSubmitter(el));
    if (submits) {
      const fields = [...new Set([...Array.from(el.form?.elements ?? []), el])]
        .filter(field => successful(field, el));
      if (fields.some(field => isPersonalField(field, personal))) return 'personal_data';
      // The form destination itself gets the same check as a link or
      // navigate target: a preset query (POST sends it verbatim) or a
      // transaction path must card even when the button reads "Search"
      // and the GET search exemption below would otherwise apply.
      try {
        const risk = navigationRisk(new URL(formDestination(el), document.baseURI), policy);
        if (risk) return risk;
      } catch { /* destination validation reports the bad URL later */ }
      if (!((search.test(own) || riskNames(el).some(name => search.test(name))) && effectiveMethod(el) === 'get')) return 'submission';
      if (fields.some(carriesNonQueryData)) return 'personal_data';
    }
    return null;
  }
  globalThis.createWasmAgentBrowserFrame = () => {
    let frame, timer, owner;

    function clear() {
      clearTimeout(timer);
      frame?.remove();
      frame = undefined;
      owner = undefined;
    }

    function mark(turn) {
      if (!frame?.isConnected) {
        frame = document.createElement('div');
        frame.dataset.wasmAgentBrowserUi = '';
        frame.setAttribute('aria-hidden', 'true');
        for (const [property, value] of Object.entries({
          position:'fixed', inset:'0', 'box-sizing':'border-box', 'z-index':'2147483647',
          'pointer-events':'none', border:'3px solid #8ed4ff',
          'box-shadow':'inset 0 0 18px 5px rgba(100, 190, 255, .65)',
        })) frame.style.setProperty(property, value, 'important');
        document.documentElement.append(frame);
      }
      owner = turn;
      clearTimeout(timer);
      timer = setTimeout(clear, 120000);
    }

    window.addEventListener('pagehide', clear);
    return {mark, clear, owns: turn => owner === turn};
  };
  const safeUrl = () => location.origin + location.pathname;
  const clear = message => { throw new Error(message); };
  // Popup seal: the agent never controls a page-opened popup, and a popup
  // URL can carry data to a stranger origin unseen by the authorization
  // gate. While this document is agent-controlled, new-tab/window
  // navigations are blocked; same-tab navigation/redirects stay allowed.
  // The extension adds a main-world guard injected into the controlled
  // tab only plus child-tab closing (popup-block.js); this layer covers
  // the userscript realm and capture-phase link/form targets in every companion.
  const sameTabTarget = target =>
    !target || ['_self', '_parent', '_top'].includes(String(target).toLowerCase());
  function installPopupGuard() {
    if (typeof document === 'undefined' || !document.addEventListener) return () => {};
    const block = event => { event.preventDefault(); event.stopImmediatePropagation(); };
    const onClick = event => {
      const path = event.composedPath?.() ?? [event.target];
      for (const el of path) {
        if (!el || typeof el.getAttribute !== 'function') continue;
        const target = el.getAttribute('formtarget') ??
          (typeof HTMLAnchorElement !== 'undefined' && el instanceof HTMLAnchorElement
            ? el.getAttribute('target') : null);
        if (target !== null && target !== undefined && !sameTabTarget(target)) { block(event); return; }
      }
    };
    const onSubmit = event => {
      if (!sameTabTarget(event.target?.getAttribute?.('target'))) block(event);
    };
    document.addEventListener('click', onClick, true);
    document.addEventListener('submit', onSubmit, true);
    // Override window.open in every realm reachable from here: this realm,
    // and the page realm when the userscript manager exposes unsafeWindow.
    const restores = [];
    const guardWindow = win => {
      if (!win || typeof win.open !== 'function' || win.open.__wasmAgentPopupGuard) return;
      const original = win.open;
      const guarded = function (url, target, features) {
        if (!sameTabTarget(target ?? '_blank')) return null;
        return original.call(win, url, target, features);
      };
      guarded.__wasmAgentPopupGuard = true;
      try { win.open = guarded; } catch { return; }
      if (win.open === guarded) restores.push(() => { try { win.open = original; } catch { /* gone */ } });
    };
    guardWindow(window);
    guardWindow(globalThis.unsafeWindow);
    // Userscript managers may run this in an isolated realm where the
    // override above never reaches page code. Inject the same guard into
    // the page realm; a strict page CSP can block the injection, which
    // is the documented userscript ceiling (the extension instead injects
    // its main-world guard into the controlled tab only).
    try {
      const script = document.createElement('script');
      script.textContent = `(() => {
        if (window.__wasmAgentPopupGuard) return;
        Object.defineProperty(window, '__wasmAgentPopupGuard', {value: true});
        const controlled = () => !!document.querySelector('[data-wasm-agent-browser-ui]');
        const sameTab = t => !t || ['_self','_parent','_top'].includes(String(t).toLowerCase());
        const originalOpen = window.open;
        const guardedOpen = function (url, target, features) {
          if (controlled() && !sameTab(target ?? '_blank')) return null;
          return originalOpen.call(window, url, target, features);
        };
        window.open = guardedOpen;
        const proto = window.HTMLFormElement && window.HTMLFormElement.prototype;
        if (proto) {
          const originalSubmit = proto.submit;
          try { proto.submit = function () {
            if (controlled() && !sameTab(this.getAttribute && this.getAttribute('target'))) return;
            return originalSubmit.call(this);
          }; } catch { /* read-only in some realms */ }
        }
      })();`;
      (document.documentElement ?? document.body)?.append(script);
      script.remove();
    } catch { /* injection blocked; capture listeners still apply */ }
    const formProto = typeof HTMLFormElement !== 'undefined' ? HTMLFormElement.prototype : null;
    let originalSubmit, originalRequestSubmit, submitInstalled = false;
    if (formProto && !formProto.submit.__wasmAgentPopupGuard) {
      originalSubmit = formProto.submit;
      const guardedSubmit = function () {
        if (!sameTabTarget(this.getAttribute?.('target'))) return;
        return originalSubmit.call(this);
      };
      guardedSubmit.__wasmAgentPopupGuard = true;
      try { formProto.submit = guardedSubmit; submitInstalled = formProto.submit === guardedSubmit; }
      catch { /* read-only prototype in some content-script realms */ }
      originalRequestSubmit = formProto.requestSubmit;
      if (submitInstalled && originalRequestSubmit) {
        try {
          formProto.requestSubmit = function (submitter) {
            const target = submitter?.getAttribute?.('formtarget') ?? this.getAttribute?.('target');
            if (!sameTabTarget(target)) return;
            return originalRequestSubmit.call(this, submitter);
          };
        } catch { originalRequestSubmit = undefined; }
      }
    }
    return () => {
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('submit', onSubmit, true);
      for (const restore of restores) restore();
      if (formProto && submitInstalled && originalSubmit) {
        try {
          formProto.submit = originalSubmit;
          if (originalRequestSubmit) formProto.requestSubmit = originalRequestSubmit;
        } catch { /* read-only prototype; guard stays for this document */ }
      }
    };
  }
  globalThis.createWasmAgentBrowserPage = ({crossOrigin = false, validateNavigation, handoff, describeNavigation = false, riskPolicy, blockPopups = false} = {}) => {
    let lease, uninstallPopupGuard;
    const page = (tabId, op, request, scopedOrigins, currentRiskPolicy = riskPolicy) => {
      if (op === 'capabilities') return {version: 1, available: true, actions, reason: null};
      if (op === 'end') {
        lease = undefined;
        uninstallPopupGuard?.();
        uninstallPopupGuard = undefined;
        return null;
      }
      if (blockPopups && ['snapshot', 'inspect', 'action'].includes(op))
        uninstallPopupGuard ??= installPopupGuard();
      // Recheck at dispatch too. A verification prompt can appear after a snapshot.
      if (['snapshot','inspect','action'].includes(op) &&
          (/^(?:just a moment(?:…|\.{3})|verify you are human|attention required!.*cloudflare|人機驗證|安全性驗證|429 too many requests|403 forbidden)$/i.test(document.title?.trim()) ||
           Array.from(document.querySelectorAll?.('iframe[src*="/recaptcha/api2/bframe"],iframe[src*="challenges.cloudflare.com/"],iframe[src*="hcaptcha.com"][title*="challenge" i],#challenge-running,#challenge-stage') ?? []).some(box))) {
        lease = undefined;
        return clear('BROWSER_MANUAL_VERIFICATION_REQUIRED: stop automation and ask the user to take over');
      }
      if (op === 'snapshot') {
        const binding = {tab_id: tabId, frame_id: 0, origin: location.origin, nonce: random(), expires_ms: Date.now() + 120000};
        const nodes = [], elements = new Map();
        let count = 0, optionBudget = 96, truncated = false;
        const walk = root => document.createTreeWalker(root, 1, {
          acceptNode(el) {
            if (el.matches('script,style,template,iframe,svg,[data-wasm-agent-browser-ui]')) return 2;
            return 1;
          }
        });
        const stack = [walk(document.body ?? document.documentElement)];
        while (stack.length) {
          const el = stack[stack.length - 1].nextNode();
          if (!el) { stack.pop(); continue; }
          if (++count > 6000) { truncated = true; break; }
          if (el.shadowRoot) stack.push(walk(el.shadowRoot));
          const interactive = el.matches(controls);
          if (nodes.length >= 65) {
            truncated = true;
            if (elements.size >= 65) break;
            if (!interactive) continue;
          }
          const inlineText = el.matches('div,span') && !el.firstElementChild;
          if ((!interactive && !el.matches(textBlocks) && !inlineText) || sensitive(el) ||
              (!interactive && el.closest(controls))) continue;
          const rect = box(el);
          if (!rect) continue;
          const name = label(el);
          if (!interactive && !name) continue;
          // Reuse only a text slot, never an existing action binding.
          const id = nodes.length < 65 ? 'n' + (nodes.length + 1) :
            nodes.splice(nodes.findLastIndex(n => !n.interactive), 1)[0].id;
          if (interactive) elements.set(id, {el, name, destination: target(el)});
          const node = {id, role: clip(el.getAttribute('role') || (el.tagName === 'INPUT' ? 'input:' + el.type : el.localName), 32),
            name, value: null, rect, interactive, disabled: interactive && disabled(el)};
          if (el.matches('input[type=checkbox],input[type=radio]')) node.checked = el.checked;
          else if (['true','false'].includes(el.getAttribute('aria-checked'))) node.checked = el.getAttribute('aria-checked') === 'true';
          if (el instanceof HTMLSelectElement) {
            node.options = Array.from(el.options).slice(0, Math.min(16, optionBudget))
              .filter(option => option.value.length <= 150)
              .map(option => ({value: option.value, name: clip(option.label, 64), disabled: option.disabled || !!option.closest('optgroup[disabled]'), selected: option.selected}));
            optionBudget -= node.options.length;
            if (node.options.length < el.options.length) truncated = true;
          }
          nodes.push(node);
        }
        lease = {binding, elements, href: location.href};
        return {version: 1, binding, url: safeUrl(), title: clip(document.title), nodes,
          viewport: {width: innerWidth, height: innerHeight, scroll_x: Math.round(scrollX), scroll_y: Math.round(scrollY)}, truncated};
      }
      if (!['inspect', 'action'].includes(op)) return clear('UNKNOWN_OPERATION');
      const approvedRisk = request?.approved_risk ?? null;
      request = request?.request;
      const current = lease, b = request?.binding, action = request?.action;
      if (request?.version !== 1 || typeof request.request_id !== 'string' ||
          !request.request_id || request.request_id.length > 128 ||
          !current || !b || !action || b.tab_id !== tabId || Date.now() >= current.binding.expires_ms ||
          current.href !== location.href || document.visibilityState === 'prerender' ||
          !Object.keys(current.binding).every(key => b[key] === current.binding[key])) return clear('STALE_SNAPSHOT');
      const node = () => {
        const entry = current.elements.get(action.node);
        if (!entry || !entry.el.isConnected || !box(entry.el) || disabled(entry.el) ||
            label(entry.el) !== entry.name || target(entry.el) !== entry.destination || sensitive(entry.el)) return clear('NODE_CHANGED');
        if (isObscured(entry.el)) return clear('NODE_OBSCURED');
        return entry.el;
      };
      if (!actions.includes(action.type)) return clear('UNKNOWN_ACTION');
      const el = ['navigate', 'scroll', 'back'].includes(action.type) ? null : node();
      // Validate everything before consuming the lease or replying success:
      // a refused action (bad value, wrong node kind, invalid URL) must
      // leave the binding usable for a corrected retry, and inspect must
      // surface the same errors the action would hit (the userscript
      // transport replies before executing navigation actions, so an
      // error only discovered at execution time would be masked).
      let destination = null;
      if (action.type === 'navigate') {
        if (typeof action.url !== 'string' || action.url.length > 4096)
          return clear('INVALID_NAVIGATION_URL');
        try { destination = new URL(action.url); } catch { return clear('INVALID_NAVIGATION_URL'); }
        if (!['http:', 'https:'].includes(destination.protocol) || destination.username ||
            destination.password) return clear('INVALID_NAVIGATION_URL');
        if (!crossOrigin && destination.origin !== location.origin)
          return clear('CROSS_ORIGIN_NAVIGATION');
      } else if (action.type === 'click' && el instanceof HTMLAnchorElement) {
        destination = new URL(el.href);
        if (el.hasAttribute('download') ||
            !['http:', 'https:'].includes(destination.protocol)) return clear('UNSUPPORTED_LINK');
      } else if (action.type === 'submit' || (action.type === 'click' && isSubmitter(el))) {
        if (action.type === 'submit' && (!isSubmitter(el) || el.type === 'image'))
          return clear('SUBMIT_BUTTON_REQUIRED');
        // The form destination is known before submission: validate it like
        // a link destination (scoped origins, userscript https-only) instead
        // of discovering an unpairable page after the navigation.
        try { destination = new URL(formDestination(el), document.baseURI); }
        catch { return clear('INVALID_NAVIGATION_URL'); }
        if (!['http:', 'https:'].includes(destination.protocol) || destination.username ||
            destination.password) return clear('INVALID_NAVIGATION_URL');
      } else if (action.type === 'click' && scopedOrigins && !destination) {
        // Background (ticket-scoped) click with no known destination:
        // page JS may navigate anywhere, and the ticket cannot verify
        // where it lands — refuse, exactly like back below. Foreground
        // clicks keep working; the landing origin is gated at the next
        // snapshot (disclosed in docs, Auto shows no card for this).
        return clear('BG_NETWORK_AUTHORIZATION_REQUIRED');
      } else if (action.type === 'back' && scopedOrigins) {
        // The previous page's origin is unknown to the companion, so a
        // ticket-scoped session cannot verify it stays in scope.
        return clear('BG_NETWORK_AUTHORIZATION_REQUIRED');
      } else if (action.type === 'scroll') {
        if (![action.x, action.y].every(n => Number.isInteger(n) && Math.abs(n) <= 4000))
          return clear('INVALID_SCROLL');
      } else if (action.type === 'fill' || action.type === 'select') {
        if (typeof action.value !== 'string' || action.value.length > 2000)
          return clear('INVALID_VALUE');
        const fillable = el.matches('input:not([type]),input[type=text],input[type=search],input[type=email],input[type=tel],input[type=url],input[type=number],input[type=date],input[type=time],textarea');
        if (action.type === 'fill' && (!fillable || el.readOnly)) return clear('TEXT_FIELD_REQUIRED');
        if (action.type === 'select' && (!(el instanceof HTMLSelectElement) ||
            !Array.from(el.options).some(option => option.value === action.value && !option.disabled && !option.closest('optgroup[disabled]'))))
          return clear('SELECT_OPTION_REQUIRED');
      }
      if (destination) {
        validateNavigation?.(destination);
        if (scopedOrigins && !scopedOrigins.includes(destination.origin))
          return clear('BG_NETWORK_AUTHORIZATION_REQUIRED');
      }
      const risk = actionRisk(action, el, currentRiskPolicy);
      // destination is explicitly null when the action has no known
      // navigation target: a missing field means an outdated companion
      // and the agent gate fails closed for click/submit.
      if (op === 'inspect') return describeNavigation ? {risk, destination:destination?.href ?? null} : {risk};
      if (risk !== null && approvedRisk !== risk) return clear('BROWSER_CONFIRMATION_REQUIRED');
      lease = undefined;
      if (action.type === 'navigate') {
        location.assign(handoff?.(destination) ?? destination.href);
      } else if (action.type === 'back') {
        history.back();
      } else if (action.type === 'scroll') {
        window.scrollBy({left: action.x, top: action.y, behavior: 'instant'});
      } else if (action.type === 'click' || action.type === 'submit') {
        // Links/forms that normally open a new tab stay in the controlled
        // tab: their destination is known and gated above, unlike a
        // page-JS popup, which the popup guard blocks outright.
        if (el instanceof HTMLAnchorElement) {
          const original = el.getAttribute('target');
          const href = el.getAttribute('href');
          const routed = crossOrigin ? handoff?.(destination) : undefined;
          el.setAttribute('target', '_self');
          if (routed) el.setAttribute('href', routed);
          try { el.click(); }
          finally {
            if (routed && el.getAttribute('href') === routed) el.setAttribute('href', href);
            if (el.getAttribute('target') === '_self') {
              if (original === null) el.removeAttribute('target');
              else el.setAttribute('target', original);
            }
          }
        } else if (el.form) {
          const form = el.form;
          const originalFormTarget = form.getAttribute?.('target') ?? null;
          const originalButtonTarget = el.getAttribute?.('formtarget') ?? null;
          form.setAttribute?.('target', '_self');
          el.setAttribute?.('formtarget', '_self');
          try { el.click(); }
          finally {
            if (form.getAttribute?.('target') === '_self') {
              if (originalFormTarget === null) form.removeAttribute?.('target');
              else form.setAttribute?.('target', originalFormTarget);
            }
            if (el.getAttribute?.('formtarget') === '_self') {
              if (originalButtonTarget === null) el.removeAttribute?.('formtarget');
              else el.setAttribute?.('formtarget', originalButtonTarget);
            }
          }
        } else {
          el.click();
        }
      } else if (action.type === 'fill' || action.type === 'select') {
        const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype :
          el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, action.value);
        el.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
        el.dispatchEvent(new Event('change', {bubbles: true}));
      } else return clear('UNKNOWN_ACTION');
      return {version: 1, request_id: request.request_id, binding: current.binding, success: true, error: null};
    };
    window.addEventListener('pagehide', () => { lease = undefined; });
    // A human may have changed the form while the agent was thinking.
    for (const type of ['pointerdown','keydown','beforeinput']) {
      window.addEventListener(type, event => { if (event.isTrusted) lease = undefined; }, true);
    }
    return page;
  };
})();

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


  const browser = createUserscriptBrowser(isApp, isTarget);
  if (!isApp) return;
  const issuer = 'https://auth.openai.com', resource = 'https://api.openai.com/v1';
  const redirect = 'http://127.0.0.1:1455/auth/callback';
  const client = 'app_EMoamEEZ73f0CkXaXp7hrann';
  const routes = {
    models:[resource+'/models','GET'], responses:[resource+'/responses','POST'],
    chat:[resource+'/chat/completions','POST'], token:[issuer+'/api/accounts/oauth/token','POST'],
    jwks:[issuer+'/.well-known/jwks.json','GET'], codex_token:[issuer+'/oauth/token','POST'],
    codex_models:['https://chatgpt.com/backend-api/codex/models?client_version=0.167.1','GET'],
    codex_responses:['https://chatgpt.com/backend-api/codex/responses','POST']
  };
  const b64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
  const request = options => new Promise((resolve,reject) => bridgeXHR({...options, anonymous:true, nocache:true, redirect:'error', timeout:30000,
    onload:resolve, onerror:()=>reject(Error('auth.network.failed')), ontimeout:()=>reject(Error('auth.network.timeout'))}));
  const json = response => { if (response.status < 200 || response.status >= 300) throw Error('HTTP '+response.status); return JSON.parse(response.responseText); };
  async function login(payload, send, isClosed, locale) {
    const textForLocale = id => text(locale, id);
    if (payload.device) {
      const post = async (path, body) => request({url:issuer+path,method:'POST',headers:{'Content-Type':'application/json'},data:JSON.stringify(body)});
      const data = json(await post('/api/accounts/deviceauth/usercode',{client_id:client}));
      const code = data.user_code || data.usercode;
      if (!code || !data.device_auth_id) throw Error('auth.device.incomplete_response');
      send({type:'progress',messageId:'auth.device.prompt',args:{code}});
      window.open(issuer+'/codex/device','_blank');
      const deadline = Date.now()+900000;
      while (Date.now()<deadline && !isClosed()) {
        await new Promise(r=>setTimeout(r,Math.max(1,Number(data.interval)||5)*1000));
        if (isClosed()) throw Error('auth.login.canceled');
        const response = await post('/api/accounts/deviceauth/token',{device_auth_id:data.device_auth_id,user_code:code});
        if (response.status===403 || response.status===404) continue;
        const result = json(response);
        if (!result.authorization_code || !result.code_verifier) throw Error('auth.device.incomplete_response');
        return {device:true,client_id:client,code:result.authorization_code,code_verifier:result.code_verifier,host_id:payload.host_id};
      }
      throw Error('auth.device.timeout_or_canceled');
    }
    const verifier=random(), state=random(), nonce=random();
    const challenge=b64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
    const url=new URL(issuer+'/api/accounts/authorize');
    url.search=new URLSearchParams({client_id:'dynamic_agent_client',agent_name_hint:'wasm-agent',ext_agent_host_id:payload.host_id,response_type:'code',redirect_uri:redirect,scope:'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',resource,state,nonce,code_challenge_method:'S256',code_challenge:challenge});
    const callback = await new Promise((resolve,reject) => {
      const panel=document.createElement('div');
      panel.style.cssText='position:fixed;z-index:2147483647;left:1em;top:1em;background:white;color:black;padding:1em;font:16px sans-serif;max-width:90vw';
      const text=document.createElement('p'); text.textContent=catalogs[locale]?.['userscript.callback.prompt'] ?? catalogs.en['userscript.callback.prompt'];
      const link=document.createElement('a'); link.href=url.href; link.target='_blank'; link.rel='noopener'; link.textContent=textForLocale('userscript.callback.open');
      const input=document.createElement('input'); input.type='password'; input.style.width='95%';
      const button=document.createElement('button'); button.textContent=textForLocale('userscript.callback.verify');
      const cancel=document.createElement('button'); cancel.textContent=textForLocale('userscript.callback.cancel');
      panel.append(text,link,input,button,cancel); document.documentElement.append(panel);
      const timer=setInterval(()=>{if(isClosed()){clearInterval(timer);panel.remove();reject(Error('auth.login.canceled'));}},1000);
      button.onclick=()=>{const value=input.value;input.value='';clearInterval(timer);panel.remove();resolve(value);};
      cancel.onclick=()=>{clearInterval(timer);panel.remove();reject(Error('auth.login.canceled'));};
      window.open(url.href,'_blank');
    });
    const result=new URL(callback);
    if(result.origin+result.pathname!==redirect || result.searchParams.get('state')!==state) throw Error('auth.oauth.callback_mismatch');
    const code=result.searchParams.get('code'), id=result.searchParams.get('client_id');
    if(!code || !id?.startsWith('oaiapp_')) throw Error('auth.oauth.incomplete_callback_userscript');
    return {client_id:id,code,code_verifier:verifier,nonce,host_id:payload.host_id};
  }
  function openHttp(payload, send, state) {
    if (payload.route === 'guest-http') {
      if (!guestRedirectSafe) throw Error('auth.proxy.guest_redirect_unsupported');
      // Only managers with documented redirect:error support reach this route.
      let url;
      try { url = new URL(payload?.url); } catch { throw Error('auth.provider.invalid_url'); }
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash)
        throw Error('auth.provider.invalid_url');
      const {bodyB64} = payload;
      const method = typeof payload.method === 'string' ? payload.method.toUpperCase() : payload.method;
      if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method) ||
          /^(CONNECT|TRACE|TRACK)$/.test(method) || !Array.isArray(payload.headers) ||
          payload.headers.length > 32)
        throw Error('auth.provider.invalid_request');
      const requestHeaders = new Set(['accept','authorization','content-type','range','if-range','if-modified-since','if-none-match','if-match','if-unmodified-since']);
      const headers = {};
      for (const pair of payload.headers) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
            typeof pair[1] !== 'string' || /[\r\n]/.test(pair[1]) || pair[1].length > 8192 ||
            !requestHeaders.has(pair[0].toLowerCase()) ||
            (pair[0].toLowerCase() === 'authorization' && url.protocol !== 'https:'))
          throw Error('auth.provider.invalid_header');
        const existing = Object.keys(headers).find(name => name.toLowerCase() === pair[0].toLowerCase());
        if (existing) headers[existing] += ', ' + pair[1];
        else headers[pair[0]] = pair[1];
      }
      let data;
      if (bodyB64 !== undefined) {
        if (method === 'GET' || method === 'HEAD' || typeof bodyB64 !== 'string' ||
            bodyB64.length > Math.ceil(1024 * 1024 / 3) * 4)
          throw Error('auth.provider.invalid_request');
        try { data = Uint8Array.from(atob(bodyB64), char => char.charCodeAt(0)); }
        catch { throw Error('auth.provider.invalid_request'); }
        if (data.byteLength > 1024 * 1024) throw Error('auth.provider.invalid_request');
      }
      const responseHeaders = new Set(['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified','www-authenticate','docker-content-digest','docker-distribution-api-version','retry-after']);
      let bytes, offset = 0, waiting = false;
      const flush = () => {
        if (!waiting || !bytes) return;
        waiting = false;
        const end = Math.min(offset + 65536, bytes.length);
        send({type:'chunk', bytes:Array.from(bytes.subarray(offset, end)), done:offset === bytes.length});
        offset = end;
      };
      state.pull = () => { waiting = true; flush(); };
      state.abort = bridgeXHR({url:url.href, method, headers, data,
        anonymous:true, nocache:true, redirect:'error', responseType:'arraybuffer', timeout:180000,
        onload:r => {
          const final = finalUrlOf(r);
          if ([301,302,303,307,308].includes(r.status) || (final && final !== url.href)) {
            send({error:'auth.proxy.guest_redirect'}); return;
          }
          if (!(r.response instanceof ArrayBuffer) || r.response.byteLength > 128 * 1024 * 1024) {
            send({error:'auth.proxy.response_too_large'}); return;
          }
          const filtered = [];
          for (const line of String(r.responseHeaders || '').split(/\r?\n/)) {
            const at = line.indexOf(':');
            if (at < 1) continue;
            const name = line.slice(0, at).trim().toLowerCase();
            if (responseHeaders.has(name)) filtered.push([name, line.slice(at + 1).trim()]);
          }
          bytes = new Uint8Array(r.response);
          send({type:'ready', url:url.href, status:r.status, headers:filtered});
          flush();
        },
        onerror:() => send({error:'auth.proxy.network_error'}),
        ontimeout:() => send({error:'auth.proxy.timeout'})});
      return;
    }
    if (['artifact','artifact-v2'].includes(payload.route)) {
      // Managers may silently ignore the redirect mode. Only use the
      // manager/version documenting manual redirects and anonymous mode.
      if(!guestRedirectSafe)throw Error('auth.proxy.artifact_unsupported');
      const url = new URL(payload.url);
      if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.hash) throw Error('auth.provider.invalid_url');
      let bytes, offset=0, waiting=false;
      const flush=()=>{
        if (!waiting || !bytes) return;
        waiting=false;
        const end=Math.min(offset+65536,bytes.length);
        send({type:'chunk',bytes:Array.from(bytes.subarray(offset,end)),done:offset===bytes.length});
        offset=end;
      };
      state.pull=()=>{waiting=true;flush();};
      state.abort=bridgeXHR({url:url.href,method:'GET',anonymous:true,nocache:true,redirect:'manual',responseType:'arraybuffer',timeout:900000,
        onprogress:r=>{if(r.loaded>128*1024*1024){state.abort?.abort?.();send({error:'auth.proxy.response_too_large'});}else send({type:'download-progress',loaded:r.loaded,total:r.lengthComputable?r.total:0});},
        onload:r=>{
          const final=finalUrlOf(r);
          if(final && final!==url.href){send({error:'auth.proxy.artifact_redirect'});return;}
          if([301,302,303,307,308].includes(r.status)) {
            if(payload.route!=='artifact-v2'){send({error:'auth.proxy.artifact_redirect'});return;}
            const locations=String(r.responseHeaders||'').split(/\r?\n/).filter(line=>/^location\s*:/i.test(line));
            try {
              if(locations.length!==1)throw Error();
              const dest=new URL(locations[0].slice(locations[0].indexOf(':')+1).trim(),url);
              if(!['http:','https:'].includes(dest.protocol)||(url.protocol==='https:'&&dest.protocol!=='https:')||dest.username||dest.password||dest.hash)throw Error();
              // Empty body; the app must authorize and issue the next hop.
              bytes=new Uint8Array();send({type:'ready',url:url.href,status:307,headers:[['x-agent-redirect',dest.href]]});flush();return;
            } catch {send({error:'auth.proxy.artifact_redirect'});return;}
          }
          if(r.status<200||r.status>=300){send({error:`auth.proxy.http_error:${r.status}`,status:r.status});return;}
          if(!(r.response instanceof ArrayBuffer)||r.response.byteLength>128*1024*1024){send({error:'auth.proxy.response_too_large'});return;}
          bytes=new Uint8Array(r.response);send({type:'ready',url:url.href,status:r.status,headers:[]});flush();
        },
        onerror:()=>send({error:'auth.proxy.network_error'}),ontimeout:()=>send({error:'auth.proxy.timeout'})});
      return;
    }
    let url, method, headers={}, body=payload.body;
    const rpc = payload.route === 'agent-rpc';
    if(payload.route==='provider' || rpc) {
      const parsed=new URL(payload.url);
      if ((parsed.protocol!=='https:' && !(parsed.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(parsed.hostname))) || parsed.username || parsed.password || parsed.hash) throw Error('auth.provider.invalid_url');
      if(!(rpc ? ['GET','POST','DELETE'] : ['GET','POST']).includes(payload.method) || !Array.isArray(payload.headers) || typeof body!=='string') throw Error('auth.provider.invalid_request');
      const allowed=new Set(['authorization','content-type','accept','x-api-key','x-goog-api-key','anthropic-version','anthropic-dangerous-direct-browser-access']);
      const acceptsHeader = name => allowed.has(name) || (rpc && /^[a-z0-9-]+$/.test(name) && !/^(?:cookie|host|connection|content-length|origin|referer|transfer-encoding|upgrade|te|trailer|expect|keep-alive|forwarded|set-cookie|via)$|^(?:sec-|proxy-|x-forwarded-)/.test(name));
      for(const pair of payload.headers) { if(!Array.isArray(pair)||pair.length!==2||!acceptsHeader(String(pair[0]).toLowerCase())||typeof pair[1]!=='string'||/[\r\n]/.test(pair[1])) throw Error('auth.provider.invalid_header'); headers[pair[0]]=pair[1]; }
      url=parsed.href; method=payload.method;
    } else {
      if(!Object.hasOwn(routes,payload.route)) throw Error('auth.provider.unknown_route');
      [url,method]=routes[payload.route];
      if(['models','responses','chat','codex_models','codex_responses'].includes(payload.route)) {
        if(typeof payload.token!=='string'||!payload.token||/[\r\n]/.test(payload.token)) throw Error('auth.oauth.incomplete_token');
        headers.Authorization='Bearer '+payload.token;
      }
      if(payload.account_id) { if(/[\r\n]/.test(payload.account_id)) throw Error('auth.provider.invalid_account'); headers['ChatGPT-Account-Id']=payload.account_id; }
      if(['token','codex_token'].includes(payload.route)) headers['Content-Type']='application/x-www-form-urlencoded';
      if(['responses','chat','codex_responses'].includes(payload.route)) headers['Content-Type']='application/json';
    }
    const stream=rpc||['responses','chat','codex_responses'].includes(payload.route)||(payload.route==='provider'&&payload.stream===true);
    let offset=0, ready=false, finished=false, queue=[], waiting=false, failed=false;
    const flush=()=>{if(!waiting)return;if(queue.length){waiting=false;send({type:'chunk',bytes:queue.shift(),done:false});}else if(finished){waiting=false;send({type:'chunk',done:true});}};
    const redirected = response => { const final=finalUrlOf(response); return final && final!==url; };
    const preserveStatus = payload.route==='provider' && payload.preserve_status===true;
    const chunk = response => {
      if(failed)return;
      if(rpc){
        if(response.status<200||response.status>=300)return;
        if(!ready){
          const final=finalUrlOf(response);
          if(!final || final !== url){
            failed=true;
            send({error:'auth.proxy.guest_redirect'});
            state.abort?.abort?.();
            return;
          }
          const exposed = new Set(['content-type','acp-connection-id','mcp-session-id']);
          const responseHeaders = String(response.responseHeaders || '').split(/\r?\n/).flatMap(line=>{
            const colon=line.indexOf(':');
            const name=line.slice(0,colon).trim().toLowerCase();
            return colon>0 && exposed.has(name) ? [[name,line.slice(colon+1).trim()]] : [];
          });
          ready=true;
          send({type:'ready',url:final,status:response.status,headers:responseHeaders});
        }
      }else{
        if(redirected(response)){state.abort?.abort?.();send({error:'auth.proxy.network_error'});return;}
        if(!preserveStatus && (response.status<200||response.status>=300))return;
        if(!ready){ready=true;send(preserveStatus
          ? {type:'ready',status:response.status,headers:String(response.responseHeaders||'')
              .split(/\r?\n/).map(line=>{const at=line.indexOf(':');
                return at<1?null:[line.slice(0,at).trim().toLowerCase(),line.slice(at+1).trim()];})
              .filter(pair=>pair && ['accept-ranges','content-encoding','content-length','content-range','content-type','etag','last-modified','www-authenticate','docker-content-digest','docker-distribution-api-version','retry-after'].includes(pair[0]))}
          : {type:'ready'});}
      }
      const text=response.responseText || '';
      let end=text.length;
      if(end>offset && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
      if(end>offset){queue.push(Array.from(new TextEncoder().encode(text.slice(offset,end))));offset=end;flush();}
    };
    state.pull=()=>{waiting=true;flush();};
    state.abort=bridgeXHR({url,method,headers,data:method==='POST'?body:undefined,anonymous:true,nocache:true,redirect:'error',
      onprogress:r=>{
        // Some managers send progress counters before the response metadata.
        // Wait for a verifiable URL. Completion still requires a matching URL.
        if(stream && (!rpc || finalUrlOf(r)))chunk(r);
      },
      onload:r=>{if(!rpc&&redirected(r)){send({error:'auth.proxy.network_error'});return;} if(!preserveStatus && (r.status<200||r.status>=300)){send({error:`auth.proxy.http_error:${r.status}`,status:r.status});return;} if(stream){chunk(r);finished=true;flush();}else {try{send({type:'result',value:JSON.parse(r.responseText)});}catch{send({error:'auth.proxy.invalid_json'});}}},
      onerror:()=>send({error:'auth.proxy.network_error'}),ontimeout:()=>send({error:'auth.proxy.timeout'}), timeout:180000});
  }
  connectHandler = event => {
    const port=event.ports[0], state={closed:false}, locale=['en','zh-Hant'].includes(event.data.locale) ? event.data.locale : zh ? 'zh-Hant' : 'en';
    const send=message=>{if(!state.closed)port.postMessage(message);};
    let started=false;
    port.onmessage=({data})=>{
      if(data.type==='ping')return;
      if(data.type==='cancel'){state.closed=true;state.abort?.abort?.();port.close();return;}
      if(data.type==='pull'){state.pull?.();return;}
      if(started){send({error:'auth.bridge.duplicate_request'});return;} started=true;
      const step=stage=>{if(data.diagnostics===1 && !state.closed)try{port.postMessage({type:'diagnostic-v1',stage});}catch{}};
      Promise.resolve().then(async()=>{
        if(data.type==='probe'){
          step('identity-check');
          send({type:'result',value:{http:typeof xhrApi==='function',rpcHttp:typeof xhrApi==='function',artifact:typeof xhrApi==='function',guestHttp:typeof xhrApi==='function' && guestRedirectSafe,browser:(await browser({op:'capabilities',turn:'00000000000000000000000000000000',session:'companion-probe'},()=>false)).available===true,background:'host-page',identity:companionIdentity()}});
        }else if(data.type==='login'){
          step('oauth-dispatch');send({type:'result',value:await login(data.payload,send,()=>state.closed,locale)});
        }else if(data.type==='http'){
          step('http-dispatch');
          let received=false;
          openHttp(data.payload,message=>{
            if(!received && (message.type==='ready'||message.type==='result')){received=true;step('http-response');}
            send(message);
          },state);
        }else if(data.type==='browser'){
          step('browser-dispatch');send({type:'result',value:await browser(data.payload,()=>state.closed,data.diagnostics===1?step:undefined)});
        }else throw Error('auth.bridge.unknown_operation');
      }).catch(e=>send({error:e.message}));
    };
    port.start();send({type:'connected'});
  };
  for (const event of pendingConnects.splice(0)) connectHandler(event);
})();
