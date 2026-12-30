/**
 * RiftLedger // Cloud9 Coach War Room — Frontend Controller.
 * Strict DOM textContent construction (zero innerHTML XSS), talks exclusively to /api/*
 * so GRID_API_KEY never touches client code.
 */
import { DRAFT_SEQUENCE } from '../src/domain/constants.js';
import type {
  ApiEnvelope,
  ApiErrorEnvelope,
  ChampionCatalog,
  ChampionId,
  ChampionMeta,
  DraftAction,
  FearlessRuleset,
  Game,
  MacroProfile,
  RecommendResponse,
  Role,
  Series,
  TeamId,
} from '../src/domain/types.js';

interface DemoPayload {
  seriesList: Series[];
  catalog: ChampionCatalog;
  sampleGridJson: string;
  sampleGridJsonl: string;
}

interface HealthPayload {
  ok: boolean;
  service: string;
  mode: 'live' | 'demo';
  hasGridKey: boolean;
  /** Optional so an older backend without STL support still renders as "unknown". */
  hasStlDataDir?: boolean;
}

/** Row shape of GET /api/stl/series (official Cloud9 STL GRID Data Starter, read server-side). */
interface StlSeriesItem {
  seriesId: string;
  event: string;
  stage: string;
  scheduledStart: string;
  teams: string;
  gameCount: number;
  validGameCount: number;
  hasFeedFile: boolean;
}

interface StlSeriesListPayload {
  items: StlSeriesItem[];
}

interface StlLoadPayload {
  series: Series;
  usedFeedStream: boolean;
  parsedEvents: number;
}

const STL_NOT_CONFIGURED_CODE = 'STL_DATA_NOT_CONFIGURED';
const STL_LIST_LIMIT = 200;

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

let seriesList: Series[] = [];
let catalog: ChampionCatalog | null = null;
let sampleGridJson = '';
let sampleGridJsonl = '';
let activeSeriesId = '';
let activeGameNumber: 1 | 2 | 3 | 4 | 5 = 1;
let activeRuleset: FearlessRuleset = { mode: 'HARD' };
let scoutTeamId: TeamId = '';
let activeRoleFilter: 'ALL' | Role = 'ALL';
let searchTerm = '';
let maxMinute = 35;

let lastRecommend: RecommendResponse | null = null;
let lastMacro: MacroProfile | null = null;
let lastWarnings: readonly string[] = [];
let lastFetchedAt = '';
let serverMode: 'live' | 'demo' = 'demo';
let recommendSeq = 0;
let macroSeq = 0;
let recLoading = false;
let uiErrorBanner = '';
/** null = unknown (healthz unreachable or backend predates STL support). */
let stlConfigured: boolean | null = null;
let stlItems: StlSeriesItem[] = [];
let stlBusy = false;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function activeSeries(): Series | undefined {
  return seriesList.find((s) => s.id === activeSeriesId) ?? seriesList[0];
}

function activeGame(): Game | undefined {
  const s = activeSeries();
  return s?.games.find((g) => g.number === activeGameNumber) ?? s?.games[0];
}

function championMeta(id: ChampionId): ChampionMeta | undefined {
  return catalog?.champions.find((c) => c.id === id);
}

function formatChampionLabel(id: ChampionId): string {
  const meta = championMeta(id);
  if (meta) return meta.name;
  return id.length > 0 ? id.charAt(0).toUpperCase() + id.slice(1) : id;
}

function deriveLocalLocks(series: Series, gameNum: number, ruleset: FearlessRuleset): {
  lockedSet: Set<ChampionId>;
  byGame: Map<number, ChampionId[]>;
} {
  const lockedSet = new Set<ChampionId>();
  const byGame = new Map<number, ChampionId[]>();
  if (ruleset.mode === 'NONE') return { lockedSet, byGame };
  const resetAt = ruleset.mode === 'CUSTOM' ? (ruleset.resetBeforeGame ?? 99) : 99;
  const startGame = gameNum >= resetAt ? resetAt : 1;
  for (const g of series.games) {
    if (g.number < startGame || g.number >= gameNum) continue;
    const picks = g.draft.filter((a) => a.kind === 'PICK').map((a) => a.championId);
    if (picks.length > 0) {
      byGame.set(g.number, picks);
      for (const c of picks) lockedSet.add(c);
    }
  }
  return { lockedSet, byGame };
}

function slotSide(game: Game, slotIndex: number): 'BLUE' | 'RED' {
  const spec = DRAFT_SEQUENCE[slotIndex];
  if (!spec) return 'BLUE';
  const firstIsBlue = game.firstPickTeamId === game.blueTeamId;
  if (spec.orderTeam === 'FIRST') return firstIsBlue ? 'BLUE' : 'RED';
  return firstIsBlue ? 'RED' : 'BLUE';
}

