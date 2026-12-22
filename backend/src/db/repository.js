/**
 * Repository layer: every SQL statement in the application lives here.
 *
 * Domain modules (ranking, YoY, coverage) never write SQL. They receive plain
 * JavaScript objects, which keeps the numerical logic independently testable
 * and makes the storage engine replaceable.
 *
 * Phase 6A: all functions are async and run through `./driver.js` against a
 * libSQL handle, so the Turso Cloud primary and the local SQLite-file
 * fallback share one code path. SQL text and result shapes are unchanged
 * from the node:sqlite implementation (SELECT rows arrive as objects keyed
 * by column/alias names); only sync→async changed.
 *
 * Numerical representation (see schema.sql design notes):
 * Raw World Bank values are stored twice: as SQLite REAL (the queryable
 * numeric used for ORDER BY, range scans, ranking comparisons and YoY
 * arithmetic — deterministic for a fixed snapshot) and as value_raw TEXT
 * (the canonical decimal string of the accepted value, for audit and
 * reproducibility). Nothing is ever rounded before calculation; formatting
 * lives in domain/format.js and is presentation-only.
 */

import { getDb } from './index.js';
import { createHash } from 'node:crypto';
import { METRICS } from '../config.js';
import { isWdiVintage } from '../wb/vintage.js';
import { batchGet, batchRun, queryAll, queryGet, queryRun, transaction } from './driver.js';

const nowIso = () => new Date().toISOString();

/** Null out undefined so bound parameters stay valid. */
const nz = (v) => (v === undefined ? null : v);

/**
 * Canonical decimal string for a finite numeric value.
 *
 * If the input is a string holding a valid decimal, its trimmed form is kept
 * (preserving the sender's lexical form when it round-trips). If it is a
 * number, String(value) is the shortest round-trip representation, which is
 * lossless with respect to the parsed IEEE-754 double:
 * Number(canonicalDecimalString(x)) === x for every finite x.
 * Returns null for null/undefined/non-finite input.
 */
export function canonicalDecimalString(input) {
  if (input === null || input === undefined) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed === '') return null;
    if (!/^[+-]?(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return null;
    return trimmed;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    return String(input);
  }
  return null;
}

/** Coerce a World Bank region object into id/value parts. */
function regionParts(region) {
  return {
    regionId: region?.id ?? null,
    regionName: region?.value ?? null,
  };
}

// ============================================================
// countries
// ============================================================

export async function upsertCountry(db, row) {
  await queryRun(
    db,
    `
    INSERT INTO countries (
      id, iso2, iso3, name, region, region_id, admin_region, income_level,
      lending_type, capital_city, is_aggregate, aggregate_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      iso2             = excluded.iso2,
      iso3             = excluded.iso3,
      name             = excluded.name,
      region           = excluded.region,
      region_id        = excluded.region_id,
      admin_region     = excluded.admin_region,
      income_level     = excluded.income_level,
      lending_type     = excluded.lending_type,
      capital_city     = excluded.capital_city,
      is_aggregate     = excluded.is_aggregate,
      aggregate_reason = excluded.aggregate_reason,
      updated_at       = excluded.updated_at
  `,
    [
      row.id,
      nz(row.iso2),
      nz(row.iso3 ?? row.id),
      row.name,
      nz(row.region),
      nz(row.regionId),
      nz(row.adminRegion),
      nz(row.incomeLevel),
      nz(row.lendingType),
      nz(row.capitalCity),
      row.isAggregate ? 1 : 0,
      nz(row.aggregateReason),
      nowIso(),
    ],
  );
  // Outside the O7 publish: derived metadata cannot be maintained, so it is
  // invalidated (readers fall back to exact scans while absent).
  await invalidateDatasetState(db);
}

/** Bulk upsert metadata without opening a transaction (for use inside a publish transaction). */
export async function upsertCountriesInner(db, rows) {
  const statement = `
    INSERT INTO countries (
      id, iso2, iso3, name, region, region_id, admin_region, income_level,
      lending_type, capital_city, is_aggregate, aggregate_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      iso2             = excluded.iso2,
      iso3             = excluded.iso3,
      name             = excluded.name,
      region           = excluded.region,
      region_id        = excluded.region_id,
      admin_region     = excluded.admin_region,
      income_level     = excluded.income_level,
      lending_type     = excluded.lending_type,
      capital_city     = excluded.capital_city,
      is_aggregate     = excluded.is_aggregate,
      aggregate_reason = excluded.aggregate_reason,
      updated_at       = excluded.updated_at
  `;
  // Phase 6C O1: rows stream through per-chunk builders; no statement array
  // for the whole input is ever materialized.
  await batchRun(db, rows, {
    build: (row) => [
      row.id,
      nz(row.iso2),
      nz(row.iso3 ?? row.id),
      row.name,
      nz(row.region),
      nz(row.regionId),
      nz(row.adminRegion),
      nz(row.incomeLevel),
      nz(row.lendingType),
      nz(row.capitalCity),
      row.isAggregate ? 1 : 0,
      nz(row.aggregateReason),
      nowIso(),
    ],
    sql: statement,
  });
  return rows.length;
}

/** Bulk upsert metadata inside a single transaction. */
export function upsertCountries(db, rows) {
  return transaction(db, async (tx) => {
    const n = await upsertCountriesInner(tx, rows);
    await invalidateDatasetState(tx);
    return n;
  });
}

export async function getCountry(db, iso3) {
  return (
    (await queryGet(db, 'SELECT * FROM countries WHERE id = ? OR iso3 = ? LIMIT 1', [
      String(iso3).toUpperCase(),
      String(iso3).toUpperCase(),
    ])) ?? null
  );
}

/**
 * Country metadata by ISO 3166-1 alpha-2 code (geolocation providers return
 * alpha-2; the application reasons in ISO3). Case-insensitive. Returns null
 * for unknown codes — including World Bank aggregate rows, which carry no
 * usable iso2 and therefore never match.
 */
