import fs from 'node:fs/promises';
import { etDay, etParts, atEastern, addDays, gameEvent, nflReasons, selectCollege, stabilize, renderCalendar, newYearCfpSlots } from './calendar.mjs';
import { getShows } from './shows.mjs';
import { fetchSeasonSchedule, validateSchedule } from './schedules.mjs';
import { fetchBaseballData, validateBaseballData } from './baseball-source.mjs';
import { buildBaseballEvents, retainBaseballEvents } from './baseball.mjs';
import { hockeySeason, fetchHockeySchedules, validateHockeySchedules, buildHockeyEvents, retainHockeyEvents } from './hockey.mjs';
import { chelseaSeason, fetchChelseaSchedules, validateChelseaSchedules, buildChelseaEvents, retainChelseaEvents } from './chelsea.mjs';
import { fetchSoccerData, validateSoccerData } from './soccer-source.mjs';
import { buildSoccerEvents, retainSoccerEvents } from './soccer.mjs';
import { fetchBasketballData, validateBasketballData, buildBasketballEvents, retainBasketballEvents } from './basketball.mjs';

const offline = process.argv.includes('--offline');
const now = process.env.CALENDAR_NOW || new Date().toISOString();
const year = new Date(now).getUTCFullYear();
const season = new Date(now).getUTCMonth() < 2 ? year - 1 : year;
const config = JSON.parse(await fs.readFile('config.json', 'utf8'));
const previous = await fs.readFile('state.json', 'utf8').then(JSON.parse).catch(e => { if(e.code === 'ENOENT') return {events:[]}; throw e; });
await fs.mkdir('.cache', {recursive:true});
async function schedules(league) {
  if (offline) {
    const data=JSON.parse(await fs.readFile(`.cache/${league}.json`, 'utf8'));
    return validateSchedule(data,league,season,now);
  }
  const {data,games}=await fetchSeasonSchedule(league,season,now);
  await fs.writeFile(`.cache/${league}.json`,JSON.stringify(data));
  return games;
}
const [nfl,college] = await Promise.all([schedules('nfl'),schedules('college-football')]);
const shows = await getShows(college, now, {offline});
// A source outage or a rolling announcement page must not erase a confirmed stop.
shows.events = shows.events.map(e => {
  const old = previous.events.find(p=>p.uid===e.uid && p.status==='CONFIRMED');
  if(e.status==='TENTATIVE' && old) {
    const {hash,created,modified,sequence,...retained}=old;
    if(retained.gameId) shows.featuredIds.push(retained.gameId);
    return retained;
  }
  return e;
});
for(const old of previous.events.filter(e=>e.categories.includes('Pregame') && e.status==='CONFIRMED' && e.start.startsWith(String(season)))) {
  if(!shows.events.some(e=>e.uid===old.uid)) {
    const {hash,created,modified,sequence,...retained}=old;
    shows.events.push(retained);
    if(retained.gameId) shows.featuredIds.push(retained.gameId);
  }
}
const picks = selectCollege(college, config, shows.featuredIds, now, previous.events);
const cfpSlots=season===2026 ? newYearCfpSlots(college,previous.events) : [];
const generated=[];
for(const g of nfl) { const reasons=nflReasons(g); if(reasons.length && !config.excludeGameIds.includes(g.id)) generated.push(gameEvent(g,reasons)); }
for(const g of college) {
  const reasons=picks.get(g.id); if(!reasons) continue;
  // The Jan 1 bowl-to-time assignments are still TBA. Timed CFP slot events below replace these placeholders.
  if((g.season===2026 && g.day==='2027-01-01' && /playoff quarterfinal/i.test(g.notes)) || cfpSlots.some(s=>s.assigned?.id===g.id)) continue;
  const event=gameEvent(g,reasons);
  const selectionReason=reasons.find(r=>r.startsWith('National pick:') || r==='Retained national watchlist selection.');
  if(selectionReason) {event.categories.push('National pick'); event.selectionReason=selectionReason;}
  for(const team of g.teams.filter(t=>config.favoriteCollegeTeamIds.includes(t.id))) event.categories.push(team.short);
  generated.push(event);
}
if(season===2026) {
  for(const {uid,slot,start,assigned} of cfpSlots) {
    const event=assigned ? gameEvent(assigned,['College Football Playoff quarterfinal.']) : {
      title:`CFP quarterfinal ${slot} - bowl and teams TBA`,start,end:new Date(Date.parse(start)+3.5*3600000).toISOString(),allDay:false,
      description:'Confirmed CFP quarterfinal broadcast window. Cotton, Peach and Rose Bowl assignments will be announced December 6. This event updates with the bowl and teams when ESPN confirms the assignment. Finish is approximate.',
      location:'Venue to be announced',url:'https://collegefootballplayoff.com/news/2026/6/1/26-27-broadcast-sked',status:'CONFIRMED',categories:['College','Playoffs']};
    generated.push({...event,uid});
  }
}
// RedZone follows each actual regular-season Sunday and uses Eastern time across DST changes.
const sundays=[...new Set(nfl.filter(g=>g.seasonType===2 && etParts(g.date).weekday==='Sun').map(g=>g.day))];
for(const day of sundays) generated.push({uid:`redzone-${day}@football-watchlist`,title:'NFL RedZone',start:atEastern(day,13),end:atEastern(day,20),allDay:false,
  description:'Sunday afternoon NFL whip-around coverage. Seven-hour viewing block, 1-8 p.m. US Eastern; the actual finish depends on the late games. International and Sunday night games appear separately.',
  location:'NFL RedZone',url:'https://support.nfl.com/hc/en-us/articles/35869733293844-What-is-NFL-RedZone',status:'CONFIRMED',categories:['NFL','RedZone']});
