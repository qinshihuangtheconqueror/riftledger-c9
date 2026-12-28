import { ROLES } from '../domain/constants.js';
import type { ConfidenceTier, FearlessSeriesState, HeatmapPoint, MacroProfile, PrepSheetBullet, RateMetric, RecommendResponse, Series, TeamId } from '../domain/types.js';
import { buildFearlessState } from './fearlessEngine.js';

const unit = (value: number): number => Math.max(0,Math.min(1,value));
export function wilsonInterval90(successes: number, total: number): { readonly low: number; readonly high: number } | null {
  if (total <= 0) return null;
  const z = 1.64485;
  const p = unit(successes/total);
  const denominator = 1+z*z/total;
  const center = (p+z*z/(2*total))/denominator;
  const margin = z*Math.sqrt(p*(1-p)/total+z*z/(4*total*total))/denominator;
  return {low:unit(center-margin),high:unit(center+margin)};
}
export function classifyConfidence(sampleGames: number): ConfidenceTier {
  return sampleGames < 3 ? 'INSUFFICIENT' : sampleGames < 5 ? 'THIN' : sampleGames < 10 ? 'LOW' : 'SOLID';
}
export type MacroOptions = { readonly patchFilter?: string };
function rate(samples: readonly {readonly gameId: string; readonly success: boolean}[]): RateMetric {
  const count = samples.filter(s => s.success).length;
  const ci = wilsonInterval90(count,samples.length);
  const sourceGameIds = [...new Set(samples.map(s => s.gameId))];
  return {rate:samples.length ? count/samples.length : null,count,total:samples.length,ciLow:ci?.low ?? null,ciHigh:ci?.high ?? null,confidence:classifyConfidence(sourceGameIds.length),sourceGameIds};
}
function quantile(values: readonly number[], percentile: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b) => a-b);
  const index = (sorted.length-1)*percentile;
  const lower = sorted[Math.floor(index)];
  const upper = sorted[Math.ceil(index)];
  return lower === undefined || upper === undefined ? null : lower+(upper-lower)*(index-Math.floor(index));
}
function iqr(values: readonly number[]): number | null {
  const lower=quantile(values,.25),upper=quantile(values,.75);
  return lower === null || upper === null ? null : upper-lower;
}
function finite(values: readonly (number | undefined)[]): number[] {
  return values.filter((value): value is number => value !== undefined && Number.isFinite(value));
}
const eventOrder = (a: {readonly atMs:number; readonly id:string}, b: {readonly atMs:number; readonly id:string}): number => a.atMs-b.atMs || a.id.localeCompare(b.id,'en');

