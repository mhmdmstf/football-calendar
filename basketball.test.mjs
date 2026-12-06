import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, renderCalendar, stabilize } from './calendar.mjs';
import { basketballWindow, basketballWeek, normalizeBasketballGame, validateBasketballData, fetchBasketballData,
  rateBasketballGame, basketballEvent, buildBasketballEvents, retainBasketballEvents } from './basketball.mjs';

const now = '2026-11-30T12:00:00.000Z';
const config = { enabled: true, gamesPerWeek: 2, selectionHorizonDays: 14, excludeGameIds: [] };
const window = { start: '2026-11-30', end: '2026-12-14' };
function sourceGame(id = '1', date = '2026-12-03T00:30:00Z', overrides = {}) {
  return { id, uid: `s:40~l:46~e:${id}`, date, season: { year: 2027, type: 2 },
    competitions: [{ date, timeValid: true, competitors: [
      { homeAway: 'home', team: { id: '2', displayName: 'Boston Celtics', abbreviation: 'BOS' } },
      { homeAway: 'away', team: { id: '13', displayName: 'Los Angeles Lakers', abbreviation: 'LAL' } },
    ], venue: { fullName: 'Arena' }, status: { type: { name: 'STATUS_SCHEDULED', state: 'pre', completed: false } } }], ...overrides };
}
const game = (id = '1', overrides = {}) => ({ ...normalizeBasketballGame(sourceGame(id)), ...overrides });
const board = events => ({ leagues: [{ id: '46', slug: 'nba', season: { year: 2027 }, calendarType: 'day', calendar: [] }], events });
function standings() {
  return { id: '7', uid: 's:40~l:46~g:7', season: { year: 2027 }, children: ['Eastern Conference', 'Western Conference'].map((name, c) => ({
    id: String(c + 5), name, isConference: true, standings: { entries: Array.from({ length: 15 }, (_, i) => ({
      team: { id: String(c * 15 + i + 1) }, stats: [{ name: 'wins', value: 20 - i }, { name: 'losses', value: i + 1 }],
    })) },
  })) };
}
function snapshot(events = [sourceGame()]) {
  const boards = {};
  for (let day = window.start; day < window.end; day = addDays(day, 1)) boards[day] = board([]);
  for (const event of events) boards[normalizeBasketballGame(event).day].events.push(event);
  return { season: 2027, window: { ...window }, boards, standings: standings(), warnings: [] };
}
const data = (games, table = {}) => ({ games, standings: table, window });
const build = (games, previous = [], settings = config, at = now, table = {}) => buildBasketballEvents(data(games, table), settings, at, previous);
const weekGames = (day, prefix) => Array.from({ length: 5 }, (_, i) => game(`${prefix}${i}`, { day, date: `${day}T23:30:00.000Z` }));

test('selection window and quotas use Monday-Sunday NBA slate dates in US Eastern', () => {
  assert.deepEqual(basketballWindow(now), window);
  assert.deepEqual(basketballWindow('2026-12-07T02:00:00Z'), window, 'Sunday evening ET stays in the earlier week');
  assert.deepEqual(basketballWindow('2026-12-07T06:00:00Z'), { start: '2026-12-07', end: '2026-12-21' });
  assert.equal(basketballWeek('2026-12-06'), '2026-11-30');
  assert.throws(() => basketballWindow(now, 15), /selection horizon/);
  assert.throws(() => basketballWindow('invalid'), /invalid current date/);
});

test('UTC date rollover normalizes to the correct Eastern scoreboard day', () => {
  const g = normalizeBasketballGame(sourceGame());
  assert.equal(g.day, '2026-12-02');
  assert.equal(g.date, '2026-12-03T00:30:00.000Z');
  const checked = validateBasketballData(snapshot(), config, now);
  assert.equal(checked.counts.games, 1);
  assert.equal(checked.counts.days, 14);
  assert.equal(checked.counts.standingsTeams, 30);
});

test('two deterministic picks per week, never the whole schedule', () => {
  const games = [...weekGames('2026-12-02', '1'), ...weekGames('2026-12-09', '2')];
  const result = build(games).events;
  assert.equal(result.length, 4);
  for (const week of ['2026-11-30', '2026-12-07']) assert.equal(result.filter(e => e.nbaSelectionWeek === week).length, 2);
  assert.deepEqual(build([...games].reverse()).events, result);
  assert.ok(result.every(e => e.categories.join(',') === 'NBA,Basketball,Marquee'));
  assert.ok(result.every(e => e.uid === `nba-${e.gameId}@football-watchlist`));
});

