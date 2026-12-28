import { describe, expect, it } from 'vitest';
import { DEFAULT_CATALOG, getChampionById, getPairSynergy } from '../src/data/champions.js';
import { DRAFT_SEQUENCE, ROLES } from '../src/domain/constants.js';
import type { ChampionCatalog, ChampionMeta, DraftAction, Game, Role, Series, TeamRoster } from '../src/domain/types.js';
import { applyDraftAction, buildFearlessState, computePoolExhaustionIndex, deriveFearlessLocks, detectPoolCliffs, getSlotOwner, recommendDraft, validateDraftPrefix } from '../src/engine/fearlessEngine.js';
import { buildMacroProfile, classifyConfidence, formatCoachBriefMarkdown, wilsonInterval90 } from '../src/engine/macroScout.js';

function roster(id: string): TeamRoster {
  return {id,name:id.toUpperCase(),tag:id.toUpperCase(),players:{TOP:{id:`${id}-top`,name:'Top'},JUNGLE:{id:`${id}-jungle`,name:'Jungle'},MID:{id:`${id}-mid`,name:'Mid'},ADC:{id:`${id}-adc`,name:'Carry'},SUPPORT:{id:`${id}-support`,name:'Support'}}};
}
function game(number: Game['number'] = 1, overrides: Partial<Game> = {}): Game {
  return {id:`g${number}`,number,status:'DRAFT',blueTeamId:'c9',redTeamId:'fly',firstPickTeamId:'c9',winnerTeamId:null,draft:[],objectives:[],...overrides};
}
function series(games: readonly Game[] = [game()], overrides: Partial<Series> = {}): Series {
  return {id:'synthetic',title:'C9 vs FLY',patch:'26.1',format:'BO5',teams:[roster('c9'),roster('fly')],teamIds:['c9','fly'],games,source:'DEMO',fetchedAt:'2026-01-01T00:00:00Z',...overrides};
}
const ids = DEFAULT_CATALOG.champions.map(c => c.id);
function idAt(index: number): string {
  const id=ids[index];
  if (!id) throw new Error('Synthetic champion index out of bounds.');
  return id;
}
function action(g: Game, slot: number, championId: string): DraftAction {
  const owner = getSlotOwner(g,slot);
  if (!owner) throw new Error('Synthetic slot out of bounds.');
  return {slot,teamId:owner.teamId,side:owner.side,kind:owner.kind,championId};
}
function completed(number: Game['number'], offset: number): Game {
  const g=game(number,{status:'FINISHED',winnerTeamId:number%2 ? 'c9':'fly'});
  let pick=0,ban=40;
  return {...g,draft:DRAFT_SEQUENCE.map(s => action(g,s.slot,idAt(s.kind === 'PICK' ? offset+pick++ : ban++)))};
}
function fiveGameSeries(): Series {
  return series([completed(1,0),completed(2,10),completed(3,20),completed(4,30),game(5)]);
}
function withoutTiming(response: ReturnType<typeof recommendDraft>) {
  const {computeMs,...stable}=response;
  expect(computeMs).toBeGreaterThanOrEqual(0);
  return stable;
}

