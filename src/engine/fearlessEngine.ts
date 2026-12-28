import { DRAFT_SEQUENCE, ROLES } from '../domain/constants.js';
import type { ChampionCatalog, ChampionId, ChampionMeta, CoachRecommendation, DraftActionKind, DraftPhase, FearlessRuleset, FearlessSeriesState, Game, PoolCliffAlert, RecommendResponse, Role, Series, Side, TeamId } from '../domain/types.js';
import { getChampionById, getPairSynergy } from '../data/champions.js';

export type FearlessLocks = { readonly lockedChampionIds: readonly ChampionId[]; readonly lockedByGame: Readonly<Record<number, readonly ChampionId[]>> };
export function deriveFearlessLocks(series: Series, currentGame: 1|2|3|4|5, ruleset: FearlessRuleset = {mode:'HARD'}): FearlessLocks {
  const lockedByGame: Record<number, readonly ChampionId[]> = {};
  const all = new Set<ChampionId>();
  if (ruleset.mode !== 'NONE') {
    const start = ruleset.mode === 'CUSTOM' ? ruleset.resetBeforeGame ?? 1 : 1;
    for (const game of [...series.games].sort((a,b) => a.number-b.number)) {
      if (game.number < start || game.number >= currentGame) continue;
      const picks = [...new Set(game.draft.filter(a => a.kind === 'PICK').map(a => a.championId))].sort();
      lockedByGame[game.number] = picks;
      picks.forEach(id => all.add(id));
    }
  }
  return { lockedChampionIds:[...all].sort(), lockedByGame };
}
export function buildFearlessState(series: Series, currentGame: 1|2|3|4|5, ruleset: FearlessRuleset = {mode:'HARD'}): FearlessSeriesState {
  const wins: [number,number] = [0,0];
  for (const game of series.games) {
    if (game.status !== 'FINISHED') continue;
    if (game.winnerTeamId === series.teamIds[0]) wins[0]++;
    else if (game.winnerTeamId === series.teamIds[1]) wins[1]++;
  }
  const threshold = series.format === 'BO3' ? 2 : 3;
  return {series,ruleset,currentGame,...deriveFearlessLocks(series,currentGame,ruleset), nextSlot:series.games.find(g => g.number === currentGame)?.draft.length ?? 0,wins,complete:wins.some(w => w >= threshold)};
}
export type SlotOwner = { readonly slot: number; readonly teamId: TeamId; readonly side: Side; readonly kind: DraftActionKind; readonly phase: DraftPhase; readonly label: string };
export function getSlotOwner(game: Game, slot: number): SlotOwner | null {
  const spec = Number.isInteger(slot) ? DRAFT_SEQUENCE[slot] : undefined;
  if (!spec) return null;
  const second = game.firstPickTeamId === game.blueTeamId ? game.redTeamId : game.blueTeamId;
  const teamId = spec.orderTeam === 'FIRST' ? game.firstPickTeamId : second;
  return {slot,teamId,side:teamId === game.blueTeamId ? 'BLUE' : 'RED',kind:spec.kind,phase:spec.phase,label:spec.label};
}
export type DraftValidation = { readonly ok: boolean; readonly errors: readonly string[] };
export function validateDraftPrefix(state: FearlessSeriesState, catalog: ChampionCatalog): DraftValidation {
  const game = state.series.games.find(g => g.number === state.currentGame);
  if (!game) return {ok:false,errors:['Current game is missing.']};
  const errors: string[] = [];
  const known = new Set(catalog.champions.map(c => c.id));
  const locked = new Set(deriveFearlessLocks(state.series,state.currentGame,state.ruleset).lockedChampionIds);
  const used = new Set<string>();
  game.draft.forEach((action,index) => {
    const owner = getSlotOwner(game,index);
    if (!owner) errors.push(`Slot ${index}: draft exceeds 20 actions.`);
    else {
      if (action.slot !== index) errors.push(`Slot ${index}: action slot must equal its prefix index.`);
      if (action.kind !== owner.kind || action.teamId !== owner.teamId || action.side !== owner.side) errors.push(`Slot ${index}: kind, team or side does not match draft order.`);
    }
    if (!known.has(action.championId)) errors.push(`Unknown champion: ${action.championId}.`);
    if (used.has(action.championId)) errors.push(`Duplicate champion: ${action.championId}.`);
    if (locked.has(action.championId)) errors.push(`Fearless-locked champion: ${action.championId}.`);
    used.add(action.championId);
  });
  return {ok:errors.length === 0,errors};
}
export function applyDraftAction(state: FearlessSeriesState, championId: ChampionId, catalog: ChampionCatalog): FearlessSeriesState {
  const fresh = buildFearlessState(state.series,state.currentGame,state.ruleset);
  if (fresh.complete) throw new Error('Series is complete.');
  const game = fresh.series.games.find(g => g.number === fresh.currentGame);
  if (!game || game.status === 'FINISHED' || game.status === 'LIVE') throw new Error('Current game is unavailable for drafting.');
  const owner = getSlotOwner(game,game.draft.length);
  if (!owner) throw new Error('Draft is complete.');
  const valid = validateDraftPrefix(fresh,catalog);
  if (!valid.ok) throw new Error(valid.errors.join(' '));
  if (!getChampionById(catalog,championId)) throw new Error(`Unknown champion: ${championId}.`);
  if (fresh.lockedChampionIds.includes(championId)) throw new Error(`Fearless-locked champion: ${championId}.`);
  if (game.draft.some(a => a.championId === championId)) throw new Error(`Duplicate champion: ${championId}.`);
  const updated: Game = {...game,status:'DRAFT',draft:[...game.draft,{slot:owner.slot,teamId:owner.teamId,side:owner.side,kind:owner.kind,championId}]};
  return buildFearlessState({...state.series,games:state.series.games.map(g => g === game ? updated : g)},state.currentGame,state.ruleset);
}