function fmtPct(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

function fmtSigned(val: number | null): string {
  if (val === null) return '—';
  return val > 0 ? `+${Math.round(val)}` : String(Math.round(val));
}

function teamName(series: Series, id: TeamId): string {
  return series.teams.find((t) => t.id === id)?.name ?? id;
}

// ---------------------------------------------------------------------------
// API calls (server-side proxy only)
// ---------------------------------------------------------------------------

async function loadHealth(): Promise<void> {
  try {
    const res = await fetch('/healthz', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as HealthPayload;
    serverMode = data.mode;
    const pill = $('health-pill');
    pill.dataset.ok = data.ok ? '1' : '0';
    pill.textContent = data.hasGridKey ? 'GRID KEY ACTIVE' : 'ZERO-KEY DEMO READY';
    $('grid-key-state').textContent = data.hasGridKey
      ? 'Server GRID_API_KEY configured'
      : 'No GRID_API_KEY set (fail-closed 503 on live proxy)';
    setStlConfigured(typeof data.hasStlDataDir === 'boolean' ? data.hasStlDataDir : null);
  } catch {
    $('health-pill').textContent = 'API OFFLINE';
    setStlConfigured(null);
  }
}

async function loadDemoData(): Promise<void> {
  const res = await fetch('/api/demo', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Failed to load /api/demo (HTTP ${res.status})`);
  const env = (await res.json()) as ApiEnvelope<DemoPayload>;
  seriesList = structuredClone(env.data.seriesList);
  catalog = env.data.catalog;
  sampleGridJson = env.data.sampleGridJson;
  sampleGridJsonl = env.data.sampleGridJsonl;
  lastWarnings = env.warnings;
  lastFetchedAt = env.fetchedAt;
  if (seriesList[0]) {
    selectSeries(seriesList[0].id);
  }
}

async function refreshRecommend(): Promise<void> {
  const s = activeSeries();
  if (!s) return;
  const seq = ++recommendSeq;
  recLoading = true;
  renderRecommendations();
  try {
    const res = await fetch('/api/recommend', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        series: s,
        currentGame: activeGameNumber,
        ruleset: activeRuleset,
      }),
    });
    if (seq !== recommendSeq) return;
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { message?: string } | null;
      uiErrorBanner = `Recommendation failed (HTTP ${res.status}): ${errBody?.message ?? 'Invalid draft state'}`;
      lastRecommend = null;
      recLoading = false;
      renderRecommendations();
      renderCliffs();
      return;
    }
    const env = (await res.json()) as ApiEnvelope<RecommendResponse>;
    if (seq !== recommendSeq) return;
    uiErrorBanner = '';
    lastRecommend = env.data;
    recLoading = false;
    renderRecommendations();
    renderCliffs();
  } catch (err) {
    if (seq !== recommendSeq) return;
    uiErrorBanner = `Recommendation request error: ${(err as Error).message}`;
    recLoading = false;
    renderRecommendations();
    renderCliffs();
  }
}

async function refreshMacro(): Promise<void> {
  const s = activeSeries();
  if (!s || !scoutTeamId) return;
  const seq = ++macroSeq;
  try {
    const res = await fetch('/api/macro', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        seriesList,
        teamId: scoutTeamId,
      }),
    });
    if (seq !== macroSeq) return;
    if (!res.ok) {
      const errBody = (await res.json().catch(() => null)) as { message?: string } | null;
      uiErrorBanner = `Macro profile failed (HTTP ${res.status}): ${errBody?.message ?? 'Request rejected'}`;
      renderCliffs();
      return;
    }
    const env = (await res.json()) as ApiEnvelope<MacroProfile>;
    if (seq !== macroSeq) return;
    lastMacro = env.data;
    renderMacro();
    renderPrepSheet();
  } catch (err) {
    if (seq !== macroSeq) return;
    uiErrorBanner = `Macro request error: ${(err as Error).message}`;
    renderCliffs();
  }
}

// ---------------------------------------------------------------------------
// State transitions (interactive Fearless board)
// ---------------------------------------------------------------------------

function selectSeries(id: string): void {
  activeSeriesId = id;
  const s = activeSeries();
  if (!s) return;
  // Default to the first unfinished game (or Game 1) so coaches land straight on the active draft!
  const draftGame = s.games.find((g) => g.status === 'DRAFT' || g.status === 'PENDING') ?? s.games[s.games.length - 1];
  activeGameNumber = (draftGame?.number ?? 1) as 1 | 2 | 3 | 4 | 5;
  // Default scout target to opponent (index 1) so Cloud9 coach sees opponent macro immediately
  scoutTeamId = s.teamIds[1] ?? s.teamIds[0];
  renderSelectors();
  renderAll();
  void Promise.all([refreshRecommend(), refreshMacro()]);
}

function applyChampionToNextSlot(championId: ChampionId): void {
  const s = activeSeries();
  const g = activeGame();
  if (!s || !g || g.status === 'FINISHED' || g.status === 'LIVE') return;
  const slot = g.draft.length;
  if (slot >= DRAFT_SEQUENCE.length) return;
  const { lockedSet } = deriveLocalLocks(s, g.number, activeRuleset);
  if (lockedSet.has(championId) || g.draft.some((a) => a.championId === championId)) return;
  const spec = DRAFT_SEQUENCE[slot];
  if (!spec) return;
  const side = slotSide(g, slot);
  const teamId = side === 'BLUE' ? g.blueTeamId : g.redTeamId;
  const action: DraftAction = { slot, side, teamId, kind: spec.kind, championId };
  const updatedGame: Game = {
    ...g,
    status: slot + 1 >= 20 ? 'LIVE' : 'DRAFT',
    draft: [...g.draft, action],
  };
  const idx = seriesList.findIndex((item) => item.id === s.id);
  if (idx >= 0) {
    seriesList[idx] = {
      ...s,
      games: s.games.map((item) => (item.number === g.number ? updatedGame : item)),
    };
  }
  renderFearlessBoard();
  void refreshRecommend();
}

function undoLastDraftAction(): void {
  const s = activeSeries();
  const g = activeGame();
  if (!s || !g || g.status === 'FINISHED' || g.draft.length === 0) return;
  const updatedGame: Game = {
    ...g,
    status: 'DRAFT',
    draft: g.draft.slice(0, -1),
  };
  const idx = seriesList.findIndex((item) => item.id === s.id);
  if (idx >= 0) {
    seriesList[idx] = {
      ...s,
      games: s.games.map((item) => (item.number === g.number ? updatedGame : item)),
    };
  }
  renderFearlessBoard();
  void refreshRecommend();
}

function clearCurrentGameDraft(): void {
  const s = activeSeries();
  const g = activeGame();
  if (!s || !g || g.status === 'FINISHED') return;
  const updatedGame: Game = { ...g, status: 'DRAFT', draft: [] };
  const idx = seriesList.findIndex((item) => item.id === s.id);
  if (idx >= 0) {
    seriesList[idx] = {
      ...s,
      games: s.games.map((item) => (item.number === g.number ? updatedGame : item)),
    };
  }
  renderFearlessBoard();
  void refreshRecommend();
}

function toggleFirstPick(): void {
  const s = activeSeries();
  const g = activeGame();
  if (!s || !g || g.status === 'FINISHED') return;
  const nextFirst = g.firstPickTeamId === g.blueTeamId ? g.redTeamId : g.blueTeamId;
  // Reset current game draft when changing First Pick order so slot owners stay strictly legal
  const updatedGame: Game = {
    ...g,
    firstPickTeamId: nextFirst,
    status: 'DRAFT',
    draft: [],
  };
  const idx = seriesList.findIndex((item) => item.id === s.id);
  if (idx >= 0) {
    seriesList[idx] = {
      ...s,
      games: s.games.map((item) => (item.number === g.number ? updatedGame : item)),
    };
  }
  renderFearlessBoard();
  void refreshRecommend();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderSelectors(): void {
  const sel = $<HTMLSelectElement>('series-select');
  sel.textContent = '';
  for (const s of seriesList) {
    const opt = document.createElement('option');
    opt.value = s.id;
    // Demo fixture titles already carry a "[DEMO]" tag; only prefix the source when it is not already there.
    const sourceTag = `[${s.source}]`;
    const label = s.title.startsWith(sourceTag) ? s.title : `${sourceTag} ${s.title}`;
    opt.textContent = `${label} (${s.patch})`;
    if (s.id === activeSeriesId) opt.selected = true;
    sel.append(opt);
  }

  const teamSel = $<HTMLSelectElement>('scout-team-select');
  teamSel.textContent = '';
  const current = activeSeries();
  if (current) {
    if (!current.teamIds.includes(scoutTeamId)) scoutTeamId = current.teamIds[1] ?? current.teamIds[0];
    for (const t of current.teams) {
      const opt = document.createElement('option');
      opt.value = t.id;
      opt.textContent = t.name;
      if (t.id === scoutTeamId) opt.selected = true;
      teamSel.append(opt);
    }
  }

  const s = activeSeries();
  const pill = $('source-pill');
  if (s) {
    pill.className = `pill ${s.source === 'GRID_LIVE' ? 'pill-live' : s.source === 'GRID_FILE' ? 'pill-file' : 'pill-demo'}`;
    pill.textContent =
      s.source === 'GRID_LIVE' ? 'GRID LIVE DATA' : s.source === 'GRID_FILE' ? 'GRID FILE UPLOAD' : 'DEMO FIXTURES';
  }
}

function renderAll(): void {
  renderFearlessBoard();
  renderRecommendations();
  renderCliffs();
  renderMacro();
  renderPrepSheet();
  renderDataHealth();
}

function renderFearlessBoard(): void {
  const s = activeSeries();
  const g = activeGame();
  if (!s || !g) return;

  // Game tabs
  const tabs = $('game-tabs');
  tabs.textContent = '';
  let wins0 = 0;
  let wins1 = 0;
  for (const game of s.games) {
    if (game.winnerTeamId === s.teamIds[0]) wins0++;
    else if (game.winnerTeamId === s.teamIds[1]) wins1++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `gtab${game.number === activeGameNumber ? ' active' : ''}`;
    btn.textContent = `GAME ${game.number}`;
    const sm = document.createElement('small');
    sm.textContent = game.status === 'FINISHED' ? `${game.draft.length}/20 ✓` : `${game.draft.length}/20`;
    btn.append(sm);
    btn.addEventListener('click', () => {
      activeGameNumber = game.number;
      renderFearlessBoard();
      void refreshRecommend();
    });
    tabs.append(btn);
  }

  const isFinished = g.status === 'FINISHED';
  $<HTMLButtonElement>('btn-undo-slot').disabled = isFinished || g.draft.length === 0;
  $<HTMLButtonElement>('btn-reset-game').disabled = isFinished || g.draft.length === 0;
  $<HTMLButtonElement>('btn-toggle-first-pick').disabled = isFinished;

  $('series-score-tag').textContent = `${wins0} – ${wins1}`;
  $('blue-team-name').textContent = `${teamName(s, g.blueTeamId)} (BLUE)`;
  $('red-team-name').textContent = `${teamName(s, g.redTeamId)} (RED)`;
  const firstSide = g.firstPickTeamId === g.blueTeamId ? 'BLUE' : 'RED';
  $('first-selection-chip').textContent = `2026 FIRST PICK: ${firstSide} (${teamName(s, g.firstPickTeamId)})`;

  const { lockedSet, byGame } = deriveLocalLocks(s, g.number, activeRuleset);
  $('locked-count-chip').textContent = `${lockedSet.size} FEARLESS LOCKED`;
  const nextSlot = g.draft.length;
  const nextSpec = DRAFT_SEQUENCE[nextSlot];
  if (nextSpec) {
    const nextSide = slotSide(g, nextSlot);
    $('next-slot-badge').textContent = `NEXT: ${nextSide} ${nextSpec.label} (${nextSpec.kind})`;
  } else {
    $('next-slot-badge').textContent = 'DRAFT COMPLETE (20/20)';
  }

  // Render bans
  const blueBans = $('blue-bans');
  const redBans = $('red-bans');
  blueBans.textContent = '';
  redBans.textContent = '';
  for (const spec of DRAFT_SEQUENCE) {
    if (spec.kind !== 'BAN') continue;
    const side = slotSide(g, spec.slot);
    const act = g.draft[spec.slot];
    const pill = document.createElement('span');
    pill.className = `ban-pill${act ? ' filled' : ''}${spec.slot === nextSlot ? ' active-slot' : ''}`;
    const meta = act ? championMeta(act.championId) : undefined;
    pill.textContent = act ? (meta?.shortCode ?? act.championId.slice(0, 3).toUpperCase()) : spec.label;
    pill.title = act ? `${formatChampionLabel(act.championId)} (${spec.label})` : `Empty ${side} ${spec.label}`;
    (side === 'BLUE' ? blueBans : redBans).append(pill);
  }

  // Render picks
  const bluePicks = $('blue-picks');
  const redPicks = $('red-picks');
  bluePicks.textContent = '';
  redPicks.textContent = '';
  for (const spec of DRAFT_SEQUENCE) {
    if (spec.kind !== 'PICK') continue;
    const side = slotSide(g, spec.slot);
    const act = g.draft[spec.slot];
    const meta = act ? championMeta(act.championId) : undefined;
    const row = document.createElement('div');
    row.className = `pick-slot${act ? ' filled' : ''}${spec.slot === nextSlot ? ' active-slot' : ''}`;
    const chip = document.createElement('span');
    chip.className = 'token-chip';
    chip.textContent = act ? (meta?.shortCode ?? act.championId.slice(0, 3).toUpperCase()) : spec.label;
    const info = document.createElement('div');
    info.className = 'pick-info';
    const b = document.createElement('b');
    b.textContent = act ? formatChampionLabel(act.championId) : `Open ${side} ${spec.label}`;
    const sm = document.createElement('small');
    sm.textContent = meta
      ? `${meta.primaryRole} · AP ${Math.round(meta.apRatio * 100)}/AD ${Math.round(meta.adRatio * 100)}`
      : act
        ? `GRID Pick · Slot #${spec.slot + 1}`
        : `${spec.phase.replace('_', ' ')} · Slot #${spec.slot + 1}`;
    info.append(b, sm);
    row.append(chip, info);
    (side === 'BLUE' ? bluePicks : redPicks).append(row);
  }

  // Render Fearless lockout tray
  const lockGroups = $('lockout-groups');
  lockGroups.textContent = '';
  if (byGame.size === 0) {
    const empty = document.createElement('span');
    empty.className = 'hint';
    empty.textContent =
      activeRuleset.mode === 'NONE'
        ? 'Standard Draft mode: no cross-game Fearless lockouts.'
        : 'No prior-game picks locked yet (Game 1 or reset point).';
    lockGroups.append(empty);
  } else {
    for (const [gNum, champs] of [...byGame.entries()].sort((a, b) => a[0] - b[0])) {
      const row = document.createElement('div');
      row.className = 'lock-row';
      const tag = document.createElement('span');
      tag.className = 'lock-game-tag';
      tag.textContent = `G${gNum}`;
      row.append(tag);
      for (const cid of champs) {
        const chip = document.createElement('span');
        chip.className = 'lock-chip';
        chip.textContent = formatChampionLabel(cid);
        row.append(chip);
      }
      lockGroups.append(row);
    }
  }

  renderChampionCatalog(lockedSet, g);
}

function renderChampionCatalog(lockedSet: Set<ChampionId>, game: Game): void {
  const grid = $('champ-grid');
  grid.textContent = '';
  if (!catalog) return;
  const usedInGame = new Set(game.draft.map((a) => a.championId));
  const draftFull = game.draft.length >= DRAFT_SEQUENCE.length;
  const q = searchTerm.trim().toLowerCase();

  const filtered = catalog.champions.filter((c) => {
    if (activeRoleFilter !== 'ALL' && (c.roleViability[activeRoleFilter] ?? 0) < 0.5) return false;
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.shortCode.toLowerCase().includes(q) ||
      c.tags.some((t) => t.toLowerCase().includes(q))
    );
  });

  for (const c of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'champ-btn';
    btn.setAttribute('role', 'listitem');
    const isLocked = lockedSet.has(c.id);
    const isUsed = usedInGame.has(c.id);
    btn.disabled = game.status === 'FINISHED' || game.status === 'LIVE' || draftFull || isLocked || isUsed;
    btn.title = isLocked
      ? `${c.name} — Fearless locked from prior game`
      : isUsed
        ? `${c.name} — Already picked/banned in this game`
        : `${c.name} (${c.primaryRole})`;

    const code = document.createElement('span');
    code.className = 'code';
    code.textContent = c.shortCode;
    const name = document.createElement('span');
    name.className = 'cname';
    name.textContent = c.name;
    btn.append(code, name);
    btn.addEventListener('click', () => applyChampionToNextSlot(c.id));
    grid.append(btn);
  }
}

function renderRecommendations(): void {
  const list = $('rec-list');
  list.textContent = '';
  const rec = lastRecommend;
  const s = activeSeries();
  const g = activeGame();
  if (!rec) {
    if (recLoading) {
      const loading = document.createElement('div');
      loading.className = 'hint';
      loading.textContent = 'Computing deterministic Fearless horizon…';
      list.append(loading);
    }
    return;
  }

  $('compute-chip').textContent = `ENGINE: ${rec.computeMs.toFixed(1)} ms`;
  if (rec.recommendations.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent = 'Draft complete or no legal candidates remaining for this slot.';
    list.append(empty);
    return;
  }

  const lockedSet = s && g ? deriveLocalLocks(s, g.number, activeRuleset).lockedSet : new Set<ChampionId>();
  const usedSet = new Set(g?.draft.map((a) => a.championId) ?? []);
  const closed = !g || g.status === 'FINISHED' || g.status === 'LIVE' || g.draft.length >= DRAFT_SEQUENCE.length;

  for (const item of rec.recommendations) {
    const row = document.createElement('div');
    row.className = 'rec-item';

    const score = document.createElement('div');
    score.className = 'rec-score';
    score.textContent = item.score.toFixed(1);

    const body = document.createElement('div');
    body.className = 'rec-body';
    const title = document.createElement('b');
    title.textContent = `${item.action} ${item.championName}${item.role ? ` (${item.role})` : ''}`;
    const meta = document.createElement('div');
    meta.className = 'rec-meta';
    // Engine components are already normalized on a 0-100 scale.
    meta.textContent = `Syn ${item.components.synergy.toFixed(0)} · Flex ${item.components.flex.toFixed(0)} · Pinch ${item.components.pinchBan.toFixed(0)} · Horizon ${item.components.horizon.toFixed(0)}`;
    const reasons = document.createElement('div');
    reasons.className = 'rec-reasons';
    reasons.textContent = item.reasons.join(' · ');
    body.append(title, meta, reasons);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = `Lock ${item.action}`;
    btn.disabled = recLoading || closed || lockedSet.has(item.championId) || usedSet.has(item.championId);
    btn.addEventListener('click', () => applyChampionToNextSlot(item.championId));

    row.append(score, body, btn);
    list.append(row);
  }
}

function renderCliffs(): void {
  const rec = lastRecommend;
  const s = activeSeries();
  const g = activeGame();
  const warnBox = $('engine-warnings');
  if (!rec || !s || !g) {
    if (uiErrorBanner) {
      warnBox.hidden = false;
      warnBox.textContent = uiErrorBanner;
    }
    return;
  }

  $('pei-self-val').textContent = `${rec.selfPei.toFixed(1)}%`;
  $('pei-self-bar').style.width = `${Math.min(100, Math.max(0, rec.selfPei))}%`;
  $('pei-opp-val').textContent = `${rec.opponentPei.toFixed(1)}%`;
  $('pei-opp-bar').style.width = `${Math.min(100, Math.max(0, rec.opponentPei))}%`;

  const blueIsActive = rec.activeTeamId === g.blueTeamId;
  $('blue-team-meta').textContent = `PEI: ${(blueIsActive ? rec.selfPei : rec.opponentPei).toFixed(1)}%`;
  $('red-team-meta').textContent = `PEI: ${(blueIsActive ? rec.opponentPei : rec.selfPei).toFixed(1)}%`;

  const ul = $('cliff-list');
  ul.textContent = '';
  const sorted = [...rec.cliffs].sort((a, b) => {
    const rank = { CLIFF: 0, WATCH: 1, OK: 2 };
    return rank[a.severity] - rank[b.severity] || a.remainingViable - b.remainingViable;
  });

  for (const c of sorted) {
    const li = document.createElement('li');
    li.className = `cliff-item ${c.severity}`;
    const top = document.createElement('div');
    top.className = 'cliff-top';
    const b = document.createElement('b');
    b.textContent = `${c.teamName} · ${c.role} (${c.playerName})`;
    const sev = document.createElement('span');
    sev.className = 'sev';
    sev.textContent = `${c.severity} · ${c.remainingViable} left`;
    top.append(b, sev);
    const sm = document.createElement('small');
    sm.textContent = c.recommendation;
    li.append(top, sm);
    ul.append(li);
  }

  const combinedWarnings = [...(uiErrorBanner ? [uiErrorBanner] : []), ...rec.warnings];
  if (combinedWarnings.length > 0) {
    warnBox.hidden = false;
    warnBox.textContent = combinedWarnings.join(' · ');
  } else {
    warnBox.hidden = true;
  }
}

function renderMacro(): void {
  const m = lastMacro;
  if (!m) return;

  $('macro-sample-badge').textContent = `n = ${m.sampleGames} games`;
  $('macro-team-title').textContent = `${m.teamName} (${m.sampleGames} games sampled)`;

  // Render SVG tactical map points filtered by timeline scrubber
  const layer = document.getElementById('rift-points');
  if (layer) {
    layer.textContent = '';
    const maxMs = maxMinute * 60_000;
    const pts = m.heatmapPoints.filter((p) => p.atMs <= maxMs);
    for (const p of pts) {
      const cx = (p.x / 100) * 360 + 20;
      const cy = (1 - p.y / 100) * 360 + 20;
      const color = p.kind === 'FIRST_GANK' ? '#fb7185' : p.kind === 'WARD_PRE_OBJ' ? '#34d399' : '#f59e0b';
      const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', cx.toFixed(1));
      circle.setAttribute('cy', cy.toFixed(1));
      circle.setAttribute('r', p.kind === 'OBJECTIVE' ? '7' : '5.5');
      circle.setAttribute('fill', color);
      circle.setAttribute('fill-opacity', '0.78');
      circle.setAttribute('stroke', '#060b12');
      circle.setAttribute('stroke-width', '1.2');
      const title = document.createElementNS('http://www.w3.org/2000/svg', 'title');
      const mins = Math.floor(p.atMs / 60_000);
      const secs = Math.floor((p.atMs % 60_000) / 1000);
      title.textContent = `${p.label} @ ${mins}:${String(secs).padStart(2, '0')} (${p.gameId})`;
      circle.append(title);
      layer.append(circle);
    }
  }

  // Render KPI tiles
  const grid = $('macro-kpi-grid');
  grid.textContent = '';
  const tiles: Array<{ label: string; value: string; sub: string; conf: string }> = [
    {
      label: 'Blue Side Winrate',
      value: fmtPct(m.blueSideWinRate.rate),
      sub: `n=${m.blueSideWinRate.total} · 90% CI ${fmtPct(m.blueSideWinRate.ciLow)}–${fmtPct(m.blueSideWinRate.ciHigh)}`,
      conf: m.blueSideWinRate.confidence,
    },
    {
      label: 'Red Side Winrate',
      value: fmtPct(m.redSideWinRate.rate),
      sub: `n=${m.redSideWinRate.total} · 90% CI ${fmtPct(m.redSideWinRate.ciLow)}–${fmtPct(m.redSideWinRate.ciHigh)}`,
      conf: m.redSideWinRate.confidence,
    },
    {
      label: 'Jungle Bot-Start Bias',
      value: fmtPct(m.botStartRate.rate),
      sub: `${m.botStartRate.count}/${m.botStartRate.total} games · CI ${fmtPct(m.botStartRate.ciLow)}–${fmtPct(m.botStartRate.ciHigh)}`,
      conf: m.botStartRate.confidence,
    },
    {
      label: 'Grubs vs First Drake',
      value: m.grubsVsFirstDrakeRatio.ratioText,
      sub: `Grubs ${m.grubsVsFirstDrakeRatio.grubsFirst} · Drake ${m.grubsVsFirstDrakeRatio.drakeFirst} (n=${m.grubsVsFirstDrakeRatio.sampleGames})`,
      conf: m.grubsVsFirstDrakeRatio.confidence,
    },
    {
      label: 'First Objective Control',
      value: fmtPct(m.firstObjectiveRate.rate),
      sub: m.meanFirstObjectiveMs ? `Mean ${(m.meanFirstObjectiveMs / 60_000).toFixed(1)}m · n=${m.firstObjectiveRate.total}` : `n=${m.firstObjectiveRate.total}`,
      conf: m.firstObjectiveRate.confidence,
    },
    {
      label: 'Pre-Obj Vision Lead',
      value: m.preObjVisionLeadSec.medianSec !== null ? `T-${Math.round(m.preObjVisionLeadSec.medianSec)}s` : '—',
      sub: `${m.preObjVisionLeadSec.sampleEvents} ward timings (target T-60s)`,
      conf: m.preObjVisionLeadSec.confidence,
    },
  ];

  for (const t of tiles) {
    const div = document.createElement('div');
    div.className = 'kpi-tile';
    const lbl = document.createElement('div');
    lbl.className = 'kpi-label';
    lbl.textContent = t.label;
    const val = document.createElement('strong');
    val.textContent = t.value;
    const sub = document.createElement('small');
    sub.textContent = t.sub;
    const conf = document.createElement('span');
    conf.className = `conf ${t.conf}`;
    conf.textContent = t.conf;
    div.append(lbl, val, sub, conf);
    grid.append(div);
  }

  // Render Role Gold@10/15 table
  const tbody = $('role-gold-tbody');
  tbody.textContent = '';
  for (const row of m.roleGold) {
    const tr = document.createElement('tr');
    const cells = [
      row.role,
      String(row.sampleGames),
      `${fmtSigned(row.medianGoldDiff10)} (±${row.iqrGoldDiff10 !== null ? Math.round(row.iqrGoldDiff10) : '—'})`,
      `${fmtSigned(row.medianGoldDiff15)} (±${row.iqrGoldDiff15 !== null ? Math.round(row.iqrGoldDiff15) : '—'})`,
    ];
    for (const c of cells) {
      const td = document.createElement('td');
      td.textContent = c;
      tr.append(td);
    }
    const confTd = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = `conf ${row.confidence}`;
    badge.textContent = row.confidence;
    confTd.append(badge);
    tr.append(confTd);
    tbody.append(tr);
  }
}

function renderPrepSheet(): void {
  const m = lastMacro;
  const wrap = $('prep-bullets');
  wrap.textContent = '';
  if (!m) return;

  for (const b of m.prepSheet) {
    const card = document.createElement('div');
    card.className = 'prep-item';
    const head = document.createElement('div');
    head.className = 'prep-item-head';
    const h3 = document.createElement('h3');
    h3.textContent = `[${b.category}] ${b.headline}`;
    const badge = document.createElement('span');
    badge.className = `conf ${b.confidence}`;
    badge.textContent = `${b.confidence} (n=${b.sampleGames})`;
    head.append(h3, badge);

    const p = document.createElement('p');
    p.textContent = b.detail;

    const callout = document.createElement('div');
    callout.className = 'prep-callout';
    callout.textContent = `COACH ACTION: ${b.actionCallout}`;

    const src = document.createElement('div');
    src.className = 'prep-sources';
    src.textContent = `Source games: ${b.sourceGameIds.length > 0 ? b.sourceGameIds.join(', ') : 'none (no observations)'}`;

    card.append(head, p, callout, src);
    wrap.append(card);
  }
}

function renderDataHealth(): void {
  const s = activeSeries();
  $('provenance-timestamp').textContent = lastFetchedAt ? `Synced ${lastFetchedAt}` : '—';
  const ul = $('health-list');
  ul.textContent = '';
  const rows: Array<[string, string]> = [
    ['Active Series Source', s?.source ?? 'NONE'],
    ['Loaded Series Count', String(seriesList.length)],
    ['Server GRID Mode', serverMode.toUpperCase()],
    ['Official STL Data Dir', stlConfigured === null ? 'UNKNOWN' : stlConfigured ? 'CONFIGURED' : 'NOT SET'],
    ['Champion Catalog Version', catalog?.version ?? '—'],
    ['Champions Indexed', String(catalog?.champions.length ?? 0)],
    ['Client GRID Key Exposure', '0 bytes (strictly server-side)'],
    ['JetBrains HTTP Suite', 'http/riftledger.http'],
    ['Warnings', lastWarnings.length > 0 ? lastWarnings.join(' | ') : 'None'],
  ];
  for (const [k, v] of rows) {
    const li = document.createElement('li');
    const a = document.createElement('span');
    a.textContent = k;
    const b = document.createElement('strong');
    b.textContent = v;
    li.append(a, b);
    ul.append(li);
  }
}

// ---------------------------------------------------------------------------
// GRID Import / Live Fetch / Brief Export
// ---------------------------------------------------------------------------

async function submitImport(filename: string, content: string): Promise<void> {
  const log = $('import-status');
  log.dataset.kind = '';
  log.textContent = `Validating & parsing ${filename}…`;
  try {
    const res = await fetch('/api/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, content }),
    });
    const body = (await res.json()) as ApiEnvelope<{ series: Series; detectedFormat: string; parsedEvents: number }> | { ok: false; message: string };
    if (!res.ok || !body.ok) {
      log.dataset.kind = 'err';
      log.textContent = `Import rejected: ${'message' in body ? body.message : `HTTP ${res.status}`}`;
      return;
    }
    const imported = body.data.series;
    seriesList = [imported, ...seriesList.filter((item) => item.id !== imported.id)];
    lastWarnings = body.warnings;
    lastFetchedAt = body.fetchedAt;
    log.dataset.kind = 'ok';
    log.textContent = `Imported ${imported.title} (${body.data.detectedFormat}, ${body.data.parsedEvents} events). Switched active series!`;
    selectSeries(imported.id);
  } catch (err) {
    log.dataset.kind = 'err';
    log.textContent = `Upload failed: ${(err as Error).message}`;
  }
}