export async function getCountryByIso2(db, iso2) {
  const code = String(iso2 ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  return (await queryGet(db, 'SELECT * FROM countries WHERE UPPER(iso2) = ? LIMIT 1', [code])) ?? null;
}

/** All metadata rows, aggregates included unless excluded. */
export async function listCountries(db, { includeAggregates = true } = {}) {
  const sql = includeAggregates
    ? 'SELECT * FROM countries ORDER BY name'
    : 'SELECT * FROM countries WHERE is_aggregate = 0 ORDER BY name';
  return queryAll(db, sql);
}

/** Non-aggregate countries/economies, sorted by ISO3. */
export async function listEligibleCountries(db) {
  return queryAll(db, 'SELECT * FROM countries WHERE is_aggregate = 0 ORDER BY id');
}

/** Entities that were flagged as aggregates. */
export async function listAggregateCountries(db) {
  return queryAll(db, 'SELECT * FROM countries WHERE is_aggregate = 1 ORDER BY id');
}

/**
 * The eligible metadata universe size.
 *
 * This is the count of countries/economies that MAY be ranked. It is NOT the
 * denominator of any ranking: the denominator is the count of those entities
 * holding a valid observation for a given year and indicator.
 */
export async function countEligibleCountries(db) {
  const row = await queryGet(db, 'SELECT COUNT(*) AS n FROM countries WHERE is_aggregate = 0');
  return row.n;
}

export async function countAllCountries(db) {
  const row = await queryGet(db, 'SELECT COUNT(*) AS n FROM countries');
  return row.n;
}

export async function countAggregateCountries(db) {
  const row = await queryGet(db, 'SELECT COUNT(*) AS n FROM countries WHERE is_aggregate = 1');
  return row.n;
}

/**
 * Country-group discovery for movement family sections (no hardcoding).
 * `col` is an internal allowlisted column name, never end-user input.
 */
const COUNTRY_GROUP_COLUMNS = Object.freeze(['income_level', 'region', 'admin_region', 'lending_type']);

function assertGroupColumn(col) {
  if (!COUNTRY_GROUP_COLUMNS.includes(col)) throw new Error(`Invalid country group column: ${col}`);
  return col;
}

/** Distinct non-null values of a metadata column across eligible countries. */
export async function listDistinctCountryColumn(db, col) {
  assertGroupColumn(col);
  return queryAll(
    db,
    `SELECT DISTINCT ${col} AS v FROM countries WHERE is_aggregate = 0 AND ${col} IS NOT NULL`,
  );
}

/** Eligible country ids holding one metadata value (uppercase ISO3). */
export async function listCountryIdsByColumn(db, col, value) {
  assertGroupColumn(col);
  const rows = await queryAll(db, `SELECT id FROM countries WHERE is_aggregate = 0 AND ${col} = ?`, [value]);
  return rows.map((r) => String(r.id).toUpperCase());
}

/** Per-value eligible counts of a metadata column (group catalog). */
export async function countCountryGroupsByColumn(db, col) {
  assertGroupColumn(col);
  return queryAll(
    db,
    `SELECT ${col} AS value, COUNT(*) AS eligibleCount FROM countries WHERE is_aggregate = 0 AND ${col} IS NOT NULL GROUP BY ${col} ORDER BY ${col}`,
  );
}

// ============================================================
// indicators
// ============================================================

export async function upsertIndicatorInner(db, metric) {
  await queryRun(
    db,
    `
    INSERT INTO indicators (code, metric_key, name, unit, source, source_note, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      metric_key  = excluded.metric_key,
      name        = excluded.name,
      unit        = excluded.unit,
      source      = excluded.source,
      source_note = excluded.source_note,
      updated_at  = excluded.updated_at
  `,
    [
      metric.indicatorCode,
      metric.key,
      nz(metric.name ?? metric.label),
      nz(metric.unit),
      nz(metric.source ?? 'World Development Indicators'),
      nz(metric.sourceNote),
      nowIso(),
    ],
  );
}

/**
 * Standalone indicator upsert (own statement, outside the O7 publish).
 * Invalidates derived metadata like the other standalone writers: the
 * publish loop uses upsertIndicatorInner so mid-transaction invalidation
 * can never wipe the row being maintained.
 */
export async function upsertIndicator(db, metric) {
  await upsertIndicatorInner(db, metric);
  // Outside the O7 publish: invalidate derived metadata (see upsertCountry).
  await invalidateDatasetState(db);
}

export async function getIndicatorByMetricKey(db, metricKey) {
  return (await queryGet(db, 'SELECT * FROM indicators WHERE metric_key = ?', [metricKey])) ?? null;
}

export async function getIndicatorByCode(db, code) {
  return (await queryGet(db, 'SELECT * FROM indicators WHERE code = ?', [code])) ?? null;
}

export async function listIndicators(db) {
  return queryAll(db, 'SELECT * FROM indicators ORDER BY id');
}

/** Independent catalog reads used once per refresh target. */
export async function getRefreshCatalog(db) {
  const [countries, indicators] = await batchGet(db, [
    { sql: 'SELECT * FROM countries ORDER BY name' },
    { sql: 'SELECT * FROM indicators ORDER BY id' },
  ]);
  return { countries, indicators };
}

/** Highest committed vintage per requested indicator/range, independent of dataset-wide MAX. */
export async function getRefreshVintageFloors(db, metricKeys, startYear, endYear) {
  if (!metricKeys.length) return [];
  return queryAll(db, `SELECT i.metric_key AS metricKey, MAX(o.wb_last_updated) AS vintage
    FROM indicators i JOIN observations o ON o.indicator_id=i.id
    WHERE i.metric_key IN (${metricKeys.map(() => '?').join(',')}) AND o.year BETWEEN ? AND ?
    GROUP BY i.metric_key`, [...metricKeys, startYear, endYear]);
}

// ============================================================
// observations
// ============================================================

/**
 * Insert or update one raw observation.
 * The numeric value is stored exactly as received (REAL, no rounding) along
 * with its canonical decimal string (value_raw TEXT, for audit). Callers may
 * omit valueRaw, in which case it defaults to String(value).
 *
  * Phase 7B note: direct observation writes outside the O7 publish in
  * wb/ingest.js invalidate (delete) dataset_state instead of maintaining
  * it — readers fall back to exact scans while the row is absent, so a
  * derived row can never go stale. All production writes flow through
  * refreshData (which maintains the row atomically); standalone calls
  * exist for tests/seeds.
  *
 * Transport note (Phase 6A): REAL values are bound as canonical decimal
 * STRINGS, never as JSON numbers. Remote database protocols can serialize
 * JSON numbers with fewer than 17 significant digits, silently shifting
 * sub-ulp values (observed: tiny historic FX/index magnitudes drifted by
 * 1 ulp through Turso). SQLite parses the decimal text into the exact
 * nearest double, so string binding round-trips bitwise-identically on every
 * backend while storing the identical REAL. Callers must still pass the
 * numeric value (validation/type contract unchanged); only the binding form
 * differs.
 */
export async function upsertObservation(db, { countryId, indicatorId, year, value, valueRaw, wbLastUpdated }) {
  const raw = valueRaw ?? (value === null || value === undefined ? null : String(value));
  // Bind finite REALs as text; anything else passes through untouched.
  const numericBinding = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  await queryRun(
    db,
    `
    INSERT INTO observations (country_id, indicator_id, year, value, value_raw, wb_last_updated, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(country_id, indicator_id, year) DO UPDATE SET
      value           = excluded.value,
      value_raw       = excluded.value_raw,
      wb_last_updated = excluded.wb_last_updated,
      fetched_at      = excluded.fetched_at
  `,
    [countryId, indicatorId, year, numericBinding, nz(raw), nz(wbLastUpdated), nowIso()],
  );
  // Outside the O7 publish: invalidate derived metadata (see upsertCountry).
  await invalidateDatasetState(db);
}

export function observationTransportBatchRows(client) {
  return ['http', 'ws'].includes(client.protocol) ? 2000 : 500;
}

/**
 * Bulk upsert observations without opening a transaction (for use inside a
 * publish transaction). Returns rows written.
 *
 * Phase 6C O1/O2: `mapRow` transforms each row lazily per publish chunk
 * (never a whole-array pre-copy); callers release input rows once their
 * upsert completes (the refresh loop clears each indicator's staged rows
 * right after publishing them).
 */
export async function upsertObservationsInner(db, rows, mapRow = null, transportRows = 500) {
  const conflict = `
    ON CONFLICT(country_id, indicator_id, year) DO UPDATE SET
      value           = excluded.value,
      value_raw       = excluded.value_raw,
      wb_last_updated = excluded.wb_last_updated,
      fetched_at      = excluded.fetched_at
  `;
  // Keep SQLite's established 500-row batches. Network clients use bounded
  // 2,000-row transport batches, with the same 100-row SQL statements
  // (700 parameters, below SQLite's 999 legacy limit).
  // Delta planning upstream still determines the exact writes; no live
  // observation outside these rows is touched.
  const argsFor = (row) => {
      const source = mapRow ? mapRow(row) : row;
      const raw =
        source.valueRaw ?? (source.value === null || source.value === undefined ? null : String(source.value));
      // REAL-as-text binding: see upsertObservation (Phase 6A transport note).
      const numericBinding =
        typeof source.value === 'number' && Number.isFinite(source.value) ? String(source.value) : source.value;
      return [
        source.countryId,
        source.indicatorId,
        source.year,
        numericBinding,
        nz(raw),
        nz(source.wbLastUpdated),
        nowIso(),
      ];
  };
  for (let offset = 0; offset < rows.length; offset += transportRows) {
    const statements = [];
    const end = Math.min(offset + transportRows, rows.length);
    for (let start = offset; start < end; start += 100) {
      const part = rows.slice(start, Math.min(start + 100, end));
      statements.push({
        sql: `INSERT INTO observations (country_id, indicator_id, year, value, value_raw, wb_last_updated, fetched_at)
          VALUES ${part.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')} ${conflict}`,
        args: part.flatMap(argsFor),
      });
    }
    await batchRun(db, statements);
  }
  return rows.length;
}

/** Bulk upsert observations in one transaction. Returns rows written. */
export function upsertObservations(db, rows) {
  return transaction(db, async (tx) => {
    const n = await upsertObservationsInner(tx, rows, null, observationTransportBatchRows(db));
    // Outside the O7 publish: invalidate derived metadata (see upsertCountry).
    await invalidateDatasetState(tx);
    return n;
  });
}

/**
 * Delete stored observations for one indicator inside an inclusive year range.
 *
 * Used ONLY by the atomic refresh publication to reconcile a refreshed
 * metric/year range against the new staged World Bank payload: a value the
 * World Bank no longer supplies must disappear instead of lingering as stale
 * data. Never deletes other metrics or years outside the refreshed range.
 * Callers must run this inside the publish transaction.
 *
 * @returns {number} deleted row count
 */
export async function deleteObservationsForIndicatorYears(db, indicatorId, startYear, endYear) {
  const info = await queryRun(
    db,
    'DELETE FROM observations WHERE indicator_id = ? AND year BETWEEN ? AND ?',
    [indicatorId, startYear, endYear],
  );
  return info.changes;
}

/** Validated removed identities only; caller owns the atomic publication. */
export async function deleteObservationKeysInner(db, indicatorId, rows) {
  await batchRun(db, rows, {
    sql: 'DELETE FROM observations WHERE country_id = ? AND indicator_id = ? AND year = ?',
    build: row => [row.countryId, indicatorId, row.year],
  });
}

/** Five bounded SELECTs in one read batch: one committed snapshot, no per-metric I/O. */
export async function getOverviewInputs(db, metricKeys, country, startYear, endYear) {
  const marks = metricKeys.map(() => '?').join(',');
  const queries = [
    { sql: 'SELECT COUNT(*) AS n FROM countries WHERE is_aggregate = 0' },
    { sql: 'SELECT * FROM countries WHERE id = ? OR iso3 = ? LIMIT 1', args: [country, country] },
    { sql: `SELECT i.*, EXISTS(SELECT 1 FROM observations o JOIN countries c ON c.id=o.country_id
        WHERE o.indicator_id=i.id AND c.is_aggregate=0 AND o.value IS NOT NULL LIMIT 1) AS hasData
        FROM indicators i WHERE i.metric_key IN (${marks})`, args: metricKeys },
    { sql: `SELECT i.metric_key AS metricKey, o.country_id AS iso3, c.name, o.year, o.value, o.value_raw AS valueRaw
        FROM indicators i JOIN observations o ON o.indicator_id=i.id JOIN countries c ON c.id=o.country_id
        WHERE i.metric_key IN (${marks}) AND o.year BETWEEN ? AND ? AND c.is_aggregate=0 AND o.value IS NOT NULL
        ORDER BY i.metric_key,o.year,o.country_id`, args: [...metricKeys, startYear, endYear] },
    { sql: `SELECT i.metric_key AS metricKey, o.year, o.value, o.value_raw AS valueRaw
        FROM indicators i JOIN observations o ON o.indicator_id=i.id
        WHERE i.metric_key IN (${marks}) AND o.country_id=? AND o.year BETWEEN ? AND ?
        ORDER BY i.metric_key,o.year`, args: [...metricKeys, country, startYear - 1, endYear] },
  ];
  // The SDK guarantees a batch transaction. Use explicit read mode, also locally.
  // Exotic test handles without batch support still need the same read snapshot.
  let rows;
  if (typeof db.batch === 'function') rows = (await db.batch(queries, 'read')).map(r => r.rows);
  else {
    const tx = await db.transaction('read');
    try { rows = await batchGet(tx, queries); } finally { tx.close(); }
  }
  return { eligibleUniverse: Number(rows[0][0].n), focus: rows[1][0] ?? null,
    indicators: new Map(rows[2].map(row => [row.metric_key, row])), eligibleRows: rows[3], focusRows: rows[4] };
}

export async function getObservation(db, countryId, indicatorId, year) {
  return (
    (await queryGet(
      db,
      'SELECT * FROM observations WHERE country_id = ? AND indicator_id = ? AND year = ?',
      [countryId, indicatorId, year],
    )) ?? null
  );
}

/**
 * Stored observation tuples for one indicator across an inclusive year range,
 * for the Phase 6C O10 unchanged-indicator proof. Minimal columns only
 * (identity + exact stored value + exact stored raw string + the stored
 * provenance stamp); one indicator at a time, so peak memory stays bounded.
 * Includes aggregate-typed rows: the comparison must cover everything the
 * publish would rewrite.
 *
 * `wbLastUpdated` is carried so the caller can tell whether the stored rows
 * still carry the CURRENT upstream vintage (a metadata-only advance is then
 * required) without a second query over the same range.
 *
 * @returns {{countryId:string, year:number, value:number, valueRaw:string|null, wbLastUpdated:string|null}[]}
 */
export async function getObservationsForCompare(db, indicatorId, startYear, endYear, { ordered = true } = {}) {
  return queryAll(
    db,
    `SELECT country_id AS countryId, year, value, value_raw AS valueRaw,
            wb_last_updated AS wbLastUpdated
       FROM observations
       WHERE indicator_id = ? AND year BETWEEN ? AND ?
       ${ordered ? 'ORDER BY country_id, year' : ''}`,
    [indicatorId, startYear, endYear],
  );
}

/**
 * Advance ONLY the World Bank provenance stamp of the stored rows of one
 * indicator inside an inclusive year range.
 *
 * Used when the upstream payload is proven VALUE-IDENTICAL to what is
 * already stored but the upstream `lastupdated` (the release vintage) has
 * advanced. The economic values and their raw decimal representation are
 * untouched: only the metadata column is rewritten, and only for the rows
 * that actually carry a different stamp.
 *
 * Rationale: `observations.wb_last_updated` records the WDI `lastupdated` of
 * the payload that produced the stored row (schema.sql). A row left behind
 * by an upstream release that changed nothing but its metadata would keep the
 * PREVIOUS release's stamp, and the dataset's derived vintage (MAX of that
 * column) would then describe an older release than the one the pipeline has
 * actually retrieved.
 *
 * Must run inside the atomic publish transaction: a failed refresh must never
 * publish a partial provenance advance.
 *
 * @returns {number} number of rows whose stamp actually changed
 */
export async function updateObservationsProvenanceInner(
  db,
  indicatorId,
  startYear,
  endYear,
  wbLastUpdated,
) {
  const target =
    wbLastUpdated === null || wbLastUpdated === undefined || wbLastUpdated === ''
      ? null
      : wbLastUpdated;
  if (target === null) return 0;
  const info = await queryRun(
    db,
    `UPDATE observations
        SET wb_last_updated = ?
      WHERE indicator_id = ?
        AND year BETWEEN ? AND ?
        AND wb_last_updated IS NOT ?`,
    [target, indicatorId, startYear, endYear, target],
  );
  return info.changes;
}

/** Exact element-wise observation comparison with O10 identity semantics. */
function observationTuplesEqual(aRows, bRows) {
  if (!Array.isArray(aRows) || !Array.isArray(bRows)) return false;
  if (aRows.length !== bRows.length) return false;
  const byKey = new Map();
  for (const row of aRows) {
    const key = `${row.countryId}\n${row.year}`;
    if (byKey.has(key)) return false;
    byKey.set(key, row);
  }
  for (const row of bRows) {
    const key = `${row.countryId}\n${row.year}`;
    const match = byKey.get(key);
    if (!match) return false;
    if (!Object.is(match.value, row.value) && match.value !== row.value) return false;
    if ((match.valueRaw ?? null) !== (row.valueRaw ?? null)) return false;
    byKey.delete(key);
  }
  return byKey.size === 0;
}

const countryIdentity = (row) =>
    JSON.stringify([
      row.id,
      row.iso2 ?? null,
      row.iso3 ?? null,
      row.name ?? null,
      row.region ?? null,
      row.region_id ?? null,
      row.admin_region ?? null,
      row.income_level ?? null,
      row.lending_type ?? null,
      row.capital_city ?? null,
      row.is_aggregate ?? 0,
      row.aggregate_reason ?? null,
    ]);

/** Symmetric country-metadata comparison (both directions must agree). */
function countryRowsEqual(aRows, bRows) {
  if (!Array.isArray(aRows) || !Array.isArray(bRows)) return false;
  if (aRows.length !== bRows.length) return false;
  const aNorm = aRows.map(countryIdentity).sort();
  const bNorm = bRows.map(countryIdentity).sort();
  return aNorm.every((v, i) => v === bNorm[i]);
}

/**
 * Phase 8N: stored-content equivalence across two database handles.
 *
 * Compares what is actually stored — every indicator's full observation set
 * with O10 identity semantics plus symmetric country metadata — using the
 * same minimal-column reads as the O10 proof, one indicator at a time.
 * Pure reads: no transaction, no World Bank fetch, no writes, no memo
 * interaction. Used by guarded recovery to prove a behind-on-timestamps
 * primary already holds byte-identical content, so promotion needs no
 * catch-up refresh at all.
 *
 * @returns {{identical:boolean, comparedIndicators:number, differingIndicators:string[], countriesMatch:boolean, rowsCompared:number}}
 */
export async function compareDatasetContent(dbA, dbB, { compareVintages = false } = {}) {
  const catalogs = compareVintages ? await Promise.all([getRefreshCatalog(dbA), getRefreshCatalog(dbB)]) : null;
  const [indicatorsA, indicatorsB] = catalogs ? catalogs.map(catalog => catalog.indicators) : await Promise.all([listIndicators(dbA), listIndicators(dbB)]);
  const byCodeA = new Map(indicatorsA.map((row) => [row.code, row]));
  const byCodeB = new Map(indicatorsB.map((row) => [row.code, row]));
  const codeSet = new Set([...byCodeA.keys(), ...byCodeB.keys()]);
  const codes = compareVintages ? [...codeSet].sort() : codeSet;
  const differingIndicators = [];
  const differingVintages = [];
  const differingMetadata = [];
  const hashA = compareVintages ? createHash('sha256') : null;
  const hashB = compareVintages ? createHash('sha256') : null;
  let comparedIndicators = 0;
  let rowsCompared = 0;
  for (const code of codes) {
    const a = byCodeA.get(code);
    const b = byCodeB.get(code);
    if (!a || !b) {
      differingIndicators.push(code);
      if (compareVintages) {
        const existing = a ?? b;
        const rows = await getObservationsForCompare(a ? dbA : dbB, existing.id, 1000, 9999);
        const hash = a ? hashA : hashB;
        hash.update(JSON.stringify([[existing.code, existing.metric_key, existing.name, existing.unit, existing.source, existing.source_note],
          rows.map(row => [row.countryId, row.year, row.value, row.valueRaw ?? null, row.wbLastUpdated ?? null])]));
        rowsCompared += rows.length;
        differingVintages.push(code);
        differingMetadata.push(code);
      }
      continue;
    }
    comparedIndicators += 1;
    const [rowsA, rowsB] = await Promise.all([
      getObservationsForCompare(dbA, a.id, compareVintages ? 1000 : 1900, compareVintages ? 9999 : 2100),
      getObservationsForCompare(dbB, b.id, compareVintages ? 1000 : 1900, compareVintages ? 9999 : 2100),
    ]);
    rowsCompared += rowsA.length + rowsB.length;
    if (compareVintages) {
      const metadata = row => [row.code, row.metric_key, row.name, row.unit, row.source, row.source_note];
      const colsA = metadata(a), colsB = metadata(b);
      if (JSON.stringify(colsA) !== JSON.stringify(colsB)) differingMetadata.push(code);
      let economicMatch = rowsA.length === rowsB.length;
      let vintageMatch = economicMatch;
      if (economicMatch) {
        for (let index = 0; index < rowsA.length; index += 1) {
          const left = rowsA[index], right = rowsB[index];
          const sameKey = left.countryId === right.countryId && left.year === right.year;
          if (!sameKey || left.value !== right.value || (left.valueRaw ?? null) !== (right.valueRaw ?? null)) economicMatch = false;
          if (!sameKey || (left.wbLastUpdated ?? null) !== (right.wbLastUpdated ?? null)) vintageMatch = false;
          if (!economicMatch && !vintageMatch) break;
        }
      }
      if (!economicMatch) differingIndicators.push(code);
      if (!vintageMatch) differingVintages.push(code);
      const tuples = rows => rows.map(row => [row.countryId, row.year, row.value, row.valueRaw ?? null, row.wbLastUpdated ?? null]);
      hashA.update(JSON.stringify([colsA, tuples(rowsA)]));
      hashB.update(JSON.stringify([colsB, tuples(rowsB)]));
    } else if (!observationTuplesEqual(rowsA, rowsB)) differingIndicators.push(code);
  }
  const [countriesA, countriesB] = catalogs ? catalogs.map(catalog => catalog.countries) : await Promise.all([listCountries(dbA), listCountries(dbB)]);
  const countriesMatch = countryRowsEqual(countriesA, countriesB);
  if (compareVintages) {
    hashA.update(JSON.stringify(countriesA.map(countryIdentity).sort()));
    hashB.update(JSON.stringify(countriesB.map(countryIdentity).sort()));
  }
  return {
    identical: differingIndicators.length === 0 && countriesMatch && differingVintages.length === 0 && differingMetadata.length === 0,
    comparedIndicators,
    differingIndicators,
    countriesMatch,
    rowsCompared,
    ...(compareVintages ? { differingVintages, differingMetadata, fingerprints: { a: hashA.digest('hex'), b: hashB.digest('hex') } } : {}),
  };
}

/**
 * Proof for promotion, distinct from symmetric economic-content comparison.
 * The candidate must cover every fallback key. A changed value requires a
 * strictly newer source vintage on that very observation. Local run IDs and
 * retrieval clocks cannot prove this relationship across databases.
 */
export async function verifyRecoveryCoverage(primary, fallback, signal) {
  let p;
  let f;
  try {
    signal?.throwIfAborted();
    p = await primary.transaction('read');
    signal?.throwIfAborted();
    f = await fallback.transaction('read');
    const [pIndicators, fIndicators] = await Promise.all([listIndicators(p), listIndicators(f)]);
    const [pCountries, fCountries] = await Promise.all([listCountries(p), listCountries(f)]);
    if (pIndicators.some((row) => METRICS[row.metric_key]?.indicatorCode !== row.code
        || (row.source != null && row.source !== 'World Development Indicators'))) {
      return { safe: false, reason: 'indicator-identity', rowsCompared: 0 };
    }
    signal?.throwIfAborted();
    const countryById = new Map(pCountries.map((row) => [row.id, countryIdentity(row)]));
    if (fCountries.some((row) => countryById.get(row.id) !== countryIdentity(row))) {
      return { safe: false, reason: 'country-metadata', rowsCompared: 0 };
    }
    const eligibleIds = new Set(pCountries.filter((row) => row.is_aggregate === 0).map((row) => row.id));
    const pByCode = new Map(pIndicators.map((row) => [row.code, row]));
    const fByCode = new Map(fIndicators.map((row) => [row.code, row]));
    const metadata = (row) => JSON.stringify([row.metric_key, row.unit, row.source]);
    let primaryRows = 0;
    let fallbackRows = 0;
    let eligible = false;
    for (const code of new Set([...fByCode.keys(), ...pByCode.keys()])) {
      signal?.throwIfAborted();
      const a = pByCode.get(code);
      const b = fByCode.get(code);
      if (!a || (b && metadata(a) !== metadata(b))) {
        return { safe: false, reason: 'indicator-coverage', rowsCompared: primaryRows + fallbackRows };
      }
      const [pRows, fRows] = await Promise.all([
        getObservationsForCompare(p, a.id, 1000, 9999),
        b ? getObservationsForCompare(f, b.id, 1000, 9999) : [],
      ]);
      primaryRows += pRows.length;
      fallbackRows += fRows.length;
      const key = (row) => `${row.countryId}:${row.year}`;
      const pByKey = new Map(pRows.map((row) => [key(row), row]));
      eligible ||= pRows.some((row) => eligibleIds.has(row.countryId));
      if (pRows.some((row) => !countryById.has(row.countryId) || !Number.isInteger(row.year) || !Number.isFinite(row.value)
          || (row.valueRaw != null && canonicalDecimalString(row.valueRaw) === null))) {
        return { safe: false, reason: 'invalid-observations', rowsCompared: primaryRows + fallbackRows };
      }
      for (const previous of fRows) {
        const next = pByKey.get(key(previous));
        if (!next) return { safe: false, reason: 'observation-coverage', rowsCompared: primaryRows + fallbackRows };
        const older = previous.wbLastUpdated != null &&
          (next.wbLastUpdated == null || next.wbLastUpdated < previous.wbLastUpdated);
        const revised = next.value !== previous.value || next.valueRaw !== previous.valueRaw;
        const newer = revised && next.wbLastUpdated > previous.wbLastUpdated
          && isWdiVintage(next.wbLastUpdated) && isWdiVintage(previous.wbLastUpdated);
        if (older || (revised && !newer)) {
          return { safe: false, reason: 'observation-vintage-or-content', rowsCompared: primaryRows + fallbackRows };
        }
      }
    }
    // Compare counts against the scans to reject orphan indicators and rows
    // outside the supported annual key space instead of skipping them.
    const [pCount, fCount] = await Promise.all([countObservations(p), countObservations(f)]);
    const safe = eligible && fallbackRows > 0 && pCount === primaryRows && fCount === fallbackRows;
    return { safe, reason: safe ? 'verified' : 'invalid-observations', rowsCompared: primaryRows + fallbackRows };
  } finally {
    try { f?.close(); } finally { p?.close(); }
  }
}

/**
 * Every eligible (non-aggregate) observation for one indicator and year.
 *
 * This is the exact input to a level ranking. Aggregates are excluded here at
 * the SQL level, mirroring the single filtering rule in domain/universe.js.
 * valueRaw is audit-only: calculations must use the numeric value.
 *
 * @returns {{iso3:string, name:string, value:number, valueRaw:string|null}[]}
 */
export async function getEligibleObservations(db, indicatorId, year) {
  return queryAll(
    db,
    `
      SELECT o.country_id AS iso3,
              c.name       AS name,
              o.value      AS value,
              o.value_raw  AS valueRaw
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.year = ?
        AND c.is_aggregate = 0
        AND o.value IS NOT NULL
    `,
    [indicatorId, year],
  );
}

/** Eligible observations for one indicator across a year range. */
export async function getEligibleObservationsRange(db, indicatorId, startYear, endYear) {
  return queryAll(
    db,
    `
      SELECT o.country_id AS iso3,
              c.name       AS name,
              o.year       AS year,
              o.value      AS value,
              o.value_raw  AS valueRaw
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.year BETWEEN ? AND ?
        AND c.is_aggregate = 0
        AND o.value IS NOT NULL
      ORDER BY o.year, o.country_id
    `,
    [indicatorId, startYear, endYear],
  );
}

/**
 * Eligible observations for one indicator across an explicit year list.
 *
 * Single-statement atomic read for comparisons: both years come from one
 * query so a concurrent refresh cannot change one side halfway through the
 * assembly. Rows carry the vintage columns so the service can detect mixed
 * vintages without a second query.
 *
 * @param {object} db
 * @param {number} indicatorId
 * @param {number[]} years e.g. [yearA, yearB]
 * @returns {{iso3:string, name:string, year:number, value:number, valueRaw:string|null, wbLastUpdated:string|null, fetchedAt:string|null}[]}
 */
export async function getEligibleObservationsForYears(db, indicatorId, years) {
  const unique = [...new Set((years ?? []).filter((y) => Number.isInteger(y)))].sort((a, b) => a - b);
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => '?').join(',');
  return queryAll(
    db,
    `
      SELECT o.country_id AS iso3,
              c.name       AS name,
              o.year       AS year,
              o.value      AS value,
              o.value_raw  AS valueRaw,
              o.wb_last_updated AS wbLastUpdated,
              o.fetched_at AS fetchedAt
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.year IN (${placeholders})
        AND c.is_aggregate = 0
        AND o.value IS NOT NULL
      ORDER BY o.year, o.country_id
    `,
    [indicatorId, ...unique],
  );
}

