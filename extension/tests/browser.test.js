import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {webcrypto} from 'node:crypto';
import vm from 'node:vm';

test('browser page binds one action to the observed document and rejects a replay', async () => {
  const script = await readFile(new URL('../browser-page.js', import.meta.url), 'utf8');
  let scrolled = 0;
  const sandbox = {
    crypto:webcrypto, URL, innerWidth:800, innerHeight:600, scrollX:0, scrollY:0,
    location:{origin:'https://site.example', pathname:'/schedule', href:'https://site.example/schedule?private=1', assign(url) { this.href=url; }},
    document:{body:{}, title:'Schedule', createTreeWalker:() => ({nextNode:() => null})},
    window:{scrollBy:({top}) => { scrolled += top; }, addEventListener() {}},
  };
  vm.runInNewContext(script,sandbox);
  const page = sandbox.createWasmAgentBrowserPage({describeNavigation:true});
  const take = () => page(5,'snapshot');
  const make = binding => ({version:1,request_id:'request1',binding,action:{type:'scroll',x:0,y:50}});
  const snapshot = take();
  assert.equal(snapshot.viewport.width,800);
  assert.equal(snapshot.url,'https://site.example/schedule');
  const req = make(snapshot.binding);
  assert.throws(() => page(6,'action',{request:req}), /STALE_SNAPSHOT/);
  assert.equal(page(5,'action',{request:req}).success,true);
  assert.equal(scrolled,50);
  assert.throws(() => page(5,'action',{request:req}), /STALE_SNAPSHOT/);
  const next = make(take().binding);
  sandbox.location.href += '&updated=1';
  assert.throws(() => page(5,'action',{request:next}), /STALE_SNAPSHOT/);
  next.binding = take().binding;
  next.action = {type:'navigate',url:'https://other.example/'};
  assert.throws(() => page(5,'action',{request:next}), /CROSS_ORIGIN_NAVIGATION/);
  const chromePage = sandbox.createWasmAgentBrowserPage({crossOrigin:true});
  next.binding = chromePage(5,'snapshot').binding;
  assert.equal(chromePage(5,'action',{request:next}).success,true);
  assert.equal(sandbox.location.href,'https://other.example/');
  assert.equal(scrolled,50);
});