async function fetchLiveGridSeries(ev: Event): Promise<void> {
  ev.preventDefault();
  const seriesId = $<HTMLInputElement>('grid-series-id').value.trim();
  const log = $('live-grid-status');
  if (!seriesId) {
    log.dataset.kind = 'err';
    log.textContent = 'Enter a GRID Series ID first.';
    return;
  }
  log.dataset.kind = '';
  log.textContent = `Querying allowlisted GRID Open Access API for series ${seriesId}…`;
  try {
    const res = await fetch('/api/grid/series', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seriesId }),
    });
    const body = (await res.json()) as ApiEnvelope<Series> | { ok: false; message: string };
    if (!res.ok || !body.ok) {
      log.dataset.kind = 'err';
      log.textContent = `Live GRID unavailable: ${'message' in body ? body.message : `HTTP ${res.status}`}`;
      return;
    }
    seriesList = [body.data, ...seriesList.filter((item) => item.id !== body.data.id)];
    lastWarnings = body.warnings;
    lastFetchedAt = body.fetchedAt;
    log.dataset.kind = 'ok';
    log.textContent = `Loaded live GRID series ${body.data.title} (${body.data.games.length} games).`;
    selectSeries(body.data.id);
  } catch (err) {
    log.dataset.kind = 'err';
    log.textContent = `Network error: ${(err as Error).message}`;
  }
}

