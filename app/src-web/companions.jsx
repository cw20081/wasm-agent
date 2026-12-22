import React,{useEffect,useRef,useState} from 'react';
import {unzipSync} from 'fflate';

export function useCompanions() {
  const [available,setAvailable] = useState(globalThis.wasmAgentCompanions || {});
  useEffect(()=>{
    const change = event=>setAvailable(event.detail);
    addEventListener('wasm-agent-companions',change);
    globalThis.wasmAgentProbeCompanions?.(true);
    return ()=>removeEventListener('wasm-agent-companions',change);
  },[]);
  return available;
}

export function rpcTransports(companions, tr) {
  return [
    {value:'direct',label:tr('ui.direct.4701e328')},
    ...['extension','userscript'].filter(kind=>companions?.[kind+'RpcHttp'])
      .map(value=>({value,label:value==='extension'?'Extension':'Userscript'})),
  ];
}

export function rpcTransportNotice(companions, tr) {
  const incompatible = ['extension','userscript']
    .filter(kind=>companions?.[kind] && !companions[kind+'RpcHttp'])
    .map(kind=>{
      const name = kind==='extension' ? 'Extension' : 'Userscript';
      const version = companions[kind+'Identity']?.version;
      return version ? name + ' ' + version : name;
    });
  if (incompatible.length) return tr('ui.rpc_companion.provider_only', {companions:incompatible.join(', ')});
  if (rpcTransports(companions,tr).length===1) return tr('ui.rpc_companion.required');
  return null;
}

const sha256Hex = async bytes => Array.from(
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
  byte => byte.toString(16).padStart(2, '0')).join('');

// Keep in sync with MASK_RE in tools/build-companion-manifest.py.
const MASK_RE = /^([ \t]*const (?:defaultAllowedOrigins|defaultTargetOrigins|allowedOrigins|targetOrigins) = ).*;$/gm;
export function normalizeUserscript(text) {
  const origins = [];
  for (const match of text.matchAll(/^[ \t]*const (?:defaultAllowedOrigins|defaultTargetOrigins|allowedOrigins|targetOrigins) = (\[.*\]);$/gm)) {
    try { origins.push(...JSON.parse(match[1].replaceAll("'", '"'))); } catch { /* not a literal list */ }
  }
  return {normalized: text.replace(MASK_RE, '$1/* masked by verifier */;'), origins};
}

// Verify a dropped companion file against the manifest built into the app.
// Extension packages (.xpi/.zip) are checked per shipped file inside the
// archive (store signature files under META-INF/ are ignored; the signature
// itself is Firefox/Chrome's job at install time). Userscripts are checked
// as a whole file, with the transition-period origin-line masking fallback.
// Returns {kind, native, customOrigins?, mismatches?, detail}.
export async function verifyCompanionFile(file, manifest = globalThis.wasmAgentCompanionManifest) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (!isZip) {
    const expected = manifest.userscript;
    const sha256 = await sha256Hex(bytes);
    const detail = {file: file.name, size: bytes.length, expectedSize: expected.package.size,
      sha256, expectedSha256: expected.package.sha256};
    if (bytes.length === expected.package.size && sha256 === expected.package.sha256)
      return {kind: 'userscript', native: true, detail};
    const {normalized, origins} = normalizeUserscript(new TextDecoder().decode(bytes));
    const normalizedBytes = new TextEncoder().encode(normalized);
    if (normalizedBytes.length === expected.normalized.size &&
        await sha256Hex(normalizedBytes) === expected.normalized.sha256)
      return {kind: 'userscript', native: true, customOrigins: origins, detail};
    return {kind: 'userscript', native: false, detail};
  }
  const expected = manifest.extension;
  // Canonical shared package plus browser-specific release variants
  // (Firefox .xpi and Chrome .zip). Each variant pins its own package
  // and shipped-file list because the Chrome manifest shape differs.
  const candidates = [expected, ...Object.values(expected.variants || {})];
  const sha256 = await sha256Hex(bytes);
  const exact = candidates.find(candidate =>
    bytes.length === candidate.package.size && sha256 === candidate.package.sha256);
  const detailFor = candidate => ({file: file.name, size: bytes.length,
    expectedSize: candidate.package.size, sha256,
    expectedSha256: candidate.package.sha256});
  if (exact) return {kind: 'extension', native: true, detail: detailFor(exact)};
  let archive;
  try { archive = unzipSync(bytes); } catch {
    return {kind: 'extension', native: false, detail: detailFor(expected)};
  }
  let best = null;
  for (const candidate of candidates) {
    const mismatches = [];
    const expectedPaths = new Set(candidate.files.map(entry => entry.path));
    for (const entry of candidate.files) {
      const data = archive[entry.path];
      if (!data || data.length !== entry.size || await sha256Hex(data) !== entry.sha256)
        mismatches.push(entry.path);
    }
    for (const path of Object.keys(archive)) {
      if (path.endsWith('/') || path.startsWith('META-INF/')) continue;
      // companion-identity.js is generated and excluded from the file list to
      // avoid a hash cycle; anything else unexpected is a mismatch.
      if (!expectedPaths.has(path) && path !== 'companion-identity.js') mismatches.push(path);
    }
    if (!best || mismatches.length < best.mismatches.length)
      best = {candidate, mismatches};
    if (mismatches.length === 0) break;
  }
  // A store-signed package is re-packed by AMO (deflated, META-INF/
  // signature files added), so its whole-file size/SHA-256 never equals
  // the pinned unsigned package; native is decided per shipped file
  // above. The Firefox package itself is a web-ext build and
  // manifest.json ships in AMO's serialization form, so signed shipped
  // files are byte-identical to the pins.
  const signed = Object.keys(archive).some(path => path.startsWith('META-INF/'));
  return {kind: 'extension', native: best.mismatches.length === 0, signed,
    mismatches: best.mismatches, detail: detailFor(best.candidate)};
}