export function buildMacroProfile(seriesList: readonly Series[], teamId: TeamId, options: MacroOptions = {}): MacroProfile {
  const matchingSeries = seriesList.filter(s => s.teamIds.includes(teamId) && (options.patchFilter === undefined || s.patch === options.patchFilter));
  // Repeated series imports must not multiply observations.
  const games = [...new Map(matchingSeries.flatMap(s => s.games.filter(g => g.status === 'FINISHED' && (g.blueTeamId === teamId || g.redTeamId === teamId))).map(g => [g.id,g])).values()].sort((a,b) => a.id.localeCompare(b.id,'en'));
  const teamName = matchingSeries.flatMap(s => s.teams).find(t => t.id === teamId)?.name ?? teamId;
  const firstObjectives = games.flatMap(game => {
    const event = [...game.objectives].filter(e => e.teamId !== null).sort(eventOrder)[0];
    return event ? [{gameId:game.id,event}] : [];
  });
  const botStarts = games.flatMap(game => {
    const start = [...(game.jungleEvents ?? [])].filter(e => e.teamId === teamId && e.kind === 'START_SIDE' && e.startSide !== undefined).sort(eventOrder)[0];
    return start ? [{gameId:game.id,success:start.startSide === 'BOT_SIDE'}] : [];
  });
  const firstGanks = games.flatMap(game => {
    const event = [...(game.jungleEvents ?? [])].filter(e => e.teamId === teamId && e.kind === 'FIRST_GANK').sort(eventOrder)[0];
    return event && event.lane !== 'RIVER' ? [{gameId:game.id,lane:event.lane}] : [];
  });
  const firstRace = games.flatMap(game => {
    const event = [...game.objectives].filter(e => e.teamId === teamId && (e.kind === 'VOIDGRUBS' || e.kind === 'DRAGON')).sort(eventOrder)[0];
    return event ? [{gameId:game.id,kind:event.kind}] : [];
  });
  const grubsFirst = firstRace.filter(e => e.kind === 'VOIDGRUBS').length;
  const drakeFirst = firstRace.filter(e => e.kind === 'DRAGON').length;
  const heraldLaneDist = {TOP:0,MID:0,BOT:0};
  const vision: number[] = [];
  const visionGames = new Set<string>();
  const heatmapPoints: HeatmapPoint[] = [];
  const objectiveEvents = games.flatMap(g => g.objectives);
  const share = (kind: 'DRAGON'|'BARON'): number | null => {
    const events = objectiveEvents.filter(e => e.kind === kind && e.teamId !== null);
    return events.length ? events.filter(e => e.teamId === teamId).length/events.length : null;
  };
  const point = (x:number,y:number,atMs:number,kind:HeatmapPoint['kind'],label:string,gameId:string): void => {
    if (Number.isFinite(x) && Number.isFinite(y)) heatmapPoints.push({x:100*unit(x/100),y:100*unit(y/100),atMs,kind,label,gameId});
  };
  for (const game of games) {
    for (const event of [...game.objectives].sort(eventOrder)) if (event.teamId === teamId) {
      if (event.kind === 'HERALD' && event.lane && event.lane !== 'RIVER') heraldLaneDist[event.lane]++;
      if (event.x !== undefined && event.y !== undefined) point(event.x,event.y,event.atMs,'OBJECTIVE',event.kind,game.id);
    }
    for (const event of [...(game.jungleEvents ?? [])].sort(eventOrder)) if (event.teamId === teamId) {
      if (event.kind === 'WARD_PRE_OBJ' && event.leadTimeSec !== undefined && Number.isFinite(event.leadTimeSec)) {vision.push(event.leadTimeSec);visionGames.add(game.id);}
      if (event.kind !== 'START_SIDE') point(event.x,event.y,event.atMs,event.kind,event.targetObjective ?? event.lane,game.id);
    }
  }
  const roleGold = ROLES.map(role => {
    const observations = games.flatMap(game => {
      const stat = game.playerStats?.find(s => s.teamId === teamId && s.role === role);
      return stat && (stat.goldDiffAt10 !== undefined || stat.goldDiffAt15 !== undefined) ? [{gameId:game.id,stat}] : [];
    });
    const ten = finite(observations.map(o => o.stat.goldDiffAt10));
    const fifteen = finite(observations.map(o => o.stat.goldDiffAt15));
    return {role,sampleGames:observations.length,medianGoldDiff10:quantile(ten,.5),iqrGoldDiff10:iqr(ten),medianGoldDiff15:quantile(fifteen,.5),iqrGoldDiff15:iqr(fifteen),confidence:classifyConfidence(observations.length)};
  });
  const draftGames = games.filter(g => g.draft.some(a => a.teamId === teamId && a.kind === 'PICK'));
  const topPicks = ROLES.map(role => {
    const counts = new Map<string,number>();
    for (const game of draftGames) {
      const stats = game.playerStats?.filter(s => s.teamId === teamId && s.role === role) ?? [];
      for (const stat of stats) if (game.draft.some(a => a.kind === 'PICK' && a.teamId === teamId && a.championId === stat.championId)) counts.set(stat.championId,(counts.get(stat.championId) ?? 0)+1);
    }
    const top = [...counts].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0],'en'))[0];
    return top ? `${role}: ${top[0]} (${top[1]})` : null;
  }).filter((value): value is string => value !== null);
  // Without observed player roles, report raw picks instead of inventing lanes.
  const pickCounts = new Map<string,number>();
  draftGames.forEach(g => g.draft.filter(a => a.kind === 'PICK' && a.teamId === teamId).forEach(a => pickCounts.set(a.championId,(pickCounts.get(a.championId) ?? 0)+1)));
  const draftDetail = topPicks.length ? topPicks.join('; ') : [...pickCounts].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0],'en')).slice(0,5).map(([id,n]) => `${id} (${n})`).join(', ');
  const earlyIds = games.filter(g => botStarts.some(s => s.gameId === g.id) || firstGanks.some(s => s.gameId === g.id)).map(g => g.id);
  const firstObjectiveRate = rate(firstObjectives.map(o => ({gameId:o.gameId,success:o.event.teamId === teamId})));
  const botStartRate = rate(botStarts);
  const prepSheet: PrepSheetBullet[] = [
    {category:'DRAFT',headline:'Observed champion priorities',detail:draftDetail || 'No observed draft picks; role priorities are unknown.',actionCallout:draftGames.length >= 5 ? 'Review repeated picks before allocating bans.' : 'Collect more draft samples before committing a target ban.',confidence:classifyConfidence(draftGames.length),sampleGames:draftGames.length,sourceGameIds:draftGames.map(g => g.id)},
    {category:'EARLY_MACRO',headline:'Jungle opening and first pressure',detail:`Bot-side starts: ${botStartRate.count}/${botStartRate.total}; first ganks TOP/MID/BOT: ${['TOP','MID','BOT'].map(lane => firstGanks.filter(g => g.lane === lane).length).join('/')}. Missing and river-only events are excluded.`,actionCallout:earlyIds.length >= 5 ? 'Prepare an opening ward and counter-path using the observed lane distribution.' : 'Scout opening paths; do not assume a reliable jungle tendency yet.',confidence:classifyConfidence(earlyIds.length),sampleGames:earlyIds.length,sourceGameIds:earlyIds},
    {category:'OBJECTIVES',headline:'First-objective control',detail:`First objective: ${firstObjectiveRate.count}/${firstObjectiveRate.total}; own first grubs:first drake = ${grubsFirst}:${drakeFirst}.`,actionCallout:firstObjectives.length >= 5 ? 'Plan lane priority and vision before the first neutral-objective window.' : 'Treat objective tendencies as provisional until more games are observed.',confidence:firstObjectiveRate.confidence,sampleGames:firstObjectiveRate.total,sourceGameIds:firstObjectiveRate.sourceGameIds},
  ];
  // Stable partition: low-sample bullets come last, retain category order within groups.
  prepSheet.sort((a,b) => Number(a.confidence === 'THIN' || a.confidence === 'INSUFFICIENT')-Number(b.confidence === 'THIN' || b.confidence === 'INSUFFICIENT'));
  const warnings: string[] = [];
  if (!games.length) warnings.push('No finished games match the team and patch filter; rates are null and confidence is INSUFFICIENT.');
  else if (games.length < 5) warnings.push(`Only ${games.length} finished games; scouting tendencies have limited confidence.`);
  if (firstObjectives.length < games.length) warnings.push('Games without a known first objective are excluded from first-objective rates.');
  if (botStarts.length < games.length || firstGanks.length < games.length) warnings.push('Missing jungle observations and river-only first ganks are excluded from the corresponding rates.');
  if (roleGold.some(r => r.sampleGames < games.length)) warnings.push('Role gold summaries exclude missing observations; 10/15-minute coverage may differ.');
  if (!vision.length) warnings.push('No pre-objective vision lead events are available.');
  if (!objectiveEvents.some(e => e.kind === 'DRAGON' && e.teamId !== null)) warnings.push('Dragon share is unknown: no attributed dragon events.');
  if (!objectiveEvents.some(e => e.kind === 'BARON' && e.teamId !== null)) warnings.push('Baron share is unknown: no attributed baron events.');
  return {
    teamId,teamName,sampleGames:games.length,patchFilter:options.patchFilter ?? null,
    blueSideWinRate:rate(games.filter(g => g.blueTeamId === teamId && g.winnerTeamId !== null).map(g => ({gameId:g.id,success:g.winnerTeamId === teamId}))),
    redSideWinRate:rate(games.filter(g => g.redTeamId === teamId && g.winnerTeamId !== null).map(g => ({gameId:g.id,success:g.winnerTeamId === teamId}))),
    firstObjectiveRate,botStartRate,
    firstGankLaneDist:{TOP:rate(firstGanks.map(g => ({gameId:g.gameId,success:g.lane === 'TOP'}))),MID:rate(firstGanks.map(g => ({gameId:g.gameId,success:g.lane === 'MID'}))),BOT:rate(firstGanks.map(g => ({gameId:g.gameId,success:g.lane === 'BOT'})))},
    grubsVsFirstDrakeRatio:{grubsFirst,drakeFirst,ratioText:`${grubsFirst}:${drakeFirst}`,sampleGames:firstRace.length,confidence:classifyConfidence(firstRace.length),sourceGameIds:firstRace.map(g => g.gameId)},
    heraldLaneDist,preObjVisionLeadSec:{medianSec:quantile(vision,.5),sampleEvents:vision.length,confidence:classifyConfidence(visionGames.size)},
    dragonShare:share('DRAGON'),baronShare:share('BARON'),meanFirstObjectiveMs:firstObjectives.length ? firstObjectives.reduce((sum,o) => sum+o.event.atMs,0)/firstObjectives.length : null,
    roleGold,heatmapPoints,prepSheet,warnings,
  };
}

