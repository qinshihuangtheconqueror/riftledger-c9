import type { ChampionCatalog, ChampionId, ChampionMeta, Role } from '../domain/types.js';

type Seed = readonly [string, string, string, Role, number, number, number, number, readonly Role[]];
// apRatio, engage, frontline, scaling; secondary roles retain meaningful viability.
const seeds: readonly Seed[] = [
  ['poppy','Poppy','POP','JUNGLE',.2,.85,.9,.5,['TOP','SUPPORT']],
  ['maokai','Maokai','MAO','JUNGLE',.85,.95,1,.6,['TOP','SUPPORT']],
  ['gragas','Gragas','GRA','TOP',.85,.8,.75,.6,['JUNGLE','MID']],
  ['rumble','Rumble','RUM','TOP',.95,.65,.45,.7,['JUNGLE','MID']],
  ['aurora','Aurora','AUR','MID',.95,.7,.15,.85,['TOP']],
  ['yone','Yone','YON','MID',.25,.8,.4,.95,['TOP']],
  ['tristana','Tristana','TRI','MID',.1,.4,.1,.95,['ADC']],
  ['skarner','Skarner','SKA','JUNGLE',.2,1,1,.65,['TOP']],
  ['jayce','Jayce','JAY','TOP',.1,.2,.35,.7,['MID']],
  ['neeko','Neeko','NEE','MID',.95,.95,.3,.65,['SUPPORT']],
  ['smolder','Smolder','SMO','ADC',.25,.1,.1,1,['MID','TOP']],
  ['vi','Vi','VIX','JUNGLE',.05,1,.75,.6,[]],
  ['sejuani','Sejuani','SEJ','JUNGLE',.7,1,1,.6,['TOP']],
  ['azir','Azir','AZI','MID',.95,.6,.1,1,[]],
  ['orianna','Orianna','ORI','MID',.95,.65,.1,.95,[]],
  ['ahri','Ahri','AHR','MID',.95,.7,.15,.65,[]],
  ['syndra','Syndra','SYN','MID',.95,.45,.1,.9,[]],
  ['corki','Corki','COR','MID',.2,.15,.1,.95,['ADC']],
  ['kaisa',"Kai'Sa",'KAI','ADC',.4,.5,.1,.95,[]],
  ['kalista','Kalista','KAL','ADC',.05,.75,.1,.6,[]],
  ['ezreal','Ezreal','EZR','ADC',.2,.1,.1,.8,[]],
  ['varus','Varus','VAR','ADC',.3,.65,.1,.85,['MID']],
  ['xayah','Xayah','XAY','ADC',.05,.2,.1,.95,[]],
  ['ashe','Ashe','ASH','ADC',.05,.9,.1,.8,['SUPPORT']],
  ['jhin','Jhin','JHI','ADC',.05,.6,.1,.8,[]],
  ['nautilus','Nautilus','NAU','SUPPORT',.75,1,.95,.45,[]],
  ['rell','Rell','REL','SUPPORT',.9,1,.95,.5,['JUNGLE']],
  ['alistar','Alistar','ALI','SUPPORT',.8,1,1,.5,[]],
  ['leona','Leona','LEO','SUPPORT',.8,1,1,.45,[]],
  ['braum','Braum','BRA','SUPPORT',.5,.5,1,.7,[]],
  ['renata','Renata Glasc','REN','SUPPORT',.9,.55,.2,.9,[]],
  ['rakan','Rakan','RAK','SUPPORT',.9,1,.65,.7,[]],
  ['ksante',"K'Sante",'KSA','TOP',.05,.8,1,.85,[]],
  ['gnar','Gnar','GNA','TOP',.2,.9,.75,.8,[]],
  ['renekton','Renekton','RNT','TOP',.05,.75,.85,.45,[]],
  ['jax','Jax','JAX','TOP',.3,.55,.7,1,[]],
  ['aatrox','Aatrox','AAT','TOP',.05,.65,.85,.8,[]],
  ['ambessa','Ambessa','AMB','TOP',.05,.8,.65,.85,['MID']],
  ['viego','Viego','VIE','JUNGLE',.1,.6,.5,.9,[]],
  ['leesin','Lee Sin','LEE','JUNGLE',.05,.8,.55,.45,[]],
  ['wukong','Wukong','WUK','JUNGLE',.05,.95,.7,.75,['TOP']],
  ['xinzhao','Xin Zhao','XIN','JUNGLE',.1,.8,.8,.55,[]],
  ['zyra','Zyra','ZYR','JUNGLE',.95,.5,.1,.75,['SUPPORT']],
  ['brand','Brand','BRD','JUNGLE',.95,.4,.1,.85,['SUPPORT','MID']],
  ['taliyah','Taliyah','TAL','MID',.95,.65,.1,.85,['JUNGLE']],
  ['viktor','Viktor','VIK','MID',.95,.25,.1,.95,[]],
  ['hwei','Hwei','HWE','MID',.95,.4,.1,.9,[]],
  ['sylas','Sylas','SYL','MID',.95,.75,.6,.8,['TOP']],
  ['akali','Akali','AKA','MID',.85,.55,.25,.8,['TOP']],
  ['leblanc','LeBlanc','LEB','MID',.95,.5,.1,.7,[]],
  ['lucian','Lucian','LUC','ADC',.05,.35,.1,.6,['MID']],
  ['zeri','Zeri','ZER','ADC',.1,.2,.1,1,[]],
  ['caitlyn','Caitlyn','CAI','ADC',.05,.15,.1,.85,[]],
  ['missfortune','Miss Fortune','MIS','ADC',.1,.3,.1,.75,[]],
  ['sivir','Sivir','SIV','ADC',.05,.45,.1,.95,[]],
  ['thresh','Thresh','THR','SUPPORT',.6,.9,.7,.65,[]],
  ['bard','Bard','BAR','SUPPORT',.8,.8,.4,.8,[]],
  ['lulu','Lulu','LUL','SUPPORT',.95,.2,.1,.95,[]],
  ['karma','Karma','KAR','SUPPORT',.95,.3,.2,.6,['MID','TOP']],
  ['milio','Milio','MIL','SUPPORT',.95,.1,.1,.95,[]],
];

