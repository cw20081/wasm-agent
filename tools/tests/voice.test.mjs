// Voice helpers: capability detection, markdown stripping, recognition and
// synthesis wiring against fake browser scopes (no real audio in CI).
import assert from 'node:assert';
import {recognitionCtor, startRecognition, speak, stripMarkdown, synthesisSupported} from '../../app/src-web/voice.js';

assert.equal(stripMarkdown('# 標題\n\n**重點** [連結](https://x) `code`\n- 項目一'), '標題 重點 連結 code 項目一');
assert.equal(recognitionCtor({}), null);
assert.equal(synthesisSupported({}), false);
assert.equal(startRecognition({onText(){}}, {}), null);
assert.equal(speak('hello', {}, {}), false);

class FakeRecognition {
  start() { this.onresult({results: [Object.assign([{transcript: '你好世界'}], {isFinal: true})]}); this.onend(); }
  stop() {}
}
let heard = '';
const handle = startRecognition({lang: 'zh-TW', onText: t => { heard = t; }}, {SpeechRecognition: FakeRecognition});
assert.ok(handle); assert.equal(heard, '你好世界');

const spoken = [];
const scope = {
  SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
  speechSynthesis: {
    cancel() {}, getVoices: () => [{lang: 'zh-TW'}],
    speak(u) { spoken.push(u); u.onend?.(); },
  },
};
let ended = false;
assert.equal(speak('第一句。第二句！', {lang: 'zh-TW', onEnd: () => { ended = true; }}, scope), true);
assert.equal(spoken.length, 2);
assert.equal(spoken[0].voice.lang, 'zh-TW');
assert.equal(ended, true);
console.log('voice tests pass');