// ---------------------------------------------------------------------------
// Official Cloud9 STL data (server-side STL_DATA_DIR, fail-closed 503 when unset)
// ---------------------------------------------------------------------------

function setStlConfigured(value: boolean | null): void {
  stlConfigured = value;
  const pill = $('stl-dir-pill');
  pill.dataset.state = value === null ? 'unknown' : value ? 'ok' : 'missing';
  pill.textContent = value === null ? 'STL DIR UNKNOWN' : value ? 'STL_DATA_DIR SET' : 'STL_DATA_DIR NOT SET';
  $('stl-setup').hidden = value !== false;
  renderDataHealth();
}

function setStlBusy(busy: boolean): void {
  stlBusy = busy;
  $<HTMLButtonElement>('btn-stl-search').disabled = busy;
  $<HTMLInputElement>('stl-team-filter').disabled = busy;
  const sel = $<HTMLSelectElement>('stl-series-select');
  sel.disabled = busy || stlItems.length === 0;
  $<HTMLButtonElement>('btn-stl-load').disabled = busy || stlItems.length === 0 || !sel.value;
}

function setStlStatus(kind: '' | 'ok' | 'err', text: string): void {
  const log = $('stl-status');
  log.dataset.kind = kind;
  log.textContent = text;
}

function renderStlWarnings(warnings: readonly string[]): void {
  const ul = $('stl-warnings');
  ul.textContent = '';
  for (const w of warnings) {
    const li = document.createElement('li');
    li.textContent = w;
    ul.append(li);
  }
  ul.hidden = warnings.length === 0;
}

