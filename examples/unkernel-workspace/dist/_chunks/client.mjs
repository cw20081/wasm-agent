// client.mjs — WebRTC Tailscale client for unkernel (drop-in replacement
// for the SDK's DERP-only dist/_chunks/client.mjs).
//
// Same public surface as the original: TailscaleClient, tailscaleFromSpec,
// defaultDerpURL, TAILSCALE_MTU, TAILNET_RANGE, EXIT_FALLBACK_RESOLVERS.
// core.mjs loads this file with loadTailscale() (dynamic import) and only
// requires the module to export tailscaleFromSpec; createKernel's
// net.tailscale path then uses the NetTunnel interface (sendPacket,
// onPacket, routesIPv4, resolve, exitDNS, guestAddress, tunnelConfig,
// ipv4, mtu) exactly as it did with the original.
//
// Difference: the WireGuard + control + disco data plane is NOT re-implemented
// in JS. It is Dirk's Tailscale fork compiled to WASM
// (~/workspace/builds/main-webrtc.wasm, ts_* exports, see
// ~/workspace/tailscale-webrtc-test/WASMEXPORT.md), which does WireGuard in
// Go and carries packets over WebRTC DataChannels (signaling via
// disco-over-DERP, STUN from the DERP map). This file is a thin JS shell:
// it boots the Go runtime (wasm_exec.js, still required), drives the ts_*
// control/packet exports, and translates between the ts_* world and the
// NetTunnel contract.
//
// Notes / deliberate deviations from the original client:
// - There is no JS DERP client here: DERP is only used inside the Go WASM
//   for disco signaling. status().derp is [] and homeDERP is 0; the
//   authoritative P2P evidence is the DERP byte/packet delta at the DERP
//   server (steady state ~0 when packets flow over WebRTC).
// - The guest owns the tun, and the WASM tap demultiplexes inbound IPv4
//   by flow (see guestFlowOwnsInbound in wasm_export.go): packets for
//   flows the guest initiated go only to the guest, everything else only
//   to the Go side's local netstack. Either stack would RST a SYN-ACK
//   for a 4-tuple it doesn't own, so sharing would kill connections
//   both ways (guest TCP, and the node's own DoH dials — the old
//   ts_packet_steal(1) sledgehammer starved DoH the same way it saved
//   guest TCP). Do NOT re-enable steal here: while steal is on, the
//   local ts_fetch path and the dns.Manager's DoH dials starve.
//   This client never uses ts_fetch anyway, but guest DNS needs DoH.
// - state persistence: the "state" event carries the ts_state_save JSON
//   (a string), NOT the original ControlState object. Pass that string back
//   as spec.state (or {wasmState: <string>}) and it is restored with
//   ts_state_load before ts_init. An original ControlState object cannot be
//   consumed and is ignored (logged). The reference deployment runs
//   ephemeral:true with an authKey, so no state is needed across boots.
// - opts.fetch / opts.WebSocket / opts.derpURL / opts.onMapResponse have no
//   effect: the Go side uses the browser globals. opts.controlPublicKey is
//   likewise unused (the Go control client fetches the key itself).
// - DNS: exitDNS points at Quad100 (100.100.100.100:53), the node's own
//   resolver, instead of the netmap resolvers / 1.1.1.1+8.8.8.8 fallback.
//   The SDK forwards guest queries there as raw UDP packets; the WASM
//   side intercepts Quad100:53 in ts_packet_send and answers via the
//   node's dns.Manager (ExitDNS DoH to the exit node over the tailnet).
//   Forwarding to public resolvers through the exit node depends on the
//   exit node's UDP egress, which sandboxes block ("sendto: operation
//   not permitted"), so it always ended in SERVFAIL. sendPacket lets
//   Quad100 through although it is in the reserved list.
// - status().control is a ControlStatus string derived from the mapped
//   state; per-peer lastHandshake/txBytes/rxBytes are 0 (the ts_* API does
//   not expose them); peer ids are 1-based positions in the netmap (the
//   ts_netmap JSON has no numeric node id).
// - One client per page is the tested configuration (a second Go WASM
//   instance in the same page is untested).
// - wasmURL / wasmExecURL options (extra, ignored by the original) override
//   where main-webrtc.wasm / wasm_exec.js are loaded from; both default to
//   files next to this module (import.meta.url), which is how the plugin
//   frame's virtual URLs resolve them.

const TAILSCALE_MTU = 1280;
const TAILNET_RANGE = "100.64.0.0/10";
const EXIT_FALLBACK_RESOLVERS = ["1.1.1.1", "8.8.8.8"];
const TS_NET = "ts.net";
const GUEST_INTERFACE = "tailscale0";
const GATEWAY = "10.0.2.2";
const SCRIPT_TIMEOUT_MS = 45e3;
const PUMP_MS = 5;
const NETMAP_MS = 1000;
const STATE_SAVE_EVERY_TICKS = 5;
const PUMP_MAX = 64;

