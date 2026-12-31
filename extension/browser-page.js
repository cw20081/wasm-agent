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
