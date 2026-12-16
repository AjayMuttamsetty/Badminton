(() => {
  'use strict';

  const STORAGE_KEY = 'badminton-scorecard:v1';
  const MIN_TEAMS = 2;
  const MAX_TEAMS = 12;
  const DEFAULT_TEAMS = 5;
  const KO_KEYS = ['sf1', 'sf2', 'third', 'final'];
  const KO_LABEL = { sf1: 'Semifinal 1', sf2: 'Semifinal 2', third: '3rd-place match', final: 'Final' };

  const $ = (selector, root = document) => root.querySelector(selector);
  const esc = value =>
    String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  const plural = (n, word, many = word + 'es') => `${n} ${n === 1 ? word : many}`;
  const fmtSigned = n => (n > 0 ? `+${n}` : String(n));

  /* ------------------------------------------------------------------ */
  /* State and persistence                                               */
  /* ------------------------------------------------------------------ */

  const blankTeam = i => ({ id: `t${i + 1}`, name: '', p1: '', p2: '' });
  const blankKnockout = () => Object.fromEntries(KO_KEYS.map(k => [k, { id: k, a: null, b: null, games: null }]));

  function freshState() {
    return {
      version: 1,
      phase: 'setup', // 'setup' until "Start tournament", then 'live'
      teamCount: DEFAULT_TEAMS,
      bestOf: 3, // 1 = single game, 3 = best of 3
      useNrr: false,
      thirdPlace: false,
      chartView: 'points',
      teams: Array.from({ length: DEFAULT_TEAMS }, (_, i) => blankTeam(i)),
      rounds: [], // [{ bye: teamId | null, matches: [{ id, a, b, games }] }]
      ko: blankKnockout(),
    };
  }

  function loadState() {
    const base = freshState();
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
      if (!saved || saved.version !== 1 || !Array.isArray(saved.teams) || !Array.isArray(saved.rounds)) return base;
      const text = v => (typeof v === 'string' ? v : '');
      const s = { ...base, ...saved };
      s.teams = saved.teams.slice(0, MAX_TEAMS).map((t, i) => ({ id: `t${i + 1}`, name: text(t.name), p1: text(t.p1), p2: text(t.p2) }));
      while (s.teams.length < MIN_TEAMS) s.teams.push(blankTeam(s.teams.length));
      s.teamCount = Math.min(Math.max(MIN_TEAMS, Number(s.teamCount) || DEFAULT_TEAMS), s.teams.length);
      s.phase = saved.phase === 'live' && saved.rounds.length ? 'live' : 'setup';
      if (s.phase === 'live') s.teamCount = s.teams.length;
      s.bestOf = saved.bestOf === 1 ? 1 : 3;
      s.chartView = saved.chartView === 'wins' ? 'wins' : 'points';
      s.ko = { ...blankKnockout(), ...(saved.ko || {}) };
      return s;
    } catch {
      return base;
    }
  }

  let state = loadState();
  let view = null; // derived data: standings, progress
  const drafts = {}; // matchId -> [[a, b], ...] strings typed but not yet saved
  const errors = {}; // matchId -> validation message
  let editingTeams = false;
  let koNotice = '';
  let justSaved = null;

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      $('#storage-warning').hidden = true;
    } catch {
      $('#storage-warning').hidden = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Tournament logic                                                    */
  /* ------------------------------------------------------------------ */

  // Circle method: one slot stays fixed while the others rotate. An odd
  // number of teams gets a phantom slot; whoever meets it has the bye.
  function generateRounds(teamIds) {
    const slots = teamIds.length % 2 ? [null, ...teamIds] : [...teamIds];
    const n = slots.length;
    const rounds = [];
    for (let r = 0; r < n - 1; r++) {
      const round = { bye: null, matches: [] };
      for (let i = 0; i < n / 2; i++) {
        const a = slots[i];
        const b = slots[n - 1 - i];
        if (a === null) round.bye = b;
        else round.matches.push({ id: `r${r + 1}m${round.matches.length + 1}`, a, b, games: null });
      }
      rounds.push(round);
      slots.splice(1, 0, slots.pop());
    }
    return rounds;
  }

  const rrMatches = () => state.rounds.flatMap(r => r.matches);

  function findMatch(id) {
    return KO_KEYS.includes(id) ? state.ko[id] : rrMatches().find(m => m.id === id);
  }

  function winnerSide(match) {
    if (!match.games) return null;
    let a = 0;
    let b = 0;
    for (const [x, y] of match.games) x > y ? a++ : b++;
    return a > b ? 'a' : 'b';
  }

  // Rally scoring to 21, win by 2, capped at 30. Returns a message, or null when valid.
  function gameProblem(x, y) {
    const hi = Math.max(x, y);
    const lo = Math.min(x, y);
    const score = `${x}-${y}`;
    if (hi > 30) return `${score} isn't possible — games are capped at 30 points.`;
    if (hi === lo) return `${score} is level — a game needs a winner.`;
    if (hi < 21) return `${score} isn't finished — the winner needs at least 21 points.`;
    if (hi === 30) return lo >= 28 ? null : `${score} isn't possible — the game would have ended before 30.`;
    if (hi - lo < 2) return `${score} isn't finished — the winner must lead by 2 (only 30-29 is won by 1).`;
    if (hi > 21 && hi - lo > 2) return `${score} isn't possible — after 20-all a game ends as soon as one team leads by 2.`;
    return null;
  }

  // Turns the typed cells of a scorecard into saved games, or an error message.
  function readScorecard(cells, match) {
    const bestOf = state.bestOf;
    const need = bestOf === 1 ? 1 : 2;
    const prefix = g => (bestOf === 1 ? '' : `Game ${g + 1}: `);
    const entered = [];
    for (let g = 0; g < bestOf; g++) {
      const [a, b] = cells[g];
      if (a === '' && b === '') entered.push(null);
      else if (a === '' || b === '') return { error: bestOf === 1 ? 'Enter a score for both teams.' : `Game ${g + 1}: enter a score for both teams.` };
      else entered.push([Number(a), Number(b)]);
    }
    if (entered.every(g => !g)) return { error: bestOf === 1 ? 'Enter both scores, then save.' : 'Enter the game scores, then save.' };
    const gap = entered.indexOf(null);
    if (gap !== -1 && entered.slice(gap).some(Boolean)) return { error: `Game ${gap + 1} is missing — fill the games in order.` };

    const games = entered.filter(Boolean);
    let wonA = 0;
    let wonB = 0;
    for (let g = 0; g < games.length; g++) {
      if (wonA === need || wonB === need) {
        const winner = teamName(wonA === need ? match.a : match.b);
        return { error: `Game ${g + 1} isn't needed — ${winner} already won 2-0. Empty it to save.` };
      }
      const problem = gameProblem(games[g][0], games[g][1]);
      if (problem) return { error: prefix(g) + problem };
      games[g][0] > games[g][1] ? wonA++ : wonB++;
    }
    if (wonA < need && wonB < need) {
      return {
        error:
          games.length === 2
            ? "It's 1-1 in games — enter game 3 to decide the match."
            : 'Best of 3 needs a team to win 2 games — enter game 2.',
      };
    }
    return { games };
  }

  const nrrValue = row => (row.gp ? row.pd / row.gp : 0);
  function fmtNrr(row) {
    const v = nrrValue(row);
    const abs = Math.abs(v).toFixed(2);
    return abs === '0.00' ? '0.00' : (v > 0 ? '+' : '-') + abs;
  }

  const CRITERIA = {
    wins: { label: 'match wins', cmp: (a, b) => b.w - a.w, show: r => String(r.w) },
    // Compared by cross-multiplying so ties are exact, not subject to float rounding.
    nrr: { label: 'net run rate', cmp: (a, b) => b.pd * (a.gp || 1) - a.pd * (b.gp || 1), show: fmtNrr },
    gd: { label: 'games difference', cmp: (a, b) => b.gd - a.gd, show: r => fmtSigned(r.gd) },
    pd: { label: 'points difference', cmp: (a, b) => b.pd - a.pd, show: r => fmtSigned(r.pd) },
  };
  const criteriaOrder = () => (state.useNrr ? ['wins', 'nrr', 'gd', 'pd'] : ['wins', 'gd', 'pd']).map(k => CRITERIA[k]);

  function computeStandings() {
    const rows = state.teams.map((t, i) => ({ id: t.id, seed: i, p: 0, w: 0, l: 0, gw: 0, gl: 0, pf: 0, pa: 0 }));
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    for (const m of rrMatches()) {
      if (!m.games) continue;
      const a = byId[m.a];
      const b = byId[m.b];
      let ga = 0;
      let gb = 0;
      for (const [x, y] of m.games) {
        a.pf += x;
        a.pa += y;
        b.pf += y;
        b.pa += x;
        x > y ? ga++ : gb++;
      }
      a.p++;
      b.p++;
      a.gw += ga;
      a.gl += gb;
      b.gw += gb;
      b.gl += ga;
      if (ga > gb) {
        a.w++;
        b.l++;
      } else {
        b.w++;
        a.l++;
      }
    }
    for (const r of rows) {
      r.gd = r.gw - r.gl;
      r.pd = r.pf - r.pa;
      r.gp = r.gw + r.gl;
    }
    const criteria = criteriaOrder();
    const order = [...rows].sort((a, b) => {
      for (const c of criteria) {
        const d = c.cmp(a, b);
        if (d) return d;
      }
      return a.seed - b.seed;
    });
    return { order, byId };
  }

  // For neighbours level on match wins: which criterion separated them.
  function tiebreakNotes(order) {
    const criteria = criteriaOrder().slice(1);
    const notes = [];
    for (let i = 0; i < order.length - 1; i++) {
      const hi = order[i];
      const lo = order[i + 1];
      if (hi.w !== lo.w || !hi.p || !lo.p) continue;
      notes.push({ rank: i + 1, hi, lo, by: criteria.find(c => c.cmp(hi, lo) !== 0) || null });
    }
    return notes;
  }

  function buildView() {
    const { order, byId } = computeStandings();
    const matches = rrMatches();
    const played = matches.filter(m => m.games).length;
    return {
      order,
      byId,
      notes: tiebreakNotes(order),
      total: matches.length,
      played,
      rrComplete: state.phase === 'live' && matches.length > 0 && played === matches.length,
    };
  }

  // Seeds the knockout from the final standings. A match whose pairing changed
  // is reset; returns the keys of matches that lost a saved result.
  function reconcileKnockout(order) {
    const lost = [];
    const assign = (key, a, b) => {
      const slot = state.ko[key];
      if (!a || !b) a = b = null;
      if (slot.a === a && slot.b === b) return;
      if (a && slot.a === b && slot.b === a) {
        // Same pairing, sides swapped: keep the result, flip it.
        slot.a = a;
        slot.b = b;
        if (slot.games) slot.games = slot.games.map(([x, y]) => [y, x]);
        delete drafts[key];
        return;
      }
      if (slot.games) lost.push(key);
      state.ko[key] = { id: key, a, b, games: null };
      delete drafts[key];
      delete errors[key];
    };
    const sideOf = (key, wantWinner) => {
      const slot = state.ko[key];
      const w = winnerSide(slot);
      if (!w) return null;
      return slot[wantWinner ? w : w === 'a' ? 'b' : 'a'];
    };
    if (order.length >= 4) {
      assign('sf1', order[0].id, order[3].id);
      assign('sf2', order[1].id, order[2].id);
      assign('final', sideOf('sf1', true), sideOf('sf2', true));
      assign('third', sideOf('sf1', false), sideOf('sf2', false));
    } else {
      assign('sf1', null, null);
      assign('sf2', null, null);
      assign('third', null, null);
      assign('final', order[0].id, order[1].id);
    }
    return lost.filter(k => k !== 'third' || state.thirdPlace);
  }

  function championId() {
    if (!view.rrComplete) return null;
    const side = winnerSide(state.ko.final);
    return side ? state.ko.final[side] : null;
  }

  // Knockout scores only exist once every round robin match is saved, so this covers them too.
  const hasAnyScore = () => rrMatches().some(m => m.games);

  /* ------------------------------------------------------------------ */
  /* Team helpers                                                        */
  /* ------------------------------------------------------------------ */

  const activeCount = () => (state.phase === 'live' ? state.teams.length : state.teamCount);
  const teamNumber = id => Number(id.slice(1));
  const teamOf = id => state.teams[teamNumber(id) - 1];
  const teamName = id => teamOf(id).name.trim() || `Team ${teamNumber(id)}`;
  const teamPlayers = id => `${teamOf(id).p1.trim() || 'Player 1'} & ${teamOf(id).p2.trim() || 'Player 2'}`;
  const chip = id => `<span class="chip chip-${teamNumber(id)}" aria-hidden="true">T${teamNumber(id)}</span>`;

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  const emptyState = text => `<div class="placeholder"><span class="ph-sub">${esc(text)}</span></div>`;

  function renderHero() {
    const n = activeCount();
    const total = (n * (n - 1)) / 2;
    const format = state.bestOf === 3 ? 'Best of 3' : '1 game';
    const tile = (label, value, cls = '') =>
      `<div class="tile ${cls}"><span class="tile-label">${label}</span><span class="tile-value">${esc(value)}</span></div>`;
    let sub;
    let tiles;
    if (state.phase !== 'live') {
      sub = 'Add your pairs, pick a format and start the round robin.';
      tiles = [tile('Teams', n), tile('Matches', total), tile('Rounds', n % 2 ? n : n - 1), tile('Format', format, 'tile-text')];
    } else {
      const champ = championId();
      const left = view.total - view.played;
      if (champ) sub = 'Tournament complete.';
      else if (view.rrComplete) sub = 'Round robin complete. Knockouts are on.';
      else sub = `Round robin: ${plural(left, 'match')} still to play.`;
      tiles = [
        tile('Teams', n),
        tile('Played', `${view.played}/${view.total}`),
        tile('Format', format, 'tile-text'),
        champ
          ? tile('Champions', teamName(champ), 'tile-text tile-volt')
          : tile('Leader', view.played ? teamName(view.order[0].id) : '—', 'tile-text'),
      ];
    }
    $('#hero-sub').textContent = sub;
    $('#hero-board').innerHTML = tiles.join('');
  }

  function renderTeamGrid() {
    const editable = state.phase !== 'live' || editingTeams;
    const teams = state.teams.slice(0, activeCount());
    $('#team-grid').innerHTML = teams
      .map((t, i) => {
        const n = i + 1;
        if (!editable) {
          return `<div class="card team-card">${chip(t.id)}
            <div class="team-card-id"><div class="team-card-name">${esc(teamName(t.id))}</div><div class="team-card-players">${esc(teamPlayers(t.id))}</div></div>
          </div>`;
        }
        const field = (key, placeholder, label, max, extra = '') =>
          `<input class="field${extra}" type="text" data-team="${i}" data-field="${key}" value="${esc(t[key])}" placeholder="${placeholder}" aria-label="${label}" maxlength="${max}" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="next">`;
        return `<div class="card team-card is-editing">
          <div class="team-card-top">${chip(t.id)}${field('name', `Team ${n}`, `Team ${n} name`, 24, ' field-name')}</div>
          <div class="team-card-pair">${field('p1', 'Player 1', `Team ${n}, player 1`, 20)}${field('p2', 'Player 2', `Team ${n}, player 2`, 20)}</div>
        </div>`;
      })
      .join('');
  }

  let teamActionsKey = '';
  function syncTeamsSection() {
    const live = state.phase === 'live';
    const n = activeCount();
    const total = (n * (n - 1)) / 2;
    const rounds = n % 2 ? n : n - 1;
    $('#teams-summary').textContent =
      `${n} teams · ${plural(total, 'match')} · ${plural(rounds, 'round', 'rounds')}` + (n % 2 ? ' · one bye each round' : '');

    $('#count-row').hidden = live;
    if (!live) {
      const input = $('#team-count');
      if (document.activeElement !== input) input.value = n;
      $('[data-act="count-dec"]').disabled = n <= MIN_TEAMS;
      $('[data-act="count-inc"]').disabled = n >= MAX_TEAMS;
    }

    const locked = live && hasAnyScore();
    document.querySelectorAll('[data-act="format"]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.format) === state.bestOf));
      btn.disabled = locked;
    });
    $('#format-hint').textContent = locked
      ? 'Locked while scores are saved. Clear the scores to change it.'
      : 'Games to 21, win by 2, capped at 30.';

    const key = `${state.phase}:${editingTeams}`;
    if (key !== teamActionsKey) {
      teamActionsKey = key;
      $('#team-actions').innerHTML = !live
        ? '<button type="button" class="btn btn-primary" data-act="start">Start tournament</button>'
        : editingTeams
          ? '<button type="button" class="btn btn-volt" data-act="save-teams">Save teams</button><span class="actions-note">Names update everywhere as you type.</span>'
          : '<button type="button" class="btn btn-outline" data-act="edit-teams">Edit names</button>';
    }
  }

  const savedCells = m =>
    Array.from({ length: state.bestOf }, (_, g) => (m.games && m.games[g] ? m.games[g].map(String) : ['', '']));
  const cellValues = m => drafts[m.id] || savedCells(m);

  function isDirty(m) {
    const draft = drafts[m.id];
    if (!draft) return false;
    const saved = savedCells(m);
    return draft.some((cell, g) => cell[0] !== saved[g][0] || cell[1] !== saved[g][1]);
  }

  function resultText(m) {
    const side = winnerSide(m);
    const name = teamName(m[side]);
    if (state.bestOf === 1) {
      const [x, y] = m.games[0];
      return `${name} won ${Math.max(x, y)}-${Math.min(x, y)}`;
    }
    const wonA = m.games.filter(([x, y]) => x > y).length;
    const wonB = m.games.length - wonA;
    return `${name} won ${Math.max(wonA, wonB)}-${Math.min(wonA, wonB)}`;
  }

  function statusFor(m) {
    if (errors[m.id]) return { text: errors[m.id], cls: 'is-error' };
    if (isDirty(m)) return { text: 'Unsaved changes', cls: 'is-dirty' };
    if (m.games) return { text: resultText(m), cls: 'is-done' };
    return { text: 'Not played yet', cls: '' };
  }

  function matchCard(m, { label, final = false } = {}) {
    const win = winnerSide(m);
    const cells = cellValues(m);
    const status = statusFor(m);
    const bo3 = state.bestOf === 3;
    const teamCell = side => `
      <div class="mc-team mc-row-${side}${win === side ? ' is-winner' : ''}">
        ${chip(m[side])}
        <div class="mc-id">
          <div class="mc-name">${esc(teamName(m[side]))}</div>
          <div class="mc-players">${esc(teamPlayers(m[side]))}</div>
        </div>
      </div>`;
    const input = (g, side) => {
      const game = bo3 ? `game ${g + 1}` : 'points';
      return `<input class="score mc-row-${side} mc-g${g + 1}" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="2" autocomplete="off"
        value="${esc(cells[g][side === 'a' ? 0 : 1])}" data-game="${g}" data-side="${side}" data-fid="${m.id}:${g}:${side}"
        aria-label="${esc(teamName(m[side]))}, ${game}" enterkeyhint="done">`;
    };
    const columns = cells
      .map((_, g) => (bo3 ? `<span class="mc-ghead mc-g${g + 1}" aria-hidden="true">G${g + 1}</span>` : '') + input(g, 'a') + input(g, 'b'))
      .join('');
    return `
      <article class="card mc${bo3 ? ' mc-bo3' : ' mc-single'}${final ? ' mc-final' : ''}${justSaved === m.id ? ' just-saved' : ''}" data-match="${m.id}" aria-label="${esc(label)}: ${esc(teamName(m.a))} vs ${esc(teamName(m.b))}">
        <div class="mc-label">${esc(label)}</div>
        <div class="mc-grid">
          ${win ? `<span class="mc-tint mc-row-${win}" aria-hidden="true"></span>` : ''}
          ${teamCell('a')}${teamCell('b')}
          ${columns}
        </div>
        <div class="mc-foot">
          <p class="mc-status ${status.cls}" role="status">${esc(status.text)}</p>
          <div class="mc-actions">
            <button type="button" class="btn btn-sm btn-ghost" data-act="clear" data-fid="${m.id}:clear">Clear</button>
            <button type="button" class="btn btn-sm btn-primary" data-act="save" data-fid="${m.id}:save">Save</button>
          </div>
        </div>
      </article>`;
  }

  function updateCardStatus(id) {
    const card = $(`[data-match="${id}"]`);
    const m = findMatch(id);
    if (!card || !m) return;
    const status = statusFor(m);
    const el = $('.mc-status', card);
    el.className = `mc-status ${status.cls}`;
    el.textContent = status.text;
  }

  function renderMatches() {
    const body = $('#matches-body');
    if (state.phase !== 'live') {
      $('#matches-summary').textContent = '';
      body.innerHTML = emptyState('Press "Start tournament" to generate the schedule: every team plays every other team once.');
      return;
    }
    $('#matches-summary').textContent = `${view.played} of ${view.total} played`;
    let number = 0;
    body.innerHTML = state.rounds
      .map(
        (round, r) => `
        <div class="round">
          <div class="round-head">
            <h3 class="round-title">Round ${r + 1}</h3>
            ${round.bye ? `<span class="bye"><span class="bye-tag">Bye</span>${chip(round.bye)}<span class="bye-name">${esc(teamName(round.bye))}</span></span>` : ''}
          </div>
          <div class="match-list">${round.matches.map(m => matchCard(m, { label: `Match ${++number}` })).join('')}</div>
        </div>`
      )
      .join('');
  }

  function renderStandings() {
    $('#nrr-toggle').checked = state.useNrr;
    const body = $('#standings-body');
    if (state.phase !== 'live') {
      body.innerHTML = emptyState('The table fills in as soon as the first score is saved.');
      return;
    }
    const nrr = state.useNrr;
    const n = state.teams.length;
    const zone = n >= 4 ? 4 : 2;
    const rows = view.order
      .map((r, i) => {
        const cls = [i < zone ? 'is-q' : '', i === zone - 1 && n > zone ? 'is-cut' : ''].join(' ').trim();
        return `<tr class="${cls}">
          <td class="c-rank"><span class="rank">${i + 1}</span></td>
          <td class="c-team"><div class="st-team">${chip(r.id)}<span class="st-name">${esc(teamName(r.id))}</span></div></td>
          <td>${r.p}</td><td class="c-strong">${r.w}</td><td>${r.l}</td>
          <td class="c-opt">${r.gw}-${r.gl}</td>
          <td class="c-opt">${r.pf}-${r.pa}</td>
          <td>${fmtSigned(r.pd)}</td>
          ${nrr ? `<td class="c-strong">${fmtNrr(r)}</td>` : ''}
        </tr>`;
      })
      .join('');

    const sortText = criteriaOrder()
      .map(c => c.label)
      .join(', then ');
    const notes = view.notes
      .map(note => {
        const hi = `<b>${ordinal(note.rank)}</b> ${esc(teamName(note.hi.id))}`;
        const lo = `<b>${ordinal(note.rank + 1)}</b> ${esc(teamName(note.lo.id))}`;
        return note.by
          ? `<li>${hi} above ${lo} on <b>${note.by.label}</b> (${note.by.show(note.hi)} vs ${note.by.show(note.lo)})</li>`
          : `<li>${hi} and ${lo} are level on every tiebreak, so they stay in team order</li>`;
      })
      .join('');

    body.innerHTML = `
      <div class="card table-card">
        <div class="table-scroll">
          <table class="standings">
            <thead><tr>
              <th class="c-rank" scope="col"><abbr title="Position">#</abbr></th>
              <th class="c-team" scope="col">Team</th>
              <th scope="col"><abbr title="Matches played">P</abbr></th>
              <th scope="col"><abbr title="Matches won">W</abbr></th>
              <th scope="col"><abbr title="Matches lost">L</abbr></th>
              <th class="c-opt" scope="col"><abbr title="Games won and lost">Games</abbr></th>
              <th class="c-opt" scope="col"><abbr title="Points scored and conceded">Points</abbr></th>
              <th scope="col"><abbr title="Points difference">+/-</abbr></th>
              ${nrr ? '<th scope="col"><abbr title="Net run rate">NRR</abbr></th>' : ''}
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="table-foot">
          <p><span class="zone-key" aria-hidden="true"></span>${zone === 4 ? 'Top 4 qualify for the semifinals.' : 'Top 2 go straight to the final.'}</p>
          <p>Ranked by ${sortText}.</p>
          <p>NRR = (points scored - points conceded) ÷ games played${nrr ? '' : '. Tick "Include net run rate" to rank by it.'}</p>
          ${notes ? `<div class="tiebreaks"><h4 class="tiebreaks-title">Tiebreaks decided</h4><ul>${notes}</ul></div>` : ''}
        </div>
      </div>`;
  }

  function renderChart() {
    const wins = state.chartView === 'wins';
    $('#chart-title').textContent = wins ? 'Matches won vs lost' : 'Points scored vs conceded';
    $('#legend-a').textContent = wins ? 'Won' : 'Scored';
    $('#legend-b').textContent = wins ? 'Lost' : 'Conceded';
    document.querySelectorAll('[data-act="chart-view"]').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.view === state.chartView));
    });

    const body = $('#chart-body');
    if (state.phase !== 'live') {
      body.innerHTML = emptyState('Bars appear here once the tournament starts.');
      return;
    }
    const teams = state.teams;
    // Keep the rows between updates so the bars animate instead of redrawing.
    if (body.querySelectorAll('.chart-row').length !== teams.length) {
      body.innerHTML = teams
        .map(
          t => `<div class="chart-row">
            <div class="chart-team">${chip(t.id)}<span class="chart-name"></span></div>
            <div class="chart-bars">
              <div class="bar-line"><i class="bar bar-scored"></i><span class="bar-val"></span></div>
              <div class="bar-line"><i class="bar bar-conceded"></i><span class="bar-val"></span></div>
            </div>
          </div>`
        )
        .join('');
    }
    const values = teams.map(t => {
      const r = view.byId[t.id];
      return wins ? [r.w, r.l] : [r.pf, r.pa];
    });
    const max = Math.max(1, ...values.flat());
    body.querySelectorAll('.chart-row').forEach((row, i) => {
      $('.chart-name', row).textContent = teamName(teams[i].id);
      row.querySelectorAll('.bar-line').forEach((line, k) => {
        $('.bar', line).style.setProperty('--v', values[i][k] / max);
        $('.bar-val', line).textContent = values[i][k];
      });
    });
  }

  function renderFinals() {
    const live = state.phase === 'live';
    const semis = activeCount() >= 4;
    $('#finals-title').textContent = semis ? 'Semifinals & final' : 'Final';
    $('#third-wrap').hidden = !(live && semis);
    $('#third-toggle').checked = state.thirdPlace;

    const body = $('#finals-body');
    if (!live) {
      body.innerHTML = emptyState(
        semis
          ? 'After the round robin: 1st plays 4th, 2nd plays 3rd, and the winners meet in the final.'
          : 'With fewer than 4 teams there are no semifinals: 1st and 2nd go straight to the final.'
      );
      return;
    }

    const placeholder = (label, main, sub = '') =>
      `<div class="placeholder"><span class="ph-label">${label}</span><span class="ph-main">${esc(main)}</span>${sub ? `<span class="ph-sub">${esc(sub)}</span>` : ''}</div>`;
    const { order, played, total, rrComplete } = view;
    const ko = state.ko;
    const parts = [];
    if (koNotice) parts.push(`<p class="notice" role="status">${esc(koNotice)}</p>`);

    if (!rrComplete) {
      const left = total - played;
      parts.push(
        `<p class="lede">${semis ? 'The semifinals unlock' : 'The final unlocks'} when the round robin is finished: ${plural(left, 'match')} still to play. Seeding follows the live standings.</p>`
      );
      const now = (i, j) => (played ? `As it stands: ${teamName(order[i].id)} vs ${teamName(order[j].id)}` : '');
      const cards = semis
        ? [
            placeholder('Semifinal 1', '1st vs 4th', now(0, 3)),
            placeholder('Semifinal 2', '2nd vs 3rd', now(1, 2)),
            state.thirdPlace ? placeholder('3rd-place match', 'Semifinal losers') : '',
            placeholder('Final', 'Semifinal winners'),
          ]
        : [placeholder('Final', '1st vs 2nd', now(0, 1))];
      parts.push(`<div class="ko-grid${semis && state.thirdPlace ? '' : ' ko-solo-final'}">${cards.join('')}</div>`);
    } else {
      if (!semis) parts.push('<p class="lede">Fewer than 4 teams, so there are no semifinals: 1st and 2nd in the standings play the final.</p>');
      const cards = [];
      if (semis) {
        cards.push(matchCard(ko.sf1, { label: 'Semifinal 1 · 1st vs 4th' }), matchCard(ko.sf2, { label: 'Semifinal 2 · 2nd vs 3rd' }));
        const sideName = (key, wantWinner) => {
          const side = winnerSide(ko[key]);
          if (!side) return `${wantWinner ? 'Winner' : 'Loser'} of ${KO_LABEL[key]}`;
          return teamName(ko[key][wantWinner ? side : side === 'a' ? 'b' : 'a']);
        };
        if (state.thirdPlace) {
          cards.push(
            ko.third.a
              ? matchCard(ko.third, { label: '3rd-place match' })
              : placeholder('3rd-place match', `${sideName('sf1', false)} vs ${sideName('sf2', false)}`, 'Fills in when both semifinals are saved.')
          );
        }
        cards.push(
          ko.final.a
            ? matchCard(ko.final, { label: 'Final', final: true })
            : placeholder('Final', `${sideName('sf1', true)} vs ${sideName('sf2', true)}`, 'Fills in when both semifinals are saved.')
        );
      } else {
        cards.push(matchCard(ko.final, { label: 'Final · 1st vs 2nd', final: true }));
      }
      parts.push(`<div class="ko-grid${semis && state.thirdPlace ? '' : ' ko-solo-final'}">${cards.join('')}</div>`);

      const champ = championId();
      if (champ) {
        const runnerUp = ko.final.a === champ ? ko.final.b : ko.final.a;
        const extras = [`Runners-up: ${teamName(runnerUp)}`];
        const thirdSide = semis && state.thirdPlace ? winnerSide(ko.third) : null;
        if (thirdSide) extras.push(`3rd: ${teamName(ko.third[thirdSide])}`);
        else if (order.length === 3) extras.push(`3rd: ${teamName(order[2].id)}`);
        parts.push(`
          <div class="champions" role="status">
            <span class="champions-label">Champions</span>
            <span class="champions-name">${esc(teamName(champ))}</span>
            <span class="champions-players">${esc(teamPlayers(champ))}</span>
            <span class="champions-extra">${esc(extras.join(' · '))}</span>
          </div>`);
      }
    }
    body.innerHTML = parts.join('');
  }

  // Recomputes everything derived from the scores and redraws it. The team
  // editor is left alone so typing a name never loses focus.
  function refresh() {
    view = buildView();
    if (view.rrComplete) {
      const lost = reconcileKnockout(view.order);
      if (lost.length) {
        const names = lost.map(k => KO_LABEL[k]);
        const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
        koNotice = `${list} ${names.length > 1 ? 'were' : 'was'} reset because the teams playing ${names.length > 1 ? 'them' : 'it'} changed.`;
      }
    }
    persist();

    const active = document.activeElement;
    const fid = active && active.dataset ? active.dataset.fid : null;
    renderHero();
    syncTeamsSection();
    renderMatches();
    renderStandings();
    renderChart();
    renderFinals();
    if (fid) {
      const again = $(`[data-fid="${fid}"]`);
      if (again) again.focus({ preventScroll: true });
    }
    justSaved = null;
  }

  /* ------------------------------------------------------------------ */
  /* Actions                                                             */
  /* ------------------------------------------------------------------ */

  function setTeamCount(n) {
    state.teamCount = n;
    while (state.teams.length < n) state.teams.push(blankTeam(state.teams.length));
    renderTeamGrid();
    refresh();
  }

  function startTournament() {
    state.teams = state.teams.slice(0, state.teamCount);
    state.rounds = generateRounds(state.teams.map(t => t.id));
    state.ko = blankKnockout();
    state.phase = 'live';
    editingTeams = false;
    koNotice = '';
    renderTeamGrid();
    refresh();
    $('#matches').scrollIntoView();
  }

  function setFormat(bestOf) {
    if (bestOf === state.bestOf || (state.phase === 'live' && hasAnyScore())) return;
    state.bestOf = bestOf;
    state.ko = blankKnockout();
    for (const key of Object.keys(drafts)) delete drafts[key];
    for (const key of Object.keys(errors)) delete errors[key];
    refresh();
  }

  function saveMatch(id) {
    const m = findMatch(id);
    if (!m || !m.a || !m.b) return;
    const result = readScorecard(cellValues(m), m);
    if (result.error) {
      errors[id] = result.error;
      updateCardStatus(id);
      return;
    }
    m.games = result.games;
    delete drafts[id];
    delete errors[id];
    if (KO_KEYS.includes(id)) koNotice = '';
    justSaved = id;
    refresh();
    if (id === 'final') {
      const banner = $('.champions');
      if (banner) banner.scrollIntoView({ block: 'nearest' });
    }
  }

  function clearMatch(id) {
    const m = findMatch(id);
    if (!m) return;
    m.games = null;
    delete drafts[id];
    delete errors[id];
    refresh();
  }

  function resetTournament() {
    state = freshState();
    for (const key of Object.keys(drafts)) delete drafts[key];
    for (const key of Object.keys(errors)) delete errors[key];
    editingTeams = false;
    koNotice = '';
    showResetConfirm(false);
    renderTeamGrid();
    refresh();
    window.scrollTo(0, 0);
  }

  function showResetConfirm(show) {
    $('#reset-idle').hidden = show;
    $('#reset-confirm').hidden = !show;
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  document.addEventListener('click', event => {
    const button = event.target.closest('[data-act]');
    if (!button || button.disabled) return;
    const card = button.closest('[data-match]');
    switch (button.dataset.act) {
      case 'count-dec':
        if (state.teamCount > MIN_TEAMS) setTeamCount(state.teamCount - 1);
        break;
      case 'count-inc':
        if (state.teamCount < MAX_TEAMS) setTeamCount(state.teamCount + 1);
        break;
      case 'format':
        setFormat(Number(button.dataset.format));
        break;
      case 'start':
        startTournament();
        break;
      case 'edit-teams':
        editingTeams = true;
        renderTeamGrid();
        syncTeamsSection();
        $('#team-grid input').focus();
        break;
      case 'save-teams':
        editingTeams = false;
        renderTeamGrid();
        refresh();
        $('[data-act="edit-teams"]').focus();
        break;
      case 'save':
        saveMatch(card.dataset.match);
        break;
      case 'clear':
        clearMatch(card.dataset.match);
        break;
      case 'chart-view':
        state.chartView = button.dataset.view;
        persist();
        renderChart();
        break;
      case 'reset-ask':
        showResetConfirm(true);
        $('[data-act="reset-no"]').focus();
        break;
      case 'reset-no':
        showResetConfirm(false);
        $('[data-act="reset-ask"]').focus();
        break;
      case 'reset-yes':
        resetTournament();
        break;
    }
  });

  document.addEventListener('input', event => {
    const el = event.target;
    if (el.classList.contains('score')) {
      const digits = el.value.replace(/\D/g, '').slice(0, 2);
      if (digits !== el.value) el.value = digits;
      const id = el.closest('[data-match]').dataset.match;
      const m = findMatch(id);
      if (!drafts[id]) drafts[id] = savedCells(m).map(cell => [...cell]);
      drafts[id][Number(el.dataset.game)][el.dataset.side === 'a' ? 0 : 1] = digits;
      delete errors[id];
      updateCardStatus(id);
    } else if (el.dataset.field) {
      state.teams[Number(el.dataset.team)][el.dataset.field] = el.value;
      refresh();
    } else if (el.id === 'team-count') {
      const digits = el.value.replace(/\D/g, '').slice(0, 2);
      if (digits !== el.value) el.value = digits;
      const n = Number(digits);
      if (digits && n >= MIN_TEAMS && n <= MAX_TEAMS && n !== state.teamCount) setTeamCount(n);
    }
  });

  document.addEventListener('change', event => {
    const el = event.target;
    if (el.id === 'nrr-toggle') {
      state.useNrr = el.checked;
      refresh();
    } else if (el.id === 'third-toggle') {
      state.thirdPlace = el.checked;
      refresh();
    } else if (el.id === 'team-count') {
      // Anything outside 2-12 snaps to the nearest allowed number; an empty box goes back to the current one.
      const typed = el.value === '' ? state.teamCount : Number(el.value);
      const n = Math.min(MAX_TEAMS, Math.max(MIN_TEAMS, typed));
      el.value = n;
      if (n !== state.teamCount) setTeamCount(n);
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    const el = event.target;
    if (el.classList.contains('score')) saveMatch(el.closest('[data-match]').dataset.match);
    else if (el.id === 'team-count') el.blur();
  });

  document.addEventListener('focusin', event => {
    const el = event.target;
    if (el.classList.contains('score') || el.id === 'team-count') el.select();
  });

  /* ------------------------------------------------------------------ */
  /* Boot                                                                */
  /* ------------------------------------------------------------------ */

  try {
    renderTeamGrid();
    refresh();
  } catch (error) {
    // Unreadable saved data: fall back to a clean tournament rather than a blank page.
    console.error(error);
    state = freshState();
    renderTeamGrid();
    refresh();
  }

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(error => console.warn('Offline mode unavailable:', error));
    });
  }
})();
