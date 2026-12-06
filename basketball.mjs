import { addDays, etDay } from './calendar.mjs';

const BOARD = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
const TABLE = 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings';
const LIMIT = 100;
const MAX_BYTES = 4 * 1024 * 1024;
const fail = message => { throw new Error(`NBA: ${message}`); };
const positiveId = value => /^\d+$/.test(String(value)) && Number(value) > 0;
const validInstant = value => typeof value === 'string' && /T.+(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const bare = ({ hash, created, modified, sequence, ...event }) => event;
const isBasketball = event => event.uid?.startsWith('nba-') && event.categories?.includes('NBA');
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

export const basketballUid = id => `nba-${id}@football-watchlist`;
export const retainBasketballEvents = previous => previous.filter(isBasketball).map(bare);
export const basketballWeek = day => addDays(day, -((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7));
export function basketballWindow(now = new Date(), days = 14) {
  if (!Number.isFinite(+new Date(now))) fail('invalid current date');
  if (!Number.isInteger(days) || days < 7 || days > 28 || days % 7) fail('selection horizon must be 7, 14, 21 or 28 days');
  const start = basketballWeek(etDay(now));
  return { start, end: addDays(start, days) };
}

function settings(config, now) {
  const window = basketballWindow(now, config.selectionHorizonDays ?? 14);
  const today = etDay(now);
  const season = Number(today.slice(0, 4)) + (Number(today.slice(5, 7)) >= 9 ? 1 : 0);
  if (!Number.isInteger(config.gamesPerWeek ?? 2) || (config.gamesPerWeek ?? 2) < 0 || (config.gamesPerWeek ?? 2) > 7 ||
      !Array.isArray(config.excludeGameIds || []) || (config.excludeGameIds || []).some(id => !positiveId(id))) fail('invalid selection settings');
  return { window, season };
}

export function normalizeBasketballGame(raw, requestDay) {
  const competition = raw?.competitions?.[0];
  if (!positiveId(raw?.id) || !competition || raw.competitions.length !== 1 || !Number.isInteger(raw.season?.year) ||
      ![1, 2, 3, 4, 5].includes(raw.season?.type) || raw.uid && !raw.uid.startsWith('s:40~l:46~')) fail('invalid game identity, league or season');
  const state = competition.status?.type || raw.status?.type;
  if (!state?.name || !['pre', 'in', 'post'].includes(state.state)) fail(`missing game status for ${raw.id}`);
  const cancelled = /cancel/i.test(state.name);
  const postponed = /postpon|suspend|abandon/i.test(state.name);
  const finished = !cancelled && !postponed && (state.completed === true || state.state === 'post');
  const inProgress = !cancelled && !postponed && state.state === 'in';
  const timeKnown = competition.timeValid === true && raw.timeValid !== false && !competition.status?.isTBDFlex &&
    !/TBD|TBA/i.test(state.name) && !postponed;
  if (timeKnown && !validInstant(raw.date) || !validInstant(raw.date) && !requestDay) fail(`invalid start date for ${raw.id}`);
  if (competition.date && raw.date && (Date.parse(competition.date) !== Date.parse(raw.date))) fail(`conflicting event/competition date for ${raw.id}`);
  const participants = competition.competitors || [];
  // ESPN uses explicit inactive negative-ID teams for unassigned NBA Cup slots.
  const placeholder = p => state.state === 'pre' && /^-[12]$/.test(String(p.team?.id)) && p.team?.isActive === false &&
    p.team?.displayName === 'TBD' && p.team?.abbreviation === 'TBD';
  if (participants.length !== 2 || participants.some(p => (!positiveId(p.team?.id) && !placeholder(p)) || !p.team?.displayName || !['home', 'away'].includes(p.homeAway))) fail(`invalid participants for ${raw.id}`);
  const team = side => {
    const p = participants.find(p => p.homeAway === side);
    if (!p) fail(`missing ${side} team for ${raw.id}`);
    return { id: String(p.team.id), name: p.team.displayName, abbreviation: p.team.abbreviation || '' };
  };
  const home = team('home'), away = team('away');
  if (home.id === away.id) fail(`same team on both sides for ${raw.id}`);
  return {
    id: String(raw.id), season: raw.season.year, seasonType: raw.season.type,
    date: validInstant(raw.date) ? new Date(raw.date).toISOString() : null,
    // Scoreboard requests use the US Eastern slate date, not the UTC date.
    day: timeKnown ? etDay(raw.date) : requestDay || etDay(raw.date), timeKnown,
    home, away, participantsKnown: !participants.some(placeholder), venue: competition.venue?.fullName || '',
    url: `https://www.espn.com/nba/game/_/gameId/${raw.id}`,
    status: cancelled ? 'CANCELLED' : !timeKnown || postponed ? 'TENTATIVE' : 'CONFIRMED',
    postponed, finished, inProgress,
  };
}

function validateBoard(payload, season, day) {
  const meta = payload?.leagues?.find(league => league.slug === 'nba');
  if (!meta || String(meta.id) !== '46' || meta.season?.year !== season || !Array.isArray(payload.events)) fail(`${day}: missing, wrong-league or wrong-season scoreboard`);
  if (payload.events.length >= LIMIT || [payload.total, payload.count, payload.eventCount].some(count => Number.isFinite(count) && count > payload.events.length) ||
      payload.pageCount > 1 || payload.pagination?.pageCount > 1) fail(`${day}: truncated scoreboard`);
  const advertised = meta.calendarType === 'day' && meta.calendar?.some(date => typeof date === 'string' && date.slice(0, 10) === day);
  if (advertised && !payload.events.length) fail(`${day}: advertised game day returned no games`);
  const ids = new Set();
  return payload.events.map(raw => {
    const game = normalizeBasketballGame(raw, day);
    if (game.season !== season || game.day !== day) fail(`${day}: wrong date or season in scoreboard`);
    if (ids.has(game.id)) fail(`${day}: duplicate game ID ${game.id}`);
    ids.add(game.id);
    return game;
  });
}

function parseStandings(payload, season) {
  // The standings root ID is a grouping ID (7), not the league ID (46).
  if (!/^s:40~l:46~g:\d+$/.test(payload?.uid || '') || payload.season?.year !== season) fail('wrong or missing standings league/season');
  const conferences = payload.children?.filter(child => child.isConference);
  if (conferences?.length !== 2 || new Set(conferences.map(c => c.id)).size !== 2) fail('incomplete conference standings');
  const table = {};
  for (const conference of conferences) {
    if (conference.standings?.entries?.length !== 15 || !conference.name) fail('incomplete conference standings');
    const rows = conference.standings.entries.map(entry => {
      const id = String(entry.team?.id);
      const stats = Object.fromEntries((entry.stats || []).map(stat => [stat.name, stat.value]));
      if (!positiveId(id) || !Number.isInteger(stats.wins) || !Number.isInteger(stats.losses) || stats.wins < 0 || stats.losses < 0) fail('malformed standings record');
      const played = stats.wins + stats.losses;
      return { id, conference: conference.name, wins: stats.wins, losses: stats.losses, played, winPercent: played ? stats.wins / played : 0 };
    });
    // Rank actual records rather than ESPN's ambiguously labeled projected playoff seed.
    // Equal winning percentages share a rank; this does not claim official tiebreak order.
    for (const row of rows) {
      if (table[row.id]) fail('duplicate team in standings');
      table[row.id] = { ...row, rank: 1 + rows.filter(other => other.winPercent > row.winPercent).length };
    }
  }
  return table;
}

export function validateBasketballData(raw, config, now = new Date()) {
  const { season, window } = settings(config, now);
  if (raw?.season !== season || raw.window?.start !== window.start || raw.window?.end !== window.end) fail('cached season/window is stale or missing');
  const games = new Map(), byDay = {}, warnings = [...(raw.warnings || [])];
  for (let day = window.start; day < window.end; day = addDays(day, 1)) {
    const daily = validateBoard(raw.boards?.[day], season, day);
    byDay[day] = daily.length;
    for (const game of daily) {
      if (games.has(game.id)) fail(`duplicate game ID across days: ${game.id}`);
      games.set(game.id, game);
    }
  }
  let standings = {};
  try { standings = parseStandings(raw.standings, season); }
  catch (error) { warnings.push(`NBA standings unavailable; selections use traditional rivalries and high-profile pairings. ${error.message}`); }
  return { raw, season, games: [...games.values()].sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id)),
    standings, window, counts: { games: games.size, days: Object.keys(byDay).length, byDay,
      unassignedGames: [...games.values()].filter(game => !game.participantsKnown).length, standingsTeams: Object.keys(standings).length },
    warnings: [...new Set(warnings)] };
}