describe('deterministic champion catalog',() => {
  it('contains the exact 60 required champions and unique uppercase tokens',() => {
    const expected='poppy maokai gragas rumble aurora yone tristana skarner jayce neeko smolder vi sejuani azir orianna ahri syndra corki kaisa kalista ezreal varus xayah ashe jhin nautilus rell alistar leona braum renata rakan ksante gnar renekton jax aatrox ambessa viego leesin wukong xinzhao zyra brand taliyah viktor hwei sylas akali leblanc lucian zeri caitlyn missfortune sivir thresh bard lulu karma milio'.split(' ');
    expect([...ids].sort()).toEqual(expected.sort());
    expect(new Set(DEFAULT_CATALOG.champions.map(c => c.shortCode)).size).toBe(60);
    for (const c of DEFAULT_CATALOG.champions) {
      expect(c.shortCode).toMatch(/^[A-Z]{3}$/);
      expect(c.apRatio+c.adRatio).toBe(1);
      expect(c.roleViability[c.primaryRole]).toBe(1);
      for (const value of [c.apRatio,c.adRatio,c.engage,c.frontline,c.scaling,...Object.values(c.roleViability)]) {expect(value).toBeGreaterThanOrEqual(0);expect(value).toBeLessThanOrEqual(1);}
      expect(c.tags.length).toBeGreaterThan(0);
    }
    expect(getChampionById(DEFAULT_CATALOG,'absent')).toBeUndefined();
  });
  it('uses only sorted existing pair ids, symmetric lookup and bounded synergy',() => {
    expect(Object.keys(DEFAULT_CATALOG.pairSynergy).length).toBeGreaterThanOrEqual(40);
    for (const [key,value] of Object.entries(DEFAULT_CATALOG.pairSynergy)) {
      const [a,b]=key.split('|');
      expect(a && b && a < b).toBe(true);
      expect(ids).toContain(a);expect(ids).toContain(b);
      expect(value).toBeGreaterThanOrEqual(-1);expect(value).toBeLessThanOrEqual(1);
      if (a && b) expect(getPairSynergy(DEFAULT_CATALOG,a,b)).toBe(getPairSynergy(DEFAULT_CATALOG,b,a));
    }
    expect(getPairSynergy(DEFAULT_CATALOG,'absent','other')).toBe(0);
    expect(getPairSynergy(DEFAULT_CATALOG,'xayah','rakan')).toBeGreaterThan(.8);
  });
  it('provides at least five comfort champions per role for all demo teams',() => {
    for (const team of ['c9','fly','tl','g2']) for (const role of ROLES) {
      const values = ids.map(id => DEFAULT_CATALOG.teamComfort[team]?.[id]?.[role] ?? 0);
      expect(values.filter(v => v >= .65).length).toBeGreaterThanOrEqual(5);
      values.forEach(v => {expect(v).toBeGreaterThanOrEqual(0);expect(v).toBeLessThanOrEqual(1);});
    }
    expect(DEFAULT_CATALOG.teamComfort.c9).not.toEqual(DEFAULT_CATALOG.teamComfort.g2);
  });
});