/**
 * Stored observations for an explicit list of country/aggregate codes over an
 * explicit list of years.
 *
 * Compare-specific bulk read: it replaces the per-entity, per-year
 * `getObservation` round trips with ONE statement, and it deliberately does
 * NOT filter on `c.is_aggregate`, because an official World Bank aggregate
 * is a first-class entity of a comparison (its published observation is used
 * as published, never reconstructed). The aggregate filter of
 * `getEligibleObservationsForYears` remains the ranking-universe rule and is
 * untouched.
 *
 * The query is served by idx_observations_country
 * (country_id, indicator_id, year); no full-table scan is introduced.
 *
 * @param {object} db
 * @param {number} indicatorId
 * @param {string[]} iso3List
 * @param {number[]} years
 * @returns {{iso3:string, name:string|null, year:number, value:number, valueRaw:string|null, wbLastUpdated:string|null}[]}
 */
export async function getObservationsForEntityList(db, indicatorId, iso3List, years) {
  const codes = [...new Set((iso3List ?? []).map((c) => String(c).toUpperCase()).filter(Boolean))].sort();
  const uniqueYears = [...new Set((years ?? []).filter((y) => Number.isInteger(y)))].sort((a, b) => a - b);
  if (codes.length === 0 || uniqueYears.length === 0) return [];
  const codePlaceholders = codes.map(() => '?').join(',');
  const yearPlaceholders = uniqueYears.map(() => '?').join(',');
  return queryAll(
    db,
    `
      SELECT o.country_id AS iso3,
             c.name       AS name,
             o.year       AS year,
             o.value      AS value,
             o.value_raw  AS valueRaw,
             o.wb_last_updated AS wbLastUpdated
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.country_id IN (${codePlaceholders})
        AND o.year IN (${yearPlaceholders})
      ORDER BY o.country_id, o.year
    `,
    [indicatorId, ...codes, ...uniqueYears],
  );
}