const cell = (value: string): string => value.replaceAll('|','\\|').replace(/[\r\n]/g,' ');
const percent = (value: number | null): string => value === null ? 'unknown' : `${(100*value).toFixed(1)}%`;
const metricLine = (name: string, metric: RateMetric): string => `| ${name} | ${percent(metric.rate)} | ${metric.count}/${metric.total} | ${metric.ciLow === null ? 'unknown' : `${percent(metric.ciLow)}–${percent(metric.ciHigh)}`} | ${metric.confidence} |`;
export type CoachBriefOptions = {
  readonly state?: FearlessSeriesState;
  readonly macroScopeLabel?: string;
};
export function formatCoachBriefMarkdown(series: Series, macro: MacroProfile, recommend: RecommendResponse, options: CoachBriefOptions = {}): string {
  const current = series.games.find(g => g.status === 'DRAFT' || g.status === 'PENDING') ?? series.games[series.games.length-1];
  const state = options.state ?? buildFearlessState(series,current?.number ?? 1);
  const rulesLabel = state.ruleset.mode === 'CUSTOM' && state.ruleset.resetBeforeGame !== undefined
    ? `CUSTOM (reset before Game ${state.ruleset.resetBeforeGame}) rules`
    : `${state.ruleset.mode} rules`;
  const scopeLabel = options.macroScopeLabel ?? 'active series only';
  const lines = [
    `# Coach brief: ${cell(series.title)}`,'',
    `Series score: ${cell(series.teams[0].name)} ${state.wins[0]}–${state.wins[1]} ${cell(series.teams[1].name)} (${series.format}, patch ${cell(series.patch)}).`,'',
    '## Fearless locks',`Game ${state.currentGame}; ${rulesLabel}. Locked champions: ${state.lockedChampionIds.join(', ') || 'none'}.`,
    `Pool exhaustion: self ${recommend.selfPei.toFixed(1)}%; opponent ${recommend.opponentPei.toFixed(1)}%.`,'',
    '## Pool cliff alerts',...recommend.cliffs.map(c => `- ${c.severity}: ${cell(c.teamName)} / ${c.role} / ${cell(c.playerName)} — ${c.remainingViable} remaining. ${cell(c.recommendation)}`),'',
    '## Top recommendations','| Champion | Action | Role | Score | PE | PB | Flex | Synergy | Horizon |','| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...recommend.recommendations.map(r => `| ${cell(r.championName)} | ${r.action} | ${r.role ?? 'Flex'} | ${r.score.toFixed(2)} | ${r.components.poolExhaustion} | ${r.components.pinchBan} | ${r.components.flex} | ${r.components.synergy} | ${r.components.horizon} |`),
    ...(recommend.recommendations.length ? [] : ['No active draft recommendations.']),'',
    `## Macro KPIs: ${cell(macro.teamName)}`,`Finished-game sample: n=${macro.sampleGames} (${cell(scopeLabel)}); patch filter: ${cell(macro.patchFilter ?? 'all')}. Rate metrics carry Wilson 90% intervals; gold diffs use median/IQR; vision uses median lead.`,
    '| Metric | Rate | n (success/observed) | 90% CI | Confidence |','| --- | ---: | ---: | --- | --- |',
    metricLine('Blue-side wins',macro.blueSideWinRate),metricLine('Red-side wins',macro.redSideWinRate),metricLine('First objective',macro.firstObjectiveRate),metricLine('Bot-side jungle start',macro.botStartRate),
    ...(['TOP','MID','BOT'] satisfies readonly ('TOP'|'MID'|'BOT')[]).map(lane => metricLine(`First gank ${lane}`,macro.firstGankLaneDist[lane])),
    '',`Grubs:first drake ${macro.grubsVsFirstDrakeRatio.ratioText} (n=${macro.grubsVsFirstDrakeRatio.sampleGames}; ${macro.grubsVsFirstDrakeRatio.confidence}).`,
    `Herald lanes TOP/MID/BOT: ${macro.heraldLaneDist.TOP}/${macro.heraldLaneDist.MID}/${macro.heraldLaneDist.BOT}.`,
    `Pre-objective vision lead median: ${macro.preObjVisionLeadSec.medianSec ?? 'unknown'} sec (n=${macro.preObjVisionLeadSec.sampleEvents} events; ${macro.preObjVisionLeadSec.confidence}).`,
    `Dragon share ${percent(macro.dragonShare)}; baron share ${percent(macro.baronShare)}; mean first objective ${macro.meanFirstObjectiveMs === null ? 'unknown' : `${Math.round(macro.meanFirstObjectiveMs)} ms`}.`,'',
    '| Role | n games | Gold diff @10 median / IQR | Gold diff @15 median / IQR | Confidence |','| --- | ---: | --- | --- | --- |',
    ...macro.roleGold.map(r => `| ${r.role} | ${r.sampleGames} | ${r.medianGoldDiff10 ?? 'unknown'} / ${r.iqrGoldDiff10 ?? 'unknown'} | ${r.medianGoldDiff15 ?? 'unknown'} / ${r.iqrGoldDiff15 ?? 'unknown'} | ${r.confidence} |`),'',
    '## Prep sheet',...macro.prepSheet.flatMap(b => [`### ${b.category}: ${cell(b.headline)}`,`${cell(b.detail)} (${b.confidence}; n=${b.sampleGames})`, `Action: ${cell(b.actionCallout)}`,`Source games: ${b.sourceGameIds.map(cell).join(', ') || 'none'}.`,'']),
    '## Source disclosure',`Source: ${series.source}. ${series.source === 'DEMO' ? 'DEMO fixtures and editorial champion/comfort priors; these are illustrative scouting observations, not live GRID data.' : 'GRID game observations; champion synergy and comfort remain editorial demo priors, not GRID-derived performance claims.'}`,
    ...[...new Set([...macro.warnings,...recommend.warnings])].map(w => `- ${cell(w)}`),'',
  ];
  return lines.join('\n');
}