// ts_state() ints: 0 NoState, 1 InUseOtherUser, 2 NeedsLogin,
// 3 NeedsMachineAuth, 4 Stopped, 5 Starting, 6 Running.
const TS_STATE = ["idle", "needs-login", "needs-login", "needs-machine-auth", "stopped", "starting", "running"];
const CONTROL_STATUS = { "idle": "idle", "starting": "connecting", "needs-login": "needs-login", "needs-machine-auth": "needs-machine-auth", "running": "polling", "stopped": "stopped", "logged-out": "stopped" };

const DEFAULT_RESERVED = ["0.0.0.0/8", "127.0.0.0/8", "224.0.0.0/3", "169.254.0.0/16", "100.100.100.100/32", "10.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24"];

function parseIp4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s ?? "");
  if (!m) return null;
  const b = m.slice(1).map(Number);
  if (b.some((x) => x > 255)) return null;
  return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
}
function ip4str(n) { return `${(n >>> 24) & 255}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`; }
function parseRange4(s) {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(s ?? "");
  if (!m) return null;
  const lo = parseIp4(m[1]);
  const bits = Number(m[2]);
  if (lo === null || bits > 32) return null;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  if ((lo & mask) !== lo) return null;
  return { lo, hi: (lo | (~mask >>> 0)) >>> 0, bits };
}
const stripLen = (p) => String(p).replace(/\/\d+$/, "");
const fmtRange = (r) => `${ip4str(r.lo)}/${r.bits}`;
const nodeName = (n) => (n.name ?? "").replace(/\.$/, "") || (n.Name ?? "").replace(/\.$/, "") || "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

