import { DRAFT_SEQUENCE, ROLES } from '../domain/constants.js';
import type { ChampionCatalog, ChampionId, ChampionMeta, CoachRecommendation, DraftActionKind, DraftPhase, FearlessRuleset, FearlessSeriesState, Game, PoolCliffAlert, RecommendResponse, Role, Series, Side, TeamId } from '../domain/types.js';
import { getChampionById, getPairSynergy } from '../data/champions.js';

export type FearlessLocks = { readonly lockedChampionIds: readonly ChampionId[]; readonly lockedByGame: Readonly<Record<number, readonly ChampionId[]>> };
export function deriveFearlessLocks(series: Series, currentGame: 1|2|3|4|5, ruleset: FearlessRuleset = {mode:'HARD'}): FearlessLocks {
  const lockedByGame: Record<number, readonly ChampionId[]> = {};
  const all = new Set<ChampionId>();
  if (ruleset.mode !== 'NONE') {
    // Under CUSTOM, lockouts accumulate identically to HARD until `currentGame` reaches `resetBeforeGame`.
    const resetAt = ruleset.mode === 'CUSTOM' ? ruleset.resetBeforeGame : undefined;
    const start = resetAt !== undefined && currentGame >= resetAt ? resetAt : 1;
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
export type DraftValidation = { readonly ok: boolean; readonly errors: readonly string[]; readonly warnings: readonly string[] };
export type DraftValidationOptions = { readonly allowUnknownChampions?: boolean };
export function validateDraftPrefix(state: FearlessSeriesState, catalog: ChampionCatalog, options: DraftValidationOptions = {}): DraftValidation {
  const game = state.series.games.find(g => g.number === state.currentGame);
  if (!game) return {ok:false,errors:['Current game is missing.'],warnings:[]};
  const errors: string[] = [];
  const warnings: string[] = [];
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
    if (!known.has(action.championId)) {
      if (options.allowUnknownChampions) {
        warnings.push(`Out-of-catalog champion "${action.championId}" is tracked for Fearless locks but excluded from comfort/synergy scoring.`);
      } else {
        errors.push(`Unknown champion: ${action.championId}.`);
      }
    }
    if (used.has(action.championId)) errors.push(`Duplicate champion: ${action.championId}.`);
    if (locked.has(action.championId)) errors.push(`Fearless-locked champion: ${action.championId}.`);
    used.add(action.championId);
  });
  return {ok:errors.length === 0,errors,warnings};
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
/**
 * Next-game Fearless pool projection: bans NEVER carry over across games, so only prior
 * Fearless locks + current-game PICKS shrink the next game's pool (zero carryover under NONE
 * or right at a CUSTOM reset game). On the final game of the series, inspects the active game.
 */
function projectedPoolForCliffs(state: FearlessSeriesState, catalog: ChampionCatalog): { readonly champions: readonly ChampionMeta[]; readonly projectedGame: number; readonly isFinalGame: boolean } {
  const maxGames = state.series.format === 'BO3' ? 3 : 5;
  const game = state.series.games.find(g => g.number === state.currentGame);
  const isFinalGame = state.currentGame >= maxGames;
  if (isFinalGame) {
    return { champions: legalChampions(state, catalog), projectedGame: maxGames, isFinalGame: true };
  }
  const projectedGame = state.currentGame + 1;
  if (state.ruleset.mode === 'NONE' || (state.ruleset.mode === 'CUSTOM' && state.ruleset.resetBeforeGame === projectedGame)) {
    return { champions: [...catalog.champions].sort((a, b) => a.id.localeCompare(b.id, 'en')), projectedGame, isFinalGame: false };
  }
  const historical = deriveFearlessLocks(state.series, state.currentGame, state.ruleset).lockedChampionIds;
  const currentPicks = (game?.draft ?? []).filter(a => a.kind === 'PICK').map(a => a.championId);
  const unavailable = new Set([...historical, ...currentPicks]);
  return { champions: catalog.champions.filter(c => !unavailable.has(c.id)).sort((a, b) => a.id.localeCompare(b.id, 'en')), projectedGame, isFinalGame: false };
}
export type CliffOptions = { readonly minComfort?: number; readonly cliffThreshold?: number };
export function detectPoolCliffs(state: FearlessSeriesState, catalog: ChampionCatalog, options: CliffOptions = {}): readonly PoolCliffAlert[] {
  const { champions: pool, projectedGame, isFinalGame } = projectedPoolForCliffs(state, catalog);
  const threshold = options.cliffThreshold ?? 3;
  const result: PoolCliffAlert[] = [];
  for (const team of state.series.teams) for (const role of ROLES) {
    const remaining = pool.filter(c => comfort(catalog,team.id,c,role) >= (options.minComfort ?? .65));
    const severity = remaining.length < threshold ? 'CLIFF' : remaining.length === threshold ? 'WATCH' : 'OK';
    const target = remaining.map(c => c.name).slice(0,3).join(', ') || `${role} alternatives`;
    const horizonLabel = isFinalGame ? `Game ${projectedGame} decider` : `Game ${projectedGame}`;
    result.push({teamId:team.id,teamName:team.name,role,playerName:team.players[role].name,remainingViable:remaining.length,remainingChampionIds:remaining.map(c => c.id),severity,projectedGame,recommendation:team.id === state.series.teamIds[0] ? `Protect / Save ${target} for ${horizonLabel}` : `Target-ban / deny ${target} to trigger cliff`});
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

/** Bipartite matching check: verifies distinct remaining legal champions can fill every open role. */
function canCoverOpenRoles(openRoles: readonly Role[], remainingPool: readonly ChampionMeta[]): boolean {
  if (openRoles.length === 0) return true;
  const usedIds = new Set<ChampionId>();
  const ordered = [...openRoles].sort((a, b) =>
    remainingPool.filter(c => (c.roleViability[a] ?? 0) > 0).length -
    remainingPool.filter(c => (c.roleViability[b] ?? 0) > 0).length,
  );
  function match(idx: number): boolean {
    const role = ordered[idx];
    if (!role) return true;
    for (const champ of remainingPool) {
      if (usedIds.has(champ.id) || (champ.roleViability[role] ?? 0) <= 0) continue;
      usedIds.add(champ.id);
      if (match(idx + 1)) return true;
      usedIds.delete(champ.id);
    }
    return false;
  }
  return match(0);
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
  const validation = validateDraftPrefix(fresh,catalog,{allowUnknownChampions:fresh.series.source !== 'DEMO'});
  if (!validation.ok) return {legalCount:legal.length,activeTeamId:null,activeSide:null,nextActionKind:null,nextSlotLabel:null,selfPei:self.pei,opponentPei:enemy.pei,recommendations:[],cliffs,warnings:[...warnings,...validation.errors],computeMs:performance.now()-started};
  warnings.push(...validation.warnings);
  const ownPicks = game.draft.filter(a => a.kind === 'PICK' && a.teamId === perspective).flatMap(a => {const c=getChampionById(catalog,a.championId);return c ? [c] : [];});
  const oppPicks = game.draft.filter(a => a.kind === 'PICK' && a.teamId === opponent).flatMap(a => {const c=getChampionById(catalog,a.championId);return c ? [c] : [];});
  const oppOccupied = new Set(assignedRoles(oppPicks).values());
  const enemyCounts = ROLES.map(role => ({role,count:legal.filter(c => comfort(catalog,opponent,c,role) >= .65).length}));
  const ownCounts = ROLES.map(role => ({role,count:legal.filter(c => comfort(catalog,perspective,c,role) >= .65).length}));
  const minEnemy = Math.min(...enemyCounts.filter(r => r.count > 0).map(r => r.count));
  let ownBaseline = 0;
  let oppBaseline = 0;
  for (const c of catalog.champions) for (const r of ROLES) {
    ownBaseline += comfort(catalog,perspective,c,r);
    oppBaseline += comfort(catalog,opponent,c,r);
  }
  const compSynergyScore = (basePicks: readonly ChampionMeta[], candidate: ChampionMeta): number => {
    const pairs = basePicks.length ? basePicks.reduce((sum,c) => sum+getPairSynergy(catalog,c.id,candidate.id),0)/basePicks.length : 0;
    const composition = [...basePicks,candidate];
    const ap = composition.reduce((sum,c) => sum+c.apRatio,0)/composition.length;
    return 40*(pairs+1)/2+30*(1-Math.abs(ap-.5)*2)+15*Math.max(...composition.map(c => c.engage))+15*Math.max(...composition.map(c => c.frontline));
  };
  const candidates = legal.flatMap(champion => {
    const roles = ROLES.filter(r => (champion.roleViability[r] ?? 0) > 0);
    if (owner.kind === 'PICK') {
      const assignment = assignedRoles([...ownPicks,champion]);
      if (assignment.size !== ownPicks.length+1) return [];
      const openAfter = ROLES.filter(r => !new Set(assignment.values()).has(r));
      const remainingPool = legal.filter(c => c.id !== champion.id);
      if (remainingPool.length >= openAfter.length && !canCoverOpenRoles(openAfter, remainingPool)) return [];
      const role = assignment.get(champion.id) ?? null;
      const mass = ROLES.reduce((sum,r) => sum+comfort(catalog,perspective,champion,r),0);
      const bestComfort = role ? comfort(catalog,perspective,champion,role) : 0;
      const poolExhaustion = clamp(60*bestComfort+40*(ownBaseline === 0 ? 0 : clamp(1-5*mass/ownBaseline,1)));
      const pinchBan = Math.max(0,...enemyCounts.filter(r => r.count > 0 && r.count <= minEnemy+1).map(r => 100*comfort(catalog,opponent,champion,r.role)/r.count));
      const flex = 100*ROLES.reduce((sum,r) => sum+(champion.roleViability[r] ?? 0),0)/5;
      const synergy = compSynergyScore(ownPicks, champion);
      const components = {poolExhaustion:round(poolExhaustion),pinchBan:round(pinchBan),flex:round(flex),synergy:round(synergy),horizon:0};
      const immediate = .30*components.poolExhaustion+.25*components.pinchBan+.15*components.flex+.30*components.synergy;
      return [{champion,role,components,immediate}];
    }
    // BAN action: score against the OPPONENT's comfort, open roles, and existing picks (never ban own synergy!).
    const oppOpenRoles = roles.filter(r => !oppOccupied.has(r));
    const candidateOppRoles = oppOpenRoles.length > 0 ? oppOpenRoles : roles;
    const role = [...candidateOppRoles].sort((a,b) => {
      const deny = (r: Role) => comfort(catalog,opponent,champion,r)/(enemyCounts.find(e => e.role === r)?.count || 1);
      return deny(b)-deny(a) || ROLES.indexOf(a)-ROLES.indexOf(b);
    })[0] ?? null;
    const oppMass = ROLES.reduce((sum,r) => sum+comfort(catalog,opponent,champion,r),0);
    const bestOppComfort = Math.max(0,...candidateOppRoles.map(r => comfort(catalog,opponent,champion,r)));
    const poolExhaustion = clamp(70*bestOppComfort+30*(oppBaseline === 0 ? 0 : clamp(5*oppMass/oppBaseline,1)));
    const rawPinch = Math.max(0,...enemyCounts.filter(r => r.count > 0 && candidateOppRoles.includes(r.role)).map(r => 100*comfort(catalog,opponent,champion,r.role)/r.count));
    const selfHarm = Math.max(0,...ownCounts.filter(r => r.count > 0 && r.count <= 2).map(r => 35*comfort(catalog,perspective,champion,r.role)/r.count));
    const pinchBan = clamp(rawPinch - selfHarm);
    const flex = 100*ROLES.reduce((sum,r) => sum+(champion.roleViability[r] ?? 0),0)/5;
    const synergy = compSynergyScore(oppPicks, champion);
    const components = {poolExhaustion:round(poolExhaustion),pinchBan:round(pinchBan),flex:round(flex),synergy:round(synergy),horizon:0};
    const immediate = .30*components.poolExhaustion+.35*components.pinchBan+.10*components.flex+.25*components.synergy;
    return [{champion,role,components,immediate}];
  }).sort((a,b) => b.immediate-a.immediate || a.champion.id.localeCompare(b.champion.id,'en') || ROLES.indexOf(a.role ?? 'TOP')-ROLES.indexOf(b.role ?? 'TOP')).slice(0,12);
  if (!candidates.length && legal.length) warnings.push('No role-feasible candidates remain for the scoring perspective.');
  const recommendations: CoachRecommendation[] = candidates.map(({champion,role,components}) => {
    const scored = {...components,horizon:round(horizonScore(fresh,catalog,game,champion,owner.kind,owner.teamId,perspective))};
    const finalScore = owner.kind === 'PICK'
      ? round(.24*scored.poolExhaustion+.20*scored.pinchBan+.12*scored.flex+.24*scored.synergy+.20*scored.horizon)
      : round(.28*scored.poolExhaustion+.32*scored.pinchBan+.10*scored.flex+.20*scored.synergy+.10*scored.horizon);
    const reasons = owner.kind === 'PICK'
      ? [`${role ?? 'Flex'} pick: pool conservation ${scored.poolExhaustion.toFixed(1)}/100; comp synergy ${scored.synergy.toFixed(1)}/100.`, `Opponent deny ${scored.pinchBan.toFixed(1)}/100; future role coverage ${scored.horizon.toFixed(1)}%.`]
      : [`Target-ban (${role ?? 'Flex'}): denies opponent comfort ${scored.poolExhaustion.toFixed(1)}/100; pinch pressure ${scored.pinchBan.toFixed(1)}/100.`, `Disrupts opponent comp synergy (${scored.synergy.toFixed(1)}/100); series horizon ${scored.horizon.toFixed(1)}%.`];
    return {championId:champion.id,championName:champion.name,action:owner.kind,role,score:finalScore,components:scored,reasons};
  }).sort((a,b) => b.score-a.score || a.championId.localeCompare(b.championId,'en') || ROLES.indexOf(a.role ?? 'TOP')-ROLES.indexOf(b.role ?? 'TOP')).slice(0,8);
  return {legalCount:legal.length,activeTeamId:owner.teamId,activeSide:owner.side,nextActionKind:owner.kind,nextSlotLabel:owner.label,selfPei:self.pei,opponentPei:enemy.pei,recommendations,cliffs,warnings,computeMs:performance.now()-started};
}