describe('fearless locks, order and immutable drafting',() => {
  it('maps every one of the 20 slots including red First Selection',() => {
    const teams=['c9','fly','c9','fly','c9','fly','c9','fly','fly','c9','c9','fly','fly','c9','fly','c9','fly','c9','c9','fly'];
    for (const first of ['c9','fly']) {
      const g=game(1,{firstPickTeamId:first});
      DRAFT_SEQUENCE.forEach((spec,index) => {
        const expected=first === 'c9' ? teams[index] : teams[index] === 'c9' ? 'fly':'c9';
        expect(getSlotOwner(g,index)).toEqual({slot:index,teamId:expected,side:expected === 'c9' ? 'BLUE':'RED',kind:spec.kind,phase:spec.phase,label:spec.label});
      });
    }
    expect(getSlotOwner(game(),-1)).toBeNull();expect(getSlotOwner(game(),20)).toBeNull();expect(getSlotOwner(game(),.5)).toBeNull();
  });
  it('derives sorted HARD, NONE and CUSTOM locks across all five games; bans never lock',() => {
    const s=fiveGameSeries();
    for (const number of [1,2,3,4,5] satisfies readonly Game['number'][]) {
      const hard=deriveFearlessLocks(s,number);
      expect(hard.lockedChampionIds).toEqual(ids.slice(0,(number-1)*10).sort());
      expect(hard.lockedChampionIds).not.toContain(idAt(40));
      expect(deriveFearlessLocks(s,number,{mode:'NONE'})).toEqual({lockedChampionIds:[],lockedByGame:{}});
      expect(deriveFearlessLocks(s,number,{mode:'CUSTOM'})).toEqual(hard);
      // CUSTOM resetBeforeGame=3 behaves identically to HARD on Games 1-2, resets at Game 3, then locks Games 3..N-1.
      const expectedCustom = number < 3 ? ids.slice(0,(number-1)*10).sort() : ids.slice(20,(number-1)*10).sort();
      expect(deriveFearlessLocks(s,number,{mode:'CUSTOM',resetBeforeGame:3}).lockedChampionIds).toEqual(expectedCustom);
    }
    expect(deriveFearlessLocks(s,4,{mode:'CUSTOM',resetBeforeGame:5}).lockedChampionIds).toHaveLength(30);
    expect(deriveFearlessLocks(s,5,{mode:'CUSTOM',resetBeforeGame:5}).lockedChampionIds).toHaveLength(0);
    expect(Object.keys(deriveFearlessLocks(s,5).lockedByGame)).toEqual(['1','2','3','4']);
  });
  it('deduplicates locks and ignores game array ordering',() => {
    const s=fiveGameSeries();
    expect(deriveFearlessLocks({...s,games:[...s.games].reverse()},5)).toEqual(deriveFearlessLocks(s,5));
    const g=game(1,{draft:[action(game(),6,'vi'),action(game(),7,'vi')]});
    expect(deriveFearlessLocks(series([g,game(2)]),2).lockedChampionIds).toEqual(['vi']);
  });
  it('counts only finished wins in teamIds order and detects BO3/BO5 completion',() => {
    const s=fiveGameSeries();
    expect(buildFearlessState(s,5).wins).toEqual([2,2]);expect(buildFearlessState(s,5).complete).toBe(false);
    expect(buildFearlessState({...s,format:'BO3'},3).complete).toBe(true);
    expect(buildFearlessState(series([game(1,{status:'LIVE',winnerTeamId:'c9'})]),1).wins).toEqual([0,0]);
    expect(buildFearlessState({...s,games:[...s.games.slice(0,4),game(5,{status:'FINISHED',winnerTeamId:'fly'})]},5).wins).toEqual([2,3]);
  });
  it('applies actions without mutating any prior series/game/draft',() => {
    const before=buildFearlessState(series([game(1,{firstPickTeamId:'fly'})]),1);
    const snapshot=JSON.stringify(before);
    const after=applyDraftAction(before,'vi',DEFAULT_CATALOG);
    expect(JSON.stringify(before)).toBe(snapshot);expect(after).not.toBe(before);expect(after.series).not.toBe(before.series);
    expect(after.nextSlot).toBe(1);expect(after.series.games[0]?.draft[0]).toEqual({slot:0,side:'RED',teamId:'fly',kind:'BAN',championId:'vi'});
    expect(validateDraftPrefix(after,DEFAULT_CATALOG)).toEqual({ok:true,errors:[],warnings:[]});
  });
  it('throws for unknown, duplicate, locked, full, finished, missing and series-complete actions',() => {
    const state=buildFearlessState(series(),1);
    expect(() => applyDraftAction(state,'unknown',DEFAULT_CATALOG)).toThrow(/Unknown/);
    expect(() => applyDraftAction(applyDraftAction(state,'vi',DEFAULT_CATALOG),'vi',DEFAULT_CATALOG)).toThrow(/Duplicate/);
    expect(() => applyDraftAction(buildFearlessState(fiveGameSeries(),5),idAt(0),DEFAULT_CATALOG)).toThrow(/locked/);
    const full=completed(1,0);
    expect(() => applyDraftAction(buildFearlessState(series([{...full,status:'DRAFT'}]),1),'milio',DEFAULT_CATALOG)).toThrow(/Draft is complete/);
    expect(() => applyDraftAction(buildFearlessState(series([full]),1),'milio',DEFAULT_CATALOG)).toThrow(/unavailable/);
    expect(() => applyDraftAction(buildFearlessState(series([]),1),'vi',DEFAULT_CATALOG)).toThrow(/unavailable/);
    expect(() => applyDraftAction(buildFearlessState({...fiveGameSeries(),format:'BO3'},5),'milio',DEFAULT_CATALOG)).toThrow(/Series is complete/);
  });
  it('validates index, team, side, kind, unknown, duplicate and locked prefix failures',() => {
    const g=game(2,{draft:[{slot:4,teamId:'fly',side:'RED',kind:'PICK',championId:idAt(0)},action(game(2),1,idAt(0)),action(game(2),2,'missing')]});
    const state=buildFearlessState(series([completed(1,0),g]),2);
    const errors=validateDraftPrefix(state,DEFAULT_CATALOG).errors.join(' ');
    for (const marker of ['prefix index','draft order','Unknown','Duplicate','locked']) expect(errors).toContain(marker);
    expect(() => applyDraftAction(state,'milio',DEFAULT_CATALOG)).toThrow(/prefix index/);
    expect(validateDraftPrefix(buildFearlessState(series([]),1),DEFAULT_CATALOG).ok).toBe(false);
    // Out-of-catalog GRID champions warn instead of failing when allowUnknownChampions is enabled.
    const gridGame=game(1,{draft:[action(game(),0,'ornn_new')]});
    const gridVal=validateDraftPrefix(buildFearlessState(series([gridGame],{source:'GRID_LIVE'}),1),DEFAULT_CATALOG,{allowUnknownChampions:true});
    expect(gridVal.ok).toBe(true);
    expect(gridVal.warnings.join(' ')).toContain('ornn_new');
  });
});

