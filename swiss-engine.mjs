/**
 * swiss-engine.mjs — single source of truth for the PSCL USCF Swiss pairing engine.
 *
 * Implements SWISS_PAIRING_RULES.md v2.0. It is the one copy of the pairing logic:
 *   - the CLI round scripts (final-r4.mjs, future final-r5.mjs) import it,
 *   - the website imports it via <script type="module"> and reads window.SwissEngine.
 *
 * This module is deliberately free of `fs` and of any DOM access so it runs unchanged
 * in Node and in the browser. Callers supply already-parsed data.
 *
 * Pipeline:
 *   generatePairings() -> buildRoundPlayer (Round 1..targetRound-1 only, Rule 1)
 *                      -> bye (Rule 3) -> score brackets (Rule 2)
 *                      -> planBracket per bracket (Rules 4-6) -> runPreflight (Rule 8)
 */

export const RULE_TITLES = [
  "Strict Data Isolation",
  "Seeding & Tiebreak Order (Within Each Score Bracket)",
  "Bye Assignment (Odd Active Player Count)",
  "Hard Constraints (Zero Tolerance)",
  "Same-Bracket Priority & Float Hierarchy (No Over-Floating)",
  "Within-Bracket Bipartite Matching (`S1` vs. `S2`) — USCF Lexicographic Order",
  "Color Assignment (White vs. Black)",
  "Mandatory Pre-Flight & Production Lock"
];

/** W/X/B = 1, D/H = 0.5, L/F/U/Z = 0. */
export const POINTS = { W: 1, X: 1, B: 1, D: 0.5, H: 0.5, L: 0, F: 0, U: 0, Z: 0 };

/* ------------------------------------------------------------------ */
/* Normalisation                                                       */
/* ------------------------------------------------------------------ */

/**
 * Build the pairing view of one player, using ONLY rounds strictly before targetRound.
 * Future rounds can therefore never leak into a prediction (Rule 1).
 *
 * @param {{key:string,name:string,rating:number,team:string,rounds:Array}} p
 * @param {number} targetRound
 */
export function buildRoundPlayer(p, targetRound) {
  const all = Array.isArray(p.rounds) ? p.rounds : [];
  const prior = all.filter(g => g && g.r < targetRound);
  let score = 0, byes = 0;
  const opps = [], colours = [];
  prior.forEach(g => {
    score += POINTS[g.res] || 0;
    if (g.opp) opps.push(String(g.opp));
    if (g.res === "B" || g.res === "H") byes++;
    colours.push(g.c === "W" || g.c === "B" ? g.c : null);
  });
  const lastEntry = all.filter(g => g && g.r === targetRound - 1)[0] || null;
  const playedLast = !!lastEntry && lastEntry.res !== "U" && lastEntry.res !== "";
  return {
    key: String(p.key),
    no: p.no == null ? null : p.no,
    name: p.name || "",
    rating: Number(p.rating) > 0 ? Number(p.rating) : 0,
    team: p.team || "",
    score: Math.round(score * 10) / 10,
    opps, colours, byes, playedLast,
    source: p
  };
}

/** Rule 2 seed order: rating desc, then # asc. */
export const bySeed = (a, b) => (b.rating || 0) - (a.rating || 0) || (a.no || 0) - (b.no || 0);

/* ------------------------------------------------------------------ */
/* Colours (Rule 6.2/6.3, Rule 7)                                      */
/* ------------------------------------------------------------------ */

/** Rounds played before the target round: sequence, balance, last colour, due colour. */
export function colourInfo(p) {
  const seq = (p.colours || []).map(x => (x === "W" || x === "B") ? x : "?");
  const w = seq.filter(x => x === "W").length;
  const b = seq.filter(x => x === "B").length;
  const last = seq.length ? seq[seq.length - 1] : "?";
  return { seq, bal: w - b, last, due: last === "W" ? "B" : last === "B" ? "W" : "?", known: last !== "?" };
}

function threeInARow(p, colour) {
  const seq = (p.colours || []);
  const n = seq.length;
  if (n < 2) return false;
  return seq[n - 1] === colour && seq[n - 2] === colour;
}