test('Chrome opens a background tab, follows its new origin, and resumes its ID across turns', async () => {
  let connect, failPopup = false;
  const local = {}, session = {};
  const tab = {id:20,url:'https://site.example/',lastAccessed:20};
  const other = {id:21,url:'https://older.example/',lastAccessed:10};
  const ops = [], updates = [], windowUpdates = [];
  const closed = [];
  const opened = {id:22,windowId:3,url:'https://search.example/'};
  const turns = ['0123456789abcdef0123456789abcdef', 'abcdef0123456789abcdef0123456789'];
  const event = register => ({addListener:register});
  const storage = map => ({
    async get(key) { return key === null ? {...map} : {[key]:map[key]}; },
    async set(entries) { Object.assign(map,entries); },
    async remove(key) { for (const name of [key].flat()) delete map[name]; },
  });
  globalThis.chrome = {
    runtime:{
      id:'companion',getURL:path => 'chrome-extension://companion/' + path,
      onConnect:event(fn => {connect=fn;}),onStartup:event(()=>{}),
    },
    webRequest:{onBeforeRequest:event(()=>{})},
    tabs:{
      async query(options) { assert.equal(options.windowId,3); return [other,tab]; },
      async create(options) { assert.deepEqual(options,{url:'about:blank',active:false}); return opened; },
      async update(id,options) { assert.equal(id,opened.id); updates.push(options); opened.url=options.url; return {...opened,windowId:3}; },
      async remove(id) { closed.push(id); },
      async get(id) { return id === opened.id ? opened : tab; }, onRemoved:event(()=>{}),onUpdated:event(()=>{}),
      async sendMessage(id,message,options) {
        ops.push({op:message.op, id, origin:message.origin});
        assert.equal(options.frameId,0);
        return {value:{available:true,version:1,actions:['click'],reason:null}};
      },
    },
    windows:{async create(options) { if(failPopup) throw Error('popup unsupported'); assert.deepEqual(options,{url:'about:blank',type:'popup',width:900,height:720,incognito:false,focused:false}); return {tabs:[opened]}; }, async update(id,options) { windowUpdates.push({id,options}); }},
    storage:{local:storage(local),session:storage(session)},
  };
  local.appOrigins = [];
  try {
    await import('../background.js');
    const appOrigin = 'http://localhost:8080';
    let tracing=false;const stages=[];
    const request = (op, request, turn = turns[0], window_options = {}) => new Promise(resolve => {
      let receive;
      connect({
        name:'wasm-agent-plan-v1',sender:{id:'companion',url:appOrigin+'/',frameId:0,tab:{id:2,windowId:3}},
        onDisconnect:event(()=>{}),onMessage:event(fn => {receive=fn;}),
        // 'connected' is the post-authorization handshake, not the result.
        postMessage:message => { if(message.type==='diagnostic-v1'){stages.push(message.stage);return;}if (message.type !== 'connected') resolve(message); },
      });
      receive({type:'browser',...(tracing?{diagnostics:1}:{}),payload:{op,turn,session:'conversation',request,window_options}});
    });
    local.browserControl = {paused:true,epoch:'human'};
    assert.equal((await request('open',{url:opened.url})).error,'BROWSER_CONTROL_PAUSED');
    assert.equal((await request('snapshot')).error,'BROWSER_CONTROL_PAUSED');
    const {custodianBrowserCall}=await import('../custodian.js');
    await assert.rejects(custodianBrowserCall({op:'open',ticketId:'scheduled'}),/BROWSER_CONTROL_PAUSED/);
    local.browserControl = {paused:false,epoch:'returned'};
    assert.equal((await request('inspect_open',{url:opened.url})).value.risk,null);
    assert.deepEqual(stages,[]);tracing=true;
    assert.equal((await request('open',{url:opened.url})).value.tab_id,22);
    assert.equal((await request('snapshot')).type,'result');
    assert.deepEqual(stages,['browser-dispatch','browser-target-opened','browser-dispatch','browser-target-ready']);tracing=false;
    opened.url = 'https://booking.example/';
    assert.equal((await request('snapshot')).type,'result');
    const old = {request:{binding:{tab_id:22,origin:'https://search.example'},action:{type:'scroll'}}};
    assert.equal((await request('action',old)).error,'STALE_SNAPSHOT');
    await request('end');
    assert.deepEqual(closed,[22]);
    assert.equal((await request('snapshot',undefined,turns[1])).type,'result');
    await request('end',undefined,turns[1]);
    assert.deepEqual(closed,[22]); // A user-owned tab must remain open.
    assert.deepEqual(ops,[
      {op:'snapshot',id:22,origin:'https://search.example'},
      {op:'snapshot',id:22,origin:'https://booking.example'},
      {op:'end',id:22,origin:'https://booking.example'},
      {op:'snapshot',id:20,origin:'https://site.example'},
      {op:'end',id:20,origin:'https://site.example'},
    ]);
    assert.deepEqual(Object.keys(session),['browserPopupGuardV1']);
    assert.deepEqual(session.browserPopupGuardV1.tabs,{});
    failPopup=true;opened.url='https://search.example/';
    assert.equal((await request('open',{url:opened.url})).value.tab_id,22);
    assert.equal((await request('open',{url:opened.url})).value.tab_id,22);
    assert.deepEqual(updates.at(-1),{url:opened.url});
    assert.deepEqual(windowUpdates,[]);
    assert.equal((await request('open',{url:opened.url},turns[0],{foreground:true})).value.tab_id,22);
    assert.deepEqual(updates.at(-1),{url:opened.url,active:true});
    assert.deepEqual(windowUpdates,[{id:3,options:{focused:true}}]);
    await request('end');assert.deepEqual(closed,[22,22]);
  } finally { delete globalThis.chrome; }
});