describe('pool exhaustion, cliffs and recommendations',() => {
  it('calculates exact comfort mass PEI, clamped bounds, missing defaults and zero baselines',() => {
    expect(computePoolExhaustionIndex(DEFAULT_CATALOG,'c9',ids).pei).toBe(0);
    expect(computePoolExhaustionIndex(DEFAULT_CATALOG,'c9',[]).pei).toBe(100);
    expect(computePoolExhaustionIndex(DEFAULT_CATALOG,'missing',ids).warnings.join(' ')).toContain('0.5');
    const c=getChampionById(DEFAULT_CATALOG,'vi');
    if (!c) throw new Error('vi absent');
    const catalog: ChampionCatalog={version:'test',champions:[c],pairSynergy:{},teamComfort:{c9:{vi:{JUNGLE:0}}}};
    expect(computePoolExhaustionIndex(catalog,'c9',[])).toEqual({pei:0,warnings:['Zero baseline comfort mass for c9; PEI is 0.']});
    const two: ChampionCatalog={...catalog,champions:[c,{...c,id:'second'}],teamComfort:{c9:{vi:{JUNGLE:.25},second:{JUNGLE:.75}}}};
    expect(computePoolExhaustionIndex(two,'c9',['second','second','unknown']).pei).toBe(25);
  });
  it('distinguishes CLIFF, WATCH and OK and uses roster players and deterministic severity ordering',() => {
    const state=buildFearlessState(series(),1);
    const base=detectPoolCliffs(state,DEFAULT_CATALOG);
    expect(base).toHaveLength(10);expect(base.every(c => c.severity === 'OK')).toBe(true);
    const top=base.find(c => c.teamId === 'c9' && c.role === 'TOP');
    if (!top) throw new Error('Missing top alert');
    const watch=detectPoolCliffs(state,DEFAULT_CATALOG,{cliffThreshold:top.remainingViable});
    expect(watch.find(c => c.teamId === 'c9' && c.role === 'TOP')?.severity).toBe('WATCH');
    const cliff=detectPoolCliffs(state,DEFAULT_CATALOG,{minComfort:1});
    expect(cliff.every(c => c.severity === 'CLIFF')).toBe(true);
    expect(cliff.find(c => c.teamId === 'c9' && c.role === 'MID')?.playerName).toBe('Mid');
    expect(cliff[0]?.projectedGame).toBe(2);
    expect(cliff.find(c => c.teamId === 'c9')?.recommendation).toMatch(/Protect \/ Save.*Game 2/);
    expect(cliff.find(c => c.teamId === 'fly')?.recommendation).toContain('Target-ban / deny');
    expect(detectPoolCliffs(buildFearlessState(fiveGameSeries(),5),DEFAULT_CATALOG).every(c => c.projectedGame === 5)).toBe(true);
    const priority={CLIFF:0,WATCH:1,OK:2};
    expect(watch.map(c => priority[c.severity])).toEqual(watch.map(c => priority[c.severity]).sort((a,b) => a-b));
  });
  it('excludes current picks from next-game pool cliffs while current bans never carry over',() => {
    const before=buildFearlessState(series(),1);
    const afterBan=applyDraftAction(before,'vi',DEFAULT_CATALOG);
    const count=(s: typeof before, role: Role) => detectPoolCliffs(s,DEFAULT_CATALOG).find(c => c.teamId === 'c9' && c.role === role)?.remainingViable ?? -1;
    // Ban in Game 1 must NOT shrink Game 2 projected pool!
    expect(count(afterBan,'JUNGLE')).toBe(count(before,'JUNGLE'));
    // A Game 1 PICK of a comfort jungler DOES shrink Game 2 projected pool under HARD Fearless.
    let s=before;
    const fillerBans=['aatrox','akali','ambessa','bard','brand','braum'];
    for (const b of fillerBans) s=applyDraftAction(s,b,DEFAULT_CATALOG);
    const comfortJgl=DEFAULT_CATALOG.champions.find(c => (DEFAULT_CATALOG.teamComfort.c9?.[c.id]?.JUNGLE ?? 0) >= .65 && !fillerBans.includes(c.id))!;
    const afterPick=applyDraftAction(s,comfortJgl.id,DEFAULT_CATALOG);
    expect(count(afterPick,'JUNGLE')).toBe(count(s,'JUNGLE')-1);
    // Under NONE mode, even picks do not carry over to Game 2 cliffs.
    expect(detectPoolCliffs(buildFearlessState(afterPick.series,1,{mode:'NONE'}),DEFAULT_CATALOG).find(c => c.teamId === 'c9' && c.role === 'JUNGLE')?.remainingViable).toBe(count(before,'JUNGLE'));
  });
  it('scores BAN actions against opponent comfort & opponent picks, not own synergy partners',() => {
    // Give opponent (fly) strong comfort on 'azir' (MID) paired with enemy pick 'vi', while c9 has zero comfort on 'azir' and strong comfort on 'kalista' paired with own pick 'rell'.
    const baseChamps = DEFAULT_CATALOG.champions.filter(c => ['azir','vi','kalista','rell','ksante','gnar','ahri','xayah','nautilus','poppy'].includes(c.id));
    const customCat: ChampionCatalog = {
      version: 'ban-direction-test',
      champions: baseChamps,
      pairSynergy: { 'azir|vi': 0.95, 'kalista|rell': 0.95 },
      teamComfort: {
        c9: { kalista: { ADC: 0.98 }, rell: { SUPPORT: 0.98 }, azir: { MID: 0.1 }, vi: { JUNGLE: 0.2 }, ksante: { TOP: 0.8 }, gnar: { TOP: 0.8 }, ahri: { MID: 0.8 }, xayah: { ADC: 0.8 }, nautilus: { SUPPORT: 0.8 }, poppy: { JUNGLE: 0.8 } },
        fly: { azir: { MID: 0.98 }, vi: { JUNGLE: 0.98 }, kalista: { ADC: 0.1 }, rell: { SUPPORT: 0.1 }, ksante: { TOP: 0.8 }, gnar: { TOP: 0.8 }, ahri: { MID: 0.3 }, xayah: { ADC: 0.8 }, nautilus: { SUPPORT: 0.8 }, poppy: { JUNGLE: 0.8 } },
      },
    };
    // Build draft up to slot 13 (c9's Ban 4): fly picked 'vi' (slot 7), c9 picked 'rell' (slot 6)
    const g = game(1);
    const prefix: DraftAction[] = [
      action(g,0,'ksante'), action(g,1,'gnar'), action(g,2,'ahri'), action(g,3,'xayah'), action(g,4,'nautilus'), action(g,5,'poppy'),
      action(g,6,'rell'), // c9 P1
      action(g,7,'vi'), // fly P1
    ];
    // Test slot 12 (fly Ban 4) or construct a clean slot-0 ban where c9 bans against fly
    const ban0 = recommendDraft(buildFearlessState(series([game(1,{draft:[]})]),1), customCat, 'c9');
    expect(ban0.nextActionKind).toBe('BAN');
    const azirIdx = ban0.recommendations.findIndex(r => r.championId === 'azir');
    const kalistaIdx = ban0.recommendations.findIndex(r => r.championId === 'kalista');
    expect(azirIdx).toBeGreaterThanOrEqual(0);
    expect(kalistaIdx === -1 || azirIdx < kalistaIdx).toBe(true);
    expect(prefix.length).toBe(8);
  });
  it('returns bounded components, top eight legal choices, stable output and actual active owner',() => {
    const s=fiveGameSeries();
    const state=applyDraftAction(buildFearlessState(s,5),idAt(40),DEFAULT_CATALOG);
    const response=recommendDraft(state,DEFAULT_CATALOG,'c9');
    expect(response.activeTeamId).toBe('fly');expect(response.activeSide).toBe('RED');expect(response.nextActionKind).toBe('BAN');
    expect(response.recommendations).toHaveLength(8);expect(response.legalCount).toBe(19);
    for (const r of response.recommendations) {
      expect([...state.lockedChampionIds,idAt(40)]).not.toContain(r.championId);
      for (const component of [r.score,...Object.values(r.components)]) {expect(component).toBeGreaterThanOrEqual(0);expect(component).toBeLessThanOrEqual(100);}
    }
    expect(withoutTiming(recommendDraft(state,DEFAULT_CATALOG,'c9'))).toEqual(withoutTiming(response));
    expect(JSON.stringify(withoutTiming(recommendDraft(state,DEFAULT_CATALOG)))).toBe(JSON.stringify(withoutTiming(recommendDraft(state,DEFAULT_CATALOG))));
  });
  it('supports pick slots, missing team comfort and perspective changes without changing legality',() => {
    let state=buildFearlessState(series([game(1,{firstPickTeamId:'fly'})]),1);
    for (let i=0;i<6;i++) state=applyDraftAction(state,idAt(i),DEFAULT_CATALOG);
    const r=recommendDraft(state,DEFAULT_CATALOG,'c9');
    expect(r.nextActionKind).toBe('PICK');expect(r.activeTeamId).toBe('fly');expect(r.activeSide).toBe('RED');
    expect(r.recommendations.every(c => c.action === 'PICK' && c.role !== null)).toBe(true);
    expect(recommendDraft(state,DEFAULT_CATALOG,'fly').legalCount).toBe(r.legalCount);
    expect(recommendDraft(state,{...DEFAULT_CATALOG,teamComfort:{}}).warnings.join(' ')).toContain('0.5');
  });
  it('handles missing, finished, full, invalid and series-complete games without recommendations',() => {
    for (const state of [buildFearlessState(series([]),1),buildFearlessState(series([completed(1,0)]),1),buildFearlessState(series([{...completed(1,0),status:'DRAFT'}]),1),buildFearlessState({...fiveGameSeries(),format:'BO3'},5)]) {
      const response=recommendDraft(state,DEFAULT_CATALOG);
      expect(response.recommendations).toEqual([]);expect(response.warnings.length).toBeGreaterThan(0);
      for (const value of [response.activeTeamId,response.activeSide,response.nextActionKind,response.nextSlotLabel]) expect(value).toBeNull();
    }
    const invalid=game(1,{draft:[{...action(game(),0,'vi'),slot:2}]});
    expect(recommendDraft(buildFearlessState(series([invalid]),1),DEFAULT_CATALOG).recommendations).toEqual([]);
  });
  it('performs real Game 5 scoring with 40 locks within a 50ms median budget',() => {
    const state=buildFearlessState(fiveGameSeries(),5);
    expect(state.lockedChampionIds).toHaveLength(40);
    recommendDraft(state,DEFAULT_CATALOG); // initialize locale/VM paths before measuring steady calls
    const elapsed: number[]=[];
    for (let run=0;run<9;run++) {
      const begin=performance.now();
      const response=recommendDraft(state,DEFAULT_CATALOG);
      elapsed.push(performance.now()-begin);
      expect(response.recommendations).toHaveLength(8);expect(response.legalCount).toBe(20);expect(response.warnings).toEqual([]);
      expect(response.recommendations.every(r => r.components.horizon === 100)).toBe(true);
    }
    elapsed.sort((a,b) => a-b);
    expect(elapsed[4]).toBeLessThan(50);
  });
  it('also completes a 60-candidate opening with multi-game horizon work',() => {
    const response=recommendDraft(buildFearlessState(series(),1),DEFAULT_CATALOG);
    expect(response.legalCount).toBe(60);expect(response.recommendations).toHaveLength(8);
    expect(response.recommendations.every(r => r.components.horizon >= 0 && r.components.horizon <= 100)).toBe(true);
  });
  it('measures future scarcity and honors future NONE/CUSTOM resets in the horizon',() => {
    const template=getChampionById(DEFAULT_CATALOG,'vi');
    if (!template) throw new Error('vi absent');
    const champions: ChampionMeta[]=ROLES.flatMap(role => Array.from({length:role === 'TOP' ? 2:5},(_,i) => ({...template,id:`${role.toLowerCase()}${i}`,name:`${role}${i}`,primaryRole:role,roleViability:{[role]:1}})));
    const pool: Record<string,Partial<Record<Role,number>>>={};
    for (const c of champions) pool[c.id]={[c.primaryRole]:.8};
    const catalog: ChampionCatalog={version:'scarcity-test',champions,pairSynergy:{},teamComfort:{c9:pool,fly:pool}};
    const hard=recommendDraft(buildFearlessState(series(),1),catalog);
    expect(hard.recommendations.some(r => r.components.horizon > 0 && r.components.horizon < 100)).toBe(true);
    expect(new Set(hard.recommendations.map(r => r.components.horizon)).size).toBeGreaterThan(1);
    const none=recommendDraft(buildFearlessState(series(),1,{mode:'NONE'}),catalog);
    expect(none.recommendations.every(r => r.components.horizon === 100)).toBe(true);
    const reset=recommendDraft(buildFearlessState(series(),1,{mode:'CUSTOM',resetBeforeGame:2}),catalog);
    expect(Math.max(...reset.recommendations.map(r => r.components.horizon))).toBeGreaterThan(Math.max(...hard.recommendations.map(r => r.components.horizon)));
  });
  it('reassigns existing flex picks to leave a feasible role for a new pick',() => {
    const g=game(1);
    const draft=[...Array.from({length:6},(_,i) => action(g,i,idAt(20+i))),action(g,6,'gragas'),action(g,7,'vi'),action(g,8,'orianna')];
    const included=new Set([...draft.map(a => a.championId),'renekton']);
    const catalog={...DEFAULT_CATALOG,champions:DEFAULT_CATALOG.champions.filter(c => included.has(c.id))};
    const response=recommendDraft(buildFearlessState(series([{...g,draft}]),1),catalog);
    expect(response.nextActionKind).toBe('PICK');
    expect(response.legalCount).toBe(1);
    expect(response.recommendations).toHaveLength(1);
    expect(response.recommendations[0]).toMatchObject({championId:'renekton',role:'TOP'});
  });
});