// ---------------------------------------------------------------------------
// GuestAddress: configures the guest's own tailscale0 interface by running
// `ip` commands in the guest (same scripts as the original client).
// ---------------------------------------------------------------------------
const ipv4Re = /^\d{1,3}(\.\d{1,3}){3}$/;
const prefixRe = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;
const same = (a, b) => a === b || (!!a && !!b && a.ipv4 === b.ipv4 && a.routes.join() === b.routes.join());
function configureScript(w) {
  if (!ipv4Re.test(w.ipv4) || !w.routes.every((r) => prefixRe.test(r))) throw new Error(`bad address or route: ${w.ipv4} ${w.routes.join(" ")}`);
  const dev = GUEST_INTERFACE;
  return [
    `ip link show ${dev} >/dev/null 2>&1 || ip link add ${dev} type dummy || exit 3`,
    `ip link set ${dev} up || exit 4`,
    `ip -4 addr flush dev ${dev}`,
    `ip addr add ${w.ipv4}/32 dev ${dev} || exit 5`,
    ...w.routes.map((r) => `ip route replace ${r} via ${GATEWAY} src ${w.ipv4} || exit 6`),
    `ip -4 addr show dev ${dev} | grep -q "inet ${w.ipv4}/32" || exit 7`,
  ].join("\n");
}
function removeScript() {
  return `ip link show ${GUEST_INTERFACE} >/dev/null 2>&1 || exit 0\nip link del ${GUEST_INTERFACE}`;
}
class GuestAddress {
  #exec; #log; #onChange;
  #want = null; #have = null; #dirty = false; #running = null; #error; #closed = false; #tried = false;
  #abort = new AbortController();
  constructor(o) { this.#exec = o.exec; this.#log = o.log; this.#onChange = o.onChange; }
  get address() { return this.#have?.ipv4 ?? ""; }
  status() {
    const s = { mode: this.#have ? "address" : "rewrite", enabled: true, busy: !!this.#running };
    if (this.#have) Object.assign(s, { interface: GUEST_INTERFACE, address: this.#have.ipv4, routes: [...this.#have.routes] });
    if (this.#error) s.error = this.#error;
    return s;
  }
  set(want) {
    if (this.#closed || same(want, this.#want)) return;
    this.#want = want;
    this.#kick();
  }
  reset() {
    if (this.#closed || !this.#have) return;
    this.#log("[tailscale] guest: its network was reset; configuring its address again");
    this.#have = null;
    this.#onChange();
    this.#kick();
  }
  async close() {
    if (this.#closed) return;
    this.#want = null;
    this.#kick();
    await this.#running?.catch(() => {});
    this.#closed = true;
    this.#abort.abort();
  }
  #kick() {
    this.#dirty = true;
    this.#running ??= this.#loop().finally(() => { this.#running = null; this.#onChange(); });
  }
  async #loop() {
    while (this.#dirty && !this.#closed) {
      this.#dirty = false;
      const want = this.#want;
      if (want && same(want, this.#have)) continue;
      const had = this.#have;
      if (had) { this.#have = null; this.#onChange(); }
      if (!want && !had && this.#error === undefined && !this.#tried) continue;
      this.#tried = true;
      const script = want ? configureScript(want) : removeScript();
      try {
        const r = await this.#run(script);
        if (r.exitCode !== 0) throw new Error(`exit ${r.exitCode}${r.stderr.trim() ? `: ${r.stderr.trim().split("\n").at(-1)}` : ""}`);
        this.#error = undefined;
        if (want) { this.#have = want; this.#log(`[tailscale] guest: ${want.ipv4} on ${GUEST_INTERFACE}, routes ${want.routes.join(", ")}`); }
        else this.#log(`[tailscale] guest: ${GUEST_INTERFACE} removed`);
      } catch (e) {
        this.#error = `${want ? "configuring" : "removing"} the guest's address: ${e?.message ?? e}`;
        this.#log(`[tailscale] ${this.#error} (NetStack keeps rewriting 10.0.2.15)`);
      }
      this.#onChange();
    }
  }
  #run(script) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error(`no answer in ${SCRIPT_TIMEOUT_MS / 1e3} s`)), SCRIPT_TIMEOUT_MS);
    const onClose = () => ctl.abort(new Error("closed"));
    this.#abort.signal.addEventListener("abort", onClose, { once: true });
    return this.#exec(script, ctl.signal).finally(() => {
      clearTimeout(timer);
      this.#abort.signal.removeEventListener("abort", onClose);
    });
  }
}

// ---------------------------------------------------------------------------
// TailscaleClient (WebRTC / WASM edition)
// ---------------------------------------------------------------------------
function tailscaleFromSpec(spec, o) {
  const emit = (e) => { try { o.onEvent?.(e); } catch {} };
  const client = new TailscaleClient({
    ...spec,
    hostname: spec.hostname ?? "unkernel",
    log: o.log,
    onState: (state) => emit({ type: "state", state }),
    onAuthURL: (url) => emit({ type: "authurl", url }),
    onStatus: (status) => emit({ type: "status", status }),
  });
  client.start();
  return client;
}

function defaultDerpURL(node, controlURL) {
  const cu = new URL(controlURL);
  const plain = cu.protocol === "http:" && (node.HostName === cu.hostname || node.IPv4 === cu.hostname);
  const host = node.HostName.includes(":") ? `[${node.HostName}]` : node.HostName;
  const port = node.DERPPort && node.DERPPort !== (plain ? 80 : 443) ? `:${node.DERPPort}` : "";
  return `${plain ? "ws" : "wss"}://${host}${port}/derp`;
}

class TailscaleClient {
  controlURL;
  onPacket;
  mtu = TAILSCALE_MTU;
  #opts; #log;
  #listeners = new Set();
  #reserved = DEFAULT_RESERVED.map(parseRange4).filter(Boolean);
  #tailnet = parseRange4(TAILNET_RANGE);
  #names = new Map();
  #suffixes = [TS_NET];
  #routes = []; // [{lo,hi,bits,peer}] IPv4 only, from peers' AllowedIPs
  #netmap = null;
  #netmapJSON = "";
  #ipv4 = 0;
  #addresses = [];
  #state = "idle";
  #authURL;
  #error;
  #closed = false;
  #guest = null;
  #exitChoice = null;
  #exitUsable = false;
  #statusQueued = false;
  #exp = null; // WASM exports
  #pumpTimer = null;
  #netmapTimer = null;
  #stateTick = 0;
  #lastStateJSON = "";
  #booting = false;
  stats = { txPackets: 0, txBytes: 0, rxPackets: 0, rxBytes: 0, filtered: 0, noRoute: 0, ipv6Dropped: 0, derpDropped: 0, discoPongs: 0, tsmpPongs: 0, echoReplies: 0 };

  constructor(opts) {
    this.#opts = opts;
    this.#log = opts.log ?? (() => {});
    this.onPacket = opts.onPacket ?? null;
    this.#exitChoice = opts.exitNode?.trim() || null;
    this.controlURL = (opts.controlURL ?? "https://controlplane.tailscale.com").replace(/\/+$/, "");
    if (opts.fetch || opts.WebSocket || opts.derpURL || opts.onMapResponse) {
      this.#log("[tailscale] note: fetch/WebSocket/derpURL/onMapResponse overrides are ignored by the WebRTC client (the Go WASM uses the browser globals)");
    }
    if (opts.controlPublicKey) this.#log("[tailscale] note: controlPublicKey is unused by the WebRTC client");
  }

  get state() { return this.#state; }
  get netmap() { return this.#netmap; }
  get addresses() { return [...this.#addresses]; }
  get ipv4() { return this.#ipv4; }

  start() {
    if (this.#closed || this.#state !== "idle" || this.#booting) return;
    this.#booting = true;
    this.#setState("starting");
    this.#boot().catch((e) => {
      if (this.#closed) return;
      this.#error = String(e?.message ?? e);
      this.#log(`[tailscale] start failed: ${this.#error}`);
      this.#setState("stopped");
    });
  }

  ready(timeoutMs = 0) {
    if (this.#state === "running") return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer;
      const off = this.on("status", (s) => {
        if (s.state === "running") { done(); resolve(); }
        else if (s.state === "stopped" || s.state === "logged-out") { done(); reject(new Error(`tailscale: ${s.state}`)); }
      });
      const done = () => { off(); clearTimeout(timer); };
      if (timeoutMs > 0) timer = setTimeout(() => {
        done();
        reject(new Error(`tailscale: not running after ${timeoutMs} ms (${this.#state}${this.#error ? `: ${this.#error}` : ""})`));
      }, timeoutMs);
    });
  }

  on(_event, fn) {
    // The original client only ever emits "status" through this channel.
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  }

  sendPacket(ip) {
    const exp = this.#exp;
    if (!exp || ip.length < 20 || (ip[0] >> 4) !== 4 || !this.#ipv4 || u32(ip, 12) !== this.#ipv4) {
      this.stats.noRoute++;
      return false;
    }
    const dst = u32(ip, 16);
    // The DNS intercept addresses (100.100.100.100 Quad100 and
    // 100.100.100.101, the one exitDNS actually uses) are in / not in
    // the reserved list respectively, so routesIPv4 refuses Quad100 —
    // but DNS forwarded to :53 is answered by the node's own resolver
    // (ts_packet_send intercepts it); that is the only traffic the SDK
    // sends to these addresses (see dnsForward), so let it through
    // here without touching routesIPv4, which the SDK also uses to
    // decide what to tunnel.
    if (dst !== parseIp4("100.100.100.100") && dst !== parseIp4("100.100.100.101") && !this.routesIPv4(dst)) {
      this.stats.noRoute++;
      return false;
    }
    const ptr = exp.ts_alloc(ip.length);
    new Uint8Array(exp.mem.buffer).set(ip, ptr);
    const r = exp.ts_packet_send(ptr, ip.length);
    exp.ts_free(ptr);
    if (r !== 0) { this.stats.noRoute++; return false; }
    this.stats.txPackets++;
    this.stats.txBytes += ip.length;
    return true;
  }

  routesIPv4(dst) {
    if (this.#reserved.some((r) => dst >= r.lo && dst <= r.hi)) return false;
    if (this.#exitChoice !== null && !this.#closed) return true;
    if (this.#tailnet && dst >= this.#tailnet.lo && dst <= this.#tailnet.hi) return true;
    return this.#routes.some((r) => dst >= r.lo && dst <= r.hi);
  }

  setExitNode(choice) {
    const c = choice?.trim() || null;
    if (c === this.#exitChoice) return;
    this.#exitChoice = c;
    this.#log(`[tailscale] exit node: ${c ?? "none"}`);
    if (this.#exp && !this.#closed) this.#applyPrefs(true);
    this.#updateGuest();
    this.#changed();
  }
  get exitNode() { return this.#exitChoice; }

  get exitDNS() {
    if (!this.#exitChoice || this.#closed) return null;
    // Guest DNS is answered by the node's own resolver at
    // 100.100.100.101:53, NOT by forwarding raw UDP to public
    // resolvers through the exit node: the exit node's UDP egress is
    // blocked in sandboxed environments (its netstack logs "sendto:
    // operation not permitted"), so dnsForward to 1.1.1.1/8.8.8.8
    // always times out and the SDK answers SERVFAIL. The node's
    // resolver instead forwards external names via the exit node's
    // peerapi DoH service (TCP over the tailnet), and answers MagicDNS
    // locally; the WASM side intercepts the :53 traffic in
    // ts_packet_send and replies through the packet queue (see
    // wasm_export.go).
    // The address is .101, NOT Quad100 (100.100.100.100): the SDK's
    // tunnelInput drops every inbound packet whose source is in its
    // ownRange, and ownRange explicitly includes QUAD100, so replies
    // from Quad100 never reach the SDK's dnsReply matcher (run 58:
    // 60 replies reached onPacket, 0 FILTERED, guest still SERVFAIL).
    // .101 is not in ownRange, so its replies pass tunnelInput and
    // match dnsReply by (dst port, txid, server ip:port).
    // Before Running there is no resolver yet: [] makes the SDK fail
    // fast (SERVFAIL) instead of falling back to the WISP backend's
    // fake-IP lookup.
    if (!this.#ipv4) return [];
    return [{ ip: parseIp4("100.100.100.101"), port: 53 }];
  }

  route(dst) {
    const n = parseIp4(dst);
    const r = n === null ? null : this.#routes.find((x) => n >= x.lo && n <= x.hi);
    return r ? { prefix: fmtRange(r), peer: nodeName(r.peer), nodeKey: r.peer.nodeKey } : undefined;
  }
  routeTable() {
    return this.#routes.map((r) => ({ prefix: fmtRange(r), peer: nodeName(r.peer), nodeKey: r.peer.nodeKey }));
  }

  resolve(name) {
    const n = (name ?? "").toLowerCase().replace(/\.$/, "");
    if (!n) return undefined;
    const known = !!this.#netmap && !this.#closed;
    const a = known ? this.#names.get(n) : undefined;
    if (a) return [...a];
    if (!n.includes(".") || this.#suffixes.some((s) => n === s || n.endsWith(`.${s}`))) return known ? [] : null;
    return undefined;
  }

  attachGuest(exec) {
    if (this.#closed || this.#guest) return;
    this.#guest = new GuestAddress({ exec, log: this.#log, onChange: () => this.#changed() });
    this.#updateGuest();
  }
  get guestAddress() {
    const a = this.#guest?.address;
    const n = a ? parseIp4(a) ?? 0 : 0;
    return n === this.#ipv4 ? n : 0;
  }
  guestReset() { this.#guest?.reset(); }

  #updateGuest() {
    const g = this.#guest;
    if (!g) return;
    const routes = this.tunnelConfig().claims.flatMap((r) => r === "0.0.0.0/0" ? ["0.0.0.0/1", "128.0.0.0/1"] : [r]);
    g.set(this.#ipv4 && !this.#closed ? { ipv4: ip4str(this.#ipv4), routes } : null);
  }

  tunnelConfig() {
    const names = {};
    for (const [k, v] of this.#names) {
      const v4 = v.filter((a) => !a.includes(":"));
      if (v4.length) names[k] = v4;
    }
    const routes = this.#routes;
    return {
      ipv4: this.#ipv4 ? ip4str(this.#ipv4) : "",
      claims: [
        TAILNET_RANGE,
        ...routes.filter((r) => r.bits > 0 && !(r.lo >= this.#tailnet.lo && r.hi <= this.#tailnet.hi)).map(fmtRange),
        ...(this.#exitChoice !== null && !this.#closed ? ["0.0.0.0/0"] : []),
      ],
      routes: routes.map(fmtRange),
      names,
      suffixes: [...this.#suffixes],
      known: !!this.#netmap && !this.#closed,
      guest: this.guestAddress ? ip4str(this.guestAddress) : "",
      mtu: TAILSCALE_MTU,
      exitDNS: this.exitDNS,
    };
  }

  status() {
    const peers = (this.#netmap?.peers ?? []).map((p, i) => ({
      id: i + 1,
      name: nodeName(p),
      addresses: (p.addresses ?? []).map(stripLen),
      online: p.online ?? null,
      homeDERP: 0,
      lastHandshake: 0,
      txBytes: 0,
      rxBytes: 0,
      routes: (p.allowedIPs ?? []).filter((a) => !(p.addresses ?? []).includes(a)),
      exitNode: !!p.exitNode,
    }));
    const s = {
      state: this.#state,
      control: CONTROL_STATUS[this.#state] ?? "idle",
      name: this.#closed ? "" : this.#netmap?.self?.name ?? "",
      addresses: this.addresses,
      homeDERP: 0,
      derp: [],
      peers,
      stats: { ...this.stats },
      guest: this.#guest?.status() ?? { mode: "rewrite", enabled: false, busy: false },
      exitNodes: this.#closed ? [] : peers.filter((n) => n.exitNode).map((p) => ({
        id: p.id, name: p.name, hostname: p.name.split(".")[0], address: p.addresses.find((a) => !a.includes(":")) ?? "", online: p.online,
      })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id),
      exitNode: null,
    };
    if (this.#exitChoice !== null) {
      const node = (this.#netmap?.peers ?? []).find((p) => this.#exitMatches(p, this.#exitChoice));
      const usable = this.#exitUsable;
      const reason = !node ? "not found" : !node.exitNode ? "not an exit node" : node.online === false ? "offline" : !usable ? "not connected" : undefined;
      s.exitNode = {
        selected: this.#exitChoice,
        usable,
        ...(node ? { peer: { id: (this.#netmap.peers.indexOf(node)) + 1, name: nodeName(node), hostname: nodeName(node).split(".")[0], address: (node.addresses ?? []).map(stripLen).find((a) => !a.includes(":")) ?? "", online: node.online ?? null } } : {}),
        ...(usable ? {} : { reason: reason ?? "not connected" }),
      };
    }
    if (this.#authURL && (this.#state === "needs-login" || this.#state === "starting")) s.authURL = this.#authURL;
    if (this.#error) s.error = this.#error;
    return s;
  }

  async logout() {
    this.#exp?.ts_close();
    await this.close();
    this.#setState("logged-out");
  }

  // Test / management hook (mirrors the WASM ts_close_webrtc export):
  // closes every WebRTC PeerConnection; bestAddr demotes to DERP at once.
  // Returns the number of peers closed, or -1 when not running.
  closeWebRTC() {
    const exp = this.#exp;
    if (!exp) return -1;
    return exp.ts_close_webrtc();
  }

  async close() {
    if (this.#closed) return;
    const guest = this.#guest?.close();
    this.#closed = true;
    clearInterval(this.#pumpTimer);
    clearInterval(this.#netmapTimer);
    this.#pumpTimer = this.#netmapTimer = null;
    try { this.#exp?.ts_packet_steal(0); } catch {}
    try { this.#exp?.ts_close(); } catch {}
    this.#exp = null;
    this.#ipv4 = 0;
    this.#addresses = [];
    this.#names = new Map();
    this.onPacket = null;
    this.#setState("stopped");
    await Promise.all([guest?.catch(() => {})]);
  }

  applyNetMap(_nm) {
    // The original accepts a full MapResponse NetMap. The WASM client gets
    // its netmap from ts_netmap_json_* instead; an externally supplied map
    // cannot be applied, so this is a no-op (kept for interface parity).
    this.#log("[tailscale] applyNetMap is a no-op in the WebRTC client");
  }

  // -- internals ----------------------------------------------------------

  #logMsg(m) { this.#log(`[tailscale] ${m}`); }

  #setState(s) {
    if (this.#state === s) return;
    this.#state = s;
    this.#logMsg(s);
    this.#changed();
  }

  #changed() {
    if (this.#statusQueued) return;
    this.#statusQueued = true;
    queueMicrotask(() => {
      this.#statusQueued = false;
      const s = this.status();
      try { this.#opts.onStatus?.(s); } catch {}
      for (const fn of [...this.#listeners]) try { fn(s); } catch {}
    });
  }

  #mem() { return new Uint8Array(this.#exp.mem.buffer); }
  #writeStr(s) {
    const b = new TextEncoder().encode(s);
    if (!b.length) return [0, 0];
    const ptr = this.#exp.ts_alloc(b.length);
    this.#mem().set(b, ptr);
    return [ptr, b.length];
  }
  #readStr(ptr, len) { return new TextDecoder().decode(this.#mem().slice(ptr, ptr + len)); }
  #readJSONVia(lenFn, copyFn) {
    const len = lenFn();
    if (len <= 0) return null;
    const ptr = this.#exp.ts_alloc(len);
    const copied = copyFn(ptr, len);
    if (copied !== len) { this.#exp.ts_free(ptr); throw new Error(`json copy -> ${copied} want ${len}`); }
    const s = this.#readStr(ptr, copied);
    this.#exp.ts_free(ptr);
    return JSON.parse(s);
  }

  async #ensureGo() {
    if (globalThis.Go) return;
    const url = this.#opts.wasmExecURL ?? new URL("./wasm_exec.js", import.meta.url).href;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`wasm_exec.js fetch failed: HTTP ${res.status}`);
    const text = await res.text();
    const blobURL = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    try {
      await new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = blobURL;
        s.onload = resolve;
        s.onerror = () => reject(new Error("wasm_exec.js script load failed"));
        document.head.appendChild(s);
      });
    } finally { URL.revokeObjectURL(blobURL); }
    if (!globalThis.Go) throw new Error("wasm_exec.js loaded but globalThis.Go is missing");
  }

  async #boot() {
    const o = this.#opts;
    await this.#ensureGo();
    const wasmURL = o.wasmURL ?? new URL("./main-webrtc.wasm", import.meta.url).href;
    const go = new Go();
    const bytes = await (await fetch(wasmURL)).arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, go.importObject);
    go.run(instance); // main() blocks; do not await
    const exp = instance.exports;
    for (const n of ["ts_version", "ts_alloc", "ts_free", "ts_init", "ts_state", "ts_login", "ts_packet_send", "ts_packet_poll", "ts_packet_len", "ts_packet_copy", "ts_packet_dropped", "ts_packet_steal", "ts_tunnel_ipv4", "ts_tunnel_mtu", "ts_netmap_json_len", "ts_netmap_json_copy", "ts_auth_url_len", "ts_auth_url_copy", "ts_state_save_len", "ts_state_save_copy", "ts_state_load", "ts_prefs", "ts_close"]) {
      if (typeof exp[n] !== "function") throw new Error(`main-webrtc.wasm is missing export ${n}`);
    }
    this.#exp = exp;
    if (exp.ts_version() !== 1) throw new Error(`unsupported ts_* API version ${exp.ts_version()}`);

    // Pre-init prefs (applied when Running): exit node, routes, tags, ephemeral.
    this.#applyPrefs();
    // Restore a previous run, if the caller passed a WASM state-save JSON.
    const saved = typeof o.state === "string" ? o.state : o.state?.wasmState;
    if (saved) {
      const [p, l] = this.#writeStr(saved);
      const r = exp.ts_state_load(p, l);
      exp.ts_free(p);
      if (r !== 0) throw new Error(`ts_state_load -> ${r}`);
    } else if (o.state && typeof o.state === "object") {
      this.#logMsg("note: spec.state is a ControlState object, which the WebRTC client cannot restore; starting fresh (use the ts_state_save JSON string instead)");
    }

    const [cPtr, cLen] = this.#writeStr(this.controlURL);
    const [kPtr, kLen] = this.#writeStr(o.authKey ?? "");
    const [hPtr, hLen] = this.#writeStr(o.hostname ?? "unkernel");
    const initR = exp.ts_init(cPtr, cLen, kPtr, kLen, hPtr, hLen);
    exp.ts_free(cPtr); exp.ts_free(kPtr); exp.ts_free(hPtr);
    if (initR !== 0) throw new Error(`ts_init -> ${initR}`);

    // Wait for Running; log in interactively if control asks.
    let loginCalled = false;
    let loginAt = 0;
    for (;;) {
      if (this.#closed) return;
      const st = exp.ts_state();
      // State 0 (NoState) is transient right after init; do not let it
      // regress the reported state from "starting" back to "idle".
      if (st === 0) { await sleep(500); continue; }
      const s = TS_STATE[st] ?? "idle";
      if (s !== this.#state) this.#setState(s);
      if (st === 6) break;
      if (st === 4) throw new Error("tailscale stopped while starting");
      if (st === 2) {
        this.#checkAuthURL();
        if (!loginCalled) {
          if (!loginAt) loginAt = Date.now();
          else if (Date.now() - loginAt > 3000) { exp.ts_login(); loginCalled = true; }
        }
      }
      await sleep(500);
    }

    // The guest owns the tun; the WASM tap demultiplexes inbound IPv4
    // by flow (guest flows -> guest queue only, node flows -> local
    // netstack only). Do NOT enable ts_packet_steal(1): steal withholds
    // everything from the netstack, which starves the node's own DoH
    // dials and breaks guest DNS (every DoH query timed out at 8s).
    this.#refreshNetmap();
    this.#checkStateSave();
    this.#pumpTimer = setInterval(() => this.#pump(), PUMP_MS);
    this.#netmapTimer = setInterval(() => {
      if (this.#closed) return;
      this.#refreshNetmap();
      this.#checkAuthURL();
      if (++this.#stateTick % STATE_SAVE_EVERY_TICKS === 0) this.#checkStateSave();
    }, NETMAP_MS);
    this.#logMsg(`running: ${this.addresses.join(", ")} (${this.#netmap?.self?.name ?? ""})`);
    this.#changed();
  }

  #applyPrefs(clearExit = false) {
    // Called before ts_init (prefs are applied when Running) and live from
    // setExitNode afterwards. Empty exitNode / tags and -1 values mean
    // "no change"; "-" as exitNode clears it.
    const exp = this.#exp;
    const o = this.#opts;
    const exit = this.#exitChoice ?? (clearExit ? "-" : undefined);
    const [ePtr, eLen] = exit === undefined ? [0, 0] : this.#writeStr(exit);
    const [tPtr, tLen] = this.#writeStr(Array.isArray(o.tags) ? o.tags.join(",") : "");
    const r = exp.ts_prefs(ePtr, eLen, o.acceptRoutes === undefined ? -1 : o.acceptRoutes ? 1 : 0, tPtr, tLen, o.ephemeral === undefined ? -1 : o.ephemeral ? 1 : 0);
    exp.ts_free(ePtr); exp.ts_free(tPtr);
    if (r !== 0) this.#logMsg(`ts_prefs -> ${r} (exitNode/acceptRoutes/tags/ephemeral may not have applied)`);
  }

  #checkAuthURL() {
    const exp = this.#exp;
    if (!exp) return;
    const len = exp.ts_auth_url_len();
    if (len <= 0) return;
    const ptr = exp.ts_alloc(len);
    const copied = exp.ts_auth_url_copy(ptr, len);
    const url = copied > 0 ? this.#readStr(ptr, copied) : "";
    exp.ts_free(ptr);
    if (url && url !== this.#authURL) {
      this.#authURL = url;
      this.#logMsg(`log in at ${url}`);
      try { this.#opts.onAuthURL?.(url); } catch {}
      this.#changed();
    }
  }

  #checkStateSave() {
    const exp = this.#exp;
    if (!exp) return;
    let json = null;
    try { json = JSON.stringify(this.#readJSONVia(() => exp.ts_state_save_len(), (p, l) => exp.ts_state_save_copy(p, l))); }
    catch { return; }
    if (json && json !== this.#lastStateJSON) {
      this.#lastStateJSON = json;
      try { this.#opts.onState?.(json); } catch {}
    }
  }

  #refreshNetmap() {
    const exp = this.#exp;
    if (!exp) return;
    let nm;
    try { nm = this.#readJSONVia(() => exp.ts_netmap_json_len(), (p, l) => exp.ts_netmap_json_copy(p, l)); }
    catch { return; }
    if (!nm) return;
    const json = JSON.stringify(nm);
    if (json === this.#netmapJSON) return;
    this.#netmapJSON = json;
    this.#netmap = nm;
    const selfU32 = exp.ts_tunnel_ipv4();
    this.#ipv4 = selfU32 >>> 0;
    const addrs = (nm.self?.addresses ?? []).map(stripLen);
    this.#addresses = [...addrs.filter((a) => !a.includes(":")), ...addrs.filter((a) => a.includes(":"))];
    // Names (MagicDNS): fqdn + short label + suffix-stripped, IPv4 only.
    const names = new Map();
    const suffixes = (nm.dns?.domains ?? []).map((d) => d.toLowerCase().replace(/\.$/, "")).filter(Boolean);
    const add = (name, addrs4) => { if (name && !names.has(name)) names.set(name, addrs4); };
    const nodes = [nm.self, ...(nm.peers ?? [])].filter(Boolean);
    for (const node of nodes) {
      const fqdn = (node.name ?? "").toLowerCase().replace(/\.$/, "");
      if (!fqdn) continue;
      const a4 = (node.addresses ?? []).map(stripLen).filter((a) => !a.includes(":"));
      add(fqdn, a4);
    }
    for (const node of nodes) {
      const fqdn = (node.name ?? "").toLowerCase().replace(/\.$/, "");
      if (!fqdn) continue;
      const a4 = names.get(fqdn);
      if (!a4) continue;
      for (const s of suffixes) if (fqdn.endsWith(`.${s}`)) add(fqdn.slice(0, -s.length - 1), a4);
      add(fqdn.split(".")[0], a4);
    }
    this.#names = names;
    const selfName = (nm.self?.name ?? "").toLowerCase().replace(/\.$/, "");
    const own = selfName.includes(".") ? [selfName.slice(selfName.indexOf(".") + 1)] : [];
    this.#suffixes = [...new Set([...own, ...suffixes, TS_NET])];
    // Routes (IPv4): from peers' AllowedIPs, deduped, with peer attribution.
    const seen = new Set();
    const routes = [];
    for (const p of nm.peers ?? []) {
      for (const a of p.allowedIPs ?? []) {
        const r = parseRange4(a);
        if (!r || seen.has(a)) continue;
        seen.add(a);
        routes.push({ ...r, peer: { name: nodeName(p), nodeKey: p.nodeKey ?? "" } });
      }
    }
    this.#routes = routes;
    this.#exitUsable = !!this.#exitChoice && !!nm.exitNode && routes.some((r) => r.bits === 0);
    this.#updateGuest();
    this.#changed();
  }

  #exitMatches(peer, choice) {
    const c = choice.trim().toLowerCase().replace(/\.$/, "");
    if (!c) return false;
    if ((peer.addresses ?? []).map(stripLen).some((a) => a.toLowerCase() === c)) return true;
    const name = (peer.name ?? "").toLowerCase().replace(/\.$/, "");
    if (name && (name === c || name.split(".")[0] === c)) return true;
    return false;
  }

  #pump() {
    const exp = this.#exp;
    if (!exp || this.#closed) return;
    for (let i = 0; i < PUMP_MAX; i++) {
      const len = exp.ts_packet_len();
      if (len <= 0) break;
      const ptr = exp.ts_alloc(len);
      const copied = exp.ts_packet_copy(ptr, len);
      if (copied <= 0) { exp.ts_free(ptr); break; }
      const bytes = this.#mem().slice(ptr, ptr + copied);
      exp.ts_free(ptr);
      if (bytes.length < 20 || (bytes[0] >> 4) !== 4) { this.stats.ipv6Dropped++; continue; }
      // Quad100 DNS replies must NOT be dropped by the reserved-source
      // filter below: the node's own resolver answers the SDK's
      // dnsForward queries to :53 (see sendPacket's carve-out), and the
      // reply — UDP, src <intercept-ip>:53 — is the only way the
      // guest's resolver learns the answer. 100.100.100.100/32 is in
      // DEFAULT_RESERVED only to keep the guest from routing *to*
      // Quad100 as if it were a real peer; dropping the replies
      // starved guest DNS (run 56: manager answered all 60 queries
      // rcode=0 in 5-25ms, yet the guest saw only SERVFAIL at its 2s
      // dnsForward timeout because the pump filtered them here).
      // (The guest now queries 100.100.100.101, which is not reserved
      // and is not dropped either; this carve-out covers the legacy
      // Quad100 path. The SDK itself drops replies from Quad100 in
      // its ownRange gate — see exitDNS — which is why .101 is used.)
      const isQuad100DnsReply = u32(bytes, 12) === parseIp4("100.100.100.100") && bytes[9] === 17 && ((bytes[20] << 8) | bytes[21]) === 53;
      if (!isQuad100DnsReply && this.#reserved.some((r) => { const s = u32(bytes, 12); return s >= r.lo && s <= r.hi; })) { this.stats.filtered++; continue; }
      this.stats.rxPackets++;
      this.stats.rxBytes += bytes.length;
      try { this.onPacket?.(bytes); } catch {}
    }
    try { this.stats.derpDropped = exp.ts_packet_dropped(); } catch {}
  }
}

export { EXIT_FALLBACK_RESOLVERS, TAILNET_RANGE, TAILSCALE_MTU, TailscaleClient, defaultDerpURL, tailscaleFromSpec };