const clamp = (value: number, max = 100): number => Math.max(0,Math.min(max,value));
const round = (value: number): number => Math.round(clamp(value)*100)/100;
function comfort(catalog: ChampionCatalog, teamId: TeamId, champion: ChampionMeta, role: Role): number {
  if ((champion.roleViability[role] ?? 0) <= 0) return 0;
  return catalog.teamComfort[teamId]?.[champion.id]?.[role] ?? .5;
}
export type PeiResult = { readonly pei: number; readonly warnings: readonly string[] };
export function computePoolExhaustionIndex(catalog: ChampionCatalog, teamId: TeamId, legalIds: readonly ChampionId[]): PeiResult {
  const legal = new Set(legalIds);
  let baseline = 0;
  let remaining = 0;
  for (const champion of catalog.champions) for (const role of ROLES) {
    const mass = comfort(catalog,teamId,champion,role);
    baseline += mass;
    if (legal.has(champion.id)) remaining += mass;
  }
  const warnings: string[] = [];
  if (!catalog.teamComfort[teamId]) warnings.push(`Team ${teamId} is missing in teamComfort; using 0.5 default for viable roles.`);
  else if (catalog.champions.some(c => ROLES.some(r => (c.roleViability[r] ?? 0) > 0 && catalog.teamComfort[teamId]?.[c.id]?.[r] === undefined))) warnings.push(`Missing comfort entries for ${teamId}; using 0.5 default for viable roles.`);
  if (baseline === 0) warnings.push(`Zero baseline comfort mass for ${teamId}; PEI is 0.`);
  // PEI = 100 * (1 - sum(legal comfort across five roles) / sum(all comfort)).
  return {pei:baseline === 0 ? 0 : clamp(100*(1-remaining/baseline)),warnings};
}
function legalChampions(state: FearlessSeriesState, catalog: ChampionCatalog): readonly ChampionMeta[] {
  const game = state.series.games.find(g => g.number === state.currentGame);
  const unavailable = new Set([...deriveFearlessLocks(state.series,state.currentGame,state.ruleset).lockedChampionIds,...(game?.draft.map(a => a.championId) ?? [])]);
  return catalog.champions.filter(c => !unavailable.has(c.id)).sort((a,b) => a.id.localeCompare(b.id,'en'));
}
export type CliffOptions = { readonly minComfort?: number; readonly cliffThreshold?: number };
export function detectPoolCliffs(state: FearlessSeriesState, catalog: ChampionCatalog, options: CliffOptions = {}): readonly PoolCliffAlert[] {
  const legal = legalChampions(state,catalog);
  const threshold = options.cliffThreshold ?? 3;
  const projectedGame = Math.min(5,state.currentGame+1);
  const result: PoolCliffAlert[] = [];
  for (const team of state.series.teams) for (const role of ROLES) {
    const remaining = legal.filter(c => comfort(catalog,team.id,c,role) >= (options.minComfort ?? .65));
    const severity = remaining.length < threshold ? 'CLIFF' : remaining.length === threshold ? 'WATCH' : 'OK';
    const target = remaining.map(c => c.name).slice(0,3).join(', ') || `${role} alternatives`;
    result.push({teamId:team.id,teamName:team.name,role,playerName:team.players[role].name,remainingViable:remaining.length,remainingChampionIds:remaining.map(c => c.id),severity,projectedGame,recommendation:team.id === state.series.teamIds[0] ? `Protect / Save ${target} for Game ${projectedGame}` : `Target-ban / deny ${target} to trigger cliff`});
  }
  const priority = {CLIFF:0,WATCH:1,OK:2};
  return result.sort((a,b) => priority[a.severity]-priority[b.severity] || a.teamId.localeCompare(b.teamId,'en') || ROLES.indexOf(a.role)-ROLES.indexOf(b.role));
}

