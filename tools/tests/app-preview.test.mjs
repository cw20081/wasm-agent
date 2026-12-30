import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appStream,
  appPaths,
  htmlDocument,
  previewDocument,
  PREVIEW_SANDBOX,
} from '../../app/src-web/preview.mjs';

test('recognize complete HTML documents but leave examples and partial snippets alone', () => {
  assert(htmlDocument(' <!DOCTYPE html>\n<html lang="en"><button>Add</button></html>\n'));
  for (const s of [
    '<button>example</button>',
    '<html>incomplete',
    'example <html></html>',
    '<htmlish></html>',
  ])
    assert(!htmlDocument(s));
});
test('deduplicate successful outputs and never infer workspace reads from arbitrary paths', () => {
  const write = {
    kind: 'tool',
    status: 'completed',
    title: 'write_file',
    input: '{"path":"/workspace/apps/a.html"}',
  };
  const events = [
    ['text', '完成：apps/a.html。'],
    ['code', 'apps/採購 表.html'],
    ['open', 'pre'],
    ['text', 'apps/no.html'],
    ['close'],
  ];
  for (const path of [
    '../apps/file.html',
    'apps/../file.html',
    '/etc/a.html',
    'https://site/apps/file.html',
    'apps/secret.html.js',
    'apps/%2f.html',
  ])
    events.push(['code', path]);
  assert.deepEqual(appPaths(events, [write]), ['apps/a.html', 'apps/採購 表.html']);
  assert.deepEqual(appPaths([], [write]), ['apps/a.html']);
  assert.deepEqual(appPaths([], [{ ...write, status: 'failed' }]), []);
});
test('chat and editor share a scripts-only sandbox and enforce CSP before page content', () => {
  assert.equal(PREVIEW_SANDBOX, 'allow-scripts');
  const page = previewDocument('<!doctype html><script>test()</script>');
  assert(page.startsWith('<!doctype html><meta'));
  assert(page.indexOf("connect-src 'none'") < page.indexOf('<script>'));
  assert(page.includes("form-action 'none'") && page.includes("frame-src 'none'"));
});

test('do not put a streaming HTML response in a live region', () => {
  assert(appStream('```html\n<!doctype html>'));
  assert(!appStream('Show me an example of HTML.'));
});

test('explicit host opt-out alone permits native APIs and trusted origin; strict is default', async () => {
  const {appFrameMessage,appFramePolicy,PREVIEW_ALLOW}=await import('../../app/src-web/preview.mjs');
  const source='<html><script>test()</script></html>';
  for(const value of [undefined,null,0,'false',true]) {
    assert.equal(appFramePolicy(value).sandbox,PREVIEW_SANDBOX);
    assert.equal(appFramePolicy(value).allow,PREVIEW_ALLOW);
    assert.match(previewDocument(source,'',value),/connect-src 'none'/);
  }
  assert.deepEqual(appFramePolicy(false),{sandbox:undefined,allow:undefined});
  assert.equal(previewDocument(source,'',false),source);
  assert.match(previewDocument(source,'<script>bootstrap()</script>',false),/bootstrap\(\)/);
  const guest={}, frame={contentWindow:{},contentDocument:{querySelector:()=>({contentWindow:guest})}},other={},host='https://wasm-agent.test';
  for(const mode of [true,false]) {
    const origin=mode?'null':host, source=mode?guest:frame.contentWindow;
    assert(appFrameMessage({source,origin},frame,mode,host));
    assert(!appFrameMessage({source:other,origin},frame,mode,host));
    assert(!appFrameMessage({source,origin:mode?host:'null'},frame,mode,host));
    assert(!appFrameMessage({source,origin:'https://other.test'},frame,mode,host));
    assert(!appFrameMessage({source,origin},null,mode,host));
  }
});