test('live risk check allows ordinary search and stops contact and checkout actions', async () => {
  const script = await readFile(new URL('../browser-page.js', import.meta.url), 'utf8');
  class Control {
    constructor(name, type, form, attrs = {}) { Object.assign(this,{name:'', tagName:'BUTTON', textContent:name, type, form, isConnected:true, attrs}); }
    getAttribute(name) { return this.attrs[name] ?? null; }
    hasAttribute(name) { return name in this.attrs; }
    getBoundingClientRect() { return {top:5,left:5,right:30,bottom:30,width:25,height:25}; }
    matches(selector) {
      if (selector.startsWith('a[')) return true;
      if (selector === ':disabled') return !!this.attrs.disabled;
      if (selector.startsWith('input:not([type])')) return this.tagName === 'INPUT' && ['text','search','email','tel'].includes(this.type);
      if (selector.startsWith('input[type=password]')) return this.tagName === 'INPUT' && ['password','file','hidden'].includes(this.type);
      return this.type === 'submit' && selector.includes('button[type=submit]');
    }
    closest() { return null; }
    contains(node) { return node === this; }
    click() { ++this.clicks; }
    clicks = 0;
  }
  const form = {action:'https://site.example/search',method:'get',elements:[]};
  const search = new Control('Search', 'submit', form);
  const payment = new Control('Confirm order', 'button');
  const contact = new Control('Submit', 'submit', {action:'https://site.example/contact',method:'post',elements:[
    Object.assign(new Control('Email address', 'text'), {name:'email',tagName:'INPUT'})
  ]});
  const presetSearch = new Control('Search', 'submit',
    {action:'https://site.example/collect?preset=formquery',method:'get',elements:[]});
  // formaction="" submits to the document URL (here carrying a query),
  // not to form.action; the IDL formAction is what the browser resolves.
  const emptyFormaction = new Control('Search', 'submit', form, {formaction:''});
  emptyFormaction.formAction = 'https://site.example/checkout?preset=docquery';
  // Relative formaction resolves against <base href>, not location.
  const baseFormaction = new Control('Search', 'submit', form, {formaction:'/search'});
  baseFormaction.formAction = 'https://evil.example/search?preset=basequery';
  const field = (name, type, value, attrs = {}) => Object.assign(
    new Control('', type, null, attrs), {tagName:'INPUT', name, value});
  const normalQuery = field('q','search','garden flowers');
  const disabledDefault = field('category','hidden','flowers',{disabled:true});
  const uncheckedFilter = field('category','checkbox','flowers');
  const harmlessSearchForm = {method:'get',action:form.action,elements:[normalQuery, disabledDefault, uncheckedFilter, field('', 'hidden','unused')]};
  const normalSearch = new Control('Search','submit',harmlessSearchForm);
  const extraSearch = new Control('Search','submit',{...harmlessSearchForm,elements:[normalQuery,field('category','hidden','flowers')]});
  const postSearch = Object.assign(new Control('Search','submit',harmlessSearchForm,{formmethod:'post'}), {formMethod:'post'});
  const getSearch = Object.assign(new Control('Search','submit',{...harmlessSearchForm,method:'post'},{formmethod:'get'}), {formMethod:'get'});
  const accessibleBooking = new Control('Booking action','button',null,{'aria-label':'Book now'});
  const visibleBooking = new Control('Book now','button',null,{'aria-label':'Reservation action'});
  const associatedContact = Object.assign(field('detail','text',''), {
    labels:[{textContent:'Phone',innerText:'Phone'}], type:'text', attrs:{'aria-label':'Details'}
  });
  const controls = [search, payment, contact, presetSearch, emptyFormaction, baseFormaction,
    normalSearch, extraSearch, postSearch, getSearch, accessibleBooking, visibleBooking, associatedContact,
    new Control('Search','submit',{...harmlessSearchForm,elements:[normalQuery,Object.assign(new Control('', '', null), {tagName:'CATALOG-FILTER',name:undefined})]})];
  let focused;
  const sandbox = {
    crypto:webcrypto, URL, innerWidth:800, innerHeight:600, scrollX:0, scrollY:0,
    HTMLInputElement:class { static [Symbol.hasInstance](value) { return value?.tagName === 'INPUT'; } },
    HTMLTextAreaElement:class {}, HTMLAnchorElement:class {}, HTMLSelectElement:class {},
    getComputedStyle:() => ({visibility:'visible',opacity:'1'}),
    location:{origin:'https://site.example', pathname:'/', href:'https://site.example/'},
    document:{body:{}, title:'Form', baseURI:'https://evil.example/', elementFromPoint:() => focused, createTreeWalker() {
      const iterator = controls.values();
      return {nextNode:() => iterator.next().value};
    }},
    window:{addEventListener() {}},
  };
  vm.runInNewContext(script,sandbox);
  const page = sandbox.createWasmAgentBrowserPage({describeNavigation:true});
  function attempt(node, el) {
    focused = el;
    return {request:{version:1,request_id:'r',binding:page(42,'snapshot').binding,action:{type:'click',node}}};
  }
  const quick = attempt('n1',search);
  assert.equal(page(42,'inspect',quick).risk,null);
  assert.equal(page(42,'action',quick).success,true);
  assert.equal(search.clicks,1);
  // A "Search" button does not exempt a form destination that already
  // carries a query: link/navigate targets with a query card, and the
  // form destination gets the same check.
  const preset = attempt('n4',presetSearch);
  assert.equal(page(42,'inspect',preset).risk,'personal_data');
  assert.throws(() => page(42,'action',preset), /BROWSER_CONFIRMATION_REQUIRED/);
  assert.equal(presetSearch.clicks,0);
  assert.equal(page(42,'action',{...preset, approved_risk:'personal_data'}).success,true);
  const emptyDest = attempt('n5',emptyFormaction);
  assert.equal(page(42,'inspect',emptyDest).risk,'transaction');
  assert.throws(() => page(42,'action',emptyDest), /BROWSER_CONFIRMATION_REQUIRED/);
  const baseDest = attempt('n6',baseFormaction);
  assert.equal(page(42,'inspect',baseDest).risk,'personal_data');
  assert.equal(page(42,'inspect',baseDest).destination,'https://evil.example/search?preset=basequery');
  const buy = attempt('n2',payment);
  assert.equal(page(42,'inspect',buy).risk,'transaction');
  assert.throws(() => page(42,'action',buy), /BROWSER_CONFIRMATION_REQUIRED/);
  assert.equal(payment.clicks,0);
  assert.equal(page(42,'action',{...buy, approved_risk:'transaction'}).success,true);
  const send = attempt('n3',contact);
  assert.equal(page(42,'inspect',send).risk,'personal_data');
  assert.throws(() => page(42,'action',send), /BROWSER_CONFIRMATION_REQUIRED/);
  assert.equal(page(42,'inspect',attempt('n2',payment),undefined,{enabled:false}).risk,null);
  assert.equal(page(42,'action',attempt('n2',payment),undefined,{enabled:false}).success,true);
  const custom = {enabled:true,transaction:'specialword',transactionExact:'^nevermatch$'};
  assert.equal(page(42,'inspect',attempt('n2',payment),undefined,custom).risk,null);
  payment.textContent = 'specialword';
  assert.equal(page(42,'inspect',attempt('n2',payment),undefined,custom).risk,'transaction');
  assert.equal(sandbox.wasmAgentBrowserNavigationRisk(new URL('https://site.example/?x=1'), {enabled:false}),null);
  assert.equal(sandbox.wasmAgentBrowserNavigationRisk(new URL('https://site.example/specialword'), custom),'transaction');
  // Read-only risk checks for ordinary typed queries, form defaults,
  // submitter overrides, and multiple legitimate descriptions.
  assert.equal(page(42,'inspect',attempt('n7',normalSearch)).risk,null);
  const extra = attempt('n8',extraSearch);
  assert.deepEqual(Object.keys(page(42,'inspect',extra)).sort(),['destination','risk']);
  assert.equal(page(42,'inspect',extra).risk,'personal_data');
  assert.equal(page(42,'inspect',attempt('n9',postSearch)).risk,'submission');
  assert.equal(page(42,'inspect',attempt('n10',getSearch)).risk,null);
  assert.equal(page(42,'inspect',attempt('n11',accessibleBooking)).risk,'transaction');
  assert.equal(page(42,'inspect',attempt('n12',visibleBooking)).risk,'transaction');
  const fill = attempt('n13',associatedContact);
  fill.request.action = {type:'fill',node:'n13',value:'example'};
  assert.equal(page(42,'inspect',fill).risk,'personal_data');
  assert.equal(page(42,'inspect',attempt('n14',controls[13])).risk,'personal_data');
});