// Maximize filled roles, then total viability, with canonical role-order ties.
function assignedRoles(picks: readonly ChampionMeta[]): ReadonlyMap<ChampionId,Role> {
  let best = -Infinity;
  let chosen = new Map<ChampionId,Role>();
  function visit(index: number, used: Set<Role>, assignment: Map<ChampionId,Role>, score: number): void {
    const champion = picks[index];
    if (!champion) {
      if (assignment.size > chosen.size || (assignment.size === chosen.size && score > best)) {best=score;chosen=new Map(assignment);}
      return;
    }
    for (const role of ROLES) if (!used.has(role) && (champion.roleViability[role] ?? 0) > 0) {
      used.add(role);assignment.set(champion.id,role);
      visit(index+1,used,assignment,score+(champion.roleViability[role] ?? 0));
      used.delete(role);assignment.delete(champion.id);
    }
    visit(index+1,used,assignment,score);
  }
  visit(0,new Set(),new Map(),0);
  return chosen;
}

/** Greedy bounded continuation: fill rarest unfilled role first, choosing highest
 * comfort * viability (id ties). Simulate both teams through the current game,
 * then future games until the latest possible win-threshold decision. Current
 * bans expire; picks persist only under the configured fearless reset. H is the
 * percentage of future own role slots filled with distinct >=.65 comfort picks. */
function horizonScore(state: FearlessSeriesState, catalog: ChampionCatalog, game: Game, candidate: ChampionMeta, kind: DraftActionKind, actor: TeamId, perspective: TeamId): number {
  const historical = new Set(deriveFearlessLocks(state.series,state.currentGame,state.ruleset).lockedChampionIds);
  const currentUsed = new Set(game.draft.map(a => a.championId));currentUsed.add(candidate.id);
  const currentPicks = new Set(game.draft.filter(a => a.kind === 'PICK').map(a => a.championId));
  if (kind === 'PICK') currentPicks.add(candidate.id);
  const max = state.series.format === 'BO3' ? 3 : 5;
  const threshold = state.series.format === 'BO3' ? 2 : 3;
  const futureCount = Math.max(0,Math.min(max-state.currentGame,2*threshold-state.wins[0]-state.wins[1]-1));
  let filled = 0;
  const pool = [...catalog.champions].sort((a,b) => a.id.localeCompare(b.id,'en'));
  for (let offset=0; offset<=futureCount; offset++) {
    const number = state.currentGame+offset;
    if (state.ruleset.mode === 'CUSTOM' && number === state.ruleset.resetBeforeGame && offset > 0) historical.clear();
    const used = offset === 0 ? new Set(currentUsed) : new Set<ChampionId>();
    const picks = offset === 0 ? new Set(currentPicks) : new Set<ChampionId>();
    for (const teamId of [perspective,...state.series.teamIds.filter(t => t !== perspective)]) {
      const existing = offset === 0 ? game.draft.filter(a => a.kind === 'PICK' && a.teamId === teamId).flatMap(a => {const c=getChampionById(catalog,a.championId);return c ? [c] : [];}) : [];
      if (offset === 0 && kind === 'PICK' && actor === teamId) existing.push(candidate);
      const assigned = new Set(assignedRoles(existing).values());
      const roles = ROLES.filter(r => !assigned.has(r));
      const available = (role: Role) => pool.filter(c => !used.has(c.id) && !historical.has(c.id) && comfort(catalog,teamId,c,role) >= .65);
      roles.sort((a,b) => available(a).length-available(b).length || ROLES.indexOf(a)-ROLES.indexOf(b));
      for (const role of roles) {
        const best = available(role).sort((a,b) => comfort(catalog,teamId,b,role)*(b.roleViability[role] ?? 0)-comfort(catalog,teamId,a,role)*(a.roleViability[role] ?? 0) || a.id.localeCompare(b.id,'en'))[0];
        if (best) { used.add(best.id);picks.add(best.id);if (offset > 0 && teamId === perspective) filled++; }
      }
    }
    if (state.ruleset.mode !== 'NONE') picks.forEach(id => historical.add(id));
  }
  return futureCount === 0 ? 100 : 100*filled/(5*futureCount);
}