/**
 * Cheap, index-served signature of one indicator's stored rows for a year set.
 *
 * Used by the Compare cache as a second invalidation signal next to the
 * dataset content version: it changes when rows are added or removed for the
 * indicator, and when the World Bank vintage stamps of its rows change — so
 * an in-place correction of the stored provenance cannot be served from a
 * stale cached comparison. It deliberately does not sum the values: the
 * dataset content version is the authority for value mutations (it advances
 * inside the publish transaction), and a float sum would make the key
 * fragile.
 *
 * @param {object} db
 * @param {number} indicatorId
 * @param {number[]} years
 * @returns {{rows:number, minVintage:string|null, maxVintage:string|null}}
 */
export async function getObservationYearSignature(db, indicatorId, years) {
  const unique = [...new Set((years ?? []).filter((y) => Number.isInteger(y)))].sort((a, b) => a - b);
  if (unique.length === 0) return { rows: 0, minVintage: null, maxVintage: null };
  const placeholders = unique.map(() => '?').join(',');
  const row = await queryGet(
    db,
    `SELECT COUNT(*) AS rows,
            MIN(o.wb_last_updated) AS minVintage,
            MAX(o.wb_last_updated) AS maxVintage
       FROM observations o
      WHERE o.indicator_id = ?
        AND o.year IN (${placeholders})`,
    [indicatorId, ...unique],
  );
  return {
    rows: Number(row?.rows ?? 0),
    minVintage: row?.minVintage ?? null,
    maxVintage: row?.maxVintage ?? null,
  };
}

/**
 * Bulk economy metadata for a supplied ISO3 list.
 *
 * @param {object} db
 * @param {string[]} iso3List
 */
export async function getCountriesByIso3List(db, iso3List) {
  const unique = [...new Set((iso3List ?? []).map((s) => String(s).toUpperCase()))].sort();
  if (unique.length === 0) return [];
  const placeholders = unique.map(() => '?').join(',');
  return queryAll(db, `SELECT * FROM countries WHERE id IN (${placeholders}) ORDER BY id`, unique);
}

/**
 * Vintage summary for one indicator across explicit years (eligible rows only).
 *
 * @returns {{lastUpdatedValues:string[], fetchedAtMin:string|null, fetchedAtMax:string|null, rowCount:number}|null}
 */
export async function getVintageForIndicatorYears(db, indicatorId, years) {
  const unique = [...new Set((years ?? []).filter((y) => Number.isInteger(y)))].sort((a, b) => a - b);
  if (unique.length === 0) return null;
  const placeholders = unique.map(() => '?').join(',');
  const rows = await queryAll(
    db,
    `
      SELECT o.wb_last_updated AS wbLastUpdated,
              MIN(o.fetched_at) AS fetchedAtMin,
              MAX(o.fetched_at) AS fetchedAtMax,
              COUNT(*) AS rowCount
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.year IN (${placeholders})
        AND c.is_aggregate = 0
        AND o.value IS NOT NULL
      GROUP BY o.wb_last_updated
    `,
    [indicatorId, ...unique],
  );
  if (!rows || rows.length === 0) return null;
  let fetchedAtMin = null;
  let fetchedAtMax = null;
  let rowCount = 0;
  const lastUpdatedValues = [];
  for (const r of rows) {
    lastUpdatedValues.push(r.wbLastUpdated ?? null);
    if (r.fetchedAtMin && (!fetchedAtMin || r.fetchedAtMin < fetchedAtMin)) fetchedAtMin = r.fetchedAtMin;
    if (r.fetchedAtMax && (!fetchedAtMax || r.fetchedAtMax > fetchedAtMax)) fetchedAtMax = r.fetchedAtMax;
    rowCount += r.rowCount ?? 0;
  }
  lastUpdatedValues.sort();
  return { lastUpdatedValues, fetchedAtMin, fetchedAtMax, rowCount };
}

/**
 * Dataset fingerprint for cross-request consistency.
 *
 * Lets the frontend detect whether two successive responses came from the
 * same retrieval generation.
 *
 * Phase 7B: served from dataset_state (1 row) when derived, with identical
 * values and shape; absent row falls back to the legacy scans exactly.
 */
export async function getDatasetFingerprint(db) {
  const latestRun = await getLatestFetchRun(db);
  const lastSuccessAt = successfulSourceCheckTime(latestRun);
  const state = await getDatasetState(db);
  if (state) {
    return {
      lastSuccessAt,
      maxFetchedAt: state.maxFetchedAt,
      observationCount: state.observationCount,
      runId: latestRun?.id ?? null,
    };
  }
  const maxRow = await queryGet(db, 'SELECT MAX(fetched_at) AS t FROM observations');
  const maxFetched = maxRow?.t ?? null;
  const observationCount = await countObservations(db);
  return {
    lastSuccessAt,
    maxFetchedAt: maxFetched,
    observationCount,
    runId: latestRun?.id ?? null,
  };
}

/** Observations for one country across a year range (e.g. India's timeline). */
export async function getCountryObservationsRange(db, indicatorId, iso3, startYear, endYear) {
  return queryAll(
    db,
    `
      SELECT year, value, value_raw AS valueRaw
      FROM observations
      WHERE indicator_id = ? AND country_id = ? AND year BETWEEN ? AND ?
      ORDER BY year
    `,
    [indicatorId, String(iso3).toUpperCase(), startYear, endYear],
  );
}