async function readJson(response) {
  if (Number(response.headers?.get('content-length')) > MAX_BYTES) fail('source response exceeds size limit');
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text) > MAX_BYTES) fail('source response exceeds size limit');
    return JSON.parse(text);
  }
  const chunks = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); fail('source response exceeds size limit'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function pool(jobs) {
  let cursor = 0, failure;
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, async () => {
    while (!failure && cursor < jobs.length) {
      try { await jobs[cursor++](); } catch (error) { failure ||= error; }
    }
  }));
  if (failure) throw failure;
}

export async function fetchBasketballData(config, now = new Date(), { fetchImpl = fetch, sleep = sleepDefault, warn } = {}) {
  const { season, window } = settings(config, now);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = { season, window, boards: {}, standings: null, warnings: [] };
      const json = async url => {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'SportsCalendar/1.0' } });
        if (!response.ok) fail(`source returned HTTP ${response.status}`);
        return readJson(response);
      };
      const jobs = [];
      for (let day = window.start; day < window.end; day = addDays(day, 1)) {
        const requestDay = day;
        jobs.push(async () => {
          // ESPN rejects NBA date ranges. Request and validate every day, including rest days.
          const payload = await json(`${BOARD}?dates=${requestDay.replace(/-/g, '')}&limit=${LIMIT}`);
          validateBoard(payload, season, requestDay);
          raw.boards[requestDay] = payload;
        });
      }
      jobs.push(async () => {
        try { raw.standings = await json(`${TABLE}?season=${season}`); }
        catch (error) { raw.warnings.push(`NBA standings fetch failed: ${error.message}`); }
      });
      await pool(jobs);
      return validateBasketballData(raw, config, now);
    } catch (error) {
      if (attempt === 2) throw new Error(`NBA schedules failed after 3 attempts: ${error.message}`, { cause: error });
      warn?.(`NBA source retry ${attempt + 1}/2: ${error.message}`);
      await sleep(1000 * (attempt + 1));
    }
  }
}