/** Rule 7: White to the stronger White-due player; ties go to the first (higher seed) player. */
export function assignWhite(a, b) {
  const A = colourInfo(a), B = colourInfo(b);
  if (A.bal !== B.bal) return A.bal < B.bal ? a : b;
  const ad = A.due === "W" ? 2 : A.due === "B" ? 0 : 1;
  const bd = B.due === "W" ? 2 : B.due === "B" ? 0 : 1;
  if (ad !== bd) return ad > bd ? a : b;
  return (a.rating || 0) >= (b.rating || 0) ? a : b;
}

/**
 * Rule 6.2 / 6.3 quality of one candidate board:
 *   2 = opposite due colours, 1 = same due colours, 0 = would force W-W-W or B-B-B.
 */
export function colourTier(a, b) {
  const white = assignWhite(a, b), black = white === a ? b : a;
  if (threeInARow(white, "W") || threeInARow(black, "B")) return 0;
  const W = colourInfo(white), Bk = colourInfo(black);
  return W.known && Bk.known && W.due !== Bk.due ? 2 : 1;
}

/* ------------------------------------------------------------------ */
/* Hard constraints (Rule 4)                                           */
/* ------------------------------------------------------------------ */

export const met = (a, b) => (a.opps || []).includes(b.key) || (b.opps || []).includes(a.key);
export const sameTeam = (a, b) => !!a.team && a.team === b.team;
export const blocked = (a, b) => met(a, b) || sameTeam(a, b);
export const boardKey = ([a, b]) => (a.key < b.key ? a.key + "|" + b.key : b.key + "|" + a.key);

/* ------------------------------------------------------------------ */
/* Rule 6 — lexicographic S1-vs-S2 matching                            */
/* ------------------------------------------------------------------ */

/**
 * USCF top-down lexicographic S1-vs-S2 matching over the colour-optimal frontier.
 *
 * Colour alternation is maximised globally (R6.2 hard, R6.3 soft) and, within that
 * frontier, S1[0] takes the smallest legal S2 index, then S1[1] does, and so on.
 * Total displacement is reported only as evidence; it is never the objective.
 */
export function lexicographicMatch(list) {
  const n = list.length;
  if (!n || n % 2) return null;
  const k = n / 2;
  const S1 = list.slice(0, k), S2 = list.slice(k);
  const NEG = -Infinity;

  const gain = S1.map(a => S2.map(b => (blocked(a, b) ? NEG : colourTier(a, b))));

  /* best[mask] = best colour total for S1[popcount(mask)..k-1] with the S2 set `mask` gone */
  const best = new Float64Array(1 << k).fill(NEG);
  best[(1 << k) - 1] = 0;
  for (let mask = (1 << k) - 2; mask >= 0; mask--) {
    let i = 0;
    for (let m = mask; m; m &= m - 1) i++;
    let v = NEG;
    for (let j = 0; j < k; j++) {
      if (mask & (1 << j)) continue;
      const g = gain[i][j];
      if (g === NEG) continue;
      const sub = best[mask | (1 << j)];
      if (sub === NEG) continue;
      if (g + sub > v) v = g + sub;
    }
    best[mask] = v;
  }
  if (best[0] === NEG) return null;

  const pick = [];
  let mask = 0;
  for (let i = 0; i < k; i++) {
    let chosen = -1;
    for (let j = 0; j < k; j++) {
      if (mask & (1 << j)) continue;
      const g = gain[i][j];
      if (g === NEG) continue;
      const next = mask | (1 << j);
      if (best[next] === NEG || g + best[next] !== best[mask]) continue;
      chosen = j; break;
    }
    if (chosen < 0) return null;
    pick.push(chosen);
    mask |= 1 << chosen;
  }

  return {
    pairs: pick.map((j, i) => [S1[i], S2[j]]),
    S1, S2, pick: pick.slice(), colour: best[0],
    transposition: pick.reduce((s, j, i) => s + Math.abs(j - i), 0)
  };
}

/**
 * Rule 5 last-resort school-cluster fallback: maximum-cardinality matching over the
 * WHOLE bracket, used only when the strict S1-vs-S2 split has zero valid solutions.
 * Rule 4 still holds; unmatched players float, lowest seeds first.
 */