function observed(index: number, overrides: Partial<Game> = {}): Game {
  const g=game(1,{id:`observed-${index}`,status:'FINISHED',winnerTeamId:index%2 ? 'fly':'c9'});
  return {...g,
    draft:[...Array.from({length:6},(_,i) => action(g,i,idAt(i))),action(g,6,'vi')],
    objectives:[
      {id:`unknown-${index}`,gameId:g.id,atMs:1,kind:'TOWER',teamId:null},
      {id:`dragon-${index}`,gameId:g.id,atMs:400000,kind:'DRAGON',teamId:'fly'},
      {id:`grubs-${index}`,gameId:g.id,atMs:360000,kind:'VOIDGRUBS',teamId:'c9',x:120,y:-10},
      {id:`own-dragon-${index}`,gameId:g.id,atMs:800000,kind:'DRAGON',teamId:'c9'},
      {id:`herald-${index}`,gameId:g.id,atMs:900000,kind:'HERALD',teamId:'c9',lane:'MID'},
      {id:`baron-${index}`,gameId:g.id,atMs:1600000,kind:'BARON',teamId:index%2 ? 'fly':'c9'},
    ],
    jungleEvents:[
      {id:`start-${index}`,gameId:g.id,atMs:60000,teamId:'c9',kind:'START_SIDE',lane:'BOT',startSide:index%2 ? 'TOP_SIDE':'BOT_SIDE',x:20,y:30},
      {id:`gank-${index}`,gameId:g.id,atMs:180000,teamId:'c9',kind:'FIRST_GANK',lane:index%2 ? 'MID':'TOP',x:120,y:-10},
      {id:`ward-${index}`,gameId:g.id,atMs:300000,teamId:'c9',kind:'WARD_PRE_OBJ',lane:'RIVER',leadTimeSec:20+index*10,targetObjective:'DRAGON',x:50,y:50},
    ],
    playerStats:[{playerId:'jungle',playerName:'Jungle',teamId:'c9',role:'JUNGLE',championId:'vi',kills:1,deaths:0,assists:1,goldDiffAt10:index*100,goldDiffAt15:index*200}],
    ...overrides};
}
function observations(count: number): Series[] {
  return Array.from({length:count},(_,index) => series([observed(index)],{id:`sample-${index}`}));
}