function stlOptionLabel(item: StlSeriesItem): string {
  const feed = item.hasFeedFile ? 'feed' : 'no-feed';
  return `${item.teams} · ${item.event} · ${item.stage} · ${item.validGameCount}/${item.gameCount} games · ${feed}`;
}

function renderStlSeriesOptions(emptyText: string): void {
  const sel = $<HTMLSelectElement>('stl-series-select');
  sel.textContent = '';
  if (stlItems.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = emptyText;
    sel.append(opt);
    return;
  }
  for (const item of stlItems) {
    const opt = document.createElement('option');
    opt.value = item.seriesId;
    opt.textContent = stlOptionLabel(item);
    opt.title = `${item.seriesId} · scheduled ${item.scheduledStart}`;
    sel.append(opt);
  }
}

/** Parses a JSON body without throwing; non-JSON (e.g. proxy HTML error page) yields null. */
async function readJsonBody<T>(res: Response): Promise<T | null> {
  return (await res.json().catch(() => null)) as T | null;
}

function describeStlError(status: number, body: ApiErrorEnvelope | null): string {
  if (body?.code === STL_NOT_CONFIGURED_CODE) {
    return 'Official STL data is not configured on the server. Set STL_DATA_DIR in .env and restart the server.';
  }
  const ref = body?.requestId ? ` [requestId ${body.requestId}]` : '';
  return `${body?.message ?? `HTTP ${status}`}${body?.code ? ` (${body.code})` : ''}${ref}`;
}

