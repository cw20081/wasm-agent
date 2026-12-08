// guest-tls.mjs — adapter: wasm-bindgen GuestTls class -> API-CONTRACT.md
// `createTlsTerminator()` factory shape (the shape probe/terminal-probe.html
// wires against; see the "TLS-TERMINATOR SWAP POINT" comment there).
//
// Swap procedure for the JS lane (probe/terminal-probe.html):
//   1. At page load, BEFORE the first `createTlsTerminator()` call:
//        import { initGuestTls } from '<path>/guest-tls.mjs';
//        await initGuestTls();            // fetches + instantiates the .wasm
//   2. Replace the inline stub `createTlsTerminator` with:
//        import { createTlsTerminator } from '<path>/guest-tls.mjs';
//      Nothing else in the 443 branch changes: same factory, same methods,
//      same FeedResult shape, same 32-session cap, same close/destroy split.
//   3. esbuild: keep `pkg-web/guest_tls_bg.wasm` next to the bundle (the
//      generated glue fetches it relative to guest_tls.js), or bundle with
//      `--loader:.wasm=file` / `--loader:.wasm=binary` as appropriate.
//
// CA flow (Plan A — in-WASM leaf signing, rcgen): the terminator needs the
// CA *key*, not just the cert. Two supported flows:
//   (a) Module-owned CA: `t.createCa()` generates a CA in-WASM and returns
//       its PEM; hand that PEM to the host for guest provisioning, and
//       persist `t.caKeyPem()` in OPFS for later `setCa()` restores.
//   (b) Host-owned CA: the host delivers cert+key PEMs (extend
//       `guestNet.ca()` to return the key, or a new op) and the frame calls
//       `t.setCa(certPem, keyPem)`.
//   The probe's current preload calls `setCa(r.pem)` with cert only — under
//   the real module that throws (see setCa below); switch the preload to
//   (a) or (b) when landing the swap. Never deliver the key to the guest;
//   the guest only ever receives the CA *certificate* PEM.

import init, { GuestTls } from './pkg-web/guest_tls.js';

const MAX_SESSIONS = 32;

let inited = false;

/** Fetch + instantiate the WASM module. Call once at page load.
 *  `wasmInput` is optional: pass the .wasm bytes (Uint8Array/ArrayBuffer/
 *  Response/WebAssembly.Module — wasm-bindgen InitInput) when the glue
 *  cannot fetch it by relative URL itself, e.g. inside the plugin frame
 *  where import.meta.url is a blob: URL. Omit it for the default path
 *  (glue fetches guest_tls_bg.wasm relative to guest_tls.js). */
export async function initGuestTls(wasmInput) {
  if (!inited) {
    await init(wasmInput);
    inited = true;
  }
}

/**
 * Create one TLS terminator (one CA per terminator instance; one instance
 * serves all guest connections of a page). Throws if `initGuestTls()` has
 * not completed yet — the WASM must be instantiated before any GuestTls
 * can be constructed.
 */
export function createTlsTerminator() {
  if (!inited) {
    throw new Error(
      'guest-tls: call await initGuestTls() once at page load before createTlsTerminator()',
    );
  }
  const tls = new GuestTls();

  return {
    engine: 'rustls',
    isStub: false,

    get caSet() {
      return tls.ca_pem() != null;
    },

    /** Generate a fresh MITM CA in-WASM (ECDSA P-256, 10y). Returns the CA cert PEM. */
    createCa() {
      return tls.create_ca();
    },

    /** Current CA certificate PEM (for guest provisioning), or null. */
    caPem() {
      return tls.ca_pem();
    },

    /** Current CA private key PEM (PKCS#8). Persist in OPFS; never send to the guest. */
    caKeyPem() {
      return tls.ca_key_pem();
    },

    /** Restrict servable SNI hostnames ([] = allow all). See API-CONTRACT.md. */
    setAllowlist(hosts) {
      tls.set_allowlist(hosts);
    },

    /**
     * Install a persisted CA. `keyPem` is REQUIRED (Plan A: leaves are
     * signed in-WASM, so the key must be present). Throws on bad PEMs or
     * when a CA is already installed.
     */
    setCa(certPem, keyPem) {
      if (typeof certPem !== 'string' || !certPem.includes('BEGIN CERTIFICATE')) {
        throw new Error('guest-tls setCa: not a PEM certificate');
      }
      if (!keyPem) {
        throw new Error(
          'guest-tls setCa: keyPem is required for in-WASM leaf signing (Plan A); ' +
            'use createCa() to generate a CA in-module, or deliver the key via guestNet.ca()',
        );
      }
      tls.set_ca(certPem, keyPem);
    },

    /** Open a TLS server connection for one guest TCP stream. Throws past 32 sessions. */
    newConnection() {
      if (tls.connection_count() >= MAX_SESSIONS) {
        throw new Error('too many TLS sessions');
      }
      return tls.new_connection();
    },

    /**
     * Feed guest bytes. Never throws on guest bytes: handshake/decrypt
     * failure is reported as `{ state: 'error', error }` (fatal alert bytes,
     * if any, are in `tlsOut` — always flush `tlsOut` before closing).
     */
    feed(id, bytes) {
      try {
        const r = tls.feed(id, bytes);
        return {
          tlsOut: r.tls_out,
          plaintext: r.plaintext,
          // rustls reports failures via `error` + state 'closed'; the
          // contract surface reports them as state 'error'.
          state: r.error ? 'error' : r.state,
          sni: r.sni ?? null,
          error: r.error ?? null,
        };
      } catch (e) {
        return {
          tlsOut: new Uint8Array(0),
          plaintext: new Uint8Array(0),
          state: 'error',
          sni: null,
          error: String(e?.message || e),
        };
      }
    },

    /** Encrypt broker plaintext. Unknown id / closed writer -> empty, no throw. */
    sendPlaintext(id, bytes) {
      try {
        return tls.send_plaintext(id, bytes);
      } catch {
        return new Uint8Array(0);
      }
    },

    /** Send close_notify; returns the bytes to flush. Frees the connection. */
    close(id) {
      let out = new Uint8Array(0);
      try {
        out = tls.close(id);
      } catch {
        /* unknown/closed: nothing to send */
      }
      try {
        tls.free_connection(id);
      } catch {
        /* already freed */
      }
      return out;
    },

    /** Release a connection immediately (guest destroy). Unknown id is a no-op. */
    destroy(id) {
      try {
        tls.free_connection(id);
      } catch {
        /* already freed */
      }
    },
  };
}