generated.push(...shows.events);
const warnings = [...shows.warnings];
let baseballStatus;
if (config.baseball?.enabled) {
  try {
    let data;
    if (offline) {
      const cached = JSON.parse(await fs.readFile('.cache/baseball.json','utf8'));
      data = validateBaseballData(cached,year,now,{alwaysIncludeTeamIds:config.baseball.alwaysIncludeTeamIds});
    } else {
      data = await fetchBaseballData(year,now,{alwaysIncludeTeamIds:config.baseball.alwaysIncludeTeamIds});
      await fs.writeFile('.cache/baseball.json',JSON.stringify({season:year,...data}));
    }
    const baseball = buildBaseballEvents(data,config.baseball,now,previous.events);
    generated.push(...baseball.events);
    warnings.push(...(data.warnings || []),...baseball.warnings);
    baseballStatus = {checkedOn:etDay(now),season:year,scheduleGames:data.games.length,
      followedRegularSeasons:data.followedRegularSeasons,
      events:baseball.events.filter(e=>e.status !== 'CANCELLED').length,
      playoffEvents:baseball.events.filter(e=>e.categories.includes('Playoffs') && e.status !== 'CANCELLED').length};
  } catch (error) {
    const retained = retainBaseballEvents(previous.events);
    // On the initial setup there is no last good MLB feed to fall back to.
    if (!retained.length) throw error;
    generated.push(...retained);
    baseballStatus = previous.baseball || {checkedOn:null};
    warnings.push(`MLB refresh failed; retaining its last good events. ${error.message}`);
  }
}
let hockeyStatus;
if (config.hockey?.enabled) {
  try {
    const nhlSeason = hockeySeason(now);
    const data = offline
      ? validateHockeySchedules(JSON.parse(await fs.readFile('.cache/hockey.json','utf8')).schedules,config.hockey.teamAbbreviations,nhlSeason,now)
      : await fetchHockeySchedules(config.hockey.teamAbbreviations,nhlSeason,now);
    if(!offline) await fs.writeFile('.cache/hockey.json',JSON.stringify(data));
    const hockey = buildHockeyEvents(data,config.hockey,now,previous.events);
    generated.push(...hockey.events);
    warnings.push(...hockey.warnings);
    hockeyStatus = {checkedOn:etDay(now),season:data.season,teams:data.counts,
      events:hockey.events.filter(e=>e.status !== 'CANCELLED').length};
  } catch (error) {
    const retained = retainHockeyEvents(previous.events);
    if (!retained.length) throw error;
    generated.push(...retained);
    hockeyStatus = previous.hockey || {checkedOn:null};
    warnings.push(`NHL refresh failed; retaining its last good events. ${error.message}`);
  }
}
let chelseaStatus;
if (config.chelsea?.enabled) {
  try {
    const clubSeason = chelseaSeason(now);
    const data = offline
      ? validateChelseaSchedules(JSON.parse(await fs.readFile('.cache/chelsea.json','utf8')).schedules,clubSeason,now)
      : await fetchChelseaSchedules(clubSeason,now);
    if(!offline) await fs.writeFile('.cache/chelsea.json',JSON.stringify(data));
    const chelsea = buildChelseaEvents(data,config.chelsea,now,previous.events);
    generated.push(...chelsea.events);
    warnings.push(...chelsea.warnings);
    chelseaStatus = {checkedOn:etDay(now),season:data.season,competitions:data.counts.byCompetition,
      events:chelsea.events.filter(e=>e.status !== 'CANCELLED').length};
  } catch (error) {
    const retained = retainChelseaEvents(previous.events);
    if (!retained.length) throw error;
    generated.push(...retained);
    chelseaStatus = previous.chelsea || {checkedOn:null};
    warnings.push(`Chelsea refresh failed; retaining its last good events. ${error.message}`);
  }
}
let soccerStatus;
if (config.soccer?.enabled) {
  try {
    const data = offline
      ? validateSoccerData(JSON.parse(await fs.readFile('.cache/soccer.json','utf8')).raw,config.soccer,now)
      : await fetchSoccerData(config.soccer,now);
    if(!offline) await fs.writeFile('.cache/soccer.json',JSON.stringify(data));
    const soccer = buildSoccerEvents(data,config.soccer,now,previous.events);
    generated.push(...soccer.events);
    warnings.push(...(data.warnings || []),...soccer.warnings);
    soccerStatus = {checkedOn:etDay(now),season:data.season,window:data.window,sourceCounts:data.counts,
      events:soccer.events.filter(e=>e.status !== 'CANCELLED').length};
  } catch (error) {
    const retained = retainSoccerEvents(previous.events);
    if (!retained.length) throw error;
    generated.push(...retained);
    soccerStatus = previous.soccer || {checkedOn:null};
    warnings.push(`European soccer refresh failed; retaining its last good events. ${error.message}`);
  }
}
let basketballStatus;
if (config.basketball?.enabled) {
  try {
    const data = offline
      ? validateBasketballData(JSON.parse(await fs.readFile('.cache/basketball.json','utf8')).raw,config.basketball,now)
      : await fetchBasketballData(config.basketball,now);
    if(!offline) await fs.writeFile('.cache/basketball.json',JSON.stringify(data));
    const basketball = buildBasketballEvents(data,config.basketball,now,previous.events);
    generated.push(...basketball.events);
    warnings.push(...(data.warnings || []),...basketball.warnings);
    basketballStatus = {checkedOn:etDay(now),window:data.window,sourceCounts:data.counts};
  } catch (error) {
    const retained = retainBasketballEvents(previous.events);
    if (!retained.length) throw error;
    generated.push(...retained);
    basketballStatus = previous.basketball || {checkedOn:null};
    warnings.push(`NBA refresh failed; retaining its last good events. ${error.message}`);
  }
}
const floor=addDays(etDay(now),-60);
// Preserve the historical watchlist. A rankings change must not rewrite a game already played.
const merged=new Map(generated.map(e=>[e.uid,e]));
for(const old of previous.events) {
  // Independently managed sports handle their own history, including cancellations.
  if(old.categories.includes('MLB') || old.categories.includes('NHL') || old.categories.includes('Soccer') || old.categories.includes('NBA')) continue;
  const day=old.start.slice(0,10);
  if(day>=floor && Date.parse(old.allDay ? `${old.start}T23:59:59Z` : old.start)<Date.parse(now) && !merged.has(old.uid)) {
    const {hash,created,modified,sequence,...event}=old; merged.set(old.uid,event);
  }
}
const events=stabilize([...merged.values()].filter(e=>e.start.slice(0,10)>=floor).sort((a,b)=>a.start.localeCompare(b.start)||a.uid.localeCompare(b.uid)),previous.events,now);
if(new Set(events.map(e=>e.uid)).size!==events.length) throw new Error('Duplicate calendar IDs');
const ics=renderCalendar(events,config.name);
// Report what is actually in the feed after applying the history window.
const active = category => events.filter(e=>e.status !== 'CANCELLED' && e.categories.includes(category));
if (baseballStatus) {
  const baseballEvents = active('MLB');
  baseballStatus = {...baseballStatus,events:baseballEvents.length,
    playoffEvents:baseballEvents.filter(e=>e.categories.includes('Playoffs')).length};
}
if (hockeyStatus) hockeyStatus = {...hockeyStatus,events:active('NHL').length};
if (chelseaStatus) chelseaStatus = {...chelseaStatus,events:active('Chelsea').length};
if (soccerStatus) soccerStatus = {...soccerStatus,events:active('Soccer').filter(e=>e.uid.startsWith('soccer-')).length};
if (basketballStatus) basketballStatus = {...basketballStatus,events:active('NBA').length};
const status={checkedOn:etDay(now),season,events:events.length,nflGames:nfl.length,collegeGames:college.length,
  ...(baseballStatus ? {baseball:baseballStatus} : {}),...(hockeyStatus ? {hockey:hockeyStatus} : {}),
  ...(chelseaStatus ? {chelsea:chelseaStatus} : {}),...(soccerStatus ? {soccer:soccerStatus} : {}),
  ...(basketballStatus ? {basketball:basketballStatus} : {}),warnings};
// All fetches, selection and validation finish before either output is replaced.
await fs.writeFile('football.ics.tmp',ics);
await fs.writeFile('state.json.tmp',JSON.stringify({...status,events},null,2)+'\n');
await fs.rename('football.ics.tmp','football.ics');
await fs.rename('state.json.tmp','state.json');
await fs.writeFile('status.json',JSON.stringify(status,null,2)+'\n');
console.log(JSON.stringify(status,null,2));
console.log('Next 10 days:');
for(const e of events.filter(e=>e.start>=etDay(now) && e.start<addDays(etDay(now),10))) console.log(`${e.start} | ${e.title}`);
