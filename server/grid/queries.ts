/**
 * Persisted GraphQL documents. Callers can only choose a seriesId (validated upstream); the query
 * text itself is fixed here so no caller-controlled GraphQL ever reaches GRID.
 */

const GAME_SELECTION = `
    games {
      sequenceNumber
      started
      finished
      draftActions {
        type
        sequenceNumber
        drafter { id type }
        draftable { id type name }
      }
      teams {
        id
        name
        side
        won
        objectives { type completionCount }
        players {
          id
          name
          character { id name }
          kills
          deaths
          assists
          netWorth
        }
      }
    }`;

/** Series State API (`GRID_ALLOWLIST.SERIES_STATE`). */
export const SERIES_STATE_QUERY = `query RiftLedgerSeriesState($id: ID!) {
  seriesState(id: $id) {
    id
    format
    started
    finished${GAME_SELECTION}
  }
}`;

/** Central Data API (`GRID_ALLOWLIST.CENTRAL_DATA`), used as a fallback when no live state exists. */
export const CENTRAL_SERIES_QUERY = `query RiftLedgerCentralSeries($id: ID!) {
  series(id: $id) {
    id
    format { name }
    started
    finished${GAME_SELECTION}
  }
}`;

export const PERSISTED_QUERIES = {
  SERIES_STATE: { name: 'RiftLedgerSeriesState', endpoint: 'SERIES_STATE', query: SERIES_STATE_QUERY },
  CENTRAL_SERIES: { name: 'RiftLedgerCentralSeries', endpoint: 'CENTRAL_DATA', query: CENTRAL_SERIES_QUERY },
} as const;

export type PersistedQueryKey = keyof typeof PERSISTED_QUERIES;
