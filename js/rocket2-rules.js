/* Rocket Twos rules engine: Big Two with poker hands for three players, plus the rocket multiplier.
 * Pure logic, no drawing; runs on the host (or solo device). Cards are numbers 0-51:
 * rank = floor(id / 4) with 0 = 3 … 11 = A, 12 = 2 (2 is high); suit = id % 4 with ♦ < ♣ < ♥ < ♠. */
(function (root) {
  'use strict';

  const RANKS = ['3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A', '2'];
  const SUITS = ['♦', '♣', '♥', '♠'];
  const rank = (c) => Math.floor(c / 4);
  const suit = (c) => c % 4;
  const label = (c) => RANKS[rank(c)] + SUITS[suit(c)];

  /* five-card classes, low to high */
  const FIVE = { straight: 1, flush: 2, fullhouse: 3, quads: 4, straightflush: 5 };
  const NAMES = {
    single: 'Single', pair: 'Pair', triple: 'Triple', straight: 'Straight', flush: 'Flush',
    fullhouse: 'Full House', quads: 'Four of a Kind', straightflush: 'Straight Flush', royal: 'Royal Flush',
  };

  function counts(cards) {
    const m = new Map();
    cards.forEach((c) => m.set(rank(c), (m.get(rank(c)) || 0) + 1));
    return m;
  }

  /* what a set of cards is, or null if it isn't a legal hand.
   * key orders hands of the same size: higher key beats lower key. */
  function classify(cards) {
    const cs = cards.slice().sort((a, b) => a - b);
    const n = cs.length;
    if (n === 1) return { type: 'single', size: 1, key: cs[0], cards: cs };
    if (n === 2) return rank(cs[0]) === rank(cs[1]) ? { type: 'pair', size: 2, key: cs[1], cards: cs } : null;
    if (n === 3) return rank(cs[0]) === rank(cs[2]) ? { type: 'triple', size: 3, key: rank(cs[0]), cards: cs } : null;
    if (n !== 5) return null;
    const m = counts(cs);
    const flush = cs.every((c) => suit(c) === suit(cs[0]));
    const ranks = cs.map(rank);
    const top = cs[4];
    /* straights, low to high: A-2-3-4-5 (weakest), 3-4-5-6-7 … 10-J-Q-K-A, then 2-3-4-5-6 (strongest).
     * No wrapping past the 2 (J-Q-K-A-2, Q-K-A-2-3, K-A-2-3-4 aren't straights). Ties go to the suit of the
     * deciding card: the 5 in A-2-3-4-5, the 2 in 2-3-4-5-6, otherwise the top card. */
    let seq = -1;
    let decider = top;
    if (m.size === 5) {
      const has = (r) => ranks.includes(r);
      if (ranks[4] - ranks[0] === 4 && ranks[4] <= 11) seq = ranks[4] - 3;
      else if (has(11) && has(12) && has(0) && has(1) && has(2)) { seq = 0; decider = cs.find((c) => rank(c) === 2); }
      else if (has(12) && has(0) && has(1) && has(2) && has(3)) { seq = 9; decider = cs.find((c) => rank(c) === 12); }
    }
    const straight = seq >= 0;
    const skey = seq * 4 + suit(decider);
    if (straight && flush) return { type: seq === 8 ? 'royal' : 'straightflush', size: 5, key: FIVE.straightflush * 100 + skey, cards: cs };
    const groups = [...m.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
    if (groups[0][1] === 4) return { type: 'quads', size: 5, key: FIVE.quads * 100 + groups[0][0], cards: cs };
    if (groups[0][1] === 3 && groups[1][1] === 2) return { type: 'fullhouse', size: 5, key: FIVE.fullhouse * 100 + groups[0][0], cards: cs };
    /* flushes compare by suit first (♠ flush beats any ♦ flush), then by top card */
    if (flush) return { type: 'flush', size: 5, key: FIVE.flush * 100 + suit(top) * 13 + rank(top), cards: cs };
    if (straight) return { type: 'straight', size: 5, key: FIVE.straight * 100 + skey, cards: cs };
    return null;
  }

  /* does hand a beat hand b (the one on the table)? */
  function beats(a, b) {
    if (!a) return false;
    if (!b) return true;
    if (a.size !== b.size) return false;
    if (a.size < 5 && a.type !== b.type) return false;
    return a.key > b.key;
  }

  /* rocket multiplier a play adds (per players who know the app): full house, AA, 22 and any triple double it;
   * four of a kind and a royal flush quadruple it. Other straight flushes double it (our call). */
  function rocketOf(h) {
    if (!h) return 1;
    if (h.type === 'quads' || h.type === 'royal' || h.type === 'straightflush') return 4;
    if (h.type === 'fullhouse' || h.type === 'triple') return 2;
    if (h.type === 'pair' && rank(h.cards[0]) >= 11) return 2; /* AA or 22 */
    return 1;
  }
  const ROCKET_CAP = 2048;

  function shuffledDeck(rand) {
    const d = [];
    for (let i = 0; i < 52; i++) d.push(i);
    for (let i = d.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [d[i], d[j]] = [d[j], d[i]];
    }
    return d;
  }

  /* every legal hand in a set of cards (used by bots and hints); 5-card search is ~6k combos at most */
  function allHands(hand) {
    const cs = hand.slice().sort((a, b) => a - b);
    const out = [];
    cs.forEach((c) => out.push(classify([c])));
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      if (rank(cs[i]) === rank(cs[j])) out.push(classify([cs[i], cs[j]]));
      for (let k = j + 1; k < cs.length && rank(cs[i]) === rank(cs[j]); k++) if (rank(cs[k]) === rank(cs[i])) out.push(classify([cs[i], cs[j], cs[k]]));
    }
    const n = cs.length;
    for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) {
      const h = classify([cs[a], cs[b], cs[c], cs[d], cs[e]]);
      if (h) out.push(h);
    }
    return out;
  }

  /* pairwise settlement from cards left: everyone settles the difference in cards held with everyone else
   * (matches the app's results screens: 0/3/8 cards -> +11/+2/-13) */
  /* penalty points for the cards left in a hand: 1 each, an ace 2, a two 3 (holding back big cards costs more) */
  function cardPoints(c) { const r = rank(c); return r === 12 ? 3 : r === 11 ? 2 : 1; }
  function penalty(hand) { return hand.reduce((s, c) => s + cardPoints(c), 0); }

  function settle(cardsLeft) {
    return cardsLeft.map((mine, i) => cardsLeft.reduce((s, theirs, j) => (j === i ? s : s + (theirs - mine)), 0));
  }

  root.R2 = { RANKS, SUITS, NAMES, rank, suit, label, classify, beats, rocketOf, ROCKET_CAP, shuffledDeck, allHands, settle, cardPoints, penalty };
})(typeof window !== 'undefined' ? window : globalThis);
