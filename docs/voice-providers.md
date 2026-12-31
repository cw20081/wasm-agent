# Voice providers

**Settings → LLM Providers → Voice providers** has independent speech-to-text
(STT) and text-to-speech (TTS) selectors. Changing one does not change the
other, the chat model, or System 1 routing. A new or upgraded Vault defaults
to Browser API for both. The shared composer (chat and App Designer) and
running Apps use these same routes. No extra service or model is downloaded
by opening settings. The language-aware routes can set a BCP47 default language (e.g.
`en-US` for English dictation with a Chinese UI). A running App can request
a lesson language explicitly; an empty preference follows the UI language.
OpenAI-compatible TTS has no language field: it follows the text, model and
voice, so this selector is hidden for that route. Speech recognition returns a transcript, **not** a
pronunciation or grammar score.

| Route | STT | TTS |
| --- | --- | --- |
| Browser API (default) | Platform SpeechRecognition, if supported. The browser may use its own online speech service. | System/browser speechSynthesis voices, if supported. |
| OpenAI-compatible | Full transcription endpoint (e.g. `https://api.openai.com/v1/audio/transcriptions`), model, optional speech API key. Multipart POST: model, language, 16 kHz mono PCM16 WAV file. Expects JSON `{"text":"…"}`. | Full speech endpoint (e.g. `https://api.openai.com/v1/audio/speech`), model, voice ID, optional speech API key. POST JSON: model, voice, input, response_format=mp3. Expects playable audio with an audio content type. |
| Installed plugin | User-selected, enabled compatible operation, pinned to its installed revision. Receives WAV, returns text. | Same pinning. Receives text and language, returns encoded audio. |

Custom capture uses the **host's microphone** only after the user starts a
recording. Stop to transcribe. Custom STT automatically stops after 20 seconds;
an aborted recording is discarded, including late microphone permission or
recognition results. No recording itself is persisted by the router. Text
inserted into a conversation or returned to an App is then governed by that
conversation or App. Select a plugin or endpoint whose privacy policy is
acceptable: a plugin may have its own user-granted network capabilities.

### Compatible endpoint transports

- Direct is the default; the endpoint must permit CORS (including requested
  headers and POST). Use HTTPS, except HTTP loopback for local inference.
- A current verified Extension or a compatible, verified Userscript manager
  can instead deliver the binary request through its `guest-http` capability.
  Choose it explicitly. This sends speech data and any configured speech key
  through the chosen companion. A companion with a key requires HTTPS;
  login/OAuth keys from the LLM profile are **not** borrowed. The userscript
  manager may buffer a response before returning it to the host.
- The selected destination and transport are fixed for an operation. No
  redirects, automatic transport switches or provider fallback. Browser
  permission errors, CORS failures, a stale plugin revision, or an unsupported
  codec are errors, not permission to send data elsewhere.
- Keys are stored in dedicated encrypted Vault records per speech direction;
  blank retains a key only at the same endpoint and transport. Use the remove
  checkbox to clear it. Provider changes invalidate pending confirmation.
  Both routes are restored on unlock and included in a settings/Vault backup.
- Custom TTS accepts up to 4096 characters per utterance. The host bounds
  incoming audio bytes (8 MiB remote; 8 MiB base64 plugin), uses the browser
  media decoder, and stops playback after 150 seconds. Autoplay policies,
  available codecs, microphone access, and site permissions still apply.
  A compatible endpoint or plugin is not bundled with the browser default.

### Plugin contract

For a headless v2 plugin, declare `js_transcribe` (or `transcribe`) and/or
`js_synthesize` (or `synthesize`). The UI only lists enabled packages having
a corresponding named operation. The existing registry and invocation path
checks input/output schemas, permission grants, and installed revision.

- STT input: `{audioBase64,mimeType:"audio/wav",language}`. The base64 field
  contains the entire PCM WAV (16 kHz, signed 16-bit little-endian, mono,
  ≤20s, no data-URI prefix); allow at least 853392 characters for a full
  recording. Output: `{text}`; additional documented fields are allowed by
  the plugin's schema and are not interpreted by the generic router.
- TTS input: `{text,language}`. Output: `{audioBase64,mimeType}` with a
  supported audio type such as `audio/wav` or `audio/mpeg`. The host never
  fetches an output URL.
- A Core WASM pointer-length plugin with one of the same operation names may
  instead take a UTF-8 JSON string in its existing `input` parameter and
  return a UTF-8 JSON string in the same shape. Its 1 MiB ABI limits still
  apply; don't embed large model weights in the speech request.
- Update, disable, uninstall, or removal of a selected plugin cannot silently
  bind a different package. Update requires a fresh selection in Settings.

For guest APIs and foreground consent, see the [App specification](SPEC.md).