/** Annual eligible coverage and genuinely usable same-economy YoY pairs. */
export async function getAnnualPairCoverage(db, indicatorId, maxYear, withPairs = true) {
  if(!withPairs)return queryAll(db,`SELECT o.year, COUNT(*) AS observations, 0 AS validPairs, MAX(o.wb_last_updated) AS vintage
    FROM observations o JOIN countries c ON c.id=o.country_id
    WHERE o.indicator_id=? AND o.year BETWEEN 1960 AND ? AND c.is_aggregate=0 GROUP BY o.year ORDER BY o.year`,[indicatorId,maxYear]);
  return queryAll(db, `SELECT o.year, COUNT(*) AS observations,
      SUM(CASE WHEN p.value > 0 THEN 1 ELSE 0 END) AS validPairs,
      MAX(o.wb_last_updated) AS vintage
    FROM observations o JOIN countries c ON c.id=o.country_id
    LEFT JOIN observations p ON p.country_id=o.country_id AND p.indicator_id=o.indicator_id AND p.year=o.year-1
    WHERE o.indicator_id=? AND o.year BETWEEN 1960 AND ? AND c.is_aggregate=0
    GROUP BY o.year ORDER BY o.year`, [indicatorId, maxYear]);
}

/** Availability needs indexed identities/range, not an ever-growing year IN list. */
export async function getEntityAvailabilityRows(db, indicatorId, codes, endYear) {
  if (!codes.length) return [];
  const marks=codes.map(()=>'?').join(',');
  return queryAll(db,`SELECT country_id AS iso3,year,value,wb_last_updated AS wbLastUpdated
    FROM observations WHERE indicator_id=? AND country_id IN (${marks}) AND year BETWEEN 1960 AND ?
    ORDER BY country_id,year`,[indicatorId,...codes,endYear]);
}

/** Bounded country history with one predecessor for each requested YoY source. */
export async function getFocusHistoryRows(db, country, metricKeys, startYear, endYear, growthKeys = []) {
  const selectors = metricKeys.map(() => '?').join(', ');
  const predecessors = growthKeys.length ? growthKeys.map(() => '?').join(', ') : 'NULL';
  return queryAll(db, `
    SELECT i.metric_key AS metricKey, i.code, o.year, o.value, o.value_raw AS valueRaw,
           o.wb_last_updated AS vintage
      FROM indicators i
      JOIN observations o ON o.indicator_id = i.id
     WHERE i.metric_key IN (${selectors}) AND o.country_id = ?
       AND o.year BETWEEN CASE WHEN i.metric_key IN (${predecessors}) THEN ? ELSE ? END AND ?
     ORDER BY i.metric_key, o.year
  `, [...metricKeys, country, ...growthKeys, startYear - 1, startYear, endYear]);
}

/** How many eligible entities hold a valid value for indicator+year. */
export async function countEligibleObservations(db, indicatorId, year) {
  const row = await queryGet(
    db,
    `
      SELECT COUNT(*) AS n
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ?
        AND o.year = ?
        AND c.is_aggregate = 0
        AND o.value IS NOT NULL
    `,
    [indicatorId, year],
  );
  return row.n;
}

/**
 * Country ids holding a stored valid observation for one indicator, any
 * entity type (aggregates included — callers decide eligibility). One batched
 * query for entity-discovery `hasData` annotation; optional year narrows to
 * that year, otherwise any stored year counts.
 *
 * @returns {Set<string>} uppercase country ids
 */
export async function getObservedCountryIds(db, indicatorId, year = null) {
  const rows =
    year === null || year === undefined
      ? await queryAll(
          db,
          'SELECT DISTINCT country_id AS id FROM observations WHERE indicator_id = ? AND value IS NOT NULL',
          [indicatorId],
        )
      : await queryAll(
          db,
          'SELECT DISTINCT country_id AS id FROM observations WHERE indicator_id = ? AND year = ? AND value IS NOT NULL',
          [indicatorId, year],
        );
  return new Set(rows.map((r) => String(r.id).toUpperCase()));
}

/** Total stored observations, optionally for one indicator. */
export async function countObservations(db, indicatorId = null) {
  if (indicatorId === null) {
    const row = await queryGet(db, 'SELECT COUNT(*) AS n FROM observations');
    return row.n;
  }
  const row = await queryGet(db, 'SELECT COUNT(*) AS n FROM observations WHERE indicator_id = ?', [indicatorId]);
  return row.n;
}

/** Available year range for the whole database or one indicator (eligible observations only). */
export async function getYearRange(db, indicatorId = null) {
  const row =
    indicatorId === null
      ? await queryGet(
          db,
          `SELECT MIN(o.year) AS minYear, MAX(o.year) AS maxYear
              FROM observations o
              JOIN countries c ON c.id = o.country_id
              WHERE c.is_aggregate = 0`,
        )
      : await queryGet(
          db,
          `SELECT MIN(o.year) AS minYear, MAX(o.year) AS maxYear
              FROM observations o
              JOIN countries c ON c.id = o.country_id
              WHERE o.indicator_id = ? AND c.is_aggregate = 0`,
          [indicatorId],
        );
  return { minYear: row?.minYear ?? null, maxYear: row?.maxYear ?? null };
}

/**
 * Whether one indicator holds at least one eligible stored observation.
 * Single-row existence probe (indexed, LIMIT 1) with the exact eligible
 * predicate getYearRange() uses — lets callers that already know their
 * year bounds skip the full-metric MIN/MAX scan while keeping the same
 * empty outcome for never-ingested metrics.
 */
export async function hasEligibleObservationsForIndicator(db, indicatorId) {
  const row = await queryGet(
    db,
    `SELECT 1 AS one
       FROM observations o
       JOIN countries c ON c.id = o.country_id
       WHERE o.indicator_id = ? AND c.is_aggregate = 0 AND o.value IS NOT NULL
       LIMIT 1`,
    [indicatorId],
  );
  return row !== null;
}

/** Distinct years holding at least one eligible observation, ascending. */
export async function listYearsWithData(db, indicatorId) {
  const rows = await queryAll(
    db,
    `
      SELECT DISTINCT o.year AS year
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      WHERE o.indicator_id = ? AND c.is_aggregate = 0 AND o.value IS NOT NULL
      ORDER BY o.year
    `,
    [indicatorId],
  );
  return rows.map((r) => r.year);
}

/**
 * Eligible-data years for one metric key, ascending.
 *
 * Phase 7B: served from dataset_state years_json when derived (0
 * observation reads; same predicate and order as listYearsWithData via the
 * shared builder). Falls back to the per-indicator DISTINCT scan when the
 * row is absent/corrupt, the metric key is unknown, or the indicator row is
 * missing — identical values either way.
 */
export async function getMetricYears(db, metricKey) {
  const state = await getDatasetState(db);
  const list = state ? parseDatasetYears(state)?.perMetric?.[metricKey] : undefined;
  if (Array.isArray(list)) return [...list].sort((a, b) => a - b);
  const indicator = await getIndicatorByMetricKey(db, metricKey);
  if (!indicator) return [];
  return listYearsWithData(db, indicator.id);
}

/**
 * Every year that holds at least one eligible observation for ANY metric, plus
 * the same list per metric.
 *
 * The year filter must be derived from the stored data (specification section 8),
 * never from a hardcoded 2000-2025 range, so a newer World Bank vintage becomes
 * selectable as soon as it has been ingested.
 *
 * Single-statement implementation: one GROUP BY over (metric, year) replaces
 * the historical 1 + N DISTINCT queries (global plus one per indicator) with
 * byte-identical semantics — same eligible-observation predicate, same
 * ascending year order, same per-metric key order (indicator-catalog order),
 * same null min/max on empty. See test/years.test.js for the equivalence
 * proof and backend/phase4-baseline notes for measured plans.
 */
/** Single group-by behind both listAvailableYears() and dataset_state years_json. */
const AVAILABLE_YEARS_GROUP_SQL = `
      SELECT i.metric_key AS metric_key, o.year AS year
      FROM observations o
      JOIN countries c ON c.id = o.country_id
      JOIN indicators i ON i.id = o.indicator_id
      WHERE c.is_aggregate = 0 AND o.value IS NOT NULL
      GROUP BY i.metric_key, o.year
      ORDER BY i.metric_key, o.year
    `;

export async function listAvailableYears(db) {
  const indicators = await listIndicators(db);
  const rows = await queryAll(db, AVAILABLE_YEARS_GROUP_SQL);
  return buildYearsPayload(indicators, rows);
}

/**
 * Assemble the available-years payload from an indicator catalog and
 * (metric_key, year) group rows. Shared by listAvailableYears() and the
 * Phase 7B dataset_state maintenance so the stored years_json can never
 * drift from the scanned answer: same predicate, same ascending order, same
 * per-metric catalog order, same null min/max on empty. Global `years` is
 * the exact union of the per-metric sets (never one indicator's list).
 *
 * @param {{metric_key:string}[]} indicators catalog order
 * @param {{metric_key:string, year:number}[]} rows group-by output
 */
export function buildYearsPayload(indicators, rows) {
  const perMetric = {};
  for (const indicator of indicators) perMetric[indicator.metric_key] = [];

  const yearSet = new Set();
  for (const row of rows ?? []) {
    if (Object.hasOwn(perMetric, row.metric_key)) perMetric[row.metric_key].push(row.year);
    yearSet.add(row.year);
  }
  const years = [...yearSet].sort((a, b) => a - b);

  return {
    years,
    minYear: years.length ? Math.min(...years) : null,
    maxYear: years.length ? Math.max(...years) : null,
    perMetric,
  };
}

/**
 * Scan the maximum non-null World Bank provenance stamp actually STORED in
 * the observations table.
 *
 * This is the single authoritative source for the dataset vintage. It is kept
 * deliberately separate from getMaxWbLastUpdated(), which serves the cached
 * dataset_state value to ordinary readers: a writer that derives the cached
 * value FROM the cached value can never advance it (that self-reference is
 * what froze the reported vintage on an upstream release).
 *
 * The scan runs where the dataset state is actually recomputed (a content
 * change) and where a consistency check demands it — never on an ordinary
 * read path.
 */
export async function scanMaxWbLastUpdated(db) {
  const row = await queryGet(
    db,
    'SELECT MAX(wb_last_updated) AS v FROM observations WHERE wb_last_updated IS NOT NULL',
  );
  return row?.v ?? null;
}