export function maxFullBracket(list, opts) {
  /* allowSameTeam is the documented last resort: a school cluster can leave more players than
     there are opponents for them. A rematch is never allowed, whatever the option says. */
  const bad = opts && opts.allowSameTeam ? met : blocked;
  const n = list.length;
  const used = new Array(n).fill(false);
  const cur = [];
  let best = [];
  let steps = 0;
  const BUDGET = 400000;

  const rec = i => {
    if (steps++ > BUDGET) return;
    while (i < n && used[i]) i++;
    if (i >= n) { if (cur.length > best.length) best = cur.slice(); return; }
    if (cur.length + Math.floor((n - i) / 2) < best.length) return;

    const cands = [];
    for (let j = i + 1; j < n; j++) {
      if (used[j] || bad(list[i], list[j])) continue;
      cands.push({ j, tier: colourTier(list[i], list[j]) });
    }
    cands.sort((x, y) => (y.tier - x.tier) || (x.j - y.j));
    for (const c of cands) {
      used[i] = true; used[c.j] = true; cur.push([list[i], list[c.j]]);
      rec(i + 1);
      cur.pop(); used[i] = false; used[c.j] = false;
    }
    used[i] = true;
    rec(i + 1);
    used[i] = false;
  };
  rec(0);

  const paired = new Set(best.flat().map(p => p.key));
  return { pairs: best, floaters: list.filter(p => !paired.has(p.key)) };
}

/** True when the bracket has any strict S1-vs-S2 solution (even, or with one downfloat). */
export function s1s2Feasible(list) {
  if (!list.length) return true;
  if (list.length % 2 === 0) return !!lexicographicMatch(list);
  for (let k = 0; k < list.length; k++) {
    if (lexicographicMatch(list.filter((_, i) => i !== k))) return true;
  }
  return false;
}

/**
 * Rule 5 + Rule 6 for one bracket list:
 *   even -> strict S1/S2 lexicographic matching
 *   odd  -> one downfloater whose removal leaves a valid even bracket, fewest transpositions
 *   neither -> school-cluster fallback to a full-bracket maximum matching
 */
export function planGroup(list, opts) {
  if (!list.length) return { pairs: [], floaters: [], fallback: false };
  if (list.length % 2 === 0) {
    const m = lexicographicMatch(list);
    if (m) return { pairs: m.pairs, floaters: [], fallback: false };
  } else {
    let best = null;
    for (let k = 0; k < list.length; k++) {
      const rest = list.filter((_, i) => i !== k);
      const m = lexicographicMatch(rest);
      if (!m) continue;
      if (!best || m.transposition < best.m.transposition ||
        (m.transposition === best.m.transposition && k > best.k)) best = { k, m };
    }
    if (best) return { pairs: best.m.pairs, floaters: [list[best.k]], fallback: false };
  }
  let full = maxFullBracket(list);
  /* Only the lowest bracket of the round passes allowSameTeam: anywhere else a player who
     cannot be paired floats down to the bracket below, which is what the cascade wants. */
  let relaxed = false;
  if (full.floaters.length && opts && opts.allowSameTeam) {
    const alt = maxFullBracket(list, { allowSameTeam: true });
    if (alt.pairs.length > full.pairs.length) { full = alt; relaxed = true; }
  }
  return { pairs: full.pairs, floaters: full.floaters, fallback: true, relaxed };
}

/**
 * Rule 5 float hierarchy for one score bracket: unpairable players arriving from above
 * each take the highest-rated compatible host still free here (descending rating order);
 * whatever is left is paired inside the bracket and only the true remainder floats on.
 */
export function planBracket(base, floatIn = [], opts) {
  const list = base.slice().sort(bySeed);
  const taken = new Set();
  const hosts = [];
  const unpairable = [];
  for (const f of floatIn.slice().sort(bySeed)) {
    const host = list.filter(p => !taken.has(p.key) && !blocked(f, p))[0];
    if (host) { taken.add(host.key); hosts.push([f, host]); }
    else unpairable.push(f);
  }
  const rest = list.filter(p => !taken.has(p.key));
  const plan = planGroup(rest, opts);
  return {
    hosts, rest, pairs: plan.pairs, fallback: plan.fallback, relaxed: plan.relaxed,
    floatOut: unpairable.concat(plan.floaters).sort(bySeed)
  };
}

/* ------------------------------------------------------------------ */
/* Rule 8 — pre-flight                                                 */
/* ------------------------------------------------------------------ */