async function searchStlSeries(ev: Event): Promise<void> {
  ev.preventDefault();
  if (stlBusy) return;
  const team = $<HTMLInputElement>('stl-team-filter').value.trim();
  const params = new URLSearchParams({ limit: String(STL_LIST_LIMIT) });
  if (team) params.set('team', team);
  stlItems = [];
  renderStlSeriesOptions('Searching…');
  renderStlWarnings([]);
  setStlStatus('', `Listing official STL series${team ? ` for "${team}"` : ''}…`);
  setStlBusy(true);
  try {
    const res = await fetch(`/api/stl/series?${params.toString()}`, { headers: { Accept: 'application/json' } });
    const body = await readJsonBody<ApiEnvelope<StlSeriesListPayload> | ApiErrorEnvelope>(res);
    if (!res.ok || !body || !body.ok) {
      const errBody = body && !body.ok ? body : null;
      if (errBody?.code === STL_NOT_CONFIGURED_CODE) setStlConfigured(false);
      renderStlSeriesOptions('No series (see status below)');
      setStlStatus('err', `Series list unavailable: ${describeStlError(res.status, errBody)}`);
      return;
    }
    setStlConfigured(true);
    stlItems = [...body.data.items];
    renderStlSeriesOptions(team ? `No series match "${team}"` : 'No series found in STL_DATA_DIR');
    renderStlWarnings(body.warnings);
    setStlStatus(
      stlItems.length > 0 ? 'ok' : '',
      stlItems.length > 0
        ? `${stlItems.length} series listed${stlItems.length >= STL_LIST_LIMIT ? ` (capped at ${STL_LIST_LIMIT}; narrow the team filter)` : ''}.`
        : `No official series match${team ? ` "${team}"` : ''}. Try a different team name.`,
    );
  } catch (err) {
    renderStlSeriesOptions('No series (network error)');
    setStlStatus('err', `Network error: ${(err as Error).message}`);
  } finally {
    setStlBusy(false);
  }
}