/**
 * Latest upstream World Bank vintage behind the stored dataset: the maximum
 * non-null `wb_last_updated` across observations (each row carries the WDI
 * `lastupdated` metadata from its own retrieval). Null when nothing stored.
 * Read-only derivation — no ingestion semantics involved.
 *
 * Phase 7B: served from dataset_state when derived (stored-dataset vintage,
 * exactly the scan's value); absent row falls back to the legacy scan.
 *
 * READ ONLY. Never use this function as the source when WRITING the derived
 * dataset_state row — use scanMaxWbLastUpdated() for that (see
 * computeDatasetState).
 */
export async function getMaxWbLastUpdated(db) {
  const state = await getDatasetState(db);
  if (state) return state.maxWbLastUpdated;
  return await scanMaxWbLastUpdated(db);
}

/**
 * Country-level coverage for one indicator+year:
 *   eligible universe, valid observations, entities lacking an observation.
 */
export async function getCoverageCounts(db, indicatorId, year) {
  const eligible = await countEligibleCountries(db);
  const valid = await countEligibleObservations(db, indicatorId, year);
  return {
    eligibleUniverse: eligible,
    validObservations: valid,
    missingObservations: Math.max(0, eligible - valid),
  };
}

// ============================================================
// fetch_runs
// ============================================================

export async function startFetchRun(db, meta) {
  const rows = await queryAll(
    db,
    `
    INSERT INTO fetch_runs (
      started_at, status, trigger, endpoint, requested_start_year, requested_end_year,
      fetched_start_year, fetched_end_year, indicators
    ) VALUES (?, 'running', ?, ?, ?, ?, ?, ?, ?) RETURNING id
  `,
    [
      nowIso(),
      nz(meta.trigger),
      nz(meta.endpoint),
      nz(meta.requestedStartYear),
      nz(meta.requestedEndYear),
      nz(meta.fetchedStartYear),
      nz(meta.fetchedEndYear),
      nz(Array.isArray(meta.indicators) ? meta.indicators.join(',') : meta.indicators),
    ],
  );
  return Number(rows[0]?.id);
}

export async function finishFetchRun(db, id, patch) {
  // Phase 8E: ONE terminal metadata JSON per refresh (persisted indicator
  // summary). Merged into this existing final UPDATE — no extra statement,
  // no per-indicator writes, never observation data. Best-effort on legacy
  // databases missing the column (falls back to the pre-8E UPDATE).
  const progressSummaryJson =
    patch.progressSummary !== undefined && patch.progressSummary !== null
      ? typeof patch.progressSummary === 'string'
        ? patch.progressSummary
        : JSON.stringify(patch.progressSummary)
      : null;
  const withSummary = `
    UPDATE fetch_runs SET
      completed_at            = ?,
      status                  = ?,
      wb_last_updated         = ?,
      countries_rows          = ?,
      rows_retrieved          = ?,
      rows_upserted           = ?,
      rows_null_skipped       = ?,
      rows_skipped_unchanged  = ?,
      rows_aggregate_excluded = ?,
      rows_aggregate_stored   = ?,
      rows_blank_iso3_skipped = ?,
      rows_unknown_country    = ?,
      rows_with_value         = ?,
      rows_non_finite_skipped = ?,
      rows_invalid_year       = ?,
      pages_fetched           = ?,
      requests                = ?,
      universe_snapshot       = ?,
      error_message           = ?,
      progress_summary        = ?
    WHERE id = ?
  `;
  const withoutSummary = `
    UPDATE fetch_runs SET
      completed_at            = ?,
      status                  = ?,
      wb_last_updated         = ?,
      countries_rows          = ?,
      rows_retrieved          = ?,
      rows_upserted           = ?,
      rows_null_skipped       = ?,
      rows_skipped_unchanged  = ?,
      rows_aggregate_excluded = ?,
      rows_aggregate_stored   = ?,
      rows_blank_iso3_skipped = ?,
      rows_unknown_country    = ?,
      rows_with_value         = ?,
      rows_non_finite_skipped = ?,
      rows_invalid_year       = ?,
      pages_fetched           = ?,
      requests                = ?,
      universe_snapshot       = ?,
      error_message           = ?
    WHERE id = ?
  `;
  const baseArgs = [
    nowIso(),
    patch.status ?? 'success',
    nz(patch.wbLastUpdated),
    patch.countriesRows ?? 0,
    patch.rowsRetrieved ?? 0,
    patch.rowsUpserted ?? 0,
    patch.rowsNullSkipped ?? 0,
    patch.rowsSkippedUnchanged ?? 0,
    patch.rowsAggregateExcluded ?? 0,
    patch.rowsAggregateStored ?? 0,
    patch.rowsBlankIso3Skipped ?? 0,
    patch.rowsUnknownCountry ?? 0,
    patch.rowsWithValue ?? 0,
    patch.rowsNonFiniteSkipped ?? 0,
    patch.rowsInvalidYear ?? 0,
    patch.pagesFetched ?? 0,
    patch.requests ?? 0,
    patch.universeSnapshot ? JSON.stringify(patch.universeSnapshot) : null,
    nz(patch.errorMessage),
  ];
  try {
    await queryRun(db, withSummary, [...baseArgs, progressSummaryJson, id]);
  } catch (error) {
    if (/no such column/i.test(error?.message ?? '')) {
      await queryRun(db, withoutSummary, [...baseArgs, id]);
      return;
    }
    throw error;
  }
}

/**
 * Phase 8E: parse a persisted progress_summary JSON value.
 * Returns null for anything missing/unparseable — callers fall back to live
 * progress or to a pending list. Never throws.
 */