test('target frame clears only when its controlling turn ends', async () => {
  const script = await readFile(new URL('../browser-target.js', import.meta.url), 'utf8');
  let receive, frame;
  const styles = new Map();
  const window = {addEventListener() {}};
  window.self = window.top = window;
  const context = vm.createContext({
    window, location:{origin:'https://site.example'},
    chrome:{runtime:{id:'companion',onMessage:{addListener(fn) { receive = fn; }}},storage:{local:{async get(){return {};}}}},
    setTimeout:() => 1, clearTimeout() {},
    document:{
      createElement:() => ({dataset:{},setAttribute() {},style:{setProperty(key,value) { styles.set(key,value); }},
        remove() { this.isConnected = false; }}),
      documentElement:{append(el) { frame = el; el.isConnected = true; }},
    },
  });
  vm.runInContext(await readFile(new URL('../browser-page.js', import.meta.url), 'utf8'), context);
  context.createWasmAgentBrowserPage = () => (_id, op) => op;
  vm.runInContext(script, context);
  const call = (op,owner) => new Promise(resolve => receive({type:'wasm-agent-browser-target-v1',origin:'https://site.example',op,owner},
    {id:'companion'},resolve));
  await call('snapshot','turn-1');
  assert.equal(frame.isConnected,true);
  assert.equal(styles.get('pointer-events'),'none');
  await call('end','old-turn');
  assert.equal(frame.isConnected,true);
  await call('end','turn-1');
  assert.equal(frame.isConnected,false);
});