test('played selections count toward the weekly allowance and retained choices are not reranked away', () => {
  const g = game('1', { day: '2026-11-30', date: '2026-11-30T23:30:00Z' });
  const first = stabilize(build([g]).events, [], now);
  const result = build([{ ...g, finished: true }, ...weekGames('2026-12-02', '2')], first, config, '2026-12-01T12:00:00Z');
  assert.equal(result.events.length, 2);
  assert.ok(result.events.some(e => e.gameId === '1'));
});

test('strong actual conference records outrank brand-only pairings without invented stakes', () => {
  const g = game('1', { home: { id: 'a', name: 'Team A', abbreviation: 'AAA' }, away: { id: 'b', name: 'Team B', abbreviation: 'BBB' } });
  const table = { a: { rank: 1, played: 20, wins: 17, losses: 3, conference: 'East' }, b: { rank: 2, played: 20, wins: 16, losses: 4, conference: 'West' } };
  const famous = game('2', { away: { id: '9', name: 'Golden State Warriors', abbreviation: 'GS' } });
  assert.ok(rateBasketballGame(g, table).score > rateBasketballGame(famous).score);
  assert.match(rateBasketballGame(g, table).reasons[0], /17-3 \(#1, East\)/);
  assert.doesNotMatch(rateBasketballGame(g, table).reasons.join(' '), /clinch|must.win|decide|projected/i);
  assert.equal(rateBasketballGame(g).score, 0);
  assert.equal(rateBasketballGame({ ...famous, away: g.away }).score, 0, 'One famous team alone is insufficient');
});

test('record ranks are calculated from wins/losses and equal percentages share a rank', () => {
  const raw = snapshot();
  raw.standings.children[0].standings.entries[1].stats = [{ name: 'wins', value: 20 }, { name: 'losses', value: 1 }, { name: 'playoffSeed', value: 15 }];
  const parsed = validateBasketballData(raw, config, now).standings;
  assert.equal(parsed['1'].rank, 1);
  assert.equal(parsed['2'].rank, 1);
  assert.equal(parsed['3'].rank, 3);
});

test('selection reasons and timestamps do not churn when standings or scores change', () => {
  const g = game();
  const first = stabilize(build([g]).events, [], now);
  const table = { '2': { rank: 1, played: 20, wins: 17, losses: 3, conference: 'East' }, '13': { rank: 2, played: 20, wins: 16, losses: 4, conference: 'West' } };
  const later = '2026-12-01T12:00:00Z';
  const next = stabilize(build([g], first, config, later, table).events, first, later);
  assert.deepEqual(next, first);
});

test('missing future games remain published with stable metadata and a warning', () => {
  const first = stabilize(build([game()]).events, [], now);
  const missing = build([], first);
  assert.equal(missing.warnings.length, 1);
  assert.deepEqual(stabilize(missing.events, first, '2026-12-01T12:00:00Z'), first);
});

test('rescheduling keeps the UID and selection week but revises the start and sequence', () => {
  const first = stabilize(build([game()]).events, [], now);
  const moved = game('1', { day: '2026-12-09', date: '2026-12-10T01:00:00.000Z' });
  const next = stabilize(build([moved], first).events, first, '2026-12-01T12:00:00Z');
  assert.equal(next[0].uid, first[0].uid);
  assert.equal(next[0].nbaSelectionWeek, '2026-11-30');
  assert.equal(next[0].start, moved.date);
  assert.equal(next[0].sequence, first[0].sequence + 1);
});

test('cancellation is explicit and transparent, and frees a weekly selection slot', () => {
  const first = stabilize(build([game()]).events, [], now);
  const next = build([game('1', { status: 'CANCELLED' }), game('2')], first, { ...config, gamesPerWeek: 1 }).events;
  assert.equal(next.length, 2);
  const cancelled = next.find(e => e.gameId === '1');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.match(renderCalendar(stabilize([cancelled], first, now), 'Sports'), /STATUS:CANCELLED\r\nTRANSP:TRANSPARENT/);
});

test('unknown and postponed tipoffs are transparent all-day markers, confirmed games use 2.5 hours', () => {
  for (const change of [{ timeKnown: false }, { postponed: true }]) {
    const event = basketballEvent(game('1', change), {}, now);
    assert.equal(event.allDay, true);
    assert.equal(event.status, 'TENTATIVE');
    assert.equal(event.start, '2026-12-02');
    assert.equal(event.end, '2026-12-03');
    assert.match(renderCalendar(stabilize([event], [], now), 'Sports'), /TRANSP:TRANSPARENT/);
  }
  const event = basketballEvent(game(), {}, now);
  assert.equal(event.status, 'CONFIRMED');
  assert.equal(Date.parse(event.end) - Date.parse(event.start), 2.5 * 3600000);
  assert.match(renderCalendar(stabilize([event], [], now), 'Sports'), /DTSTART:20261203T003000Z/);
});

test('TBA games can use a source slate date without inventing a clock time', () => {
  const raw = sourceGame();
  delete raw.date; delete raw.competitions[0].date;
  raw.competitions[0].timeValid = false;
  const g = normalizeBasketballGame(raw, '2026-12-03');
  assert.equal(g.date, null);
  assert.equal(g.day, '2026-12-03');
  assert.equal(basketballEvent(g, {}, now).allDay, true);
});

test('explicit scheduled NBA Cup TBD teams validate but cannot become marquee picks', () => {
  const raw = sourceGame();
  raw.competitions[0].notes = [{ headline: 'NBA Cup Championship' }];
  for (const [index, participant] of raw.competitions[0].competitors.entries()) {
    participant.team = { id: String(-index - 1), displayName: 'TBD', abbreviation: 'TBD', isActive: false };
  }
  const parsed = validateBasketballData(snapshot([raw]), config, now);
  assert.equal(parsed.counts.unassignedGames, 1);
  assert.equal(parsed.games[0].participantsKnown, false);
  assert.equal(buildBasketballEvents(parsed, config, now).events.length, 0);
  const first = stabilize(build([game()]).events, [], now);
  const retained = buildBasketballEvents(parsed, config, now, first);
  assert.match(retained.warnings.join(' '), /unassigned participants/);
  assert.deepEqual(stabilize(retained.events, first, '2026-12-01T12:00:00Z'), first);
  raw.competitions[0].competitors[0].team.isActive = true;
  assert.throws(() => normalizeBasketballGame(raw), /invalid participants/);
  raw.competitions[0].competitors[0].team.isActive = false;
  raw.competitions[0].status.type.state = 'in';
  assert.throws(() => normalizeBasketballGame(raw), /invalid participants/);
});

test('preseason, finished, in-progress, postponed and outside-window games are not new picks', () => {
  const games = [game('1', { seasonType: 1 }), game('2', { finished: true }), game('3', { inProgress: true }),
    game('4', { postponed: true }), game('5', { status: 'CANCELLED' }),
    game('6', { day: '2026-12-14', date: '2026-12-15T00:30:00Z' }), game('7', { day: '2026-11-29', date: '2026-11-30T00:30:00Z' })];
  assert.equal(build(games).events.length, 0);
  assert.equal(build([game()], [], { ...config, excludeGameIds: ['1'] }).events.length, 0);
  assert.equal(build([game()], [], { ...config, enabled: false }).events.length, 0);
});

test('playoffs stay within the same marquee cap and nonqualifying games are not padding', () => {
  assert.equal(build(weekGames('2026-12-02', '1').map(g => ({ ...g, seasonType: 3 }))).events.length, 2);
  const ordinary = game('1', { home: { id: 'a', name: 'A', abbreviation: 'A' }, away: { id: 'b', name: 'B', abbreviation: 'B' } });
  assert.equal(build([ordinary]).events.length, 0);
});

test('NBA retention strips generated metadata and leaves other sports alone', () => {
  const first = stabilize(build([game()]).events, [], now);
  const others = [{ ...first[0], uid: 'soccer-2@football-watchlist', categories: ['Soccer'] }];
  const retained = retainBasketballEvents([...first, ...others]);
  assert.equal(retained.length, 1);
  for (const key of ['hash', 'created', 'modified', 'sequence']) assert.equal(Object.hasOwn(retained[0], key), false);
  assert.equal(build([], first, { ...config, excludeGameIds: ['1'] }).events.length, 0);
});

test('duplicates are deduplicated only for identical normalized events and rejected in raw snapshots', () => {
  const g = game();
  assert.equal(build([g, structuredClone(g)]).events.length, 1);
  assert.throws(() => build([g, { ...g, date: '2026-12-03T01:00:00Z' }]), /conflicting duplicate/);
  const raw = snapshot();
  raw.boards['2026-12-02'].events.push(sourceGame());
  assert.throws(() => validateBasketballData(raw, config, now), /duplicate game ID/);
});

test('completeness rejects missing days, wrong leagues/seasons/days, advertised empties and truncation', () => {
  const cases = [
    [raw => delete raw.boards['2026-12-01'], /missing.*scoreboard/],
    [raw => raw.boards['2026-12-02'].leagues[0].slug = 'wnba', /wrong-league/],
    [raw => raw.boards['2026-12-02'].leagues[0].season.year = 2026, /wrong-season/],
    [raw => raw.boards['2026-12-03'].events.push(raw.boards['2026-12-02'].events.pop()), /wrong date/],
    [raw => raw.boards['2026-12-01'].leagues[0].calendar.push('2026-12-01T08:00Z'), /advertised/],
    [raw => raw.boards['2026-12-02'].events = Array.from({ length: 100 }, () => sourceGame()), /truncated/],
    [raw => raw.boards['2026-12-02'].eventCount = 2, /truncated/],
    [raw => raw.boards['2026-12-02'].pagination = { pageCount: 2 }, /truncated/],
    [raw => raw.window.end = '2026-12-15', /stale/],
  ];
  for (const [change, error] of cases) { const raw = snapshot(); change(raw); assert.throws(() => validateBasketballData(raw, config, now), error); }
});

test('missing or partial standings produce an explicit fallback warning without discarding good schedules', () => {
  for (const partial of [null, { id: '46', season: { year: 2027 }, children: [] }]) {
    const raw = snapshot(); raw.standings = partial;
    const parsed = validateBasketballData(raw, config, now);
    assert.deepEqual(parsed.standings, {});
    assert.match(parsed.warnings.join(' '), /standings unavailable.*traditional rivalries/i);
    assert.equal(buildBasketballEvents(parsed, config, now).events.length, 1);
  }
});

function mockFetch(raw, intercept = () => {}) {
  return async (url, options) => {
    const u = new URL(url), date = u.searchParams.get('dates');
    const key = date ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : 'standings';
    const replacement = await intercept(key, options);
    return replacement || new Response(JSON.stringify(key === 'standings' ? raw.standings : raw.boards[key]), { status: 200 });
  };
}

test('fetch covers every day with bounded concurrency and a request timeout', async () => {
  const raw = snapshot(); let active = 0, maximum = 0; const seen = [];
  const fetchImpl = mockFetch(raw, async (key, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    seen.push(key); active++; maximum = Math.max(maximum, active);
    await new Promise(resolve => setImmediate(resolve)); active--;
  });
  const result = await fetchBasketballData(config, now, { fetchImpl, sleep: async () => {} });
  assert.equal(seen.length, 15);
  assert.equal(new Set(seen).size, 15);
  assert.ok(maximum <= 6 && maximum > 1);
  assert.equal(result.games.length, 1);
});

test('failed or partial schedule fetches retry three times and stop launching extra jobs after failure', async () => {
  let calls = 0; const sleeps = [], warnings = [];
  await assert.rejects(fetchBasketballData(config, now, {
    fetchImpl: async () => { calls++; return new Response('{}', { status: 503 }); },
    sleep: async ms => sleeps.push(ms), warn: warning => warnings.push(warning),
  }), /failed after 3 attempts/);
  assert.equal(calls, 18, 'Six in-flight requests per attempt; later days never launch');
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(warnings.length, 2);
  let firstDayCalls = 0;
  const raw = snapshot();
  const result = await fetchBasketballData(config, now, {
    fetchImpl: mockFetch(raw, key => {
      if (key === window.start && ++firstDayCalls === 1) return new Response(JSON.stringify({ leagues: [], events: [] }));
    }), sleep: async () => {},
  });
  assert.equal(firstDayCalls, 2);
  assert.equal(result.games.length, 1);
});

test('oversized JSON and misleading content lengths cannot bypass the response limit', async () => {
  for (const response of [
    () => new Response('{}', { headers: { 'content-length': String(5 * 1024 * 1024) } }),
    () => new Response(' '.repeat(4 * 1024 * 1024 + 1)),
  ]) {
    await assert.rejects(fetchBasketballData(config, now, { fetchImpl: async () => response(), sleep: async () => {} }), /exceeds size limit/);
  }
});