const rivalries = [
  ['BOS', 'LAL', 'Celtics-Lakers rivalry'], ['BOS', 'PHI', 'Celtics-76ers rivalry'],
  ['NY', 'IND', 'Knicks-Pacers rivalry'], ['LAL', 'LAC', 'Los Angeles matchup'],
  ['DAL', 'SA', 'Texas rivalry'], ['GS', 'CLE', 'Warriors-Cavaliers Finals-era pairing'],
];
const prominent = new Set(['BOS', 'LAL', 'GS', 'NY', 'PHI', 'CHI']);

export function rateBasketballGame(game, standings = {}) {
  const teams = [game.home, game.away], abbreviations = teams.map(team => team.abbreviation);
  const rivalry = rivalries.find(([a, b]) => abbreviations.includes(a) && abbreviations.includes(b));
  const rows = teams.map(team => standings[team.id]);
  const reasons = []; let score = 0;
  if (rows.every(row => Number.isInteger(row?.rank) && row.rank > 0 && row.played > 0)) {
    const ranks = rows.map(row => row.rank);
    if (ranks.every(rank => rank <= 4)) score += 110 + 8 - ranks[0] - ranks[1];
    else if (ranks.every(rank => rank <= 6)) score += 80 + 12 - ranks[0] - ranks[1];
    else if (Math.min(...ranks) <= 3 && Math.max(...ranks) <= 8) score += 60 + 11 - ranks[0] - ranks[1];
    if (score) reasons.push(`Top conference-record matchup: ${teams.map((team, i) => `${team.name} ${rows[i].wins}-${rows[i].losses} (#${rows[i].rank}, ${rows[i].conference})`).join('; ')}.`);
  }
  if (rivalry) { score += 90; reasons.push(`Marquee pairing: ${rivalry[2]}.`); }
  else if (abbreviations.every(abbreviation => prominent.has(abbreviation))) { score += 50; reasons.push('High-profile NBA pairing.'); }
  return { score, reasons };
}

export function basketballEvent(game, selection = {}, now = new Date()) {
  const timed = game.timeKnown && !game.postponed && validInstant(game.date);
  const cancelled = game.status === 'CANCELLED';
  const reasons = selection.reasons || [];
  const selectedOn = selection.selectedOn || etDay(now);
  let title = `NBA: ${game.away.name} at ${game.home.name}`;
  if (game.postponed) title += ' [postponed / time TBA]';
  else if (!timed) title += ' [time TBA]';
  if (cancelled) title = `Cancelled: ${title}`;
  return {
    uid: basketballUid(game.id), gameId: String(game.id), nbaSeason: game.season,
    nbaSelectionWeek: selection.week || basketballWeek(game.day), nbaSelectionReasons: reasons, nbaSelectedOn: selectedOn,
    title, start: timed ? new Date(game.date).toISOString() : game.day,
    end: timed ? new Date(Date.parse(game.date) + 2.5 * 3600000).toISOString() : addDays(game.day, 1),
    allDay: !timed, status: cancelled ? 'CANCELLED' : timed ? 'CONFIRMED' : 'TENTATIVE',
    description: [reasons.join('\n'),
      `Selected ${selectedOn}. Picks are kept once added. Conference record ranks use winning percentage at selection, with ties sharing a rank; they do not apply official playoff tiebreakers.`,
      'Marquee selections use Monday-Sunday NBA weeks (US Eastern).',
      game.postponed ? 'The original tipoff is no longer a viewing appointment. This transparent marker will update when a revised schedule is listed.' :
        timed ? 'Tipoff shown in your calendar’s local time. Viewing window: 2.5 hours; finish is approximate and overtime can run longer.' :
          'Tipoff is unconfirmed. This transparent all-day marker uses the NBA slate date and will update when a time is listed.',
      `Schedule: ${game.url}`].join('\n\n'),
    location: game.venue || '', url: game.url, categories: ['NBA', 'Basketball', 'Marquee'],
  };
}

export function buildBasketballEvents(data, config, now = new Date(), previous = []) {
  if (config.enabled === false) return { events: [], warnings: [] };
  const { window } = settings(config, now);
  const today = etDay(now), excluded = new Set((config.excludeGameIds || []).map(String));
  const games = new Map(), events = new Map(), warnings = [];
  for (const game of data.games) {
    const id = String(game.id);
    if (games.has(id) && JSON.stringify(games.get(id)) !== JSON.stringify(game)) fail(`conflicting duplicate game ID ${id}`);
    games.set(id, game);
  }
  for (const old of previous.filter(isBasketball)) {
    if (excluded.has(String(old.gameId))) continue;
    const game = games.get(String(old.gameId));
    if (game?.participantsKnown === false) {
      events.set(old.uid, bare(old));
      warnings.push(`NBA: game ${old.gameId} has unassigned participants in the latest source; retained its previous entry awaiting confirmation.`);
    } else if (game) events.set(old.uid, basketballEvent(game, { week: old.nbaSelectionWeek, reasons: old.nbaSelectionReasons, selectedOn: old.nbaSelectedOn }, now));
    else {
      events.set(old.uid, bare(old));
      if (old.start.slice(0, 10) >= today && old.status !== 'CANCELLED') warnings.push(`NBA: game ${old.gameId} is missing from the latest source; retained its previous entry awaiting confirmation.`);
    }
  }
  const counts = new Map();
  const count = event => {
    if (event.status !== 'CANCELLED') counts.set(event.nbaSelectionWeek, (counts.get(event.nbaSelectionWeek) || 0) + 1);
  };
  for (const event of events.values()) count(event);
  const candidates = [...games.values()].filter(game => !excluded.has(String(game.id)) && !events.has(basketballUid(game.id)) &&
    game.participantsKnown !== false && [2, 3].includes(game.seasonType) && !game.finished && !game.inProgress && !game.postponed && game.status !== 'CANCELLED' &&
    game.day >= today && game.day >= window.start && game.day < window.end &&
    (!game.timeKnown || Date.parse(game.date) >= Date.parse(now)))
    .map(game => ({ game, ...rateBasketballGame(game, data.standings) }))
    .filter(candidate => candidate.score >= 50)
    .sort((a, b) => b.score - a.score || a.game.day.localeCompare(b.game.day) || String(a.game.id).localeCompare(String(b.game.id)));
  for (const { game, reasons } of candidates) {
    const week = basketballWeek(game.day);
    if ((counts.get(week) || 0) >= (config.gamesPerWeek ?? 2)) continue;
    const event = basketballEvent(game, { reasons, selectedOn: today }, now);
    events.set(event.uid, event); count(event);
  }
  return { events: [...events.values()].sort((a, b) => a.start.localeCompare(b.start) || a.uid.localeCompare(b.uid)), warnings };
}