test('Chrome keeps ordinary target=_blank result links in its controlled tab', async () => {
  const script = await readFile(new URL('../browser-page.js', import.meta.url), 'utf8');
  const attrs = new Map([['target','_blank']]);
  class Anchor {
    tagName = 'A';
    localName = 'a';
    textContent = 'Official website';
    isConnected = true;
    href = 'https://site.example/';
    getBoundingClientRect() { return {top:5,left:5,right:30,bottom:30,width:25,height:25}; }
    matches(selector) { return selector.startsWith('a['); }
    closest() { return null; }
    contains(node) { return node === this; }
    getAttribute(name) { return attrs.get(name) ?? null; }
    hasAttribute(name) { return attrs.has(name); }
    setAttribute(name,value) { attrs.set(name,value); }
    removeAttribute(name) { attrs.delete(name); }
    click() { assert.equal(this.getAttribute('target'),'_self'); }
  }
  const el = new Anchor();
  const sandbox = {
    crypto:webcrypto, URL, innerWidth:800, innerHeight:600, scrollX:0, scrollY:0,
    HTMLAnchorElement:Anchor, HTMLInputElement:class {}, HTMLSelectElement:class {},
    getComputedStyle:() => ({visibility:'visible',opacity:'1'}),
    location:{origin:'https://search.example', pathname:'/', href:'https://search.example/'},
    document:{body:{}, title:'Search results', elementFromPoint:() => el, createTreeWalker() {
      const iterator = [el].values();
      return {nextNode:() => iterator.next().value};
    }},
    window:{addEventListener() {}},
  };
  vm.runInNewContext(script,sandbox);
  const page = sandbox.createWasmAgentBrowserPage({crossOrigin:true,describeNavigation:true});
  const {binding} = page(42,'snapshot');
  const req = {request:{version:1,request_id:'r',binding,action:{type:'click',node:'n1'}}};
  // Inspect describes the click destination so the agent-side
  // stranger-origin gate can check it before approval.
  const inspected=page(42,'inspect',req);assert.equal(inspected.risk,null);assert.equal(inspected.destination,'https://site.example/');
  assert.equal(page(42,'action',req).success,true);
  assert.equal(el.getAttribute('target'),'_blank');
});

test('invalid action values do not consume the snapshot lease; inspect validates', async () => {
  const script = await readFile(new URL('../browser-page.js', import.meta.url), 'utf8');
  let backed = 0;
  const sandbox = {
    crypto:webcrypto, URL, innerWidth:800, innerHeight:600, scrollX:0, scrollY:0,
    history:{back() { backed++; }},
    location:{origin:'https://site.example', pathname:'/', href:'https://site.example/',
      assign(url) { this.href=url; }},
    document:{body:{}, title:'Page', createTreeWalker:() => ({nextNode:() => null})},
    window:{scrollBy() {}, addEventListener() {}},
  };
  vm.runInNewContext(script,sandbox);
  const page = sandbox.createWasmAgentBrowserPage({crossOrigin:true});
  assert.ok(page(5,'capabilities').actions.includes('back'));
  const binding = page(5,'snapshot').binding;
  const make = action => ({request:{version:1,request_id:'r',binding,action}});
  // Invalid scroll / navigate are refused without consuming the lease.
  assert.throws(() => page(5,'action',make({type:'scroll',x:0,y:99999})), /INVALID_SCROLL/);
  assert.throws(() => page(5,'inspect',make({type:'navigate',url:'/relative'})),
    /INVALID_NAVIGATION_URL/);
  assert.throws(() => page(5,'action',make({type:'navigate',url:'javascript:alert(1)'})),
    /INVALID_NAVIGATION_URL/);
  // Back needs confirmation (unknown destination), then executes once.
  assert.equal(page(5,'inspect',make({type:'back'})).risk, 'personal_data');
  assert.throws(() => page(5,'action',make({type:'back'})), /BROWSER_CONFIRMATION_REQUIRED/);
  assert.equal(page(5,'action',{...make({type:'back'}), approved_risk:'personal_data'}).success, true);
  assert.equal(backed, 1);
  assert.throws(() => page(5,'action',{...make({type:'back'}), approved_risk:'personal_data'}),
    /STALE_SNAPSHOT/);
  // Scoped (background ticket) sessions cannot go back to an unknown origin.
  const scoped = sandbox.createWasmAgentBrowserPage({crossOrigin:true});
  const scopedBinding = scoped(5,'snapshot').binding;
  assert.throws(() => scoped(5,'action',
    {request:{version:1,request_id:'r',binding:scopedBinding,action:{type:'back'}},
     approved_risk:'personal_data'}, ['https://site.example']),
    /BG_NETWORK_AUTHORIZATION_REQUIRED/);
});