async function loadStlSeries(): Promise<void> {
  if (stlBusy) return;
  const seriesId = $<HTMLSelectElement>('stl-series-select').value;
  if (!seriesId) {
    setStlStatus('err', 'Pick an official series first.');
    return;
  }
  renderStlWarnings([]);
  setStlStatus('', `Loading official STL series ${seriesId} (decompressing feed server-side if available)…`);
  setStlBusy(true);
  try {
    const res = await fetch('/api/stl/load', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ seriesId }),
    });
    const body = await readJsonBody<ApiEnvelope<StlLoadPayload> | ApiErrorEnvelope>(res);
    if (!res.ok || !body || !body.ok) {
      const errBody = body && !body.ok ? body : null;
      if (errBody?.code === STL_NOT_CONFIGURED_CODE) setStlConfigured(false);
      setStlStatus('err', `Load rejected: ${describeStlError(res.status, errBody)}`);
      return;
    }
    const loaded = body.data.series;
    seriesList = [loaded, ...seriesList.filter((item) => item.id !== loaded.id)];
    lastWarnings = body.warnings;
    lastFetchedAt = body.fetchedAt;
    renderStlWarnings(body.warnings);
    const feedText = body.data.usedFeedStream
      ? `feed stream used, ${body.data.parsedEvents} events parsed`
      : `meta CSV only (no feed stream), ${body.data.parsedEvents} events parsed`;
    setStlStatus('ok', `Loaded ${loaded.title} (${loaded.games.length} games · ${feedText}). Switched active series!`);
    selectSeries(loaded.id);
  } catch (err) {
    setStlStatus('err', `Network error: ${(err as Error).message}`);
  } finally {
    setStlBusy(false);
  }
}