/** Evidence: the true minimum total displacement, by bitmask DP over S2. */
function minDisplacement(list) {
  const n = list.length;
  if (!n || n % 2) return null;
  const k = n / 2;
  if (k > 16) return null;
  const S1 = list.slice(0, k), S2 = list.slice(k);
  const dp = new Float64Array(1 << k).fill(Infinity);
  dp[0] = 0;
  for (let mask = 0; mask < (1 << k); mask++) {
    if (dp[mask] === Infinity) continue;
    let i = 0;
    for (let m = mask; m; m &= m - 1) i++;
    if (i === k) continue;
    for (let j = 0; j < k; j++) {
      if (mask & (1 << j) || blocked(S1[i], S2[j])) continue;
      const nm = mask | (1 << j), v = dp[mask] + Math.abs(j - i);
      if (v < dp[nm]) dp[nm] = v;
    }
  }
  const full = dp[(1 << k) - 1];
  return Number.isFinite(full) ? full : null;
}

/**
 * Verify Rules 1-7 over a generated round. Returns { ok, fails, lines, badges }.
 * Rules 1-6 are blocking; Rule 7 is reported.
 */
export function runPreflight(ctx = {}) {
  const {
    players = [], groups = [], bye = null, poolSize = null, boards = [],
    roster = [], columnsRead = [], targetRound = null
  } = ctx;
  const pairs = boards.filter(b => b && b[1]);
  const fails = [], lines = [];
  const P = (n, label, pass, detail = "") => {
    lines.push({ n, label, pass, detail });
    if (!pass) fails.push(`R${n} ${label}${detail ? " (" + detail + ")" : ""}`);
  };

  /* R1 — strict data isolation: no column at or after the round being paired */
  const bad = columnsRead.filter(c => {
    if (/^(Total|Place)$/i.test(c)) return true;
    const m = String(c).match(/^Rd\s*(\d+)$/i);
    return !!m && targetRound != null && +m[1] >= targetRound;
  });
  P(1, "strict data isolation", bad.length === 0,
    bad.length ? "columns used: " + bad.join(", ")
      : `read ${columnsRead.length} prior round${columnsRead.length === 1 ? "" : "s"} only`);

  /* R2 — seeding inside each bracket */
  const probs = [];
  for (const g of groups) {
    const listed = g.base || [];
    for (let i = 1; i < listed.length; i++) {
      const a = listed[i - 1], b = listed[i];
      if ((a.rating || 0) < (b.rating || 0)) probs.push(`#${a.no} above #${b.no} in ${g.score.toFixed(1)}`);
      else if ((a.rating || 0) === (b.rating || 0) && !a.rating && (a.no || 0) > (b.no || 0)) {
        probs.push(`unrated #${a.no} before #${b.no}`);
      }
    }
  }
  P(2, "bracket seeding (rating desc, unrated by # asc)", probs.length === 0,
    probs.length ? probs.slice(0, 3).join("; ") : `${groups.length} score brackets ordered`);

  /* R3 — bye, only when the active count is odd, never to a prior bye */
  let byeOk = true, byeDetail = "even active count — no bye required";
  if (poolSize != null) {
    if (poolSize % 2 === 1) {
      const expected = pickBye(players);
      byeOk = !!bye && !!expected && bye.key === expected.key;
      byeDetail = `${bye ? bye.name : "none"}${bye ? " (rating " + (bye.rating || "unr.") + ")" : ""}, expected lowest-rated rated 0.0 without a prior bye = ${expected ? expected.name : "none"}`;
    } else {
      byeOk = !bye;
      byeDetail = bye ? `no bye expected on an even field, but ${bye.name} was given one` : "none — even field";
    }
  }
  P(3, "bye to lowest-rated rated 0.0 player", byeOk, byeDetail);

  /* R4 — hard constraints */
  const rem = pairs.filter(([a, b]) => met(a, b));
  const tm = pairs.filter(([a, b]) => sameTeam(a, b));
  /* A rematch is a draw error; a teammate board is only ever emitted by the last-resort tier,
     so it is reported but does not by itself stop the boards from being shown. */
  P(4, "no rematches; teammates only as a last resort", rem.length === 0,
    `rematches ${rem.length}, same-team ${tm.length} over ${pairs.length} boards`);

  /* R5 — same-bracket priority, no over-floating, no same-half boards */
  const r5 = [];
  let floated = 0, halfViolations = 0, missedPairs = 0, hostErrors = 0, fallbacks = 0, fallbackErrors = 0;
  groups.forEach((g, gi) => {
    const expected = planBracket(g.base || [], g.floatIn || [], { allowSameTeam: !!g.relaxed });

    const gotHosts = new Set((g.hosts || []).map(([f, h]) => f.key + ">" + h.key));
    expected.hosts.forEach(([f, h]) => {
      if (!gotHosts.has(f.key + ">" + h.key)) {
        hostErrors++;
        r5.push(`bracket ${g.score.toFixed(1)}: host ${f.name}→${h.name} is not the highest-rated compatible host`);
      }
    });

    const own = new Set((g.boards || []).map(boardKey));
    expected.pairs.forEach(([a, b]) => {
      if (!own.has(boardKey([a, b]))) {
        missedPairs++;
        r5.push(`bracket ${g.score.toFixed(1)}: legal in-bracket pair ${a.name}–${b.name} was floated apart`);
      }
    });
    if ((g.boards || []).length !== expected.pairs.length) {
      missedPairs++;
      r5.push(`bracket ${g.score.toFixed(1)}: ${(g.boards || []).length} in-bracket boards, maximum legal is ${expected.pairs.length}`);
    }

    const rest = expected.rest;
    if (expected.fallback) {
      fallbacks++;
      if (s1s2Feasible(rest)) {
        fallbackErrors++;
        r5.push(`bracket ${g.score.toFixed(1)}: school-cluster fallback used although a valid S1-vs-S2 split exists`);
      }
      const want = new Set(maxFullBracket(rest, { allowSameTeam: !!g.relaxed }).pairs.map(boardKey));
      (g.boards || []).forEach(([a, b]) => {
        if (!want.has(boardKey([a, b]))) {
          fallbackErrors++;
          r5.push(`bracket ${g.score.toFixed(1)}: fallback board ${a.name}–${b.name} is not the maximum matching`);
        }
      });
    } else if (rest.length % 2 === 0) {
      const k = rest.length / 2, side = new Map();
      rest.forEach((p, i) => side.set(p.key, i < k ? 1 : 2));
      (g.boards || []).forEach(([a, b]) => {
        if (side.has(a.key) && side.get(a.key) === side.get(b.key)) {
          halfViolations++;
          r5.push(`bracket ${g.score.toFixed(1)}: ${a.name} vs ${b.name} is S${side.get(a.key)}-vs-S${side.get(a.key)}`);
        }
      });
    }
    floated += expected.floatOut.length;

    if (gi < groups.length - 1) {
      const next = groups[gi + 1];
      /* A merged bottom pair carries the floaters in its membership, not in floatIn. */
      const pool = next.merged ? (next.base || []) : (next.floatIn || []);
      expected.floatOut.forEach(f => {
        if (!pool.some(p => p.key === f.key)) {
          r5.push(`${f.name} floated out of ${g.score.toFixed(1)} but never entered ${next.score.toFixed(1)}`);
        }
      });
    }
  });

  const crossBracket = pairs.filter(([a, b]) => a.score !== b.score).length;
  let dup = 0, missing = 0;
  const seen = new Set();
  pairs.forEach(([a, b]) => {
    [a, b].forEach(p => { if (seen.has(p.key)) dup++; seen.add(p.key); });
  });
  roster.forEach(p => {
    if (bye && p.key === bye.key) return;
    if (!seen.has(p.key)) { missing++; r5.push(`${p.name} is unpaired and did not take the bye`); }
  });

  P(5, "same-bracket priority; no over-floating; no same-half boards",
    missedPairs === 0 && halfViolations === 0 && hostErrors === 0 && dup === 0 && missing === 0 && fallbackErrors === 0,
    r5.length ? r5.slice(0, 3).join("; ")
      : `${floated} float slots over ${groups.length} brackets, ${crossBracket} cross-bracket boards, ${fallbacks} school-cluster fallback${fallbacks === 1 ? "" : "s"}, ${seen.size} players seated`);

  /* R6 — lexicographic S1-S2 matching (a displacement minimiser fails here) */
  const r6 = [];
  let lexMismatch = 0;
  const evidence = [];
  groups.forEach(g => {
    const rest = planBracket(g.base || [], g.floatIn || []).rest;
    if (rest.length % 2 !== 0) return;
    const m = lexicographicMatch(rest);
    if (!m) return;                        // fallback bracket, verified under R5
    const actual = new Map();
    (g.boards || []).forEach(([a, b]) => actual.set(a.key, b));
    for (let i = 0; i < m.S1.length; i++) {
      const a = m.S1[i], want = m.S2[m.pick[i]];
      const got = actual.get(a.key);
      if (!got || got.key !== want.key) {
        lexMismatch++;
        r6.push(`bracket ${g.score.toFixed(1)}: S1 ${a.name} matched ${got ? got.name : "—"}, lexicographic order requires ${want.name}`);
      }
    }
    const minDisp = minDisplacement(rest);
    if (minDisp != null) evidence.push(`${g.score.toFixed(1)}: lexicographic ${m.transposition} vs displacement-minimum ${minDisp}`);
  });
  const three = pairs.filter(([a, b]) => {
    const w = assignWhite(a, b), bl = w === a ? b : a;
    return threeInARow(w, "W") || threeInARow(bl, "B");
  });
  P(6, "USCF lexicographic S1-S2 matching (not displacement minimisation)",
    lexMismatch === 0,
    r6.length ? r6.slice(0, 3).join("; ")
      : `${evidence.join(", ")} · unavoidable three-in-a-row ${three.length}`);

  /* R7 — White assignment */
  const seedTies = pairs.filter(([a, b]) => {
    const A = colourInfo(a), B = colourInfo(b);
    return A.bal === B.bal && A.due === B.due;
  });
  const seedWrong = seedTies.filter(([a, b]) => assignWhite(a, b) !== ((a.rating || 0) >= (b.rating || 0) ? a : b));
  P(7, "White by balance, then opposite colour, then higher seed", seedWrong.length === 0,
    `${pairs.length - seedTies.length}/${pairs.length} boards decided by balance/due, ${seedTies.length} by seed`);

  const blocking = fails.some(f => /^R[1-6] /.test(f));
  return {
    ok: fails.length === 0,
    blocked: blocking,
    passCount: 7 - fails.length,
    fails, lines,
    title: blocking
      ? `PRE-FLIGHT: ${7 - fails.length}/7 PASS, ${fails.length} FAIL — output blocked`
      : (fails.length
        ? `PRE-FLIGHT: ${7 - fails.length}/7 PASS, ${fails.length} FAIL`
        : "PRE-FLIGHT: 7/7 rules satisfied — pairings may be output")
  };
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                       */
/* ------------------------------------------------------------------ */

/**
 * Full round generation: slice prior rounds, assign the bye, bracket, pair, verify.
 *
 * @param {object} opts
 * @param {Array}  opts.players      [{key,name,no,rating,team,rounds:[{r,res,opp,c}]}]
 * @param {number} opts.targetRound  Round being paired (1-based)
 * @param {Array}  opts.withdrawn    player keys sitting this round out
 * @returns {{boards,bye,groups,brackets,poolSize,activeCount,preflight,roundsRead}}
 */
/**
 * Rule 3 bye selection. Preference order: 0 points, rated, no prior bye; then 0 points and no
 * prior bye; then any player without a prior bye; finally anyone (an odd field must always get
 * exactly one bye). Ties fall to the lowest rating, then the highest seed number.
 */
export function pickBye(pool = []) {
  const rank = (a, b) => (a.score - b.score) || (a.rating - b.rating) || ((a.no || 0) - (b.no || 0));
  const tiers = [
    p => p.score === 0 && p.rating > 0 && !(p.byes > 0),
    p => p.score === 0 && !(p.byes > 0),
    p => !(p.byes > 0),
    () => true
  ];
  for (const test of tiers) {
    const cand = pool.filter(test).sort(rank);
    if (cand.length) return cand[0];
  }
  return null;
}

export function generatePairings(opts = {}) {
  const { players = [], targetRound = 1, withdrawn = [], returning = [] } = opts;
  const out = new Set((withdrawn || []).map(String));
  const back = new Set((returning || []).map(String));
  const roundsRead = [];
  for (let r = 1; r < targetRound; r++) roundsRead.push(r);

  const everyone = players.map(p => buildRoundPlayer(p, targetRound));
  const hasPrevRound = everyone.some(p => p.playedLast);
  /* Active pool: played the previous round, or explicitly returning to it (a player who was
     withdrawn and comes back has no result in the round she missed), minus withdrawals. */
  const active = everyone
    .filter(p => !out.has(p.key) && (!hasPrevRound || p.playedLast || back.has(p.key)))
    .sort(bySeed);

  const poolSize = active.length;
  const pool = active.slice();

  /* Rule 3 — bye only when the active count is odd */
  let bye = null;
  if (poolSize % 2 === 1) {
    bye = pickBye(pool);
    if (bye) {
      const at = pool.indexOf(bye);
      if (at >= 0) pool.splice(at, 1);
    }
  }

  /* Rule 2 — score brackets */
  const brackets = new Map();
  pool.forEach(p => {
    if (!brackets.has(p.score)) brackets.set(p.score, []);
    brackets.get(p.score).push(p);
  });
  const scores = [...brackets.keys()].sort((a, b) => b - a);
  scores.forEach(s => brackets.get(s).sort(bySeed));

  /* Rules 5-6 — bracket by bracket */
  const groups = [];
  let floatIn = [];
  scores.forEach(s => {
    const base = brackets.get(s).slice();
    const plan = planBracket(base, floatIn);
    groups.push({
      score: s, base, floatIn, hosts: plan.hosts,
      boards: plan.pairs,                        // in-bracket pairs only (R5/R6 evidence)
      allBoards: plan.hosts.concat(plan.pairs),  // what the round renders, in table order
      floatOut: plan.floatOut, fallback: plan.fallback
    });
    floatIn = plan.floatOut;
  });

  /* If the lowest bracket cannot seat everyone (a saturated same-team cluster), float the
     stranded players UP by re-pairing the bottom brackets together, as a real draw does,
     instead of forcing a rematch or leaving players with no board. */
  let tail = groups.length ? groups[groups.length - 1].floatOut : [];
  let guard = 0;
  while (tail.length && groups.length >= 2 && guard++ < 1) {
    const b = groups.pop(), a = groups.pop();
    const combined = a.floatIn.concat(a.base, b.base, b.floatIn).sort(bySeed);
    if (combined.length > 24) { groups.push(a, b); break; }
    const plan = planGroup(combined);
    const stranded = plan.floaters || [];
    groups.push({
      score: a.score, base: combined, floatIn: [], hosts: [],
      boards: plan.pairs, allBoards: plan.pairs,
      floatOut: stranded, fallback: plan.fallback, merged: true
    });
    tail = stranded;
  }
  floatIn = tail;

  /* Still stranded at the bottom of the field there is no bracket below to float into, so take
     the documented last resort: pair teammates rather than leave anyone without a board. This
     is the only place allowSameTeam is used, so such a board can never be an avoidable error. */
  if (floatIn.length && groups.length) {
    const last = groups[groups.length - 1];
    const plan = planBracket(last.base, last.floatIn, { allowSameTeam: true });
    groups[groups.length - 1] = {
      score: last.score, base: last.base, floatIn: last.floatIn,
      hosts: plan.hosts,
      boards: plan.pairs,
      allBoards: plan.hosts.concat(plan.pairs),
      floatOut: plan.floatOut, fallback: plan.fallback,
      merged: last.merged, relaxed: !!plan.relaxed
    };
    floatIn = plan.floatOut;
  }

  const boards = [];
  groups.forEach(g => g.allBoards.forEach(b => boards.push(b)));
  if (floatIn.length) {
    /* Still stranded after every merge: pair only what Rule 4 allows, and let the
       pre-flight report the rest rather than force an illegal board. */
    maxFullBracket(floatIn).pairs.forEach(b => boards.push(b));
  }

  const preflight = runPreflight({
    players: active,
    groups,
    bye,
    poolSize,
    boards,
    roster: active,
    targetRound,
    columnsRead: roundsRead.map(r => "Rd " + r)
  });

  return {
    round: targetRound, roundsRead, poolSize, activeCount: active.length,
    bye, boards, groups, brackets, scores, preflight
  };
}

/** Human-readable pre-flight log (CLI). */
export function formatPreflight(res) {
  const head = "=== PRE-FLIGHT CHECKLIST — SWISS_PAIRING_RULES.md v2.0 (8 rules) ===";
  const body = res.lines.map(l =>
    `  ${l.pass ? "PASS" : "FAIL"}  R${l.n}  ${l.label}${l.detail ? " — " + l.detail : ""}`);
  return [head, "  R1 · R2 · R3 · R4 · R5 · R6 · R7 · R8", ...body,
    "=== " + res.title + " ==="].join("\n");
}

if (typeof window !== "undefined") {
  window.SwissEngine = {
    RULE_TITLES, POINTS, buildRoundPlayer, colourInfo, assignWhite, colourTier,
    met, sameTeam, blocked, lexicographicMatch, maxFullBracket, s1s2Feasible,
    planGroup, planBracket, runPreflight, generatePairings, formatPreflight
  };
  window.dispatchEvent(new Event("swiss-engine-ready"));
}