const champions: readonly ChampionMeta[] = seeds.map(([id,name,shortCode,primaryRole,apRatio,engage,frontline,scaling,secondary]) => ({
  id,name,shortCode,primaryRole,apRatio,adRatio:1-apRatio,engage,frontline,scaling,
  roleViability: { [primaryRole]:1, ...Object.fromEntries(secondary.map(role => [role,.72])) },
  tags: [apRatio >= .6 ? 'MAGIC' : 'PHYSICAL', ...(engage >= .75 ? ['ENGAGE'] : []), ...(frontline >= .7 ? ['FRONTLINE'] : []), ...(scaling >= .85 ? ['SCALING'] : [])],
}));

// Explicit pair values are editorial demo priors, not measured win-rate claims.
const pairSynergy: Readonly<Record<string, number>> = {
  'rakan|xayah':.98,'kalista|renata':.95,'orianna|vi':.9,'lucian|milio':.92,
  'lulu|zeri':.94,'kaisa|nautilus':.9,'kalista|nautilus':.86,'kalista|rell':.88,
  'alistar|kaisa':.8,'kaisa|rell':.86,'ashe|braum':.82,'braum|ezreal':.75,
  'jhin|leona':.8,'jhin|nautilus':.78,'caitlyn|karma':.8,'caitlyn|milio':.85,
  'missfortune|rell':.9,'leona|missfortune':.87,'milio|sivir':.8,
  'ahri|vi':.9,'ahri|wukong':.8,'orianna|wukong':.94,'neeko|wukong':.85,
  'rumble|sejuani':.88,'rumble|skarner':.9,'orianna|skarner':.9,
  'jayce|maokai':.83,'jayce|sejuani':.8,'renekton|taliyah':.88,
  'renekton|sejuani':.86,'jax|sejuani':.84,'sejuani|yone':.88,
  'maokai|varus':.84,'poppy|smolder':.82,'braum|smolder':.8,
  'lulu|smolder':.82,'milio|zeri':.86,'lulu|viego':.75,'viego|yone':.77,
  'aurora|viego':.82,'ambessa|sejuani':.81,'azir|vi':.8,'azir|poppy':.75,
  'gragas|orianna':.85,'gragas|yone':.7,'brand|renekton':.7,'syndra|xinzhao':.76,
  'leblanc|leesin':.82,'gnar|wukong':.85,'bard|ezreal':.7,'hwei|varus':.76,
  'akali|sejuani':.84,'aatrox|maokai':.8,'alistar|kalista':.9,
};

// Team comfort is deterministic demo scouting data. Each team has a realistic pro comfort
// pool of 6-7 comfort picks (>= 0.65) per role, while other viable champions sit at 0.44-0.62
// so Hard Fearless lockouts in Games 3-5 naturally produce authentic pool cliffs.
const teamComfort: Record<string, Record<string, Partial<Record<Role, number>>>> = {};
const byPrimaryRole: Record<Role, ChampionMeta[]> = { TOP: [], JUNGLE: [], MID: [], ADC: [], SUPPORT: [] };
for (const c of champions) byPrimaryRole[c.primaryRole].push(c);

for (const [teamIndex, teamId] of ['c9', 'fly', 'tl', 'g2'].entries()) {
  const pool: Record<string, Partial<Record<Role, number>>> = {};
  const comfortRank = new Map<string, boolean>();
  for (const role of ['TOP', 'JUNGLE', 'MID', 'ADC', 'SUPPORT'] as const) {
    const group = byPrimaryRole[role];
    const ranked = [...group].sort(
      (a, b) =>
        ((champions.indexOf(b) * 13 + teamIndex * 17) % 31) -
        ((champions.indexOf(a) * 13 + teamIndex * 17) % 31) || a.id.localeCompare(b.id, 'en'),
    );
    ranked.forEach((c, pos) => comfortRank.set(`${c.id}:${role}`, pos < 6));
  }
  champions.forEach((champion, index) => {
    const comfort: Partial<Record<Role, number>> = {};
    for (const [role, viability] of Object.entries(champion.roleViability)) {
      if (role === 'TOP' || role === 'JUNGLE' || role === 'MID' || role === 'ADC' || role === 'SUPPORT') {
        const isCore = comfortRank.get(`${champion.id}:${role}`) === true;
        const base = isCore
          ? 0.72 + ((index * 7 + teamIndex * 11) % 24) / 100
          : 0.45 + ((index * 5 + teamIndex * 13) % 17) / 100;
        comfort[role] = Math.round(Math.min(1, base * viability) * 100) / 100;
      }
    }
    pool[champion.id] = comfort;
  });
  teamComfort[teamId] = pool;
}

export const DEFAULT_CATALOG: ChampionCatalog = { version:'demo-60-v1',champions,pairSynergy,teamComfort };
export function getChampionById(catalog: ChampionCatalog, id: ChampionId): ChampionMeta | undefined {
  return catalog.champions.find(champion => champion.id === id);
}
export function getPairSynergy(catalog: ChampionCatalog, a: ChampionId, b: ChampionId): number {
  return catalog.pairSynergy[a < b ? `${a}|${b}` : `${b}|${a}`] ?? 0;
}