export function recommendDraft(state: FearlessSeriesState, catalog: ChampionCatalog, teamId?: TeamId): RecommendResponse {
  const started = performance.now();
  const fresh = buildFearlessState(state.series,state.currentGame,state.ruleset);
  const game = fresh.series.games.find(g => g.number === fresh.currentGame);
  const legal = legalChampions(fresh,catalog);
  const owner = game ? getSlotOwner(game,game.draft.length) : null;
  const perspective = teamId ?? owner?.teamId ?? fresh.series.teamIds[0];
  const opponent = fresh.series.teamIds.find(id => id !== perspective) ?? fresh.series.teamIds[1];
  const ids = legal.map(c => c.id);
  const self = computePoolExhaustionIndex(catalog,perspective,ids);
  const enemy = computePoolExhaustionIndex(catalog,opponent,ids);
  const warnings = [...self.warnings,...enemy.warnings];
  const cliffs = detectPoolCliffs(fresh,catalog);
  const inactive = !game || game.status === 'FINISHED' || game.status === 'LIVE' || fresh.complete || !owner;
  if (inactive) {
    warnings.push(!game ? 'Current game is missing.' : fresh.complete ? 'Series is complete.' : game.status === 'FINISHED' ? 'Current game is finished.' : game.status === 'LIVE' ? 'Current game is live; draft is closed.' : 'Draft is complete.');
    return {legalCount:legal.length,activeTeamId:null,activeSide:null,nextActionKind:null,nextSlotLabel:null,selfPei:self.pei,opponentPei:enemy.pei,recommendations:[],cliffs,warnings,computeMs:performance.now()-started};
  }
  const validation = validateDraftPrefix(fresh,catalog);
  if (!validation.ok) return {legalCount:legal.length,activeTeamId:null,activeSide:null,nextActionKind:null,nextSlotLabel:null,selfPei:self.pei,opponentPei:enemy.pei,recommendations:[],cliffs,warnings:[...warnings,...validation.errors],computeMs:performance.now()-started};
  const ownPicks = game.draft.filter(a => a.kind === 'PICK' && a.teamId === perspective).flatMap(a => {const c=getChampionById(catalog,a.championId);return c ? [c] : [];});
  const occupied = new Set(assignedRoles(ownPicks).values());
  const enemyCounts = ROLES.map(role => ({role,count:legal.filter(c => comfort(catalog,opponent,c,role) >= .65).length}));
  const minEnemy = Math.min(...enemyCounts.filter(r => r.count > 0).map(r => r.count));
  let baseline = 0;
  for (const c of catalog.champions) for (const r of ROLES) baseline += comfort(catalog,perspective,c,r);
  // Components in [0,100]: PE=60*best own comfort +40*(1-5*lostMass/baseline),
  // PB=max(100*enemyComfort/count) over the opponent's thinnest positive pools,
  // F=100*sum(role viability)/5; Syn=40*normalized mean pair synergy +
  // 30*damage balance +15*engage coverage +15*frontline coverage.
  // Immediate = .30 PE + .25 PB + .15 F + .30 Syn. Top 12 enter lookahead.
  // Final = .24 PE + .20 PB + .12 F + .24 Syn + .20 H; all rounded to 2dp.
  const candidates = legal.flatMap(champion => {
    const roles = ROLES.filter(r => (champion.roleViability[r] ?? 0) > 0);
    const availableRoles = roles.filter(r => !occupied.has(r));
    const assignment = owner.kind === 'PICK' ? assignedRoles([...ownPicks,champion]) : null;
    if (assignment && assignment.size !== ownPicks.length+1) return [];
    const role = assignment ? assignment.get(champion.id) ?? null : [...roles].sort((a,b) => {
      const deny = (r: Role) => comfort(catalog,opponent,champion,r)/(enemyCounts.find(e => e.role === r)?.count || 1);
      return deny(b)-deny(a) || ROLES.indexOf(a)-ROLES.indexOf(b);
    })[0] ?? null;
    const mass = ROLES.reduce((sum,r) => sum+comfort(catalog,perspective,champion,r),0);
    const bestComfort = assignment && role ? comfort(catalog,perspective,champion,role) : Math.max(0,...availableRoles.map(r => comfort(catalog,perspective,champion,r)));
    const poolExhaustion = clamp(60*bestComfort+40*(baseline === 0 ? 0 : clamp(1-5*mass/baseline,1)));
    const pinchBan = Math.max(0,...enemyCounts.filter(r => r.count > 0 && r.count <= minEnemy+1).map(r => 100*comfort(catalog,opponent,champion,r.role)/r.count));
    const flex = 100*ROLES.reduce((sum,r) => sum+(champion.roleViability[r] ?? 0),0)/5;
    const pairs = ownPicks.length ? ownPicks.reduce((sum,c) => sum+getPairSynergy(catalog,c.id,champion.id),0)/ownPicks.length : 0;
    const composition = [...ownPicks,champion];
    const ap = composition.reduce((sum,c) => sum+c.apRatio,0)/composition.length;
    const synergy = 40*(pairs+1)/2+30*(1-Math.abs(ap-.5)*2)+15*Math.max(...composition.map(c => c.engage))+15*Math.max(...composition.map(c => c.frontline));
    const components = {poolExhaustion:round(poolExhaustion),pinchBan:round(pinchBan),flex:round(flex),synergy:round(synergy),horizon:0};
    const immediate = .30*components.poolExhaustion+.25*components.pinchBan+.15*components.flex+.30*components.synergy;
    return [{champion,role,components,immediate}];
  }).sort((a,b) => b.immediate-a.immediate || a.champion.id.localeCompare(b.champion.id,'en') || ROLES.indexOf(a.role ?? 'TOP')-ROLES.indexOf(b.role ?? 'TOP')).slice(0,12);
  if (!candidates.length && legal.length) warnings.push('No role-feasible candidates remain for the scoring perspective.');
  const recommendations: CoachRecommendation[] = candidates.map(({champion,role,components}) => {
    const scored = {...components,horizon:round(horizonScore(fresh,catalog,game,champion,owner.kind,owner.teamId,perspective))};
    return {championId:champion.id,championName:champion.name,action:owner.kind,role,score:round(.24*scored.poolExhaustion+.20*scored.pinchBan+.12*scored.flex+.24*scored.synergy+.20*scored.horizon),components:scored,reasons:[`${role ?? 'Flex'} ${owner.kind.toLowerCase()}: pool conservation ${scored.poolExhaustion.toFixed(1)}/100.`,`Opponent pinch ${scored.pinchBan.toFixed(1)}/100; future role coverage ${scored.horizon.toFixed(1)}%.`]};
  }).sort((a,b) => b.score-a.score || a.championId.localeCompare(b.championId,'en') || ROLES.indexOf(a.role ?? 'TOP')-ROLES.indexOf(b.role ?? 'TOP')).slice(0,8);
  return {legalCount:legal.length,activeTeamId:owner.teamId,activeSide:owner.side,nextActionKind:owner.kind,nextSlotLabel:owner.label,selfPei:self.pei,opponentPei:enemy.pei,recommendations,cliffs,warnings,computeMs:performance.now()-started};
}
