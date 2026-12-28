/* Rocket Twos — Big Two with poker hands for three players, online with friends or against computer players.
 * Scoring follows the app players know (measured from their recordings): 1 point per card left, settled between every
 * pair of players, times the rocket multiplier, times the table bet. Full houses, triples, AA and 22 double the
 * rocket; four of a kind and royal flushes quadruple it. A match is 10 games. No paid boosts.
 * Name, art and look are our own. Networking: the host's phone runs the game; friends join by room code over
 * WebRTC (PeerJS's free broker for the handshake, no database), or an encrypted relay (relay.js) if that's blocked. Empty or dropped seats are computer players. */
(function () {
  'use strict';
  const UT = window.UT;
  const R = window.R2;
  const C = UT.col;
  const D = UT.draw;

  const SEATS = 3;
  const HAND = 17;
  const MATCH_GAMES = 10;
  const BASE_BET = 100;
  const TURN_TIME = 30;
  const EXTRA_TIME = 15;
  const SWEEP_MS = 1300; /* how long an unbeatable 2♠ stays on the table before it clears */
  const TWO_OF_SPADES = 51;
  const BOT_NAMES = ['Rita Bot', 'Chip Bot', 'Ace Bot', 'Duke Bot'];
  /* our own copy first; the CDN covers the single-file build */
  const PEER_SRC = ['js/peerjs.min.js', 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js'];
  const ROOM_PREFIX = 'ultratouch-r2-';
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ';

  /* ======================= game engine (runs on the host / solo device) ======================= */
  class Engine {
    /* seats: [{ name, kind: 'local' | 'remote' | 'bot', conn? }] */
    constructor(seats, onChange) {
      this.seats = seats.map((s) => Object.assign({ total: 0 }, s));
      this.onChange = onChange || (() => {});
      this.matchId = Math.random().toString(36).slice(2, 8);
      this.gameNo = 0;
      this.lastWinner = null;
      this.timer = setInterval(() => this.tick(), 200);
      this.deal();
    }

    destroy() { clearInterval(this.timer); }

    deal() {
      this.gameNo++;
      const deck = R.shuffledDeck(Math.random);
      this.hands = [];
      for (let i = 0; i < SEATS; i++) this.hands.push(deck.slice(i * HAND, (i + 1) * HAND).sort((a, b) => a - b));
      /* 51 cards dealt; whoever holds the 3♦ may swap it for the 52nd card (face up) or keep it. If the 3♦ is the
       * card left over there is no swap, and the lowest card dealt marks the leader. That player leads every game,
       * with no need to play the 3♦; swapping hands the lead to the next player. */
      let low = 99;
      this.hands.forEach((h, i) => { if (h[0] < low) { low = h[0]; this.chooser = i; } });
      this.extra = deck[51];
      this.leader = this.chooser; /* every game: the 3♦ holder leads (Alvin QA) */
      this.mustInclude = null;
      this.table = null;
      this.lastAction = [null, null, null];
      this.rocket = 1;
      this.blame = null;
      this.results = null;
      this.ready = new Set();
      this.extraTaken = null;
      if (this.extra === 0) {
        this.phase = 'play';
        this.turn = this.leader;
        this.startTurn();
      } else {
        this.phase = 'extra';
        this.turn = this.chooser;
        this.deadline = Date.now() + EXTRA_TIME * 1000;
        this.botAt = Date.now() + 900 + Math.random() * 700;
      }
      this.changed();
    }

    takeExtra(seat, take) {
      if (this.phase !== 'extra' || seat !== this.chooser) return 'Not now';
      if (take) this.hands[seat] = this.hands[seat].filter((c) => c !== 0).concat([this.extra]).sort((a, b) => a - b);
      this.extraTaken = { seat, take: !!take, card: this.extra };
      /* swapping away the 3♦ gives up the first play to the next player */
      if (take) this.leader = (seat + 1) % SEATS;
      this.phase = 'play';
      this.turn = this.leader;
      this.startTurn();
      this.changed();
      return null;
    }

    startTurn() {
      this.deadline = Date.now() + TURN_TIME * 1000;
      this.botAt = Date.now() + 700 + Math.random() * 900;
    }

    changed() { this.onChange(this); }

    /* returns null when accepted, or a reason */
    act(seat, a) {
      if (a.type === 'ready') return this.markReady(seat);
      if (a.type === 'extra') return this.takeExtra(seat, a.take);
      if (this.phase !== 'play') return 'Not now';
      if (seat !== this.turn) return 'Not your turn';
      if (a.type === 'pass') {
        if (!this.table) return 'You lead: play something';
        this.checkBlock(seat, null);
        this.lastAction[seat] = 'pass';
        this.advance();
        this.changed();
        return null;
      }
      const cards = (a.cards || []).map(Number);
      const hand = this.hands[seat];
      if (!cards.length || !cards.every((c) => hand.includes(c)) || new Set(cards).size !== cards.length) return 'Pick cards from your hand';
      const h = R.classify(cards);
      if (!h) return 'That isn\'t a hand';
      if (this.mustInclude != null && !cards.includes(this.mustInclude)) return 'First play must include ' + R.label(this.mustInclude);
      if (this.table && !R.beats(h, this.table.h)) return this.table.h.size !== h.size ? 'Play ' + this.table.h.size + ' card' + (this.table.h.size > 1 ? 's' : '') : 'Doesn\'t beat the table';
      this.checkBlock(seat, h);
      this.hands[seat] = hand.filter((c) => !cards.includes(c));
      const boost = R.rocketOf(h);
      this.rocket = Math.min(R.ROCKET_CAP, this.rocket * boost);
      this.table = { h, seat, boost };
      this.mustInclude = null;
      this.lastAction = this.lastAction.map((x, i) => (i === seat ? 'play' : x === 'pass' ? null : x));
      this.lastAction[seat] = 'play';
      this.playStamp = Date.now();
      if (!this.hands[seat].length) this.endGame(seat);
      else if (h.size < 5 && cards.includes(TWO_OF_SPADES)) {
        /* nothing beats a single, pair or triple with the 2♠: everyone else passes automatically */
        this.phase = 'sweep';
        this.lastAction = this.lastAction.map((_, i) => (i === seat ? 'play' : 'pass'));
        this.sweepAt = Date.now() + SWEEP_MS;
      } else this.advance();
      this.changed();
      return null;
    }

    /* when the next player is down to one card, you must block with your highest single: lead a combination or
     * your top card, and on a single, beat it with your top card if you can. If you don't and that player goes out,
     * you pay everyone's losses for the game. */
    checkBlock(seat, h) {
      const next = (seat + 1) % SEATS;
      if (this.hands[next].length !== 1) return;
      const hand = this.hands[seat];
      const top = hand[hand.length - 1];
      let failed = false;
      if (!this.table) failed = !!h && h.size === 1 && h.cards[0] !== top;
      else if (this.table.h.size === 1 && top > this.table.h.cards[0]) failed = !h || h.cards[0] !== top;
      if (failed) this.blame = { seat, victim: next };
    }

    /* after a 2♠: clear the table and let the same player lead again */
    endSweep() {
      this.phase = 'play';
      this.turn = (this.table.seat + SEATS - 1) % SEATS;
      this.advance();
      this.changed();
    }

    advance() {
      this.turn = (this.turn + 1) % SEATS;
      /* everyone else passed: the table clears and the last player leads */
      if (this.table && this.turn === this.table.seat) {
        this.table = null;
        this.lastAction = [null, null, null];
        if (this.blame && this.turn !== this.blame.victim) this.blame = null;
      }
      this.startTurn();
    }

    endGame(winner) {
      const left = this.hands.map((h) => h.length);
      const pen = this.hands.map((h) => R.penalty(h));
      const pts = R.settle(pen);
      const chips = pts.map((p) => p * this.rocket * BASE_BET);
      /* didn't block the player who went out: pay the other loser's chips too */
      const blame = this.blame && this.blame.victim === winner ? this.blame.seat : null;
      if (blame != null) {
        chips.forEach((c, i) => {
          if (i !== blame && i !== winner && c < 0) { chips[blame] += c; chips[i] = 0; pts[blame] += pts[i]; pts[i] = 0; }
        });
      }
      chips.forEach((c, i) => (this.seats[i].total += c));
      this.lastWinner = winner;
      this.phase = this.gameNo >= MATCH_GAMES ? 'over' : 'result';
      this.results = { winner, left, pen, pts, chips, blame, rocket: this.rocket, hands: this.hands.map((h) => h.slice()) };
      this.ready = new Set();
      this.resultAt = Date.now();
    }

    markReady(seat) {
      if (this.phase !== 'result') return null;
      this.ready.add(seat);
      this.changed();
      return null;
    }

    tick() {
      const now = Date.now();
      if (this.phase === 'result') {
        const humans = this.seats.map((s, i) => i).filter((i) => this.seats[i].kind !== 'bot');
        if (humans.every((i) => this.ready.has(i)) || now - this.resultAt > 20000) this.deal();
        return;
      }
      if (this.phase === 'extra') {
        const bot = this.seats[this.chooser].kind === 'bot';
        if (bot && now >= this.botAt) this.takeExtra(this.chooser, botTakes(this.extra));
        else if (!bot && now > this.deadline) this.takeExtra(this.chooser, false);
        return;
      }
      if (this.phase === 'sweep') {
        if (now >= this.sweepAt) this.endSweep();
        return;
      }
      if (this.phase !== 'play') return;
      const seat = this.turn;
      if (this.seats[seat].kind === 'bot') {
        if (now >= this.botAt) this.botMove(seat);
        return;
      }
      if (now > this.deadline) {
        /* time's up: pass, or lead the lowest card you must play */
        if (this.table) this.act(seat, { type: 'pass' });
        else this.act(seat, { type: 'play', cards: [this.mustInclude != null ? this.mustInclude : this.hands[seat][0]] });
      }
    }

    botMove(seat) {
      const hand = this.hands[seat];
      const top = hand[hand.length - 1];
      const nextOnOne = this.hands[(seat + 1) % SEATS].length === 1;
      /* block when the next player is on one card */
      if (nextOnOne && this.table && this.table.h.size === 1) {
        if (top > this.table.h.cards[0]) this.act(seat, { type: 'play', cards: [top] });
        else this.act(seat, { type: 'pass' });
        return;
      }
      const move = botChoose(hand, this.table, this.mustInclude, Math.min(...this.hands.filter((_, i) => i !== seat).map((h) => h.length)), nextOnOne);
      if (move && !this.act(seat, { type: 'play', cards: move.cards })) return;
      if (this.table) this.act(seat, { type: 'pass' });
      else this.act(seat, { type: 'play', cards: [this.mustInclude != null ? this.mustInclude : this.hands[seat][0]] });
    }

    /* what one seat is allowed to see */
    view(seat) {
      return {
        matchId: this.matchId,
        gameNo: this.gameNo,
        matchLen: MATCH_GAMES,
        mySeat: seat,
        phase: this.phase,
        players: this.seats.map((s, i) => ({ name: s.name, kind: s.kind === 'bot' ? 'bot' : 'human', count: this.hands[i].length, total: s.total, last: this.lastAction[i], ready: this.ready.has(i) })),
        hand: this.hands[seat].slice(),
        table: this.table ? { cards: this.table.h.cards, type: this.table.h.type, seat: this.table.seat, boost: this.table.boost } : null,
        rocket: this.rocket,
        turn: this.turn,
        timeLeft: Math.max(0, (this.deadline - Date.now()) / 1000),
        mustInclude: this.mustInclude,
        chooser: this.chooser,
        extra: this.phase === 'extra' ? this.extra : null,
        extraTaken: this.phase === 'play' && this.extraTaken && this.table == null && this.hands.every((h) => h.length >= HAND) ? this.extraTaken : null,
        results: this.results,
        playStamp: this.playStamp || 0,
      };
    }
  }

  /* computer player takes the extra card when it's high or pairs up with the hand */
  function botTakes(card) {
    return R.rank(card) >= 3;
  }

  /* computer player: dump low cards in big groups when leading; follow with the cheapest winning hand;
   * hold 2s and AA/22 unless someone is close to going out */
  function botChoose(hand, table, mustInclude, minOpp, nextOnOne) {
    const all = R.allHands(hand);
    if (table) {
      const options = all.filter((h) => R.beats(h, table.h)).sort((a, b) => a.key - b.key);
      if (!options.length) return null;
      const pick = options[0];
      const precious = pick.cards.some((c) => R.rank(c) === 12) || (pick.type === 'pair' && R.rank(pick.cards[0]) >= 11);
      if (precious && minOpp > 4 && hand.length > 4 && Math.random() < 0.6) return null;
      return pick;
    }
    let pool = all;
    if (mustInclude != null) pool = all.filter((h) => h.cards.includes(mustInclude));
    else {
      const low = hand[0];
      const withLow = all.filter((h) => h.cards.includes(low));
      if (withLow.length) pool = withLow;
    }
    if (minOpp === 1 || nextOnOne) {
      const multi = pool.filter((h) => h.size > 1);
      if (multi.length) pool = multi;
      else return all.filter((h) => h.size === 1).sort((a, b) => b.key - a.key)[0];
    }
    return pool.sort((a, b) => b.size - a.size || a.key - b.key)[0];
  }

  /* ======================= networking (PeerJS / WebRTC) ======================= */
  let peerLoading = null;
  function loadPeer() {
    if (window.Peer) return Promise.resolve();
    if (!peerLoading) {
      peerLoading = new Promise((resolve, reject) => {
        const load = (k) => {
          if (k >= PEER_SRC.length) { peerLoading = null; reject(new Error('Couldn\'t load the multiplayer library. Check your connection.')); return; }
          const s = document.createElement('script');
          s.src = PEER_SRC[k];
          s.onload = () => (window.Peer ? resolve() : load(k + 1));
          s.onerror = () => load(k + 1);
          document.head.appendChild(s);
        };
        load(0);
      });
    }
    return peerLoading;
  }
  function newCode() {
    let s = '';
    for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    return s;
  }

  /* stays the same across reloads, so a friend who rejoins gets their old seat instead of a second one */
  function deviceId() {
    let id = UT.store.get('r2id', '');
    if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); UT.store.set('r2id', id); }
    return id;
  }
  const SILENT_MS = 15000;
  /* how phones find a direct route to each other (PeerJS's own relay servers no longer exist, so they're left out) */
  const PEER_OPTS = { config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] } };
  const RELAY_AFTER = 5000; /* give a direct connection this long before trying the backup route */

  /* host side of a room: collects friends, then serves the game */
  class HostRoom {
    constructor(name) {
      this.name = name;
      this.guests = []; /* { name, conn } */
      this.onLobby = () => {};
      this.listeners = new Set();
    }
    async open() {
      let failed = null;
      for (let tries = 0; tries < 4; tries++) {
        this.code = newCode();
        failed = null;
        try {
          await loadPeer();
          await this.openPeer();
          break;
        } catch (e) {
          failed = e;
          if (!(e && e.type === 'unavailable-id')) break;
        }
      }
      if (this.closed) { this.close(); return this.code; }
      const greet = (conn) => {
        conn.on('data', (m) => this.fromGuest(conn, m));
        conn.on('close', () => this.dropped(conn));
        conn.on('error', () => this.dropped(conn));
      };
      if (UT.Relay && UT.Relay.available()) this.relay = new UT.Relay.Host(this.code, greet);
      if (failed) {
        /* no direct sign-up: the table can still run on the backup route alone */
        const until = Date.now() + 8000;
        while (this.relay && !this.relay.up && !this.closed && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
        if (!this.relay || !this.relay.up) throw failed;
      } else {
        this.peer.on('connection', greet);
        /* Phones cut the broker connection when the host leaves the page (say, to text the code). Friends already
         * in stay connected, but nobody new can find the room until we sign back in, so keep doing that. */
        this.peer.on('disconnected', () => setTimeout(() => this.signIn(), 500));
      }
      this.onVis = () => {
        if (document.hidden) { this.hidAt = Date.now(); return; }
        /* old sockets can look alive after a sleep: replace them */
        const slept = this.hidAt && Date.now() - this.hidAt > 3000;
        if (slept && this.relay) this.relay.wake();
        if (slept && !this.started && this.peer && !this.peer.disconnected) this.peer.disconnect();
        this.signIn();
      };
      document.addEventListener('visibilitychange', this.onVis);
      this.lastTick = Date.now();
      this.beat = setInterval(() => this.tick(), 3000);
      return this.code;
    }
    openPeer() {
      return new Promise((resolve, reject) => {
        const p = new window.Peer(ROOM_PREFIX + this.code, PEER_OPTS);
        const quit = (e) => { clearTimeout(timer); p.destroy(); reject(e); };
        const timer = setTimeout(() => quit(new Error('no answer from the sign-up server')), 12000);
        p.on('open', () => { clearTimeout(timer); this.peer = p; resolve(); });
        p.on('error', (e) => { if (!this.peer) quit(e); });
      });
    }
    signIn() {
      const p = this.peer;
      if (this.started || !p || p.destroyed || !p.disconnected) return;
      try { p.reconnect(); } catch (e) { /* the next tick tries again */ }
    }
    tick() {
      const now = Date.now();
      /* our own page was asleep: friends weren't silent, we just weren't listening */
      if (now - this.lastTick > 6000) this.guests.forEach((g) => { g.conn.seen = now; });
      this.lastTick = now;
      this.guests.forEach((g) => g.conn.open && g.conn.send({ t: 'ping' }));
      if (this.started) {
        if (this.relay && !this.guests.some((g) => g.conn.relay)) { this.relay.close(); this.relay = null; }
        return;
      }
      /* the backup route can lose a message, so repeat the seat list there */
      const names = this.names();
      this.guests.forEach((g) => g.conn.relay && g.conn.send({ t: 'lobby', names }));
      this.signIn();
      const n = this.guests.length;
      this.guests = this.guests.filter((g) => now - g.conn.seen < SILENT_MS);
      if (this.guests.length !== n) this.lobbyChanged();
    }
    fromGuest(conn, m) {
      if (!m || typeof m !== 'object') return;
      conn.seen = Date.now();
      if (m.t === 'hello') {
        if (this.guests.some((g) => g.conn === conn)) return; /* a repeat */
        const name = UT.lb ? UT.lb.clean(m.name) || 'Friend' : String(m.name || 'Friend').slice(0, 12);
        conn.who = { name, id: String(m.id || '').slice(0, 40), conn };
        this.seat(conn);
        return;
      }
      /* someone we gave up on is back (their phone was asleep): seat them again if there's room */
      if (conn.who && !this.started && !this.guests.includes(conn.who)) this.seat(conn);
      this.listeners.forEach((fn) => fn(conn, m));
    }
    seat(conn) {
      const who = conn.who;
      if (!this.started && who.id) this.guests = this.guests.filter((g) => g.id !== who.id);
      if (this.started || this.guests.length >= SEATS - 1) { conn.who = null; conn.send({ t: 'full' }); return; }
      this.guests.push(who);
      this.lobbyChanged();
    }
    dropped(conn) {
      const i = this.guests.findIndex((g) => g.conn === conn);
      if (i < 0) return;
      if (!this.started) { this.guests.splice(i, 1); this.lobbyChanged(); }
      this.listeners.forEach((fn) => fn(conn, { t: 'left' }));
    }
    names() { return [this.name].concat(this.guests.map((g) => g.name)); }
    lobbyChanged() {
      const names = this.names();
      this.guests.forEach((g) => g.conn.open && g.conn.send({ t: 'lobby', names }));
      this.onLobby(names);
    }
    close() {
      this.closed = true;
      if (this.relay) this.relay.close();
      clearInterval(this.beat);
      if (this.onVis) document.removeEventListener('visibilitychange', this.onVis);
      try { this.peer && this.peer.destroy(); } catch (e) { /* already closed */ }
    }
  }

  /* guest side: connects to a host's room code */
  class GuestRoom {
    constructor(name, code) {
      this.name = name;
      this.code = code.toUpperCase().replace(/[^A-Z]/g, '');
      this.onLobby = () => {};
      this.onMsg = () => {};
      this.onClosed = () => {};
      this.onStatus = () => {};
    }
    async open() {
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          settled = true;
          this.close();
          reject(new Error('Couldn\'t reach table ' + this.code + '. Check the code, and ask the host to keep the game open on screen.'));
        }, 30000);
        const adopt = (conn) => {
          if (settled || this.closed) { conn.close(); return; }
          settled = true;
          clearTimeout(timer);
          clearTimeout(this.redial);
          clearTimeout(this.relayT);
          this.conn = conn;
          if (conn.relay) { this.dropPeer(); } else if (this.relay) { this.relay.close(); this.relay = null; }
          this.heard = Date.now();
          conn.on('data', (m) => {
            this.heard = Date.now();
            if (!m || m.t === 'ping') return;
            if (m.t === 'view') this.lastView = m.v;
            if (m.t === 'lobby' || m.t === 'view') this.seated = true;
            if (m.t === 'lobby') this.onLobby(m.names);
            else this.onMsg(m);
          });
          conn.on('close', () => this.onClosed());
          conn.send({ t: 'hello', name: this.name, id: deviceId() });
          let beats = 0;
          this.beat = setInterval(() => {
            /* the backup route can lose a message: repeat the hello until the host has seated us */
            if (conn.relay && !this.seated && ++beats < 5) conn.send({ t: 'hello', name: this.name, id: deviceId() });
            else this.send({ t: 'ping' });
          }, 3000);
          resolve();
        };
        const tryRelay = () => {
          clearTimeout(this.relayT);
          if (settled || this.closed || this.relay || !UT.Relay || !UT.Relay.available()) return;
          this.onStatus('Direct connection blocked, trying the backup route…');
          this.relay = new UT.Relay.Guest(this.code, adopt);
        };
        if (UT.Relay && UT.Relay.forced) { tryRelay(); return; }
        this.relayT = setTimeout(tryRelay, RELAY_AFTER);
        loadPeer().then(() => { if (!settled && !this.closed) this.direct(adopt, tryRelay); }, tryRelay);
      });
    }
    /* phone to phone; keeps asking, because a request sent while the host's phone is asleep just vanishes */
    direct(adopt, tryRelay) {
      const p = new window.Peer(PEER_OPTS);
      this.peer = p;
      let trying = null;
      const dial = () => {
        clearTimeout(this.redial);
        if (p.destroyed || this.conn) return;
        const old = trying;
        trying = null;
        if (old) old.close();
        this.redial = setTimeout(dial, 8000);
        const conn = p.connect(ROOM_PREFIX + this.code, { reliable: true });
        if (!conn) return;
        trying = conn;
        conn.on('open', () => (trying === conn ? adopt(conn) : conn.close()));
      };
      p.on('open', dial);
      p.on('error', (e) => {
        if (this.conn) return;
        /* the host may be signing back in after leaving the page: ask again shortly */
        if (e && e.type === 'peer-unavailable') { clearTimeout(this.redial); this.redial = setTimeout(dial, 1500); } else tryRelay();
      });
    }
    dropPeer() { try { this.peer && this.peer.destroy(); } catch (e) { /* already closed */ } }
    send(m) { if (this.conn && this.conn.open) this.conn.send(m); }
    close() {
      this.closed = true;
      clearInterval(this.beat);
      clearTimeout(this.redial);
      clearTimeout(this.relayT);
      if (this.relay) this.relay.close();
      this.dropPeer();
    }
  }

  /* ======================= the screen ======================= */
  class Rocket2 {
    /* opts.session: { mode: 'solo' } | { mode: 'host', room } | { mode: 'guest', room } */
    constructor(opts) {
      this.onEnd = opts.onEnd;
      this.onRecord = opts.onRecord || (() => {});
      this.session = opts.session || { mode: 'solo' };
      this.popups = new UT.Popups();
      this.W = 960;
      this.H = 540;
      this.clock = 0;
      this.sel = new Set();
      this.sortBySuit = false;
      this.msg = '';
      this.msgT = 0;
      this.view = null;
      this.viewAt = 0;
      this.lastStamp = 0;
      this.ended = false;
      this.myName = UT.lb ? UT.lb.savedName() || 'You' : 'You';
      const s = this.session;
      if (s.mode === 'guest') {
        s.room.onMsg = (m) => this.fromHost(m);
        s.room.onClosed = () => { this.hostLeft = true; };
        if (s.room.lastView) { this.view = s.room.lastView; this.viewAt = performance.now(); }
      } else {
        const seats = [{ name: s.mode === 'host' ? s.room.name : this.myName, kind: 'local' }];
        const guests = s.mode === 'host' ? s.room.guests.slice(0, SEATS - 1) : [];
        guests.forEach((g) => seats.push({ name: g.name, kind: 'remote', conn: g.conn }));
        const bots = BOT_NAMES.slice().sort(() => Math.random() - 0.5);
        while (seats.length < SEATS) seats.push({ name: bots.pop(), kind: 'bot' });
        if (s.mode === 'host') {
          s.room.started = true;
          s.room.listeners.clear();
          s.room.listeners.add((conn, m) => this.fromGuest(conn, m));
          guests.forEach((g) => g.conn.open && g.conn.send({ t: 'start' }));
        }
        this.engine = new Engine(seats, (e) => this.broadcast(e));
        if (s.mode === 'host') {
          /* hand a silent seat (closed app, lost signal) to a bot after 15 s */
          let last = Date.now();
          this.beat = setInterval(() => {
            const now = Date.now();
            const slept = now - last > 6000;
            last = now;
            this.engine.seats.forEach((seat, i) => {
              if (seat.kind !== 'remote' || !seat.conn) return;
              if (seat.conn.relay) seat.conn.send({ t: 'view', v: this.engine.view(i) }); /* repeat: the backup route can lose one */
              if (slept) seat.conn.seen = now;
              else if (now - seat.conn.seen > SILENT_MS) this.fromGuest(seat.conn, { t: 'left' });
            });
          }, 3000);
        }
      }
    }

    destroy() {
      if (this.engine) this.engine.destroy();
      clearInterval(this.beat);
      if (this.session.room) setTimeout(() => this.session.room.close(), 300);
    }

    /* ---------- host: relay to friends ---------- */
    broadcast(e) {
      e.seats.forEach((s, i) => { if (s.kind === 'remote' && s.conn && s.conn.open) s.conn.send({ t: 'view', v: e.view(i) }); });
    }
    fromGuest(conn, m) {
      const e = this.engine;
      const seat = e.seats.findIndex((s) => s.conn === conn);
      if (seat < 0) return;
      if (m.t === 'left') {
        if (e.seats[seat].kind === 'bot') return;
        e.seats[seat].kind = 'bot';
        e.seats[seat].name += ' (bot)';
        this.flash(e.seats[seat].name.replace(' (bot)', '') + ' left: a bot takes over');
        e.changed();
        return;
      }
      if (m.t === 'act') {
        const err = e.act(seat, m.a || {});
        if (err) conn.send({ t: 'err', msg: err });
      }
    }
    /* ---------- guest: views from the host ---------- */
    fromHost(m) {
      if (m.t === 'view') { this.view = m.v; this.viewAt = performance.now(); }
      else if (m.t === 'err') this.flash(m.msg);
    }

    send(a) {
      if (this.engine) {
        const err = this.engine.act(this.engine.seats.findIndex((s) => s.kind === 'local'), a);
        if (err) { this.flash(err); UT.sfx.nope(); return false; }
        return true;
      }
      if (this.hostGone) { this.flash('The host left the game'); return false; }
      this.session.room.send({ t: 'act', a });
      return true;
    }

    flash(m) { this.msg = m; this.msgT = 2.6; }

    current() {
      if (this.engine) return this.engine.view(this.engine.seats.findIndex((s) => s.kind === 'local'));
      if (!this.view) return null;
      const v = Object.assign({}, this.view);
      v.timeLeft = Math.max(0, v.timeLeft - (performance.now() - this.viewAt) / 1000);
      return v;
    }

    resize(W, H) {
      this.W = W;
      this.H = H;
      const cw = 80;
      const ch = 112;
      const handY = H - ch - 10;
      const bh = 42;
      const by = handY - 22 - 10 - bh;
      const bw = 120;
      const gap = 10;
      const x0 = W - 14 - (bw * 3 + gap * 2);
      const box = (k) => ({ x: x0 + k * (bw + gap), y: by, w: bw, h: bh });
      this.L = {
        cw, ch, handY, handX0: 12, handX1: W - 12, rowY: by,
        btn: { sort: box(0), pass: box(1), play: box(2) },
      };
    }

    sortedHand(v) {
      const h = v.hand.slice();
      return this.sortBySuit ? h.sort((a, b) => R.suit(a) - R.suit(b) || a - b) : h.sort((a, b) => a - b);
    }
    handLayout(v) {
      const L = this.L;
      const cards = this.sortedHand(v);
      const n = cards.length;
      const span = L.handX1 - L.handX0 - L.cw;
      const step = n > 1 ? Math.min(L.cw + 4, span / (n - 1)) : 0;
      const x0 = L.handX0 + (span - step * (n - 1)) / 2;
      return cards.map((c, i) => ({ c, x: x0 + i * step, y: L.handY - (this.sel.has(c) ? 22 : 0) }));
    }

    seatPos(v, seat) {
      /* me at the bottom, the next player on the right, the one after on the left */
      const rel = (seat - v.mySeat + SEATS) % SEATS;
      if (rel === 0) return { x: 70, y: this.H - 150, side: 'me' };
      if (rel === 1) return { x: this.W - 90, y: 150, side: 'right' };
      return { x: 90, y: 150, side: 'left' };
    }

    /* ---------- input ---------- */
    inBox(x, y, b) { return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h; }

    onDown(x, y) {
      const v = this.current();
      if (!v) return;
      const L = this.L;
      if (v.phase === 'result') { if (this.send({ type: 'ready' })) UT.sfx.tap(); return; }
      if (v.phase === 'over') { if (this.overT > 4.5) this.finish(v); else if (this.overT > 0.6) this.overT = 4; return; }
      if (v.phase === 'extra') {
        if (v.chooser !== v.mySeat || !this.extraBtns) return;
        if (this.inBox(x, y, this.extraBtns.take)) { this.send({ type: 'extra', take: true }); UT.sfx.deal(); }
        else if (this.inBox(x, y, this.extraBtns.leave)) { this.send({ type: 'extra', take: false }); UT.sfx.tap(); }
        return;
      }
      const B = L.btn;
      if (this.inBox(x, y, B.sort)) { this.sortBySuit = !this.sortBySuit; UT.sfx.tap(); return; }
      const myTurn = v.phase === 'play' && v.turn === v.mySeat;
      if (this.inBox(x, y, B.play)) {
        if (!myTurn) { this.flash('Wait for your turn'); return; }
        if (this.send({ type: 'play', cards: [...this.sel] })) { this.sel.clear(); UT.sfx.deal(); }
        return;
      }
      if (this.inBox(x, y, B.pass)) {
        if (!myTurn) { this.flash('Wait for your turn'); return; }
        if (this.send({ type: 'pass' })) { this.sel.clear(); UT.sfx.tap(); }
        return;
      }
      const lay = this.handLayout(v);
      for (let i = lay.length - 1; i >= 0; i--) {
        const p = lay[i];
        if (x >= p.x && x <= p.x + L.cw && y >= p.y && y <= p.y + L.ch + 22) {
          if (this.sel.has(p.c)) this.sel.delete(p.c);
          else this.sel.add(p.c);
          UT.sfx.select();
          return;
        }
      }
    }

    finish(v) {
      if (this.ended) return;
      this.ended = true;
      this.state = 'done';
      const me = v.players[v.mySeat];
      const ranked = v.players.map((p, i) => ({ name: p.name, total: p.total, me: i === v.mySeat })).sort((a, b) => b.total - a.total);
      const res = { game: 'rocket2', score: me.total, games: v.matchLen, place: ranked.findIndex((r) => r.me) + 1, standings: ranked, online: this.session.mode !== 'solo' };
      this.onRecord(res);
      this.onEnd(res);
    }

    /* ---------- loop ---------- */
    update(dt) {
      this.clock += dt;
      this.popups.update(dt);
      this.msgT = Math.max(0, this.msgT - dt);
      if (this.session.mode === 'guest') this.hostGone = this.hostLeft || Date.now() - (this.session.room.heard || Date.now()) > SILENT_MS;
      const v = this.current();
      if (!v) return;
      /* prune selection to cards still in hand */
      [...this.sel].forEach((c) => { if (!v.hand.includes(c)) this.sel.delete(c); });
      if (v.playStamp !== this.lastStamp) {
        this.lastStamp = v.playStamp;
        if (v.table && v.table.boost > 1) {
          this.popups.add('ROCKET ×' + v.table.boost + '!', this.W / 2, 150, C.amber, 34);
          UT.sfx.heat();
          this.boostFlash = 1;
        } else if (v.table) UT.sfx.deal();
      }
      this.boostFlash = Math.max(0, (this.boostFlash || 0) - dt * 1.5);
      if (v.phase === 'over') {
        this.overT = (this.overT || 0) + dt;
        if (!this.recorded) {
          this.recorded = true;
          const me = v.players[v.mySeat];
          if (me.total > 0) UT.sfx.win(); else UT.sfx.lose();
        }
      }
      if (v.phase === 'result' && this.lastResult !== v.gameNo) {
        this.lastResult = v.gameNo;
        if (v.results && v.results.winner === v.mySeat) UT.sfx.win(); else UT.sfx.lose();
      }
      if (v.phase === 'play' && v.turn === v.mySeat) {
        const whole = Math.ceil(v.timeLeft);
        if (whole <= 5 && whole !== this.lastTick) { this.lastTick = whole; UT.sfx.tick(); }
      }
    }

    /* ---------- drawing ---------- */
    draw(g) {
      const W = this.W;
      const H = this.H;
      const bg = g.createRadialGradient(W / 2, H * 0.45, 40, W / 2, H * 0.45, W * 0.75);
      bg.addColorStop(0, '#1d6b5c');
      bg.addColorStop(1, '#0a2b2f');
      g.fillStyle = bg;
      g.fillRect(0, 0, W, H);
      g.strokeStyle = 'rgba(255,255,255,0.06)';
      g.lineWidth = 2;
      g.beginPath();
      g.ellipse(W / 2, H * 0.44, W * 0.36, H * 0.26, 0, 0, Math.PI * 2);
      g.stroke();
      const v = this.current();
      if (!v) {
        D.text(g, this.hostGone ? 'The host left the game' : 'Waiting for the host to deal…', W / 2, H / 2, 22, C.text, { weight: 800 });
        return;
      }
      this.drawRocket(g, v);
      v.players.forEach((p, i) => { if (i !== v.mySeat) this.drawOpponent(g, v, i); });
      this.drawTable(g, v);
      this.drawMe(g, v);
      this.drawHand(g, v);
      this.drawButtons(g, v);
      this.popups.draw(g);
      if (this.msgT > 0) {
        const my = this.L.rowY - 30;
        g.globalAlpha = Math.min(1, this.msgT);
        g.fillStyle = 'rgba(7,11,22,0.85)';
        D.rrect(g, W / 2 - 200, my - 17, 400, 34, 17);
        g.fill();
        D.text(g, this.msg, W / 2, my, 14, C.amber, { weight: 800 });
        g.globalAlpha = 1;
      }
      if (this.hostGone && v.phase !== 'over') {
        const { y } = this.panel(g, 460, 150);
        D.text(g, 'LOST THE HOST', W / 2, y + 50, 24, C.coral, { family: UT.font.display, weight: 400 });
        D.text(g, 'The host left or lost signal. Tap pause → Leave table.', W / 2, y + 92, 14, '#fff', { weight: 700 });
        return;
      }
      if (v.phase === 'extra') this.drawExtra(g, v);
      if (v.phase === 'result' || (v.phase === 'over' && (this.overT || 0) < 4)) this.drawResults(g, v);
      else if (v.phase === 'over') this.drawFinal(g, v);
    }

    drawRocket(g, v) {
      const cx = this.W / 2;
      const glow = this.boostFlash || 0;
      g.save();
      g.translate(cx - 70, 34);
      g.rotate(-0.6);
      g.fillStyle = '#ff7a2e';
      g.beginPath();
      g.moveTo(-6, 14); g.lineTo(0, 26 + Math.sin(this.clock * 30) * 4); g.lineTo(6, 14);
      g.fill();
      g.fillStyle = '#f3eee3';
      g.beginPath();
      g.moveTo(0, -20); g.quadraticCurveTo(11, -6, 8, 14); g.lineTo(-8, 14); g.quadraticCurveTo(-11, -6, 0, -20);
      g.fill();
      g.fillStyle = '#e2412f';
      g.beginPath(); g.moveTo(-8, 6); g.lineTo(-15, 16); g.lineTo(-8, 14); g.fill();
      g.beginPath(); g.moveTo(8, 6); g.lineTo(15, 16); g.lineTo(8, 14); g.fill();
      g.fillStyle = '#58b4ff';
      g.beginPath(); g.arc(0, -4, 4, 0, Math.PI * 2); g.fill();
      g.restore();
      D.text(g, '×' + v.rocket, cx + 4, 34, 34 + glow * 10, v.rocket > 1 ? C.amber : C.text, { family: UT.font.display, weight: 400, stroke: '#0a2b2f', strokeWidth: 6 });
      D.text(g, 'ROCKET TWOS · GAME ' + v.gameNo + ' OF ' + v.matchLen + ' · BET ' + BASE_BET, cx, 66, 11, 'rgba(243,238,227,0.7)', { weight: 800 });
    }

    avatar(g, x, y, p, active, timeFrac) {
      g.fillStyle = p.kind === 'bot' ? '#3b4a6b' : '#7b4fd6';
      g.beginPath();
      g.arc(x, y, 26, 0, Math.PI * 2);
      g.fill();
      D.text(g, p.name.slice(0, 1).toUpperCase(), x, y + 1, 22, '#fff', { family: UT.font.display, weight: 400 });
      if (active) {
        g.strokeStyle = timeFrac < 0.2 ? C.coral : C.mint;
        g.lineWidth = 5;
        g.beginPath();
        g.arc(x, y, 31, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * timeFrac);
        g.stroke();
      }
    }

    drawOpponent(g, v, i) {
      const p = v.players[i];
      const pos = this.seatPos(v, i);
      const active = v.phase === 'play' && v.turn === i;
      this.avatar(g, pos.x, pos.y, p, active, v.timeLeft / TURN_TIME);
      D.text(g, p.name, pos.x, pos.y + 44, 13, '#fff', { weight: 800 });
      D.text(g, (p.total >= 0 ? '+' : '') + p.total.toLocaleString(), pos.x, pos.y + 62, 12, p.total >= 0 ? C.mint : C.coral, { weight: 800 });
      /* fanned backs with the count */
      const dir = pos.side === 'left' ? 1 : -1;
      const bx = pos.x + dir * 58;
      for (let k = 0; k < Math.min(6, p.count); k++) this.drawBack(g, bx + dir * k * 4 - 17, pos.y - 30 + k * 3, 34, 48);
      g.fillStyle = p.count <= 3 ? C.coral : 'rgba(7,11,22,0.85)';
      g.beginPath();
      g.arc(bx + dir * 14, pos.y + 22, 15, 0, Math.PI * 2);
      g.fill();
      D.text(g, String(p.count), bx + dir * 14, pos.y + 23, 14, '#fff', { weight: 800 });
      if (p.last === 'pass') this.bubble(g, pos.x, pos.y - 46, 'PASS');
    }

    bubble(g, x, y, t) {
      g.fillStyle = C.coral;
      D.rrect(g, x - 30, y - 13, 60, 26, 13);
      g.fill();
      D.text(g, t, x, y + 1, 12, '#fff', { weight: 800 });
    }

    drawTable(g, v) {
      if (!v.table) {
        const leader = v.players[v.turn];
        if (v.phase !== 'play') return;
        D.text(g, v.turn === v.mySeat ? 'Your lead: play anything' : leader.name + ' leads', this.W / 2, this.H * 0.36, 16, 'rgba(243,238,227,0.8)', { weight: 800 });
        const t = v.extraTaken;
        if (t) D.text(g, (t.seat === v.mySeat ? 'You' : v.players[t.seat].name) + (t.take ? ' swapped the 3♦ for the ' + R.label(t.card) : ' kept the 3♦ (left the ' + R.label(t.card) + ')'), this.W / 2, this.H * 0.36 + 26, 13, C.dim, { weight: 800 });
        return;
      }
      const cards = v.table.cards;
      const cw = 58;
      const step = 34;
      const x0 = this.W / 2 - (cw + step * (cards.length - 1)) / 2;
      const y = this.H * 0.36 - 62;
      cards.forEach((c, k) => this.drawCard(g, c, x0 + k * step, y, cw, 82, {}));
      const name = R.NAMES[v.table.type] || v.table.type;
      D.text(g, v.players[v.table.seat].name + ': ' + name + (v.table.boost > 1 ? '  ·  ROCKET ×' + v.table.boost : ''), this.W / 2, y + 100, 14, v.table.boost > 1 ? C.amber : '#fff', { weight: 800 });
    }

    drawMe(g, v) {
      const p = v.players[v.mySeat];
      const x = 42;
      const y = this.L.rowY + 14;
      const active = (v.phase === 'play' || v.phase === 'extra') && v.turn === v.mySeat;
      this.avatar(g, x, y, p, active, v.timeLeft / (v.phase === 'extra' ? EXTRA_TIME : TURN_TIME));
      D.text(g, p.name + '  ' + (p.total >= 0 ? '+' : '') + p.total.toLocaleString(), x + 36, y - 8, 13, '#fff', { align: 'left', weight: 800 });
      const status = v.phase === 'extra' ? (v.chooser === v.mySeat ? 'Swap your 3♦?' : v.players[v.chooser].name + ' is deciding') : v.phase === 'sweep' ? '2♠ can\'t be beaten: all pass' : v.phase !== 'play' ? '' : active ? 'Your turn · ' + Math.ceil(v.timeLeft) + 's' : 'Waiting for ' + v.players[v.turn].name;
      D.text(g, status, x + 36, y + 12, 13, active ? C.amber : 'rgba(243,238,227,0.7)', { align: 'left', weight: 800 });
      if (p.last === 'pass') this.bubble(g, x + 70, y - 34, 'PASS');
    }

    drawHand(g, v) {
      const L = this.L;
      this.handLayout(v).forEach((p) => this.drawCard(g, p.c, p.x, p.y, L.cw, L.ch, { selected: this.sel.has(p.c), must: v.mustInclude === p.c }));
    }

    drawButtons(g, v) {
      const B = this.L.btn;
      const myTurn = v.phase === 'play' && v.turn === v.mySeat;
      const sel = [...this.sel];
      const h = sel.length ? R.classify(sel) : null;
      const legal = myTurn && h && (v.mustInclude == null || sel.includes(v.mustInclude)) && (!v.table || R.beats(h, { size: v.table.cards.length, type: v.table.type, key: R.classify(v.table.cards).key }));
      const btn = (b, text, fill, on, sub) => {
        g.fillStyle = on ? fill : 'rgba(255,255,255,0.12)';
        D.rrect(g, b.x, b.y, b.w, b.h, 12);
        g.fill();
        D.text(g, text, b.x + b.w / 2, b.y + b.h / 2 + (sub ? -6 : 1), 15, on ? '#0a2b2f' : 'rgba(255,255,255,0.5)', { family: UT.font.display, weight: 400 });
        if (sub) D.text(g, sub, b.x + b.w / 2, b.y + b.h / 2 + 11, 9, on ? '#0a2b2f' : 'rgba(255,255,255,0.5)', { weight: 800 });
      };
      btn(B.sort, this.sortBySuit ? 'BY SUIT' : 'BY RANK', '#c792ea', true, 'sort');
      btn(B.pass, 'PASS', C.coral, myTurn && !!v.table, '');
      btn(B.play, 'PLAY', C.amber, legal, h ? (R.NAMES[h.type] || '') + (R.rocketOf(h) > 1 ? ' ×' + R.rocketOf(h) : '') : sel.length ? 'not a hand' : 'pick cards');
    }

    drawCard(g, c, x, y, w, h, o) {
      const rad = w * 0.1;
      g.save();
      g.shadowColor = o.selected ? C.amber : 'rgba(0,0,0,0.4)';
      g.shadowBlur = o.selected ? 16 : 5;
      g.fillStyle = '#ffffff';
      D.rrect(g, x, y, w, h, rad);
      g.fill();
      g.restore();
      g.strokeStyle = o.selected ? C.amber : o.must ? C.mint : '#c9ccd6';
      g.lineWidth = o.selected || o.must ? 3 : 1;
      D.rrect(g, x, y, w, h, rad);
      g.stroke();
      const red = R.suit(c) === 0 || R.suit(c) === 2;
      const col = red ? '#d8263a' : '#16202e';
      const rk = R.RANKS[R.rank(c)];
      D.text(g, rk, x + w * 0.1, y + w * 0.2, Math.round(w * (rk === '10' ? 0.27 : 0.32)), col, { align: 'left', weight: 800 });
      D.text(g, R.SUITS[R.suit(c)], x + w * 0.1, y + w * 0.48, Math.round(w * 0.26), col, { align: 'left', weight: 400, family: 'system-ui, sans-serif' });
      D.text(g, R.SUITS[R.suit(c)], x + w * 0.62, y + h * 0.66, Math.round(w * 0.46), col, { weight: 400, family: 'system-ui, sans-serif' });
    }

    drawBack(g, x, y, w, h) {
      g.fillStyle = '#e2672f';
      D.rrect(g, x, y, w, h, 5);
      g.fill();
      g.strokeStyle = '#fff';
      g.lineWidth = 1.5;
      D.rrect(g, x + 3, y + 3, w - 6, h - 6, 3);
      g.stroke();
    }

    panel(g, w, h) {
      const x = this.W / 2 - w / 2;
      const y = this.H / 2 - h / 2 - 10;
      g.fillStyle = 'rgba(4,14,18,0.6)';
      g.fillRect(0, 0, this.W, this.H);
      g.fillStyle = 'rgba(14,38,44,0.97)';
      D.rrect(g, x, y, w, h, 18);
      g.fill();
      g.strokeStyle = C.amber;
      g.lineWidth = 2;
      g.stroke();
      return { x, y };
    }

    drawResults(g, v) {
      const r = v.results;
      const PW = Math.min(this.W - 24, 700);
      const { x, y } = this.panel(g, PW, 440);
      const cx = this.W / 2;
      D.text(g, v.players[r.winner].name.toUpperCase() + ' WINS GAME ' + v.gameNo, cx, y + 32, 24, C.amber, { family: UT.font.display, weight: 400 });
      D.text(g, r.blame != null ? v.players[r.blame].name + ' didn\'t block ' + v.players[r.winner].name + '\'s last card: pays for everyone' : 'Penalty: 1 per card left, A = 2, 2 = 3 · settled between each pair × rocket ×' + r.rocket + ' × bet ' + BASE_BET, cx, y + 58, 12, r.blame != null ? C.coral : C.dim, { weight: 800 });
      const cols = [x + 24, x + PW * 0.42, x + PW * 0.56, x + PW * 0.72];
      ['PLAYER', 'PENALTY', 'POINTS', 'CHIPS'].forEach((t, k) => D.text(g, t, cols[k], y + 86, 11, C.dim, { align: k ? 'center' : 'left', weight: 800 }));
      v.players.forEach((p, i) => {
        const ry = y + 112 + i * 100;
        const left = (r.hands && r.hands[i]) || [];
        const step = left.length > 1 ? Math.min(30, (PW - 48 - 44) / (left.length - 1)) : 0;
        left.forEach((c, k) => this.drawCard(g, c, x + 24 + k * step, ry + 16, 44, 62, {}));
        if (!left.length) D.text(g, 'Out of cards', x + 24, ry + 46, 13, C.mint, { align: 'left', weight: 800 });
        const me = i === v.mySeat;
        D.text(g, p.name + (i === r.winner ? '  ★' : '') + (p.ready ? '  ✓' : ''), cols[0], ry, 15, me ? C.amber : '#fff', { align: 'left', weight: 800 });
        D.text(g, r.pen ? String(r.pen[i]) : String(r.left[i]), cols[1], ry, 15, '#fff', { weight: 800 });
        D.text(g, (r.pts[i] > 0 ? '+' : '') + r.pts[i], cols[2], ry, 15, '#fff', { weight: 800 });
        D.text(g, (r.chips[i] > 0 ? '+' : '') + r.chips[i].toLocaleString(), cols[3], ry, 15, r.chips[i] >= 0 ? C.mint : C.coral, { weight: 800 });
        D.text(g, 'total ' + p.total.toLocaleString(), x + PW - 24, ry, 12, C.dim, { align: 'right', weight: 700 });
      });
      const waiting = v.players.some((p) => p.kind === 'human' && !p.ready) && v.players[v.mySeat].ready;
      D.text(g, v.phase === 'over' ? 'FINAL GAME' : waiting ? 'Waiting for the others…' : 'TAP FOR THE NEXT GAME', cx, y + 424, 15, C.amber, { weight: 800 });
    }

    drawExtra(g, v) {
      const { x, y } = this.panel(g, 380, 230);
      const cx = this.W / 2;
      const mine = v.chooser === v.mySeat;
      D.text(g, 'SWAP CARD', cx, y + 30, 22, C.amber, { family: UT.font.display, weight: 400 });
      D.text(g, mine ? 'You have the 3♦. Swap it for this card?' : v.players[v.chooser].name + ' has the 3♦ and may swap it for this card', cx, y + 56, 12, '#fff', { weight: 800 });
      this.drawCard(g, v.extra, cx - 30, y + 72, 60, 84, {});
      this.extraBtns = null;
      if (mine) {
        const take = { x: cx - 150, y: y + 172, w: 140, h: 42 };
        const leave = { x: cx + 10, y: y + 172, w: 140, h: 42 };
        this.extraBtns = { take, leave };
        g.fillStyle = C.amber; D.rrect(g, take.x, take.y, take.w, take.h, 12); g.fill();
        g.fillStyle = 'rgba(255,255,255,0.15)'; D.rrect(g, leave.x, leave.y, leave.w, leave.h, 12); g.fill();
        D.text(g, 'SWAP', take.x + take.w / 2, take.y + 22, 15, '#0a2b2f', { family: UT.font.display, weight: 400 });
        D.text(g, 'KEEP 3♦', leave.x + leave.w / 2, leave.y + 22, 15, '#fff', { family: UT.font.display, weight: 400 });
        D.text(g, Math.ceil(v.timeLeft) + 's', x + 356, y + 30, 13, C.dim, { align: 'right', weight: 800 });
      } else D.text(g, 'Waiting…', cx, y + 194, 14, C.dim, { weight: 800 });
    }

    drawFinal(g, v) {
      const { x, y } = this.panel(g, 520, 280);
      const cx = this.W / 2;
      const ranked = v.players.map((p, i) => ({ p, i })).sort((a, b) => b.p.total - a.p.total);
      const meFirst = ranked[0].i === v.mySeat;
      D.text(g, meFirst ? 'YOU WIN THE MATCH!' : ranked[0].p.name.toUpperCase() + ' WINS THE MATCH', cx, y + 40, 26, C.amber, { family: UT.font.display, weight: 400 });
      ranked.forEach((r, k) => {
        const ry = y + 96 + k * 40;
        D.text(g, '#' + (k + 1) + '  ' + r.p.name, x + 40, ry, 18, r.i === v.mySeat ? C.amber : '#fff', { align: 'left', weight: 800 });
        D.text(g, (r.p.total > 0 ? '+' : '') + r.p.total.toLocaleString(), x + 480, ry, 18, r.p.total >= 0 ? C.mint : C.coral, { align: 'right', family: UT.font.display, weight: 400 });
      });
      if ((this.overT || 0) > 4.5) D.text(g, 'TAP TO CONTINUE', cx, y + 252, 15, C.amber, { weight: 800 });
    }
  }

  UT.Rocket2 = Rocket2;
  UT.Rocket2.Engine = Engine;
  UT.Rocket2.botChoose = botChoose;
  UT.Rocket2.HostRoom = HostRoom;
  UT.Rocket2.GuestRoom = GuestRoom;
})();
