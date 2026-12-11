// Voice input/output through the browser's Web Speech API. No audio leaves
// the device through wasm-agent itself, but note the platform reality:
// SpeechRecognition is Chromium-only today and Chrome sends audio to a
// Google speech service; Firefox does not expose it. speechSynthesis is
// available in both, with voices provided by the OS/browser. Everything
// here capability-detects and degrades to "unsupported" instead of faking it.

export function recognitionCtor(scope = globalThis) {
  return scope.SpeechRecognition || scope.webkitSpeechRecognition || null;
}

export function synthesisSupported(scope = globalThis) {
  return typeof scope.speechSynthesis?.speak === 'function'
    && typeof scope.SpeechSynthesisUtterance === 'function';
}

export function stripMarkdown(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/// Start one recognition session. Final transcripts go to onText; the
/// returned handle stops it. Returns null when unsupported.
export function startRecognition({lang = 'zh-TW', onText, onError, onEnd} = {}, scope = globalThis) {
  const Ctor = recognitionCtor(scope);
  if (!Ctor) return null;
  const recognition = new Ctor();
  recognition.lang = lang;
  recognition.interimResults = false;
  recognition.continuous = false;
  recognition.onresult = event => {
    let text = '';
    for (const result of event.results) {
      if (result.isFinal) text += result[0]?.transcript || '';
    }
    if (text.trim()) onText?.(text.trim());
  };
  recognition.onerror = event => onError?.(event.error || 'recognition-error');
  recognition.onend = () => onEnd?.();
  recognition.start();
  return {stop: () => { try { recognition.stop(); } catch { /* already stopped */ } }};
}

/// Speak text aloud; returns false when unsupported or nothing to say.
/// Long text is chunked because several engines truncate long utterances.
export function speak(text, {lang = 'zh-TW', onEnd} = {}, scope = globalThis) {
  if (!synthesisSupported(scope)) return false;
  const clean = stripMarkdown(text);
  if (!clean) return false;
  scope.speechSynthesis.cancel();
  const chunks = clean.match(/[^。！？.!?\n]{1,180}[。！？.!?]?/g) || [clean];
  chunks.forEach((chunk, index) => {
    const utterance = new scope.SpeechSynthesisUtterance(chunk);
    utterance.lang = lang;
    const voice = scope.speechSynthesis.getVoices?.()
      .find(v => v.lang?.toLowerCase().startsWith(lang.toLowerCase().slice(0, 2)));
    if (voice) utterance.voice = voice;
    if (index === chunks.length - 1 && onEnd) {
      utterance.onend = onEnd;
      utterance.onerror = onEnd;
    }
    scope.speechSynthesis.speak(utterance);
  });
  return true;
}

export function stopSpeaking(scope = globalThis) {
  scope.speechSynthesis?.cancel?.();
}

export function isSpeaking(scope = globalThis) {
  return !!scope.speechSynthesis?.speaking;
}
