/* Crossfire 21 — place cards on a 4×4 grid; any row or column that makes 21 clears. Five timed levels.
 * Mechanics follow the grid version of the browser game "21 Blitz" (rules from its published description; scoring,
 * chain clears and the deck running out observed by playing it, 2026-12-28). Name and art are our own. */
(function () {
  'use strict';
  const UT = window.UT;
  const C = UT.col;
  const D = UT.draw;

  const GOALS = [5, 6, 7, 8, 9];
  const LEVEL_TIME = 180;
  const HARD = 200; /* a 21 with every ace counted as 1 */
  const SOFT = 100; /* a 21 that needs an ace as 11 */
  const DOUBLE = 10; /* extra when one card makes 21 both ways (each line also pays) */
  const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const SUITS = ['♠', '♥', '♦', '♣'];
  const RED = [false, true, true, false];
  const INK = '#1d1233';
  const LIME = '#c8f04a';
  const BRASS = '#e3b65b';

  /* lines 0-3 are rows, 4-7 are columns */
  const LINES = [];
  for (let r = 0; r < 4; r++) LINES.push([0, 1, 2, 3].map((c) => r * 4 + c));
  for (let c = 0; c < 4; c++) LINES.push([0, 1, 2, 3].map((r) => r * 4 + c));

  function shuffledDeck() {
    const d = [];
    for (let s = 0; s < 4; s++) for (let r = 0; r < 13; r++) d.push({ r, s });
    for (let i = d.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
  }
  /* low counts aces as 1; soft means an ace can be 11 without going over */
  function lineTotal(board, line) {
    let low = 0;
    let ace = false;
    let high = 0;
    let n = 0;
    LINES[line].forEach((c) => {
      const card = board[c];
      if (!card) return;
      n++;
      low += Math.min(10, card.r + 1);
      if (card.r === 0) ace = true;
      high = Math.max(high, card.r - 9);
    });
    const soft = ace && low + 10 <= 21;
    return { low, soft, n, best: soft ? low + 10 : low, high };
  }
  function linePoints(t) { return (t.low === 21 ? HARD : SOFT) + 10 * (1 + Math.max(0, t.high)); } /* J +20, Q +30, K +40, else +10 */

  /* Put a card in an empty cell and work out what clears. A 21 in one direction cancels a bust in the other.
   * Clearing a line can leave a crossing line on exactly 21 (an ace becomes 11 again), which clears too. */
  function resolve(board, cell, card) {
    const b = board.slice();
    b[cell] = card;
    const mine = [Math.floor(cell / 4), 4 + (cell % 4)];
    const out = { board: b, wins: [], busts: [], double: false };
    const wipe = (lines) => { const cells = new Set(); lines.forEach((l) => LINES[l].forEach((c) => cells.add(c))); cells.forEach((c) => { b[c] = null; }); };
    const win = (l, chain) => ({ line: l, pts: linePoints(lineTotal(b, l)), chain });
    out.wins = mine.filter((l) => lineTotal(b, l).best === 21).map((l) => win(l, false));
    out.double = out.wins.length === 2;
    if (!out.wins.length) out.busts = mine.filter((l) => lineTotal(b, l).best > 21);
    wipe(out.wins.map((w) => w.line).concat(out.busts));
    for (;;) {
      const next = LINES.map((_, l) => l).filter((l) => lineTotal(b, l).best === 21);
      if (!next.length) break;
      out.wins.push(...next.map((l) => win(l, true)));
      wipe(next);
    }
    out.points = out.wins.reduce((s, w) => s + w.pts, 0) + (out.double ? DOUBLE : 0);
    return out;
  }

  class Cross21 {
    constructor(opts) {
      this.onEnd = opts.onEnd;
      this.onRecord = opts.onRecord || (() => {});
      this.score = 0;
      this.level = 1;
      this.total21s = 0;
      this.best = UT.scores.best('cross21');
      this.popups = new UT.Popups();
      this.W = 960;
      this.H = 540;
      this.clock = 0;
      this.startLevel();
    }

    startLevel() {
      this.levelScore = this.score; /* a retry goes back to this */
      this.level21s = this.total21s;
      this.deck = shuffledDeck();
      this.next = this.deck.pop();
      this.board = Array(16).fill(null);
      this.got = 0;
      this.timeLeft = LEVEL_TIME;
      this.lastTick = 11;
      this.timeBonus = 0;
      this.fades = []; /* cleared cards: { cell, card, t, bad } */
      this.flying = null;
      this.state = 'intro';
      this.stateT = 0;
    }
    get goal() { return GOALS[this.level - 1]; }

    resize(W, H) {
      this.W = W;
      this.H = H;
      const left = 128;
      const right = 206;
      const box = 50;
      const top = 66;
      const py = (H - top - 48) / 4;
      const ch = Math.round(py - 14);
      const cw = Math.round(ch / 1.36);
      const px = Math.min(118, (W - left - right - box - 30) / 4);
      const x0 = left + (W - left - right - (4 * px + box)) / 2;
      this.L = {
        left, right, top, px, py, cw, ch, x0, box,
        next: { x: 24, y: 116, w: 80, h: 110 },
        retry: { x: W / 2 - 200, y: H / 2 + 44, w: 190, h: 52 },
        end: { x: W / 2 + 10, y: H / 2 + 44, w: 190, h: 52 },
      };
    }
    cellAt(c) { const L = this.L; return { x: L.x0 + (c % 4) * L.px + L.px / 2, y: L.top + Math.floor(c / 4) * L.py + L.py / 2 }; }

    /* ---------- rules ---------- */
    place(cell) {
      if (this.state !== 'play' || !this.next) return;
      if (this.board[cell]) { UT.sfx.nope(); return; }
      const card = this.next;
      const full = this.board.slice();
      full[cell] = card;
      const res = resolve(this.board, cell, card);
      for (let c = 0; c < 16; c++) if (full[c] && !res.board[c]) this.fades.push({ cell: c, card: full[c], t: 0, bad: !res.wins.length });
      this.board = res.board;
      this.flying = { cell, card, t: 0 };
      this.next = this.deck.pop() || null;
      const at = this.cellAt(cell);
      if (res.wins.length) {
        this.score += res.points;
        this.got += res.wins.length;
        this.total21s += res.wins.length;
        this.popups.add((res.double ? 'DOUBLE 21! +' : res.wins.some((w) => w.chain) ? (res.wins.length > 1 ? 'CHAIN! +' : '21! +') : '21! +') + res.points, at.x, at.y - 10, res.wins.length > 1 ? LIME : C.amber, res.wins.length > 1 ? 34 : 28);
        UT.sfx.match(Math.min(8, Math.max(1, this.got) + (res.double ? 2 : 0)));
      } else UT.sfx.select();
      if (res.busts.length) {
        this.got -= res.busts.length;
        this.popups.add('BUST ' + '−' + res.busts.length, at.x, at.y - 10, C.coral, 28);
        UT.sfx.nope();
      }
      if (this.got >= this.goal) this.clearLevel();
      else if (!this.next) this.fail('Out of cards');
      else if (this.board.every(Boolean)) this.fail('No open spots left');
    }

    clearLevel() {
      this.timeBonus = Math.max(0, Math.ceil(this.timeLeft)); /* a point per second left */
      this.score += this.timeBonus;
      this.state = this.level === GOALS.length ? 'won' : 'cleared';
      this.stateT = 0;
      UT.sfx.win();
      if (this.state === 'won') this.onRecord(this.result(true));
    }
    fail(reason) {
      this.reason = reason;
      this.state = 'failed';
      this.stateT = 0;
      UT.sfx.lose();
    }
    retry() {
      this.score = this.levelScore;
      this.total21s = this.level21s;
      this.startLevel();
    }
    result(won) {
      if (!this._result) this._result = { game: 'cross21', score: this.score, level: this.level, levels: GOALS.length, won: !!won, twentyOnes: this.total21s };
      return this._result;
    }
    finish(won) {
      this.onRecord(this.result(won));
      this.state = 'done';
      this.onEnd(this.result(won));
    }

    /* ---------- input ---------- */
    onDown(x, y) {
      const L = this.L;
      const hit = (b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
      if (this.state === 'intro') {
        if (this.stateT > 0.3) { this.state = 'play'; UT.sfx.deal(); }
      } else if (this.state === 'cleared') {
        if (this.stateT > 0.8) { UT.sfx.tap(); this.level++; this.startLevel(); }
      } else if (this.state === 'won') {
        if (this.stateT > 0.8) { UT.sfx.tap(); this.finish(true); }
      } else if (this.state === 'failed') {
        if (this.stateT < 0.6) return;
        if (hit(L.retry)) { UT.sfx.tap(); this.retry(); } else if (hit(L.end)) { UT.sfx.tap(); this.finish(false); }
      } else if (this.state === 'play') {
        const c = Math.floor((x - L.x0) / L.px);
        const r = Math.floor((y - L.top) / L.py);
        if (c >= 0 && c < 4 && r >= 0 && r < 4) this.place(r * 4 + c);
      }
    }

    update(dt) {
      this.clock += dt;
      this.stateT += dt;
      this.popups.update(dt);
      if (this.flying && (this.flying.t += dt) > 0.16) this.flying = null;
      this.fades.forEach((f) => (f.t += dt));
      this.fades = this.fades.filter((f) => f.t < 0.5);
      if (this.state !== 'play') return;
      this.timeLeft -= dt;
      const whole = Math.ceil(this.timeLeft);
      if (whole < this.lastTick && whole > 0) { this.lastTick = whole; UT.sfx.tick(); }
      if (this.timeLeft <= 0) { this.timeLeft = 0; UT.sfx.horn(); this.fail('Time ran out'); }
    }

    /* ---------- drawing ---------- */
    draw(g) {
      const W = this.W;
      const H = this.H;
      const L = this.L;
      const bg = g.createRadialGradient(W / 2, H / 2, 60, W / 2, H / 2, W * 0.62);
      bg.addColorStop(0, '#5a3591');
      bg.addColorStop(1, '#25153f');
      g.fillStyle = bg;
      g.fillRect(0, 0, W, H);
      this.drawHeader(g);

      /* brass wires joining the spots to their totals */
      g.strokeStyle = BRASS;
      g.lineWidth = 3;
      const xEnd = L.x0 + 4 * L.px;
      const yEnd = L.top + 4 * L.py;
      for (let i = 0; i < 4; i++) {
        const a = this.cellAt(i * 4);
        const b = this.cellAt(i);
        g.beginPath();
        g.moveTo(a.x, a.y);
        g.lineTo(xEnd + 8, a.y);
        g.moveTo(b.x, b.y);
        g.lineTo(b.x, yEnd + 8);
        g.stroke();
      }
      for (let c = 0; c < 16; c++) {
        const p = this.cellAt(c);
        const x = p.x - L.cw / 2;
        const y = p.y - L.ch / 2;
        g.fillStyle = INK;
        D.rrect(g, x, y, L.cw, L.ch, 8);
        g.fill();
        g.strokeStyle = 'rgba(200,240,74,0.45)';
        g.lineWidth = 2;
        g.stroke();
        g.strokeStyle = 'rgba(200,240,74,0.28)';
        g.beginPath();
        g.arc(p.x, p.y, L.cw * 0.2, 0, Math.PI * 2);
        g.moveTo(p.x - L.cw * 0.3, p.y);
        g.lineTo(p.x + L.cw * 0.3, p.y);
        g.moveTo(p.x, p.y - L.cw * 0.3);
        g.lineTo(p.x, p.y + L.cw * 0.3);
        g.stroke();
        if (this.board[c] && !(this.flying && this.flying.cell === c)) this.drawCard(g, this.board[c], x, y, L.cw, L.ch);
      }
      this.fades.forEach((f) => {
        const p = this.cellAt(f.cell);
        const k = f.t / 0.5;
        const s = f.bad ? 1 : 1 + k * 0.25;
        g.save();
        g.globalAlpha = 1 - k;
        g.translate(p.x + (f.bad ? Math.sin(f.t * 55) * 6 : 0), p.y);
        g.scale(s, s);
        this.drawCard(g, f.card, -L.cw / 2, -L.ch / 2, L.cw, L.ch, f.bad ? 'rgba(255,60,80,0.4)' : 'rgba(200,240,74,0.4)');
        g.restore();
      });
      for (let i = 0; i < 8; i++) {
        const p = i < 4 ? { x: xEnd + 8 + L.box / 2, y: this.cellAt(i * 4).y } : { x: this.cellAt(i - 4).x, y: yEnd + 22 };
        this.drawTotal(g, p.x, p.y, lineTotal(this.board, i));
      }
      if (this.flying) {
        const p = this.cellAt(this.flying.cell);
        const e = UT.ease(this.flying.t / 0.16);
        if (this.board[this.flying.cell]) this.drawCard(g, this.flying.card, UT.lerp(L.next.x, p.x - L.cw / 2, e), UT.lerp(L.next.y, p.y - L.ch / 2, e), L.cw, L.ch);
      }

      /* next card */
      const n = L.next;
      D.text(g, 'NEXT', n.x + n.w / 2, n.y - 14, 13, LIME, { weight: 800 });
      if (this.next && this.state !== 'intro') this.drawCard(g, this.next, n.x, n.y, n.w, n.h);
      D.text(g, (this.deck.length + (this.next ? 1 : 0)) + ' cards', n.x + n.w / 2, n.y + n.h + 18, 14, '#ffffff', { weight: 800 });
      D.text(g, 'left in deck', n.x + n.w / 2, n.y + n.h + 34, 11, 'rgba(255,255,255,0.65)', { weight: 700 });
      D.text(g, 'Tap a spot', n.x + n.w / 2, n.y + n.h + 74, 12, 'rgba(255,255,255,0.65)', { weight: 700 });
      D.text(g, 'to place it', n.x + n.w / 2, n.y + n.h + 90, 12, 'rgba(255,255,255,0.65)', { weight: 700 });

      this.drawPanel(g);
      this.popups.draw(g);
      if (this.state === 'intro') this.drawIntro(g);
      else if (this.state !== 'play' && this.state !== 'done') this.drawEnd(g);
    }

    drawHeader(g) {
      g.fillStyle = 'rgba(29,18,51,0.8)';
      g.fillRect(0, 0, this.W, 54);
      g.fillStyle = BRASS;
      g.fillRect(0, 54, this.W, 2);
      D.text(g, 'CROSSFIRE 21', this.L.x0 + 2 * this.L.px, 29, 27, '#ffffff', { family: UT.font.display, weight: 400, stroke: '#7a3fd0', strokeWidth: 5 });
    }

    drawTotal(g, x, y, t) {
      const w = this.L.box;
      g.fillStyle = t.n === 0 ? 'rgba(255,255,255,0.55)' : t.best < 11 ? '#ffffff' : LIME /* lit: one card can finish it */;
      D.rrect(g, x - w / 2, y - 16, w, 32, 8);
      g.fill();
      D.text(g, t.soft ? t.low + '/' + t.best : String(t.low), x, y + 1, t.soft ? 15 : 19, INK, { weight: 800 });
    }

    drawPanel(g) {
      const w = this.L.right - 26;
      const x = this.W - this.L.right + 12;
      const cx = x + w / 2;
      const card = (y, h, stroke) => {
        g.fillStyle = INK;
        D.rrect(g, x, y, w, h, 12);
        g.fill();
        if (stroke) { g.strokeStyle = stroke; g.lineWidth = 2; g.stroke(); }
      };
      card(68, 74);
      D.text(g, 'SCORE', cx, 86, 12, LIME, { weight: 800 });
      D.text(g, this.score.toLocaleString(), cx, 111, 27, C.amber, { family: UT.font.display, weight: 400 });
      D.text(g, 'BEST ' + Math.max(this.best, this.score).toLocaleString(), cx, 131, 11, 'rgba(255,255,255,0.65)', { weight: 800 });
      const low = this.timeLeft <= 30;
      card(152, 74, low ? C.coral : null);
      const s = Math.ceil(this.timeLeft);
      D.text(g, 'TIME', cx, 170, 12, LIME, { weight: 800 });
      D.text(g, Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'), cx, 197, 28, low ? C.coral : '#ffffff', { family: UT.font.display, weight: 400 });
      g.fillStyle = 'rgba(255,255,255,0.14)';
      g.fillRect(x + 14, 215, w - 28, 4);
      g.fillStyle = low ? C.coral : LIME;
      g.fillRect(x + 14, 215, (w - 28) * (this.timeLeft / LEVEL_TIME), 4);
      card(236, 126, LIME);
      D.text(g, '21s THIS LEVEL', cx, 256, 12, LIME, { weight: 800 });
      D.text(g, String(this.got).replace('-', '−') + ' / ' + this.goal, cx, 293, 36, this.got < 0 ? C.coral : '#ffffff', { family: UT.font.display, weight: 400 });
      const step = (w - 36) / (this.goal - 1);
      for (let i = 0; i < this.goal; i++) {
        g.fillStyle = i < this.got ? LIME : 'rgba(255,255,255,0.16)';
        g.beginPath();
        g.arc(x + 18 + i * step, 325, 6, 0, Math.PI * 2);
        g.fill();
      }
      D.text(g, 'a bust takes one away', cx, 348, 11, 'rgba(255,255,255,0.65)', { weight: 700 });
      card(372, 50);
      D.text(g, 'LEVEL ' + this.level + ' OF ' + GOALS.length, cx, 398, 17, '#ffffff', { family: UT.font.display, weight: 400 });
      const pay = ['21 pays 200', 'with an ace as 11: 100', '+10, or J 20 · Q 30 · K 40'];
      pay.forEach((t, i) => D.text(g, t, cx, 444 + i * 18, 12, 'rgba(255,255,255,0.72)', { weight: 700 }));
    }

    drawCard(g, card, x, y, w, h, tint) {
      const rad = w * 0.09;
      g.fillStyle = '#ffffff';
      D.rrect(g, x, y, w, h, rad);
      g.fill();
      if (tint) { g.fillStyle = tint; g.fill(); }
      g.strokeStyle = '#a99bc4';
      g.lineWidth = 1;
      g.stroke();
      const col = RED[card.s] ? '#d81e4a' : '#1d1233';
      const rank = RANKS[card.r];
      D.text(g, rank, x + w * 0.08, y + w * 0.23, Math.round(w * 0.36), col, { align: 'left', weight: 800 });
      D.text(g, SUITS[card.s], x + w * 0.92, y + w * 0.23, Math.round(w * 0.3), col, { align: 'right', weight: 400, family: 'system-ui, sans-serif' });
      D.text(g, SUITS[card.s], x + w / 2, y + h * 0.66, Math.round(w * 0.56), col, { weight: 400, family: 'system-ui, sans-serif' });
    }

    panel(g, w, h, stroke) {
      const x = this.W / 2 - w / 2;
      const y = this.H / 2 - h / 2;
      g.fillStyle = 'rgba(15,8,30,0.66)';
      g.fillRect(0, 0, this.W, this.H);
      g.fillStyle = INK;
      D.rrect(g, x, y, w, h, 18);
      g.fill();
      g.strokeStyle = stroke;
      g.lineWidth = 3;
      g.stroke();
      return y;
    }

    drawIntro(g) {
      const y = this.panel(g, 560, 270, LIME);
      const cx = this.W / 2;
      D.text(g, 'LEVEL ' + this.level + ' OF ' + GOALS.length, cx, y + 42, 34, '#ffffff', { family: UT.font.display, weight: 400 });
      D.text(g, 'Make ' + this.goal + ' lines of 21 in 3 minutes', cx, y + 82, 19, C.amber, { weight: 800 });
      [
        'Put each card anywhere on the grid. A row or column that adds up to 21 clears.',
        'Go over 21 and the line clears too, but you lose one from your count.',
        'One card can make 21 both ways. A 21 one way cancels a bust the other way.',
        'Aces are 1 or 11, faces are 10. One 52-card deck per level.',
      ].forEach((t, i) => D.text(g, t, cx, y + 118 + i * 25, 14, '#ece4fb', { weight: 600 }));
      if (this.stateT > 0.3) D.text(g, 'TAP TO DEAL', cx, y + 240, 17, LIME, { weight: 800 });
    }

    drawEnd(g) {
      const bad = this.state === 'failed';
      const y = this.panel(g, 480, 260, bad ? C.coral : LIME);
      const cx = this.W / 2;
      D.text(g, bad ? 'LEVEL FAILED' : this.state === 'won' ? 'ALL 5 LEVELS!' : 'LEVEL ' + this.level + ' CLEARED', cx, y + 44, 34, bad ? C.coral : LIME, { family: UT.font.display, weight: 400 });
      D.text(g, bad ? this.reason + ' · ' + String(this.got).replace('-', '−') + ' of ' + this.goal : 'Time bonus +' + this.timeBonus, cx, y + 86, 16, '#ece4fb', { weight: 700 });
      D.text(g, 'Score ' + this.score.toLocaleString(), cx, y + 118, 22, C.amber, { weight: 800 });
      if (!bad) {
        if (this.state === 'cleared') D.text(g, 'Next: ' + GOALS[this.level] + ' lines of 21', cx, y + 156, 16, '#ece4fb', { weight: 700 });
        if (this.stateT > 0.8) D.text(g, 'TAP TO CONTINUE', cx, y + 214, 16, LIME, { weight: 800 });
        return;
      }
      D.text(g, 'Trying again goes back to ' + this.levelScore.toLocaleString() + ' points', cx, y + 150, 13, 'rgba(255,255,255,0.7)', { weight: 600 });
      const btn = (b, label, fill, ink) => {
        g.fillStyle = fill;
        D.rrect(g, b.x, b.y, b.w, b.h, 14);
        g.fill();
        D.text(g, label, b.x + b.w / 2, b.y + b.h / 2 + 1, 18, ink, { family: UT.font.display, weight: 400 });
      };
      btn(this.L.retry, 'TRY AGAIN', LIME, INK);
      btn(this.L.end, 'END GAME', '#4b3479', '#ffffff');
    }
  }

  UT.Cross21 = Cross21;
  UT.Cross21.resolve = resolve;
  UT.Cross21.lineTotal = lineTotal;
})();