export function parseProgressSummary(value) {
  if (value === null || value === undefined) return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object') return null;
    if (!Array.isArray(parsed.metricKeys) || typeof parsed.labels !== 'object' || parsed.labels === null)
      return null;
    if (!Array.isArray(parsed.steps)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Classify terminal run metadata without changing its committed history. */
export function refreshRunOutcome(run, summary = parseProgressSummary(run?.progress_summary)) {
  if (!run) return null;
  if (summary?.outcome) return summary.outcome;
  if (run.status === 'success') return (summary?.counts?.updated ?? run.rows_upserted ?? 0) > 0 ? 'success_changed' : 'success_unchanged';
  const error = run.error_message ?? '';
  if (/vintage is missing or older|acquisition window expired/i.test(error) || summary?.timing?.retryNotBeforeMs > 0) return 'source_deferred';
  if (run.status === 'partial') return 'source_partial';
  if (/commit outcome could not be verified/i.test(error)) return 'publication_unverified';
  if (/interrupted before completion/i.test(error)) return 'interrupted';
  if (summary?.failurePhase === 'publication' || summary?.timing?.publicationMs > 0) return 'publication_failed';
  if (run.status === 'failed' && /World Bank|indicator.*failed/i.test(error)) return 'source_failed';
  if (run.status === 'failed' && run.trigger === 'sync') return 'synchronization_failed';
  return run.status === 'failed' ? 'refresh_failed' : 'in_progress';
}

/** Older ledgers omitted the offending indicator when vintage validation threw
 * outside the acquisition catch. Reconstruct that explicit failure from the
 * recorded canonical source code, without modifying historical rows. */
export function normalizeRefreshProgress(run) {
  const summary = parseProgressSummary(run?.progress_summary);
  if (!summary) return null;
  const outcome = refreshRunOutcome(run, summary);
  const code = /vintage is missing or older than the committed data for ([A-Z0-9.]+)\./i.exec(run.error_message ?? '')?.[1];
  const metricKey = code && Object.keys(METRICS).find(key => METRICS[key].indicatorCode === code);
  if (!metricKey || !summary.steps.some(step => step.metricKey === metricKey && step.status === 'not_attempted')) return { ...summary, outcome };
  const steps = summary.steps.map(step => step.metricKey === metricKey
    ? { ...step, status: 'failed', error: run.error_message, at: run.completed_at ?? null } : step);
  const count = status => steps.filter(step => step.status === status).length;
  return { ...summary, outcome, failurePhase: summary.failurePhase ?? 'source', steps,
    counts: { total: steps.length, updated: count('published'), unchanged: count('unchanged'), failed: count('failed'), notAttempted: count('not_attempted') } };
}

/**
 * Persist the per-year ingest counters for a run (replacing any earlier attempt
 * for the same run/metric/year so a retried run cannot double count).
 * Transaction-free variant for use inside the atomic publish transaction.
 *
 * @param {object} db
 * @param {number} runId
 * @param {object[]} rows one entry per metric and year
 */
export async function upsertIngestYearStatsInner(db, runId, rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const columns = `
    INSERT INTO ingest_year_stats (
      fetch_run_id, metric_key, indicator_code, year,
      rows_received, rows_with_value, rows_written, rows_null_skipped,
      rows_non_finite_skipped, rows_invalid_year, rows_blank_iso3_skipped,
      rows_aggregate_excluded, rows_aggregate_stored, rows_unknown_country
    ) VALUES`;
  const conflict = `
    ON CONFLICT(fetch_run_id, metric_key, year) DO UPDATE SET
      indicator_code          = excluded.indicator_code,
      rows_received           = excluded.rows_received,
      rows_with_value         = excluded.rows_with_value,
      rows_written            = excluded.rows_written,
      rows_null_skipped       = excluded.rows_null_skipped,
      rows_non_finite_skipped = excluded.rows_non_finite_skipped,
      rows_invalid_year       = excluded.rows_invalid_year,
      rows_blank_iso3_skipped = excluded.rows_blank_iso3_skipped,
      rows_aggregate_excluded = excluded.rows_aggregate_excluded,
      rows_aggregate_stored   = excluded.rows_aggregate_stored,
      rows_unknown_country    = excluded.rows_unknown_country
  `;
  const writable = rows.filter(row => row?.year !== null && row?.year !== undefined);
  const argsFor = row => [
          runId,
          row.metricKey,
          nz(row.indicatorCode),
          row.year,
          row.rowsReceived ?? 0,
          row.rowsWithValue ?? 0,
          row.rowsWritten ?? 0,
          row.rowsNullSkipped ?? 0,
          row.rowsNonFiniteSkipped ?? 0,
          row.rowsInvalidYear ?? 0,
          row.rowsBlankIso3Skipped ?? 0,
          row.rowsAggregateExcluded ?? 0,
          row.rowsAggregateStored ?? 0,
          row.rowsUnknownCountry ?? 0,
  ];
  // 50 rows × 14 parameters per statement; one bounded transport batch
  // for each 500 audit rows, without losing any per-year counters.
  for (let offset = 0; offset < writable.length; offset += 500) {
    const statements = [];
    const end = Math.min(offset + 500, writable.length);
    for (let start = offset; start < end; start += 50) {
      const part = writable.slice(start, Math.min(start + 50, end));
      statements.push({ sql: `${columns} ${part.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')} ${conflict}`,
        args: part.flatMap(argsFor) });
    }
    await batchRun(db, statements);
  }
  return writable.length;
}

/**
 * Persist the per-year ingest counters for a run (replacing any earlier attempt
 * for the same run/metric/year so a retried run cannot double count).
 *
 * @param {object} db
 * @param {number} runId
 * @param {object[]} rows one entry per metric and year
 */
export function upsertIngestYearStats(db, runId, rows) {
  return transaction(db, async (tx) => upsertIngestYearStatsInner(tx, runId, rows));
}

/**
 * Per-year ingest counters recorded for one metric.
 *
 * Ordering is deterministic: for a single year the LATEST fetch run comes
 * first (ORDER BY fetch_run_id DESC) so callers can take index [0] as the
 * latest applicable run. The multi-year form is ordered by year ascending
 * with the latest run first within each year, for the same reason.
 */
export async function getIngestYearStats(db, metricKey, options = {}) {
  if (options.year !== undefined && options.year !== null) {
    return (
      (await queryAll(
        db,
        'SELECT * FROM ingest_year_stats WHERE metric_key = ? AND year = ? ORDER BY fetch_run_id DESC',
        [metricKey, options.year],
      )) ?? []
    );
  }
  return queryAll(db, 'SELECT * FROM ingest_year_stats WHERE metric_key = ? ORDER BY year ASC, fetch_run_id DESC', [
    metricKey,
  ]);
}

/**
 * Latest recorded ingest counters for one metric and year (latest fetch run).
 * Returns null when the year was never ingested for that metric.
 *
 * NOTE: this returns counters from ANY run status, including failed/partial
 * attempts. It is suitable for audit history, but MUST NOT be used as current
 * authoritative coverage evidence — use getLatestSuccessfulIngestYearStat.
 */
export async function getLatestIngestYearStat(db, metricKey, year) {
  if (year === null || year === undefined) return null;
  return (await getIngestYearStats(db, metricKey, { year }))[0] ?? null;
}

/**
 * Latest ingest counters for several years of one metric from the latest
 * SUCCESSFULLY PUBLISHED run only (same contract as
 * getLatestSuccessfulIngestYearStat, one round trip instead of one per
 * year). Returns a Map of year → row (years never ingested are absent).
 */
export async function getLatestSuccessfulIngestYearStats(db, metricKey, years) {
  const unique = [...new Set((years ?? []).filter((y) => y !== null && y !== undefined))];
  if (unique.length === 0) return new Map();
  const placeholders = unique.map(() => '?').join(',');
  const rows = await queryAll(
    db,
    `SELECT s.* FROM ingest_year_stats s
       JOIN fetch_runs r ON r.id = s.fetch_run_id
       WHERE s.metric_key = ? AND s.year IN (${placeholders}) AND r.status = 'success'
       ORDER BY s.fetch_run_id DESC`,
    [metricKey, ...unique],
  );
  const byYear = new Map();
  for (const row of rows) {
    if (!byYear.has(row.year)) byYear.set(row.year, row);
  }
  return byYear;
}
/**
 * Latest ingest counters for one metric and year from the latest SUCCESSFULLY
 * PUBLISHED run only. Failed/partial runs remain visible in the audit trail
 * (getIngestYearStats / listFetchRuns) but can never masquerade as current
 * authoritative coverage evidence.
 * Returns null when no successful run ingested that metric/year.
 */
export async function getLatestSuccessfulIngestYearStat(db, metricKey, year) {
  if (year === null || year === undefined) return null;
  return (
    (await queryGet(
      db,
      `SELECT s.* FROM ingest_year_stats s
          JOIN fetch_runs r ON r.id = s.fetch_run_id
          WHERE s.metric_key = ? AND s.year = ? AND r.status = 'success'
          ORDER BY s.fetch_run_id DESC LIMIT 1`,
      [metricKey, year],
    )) ?? null
  );
}

/**
 * The universe snapshot recorded by the most recent successful run (eligible and
 * aggregate entity ids as fetched from the World Bank metadata).
 *
 * @returns {{runId:number, completedAt:string|null, snapshot:object}|null}
 */
export async function getLatestUniverseSnapshot(db, options = {}) {
  const excludeRunId = options.excludeRunId ?? null;
  const row = await queryGet(
    db,
    `SELECT id, completed_at, universe_snapshot
        FROM fetch_runs
        WHERE status = 'success' AND universe_snapshot IS NOT NULL AND id != ?
        ORDER BY id DESC LIMIT 1`,
    [excludeRunId ?? -1],
  );
  if (!row || !row.universe_snapshot) return null;
  return {
    runId: row.id,
    completedAt: row.completed_at ?? null,
    snapshot: JSON.parse(row.universe_snapshot),
  };
}

/**
 * The universe snapshot recorded by ONE specific run, used to compare the
 * eligible metadata universe between two different retrievals.
 *
 * @returns {{runId:number, completedAt:string|null, snapshot:object}|null}
 */
export async function getUniverseSnapshotByRun(db, runId) {
  if (runId === null || runId === undefined) return null;
  const row = await queryGet(db, 'SELECT id, completed_at, universe_snapshot FROM fetch_runs WHERE id = ? LIMIT 1', [
    runId,
  ]);
  if (!row || !row.universe_snapshot) return null;
  return {
    runId: row.id,
    completedAt: row.completed_at ?? null,
    snapshot: JSON.parse(row.universe_snapshot),
  };
}

export async function getFetchRunStatus(db, id) {
  return (await queryGet(db, 'SELECT status FROM fetch_runs WHERE id = ?', [id]))?.status ?? null;
}

export async function getLatestFetchRun(db, { status = 'success' } = {}) {
  if (status) {
    return (
      (await queryGet(db, 'SELECT * FROM fetch_runs WHERE status = ? ORDER BY id DESC LIMIT 1', [status])) ?? null
    );
  }
  return (await queryGet(db, 'SELECT * FROM fetch_runs ORDER BY id DESC LIMIT 1')) ?? null;
}

export async function listFetchRuns(db, limit = 20) {
  return queryAll(db, 'SELECT * FROM fetch_runs ORDER BY id DESC LIMIT ?', [limit]);
}

/**
 * Latest terminal refresh, including legacy or interrupted runs without a summary.
 * Metadata-only fetch_runs probe (tiny table, no observation scan). Returns
 * the raw row or null. Callers parse progress_summary with
 * parseProgressSummary() and derive duration from started/completed_at.
 */
export async function getLatestPersistedProgress(db) {
  try {
    return (
      (await queryGet(
        db,
        "SELECT * FROM fetch_runs WHERE status IN ('success','failed','partial') ORDER BY id DESC LIMIT 1",
      )) ?? null
    );
  } catch (error) {
    // Legacy database without the column (migration not yet applied):
    // behave as "no persisted summary" rather than breaking status.
    if (/no such column/i.test(error?.message ?? '')) return null;
    throw error;
  }
}

/** Source-check time is shared by validated acquisitions; local run completion
 * remains an independent audit event. Legacy records retain their own clock. */
export function successfulSourceCheckTime(run) {
  if (!run || run.status !== 'success') return null;
  const summary = parseProgressSummary(run.progress_summary);
  if (summary?.sourceCheck) return paginationProof(run)?.checkedAt ?? null;
  // Historical shared replays recorded zero requests and no acquisition proof.
  // Their completion time cannot establish a successful source check.
  if (!paginationProof(run) && (run.rows_retrieved > 0 || run.trigger === 'sync' || summary?.timing?.sourceRequests === 0)) return null;
  return run.completed_at ?? null;
}

/** The original counters describe HTTP performed by this target. Replay proof
 * describes the actual acquisition and must cover every requested series. */
export function paginationProof(run) {
  if (!run?.universe_snapshot || run.status !== 'success') return null;
  try {
    const snapshot = JSON.parse(run.universe_snapshot);
    if (!Array.isArray(snapshot.eligibleIds) || !Array.isArray(snapshot.aggregateIds)) return null;
  } catch { return null; }
  const proof = parseProgressSummary(run.progress_summary)?.sourceCheck;
  if (!proof) return run.pages_fetched > 0 && run.requests >= run.pages_fetched && Number.isFinite(Date.parse(run.completed_at))
    ? { kind: 'legacy', checkedAt: run.completed_at, id: `legacy:${run.completed_at}:${run.id}`,
      pagesFetched: run.pages_fetched, requests: run.requests, sourceRequests: parseProgressSummary(run.progress_summary)?.timing?.sourceRequests ?? null } : null;
  if (!Number.isFinite(Date.parse(proof.checkedAt)) || !(proof.pagesFetched > 0) || !(proof.requests > 0)) return null;
  if (proof.kind === 'legacy') {
    const peer = parseProgressSummary(run.progress_summary)?.peer;
    return ['sqlite','turso'].includes(peer?.provider) && Number.isInteger(peer?.runId) ? proof : null;
  }
  if (proof.kind !== 'acquisition' || typeof proof.id !== 'string' || !proof.id || proof.requests < proof.pagesFetched) return null;
  const codes = String(run.indicators ?? '').split(',').filter(Boolean).sort();
  const series = proof.series;
  if (!Array.isArray(series) || !codes.length || !series.every(item => item && typeof item.code === 'string') ||
      JSON.stringify(series.map(item => item.code).sort()) !== JSON.stringify(codes)) return null;
  if (!series.every(item => item.pagesFetched > 0 && item.pagesFetched === item.declaredPages &&
      Number.isInteger(item.declaredTotal) && item.declaredTotal === item.receivedRows)) return null;
  if (series.reduce((sum, item) => sum + item.pagesFetched, 0) !== proof.pagesFetched ||
      series.reduce((sum, item) => sum + item.receivedRows, 0) !== run.rows_retrieved) return null;
  return proof;
}

export async function getLastSuccessfulFetchTime(db) {
  return successfulSourceCheckTime(await getLatestFetchRun(db));
}

// ============================================================
// dataset_state: derived authoritative metadata (Phase 7B)
// ============================================================
// Single row (id = 1) describing the committed observations generation.
// Written ONLY inside the O7 publish transaction (or one-time bootstrap);
// absent row means "unknown" and every reader falls back to legacy scans.
// Field semantics are documented on the table in schema.sql.

/** The dataset_state row, or null when never derived. Null (never throws
 * for a missing table) on legacy databases predating the Phase 7B table:
 * every reader treats that as "unknown" and uses its legacy scan path. */
export async function getDatasetState(db) {
  try {
    return (
      (await queryGet(
        db,
        `SELECT id,
              observation_count AS observationCount,
              max_fetched_at AS maxFetchedAt,
              max_wb_last_updated AS maxWbLastUpdated,
              years_json AS yearsJson,
              content_version AS contentVersion,
              integrity_verified_content_version AS integrityVerifiedContentVersion,
              integrity_checks_json AS integrityChecksJson,
              updated_run_id AS updatedRunId,
              updated_at AS updatedAt
         FROM dataset_state WHERE id = 1`,
      )) ?? null
    );
  } catch (error) {
    if (/no such table/i.test(error?.message ?? '')) return null;
    if (/no such column/i.test(error?.message ?? '')) {
      // Table predates integrity_checks_json: same row without it.
      const legacy = await queryGet(
        db,
        `SELECT id,
                observation_count AS observationCount,
                max_fetched_at AS maxFetchedAt,
                max_wb_last_updated AS maxWbLastUpdated,
                years_json AS yearsJson,
                content_version AS contentVersion,
                integrity_verified_content_version AS integrityVerifiedContentVersion,
                updated_run_id AS updatedRunId,
                updated_at AS updatedAt
           FROM dataset_state WHERE id = 1`,
      );
      if (!legacy) return null;
      return { ...legacy, integrityChecksJson: null };
    }
    throw error;
  }
}

/** Parse the stored years payload ({perMetric, years}) or null when corrupt. */
export function parseDatasetYears(state) {
  if (!state?.yearsJson || typeof state.yearsJson !== 'string') return null;
  try {
    const parsed = JSON.parse(state.yearsJson);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.perMetric || typeof parsed.perMetric !== 'object') return null;
    if (!Array.isArray(parsed.years)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Exact scan-derived dataset state (one-time bootstrap, shadow-equivalence
 * validation, and changed-refresh maintenance inside the publish tx).
 * Derives COUNT(*) + MAX(fetched_at) + MAX(wb_last_updated) in one scan,
 * and batches it with the indicator catalog and shared available-years group-by.
 *
 * The vintage is scanned from the observations table directly.
 * It is never taken from the cached dataset_state
 * row: deriving a field from the cache that holds that same field makes the
 * cache self-perpetuating and freezes the reported vintage across upstream
 * releases.
 */
export async function computeDatasetState(db) {
  const [[totals], indicators, rows] = await batchGet(db, [
    { sql: 'SELECT COUNT(*) AS n, MAX(fetched_at) AS t, MAX(wb_last_updated) AS vintage FROM observations' },
    { sql: 'SELECT * FROM indicators ORDER BY id' },
    { sql: AVAILABLE_YEARS_GROUP_SQL },
  ]);
  const payload = buildYearsPayload(indicators, rows);
  return {
    observationCount: totals.n,
    maxFetchedAt: totals.t ?? null,
    maxWbLastUpdated: totals.vintage ?? null,
    yearsJson: JSON.stringify({ perMetric: payload.perMetric, years: payload.years }),
  };
}

/** Write the dataset_state row (for use inside the atomic publish transaction). */
export async function upsertDatasetStateInner(db, fields) {
  await queryRun(
    db,
    `INSERT INTO dataset_state (
       id, observation_count, max_fetched_at, max_wb_last_updated, years_json,
       content_version, integrity_verified_content_version, integrity_checks_json,
       updated_run_id, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       observation_count                = excluded.observation_count,
       max_fetched_at                   = excluded.max_fetched_at,
       max_wb_last_updated              = excluded.max_wb_last_updated,
       years_json                       = excluded.years_json,
       content_version                  = excluded.content_version,
       integrity_verified_content_version = excluded.integrity_verified_content_version,
       integrity_checks_json            = excluded.integrity_checks_json,
       updated_run_id                   = excluded.updated_run_id,
       updated_at                       = excluded.updated_at`,
    [
      fields.observationCount ?? 0,
      nz(fields.maxFetchedAt),
      nz(fields.maxWbLastUpdated),
      fields.yearsJson ?? '{"perMetric":{},"years":[]}',
      fields.contentVersion ?? 0,
      fields.integrityVerifiedContentVersion ?? null,
      nz(fields.integrityChecksJson),
      nz(fields.updatedRunId),
      nowIso(),
    ],
  );
}

/**
 * Insert the dataset_state row only when absent (boot bootstrap).
 * INSERT OR IGNORE (not upsert): a concurrent successful publish always
 * wins, so a stale bootstrap can never overwrite freshly published values.
 * @returns {boolean} whether the row was inserted.
 */
export async function insertDatasetStateIfAbsent(db, fields) {
  const info = await queryRun(
    db,
    `INSERT OR IGNORE INTO dataset_state (
       id, observation_count, max_fetched_at, max_wb_last_updated, years_json,
       content_version, integrity_verified_content_version, integrity_checks_json,
       updated_run_id, updated_at
     ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fields.observationCount ?? 0,
      nz(fields.maxFetchedAt),
      nz(fields.maxWbLastUpdated),
      fields.yearsJson ?? '{"perMetric":{},"years":[]}',
      fields.contentVersion ?? 0,
      fields.integrityVerifiedContentVersion ?? null,
      nz(fields.integrityChecksJson),
      nz(fields.updatedRunId),
      nowIso(),
    ],
  );
  return info.changes === 1;
}

/**
 * Record that `contentVersion` passed the full expensive integrity battery,
 * persisting the expensive check results alongside the mark.
 * Conditional on the version being unchanged since the verification started,
 * so a concurrent publish can never be marked verified by a stale scan.
 * @returns {boolean} whether the mark was applied.
 */
export async function markIntegrityVerified(db, contentVersion, expensiveChecks = null) {
  let checksJson = null;
  if (Array.isArray(expensiveChecks)) {
    try {
      checksJson = JSON.stringify(expensiveChecks);
    } catch {
      checksJson = null;
    }
  }
  const info = await queryRun(
    db,
    'UPDATE dataset_state SET integrity_verified_content_version = ?, integrity_checks_json = ?, updated_at = ? WHERE id = 1 AND content_version = ?',
    [contentVersion, checksJson, nowIso(), contentVersion],
  );
  return info.changes === 1;
}

/**
 * Check names owned by the expensive integrity battery (served/stored as
 * one unit with integrity_verified_content_version). Must match the checks
 * runExpensiveIntegrityChecks() produces.
 */
export const EXPENSIVE_CHECK_NAMES = Object.freeze([
  'C.unknown_iso3',
  'D.duplicate_observation',
  'E.invalid_year',
  'F.non_finite_value',
  'F.raw_round_trip',
  'L.vintage_provenance',
]);

/**
 * Validate persisted expensive checks: an array with exactly the expensive
 * battery's check names, in any order. Anything else means
 * "not trustworthy" and the caller must rescan.
 */
export function parseStoredIntegrityChecks(state) {
  if (!state?.integrityChecksJson || typeof state.integrityChecksJson !== 'string') return null;
  try {
    const parsed = JSON.parse(state.integrityChecksJson);
    if (!Array.isArray(parsed)) return null;
    const names = parsed.map((c) => c?.check).sort();
    if (JSON.stringify(names) !== JSON.stringify([...EXPENSIVE_CHECK_NAMES].sort())) return null;
    if (!parsed.every((c) => c && (c.status === 'pass' || c.status === 'fail'))) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Drop the dataset_state row (best-effort, never throws).
 *
 * Called by standalone write entry points below: observation/country/
 * indicator writes outside the O7 publish cannot maintain the derived row
 * (they lack the publish's atomic unit), so the row is invalidated instead
 * of left stale — readers fall back to exact scans while it is absent.
 * Production writes flow exclusively through refreshData (Inner variants),
 * which maintain the row; standalone wrappers exist for tests/seeds.
 */
export async function invalidateDatasetState(db) {
  try {
    await queryRun(db, 'DELETE FROM dataset_state WHERE id = 1');
  } catch {
    // Missing table (legacy handle) or closed handle: nothing to invalidate.
  }
}

// ============================================================
// refresh_locks: SQLite-backed cross-process mutex (see schema.sql)
// ============================================================

/** Current lock row (always id = 1). */
export async function refreshLockStatus(db) {
  return (
    (await queryGet(
      db,
      'SELECT id, locked, run_id AS runId, holder, updated_at AS updatedAt FROM refresh_locks WHERE id = 1',
    )) ?? null
  );
}

/**
 * Atomically acquire the refresh lock. Returns true when this caller won it,
 * false when another holder owns it. Exactly one concurrent acquirer can win,
 * even across processes, because the UPDATE matches only when locked = 0.
 */
export async function acquireRefreshLock(db, { runId = null, holder = null } = {}) {
  const info = await queryRun(
    db,
    'UPDATE refresh_locks SET locked = 1, run_id = ?, holder = ?, updated_at = ? WHERE id = 1 AND locked = 0',
    [nz(runId), nz(holder), nowIso()],
  );
  return info.changes === 1;
}

/** Release the lock unconditionally (idempotent). Also clears the run association. */
export async function releaseRefreshLock(db, holder = null) {
  await queryRun(db, `UPDATE refresh_locks SET locked = 0, run_id = NULL, holder = NULL, updated_at = ? WHERE id = 1${holder === null ? '' : ' AND holder = ?'}`,
    holder === null ? [nowIso()] : [nowIso(), holder]);
}

/**
 * Associate the held refresh lock with a fetch run id.
 * Called immediately after startFetchRun so the lock row always identifies
 * the active run. Must only be called while this caller holds the lock.
 */
export async function setRefreshLockRunId(db, runId, holder = null) {
  const result = await queryRun(db, `UPDATE refresh_locks SET run_id = ?, updated_at = ? WHERE id = 1${holder === null ? '' : ' AND locked = 1 AND holder = ?'}`,
    holder === null ? [nz(runId), nowIso()] : [nz(runId), nowIso(), holder]);
  return result.changes === 1;
}

export async function renewRefreshLock(db, holder) {
  const result = await queryRun(db, 'UPDATE refresh_locks SET updated_at = ? WHERE id = 1 AND locked = 1 AND holder = ?', [nowIso(), holder]);
  return result.changes === 1;
}

/**
 * Recover a stale lock (e.g. after a crash left locked = 1 with no live
 * holder). Releases it and returns the previous row for the audit trail.
 */
export async function forceReleaseRefreshLock(db, reason = null, expected = null) {
  return transaction(db, async tx => {
    const previous = await refreshLockStatus(tx);
    if (expected && (!previous?.locked || previous.holder !== expected.holder || previous.runId !== expected.runId || previous.updatedAt !== expected.updatedAt)) {
      return { previous, reason, skipped: true };
    }
    if (previous?.locked && previous.runId != null) {
      await queryRun(tx, `UPDATE fetch_runs SET status = 'failed', completed_at = ?, error_message = ?
        WHERE id = ? AND status = 'running'`, [nowIso(), 'Refresh interrupted before completion; the previous published dataset remains available.', previous.runId]);
    }
    if (previous?.locked) await releaseRefreshLock(tx);
    return { previous, reason, skipped: !previous?.locked };
  });
}

// ============================================================
// health / status helpers
// ============================================================

/** True when no observation has been ingested yet. */
export async function isDatabaseEmpty(db) {
  return (await countObservations(db)) === 0;
}

export { getDb } from './index.js';
export { transaction } from './driver.js';
export { regionParts };
export default { getDb };