async function exportBriefMarkdown(): Promise<void> {
  const s = activeSeries();
  if (!s) return;
  const preview = $('md-preview');
  preview.textContent = 'Generating coach dossier…';
  try {
    const res = await fetch('/api/export/brief', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        series: s,
        seriesList,
        currentGame: activeGameNumber,
        ruleset: activeRuleset,
        teamId: s.teamIds.includes(scoutTeamId) ? scoutTeamId : s.teamIds[1],
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const env = (await res.json()) as ApiEnvelope<{ markdown: string; filename: string }>;
    const notes = $<HTMLTextAreaElement>('coach-notes').value.trim();
    preview.textContent = notes ? `${env.data.markdown}\n\n## Stage Coach Notes\n${notes}\n` : env.data.markdown;
  } catch (err) {
    preview.textContent = `Export failed: ${(err as Error).message}`;
  }
}

// ---------------------------------------------------------------------------
// Wire DOM events
// ---------------------------------------------------------------------------

function wireEvents(): void {
  const tabButtons = [...document.querySelectorAll<HTMLButtonElement>('.tab')];
  const activateTab = (tab: HTMLButtonElement) => {
    const target = tab.dataset.view ?? 'fearless';
    tabButtons.forEach((t) => {
      const isMe = t === tab;
      t.classList.toggle('active', isMe);
      t.setAttribute('aria-selected', String(isMe));
      t.setAttribute('tabindex', isMe ? '0' : '-1');
    });
    document.querySelectorAll<HTMLElement>('.view').forEach((v) => {
      v.hidden = v.id !== `view-${target}`;
      v.classList.toggle('active', !v.hidden);
    });
  };
  tabButtons.forEach((tab, idx) => {
    tab.addEventListener('click', () => activateTab(tab));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabButtons.length) % tabButtons.length;
      const nextTab = tabButtons[nextIdx];
      if (nextTab) {
        activateTab(nextTab);
        nextTab.focus();
      }
    });
  });

  $('series-select').addEventListener('change', (e) => {
    selectSeries((e.target as HTMLSelectElement).value);
  });

  $('ruleset-select').addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value;
    activeRuleset =
      val === 'NONE' ? { mode: 'NONE' } : val === 'CUSTOM_G5' ? { mode: 'CUSTOM', resetBeforeGame: 5 } : { mode: 'HARD' };
    renderFearlessBoard();
    void refreshRecommend();
  });

  $('scout-team-select').addEventListener('change', (e) => {
    scoutTeamId = (e.target as HTMLSelectElement).value;
    void refreshMacro();
  });

  $('btn-undo-slot').addEventListener('click', undoLastDraftAction);
  $('btn-reset-game').addEventListener('click', clearCurrentGameDraft);
  $('btn-toggle-first-pick').addEventListener('click', toggleFirstPick);

  $('champ-search').addEventListener('input', (e) => {
    searchTerm = (e.target as HTMLInputElement).value;
    renderFearlessBoard();
  });

  document.querySelectorAll<HTMLButtonElement>('.rbtn').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeRoleFilter = (btn.dataset.role ?? 'ALL') as 'ALL' | Role;
      document.querySelectorAll<HTMLButtonElement>('.rbtn').forEach((b) => b.classList.toggle('active', b === btn));
      renderFearlessBoard();
    });
  });

  $('time-scrubber').addEventListener('input', (e) => {
    maxMinute = Number((e.target as HTMLInputElement).value) || 35;
    $('time-label').textContent = `0:00 – ${maxMinute}:00`;
    renderMacro();
  });

  $('btn-export-md').addEventListener('click', () => void exportBriefMarkdown());
  $('btn-print-prep').addEventListener('click', () => window.print());
  $('btn-copy-md').addEventListener('click', () => {
    void navigator.clipboard?.writeText($('md-preview').textContent ?? '');
  });

  $('grid-file-input').addEventListener('change', async (e) => {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    const text = await file.text();
    void submitImport(file.name, text);
  });

  $('btn-sample-json').addEventListener('click', () => {
    if (sampleGridJson) void submitImport('sample-grid-series-state.json', sampleGridJson);
  });
  $('btn-sample-jsonl').addEventListener('click', () => {
    if (sampleGridJsonl) void submitImport('sample-grid-events.jsonl', sampleGridJsonl);
  });

  $('live-grid-form').addEventListener('submit', (e) => void fetchLiveGridSeries(e));

  $('stl-search-form').addEventListener('submit', (e) => void searchStlSeries(e));
  $('stl-series-select').addEventListener('change', () => setStlBusy(stlBusy));
  $('btn-stl-load').addEventListener('click', () => void loadStlSeries());
}

wireEvents();
void Promise.all([loadHealth(), loadDemoData()]);