export function CompanionSettings({tr}) {
  const available = useCompanions();
  const manifest = globalThis.wasmAgentCompanionManifest;
  const [result, setResult] = useState(null);
  const input = useRef(null);
  const verify = async file => { if (file) setResult(await verifyCompanionFile(file)); };
  const statusIds = {native: 'ui.companion.native', outdated: 'ui.companion.outdated',
    unknown: 'ui.companion.unknown', unverified: 'ui.companion.unverified'};
  const statusLabel = kind => !available[kind + 'Detected']
    ? tr('ui.companion.not_detected')
    : tr(statusIds[available[kind + 'Status']] || statusIds.unknown);
  // Explanations only help when nothing usable was detected or a
  // comparison failed; a native companion needs no wall of notes.
  const healthy = ['extension', 'userscript'].some(kind =>
    available[kind + 'Detected'] && available[kind + 'Status'] === 'native' &&
    available[kind + 'Identity']?.integrity !== false);
  const showNotes = !healthy || (result && !result.native);
  return <section className="settings-block" id="settings-companions">
    <h3>{tr('ui.companion.title')}</h3>
    {['extension', 'userscript'].map(kind => {
      const identity = available[kind + 'Identity'];
      const expected = manifest?.[kind];
      return <div key={kind}>
        <p><strong>{kind === 'extension' ? 'Extension' : 'Userscript'}</strong>: {statusLabel(kind)}
          {expected && <> · {tr('ui.companion.expected', {version: expected.version, buildHash: expected.buildHash.slice(0, 12)})}</>}
          {identity && <> · {tr('ui.companion.reported', {version: identity.version ?? '?', buildHash: String(identity.buildHash ?? '?').slice(0, 12)})}</>}
        </p>
        {identity?.integrity === false && <p role="alert">{tr('ui.companion.integrity_failed')}</p>}
        {available[kind + 'Detected'] && available[kind + 'Status'] === 'unknown' && <p>{tr('ui.companion.repair_hint')}</p>}
      </div>;
    })}
    {!available.extensionDetected && !available.userscriptDetected &&
      <p>{tr('ui.companion.not_detected_hint', {origin: location.origin})}</p>}
    {showNotes && <>
      <p>{tr('ui.companion.self_report_note')}</p>
      <p>{tr('ui.companion.update_hint')}</p>
    </>}
    <h4>{tr('ui.companion.verify_title')}</h4>
    {showNotes && <p>{tr('ui.companion.verify_hint')}</p>}
    <div id="companion-verify-drop"
      onDragOver={event => event.preventDefault()}
      onDrop={event => { event.preventDefault(); void verify(event.dataTransfer.files?.[0]); }}
      style={{border: '1px dashed currentColor', padding: '1em', borderRadius: '.5em'}}>
      <button type="button" onClick={() => input.current?.click()}>{tr('ui.companion.verify_choose')}</button>
      <input ref={input} id="companion-verify-file" type="file" accept=".xpi,.zip,.js" hidden
        onChange={event => void verify(event.target.files?.[0])} />
    </div>
    {result && <div role="status" id="companion-verify-result">
      <p>{result.native
        ? (result.customOrigins
          ? tr('ui.companion.verify_custom_origins', {origins: result.customOrigins.join(', ') || '-'})
          : tr(result.signed ? 'ui.companion.verify_native_signed' : 'ui.companion.verify_native'))
        : tr('ui.companion.verify_mismatch')}</p>
      <p>{tr('ui.companion.verify_detail', result.detail)}</p>
      {result.mismatches?.length > 0 &&
        <p>{tr('ui.companion.verify_file_mismatch', {files: result.mismatches.join(', ')})}</p>}
      {!result.native && <p>{tr('ui.companion.repair_hint')}</p>}
    </div>}
  </section>;
}
