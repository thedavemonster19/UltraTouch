/* Backup route for online tables, used only when two phones can't connect directly (some Wi-Fi and cellular
 * networks block that). Messages go through free public MQTT brokers: no account, no database, nothing stored.
 * Each friend's messages are encrypted end to end (ECDH P-256 + AES-GCM), so a broker sees only scrambled text.
 * Connections look like PeerJS ones (open, send, close, on) so the game doesn't care which kind it has. */
(function () {
  'use strict';
  const UT = window.UT;
  /* the host listens on all of them; a friend uses whichever answers first */
  const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const subtle = window.crypto && window.crypto.subtle;
  const available = () => !!(subtle && window.WebSocket);
  const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(8)), (x) => x.toString(16).padStart(2, '0')).join('');

  /* ---------- a very small MQTT 3.1.1 client (QoS 0) that keeps itself connected ---------- */
  const str = (s) => { const b = enc.encode(s); return [b.length >> 8, b.length & 255, ...b]; };
  function packet(type, body) {
    const len = [];
    let n = body.length;
    do { let d = n % 128; n = Math.floor(n / 128); if (n) d |= 128; len.push(d); } while (n);
    return new Uint8Array([type, ...len, ...body]);
  }
  class Link {
    constructor(url, topic, onMsg, onUp) {
      Object.assign(this, { url, topic, onMsg, onUp: onUp || (() => {}), up: false, dead: false, wait: 1000 });
      this.connect();
      this.beat = setInterval(() => {
        if (!this.ws) return;
        if (Date.now() - this.rx > 14000) this.kick();
        else if (this.up) this.raw(new Uint8Array([0xc0, 0]));
      }, 5000);
    }
    connect() {
      if (this.dead) return;
      clearTimeout(this.retry);
      this.rx = Date.now();
      this.buf = new Uint8Array(0);
      let ws;
      try { ws = new WebSocket(this.url, 'mqtt'); } catch (e) { return; }
      this.ws = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => { if (this.ws === ws) this.raw(packet(0x10, [...str('MQTT'), 4, 2, 0, 30, ...str('ut' + rid())])); };
      ws.onmessage = (e) => { if (this.ws === ws) this.read(new Uint8Array(e.data)); };
      ws.onclose = () => { if (this.ws === ws) this.lost(); };
    }
    lost() {
      this.ws = null;
      this.up = false;
      if (this.dead) return;
      this.retry = setTimeout(() => this.connect(), this.wait);
      this.wait = Math.min(8000, this.wait * 2);
    }
    /* drop the current socket and reconnect now (it may have died while the phone slept) */
    kick() {
      const ws = this.ws;
      this.ws = null;
      this.up = false;
      if (ws) try { ws.close(); } catch (e) { /* already gone */ }
      this.connect();
    }
    raw(bytes) { if (this.ws && this.ws.readyState === 1) this.ws.send(bytes); }
    read(chunk) {
      this.rx = Date.now();
      const all = new Uint8Array(this.buf.length + chunk.length);
      all.set(this.buf);
      all.set(chunk, this.buf.length);
      let at = 0;
      while (all.length - at >= 2) {
        let len = 0;
        let mul = 1;
        let p = at + 1;
        let more = true;
        while (more && p < all.length) { const d = all[p++]; len += (d & 127) * mul; mul *= 128; more = d > 127; }
        if (more || p + len > all.length) break;
        this.handle(all[at], all.subarray(p, p + len));
        at = p + len;
      }
      this.buf = all.slice(at);
    }
    handle(head, body) {
      const type = head >> 4;
      if (type === 2) {
        if (body[1] === 0) this.raw(packet(0x82, [0, 1, ...str(this.topic), 0]));
        else if (this.ws) this.ws.close();
      } else if (type === 9) { this.up = true; this.wait = 1000; this.onUp(); }
      else if (type === 3) {
        const n = (body[0] << 8) | body[1];
        let m = null;
        try { m = JSON.parse(dec.decode(body.subarray(2 + n + (head & 6 ? 2 : 0)))); } catch (e) { /* not ours */ }
        if (m && typeof m === 'object') this.onMsg(m);
      }
    }
    publish(topic, obj) { if (this.up) this.raw(packet(0x30, [...str(topic), ...enc.encode(JSON.stringify(obj))])); }
    close() {
      this.dead = true;
      clearInterval(this.beat);
      clearTimeout(this.retry);
      this.raw(new Uint8Array([0xe0, 0]));
      if (this.ws) this.ws.close();
    }
  }

  /* ---------- encryption ---------- */
  const newKeys = () => subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = async (keys) => b64(await subtle.exportKey('raw', keys.publicKey));
  async function sharedKey(keys, theirs, code) {
    const other = await subtle.importKey('raw', unb64(theirs), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const bits = await subtle.deriveBits({ name: 'ECDH', public: other }, keys.privateKey, 256);
    const base = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc.encode('ultratouch-r2:' + code) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }
  async function topicFor(code) {
    const h = new Uint8Array(await subtle.digest('SHA-256', enc.encode('ultratouch-r2-room:' + code)));
    return 'ultratouch/r2/' + Array.from(h.slice(0, 12), (x) => x.toString(16).padStart(2, '0')).join('');
  }

  /* one friend <-> host, over one broker */
  class Conn {
    constructor(key, me, publish) {
      Object.assign(this, { key, me, publish, relay: true, open: true, fns: {}, sent: 0, got: 0, out: Promise.resolve(), inn: Promise.resolve() });
    }
    on(ev, fn) { (this.fns[ev] = this.fns[ev] || []).push(fn); }
    emit(ev, m) { (this.fns[ev] || []).forEach((fn) => fn(m)); }
    send(m) {
      if (!this.open) return;
      const text = enc.encode(JSON.stringify({ n: ++this.sent, m }));
      this.out = this.out.then(async () => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const c = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(this.me) }, await this.key, text);
        this.publish({ iv: b64(iv), c: b64(c) });
      }).catch(() => {});
    }
    receive(p) {
      this.inn = this.inn.then(async () => {
        const plain = await subtle.decrypt({ name: 'AES-GCM', iv: unb64(p.iv), additionalData: enc.encode(this.me === 'host' ? 'guest' : 'host') }, await this.key, unb64(p.c));
        const { n, m } = JSON.parse(dec.decode(plain));
        if (!this.open || !(n > this.got)) return; /* closed, or a repeat */
        this.got = n;
        if (m && m.t === 'bye') { this.open = false; this.emit('close'); } else this.emit('data', m);
      }).catch(() => {}); /* tampered or not for us */
    }
    close() {
      if (!this.open) return;
      this.send({ t: 'bye' });
      this.open = false;
    }
  }

  /* host: listen on every broker and hand each friend who turns up to onConn */
  class Host {
    constructor(code, onConn) {
      this.links = [];
      this.conns = new Map();
      this.ready = this.start(code, onConn).catch(() => {});
    }
    get up() { return this.links.some((l) => l.up); }
    async start(code, onConn) {
      const [keys, topic] = [await newKeys(), await topicFor(code)];
      const k = await pub(keys);
      if (this.dead) return;
      BROKERS.forEach((url) => {
        const link = new Link(url, topic + '/h', (m) => {
          if (typeof m.g !== 'string' || !/^[0-9a-f]{16}$/.test(m.g)) return;
          const id = url + m.g;
          let conn = this.conns.get(id);
          if (typeof m.k === 'string') {
            if (!conn) {
              if (this.conns.size >= 40) return;
              conn = new Conn(sharedKey(keys, m.k, code), 'host', (p) => link.publish(topic + '/' + m.g, p));
              conn.key.catch(() => this.conns.delete(id));
              this.conns.set(id, conn);
              onConn(conn);
            }
            link.publish(topic + '/' + m.g, { k });
          } else if (conn && m.c) conn.receive(m);
        });
        this.links.push(link);
      });
    }
    wake() { this.links.forEach((l) => l.kick()); }
    close() {
      this.dead = true;
      this.conns.forEach((c) => c.close());
      setTimeout(() => this.links.forEach((l) => l.close()), 200);
    }
  }

  /* friend: call out on every broker until the host answers, then keep that one */
  class Guest {
    constructor(code, onConn) {
      this.links = [];
      this.start(code, onConn).catch(() => {});
      this.onVis = () => { if (!document.hidden) this.links.forEach((l) => l.kick()); };
      document.addEventListener('visibilitychange', this.onVis);
    }
    async start(code, onConn) {
      const [keys, topic] = [await newKeys(), await topicFor(code)];
      const k = await pub(keys);
      if (this.dead) return;
      const calls = [];
      BROKERS.forEach((url) => {
        const g = rid();
        const call = () => link.publish(topic + '/h', { g, k });
        const link = new Link(url, topic + '/' + g, (m) => {
          if (typeof m.k === 'string' && !this.conn) {
            calls.forEach(clearInterval);
            this.conn = new Conn(sharedKey(keys, m.k, code), 'guest', (p) => link.publish(topic + '/h', Object.assign({ g }, p)));
            this.links.filter((l) => l !== link).forEach((l) => l.close());
            this.links = [link];
            onConn(this.conn);
          } else if (this.conn && this.links[0] === link && m.c) this.conn.receive(m);
        }, () => { if (!this.conn) call(); });
        calls.push(setInterval(call, 2500));
        this.links.push(link);
      });
      this.calls = calls;
    }
    close() {
      this.dead = true;
      document.removeEventListener('visibilitychange', this.onVis);
      (this.calls || []).forEach(clearInterval);
      if (this.conn) this.conn.close();
      setTimeout(() => this.links.forEach((l) => l.close()), 200);
    }
  }

  UT.Relay = { BROKERS, available, Host, Guest, forced: /[?&]relay=1\b/.test(location.search) };
})();