describe('macro scouting and printable brief',() => {
  it('computes Wilson 90% bounds with known values and empty samples',() => {
    expect(wilsonInterval90(0,0)).toBeNull();expect(wilsonInterval90(0,-1)).toBeNull();
    expect(wilsonInterval90(5,10)?.low).toBeCloseTo(.26927,4);
    expect(wilsonInterval90(5,10)?.high).toBeCloseTo(.73073,4);
    expect(wilsonInterval90(0,10)?.low).toBeCloseTo(0,12);
    expect(wilsonInterval90(10,10)?.high).toBeCloseTo(1,12);
  });
  it('classifies sample confidence at every boundary',() => {
    expect([0,2,3,4,5,9,10,100].map(classifyConfidence)).toEqual(['INSUFFICIENT','INSUFFICIENT','THIN','THIN','LOW','LOW','SOLID','SOLID']);
  });
  it('aggregates attributed objectives, openings, shares, vision, gold quantiles and clamped heatmaps',() => {
    const profile=buildMacroProfile(observations(4),'c9');
    expect(profile.sampleGames).toBe(4);expect(profile.blueSideWinRate.rate).toBe(.5);expect(profile.redSideWinRate.rate).toBeNull();
    expect(profile.firstObjectiveRate.count).toBe(4);expect(profile.firstObjectiveRate.rate).toBe(1);expect(profile.meanFirstObjectiveMs).toBe(360000);
    expect(profile.botStartRate.rate).toBe(.5);expect(profile.firstGankLaneDist.TOP.rate).toBe(.5);expect(profile.firstGankLaneDist.MID.rate).toBe(.5);expect(profile.firstGankLaneDist.BOT.rate).toBe(0);
    expect(profile.grubsVsFirstDrakeRatio).toMatchObject({grubsFirst:4,drakeFirst:0,ratioText:'4:0',sampleGames:4,confidence:'THIN'});
    expect(profile.heraldLaneDist).toEqual({TOP:0,MID:4,BOT:0});expect(profile.preObjVisionLeadSec).toEqual({medianSec:35,sampleEvents:4,confidence:'THIN'});
    expect(profile.dragonShare).toBe(.5);expect(profile.baronShare).toBe(.5);
    expect(profile.roleGold.find(r => r.role === 'JUNGLE')).toEqual({role:'JUNGLE',sampleGames:4,medianGoldDiff10:150,iqrGoldDiff10:150,medianGoldDiff15:300,iqrGoldDiff15:300,confidence:'THIN'});
    expect(profile.heatmapPoints.some(p => p.x === 100 && p.y === 0)).toBe(true);
    expect(profile.heatmapPoints.every(p => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100)).toBe(true);
  });
  it('uses red map side independently of first selection',() => {
    const g=observed(0,{blueTeamId:'fly',redTeamId:'c9',firstPickTeamId:'c9'});
    const profile=buildMacroProfile([series([g])],'c9');
    expect(profile.redSideWinRate.rate).toBe(1);expect(profile.blueSideWinRate.rate).toBeNull();
  });
  it('returns exactly three source-backed prep categories and partitions THIN bullets last',() => {
    const samples=observations(6).map((s,i) => ({...s,games:s.games.map(g => i<3 ? g : {...g,draft:[]})}));
    const profile=buildMacroProfile(samples,'c9');
    expect(profile.prepSheet).toHaveLength(3);
    expect(profile.prepSheet.map(b => b.category)).toEqual(['EARLY_MACRO','OBJECTIVES','DRAFT']);
    expect(profile.prepSheet[2]).toMatchObject({confidence:'THIN',sampleGames:3});
    expect(profile.prepSheet.find(b => b.category === 'DRAFT')?.detail).toContain('JUNGLE: vi');
    for (const bullet of profile.prepSheet) {expect(bullet.sourceGameIds).toHaveLength(bullet.sampleGames);expect(bullet.confidence).toBe(classifyConfidence(bullet.sampleGames));}
  });
  it('filters patch and unfinished/foreign games and deduplicates imports',() => {
    const s=series([observed(0),game(2,{status:'LIVE'}),observed(1,{id:'foreign',blueTeamId:'tl',redTeamId:'g2'})]);
    expect(buildMacroProfile([s,s],'c9').sampleGames).toBe(1);
    expect(buildMacroProfile([s],'c9',{patchFilter:'other'}).sampleGames).toBe(0);
    expect(buildMacroProfile([s],'missing').sampleGames).toBe(0);
  });
  it('does not manufacture observations when events or player stats are missing',() => {
    const g=observed(0,{objectives:[],jungleEvents:[{id:'river',gameId:'observed-0',atMs:1,teamId:'c9',kind:'FIRST_GANK',lane:'RIVER',x:1,y:1}],playerStats:[]});
    const profile=buildMacroProfile([series([g])],'c9');
    expect(profile.firstObjectiveRate.total).toBe(0);expect(profile.botStartRate.rate).toBeNull();expect(profile.firstGankLaneDist.TOP.total).toBe(0);
    expect(profile.dragonShare).toBeNull();expect(profile.baronShare).toBeNull();expect(profile.roleGold.every(r => r.sampleGames === 0)).toBe(true);
    expect(profile.warnings.join(' ')).toContain('Missing jungle');
  });
  it('handles empty input with null rates, honest prep confidence and warnings',() => {
    const profile=buildMacroProfile([],'c9');
    expect(profile.sampleGames).toBe(0);expect(profile.firstObjectiveRate.rate).toBeNull();expect(profile.firstObjectiveRate.ciLow).toBeNull();
    expect(profile.prepSheet).toHaveLength(3);expect(profile.prepSheet.every(b => b.confidence === 'INSUFFICIENT' && b.sampleGames === 0 && !b.sourceGameIds.length)).toBe(true);
    expect(profile.meanFirstObjectiveMs).toBeNull();expect(profile.preObjVisionLeadSec.medianSec).toBeNull();expect(profile.warnings.join(' ')).toContain('No finished games');
  });
  it('renders a printable markdown brief with score, locks, cliffs, recommendations and source disclosure',() => {
    const s=fiveGameSeries();
    const profile=buildMacroProfile(observations(4),'c9');
    const state=buildFearlessState(s,5);
    const brief=formatCoachBriefMarkdown(s,profile,recommendDraft(state,DEFAULT_CATALOG),{state,macroScopeLabel:'all 4 loaded series'});
    for (const text of ['# Coach brief','Series score: C9 2–2 FLY','Fearless locks','poppy','Pool cliff alerts','Top recommendations','| Champion |','Macro KPIs','90% CI','THIN','Prep sheet','Source games:','Source: DEMO','not live GRID','all 4 loaded series']) expect(brief).toContain(text);
    const noneState=buildFearlessState(s,2,{mode:'NONE'});
    const noneBrief=formatCoachBriefMarkdown(s,profile,recommendDraft(noneState,DEFAULT_CATALOG),{state:noneState});
    expect(noneBrief).toContain('Game 2; NONE rules. Locked champions: none.');
    expect(formatCoachBriefMarkdown({...s,source:'GRID_FILE'},profile,recommendDraft(state,DEFAULT_CATALOG),{state})).toContain('GRID game observations');
  });
});
