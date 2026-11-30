// Dashboard logic: loads a single pre-joined data file, computes KPIs,
// renders the MapLibre map + a state-by-state accordion of protected-area
// cards (grouped by type, then by size), and wires up CSV export. No build
// step -- dependencies are loaded as ES modules straight from a CDN.

import { Protocol as PmtilesProtocol } from 'https://cdn.jsdelivr.net/npm/pmtiles@4.4.1/+esm';
import { WarpedMapLayer } from 'https://cdn.jsdelivr.net/npm/@allmaps/maplibre@1.0.0-beta.42/+esm';

const GITHUB_RAW_ATLAS_URL = 'https://raw.githubusercontent.com/publicmap/india-esz-dashboard/main/data/amche-atlas.json';
const AMCHE_ATLAS_BASE = 'https://amche.in/dev/';
const WIKIPEDIA_SUMMARY_API = 'https://en.wikipedia.org/api/rest_v1/page/summary/';

const STATUS_COLOR = { final: '#0ca30c', draft: '#fab219', none: '#898781' };

// India-boundary correction, drawn as vector line layers instead of
// india-boundary-corrector's own maplibre-protocol package (which rewrites
// every OSM raster tile through a canvas decode/mask/re-encode pipeline --
// the thing that made the map take ~10s to become usable). The underlying
// PMTiles dataset (published as data.pmtiles.gz, despite that name it is NOT
// gzip-compressed -- it's a plain PMTiles v3 archive) is vector data:
// LineString layers named to-add-<suffix>/to-del-<suffix>. The PMTiles
// library fetches only the byte ranges (tile directory + the handful of
// tiles in view) it needs via HTTP range requests, so this costs a couple of
// small requests instead of a multi-megabyte upfront fetch.
//
// Styling below reproduces (as plain line layers rather than canvas draws)
// the "osm-carto" style published by @india-boundary-corrector/layer-configs
// for this exact basemap (tile.openstreetmap.org): a wide halo in the
// basemap's own boundary-line color erases OSM's line (drawn along the
// to-del-* geometry, at width*delWidthFactor), then the corrected boundary
// is redrawn on top (along to-add-*, at width, dashed) -- international
// border as "osm", state borders as "osm-internal". Dash patterns are our
// own approximation (upstream's dash units are canvas pixels; MapLibre's
// line-dasharray is in multiples of line width, so the numbers don't carry
// over 1:1) of the same dash-dot international / dashed internal look.
// The map's all-India starting view -- also restored when the pointer
// leaves the state list after a state hover zoomed in.
const INITIAL_VIEW = { center: [82, 22], zoom: 3.6 };

const BOUNDARY_CORRECTIONS_PMTILES_URL = 'https://cdn.jsdelivr.net/npm/@india-boundary-corrector/data@0.2.2/india_boundary_corrections.pmtiles.gz';
// Upstream's own "osm-carto" config gates this at startZoom 4 (matching how
// coarse OSM's own raster boundary line is at low zoom); we start at 0
// instead since our map's default view (zoom 3.6, the whole country) would
// otherwise show no correction at all -- verified the PMTiles data actually
// has to-add-osm/to-del-osm features at every zoom from 0 up, so this is a
// visibility choice, not a data availability one.
const BOUNDARY_MIN_ZOOM = 0;
const BOUNDARY_WIDTH_STOPS = [3, 0.7, 4, 1.0, 10, 3.75]; // [zoom, width, zoom, width, ...] at widthFraction 1
const BOUNDARY_LINE_STYLES = [
  { color: 'rgb(200, 180, 200)', layerSuffix: 'osm', widthFraction: 1, delWidthFactor: 1.5 },
  { color: 'rgb(160, 120, 160)', layerSuffix: 'osm', widthFraction: 0.333, dashArray: [3, 1.5, 1, 1.5], delWidthFactor: 0 },
  { color: 'rgb(200, 180, 200)', layerSuffix: 'osm-internal', widthFraction: 0.45, delWidthFactor: 1.5 },
  { color: 'rgb(160, 120, 160)', layerSuffix: 'osm-internal', widthFraction: 0.15, dashArray: [2, 1], delWidthFactor: 1.5 },
];

// Optional overlays sourced from Bharatmaps/Parivesh (via the indianopenmaps
// vector tile mirror maintained by the Datameet community), independent of
// this dashboard's own PA points and notification tracking. Both are shown
// by default and can be toggled off via the map-layer-control checkboxes in
// the map panel.
const BHARATMAPS_ATTRIBUTION = '<a href="https://bharatmaps.gov.in/BharatMaps/Home/Map" target="_blank" rel="noopener">Bharatmaps/Parivesh</a> - Collected by <a href="https://datameet.org" target="_blank" rel="noopener">Datameet Community</a>';

const ESZ_LAYER_URL = 'https://indianopenmaps.fly.dev/not-so-open/forests/esz/parivesh/{z}/{x}/{y}.pbf';
const ESZ_LAYER_SOURCE_LAYER = 'Bharatmaps_Parivesh_Eco_Sensitive_Zones';
const ESZ_LAYER_MAXZOOM = 9;
// The Parivesh overlays (ESZ, wildlife reserves) sit under the OSM protected
// areas as faint context: a light fill, no outline, and name labels from
// PARIVESH_LABEL_MINZOOM. The labels run along each polygon's edge, repeated:
// these tiles stop at z9/z10, so a single interior label (one per source
// tile) almost never falls inside a z14 view.
const PARIVESH_FILL_OPACITY = 0.1;
const PARIVESH_LABEL_MINZOOM = 14;
const PARIVESH_LABEL_LAYOUT = {
  'symbol-placement': 'line',
  'symbol-spacing': 350,
  'text-font': ['open_sans_regular'],
  'text-size': 12,
  'text-offset': [0, -0.8], // just inside/outside the edge, not on it
  'text-padding': 4,
};
const PARIVESH_LABEL_PAINT = { 'text-color': '#166534', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 };

// Small condensed source tags ("OSM", "BHARATMAPS") repeated along polygon
// outlines from z8, so it's clear which dataset each boundary comes from.
const SOURCE_TAG_MINZOOM = 8;
function sourceTagLayer(id, source, sourceLayer, text, color) {
  return {
    id,
    type: 'symbol',
    source,
    'source-layer': sourceLayer,
    minzoom: SOURCE_TAG_MINZOOM,
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 250,
      // Forest boundaries are jagged: allow sharp bends under the short tag,
      // or it rarely finds a stretch to sit on.
      'text-max-angle': 90,
      'text-field': text,
      'text-font': ['open_sans_condensed_semibold'],
      'text-size': 8,
      'text-letter-spacing': 0.05,
      'text-padding': 0,
    },
    paint: { 'text-color': color, 'text-halo-color': '#ffffff', 'text-halo-width': 1.2 },
  };
}

const WILDLIFE_RESERVE_LAYER_URL = 'https://indianopenmaps.fly.dev/not-so-open/forests/wildlife/reserves-and-corridors/parivesh/{z}/{x}/{y}.pbf';
const WILDLIFE_RESERVE_LAYER_SOURCE_LAYER = 'Bharatmaps_Parivesh_Wildlife_Reserves_and_Corridors';
const WILDLIFE_RESERVE_LAYER_MAXZOOM = 10;

// Every OSM protected area in India, built by
// scripts/build-osm-protected-areas.js and served from this site as PMTiles.
// Every georeferenced ESZ gazette map (an Allmaps AnnotationPage built by
// build:gazette-maps), warped onto the map in the browser by the Allmaps
// MapLibre plugin straight from the gazette page images' IIIF services.
// (The Allmaps tile server renders the same mosaic, but takes minutes a
// tile.) Pinned to @allmaps/maplibre 1.0.0-beta.42, the last release built
// for MapLibre 4 -- later ones need MapLibre 5/6 and load maps without
// drawing them on this page's 4.7.1.
const NOTIFICATION_MAPS_ANNOTATIONS_URL = new URL('data/gazette-maps/mosaic-annotations.json', document.baseURI).href;
const NOTIFICATION_MAPS_LAYER_ID = 'notification-maps';
const NOTIFICATION_MAPS_OPACITY = 0.85;

// OSM ocean polygons (Shortbread vector tiles), a pale mask over the sea on
// the OSM raster basemap.
const OCEAN_TILES_URL = 'https://vector.openstreetmap.org/shortbread_v1/{z}/{x}/{y}.mvt';

// Natural Earth 1:10m countries from India's point of view, built by
// scripts/build-natural-earth.js: outlines for every country, and a grey mask
// over all of them except India.
const NATURAL_EARTH_PMTILES_URL = new URL('data/natural-earth/countries-ind.pmtiles', document.baseURI).href;
const COUNTRY_MASK_COLOR = '#e5e7eb'; // countries other than India: a subtle grey
const COUNTRY_MASK_OPACITY = 1;
const OCEAN_COLOR = '#f2f8fc'; // sea: a very faint blue
// Nearly opaque up to z14, fading to nothing by z18 so the maps below show.
const OCEAN_FILL_OPACITY = ['interpolate', ['linear'], ['zoom'], 14, 0.99, 18, 0];

const OSM_PA_PMTILES_URL = new URL('data/osm/india-protected-areas-all.pmtiles', document.baseURI).href;
const OSM_PA_SOURCE_LAYER = 'protected_areas';
// OSM zones, classified from name/protection_title (see osmPaZoneExpr): the
// core area is filled by its PA's ESZ notification status (unlinked areas in
// grey), the buffer in a light green, ESZs hatched in their PA's status colour
// and eco-sensitive areas hatched light green.
const OSM_PA_CORE_OPACITY = 0.45;
const OSM_PA_LABEL_MINZOOM = 7;
const OSM_PA_UNLINKED_COLOR = '#898781';
const OSM_PA_BUFFER_COLOR = '#86efac';
const OSM_PA_BUFFER_OPACITY = 0.5;
// ESZ hatching is drawn in its PA's status colour (see osmPaStatusById);
// eco-sensitive areas keep a light green.
const OSM_PA_ESZ_HATCH = { spacing: 8, width: 1.5, alpha: 0.75 };
const OSM_PA_ESA_HATCH = { image: 'osm-pa-hatch-esa', color: 'rgba(74, 222, 128, 0.6)', spacing: 10, width: 1 };
const osmPaEszHatchImage = (status) => `osm-pa-hatch-esz-${status}`;
// Core zones (protect_class=1, e.g. "Netravali WLS Core Zone") are drawn as a
// green dot pattern over their PA's fill and labelled "Core Zone". Patterns
// don't scale with zoom, so the dots are packed closer at lower zooms (where
// a core zone is only a few pixels across): each step applies from `minzoom`.
const OSM_PA_CORE_ZONE_DOT_COLOR = '#15803d';
const OSM_PA_CORE_ZONE_DOTS = [
  { minzoom: 0, spacing: 3, radius: 0.6 },
  { minzoom: 9, spacing: 4, radius: 0.8 },
  { minzoom: 11, spacing: 6, radius: 1.1 },
].map((d) => ({ ...d, color: OSM_PA_CORE_ZONE_DOT_COLOR, image: `osm-pa-dots-core-zone-${d.spacing}` }));
const OSM_PA_CORE_ZONE_LABEL = 'Core Zone';
// The NIC (Parivesh) ESZ layer gets the same hatch, muted: its features carry
// no link to a PA, so it's drawn in one green at low opacity under the OSM
// layer.
const NIC_ESZ_HATCH = { ...OSM_PA_ESZ_HATCH, image: 'nic-esz-hatch', color: '#166534' };
const NIC_ESZ_HATCH_OPACITY = 0.2;

// The dashboard's one data dependency: data/full-join.json, built by
// scripts/build-full-join.js. It's a full outer join between the Wikidata
// protected area list and the MoEF ESZ notification records -- one entry per
// protected area (keyed by wikidataId, or by state+name for MoEF records
// MoEF/Wikidata matching couldn't resolve), each with its notification
// history nested and every field the map/popups need already attached. This
// is the only thing fetched over the network to render the accordion and map;
// the per-source CSV/JSON/GeoJSON exports linked from the toolbar are
// downloaded directly from GitHub instead of being loaded by the page.
let paEntries = [];
// Keyed by entry.paKey (== wikidataId when matched, else the state+name
// fallback key) -- used to look up a PA's aggregate status/metadata from a
// card element's data-pa-key or a map feature without re-scanning the full
// entry list.
let entryByPaKey = new Map();
// The subset of paEntries passing the current type/state/search filters --
// the single source of truth the accordion, the map, and CSV export all
// render from.
let filteredEntries = [];
let searchTerm = '';

// Top-down PA-type filter driven by the "Protected areas in India" dropdown --
// applies to the KPIs, the QA unmatched list, the accordion, and the map.
// '' means no filter; UNSPECIFIED_TYPE is a sentinel for entries with no
// protectedAreaType at all.
const UNSPECIFIED_TYPE = '__unspecified__';
let paTypeFilter = '';

function matchesTypeFilter(type) {
  if (!paTypeFilter) return true;
  if (paTypeFilter === UNSPECIFIED_TYPE) return !type;
  return type === paTypeFilter;
}

// Same idea, for the "State" dropdown. Every PA entry carries `state` as an
// array (a handful of Wikidata PAs span multiple states).
const UNSPECIFIED_STATE = '__unspecified__';
let paStateFilter = '';

function matchesStateFilter(state) {
  if (!paStateFilter) return true;
  const list = Array.isArray(state) ? state : [state].filter(Boolean);
  if (paStateFilter === UNSPECIFIED_STATE) return list.length === 0;
  return list.includes(paStateFilter);
}

// Advanced-search document-availability filters -- each keyed off a
// notification's own document links (or, for boundary data, the PA's OSM
// relation), so "missing" surfaces exactly the gaps the doc-link icons in
// the notification history render as disabled/muted.
function entryHasMoefPdf(entry) { return entry.notifications.some((n) => n.notificationPdfLink); }
function entryHasArchivePdf(entry) { return entry.notifications.some((n) => n.notificationArchiveLink); }
function entryHasBoundaryMap(entry) { return entry.notifications.some((n) => n.georeferencingLink); }
function entryHasBoundaryData(entry) { return entryOsmFeatureId(entry) !== null; }
// The PA's OSM boundary as "relation/<id>" or "way/<id>": Wikidata's OSM
// relation ID first, else an OSM feature tagged with the PA's Wikidata ID.
function entryOsmFeatureId(entry) {
  const relationId = (entry.osmRelationIds || [])[0];
  if (relationId) return `relation/${relationId}`;
  return (entry.osmFeatureIds || [])[0] || null;
}
// amche-atlas's osm: shortcut takes relations; ways go to openstreetmap.org.
function osmBoundaryHref(osmFeatureId) {
  return osmFeatureId.startsWith('relation/')
    ? `${AMCHE_ATLAS_BASE}?layers=osm:${osmFeatureId}`
    : `https://www.openstreetmap.org/${osmFeatureId}`;
}

const DOC_AVAILABILITY_FIELDS = [
  { key: 'moefpdf', selectId: 'doc-filter-moefpdf', check: entryHasMoefPdf },
  { key: 'archivepdf', selectId: 'doc-filter-archivepdf', check: entryHasArchivePdf },
  { key: 'boundarymap', selectId: 'doc-filter-boundarymap', check: entryHasBoundaryMap },
  { key: 'boundarydata', selectId: 'doc-filter-boundarydata', check: entryHasBoundaryData },
];
// Value per field is '' (any), 'available', or 'missing'.
const docAvailabilityFilters = {};

function matchesDocAvailabilityFilters(entry) {
  for (const field of DOC_AVAILABILITY_FIELDS) {
    const want = docAvailabilityFilters[field.key];
    if (!want) continue;
    const has = field.check(entry);
    if (want === 'available' && !has) return false;
    if (want === 'missing' && has) return false;
  }
  return true;
}

async function loadData() {
  const [entries] = await Promise.all([
    fetch('data/full-join.json').then((res) => res.json()),
    loadStateBboxes(),
  ]);
  // A PA mapped in OSM uses that polygon's area as its area (first choice);
  // Wikidata's value is kept as wikidataArea for the comparison tooltip.
  for (const e of entries) {
    e.wikidataArea = e.area;
    e.areaSource = e.osmAreaKm2 > 0 ? 'osm' : e.area > 0 ? 'wikidata' : null;
    if (e.areaSource === 'osm') e.area = e.osmAreaKm2;
  }
  paEntries = entries;
  entryByPaKey = new Map(paEntries.map((e) => [e.paKey, e]));
}

// Whole-state extents from each state's OSM boundary (build-admin-bboxes.js),
// keyed by the dashboard's state names. Bounds read off the state vector
// tiles only cover the tiles loaded at the time, so a state partly off-screen
// came out clipped; these are used first (see stateBoundaryBounds).
const stateBboxByName = new Map();
async function loadStateBboxes() {
  try {
    const res = await fetch('data/osm/admin-bboxes.json');
    if (!res.ok) return;
    const { states = {}, admins = {} } = await res.json();
    for (const [name, qid] of Object.entries(states)) {
      const bbox = admins[qid]?.bbox;
      if (bbox?.length === 4) stateBboxByName.set(name, bbox);
    }
  } catch { /* fall back to the tile-derived bounds */ }
}

// The update workflow's cron schedule (.github/workflows/update.yml: '0 3 *
// * 1', every Monday 03:00 UTC) -- used to render the "next update" estimate
// in the source-status bar. Kept in sync with that file by hand since GitHub
// Actions doesn't expose its own schedule to the page at runtime.
const UPDATE_CRON_UTC_WEEKDAY = 1; // Monday
const UPDATE_CRON_UTC_HOUR = 3;

function daysUntilNextScheduledUpdate(now = new Date()) {
  const next = new Date(now);
  next.setUTCHours(UPDATE_CRON_UTC_HOUR, 0, 0, 0);
  let daysAhead = (UPDATE_CRON_UTC_WEEKDAY - next.getUTCDay() + 7) % 7;
  if (daysAhead === 0 && next <= now) daysAhead = 7;
  next.setUTCDate(next.getUTCDate() + daysAhead);
  return Math.ceil((next - now) / (24 * 60 * 60 * 1000));
}

function formatDaysAgo(days) {
  if (days <= 0) return 'today';
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

function formatDaysAhead(days) {
  if (days <= 0) return 'today';
  if (days === 1) return '1 day';
  return `${days} days`;
}

// Populates the collapsible source-status bar (header) from
// data/source-stats.json, built by scripts/build-source-stats.js. Kept
// independent of loadData/paEntries -- a failure here (e.g. the file hasn't
// been generated yet on a fresh checkout) shouldn't break the rest of the
// dashboard, so main() fires this without awaiting it.
async function initSourceStatus() {
  const textEl = document.getElementById('source-status-text');
  const bodyEl = document.getElementById('source-status-table-body');
  try {
    const res = await fetch('data/source-stats.json');
    const { sources } = await res.json();
    const conflated = sources.find((s) => s.id === 'conflated');
    const upstreamSources = conflated.counts.breakdown; // MoEFCC, Wikidata, Wikipedia, OpenStreetMap

    const mostRecentUpdate = Math.max(...upstreamSources.map((s) => new Date(s.lastUpdated).getTime()));
    const daysAgo = Math.floor((Date.now() - mostRecentUpdate) / (24 * 60 * 60 * 1000));
    const nextUpdateDays = daysUntilNextScheduledUpdate();

    const sourceLinks = upstreamSources
      .map((s) => `<a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.label)}</a>`)
      .join(', ')
      .replace(/,([^,]*)$/, ' &amp;$1'); // ", D" -> " & D" on the last item
    textEl.innerHTML = `Last updated <strong>${formatDaysAgo(daysAgo)}</strong> from ${sourceLinks}. ` +
      `Next update: <strong>${formatDaysAhead(nextUpdateDays)}</strong>.`;

    const cols = ['total', 'tigerReserve', 'nationalPark', 'wildlifeSanctuary'];

    // Conflated -- the join's final, deduplicated output -- opens collapsed
    // with a caret in its first cell; clicking it reveals the four upstream
    // sources it was built from as nested sub-rows.
    const conflatedRowHtml = `
      <tr class="source-status-derived source-status-toggle" id="source-status-conflated-toggle"
          role="button" tabindex="0" aria-expanded="false"
          aria-controls="${upstreamSources.map((s) => `source-status-child-${s.id}`).join(' ')}">
        <td><svg class="source-status-row-caret" viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"
              fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
              <path d="M6 9l6 6 6-6" /></svg>${escapeHtml(conflated.label)}</td>
        ${cols.map((c) => `<td>${conflated.counts[c].toLocaleString()}</td>`).join('')}
      </tr>`;
    const upstreamRowHtml = (s) => `
      <tr class="source-status-subrow source-status-conflated-child" id="source-status-child-${s.id}" hidden>
        <td><a href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.label)}</a></td>
        ${cols.map((c) => `<td>${s.counts[c].toLocaleString()}</td>`).join('')}
      </tr>`;

    // Final/Draft/No-notification each get a "(n%)" share of the Conflated
    // total in that column -- the three rows partition it exactly, so their
    // percentages always add up to 100%.
    const finalEsz = sources.find((s) => s.id === 'final-esz');
    const draftEsz = sources.find((s) => s.id === 'draft-esz');
    const noNotification = sources.find((s) => s.id === 'no-notification');
    const pctCell = (count, total) => {
      const pct = total ? Math.round((count / total) * 100) : 0;
      return `${count.toLocaleString()} <small>(${pct}%)</small>`;
    };
    // Same dot-badge classes (.dot-final/.dot-draft/.dot-none) used for ESZ
    // status everywhere else on the dashboard -- the accordion cards, the
    // and the notification history -- so this row label reads as
    // the same status, not a separate color scheme.
    const STATUS_DOT_CLASS = { 'final-esz': 'dot-final', 'draft-esz': 'dot-draft', 'no-notification': 'dot-none' };
    const statusRowHtml = (s, highlight) => `
      <tr class="${highlight ? 'source-status-highlight' : ''}">
        <td><span class="status-pill"><i class="dot ${STATUS_DOT_CLASS[s.id]}" aria-hidden="true"></i>${escapeHtml(s.label)}</span></td>
        ${cols.map((c) => `<td>${pctCell(s.counts[c], conflated.counts[c])}</td>`).join('')}
      </tr>`;

    bodyEl.innerHTML = conflatedRowHtml
      + upstreamSources.map(upstreamRowHtml).join('')
      + statusRowHtml(finalEsz, true)
      + statusRowHtml(draftEsz)
      + statusRowHtml(noNotification);

    // Same instant as "Last updated" above (the most recently changed
    // upstream source), just spelled out as a calendar date.
    document.getElementById('source-status-generated').textContent = `Generated on ${new Date(mostRecentUpdate).toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' })}`;

    const toggle = document.getElementById('source-status-conflated-toggle');
    toggle.addEventListener('click', () => {
      const expanded = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!expanded));
      document.querySelectorAll('.source-status-conflated-child').forEach((row) => { row.hidden = expanded; });
    });
    toggle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle.click(); }
    });
  } catch (err) {
    console.error('Failed to load data/source-stats.json:', err);
    textEl.textContent = 'Data source status unavailable.';
  }
}

// Flattens PA entries into one row per notification record (for PAs with no
// notifications at all, a single synthetic "not notified" row) -- the shape
// the CSV export has always worked with.
function flattenEntriesToRows(entries) {
  const rows = [];
  for (const entry of entries) {
    if (entry.notifications.length === 0) {
      rows.push({
        wikidataId: entry.wikidataId,
        protectedAreaName: entry.name,
        protectedAreaType: entry.protectedAreaType,
        state: stateAsString(entry.state),
        notificationStatus: null,
        notificationDate: null,
        orderNumber: null,
        notificationPdfLink: null,
        notificationArchiveLink: null,
        moefSNo: null,
      });
      continue;
    }
    for (const n of entry.notifications) {
      rows.push({ ...n, wikidataId: entry.wikidataId });
    }
  }
  return rows;
}

// Full-text search across a PA's name/state/type and its notifications'
// order numbers -- the entry-based equivalent of the old flat table's
// per-row search filter.
function matchesSearch(entry) {
  if (!searchTerm) return true;
  const orderNumbers = entry.notifications.map((n) => n.orderNumber || '').join(' ');
  const haystack = `${entry.name || ''} ${stateAsString(entry.state)} ${entry.protectedAreaType || ''} ${orderNumbers}`.toLowerCase();
  return haystack.includes(searchTerm);
}

function computeFilteredEntries() {
  return paEntries.filter((entry) => matchesTypeFilter(entry.protectedAreaType)
    && matchesStateFilter(entry.state) && matchesSearch(entry) && matchesDocAvailabilityFilters(entry));
}

// Hero stat categories for the header banner. "Sanctuaries" combines
// Wildlife and Bird sanctuaries, since MoEF/Wikidata track them as separate
// protectedAreaType values but the hero treats them as one headline figure.
const HERO_STAT_GROUPS = [
  { key: 'tiger', label: 'Tiger Reserves', match: (type) => type === 'Tiger Reserve' },
  { key: 'np', label: 'National Parks', match: (type) => type === 'National Park' },
  { key: 'sanctuary', label: 'Sanctuaries', match: (type) => type === 'Wildlife Sanctuary' || type === 'Bird Sanctuary' },
];

// Per-state/UT rollup: a state counts as "fully notified" only once every
// protected area with a foothold there (entry.state can list more than one)
// has a final or draft ESZ -- a stricter, more legible headline than the
// nationwide per-PA percentage, since a state can't hide a handful of
// stragglers behind a large notified majority. Also tracks, per state, the
// latest notification date among its notified PAs -- the date the state's
// own completion (or current progress) was last updated -- for the KPI
// modal's detail list.
function computeStateNotificationDetails() {
  const byState = new Map();
  for (const entry of paEntries) {
    for (const state of entry.state) {
      if (!state) continue;
      const rec = byState.get(state) || {
        state, total: 0, final: 0, notified: 0,
        latestDate: null, latestOrderNumber: null, latestPdfLink: null, latestArchiveLink: null,
      };
      rec.total += 1;
      if (entry.eszStatus === 'final') rec.final += 1;
      if (entry.eszStatus === 'final' || entry.eszStatus === 'draft') {
        rec.notified += 1;
        const latest = entry.latest;
        const d = latest && latest.date;
        if (d && (!rec.latestDate || d > rec.latestDate)) {
          rec.latestDate = d;
          rec.latestOrderNumber = latest.orderNumber || null;
          rec.latestPdfLink = latest.pdfLink || null;
          rec.latestArchiveLink = latest.archiveLink || null;
        }
      }
      byState.set(state, rec);
    }
  }
  const rows = [...byState.values()].map((rec) => ({
    ...rec,
    pct: rec.total ? (rec.notified / rec.total) * 100 : 0,
    // "completed": every PA notified, final or draft. "allFinal": the
    // stricter subset of completed states where every one of those
    // notifications has actually reached Final (no drafts left).
    completed: rec.total > 0 && rec.notified === rec.total,
    allFinal: rec.total > 0 && rec.final === rec.total,
  }));
  // Completed states first (earliest completion year on top), then
  // in-progress states by how close they are to completion, then states with
  // no notifications at all, alphabetically within each group.
  rows.sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? -1 : 1;
    if (a.completed) return (a.latestDate || '').localeCompare(b.latestDate || '');
    if (b.pct !== a.pct) return b.pct - a.pct;
    return a.state.localeCompare(b.state);
  });
  return rows;
}

// Four mutually-informative headline counts for the states/UTs KPI modal:
// allFinal and completed are nested (every allFinal state is also
// completed), while inProgress/notStarted partition the remainder, so all
// four together explain how `completed` breaks down.
function summarizeStateRows(rows) {
  const allFinal = rows.filter((r) => r.allFinal).length;
  const completed = rows.filter((r) => r.completed).length;
  const inProgress = rows.filter((r) => !r.completed && r.notified > 0).length;
  const notStarted = rows.filter((r) => r.notified === 0).length;
  return { total: rows.length, allFinal, completed, inProgress, notStarted };
}

// Hero stats are a fixed nationwide headline -- always computed from the
// full unfiltered dataset, not the type/state dropdowns.
function renderHeroStats() {
  const setTile = (key, counts, unitLabel) => {
    const notified = counts.final + counts.draft;
    const pct = counts.total ? (notified / counts.total) * 100 : 0;
    document.getElementById(`hero-stat-${key}-value`).textContent = `${pct.toFixed(0)}%`;
    document.getElementById(`hero-stat-${key}-note`).textContent =
      `${notified.toLocaleString()} of ${counts.total.toLocaleString()} ${unitLabel} notified`;
    document.getElementById(`hero-stat-${key}-bar`).style.width = `${pct}%`;
  };

  const stateRows = computeStateNotificationDetails();
  const totalStates = stateRows.length;
  const fullyNotified = stateRows.filter((r) => r.completed).length;
  const statePct = totalStates ? (fullyNotified / totalStates) * 100 : 0;
  document.getElementById('hero-stat-overall-value').textContent = `${statePct.toFixed(0)}%`;
  document.getElementById('hero-stat-overall-note').textContent =
    `${fullyNotified.toLocaleString()} of ${totalStates.toLocaleString()} states/UTs fully notified`;
  document.getElementById('hero-stat-overall-bar').style.width = `${statePct}%`;

  for (const group of HERO_STAT_GROUPS) {
    const entries = paEntries.filter((entry) => group.match(entry.protectedAreaType));
    setTile(group.key, statusCounts(entries), group.label);
  }
}

// ---------------------------------------------------------------------------
// Hero KPI detail modal: each of the four hero-stat tiles opens a larger,
// single-page breakdown of the number behind it. Content is (re)built from
// the live paEntries on every open, so it always reflects the current
// (unfiltered) nationwide dataset the hero tiles themselves summarize.

// Renders a notification's order number (the "S.O. ..." gazette reference)
// as a link to its PDF where one is known -- falls back to the archive.org
// scan if there's no direct MoEF PDF link, or plain text if neither exists.
function orderNumberLinkHtml(latest) {
  if (!latest || !latest.orderNumber) return '–';
  const label = escapeHtml(latest.orderNumber);
  const href = latest.pdfLink || latest.archiveLink;
  return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${label}</a>` : label;
}

function kpiPctBarCellHtml(pct) {
  return `<span class="kpi-table-pct-cell">${pct.toFixed(0)}%
    <span class="kpi-table-pct-bar"><span class="kpi-table-pct-fill" style="width:${pct}%"></span></span>
  </span>`;
}

// Body for the primary "States/UTs completed" tile: every state/UT the join
// touches, sorted completed-first (earliest completion year on top), then by
// how close the rest are to completion -- each row showing the year it was
// completed in, or the date of its most recent notification otherwise.
// Static explainer -- condensed from README.md's "About Eco-Sensitive Zones"
// section -- shown at the top of the states/UTs KPI modal so a first-time
// reader has context for what "ESZ notification" means before diving into
// the state-by-state breakdown.
// The 2006 Supreme Court order (see timeline below) gave States/UTs 4 weeks
// from this date to submit ESZ proposals; that deadline lapsed on 1 Jan 2007
// and, per the PIB note above, has never been met nationwide since.
const ESZ_PROPOSAL_DEADLINE = new Date('2007-01-01T00:00:00Z');
const ESZ_DEADLINE_DAYS_OVERDUE = Math.floor((Date.now() - ESZ_PROPOSAL_DEADLINE.getTime()) / 86400000);

const ESZ_INTRO_HTML = `
  <details class="kpi-intro">
    <summary>About Eco-Sensitive Zones (ESZs)</summary>
    <p class="section-intro">
      ESZs are designated buffer areas around protected habitats like national parks and wildlife
      sanctuaries. They act as shock absorbers to minimize human impact on fragile ecosystems,
      typically spanning up to 10 kilometers, though boundaries remain site-specific. Declaring an
      ESZ creates a transition zone -- regulating and managing activities around a protected area --
      from areas of high protection to areas of lesser protection.
    </p>
    <div class="kpi-intro-media">
      <div class="kpi-intro-image-col">
        <a class="kpi-intro-image-link" href="assets/img/pib-moefcc-note.png" target="_blank" rel="noopener">
          <img class="kpi-intro-image" src="assets/img/pib-moefcc-note.png"
            alt="ESZ notification status of protected areas in India, PIB/MoEFCC note" loading="lazy" />
        </a>
        <div class="kpi-intro-day-counter">
          <strong>${ESZ_DEADLINE_DAYS_OVERDUE.toLocaleString()}</strong> days overdue
          <span>since the Supreme Court's 4th December, 2006 order requiring States/UTs to submit ESZ
            proposals within 4 weeks &mdash; a deadline that lapsed on 1st January, 2007</span>
        </div>
      </div>
      <ol class="kpi-timeline">
        <li><strong>1970</strong> &mdash; The Indian Board for Wildlife (IBWL) is created as an advisory body to
          provide guidance on issues relating to the protection and conservation of wildlife and their habitats.</li>
        <li><strong>2002</strong> &mdash; The 21st IBWL meeting adopts the
          <a href="https://moef.gov.in/uploads/2018/03/WILDLIFE%20CONSERVATION%20STRATEGY%202002.pdf"
          target="_blank" rel="noopener">Wildlife Conservation Strategy 2002</a>, chaired by Shri Atal Bihari
          Vajpayee, then Prime Minister of India, which proposed notifying 10km buffer zones of eco-fragile zones
          around protected areas where mining and polluting industries would be prohibited.</li>
        <li><strong>2003</strong> &mdash; The National Board for Wildlife (NBWL) is constituted as a statutory
          body to replace the IBWL.</li>
        <li><strong>2004</strong> &mdash; The <a href="http://goafoundation.org" target="_blank" rel="noopener">Goa
          Foundation</a> filed a landmark case
          (<a href="https://indiankanoon.org/doc/81576067/" target="_blank" rel="noopener">PIL Writ Petition 460/2004</a>)
          in the Supreme Court for clarification regarding iron ore mining within 10km of protected areas in Goa.</li>
        <li><strong>2006</strong> &mdash; Supreme Court directs all States/UTs to define ESZs within 4 weeks,
          failing which a <a href="https://www.pib.gov.in/newsite/PrintRelease.aspx?relid=126299&amp;reg=48&amp;lang=2"
          target="_blank" rel="noopener">10km ESZ will apply as default</a>.</li>
        <li><strong>2011</strong> &mdash; MoEFCC publishes
          <a href="https://cpc.parivesh.nic.in/writereaddata/Guidelines_for_EcoSensitive_Zones_around_Protected_Areas.pdf"
          target="_blank" rel="noopener">guidelines for declaration of ESZs</a>, outlining the
          procedure States/UTs must follow to demarcate and notify one.</li>
        <li><strong>2012</strong> &mdash; Citing lack of progress on ESZ identification, the Central Empowered
          Committee
          <a href="https://hash-cookies.s3.amazonaws.com/CEC%20buffer%20zones%20report%2020.9.2012.pdf"
          target="_blank" rel="noopener">recommends a safety zone of 100m&ndash;2000m</a> in the interim based on
          protected area size.</li>
        <li><strong>2022</strong> &mdash; Supreme Court
          <a href="https://api.sci.gov.in/supremecourt/1995/2997/2997_1995_5_1501_36130_Order_03-Jun-2022.pdf"
          target="_blank" rel="noopener">mandates a minimum 1km ESZ</a> around all protected areas.</li>
        <li><strong>2023</strong> &mdash; Supreme Court
          <a href="https://api.sci.gov.in/supremecourt/1995/2997/2997_1995_8_1501_43924_Judgement_26-Apr-2023.pdf"
          target="_blank" rel="noopener">dilutes the 1km minimum ESZ</a> from its 2022 order to be protected-area
          specific, citing uniform minimums as impossible to implement.</li>
        <li><strong>2023</strong> &mdash; MoEFCC releases
          <a href="https://cdnbbsr.s3waas.gov.in/s3fa5f68379610ec97bf9b19dfeb19d910/uploads/2025/09/202509051613268164.pdf"
          target="_blank" rel="noopener">updated guidelines for seeking recommendations of the Standing Committee
          of NBWL</a> for activities in protected areas and ESZs.</li>
        <li><strong>2025</strong> &mdash; IGNFA publishes a
          <a href="https://www.ignfa.gov.in/publications/an-evaluative-discusion-esz-paper.pdf" target="_blank"
          rel="noopener">discussion paper on ESZ</a> advocating for a risk-based approach to ESZ declaration.</li>
      </ol>
    </div>
    <p class="kpi-intro-source">Source: <a href="https://www.pib.gov.in/newsite/PrintRelease.aspx?relid=126299&amp;reg=48&amp;lang=2"
      target="_blank" rel="noopener">PIB, Ministry of Environment Forests &amp; Climate Change, Government of India</a>,
      <a href="https://en.wikipedia.org/wiki/Eco-Sensitive_Zone" target="_blank" rel="noopener">Wikipedia</a>.</p>
  </details>`;

// Bucket keys double as the data-bucket-<kebab> attribute name each table
// row carries (see renderStateKpiModalBody) -- clicking a tile filters the
// table to rows whose matching attribute is "true" (see initKpiStateBucketFilter).
const STATE_BUCKETS = [
  { key: 'allFinal', attr: 'bucketAllFinal', variant: 'stat-tile-final', label: '100% Final notification', note: 'Every PA has a Final ESZ' },
  { key: 'completed', attr: 'bucketCompleted', variant: 'stat-tile-draft', label: '100% Final + Draft', note: 'Every PA notified (Final or Draft)' },
  { key: 'inProgress', attr: 'bucketInProgress', variant: '', label: 'In progress', note: 'Some, but not all, PAs notified' },
  { key: 'notStarted', attr: 'bucketNotStarted', variant: 'stat-tile-none', label: '0% progress', note: 'No PA notified yet' },
];

function renderStateSummaryTilesHtml(rows) {
  const s = summarizeStateRows(rows);
  const valueByKey = { allFinal: s.allFinal, completed: s.completed, inProgress: s.inProgress, notStarted: s.notStarted };
  const tiles = STATE_BUCKETS.map(({ key, variant, label, note }) => `
    <button type="button" class="stat-tile ${variant}" data-bucket="${key}"
      title="Click to filter the table below to these states/UTs; click again to clear">
      <span class="stat-value">${valueByKey[key].toLocaleString()}</span>
      <span class="stat-label">${label}</span>
      <span class="stat-note">${note}</span>
    </button>`).join('');
  return `<div class="stat-tile-row kpi-summary-tiles" id="kpi-summary-tiles">${tiles}</div>
    <p class="kpi-filter-status" id="kpi-filter-status" hidden></p>`;
}

// Wires the four summary tiles as a toggleable filter over the state table
// rows below them -- clicking a tile hides every row not in that bucket;
// clicking the same tile again (or the "Clear filter" button it reveals)
// restores the full list.
function initKpiStateBucketFilter() {
  const tilesWrap = document.getElementById('kpi-summary-tiles');
  const tbody = document.getElementById('kpi-state-tbody');
  const statusEl = document.getElementById('kpi-filter-status');
  if (!tilesWrap || !tbody || !statusEl) return;
  let activeBucket = null;

  function applyFilter() {
    const bucket = STATE_BUCKETS.find((b) => b.key === activeBucket);
    let visible = 0;
    tbody.querySelectorAll('tr').forEach((tr) => {
      const show = !bucket || tr.dataset[bucket.attr] === 'true';
      tr.hidden = !show;
      if (show) visible += 1;
    });
    tilesWrap.querySelectorAll('.stat-tile').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.bucket === activeBucket);
    });
    if (bucket) {
      statusEl.hidden = false;
      statusEl.innerHTML = `Showing <strong>${visible}</strong> state${visible === 1 ? '' : 's'}/UT${visible === 1 ? '' : 's'}
        matching &ldquo;${escapeHtml(bucket.label)}&rdquo;. <button type="button" id="kpi-filter-clear">Clear filter</button>`;
      document.getElementById('kpi-filter-clear').addEventListener('click', () => { activeBucket = null; applyFilter(); });
    } else {
      statusEl.hidden = true;
      statusEl.innerHTML = '';
    }
  }

  tilesWrap.addEventListener('click', (e) => {
    const btn = e.target.closest('.stat-tile[data-bucket]');
    if (!btn) return;
    activeBucket = activeBucket === btn.dataset.bucket ? null : btn.dataset.bucket;
    applyFilter();
  });
}

function renderStateKpiModalBody(rows) {
  const completedCount = rows.filter((r) => r.completed).length;
  const summary = `
    <div class="kpi-modal-summary">
      <span><strong>${completedCount}</strong> of ${rows.length} states/UTs fully notified</span>
    </div>`;
  const body = rows.map((r, i) => {
    const statusClass = r.completed ? 'dot-final' : r.notified ? 'dot-draft' : 'dot-none';
    const statusLabel = r.completed ? 'Completed' : r.notified ? 'In progress' : 'Not started';
    const yearOrDate = r.completed
      ? `Completed ${r.latestDate ? escapeHtml(r.latestDate.slice(0, 4)) : ''}`
      : r.latestDate
        ? `Latest notification ${escapeHtml(formatNotificationDate(r.latestDate))}`
        : 'No notifications yet';
    const orderLink = orderNumberLinkHtml({
      orderNumber: r.latestOrderNumber, pdfLink: r.latestPdfLink, archiveLink: r.latestArchiveLink,
    });
    const dateCell = r.latestOrderNumber ? `${yearOrDate} &middot; ${orderLink}` : yearOrDate;
    const inProgress = !r.completed && r.notified > 0;
    const notStarted = r.notified === 0;
    return `<tr data-bucket-all-final="${r.allFinal}" data-bucket-completed="${r.completed}"
        data-bucket-in-progress="${inProgress}" data-bucket-not-started="${notStarted}">
      <td class="kpi-table-rank">${i + 1}</td>
      <td>${escapeHtml(r.state)}</td>
      <td><span class="status-pill"><i class="dot ${statusClass}" aria-hidden="true"></i>${statusLabel}</span></td>
      <td>${kpiPctBarCellHtml(r.pct)}</td>
      <td>${r.notified.toLocaleString()} / ${r.total.toLocaleString()}</td>
      <td>${dateCell}</td>
    </tr>`;
  }).join('');
  return `${renderStateSummaryTilesHtml(rows)}
    ${summary}
    <div class="kpi-table-wrap">
      <table class="kpi-table">
        <thead><tr>
          <th>#</th><th>State / UT</th><th>Status</th><th>Progress</th><th>PAs notified</th><th>Completion / latest notification</th>
        </tr></thead>
        <tbody id="kpi-state-tbody">${body}</tbody>
      </table>
    </div>`;
}

// Body for the three PA-group tiles (Tiger Reserves, National Parks,
// Sanctuaries): every PA in the group, sorted Final ahead of Draft ahead of
// Not notified, most recent notification first within each status.
function renderPaGroupKpiModalBody(entries, unitLabel) {
  const counts = statusCounts(entries);
  const statusRank = { final: 0, draft: 1, none: 2 };
  const sorted = [...entries].sort((a, b) => {
    const rankDiff = statusRank[a.eszStatus] - statusRank[b.eszStatus];
    if (rankDiff !== 0) return rankDiff;
    const da = (a.latest && a.latest.date) || '';
    const db = (b.latest && b.latest.date) || '';
    if (da !== db) return db.localeCompare(da);
    return (a.name || '').localeCompare(b.name || '');
  });
  const summary = `
    <div class="kpi-modal-summary">
      <span><strong>${counts.final.toLocaleString()}</strong> final</span>
      <span><strong>${counts.draft.toLocaleString()}</strong> draft</span>
      <span><strong>${counts.none.toLocaleString()}</strong> not notified</span>
      <span>${counts.total.toLocaleString()} ${unitLabel} total</span>
    </div>`;
  const body = sorted.map((entry) => `<tr>
      <td>${paTitleLinksHtml(entry)}</td>
      <td>${escapeHtml(stateAsString(entry.state))}</td>
      <td><span class="status-pill"><i class="dot dot-${entry.eszStatus}" aria-hidden="true"></i>${eszStatusLabel(entry.eszStatus)}</span></td>
      <td>${entry.latest ? escapeHtml(formatNotificationDate(entry.latest.date)) : '–'}</td>
      <td>${orderNumberLinkHtml(entry.latest)}</td>
    </tr>`).join('');
  return `${summary}
    <div class="kpi-table-wrap">
      <table class="kpi-table">
        <thead><tr>
          <th>Protected area</th><th>State</th><th>Status</th><th>Notification date</th><th>Order no.</th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

// One builder per hero-stat tile (keyed by its data-kpi attribute) -- each
// returns the modal header text plus body HTML, computed fresh from
// paEntries at open time.
const KPI_MODAL_BUILDERS = {
  overall() {
    const rows = computeStateNotificationDetails();
    return {
      kicker: 'Nationwide progress',
      title: 'States & UTs By Final ESZ Notification',
      subtitle: 'A state/UT counts as complete only once every protected area with a foothold there has a final or draft ESZ notification.',
      body: renderStateKpiModalBody(rows),
    };
  },
  tiger() {
    const entries = paEntries.filter((e) => HERO_STAT_GROUPS.find((g) => g.key === 'tiger').match(e.protectedAreaType));
    return {
      kicker: 'ESZ notification status',
      title: 'Tiger Reserves',
      subtitle: 'Every tiger reserve tracked in this dashboard, with its current ESZ notification status.',
      body: renderPaGroupKpiModalBody(entries, 'tiger reserves'),
    };
  },
  np() {
    const entries = paEntries.filter((e) => HERO_STAT_GROUPS.find((g) => g.key === 'np').match(e.protectedAreaType));
    return {
      kicker: 'ESZ notification status',
      title: 'National Parks',
      subtitle: 'Every national park tracked in this dashboard, with its current ESZ notification status.',
      body: renderPaGroupKpiModalBody(entries, 'national parks'),
    };
  },
  sanctuary() {
    const entries = paEntries.filter((e) => HERO_STAT_GROUPS.find((g) => g.key === 'sanctuary').match(e.protectedAreaType));
    return {
      kicker: 'ESZ notification status',
      title: 'Sanctuaries',
      subtitle: 'Wildlife and bird sanctuaries tracked in this dashboard, with their current ESZ notification status.',
      body: renderPaGroupKpiModalBody(entries, 'sanctuaries'),
    };
  },
};

function openKpiModal(key) {
  const builder = KPI_MODAL_BUILDERS[key];
  if (!builder) return;
  const { kicker, title, subtitle, body } = builder();
  document.getElementById('kpi-modal-kicker').textContent = kicker;
  document.getElementById('kpi-modal-title').textContent = title;
  document.getElementById('kpi-modal-subtitle').textContent = subtitle;
  document.getElementById('kpi-modal-body').innerHTML = body;
  if (key === 'overall') initKpiStateBucketFilter();

  const overlay = document.getElementById('kpi-modal-overlay');
  overlay.hidden = false;
  document.body.classList.add('modal-open');
  requestAnimationFrame(() => overlay.classList.add('is-open'));
  document.getElementById('kpi-modal-close').focus();
}

function closeKpiModal() {
  const overlay = document.getElementById('kpi-modal-overlay');
  if (overlay.hidden) return;
  overlay.classList.remove('is-open');
  document.body.classList.remove('modal-open');
  setTimeout(() => { overlay.hidden = true; }, 180);
}

function initHeroStatModals() {
  document.querySelectorAll('.hero-stat[data-kpi]').forEach((el) => {
    el.addEventListener('click', () => openKpiModal(el.dataset.kpi));
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      openKpiModal(el.dataset.kpi);
    });
  });
  document.getElementById('kpi-modal-close').addEventListener('click', closeKpiModal);
  document.getElementById('kpi-modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'kpi-modal-overlay') closeKpiModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeKpiModal();
  });
}

// "How to map" guide modal (markup in index.html).
function setHowtoOpen(open) {
  const overlay = document.getElementById('howto-modal-overlay');
  if (open === !overlay.hidden) return;
  if (open) {
    overlay.hidden = false;
    document.body.classList.add('modal-open');
    requestAnimationFrame(() => overlay.classList.add('is-open'));
    document.getElementById('howto-modal-close').focus();
  } else {
    overlay.classList.remove('is-open');
    document.body.classList.remove('modal-open');
    setTimeout(() => { overlay.hidden = true; }, 180);
  }
}

// Tag buttons work in the modal and in every PA detail, so they're delegated.
function initHowToTagButtons() {
  const flash = (btn, msg) => {
    const old = btn.dataset.label ??= btn.textContent;
    btn.textContent = msg;
    setTimeout(() => { btn.textContent = old; }, 1600);
  };
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy], [data-josm-tags]');
    if (!btn) return;
    const text = btn.closest('.howto-tagset').querySelector('pre').textContent.trim();
    if (btn.matches('[data-copy]')) {
      try { await navigator.clipboard.writeText(text); flash(btn, 'Copied'); } catch { flash(btn, 'Copy failed'); }
      return;
    }
    // JOSM remote control: add_tags applies to the currently selected objects.
    try {
      await fetch(`http://127.0.0.1:8111/add_tags?addtags=${encodeURIComponent(text.split('\n').join('|'))}`, { mode: 'no-cors' });
      flash(btn, 'Sent: select an object first');
    } catch { flash(btn, 'JOSM not reachable'); }
  });
}

function initHowToModal() {
  initHowToTagButtons();
  document.getElementById('howto-modal-body').innerHTML = howToMapHtml(null);
  document.querySelectorAll('[data-open-howto]').forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); setHowtoOpen(true); }));
  document.getElementById('howto-modal-close').addEventListener('click', () => setHowtoOpen(false));
  document.getElementById('howto-modal-overlay').addEventListener('click', (e) => {
    if (e.target.id === 'howto-modal-overlay') setHowtoOpen(false);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setHowtoOpen(false); });
}

// PA entries with no wikidataId -- the MoEF-side of the full join that
// Wikidata doesn't know about yet.
function computeUnmatchedMoefPAs() {
  return paEntries
    .filter((entry) => !entry.wikidataId)
    .filter((entry) => matchesTypeFilter(entry.protectedAreaType))
    .filter((entry) => matchesStateFilter(entry.state))
    .map((entry) => ({
      source: 'moef',
      paKey: entry.paKey,
      state: entry.state[0] || '',
      name: entry.name,
      type: entry.protectedAreaType,
      recordCount: entry.notifications.length,
      statuses: [...new Set(entry.notifications.map((n) => n.notificationStatus).filter(Boolean))],
    }));
}

// Wikidata-matched PA entries with no MoEF notification joined to them -- the
// other side of the same unmatched join, so a spelling/wording mismatch shows
// up as one row from each side instead of just the MoEF one. When
// hideMatchedWikidataQids is on (the default), a Wikidata item that already
// has a MoEF notification joined to it is left out -- normally correct,
// since it isn't "unmatched". But occasionally that join is the wrong one
// (the right MoEF row for this QID matched somewhere else, or not at all),
// which hides the very QID you'd need to copy for a different row -- so the
// toggle lets that be shown too.
function computeUnmatchedWikidataPAs() {
  return paEntries
    .filter((entry) => entry.wikidataId)
    .filter((entry) => !hideMatchedWikidataQids || entry.notifications.length === 0)
    .filter((entry) => matchesTypeFilter(entry.protectedAreaType))
    .filter((entry) => matchesStateFilter(entry.state))
    .map((entry) => ({
      source: 'wikidata',
      paKey: entry.paKey,
      state: stateAsString(entry.state),
      name: entry.name,
      type: entry.protectedAreaType,
      wikidataId: entry.wikidataId,
      wikidataUrl: entry.wikidataUrl,
      matchedRecordCount: entry.notifications.length,
    }));
}

// Combines both unmatched lists and sorts by state then name so a MoEF/Wikidata
// pair describing the same real-world place tends to land next to each other,
// making it easy to scan (or copy) for consolidation into corrections.csv.
function computeCombinedUnjoined() {
  return [...computeUnmatchedMoefPAs(), ...computeUnmatchedWikidataPAs()]
    .sort((a, b) => (a.state || '').localeCompare(b.state || '') || (a.name || '').localeCompare(b.name || ''));
}

function moefReferenceText(pa) {
  return `${pa.recordCount} record${pa.recordCount === 1 ? '' : 's'}${pa.statuses.length ? ` (${[...pa.statuses].sort().join(', ')})` : ''}`;
}

function wikidataUnmatchedRowHtml(pa) {
  const isCopied = matchClipboard && matchClipboard.paKey === pa.paKey;
  const alreadyMatchedBadge = pa.matchedRecordCount > 0
    ? `<span class="qa-already-matched-badge">already matched to ${pa.matchedRecordCount} record${pa.matchedRecordCount === 1 ? '' : 's'} elsewhere</span>`
    : '';
  return `
    <tr class="qa-row qa-row-wikidata${isCopied ? ' is-copied' : ''}">
      <td>Wikidata</td>
      <td>${escapeHtml(pa.state || '')}</td>
      <td>
        <span class="qa-name">${escapeHtml(pa.name || '')}</span>
        <button type="button" class="btn btn-xs copy-wikidata-name-btn" data-pa-key="${escapeHtml(pa.paKey)}">${isCopied ? 'Copied' : 'Copy name'}</button>
        ${alreadyMatchedBadge}
      </td>
      <td>${escapeHtml(pa.type || '')}</td>
      <td><a href="${pa.wikidataUrl}" target="_blank" rel="noopener">${escapeHtml(pa.wikidataId)}</a></td>
    </tr>`;
}

function moefUnmatchedRowHtml(pa) {
  const match = pendingMatches.get(pa.paKey);
  const nameCell = match
    ? `<span class="qa-match-rename">${escapeHtml(pa.name || '')} &rarr; ${escapeHtml(match.wikidataName)}</span>
       <span class="qa-match-banner">Matched to <a href="${match.wikidataUrl}" target="_blank" rel="noopener">[${escapeHtml(match.wikidataId)}]</a> &middot; <button type="button" class="link-btn remove-match-btn" data-pa-key="${escapeHtml(pa.paKey)}">remove</button></span>`
    : `<span class="qa-name">${escapeHtml(pa.name || '')}</span>
       <button type="button" class="btn btn-xs paste-match-btn" data-pa-key="${escapeHtml(pa.paKey)}" ${matchClipboard ? '' : 'disabled'}>Paste match</button>`;
  const sourceCell = uiMode === 'create'
    ? `<label class="qa-select-label"><input type="checkbox" class="create-select-checkbox" data-pa-key="${escapeHtml(pa.paKey)}" ${pendingCreates.has(pa.paKey) ? 'checked' : ''}> MoEF</label>`
    : 'MoEF';
  return `
    <tr class="qa-row qa-row-moef${match ? ' qa-row-matched' : ''}">
      <td>${sourceCell}</td>
      <td>${escapeHtml(pa.state || '')}</td>
      <td>${nameCell}</td>
      <td>${escapeHtml(pa.type || '')}</td>
      <td>${escapeHtml(moefReferenceText(pa))}</td>
    </tr>`;
}

function unmatchedRowHtml(pa) {
  return pa.source === 'wikidata' ? wikidataUnmatchedRowHtml(pa) : moefUnmatchedRowHtml(pa);
}

// Plain-text, tab-separated rendering of the combined unjoined list -- meant
// to be pasted straight into an LLM chat (or a spreadsheet) to work out
// MoEF/Wikidata pairs for data/corrections.csv.
function combinedUnjoinedText(items) {
  const header = ['Source', 'State', 'Protected area (as parsed)', 'Type', 'Reference'].join('\t');
  const lines = items.map((pa) => {
    const reference = pa.source === 'wikidata' ? pa.wikidataId : moefReferenceText(pa);
    return [pa.source === 'wikidata' ? 'Wikidata' : 'MoEF', pa.state || '', pa.name || '', pa.type || '', reference].join('\t');
  });
  return [header, ...lines].join('\n');
}

let combinedUnjoinedCache = [];

// 'match' pairs a MoEF row with an existing Wikidata row (building "add
// alias" QuickStatements); 'create' selects MoEF rows that need a brand new
// Wikidata item (building "CREATE" QuickStatements).
let uiMode = 'match';
// The Wikidata row most recently copied, awaiting a "Paste match" click:
// { paKey, name, wikidataId, wikidataUrl }.
let matchClipboard = null;
// See computeUnmatchedWikidataPAs -- on by default so the list only shows
// genuinely unmatched Wikidata items; toggled off to surface QIDs that got
// joined to the wrong (or a different) MoEF row.
let hideMatchedWikidataQids = true;
// moefPaKey -> { wikidataId, wikidataUrl, wikidataName } for confirmed matches.
const pendingMatches = new Map();
// moefPaKeys ticked in create mode.
const pendingCreates = new Set();
// Live text filter over the QA table only -- narrows what's rendered, not
// combinedUnjoinedCache itself, so copy-list/quickstatements still cover
// every pending match regardless of what's currently filtered into view.
let qaSearchTerm = '';

// QIDs for the PA type categories this dashboard uses -- pulled from the
// curated allowlist in scripts/enrich-wikidata.js (the types actually seen
// among Indian protected areas on Wikidata), not guessed.
const PA_TYPE_WIKIDATA_QID = {
  'Tiger Reserve': 'Q5533772',
  'National Park': 'Q46169',
  'Bird Sanctuary': 'Q2714144',
  'Wildlife Sanctuary': 'Q1377575',
};
const INDIA_WIKIDATA_QID = 'Q668';

function quickstatementsValueEscape(value) {
  return String(value || '').replace(/[\t\n]/g, ' ').replace(/"/g, '\\"');
}

// One "add alias" line per pending match -- the MoEF-side name becomes a
// matchable alias on the paired Wikidata item.
function quickstatementsAliasLines() {
  const lines = [];
  for (const [paKey, match] of pendingMatches) {
    const moefItem = combinedUnjoinedCache.find((x) => x.paKey === paKey && x.source === 'moef');
    if (!moefItem) continue;
    lines.push(`${match.wikidataId}\tAen\t"${quickstatementsValueEscape(moefItem.name)}"`);
  }
  return lines;
}

// One CREATE block per selected MoEF row: label + instance-of (when the type
// maps to a known QID) + country. Location (P131) is deliberately left out --
// this dashboard doesn't carry a verified state-name -> QID table, so that
// still needs a human to add after creation.
function quickstatementsCreateLines() {
  const lines = [];
  for (const paKey of pendingCreates) {
    const moefItem = combinedUnjoinedCache.find((x) => x.paKey === paKey && x.source === 'moef');
    if (!moefItem) continue;
    lines.push('CREATE');
    lines.push(`LAST\tLen\t"${quickstatementsValueEscape(moefItem.name)}"`);
    const typeQid = PA_TYPE_WIKIDATA_QID[moefItem.type];
    if (typeQid) lines.push(`LAST\tP31\t${typeQid}`);
    lines.push(`LAST\tP17\t${INDIA_WIKIDATA_QID}`);
  }
  return lines;
}

function renderQuickstatementsOutput() {
  const box = document.getElementById('qa-quickstatements-output');
  const countEl = document.getElementById('qa-quickstatements-count');
  if (uiMode === 'create') {
    box.value = quickstatementsCreateLines().join('\n');
    countEl.textContent = pendingCreates.size
      ? `${pendingCreates.size} item${pendingCreates.size === 1 ? '' : 's'} selected — add location (P131) manually after creation`
      : '';
    box.placeholder = 'Tick MoEF rows with no Wikidata item at all to build create statements.';
  } else {
    box.value = quickstatementsAliasLines().join('\n');
    countEl.textContent = pendingMatches.size
      ? `${pendingMatches.size} pending match${pendingMatches.size === 1 ? '' : 'es'}`
      : '';
    box.placeholder = 'Copy a Wikidata name, then paste it into a MoEF row to build a match.';
  }
}

function matchesQaSearch(pa) {
  if (!qaSearchTerm) return true;
  return (pa.name || '').toLowerCase().includes(qaSearchTerm);
}

function renderQaTableBody() {
  const rows = combinedUnjoinedCache.filter(matchesQaSearch);
  document.getElementById('qa-table-body').innerHTML = rows.map(unmatchedRowHtml).join('');
  document.getElementById('qa-result-count').textContent = qaSearchTerm
    ? `${rows.length.toLocaleString()} of ${combinedUnjoinedCache.length.toLocaleString()}`
    : '';
}

function renderQaList() {
  combinedUnjoinedCache = computeCombinedUnjoined();
  document.getElementById('qa-count').textContent = combinedUnjoinedCache.length.toLocaleString();
  renderQaTableBody();
  renderQuickstatementsOutput();
}

function setUiMode(mode) {
  uiMode = mode;
  matchClipboard = null;
  document.getElementById('qa-mode-match').classList.toggle('is-active', mode === 'match');
  document.getElementById('qa-mode-create').classList.toggle('is-active', mode === 'create');
  renderQaTableBody();
  renderQuickstatementsOutput();
}

function initQaModeToggle() {
  document.getElementById('qa-mode-match').addEventListener('click', () => setUiMode('match'));
  document.getElementById('qa-mode-create').addEventListener('click', () => setUiMode('create'));
}

function initQaSearch() {
  const input = document.getElementById('qa-name-search');
  input.addEventListener('input', () => {
    qaSearchTerm = input.value.trim().toLowerCase();
    renderQaTableBody();
  });
}

function initHideMatchedToggle() {
  const checkbox = document.getElementById('qa-hide-matched-toggle');
  checkbox.checked = hideMatchedWikidataQids;
  checkbox.addEventListener('change', () => {
    hideMatchedWikidataQids = checkbox.checked;
    renderQaList();
  });
}

// Delegated so it keeps working across renderQaTableBody() re-renders.
function initQaTableInteractions() {
  const tbody = document.getElementById('qa-table-body');
  tbody.addEventListener('click', (e) => {
    const copyBtn = e.target.closest('.copy-wikidata-name-btn');
    if (copyBtn) {
      const paKey = copyBtn.dataset.paKey;
      const item = combinedUnjoinedCache.find((x) => x.paKey === paKey && x.source === 'wikidata');
      if (item) matchClipboard = { paKey: item.paKey, name: item.name, wikidataId: item.wikidataId, wikidataUrl: item.wikidataUrl };
      renderQaTableBody();
      return;
    }
    const pasteBtn = e.target.closest('.paste-match-btn');
    if (pasteBtn && matchClipboard) {
      const paKey = pasteBtn.dataset.paKey;
      pendingMatches.set(paKey, { wikidataId: matchClipboard.wikidataId, wikidataUrl: matchClipboard.wikidataUrl, wikidataName: matchClipboard.name });
      matchClipboard = null;
      renderQaTableBody();
      renderQuickstatementsOutput();
      return;
    }
    const removeBtn = e.target.closest('.remove-match-btn');
    if (removeBtn) {
      pendingMatches.delete(removeBtn.dataset.paKey);
      renderQaTableBody();
      renderQuickstatementsOutput();
    }
  });
  tbody.addEventListener('change', (e) => {
    const checkbox = e.target.closest('.create-select-checkbox');
    if (!checkbox) return;
    if (checkbox.checked) pendingCreates.add(checkbox.dataset.paKey);
    else pendingCreates.delete(checkbox.dataset.paKey);
    renderQuickstatementsOutput();
  });
}

async function copyTextToButton(button, text) {
  const defaultLabel = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied!';
  } catch {
    button.textContent = 'Copy failed';
  }
  setTimeout(() => { button.textContent = defaultLabel; }, 1500);
}

function initCopyQaList() {
  const button = document.getElementById('copy-qa-list');
  button.addEventListener('click', () => copyTextToButton(button, combinedUnjoinedText(combinedUnjoinedCache)));
}

function initCopyQaQuickstatements() {
  const button = document.getElementById('copy-qa-quickstatements');
  button.addEventListener('click', () => copyTextToButton(button, document.getElementById('qa-quickstatements-output').value));
}

// Wikidata-matched PA entries with no coordinate -- these can't be placed on
// the map even though they're counted in the KPIs and listed in the accordion.
function computeNoCoordinatePAs() {
  return paEntries
    .filter((entry) => entry.wikidataId && entry.coordinateLatitude == null)
    .filter((entry) => matchesTypeFilter(entry.protectedAreaType))
    .filter((entry) => matchesStateFilter(entry.state))
    .sort((a, b) => {
      const s = stateAsString(a.state).localeCompare(stateAsString(b.state));
      if (s) return s;
      return (a.name || '').localeCompare(b.name || '');
    });
}

function noCoordRowHtml(entry) {
  return `
    <tr>
      <td>${escapeHtml(stateAsString(entry.state))}</td>
      <td>${escapeHtml(entry.name || '')}</td>
      <td>${escapeHtml(entry.protectedAreaType || '')}</td>
      <td><a href="${entry.wikidataUrl}" target="_blank" rel="noopener">Edit on Wikidata</a></td>
    </tr>`;
}

function renderNoCoordList() {
  const noCoordPAs = computeNoCoordinatePAs();
  document.getElementById('nocoord-count').textContent = noCoordPAs.length.toLocaleString();
  document.getElementById('nocoord-table-body').innerHTML = noCoordPAs.map(noCoordRowHtml).join('');
}

function initAtlasLink() {
  const url = `${AMCHE_ATLAS_BASE}?atlas=${encodeURIComponent(GITHUB_RAW_ATLAS_URL)}`;
  document.getElementById('open-atlas-link').href = url;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let selectedWikidataId = null;
// The map has no popups: hovering/selecting a PA marker swaps its badge to the
// full name, and its detail lives in its card in the accordion.

// Ends the PA selection: un-highlights its card and drops its marker back to
// the initials badge.
function clearSelection() {
  selectedWikidataId = null;
  highlightCard(null);
}

// Selects a PA as a map click does: its state becomes the selected state
// (fitted first), its card opens and scrolls into view, then the map zooms
// in to the PA once the state fit lands. Also used for the URL hash.
function selectPa(paKey) {
  const entry = entryByPaKey.get(paKey);
  const paState = entry?.state[0];
  if (paState && paState !== selectedState) {
    if (selectedState) openStates.delete(selectedState);
    openStates.add(paState);
    selectState(paState);
    renderAccordion();
  }
  selectedWikidataId = paKey;
  highlightCard(selectedWikidataId);
  revealCard(selectedWikidataId);
  if (entry && entry.coordinateLatitude != null) {
    const zoomIn = () => { if (selectedWikidataId === paKey) zoomToEntry(entry); };
    if (map.isMoving()) map.once('moveend', zoomIn);
    else zoomIn();
  }
}

// The URL hash names the open PA (#Q1661434, or the encoded paKey of a PA
// without a Wikidata item), so a link opens the page with that PA selected.
// Off until the map has loaded and applied the hash it was opened with, so
// the initial renders don't wipe it.
let urlHashSyncEnabled = false;

function paKeyHash(paKey) {
  return `#${encodeURIComponent(paKey)}`;
}

function paKeyFromHash() {
  const raw = location.hash.slice(1);
  if (!raw) return null;
  let key;
  try { key = decodeURIComponent(raw); } catch { return null; }
  return entryByPaKey.has(key) ? key : null;
}

function syncUrlHash() {
  if (!urlHashSyncEnabled) return;
  const key = selectedWikidataId || openDetailKey || null;
  const hash = key ? paKeyHash(key) : '';
  if (location.hash === hash || (!hash && !location.hash)) return;
  history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
}

function selectPaFromHash() {
  const key = paKeyFromHash();
  if (key && key !== selectedWikidataId) selectPa(key);
}

function initUrlHash() {
  selectPaFromHash();
  urlHashSyncEnabled = true;
  syncUrlHash();
  window.addEventListener('hashchange', selectPaFromHash);
}

// Pans/flies the map to a PA feature. Pass `zoom` to fly in (card click);
// omit it to just re-center at the current zoom (card hover).
function focusFeature(feature, { zoom } = {}) {
  const center = feature.geometry.coordinates;
  if (center.some((c) => c == null || Number.isNaN(c))) return; // never fly to null island
  if (zoom != null) map.flyTo({ center, zoom, essential: true });
  else map.panTo(center, { duration: 300 });
}

// Highlights every card for a given PA (a handful of multi-state PAs get one
// card per state) -- the accordion equivalent of the old table's selected-row
// styling.
function highlightCard(paKey) {
  setActivePaMarker(paKey);
  setSelectedOsmPa(paKey);
  document.querySelectorAll('#pa-accordion .pa-card.is-selected').forEach((el) => el.classList.remove('is-selected'));
  if (paKey) {
    for (const el of document.querySelectorAll('#pa-accordion .pa-card')) {
      if (el.dataset.paKey === paKey) el.classList.add('is-selected');
    }
  }
  syncUrlHash();
}

let map;
function initMap() {
  maplibregl.addProtocol('pmtiles', new PmtilesProtocol().tile);

  map = new maplibregl.Map({
    container: 'map',
    style: {
      version: 8,
      // Glyphs for the state-name labels (see addStateBoundaryLayers).
      // VersaTiles: Open Sans in every weight plus condensed widths (font
      // names are its snake_case face ids, e.g. open_sans_semibold).
      glyphs: 'https://tiles.versatiles.org/assets/glyphs/{fontstack}/{range}.pbf',
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          maxzoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
        },
      },
      layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
    },
    center: INITIAL_VIEW.center,
    zoom: INITIAL_VIEW.zoom,
    attributionControl: false, // added below, collapsed
  });
  window.__debugMap = map; // TEMP-DEBUG-HOOK: remove before commit
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  map.addControl(new OsmDigitizeControl(), 'top-right');
  addCollapsedAttribution();

  map.on('load', () => {
    addSoiLayer(); // first, so it sits directly on the OSM basemap
    addCountryLayers();
    addNotificationMapsLayer();
    addOceanLayers(); // above the gazette maps, which show through as it fades out
    addBoundaryCorrectionLayers();
    addEszLayer();
    addWildlifeReserveLayer();
    addOsmProtectedAreaLayer();
    // State lines/labels above the other overlays; the mask layer is moved
    // down to just above the OSM basemap.
    addStateBoundaryLayers();
    // PA markers last, on top of everything (including the state lines and
    // labels).
    map.addSource('protected-areas', { type: 'geojson', data: allFeatureCollection() });
    addPaMarkerLayers();

    // Hovering a marker activates that PA the same way hovering its card
    // does: its badge swaps to the full name -- unless a PA is selected,
    // which keeps hover suspended until cleared. Both marker layers are
    // hit-tested together, since activating a PA moves it from the base
    // layer to the active one right under the pointer.
    let hoveredMarkerId = null;
    const onMarkerHover = (f) => {
      const id = f ? f.properties.wikidataId : null;
      if (id === hoveredMarkerId) return;
      hoveredMarkerId = id;
      map.getCanvas().style.cursor = id ? 'pointer' : '';
      // The marker and its OSM features are one thing: outline them together.
      setOsmPaHover(id ? paOsmIds(id) : hoveredOsm.osmId ? paOsmIds(hoveredOsm.paKey, hoveredOsm.osmId) : null);
      if (selectedWikidataId) return;
      setActivePaMarker(id);
    };
    // Hovering a state on the map styles it as if selected (outline, tint,
    // label, dimmed points elsewhere) without moving the map; off every
    // state, the selected state's styling comes back.
    let hoveredMapLgdName = '';
    const onMapStateHover = (point) => {
      const hit = point && map.queryRenderedFeatures(point, { layers: ['state-boundaries-mask'] })[0];
      const lgdName = hit ? String(hit.properties.STNAME || '').toUpperCase() : '';
      if (lgdName === hoveredMapLgdName) return;
      hoveredMapLgdName = lgdName;
      setActiveStateOutline(lgdName ? (dashboardStateName(lgdName) || lgdName) : selectedState);
    };
    // Hovering an OSM polygon outlines it and, when it's connected to a PA,
    // activates that PA's marker as hovering the marker would; it's then
    // clickable (see the click handler). Markers on top take precedence.
    let hoveredOsm = { osmId: null, paKey: null };
    const onOsmPaHover = (point) => {
      const hit = (point && !hoveredMarkerId && osmPaHitAt(point)) || { osmId: null, paKey: null };
      if (hit.osmId !== hoveredOsm.osmId && !hoveredMarkerId) setOsmPaHover(hit.paKey ? paOsmIds(hit.paKey, hit.osmId) : hit.osmId);
      if (hit.paKey !== hoveredOsm.paKey && !hoveredMarkerId && !selectedWikidataId) setActivePaMarker(hit.paKey);
      hoveredOsm = hit;
      if (!hoveredMarkerId) map.getCanvas().style.cursor = hit.paKey ? 'pointer' : '';
    };
    map.on('mousemove', (e) => {
      onMarkerHover(paMarkerAt(e.point));
      onMapStateHover(e.point);
      onOsmPaHover(e.point);
      const paKey = hoveredMarkerId || hoveredOsm.paKey;
      showMapTip(e.point, paKey ? { paKey }
        : hoveredMapLgdName ? { stateName: dashboardStateName(hoveredMapLgdName) || hoveredMapLgdName } : null);
    });
    map.getCanvas().addEventListener('mouseleave', () => {
      onMarkerHover(null);
      onMapStateHover(null);
      onOsmPaHover(null);
      showMapTip(null, null);
    });
    // A click on a PA marker, or on an OSM polygon linked to a PA (its own
    // boundary or its ESZ), toggles that PA's selection: selecting it (and
    // its state), or deselecting it when it's already selected. Clicking
    // anywhere else clears the PA selection and selects/deselects a state
    // (see onMapStateClick).
    // A user pan/zoom moves the view off the selected PA (see
    // returnToOpenPa); programmatic moves carry no originalEvent.
    map.on('movestart', (e) => { if (e.originalEvent) mapViewPa = null; });
    map.on('click', (e) => {
      const markerId = paMarkerAt(e.point)?.properties.wikidataId;
      const osmHit = markerId ? null : osmPaHitAt(e.point);
      const id = markerId || osmHit?.paKey || null;
      // A polygon matched only by location has no id on the entry: remember
      // it, so it's outlined as selected too (see setSelectedOsmPa).
      if (osmHit?.paKey) spatialOsmIdsByPaKey.set(osmHit.paKey, osmHit.osmId);
      if (id && id === selectedWikidataId) {
        deselectPa(id);
        return;
      }
      if (id) {
        selectPa(id);
        return;
      }
      clearSelection();
      onMapStateClick(e);
    });

    // Open the PA named in the URL hash, and keep the hash in step from here on.
    initUrlHash();
  });
}

// PA markers: a white circle ringed by ESZ status -- green when the final ESZ is
// notified, yellow for a draft, red when no notification has been found --
// with the PA's name as a text label beside it.
// Outline / text halo marking the active state and PA on the map.
const HIGHLIGHT_YELLOW = '#facc15';
const PA_MARKER_STATUSES = ['final', 'draft', 'none'];
// Draft is a deeper amber than STATUS_COLOR.draft's yellow: on the grey
// state mask a light yellow washes out, while this matches the green and
// red in weight.
const PA_MARKER_STATUS_COLOR = { final: STATUS_COLOR.final, draft: '#d97706', none: '#dc2626' };
// Marker size by area, in the Finder's "Group by size" buckets (see
// sizeGroupKey); PAs with no known area are drawn as small.
const PA_MARKER_SIZE_SCALES = { 'very-small': 1, small: 1.4, medium: 1.8, large: 2.3 };
// Ring width (px) per size bucket.
const PA_MARKER_STROKE_WIDTHS = { 'very-small': 1.2, small: 1.6, medium: 2, large: 2.5 };
const PA_MARKER_FILL_COLOR = '#ffffff';
// Circle radius (px) of a small-bucket marker by zoom; the others scale up.
const PA_MARKER_RADIUS_STOPS = [3, 2, 7, 3, 10, 4, 14, 5];
// Below this zoom the label abbreviates the PA type (see abbreviatePaName).
const PA_LABEL_FULL_NAME_ZOOM = 14;
const PA_LABEL_FONT = ['open_sans_semibold'];
// Base PA labels appear from this zoom; the active PA's label always shows.
const PA_LABEL_MIN_ZOOM = 6;

function paMarkerRadius(extra = 0) {
  const expr = ['interpolate', ['linear'], ['zoom']];
  for (let i = 0; i < PA_MARKER_RADIUS_STOPS.length; i += 2) {
    expr.push(PA_MARKER_RADIUS_STOPS[i], ['+', ['*', PA_MARKER_RADIUS_STOPS[i + 1], ['get', 'markerScale']], extra]);
  }
  return expr;
}

const PA_MARKER_COLOR_EXPR = ['match', ['get', 'eszStatus'],
  'final', PA_MARKER_STATUS_COLOR.final, 'draft', PA_MARKER_STATUS_COLOR.draft, PA_MARKER_STATUS_COLOR.none];

// "Periyar Tiger Reserve" -> "Periyar TR", etc.; shown below
// PA_LABEL_FULL_NAME_ZOOM.
const PA_NAME_ABBREVIATIONS = [
  [/\bNational Park\b/gi, 'NP'],
  [/\bWildlife Sanctuary\b/gi, 'WLS'],
  [/\bBird Sanctuary\b/gi, 'BS'],
  [/\bTiger Reserve\b/gi, 'TR'],
];
function abbreviatePaName(name) {
  return PA_NAME_ABBREVIATIONS.reduce((n, [re, short]) => n.replace(re, short), name || '');
}

const PA_LABEL_TEXT_FIELD = ['step', ['zoom'], ['get', 'shortName'], PA_LABEL_FULL_NAME_ZOOM, ['get', 'name']];
const PA_LABEL_LAYOUT = {
  'text-font': PA_LABEL_FONT,
  'text-size': ['interpolate', ['linear'], ['zoom'], 5, 10, 10, 12, 14, 13],
  // Beside the circle, trying right first; offset in ems, clear of the
  // largest circle.
  'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
  'text-radial-offset': ['interpolate', ['linear'], ['zoom'], 3, ['*', 0.35, ['get', 'markerScale']], 14, ['*', 0.5, ['get', 'markerScale']]],
  'text-justify': 'auto',
  'text-max-width': 10,
};
// Base PA labels have no halo -- across many (often faded) labels a white
// halo is mostly noise; only the activated (hovered/selected) label gets one
// to lift it off the map.
const PA_LABEL_PAINT = { 'text-color': '#111827' };
const PA_ACTIVE_LABEL_PAINT = { ...PA_LABEL_PAINT, 'text-halo-color': HIGHLIGHT_YELLOW, 'text-halo-width': 2 };

// Base circles + labels for every PA, plus an "active" circle + label pair
// for one PA (hovered on the map or in the list, else the selected one),
// drawn on top with a black ring and a full-name label that's never hidden by
// collisions -- see setActivePaMarker.
function addPaMarkerLayers() {
  map.addLayer({
    id: 'protected-areas-markers',
    type: 'circle',
    source: 'protected-areas',
    paint: {
      'circle-radius': paMarkerRadius(),
      'circle-color': PA_MARKER_FILL_COLOR,
      'circle-stroke-color': PA_MARKER_COLOR_EXPR,
      'circle-stroke-width': ['get', 'markerStroke'],
    },
    // Bigger PAs are painted first (lowest sort key), so smaller circles
    // draw on top and a large circle doesn't bury them. Sorted by area, not
    // just size bucket, so it also holds within a bucket.
    layout: { 'circle-sort-key': ['-', 0, ['get', 'markerArea']] },
  });
  map.addLayer({
    id: 'protected-areas-labels',
    type: 'symbol',
    source: 'protected-areas',
    // Only the active label (below) shows at lower zooms.
    minzoom: PA_LABEL_MIN_ZOOM,
    layout: {
      ...PA_LABEL_LAYOUT,
      'text-field': PA_LABEL_TEXT_FIELD,
      // Larger PAs win label collisions.
      'symbol-sort-key': ['-', 0, ['get', 'markerScale']],
    },
    paint: PA_LABEL_PAINT,
  });
  map.addLayer({
    id: 'protected-areas-active',
    type: 'circle',
    source: 'protected-areas',
    filter: ['==', ['get', 'wikidataId'], ''],
    paint: {
      'circle-radius': paMarkerRadius(1),
      'circle-color': PA_MARKER_FILL_COLOR,
      'circle-stroke-color': PA_MARKER_COLOR_EXPR,
      'circle-stroke-width': ['+', ['get', 'markerStroke'], 1.5],
    },
  });
  map.addLayer({
    id: 'protected-areas-active-label',
    type: 'symbol',
    source: 'protected-areas',
    filter: ['==', ['get', 'wikidataId'], ''],
    layout: {
      ...PA_LABEL_LAYOUT,
      'text-field': ['get', 'name'],
      'text-font': ['open_sans_bold'],
      'text-allow-overlap': true,
      'text-ignore-placement': true,
    },
    paint: PA_ACTIVE_LABEL_PAINT,
  });
}

// Activates one PA's marker (by wikidataId), or with null falls back to the
// selected PA (if any).
function setActivePaMarker(wikidataId) {
  if (!map || !map.getLayer('protected-areas-active')) return;
  const id = wikidataId || selectedWikidataId || '';
  const active = entryByPaKey.get(id) ? id : '';
  map.setFilter('protected-areas-active', ['==', ['get', 'wikidataId'], active]);
  map.setFilter('protected-areas-active-label', ['==', ['get', 'wikidataId'], active]);
  // Drop its base label so the active full-name label isn't doubled.
  activePaLabelId = active;
  updatePaLabelFilter();
}

// Base PA labels normally appear from PA_LABEL_MIN_ZOOM; while a state is
// active, that state's PA labels show at every zoom (others stay hidden).
let activePaLabelId = '';
let labelStateName = '';
function updatePaLabelFilter() {
  if (!map || !map.getLayer('protected-areas-labels')) return;
  const conds = [];
  // Drop the active PA's base label so its full-name label isn't doubled.
  if (activePaLabelId) conds.push(['!=', ['get', 'wikidataId'], activePaLabelId]);
  if (labelStateName) conds.push(['in', `|${labelStateName}|`, ['get', 'statesKey']]);
  map.setFilter('protected-areas-labels', conds.length ? ['all', ...conds] : null);
  map.setLayerZoomRange('protected-areas-labels', labelStateName ? 0 : PA_LABEL_MIN_ZOOM, 24);
}

function boundaryWidthExpression(multiplier) {
  const expr = ['interpolate', ['linear'], ['zoom']];
  for (let i = 0; i < BOUNDARY_WIDTH_STOPS.length; i += 2) {
    expr.push(BOUNDARY_WIDTH_STOPS[i], BOUNDARY_WIDTH_STOPS[i + 1] * multiplier);
  }
  return expr;
}

// Adds the corrected India boundary as vector line layers (see the styling
// constants above), sourced straight from the india-boundary-corrector
// PMTiles dataset via the `pmtiles://` protocol -- no raster tile rewriting.
// Ocean mask: just above the basemap (and the state mask), under every
// other overlay.
function addOceanLayers() {
  map.addSource('ocean', {
    type: 'vector',
    tiles: [OCEAN_TILES_URL],
    maxzoom: 14,
    attribution: '<a href="https://shortbread-tiles.org/schema/1.0/" target="_blank" rel="noopener">Shortbread vector tiles</a>',
  });
  map.addLayer({
    id: 'ocean-fill',
    type: 'fill',
    source: 'ocean',
    'source-layer': 'ocean',
    paint: { 'fill-color': OCEAN_COLOR, 'fill-opacity': OCEAN_FILL_OPACITY },
  });
  map.addLayer({
    id: 'ocean-line',
    type: 'line',
    source: 'ocean',
    'source-layer': 'ocean',
    paint: { 'line-color': '#e6e6e6', 'line-width': 0.2 },
  });
}

// Natural Earth countries: a grey mask over every country except India, plus
// thin country outlines. Sits just above the basemap and the state mask, under
// every other overlay.
function addCountryLayers() {
  map.addSource('natural-earth-countries', {
    type: 'vector',
    url: `pmtiles://${NATURAL_EARTH_PMTILES_URL}`,
    attribution: '<a href="https://www.naturalearthdata.com/" target="_blank" rel="noopener">Natural Earth</a>',
  });
  map.addLayer({
    id: 'country-mask',
    type: 'fill',
    source: 'natural-earth-countries',
    'source-layer': 'countries',
    filter: ['!=', ['get', 'ADM0_A3_IN'], 'IND'],
    paint: { 'fill-color': COUNTRY_MASK_COLOR, 'fill-opacity': COUNTRY_MASK_OPACITY },
  });
  map.addLayer({
    id: 'country-line',
    type: 'line',
    source: 'natural-earth-countries',
    'source-layer': 'countries',
    paint: { 'line-color': '#6b7280', 'line-width': 0.1 },
  });
}

// Compact attribution, collapsed to its (i) button. MapLibre opens the compact
// box itself the first time it fills with attributions, so close it once
// when that happens; the button toggles it as usual after that.
function addCollapsedAttribution() {
  const control = new maplibregl.AttributionControl({ compact: true });
  map.addControl(control, 'bottom-right');
  const el = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
  if (!el) return;
  const collapse = () => {
    if (!el.classList.contains('maplibregl-compact-show')) return false;
    el.classList.remove('maplibregl-compact-show');
    el.setAttribute('open', ''); // same state the (i) button leaves it in when closing
    return true;
  };
  if (collapse()) return;
  const observer = new MutationObserver(() => { if (collapse()) observer.disconnect(); });
  observer.observe(el, { attributes: true, attributeFilter: ['class'] });
}

// The georeferenced gazette maps: above the basemap masks, under every vector
// overlay (boundaries, ESZs, reserves, OSM PAs, markers). Loading is async; a
// failure leaves the rest of the map untouched. Starts as the "Gazette Maps"
// checkbox says (off by default).
function addNotificationMapsLayer() {
  const layer = new WarpedMapLayer({ layerId: NOTIFICATION_MAPS_LAYER_ID, opacity: NOTIFICATION_MAPS_OPACITY });
  map.addLayer(layer);
  setNotificationMapsLayerVisibility(document.getElementById('layer-toggle-notification-maps').checked);
  layer.addGeoreferenceAnnotationByUrl(NOTIFICATION_MAPS_ANNOTATIONS_URL)
    .catch((err) => console.warn('Gazette maps failed to load:', err));
}

function setNotificationMapsLayerVisibility(visible) {
  if (map.getLayer(NOTIFICATION_MAPS_LAYER_ID)) {
    map.setLayoutProperty(NOTIFICATION_MAPS_LAYER_ID, 'visibility', visible ? 'visible' : 'none');
  }
}

function initNotificationMapsLayerToggle() {
  const checkbox = document.getElementById('layer-toggle-notification-maps');
  checkbox.addEventListener('change', () => setNotificationMapsLayerVisibility(checkbox.checked));
}

function addBoundaryCorrectionLayers() {
  map.addSource('india-boundary-corrections', {
    type: 'vector',
    url: `pmtiles://${BOUNDARY_CORRECTIONS_PMTILES_URL}`,
  });

  let n = 0;
  for (const style of BOUNDARY_LINE_STYLES) {
    if (style.delWidthFactor > 0) {
      map.addLayer({
        id: `ibc-del-${n++}`,
        type: 'line',
        source: 'india-boundary-corrections',
        'source-layer': `to-del-${style.layerSuffix}`,
        minzoom: BOUNDARY_MIN_ZOOM,
        paint: {
          'line-color': style.color,
          'line-width': boundaryWidthExpression(style.widthFraction * style.delWidthFactor),
        },
      });
    }
    map.addLayer({
      id: `ibc-add-${n++}`,
      type: 'line',
      source: 'india-boundary-corrections',
      'source-layer': `to-add-${style.layerSuffix}`,
      minzoom: BOUNDARY_MIN_ZOOM,
      paint: {
        'line-color': style.color,
        'line-width': boundaryWidthExpression(style.widthFraction),
        ...(style.dashArray ? { 'line-dasharray': style.dashArray } : {}),
      },
    });
  }
}

// LGD state/UT boundaries from Indian Open Maps (vector tiles, source layer
// "LGD_States", name in STNAME as upper case). Drawn as a faint outline for
// every state with its name label, plus a highlight outline for the active
// state -- the selected (expanded / clicked) one, or a hovered accordion
// header previewing another -- and a fill on every state coloured by its
// final-notification progress, white on the active one (see setActiveStateOutline).
const STATE_BOUNDARY_TILES_URL = 'https://indianopenmaps.com/not-so-open/states/lgd/{z}/{x}/{y}.pbf';
const STATE_NAME_EXPR = ['upcase', ['to-string', ['get', 'STNAME']]];
// State fill over the basemap, coloured by final-notification progress (share
// of the state's PAs with a Final ESZ notification): red at 0%, yellow in
// progress, green at 100%. The selected/hovered state turns white instead.
const STATE_PROGRESS_COLORS = { none: '#fca5a5', partial: '#fde68a', complete: '#86efac' };
const STATE_NO_DATA_COLOR = '#d1d5db'; // states with no PAs in the dataset
const STATE_ACTIVE_FILL_COLOR = '#ffffff';
const STATE_MASK_OPACITY = 0.9;
const STATE_ACTIVE_OPACITY = 0.6;
// Active state's mask opacity while a PA is activated (the PA stands alone).
const STATE_ACTIVE_PA_OPACITY = 0;
let maskStateName = '';
let maskSelectedName = '';
let paActiveOnMap = false;
// The active state is nearly transparent, revealing the basemap; the rest are
// whited out (see setActiveStateOutline).
const STATE_HOVER_OPACITY = 0.8;
// `name` is the shown (hovered, else selected) state; `selected` the selected
// one, which keeps its own opacity while another state is hovered.
function stateMaskOpacityExpr(name, selected = name) {
  maskStateName = name;
  maskSelectedName = selected;
  if (!name) return STATE_MASK_OPACITY;
  const own = paActiveOnMap ? STATE_ACTIVE_PA_OPACITY : STATE_ACTIVE_OPACITY;
  if (selected && selected !== name) {
    return ['case', ['==', STATE_NAME_EXPR, selected], own,
      ['==', STATE_NAME_EXPR, name], STATE_HOVER_OPACITY, STATE_MASK_OPACITY];
  }
  return ['case', ['==', STATE_NAME_EXPR, name], own, STATE_MASK_OPACITY];
}
// Dashboard state names (from Wikidata) whose LGD STNAME is spelled differently.
const LGD_STATE_NAME_OVERRIDES = {
  'Andaman and Nicobar Islands': 'ANDAMAN & NICOBAR',
  'Dadra and Nagar Haveli and Daman and Diu': 'DADRA,NAGAR HAVELI,DAMAN & DIU',
  'Jammu and Kashmir': 'JAMMU & KASHMIR',
  'National Capital Territory of Delhi': 'DELHI',
};

function lgdStateName(stateName) {
  return (LGD_STATE_NAME_OVERRIDES[stateName] || stateName).toUpperCase();
}

// fill-color expression: each LGD state name -> its final-notification
// progress colour, from the full (unfiltered) dataset.
function stateProgressColorExpr() {
  const pairs = [];
  const seen = new Set();
  for (const r of computeStateNotificationDetails()) {
    const name = lgdStateName(r.state);
    if (seen.has(name)) continue;
    seen.add(name);
    const color = r.final === 0 ? STATE_PROGRESS_COLORS.none
      : r.allFinal ? STATE_PROGRESS_COLORS.complete
        : STATE_PROGRESS_COLORS.partial;
    pairs.push(name, color);
  }
  return pairs.length ? ['match', STATE_NAME_EXPR, ...pairs, STATE_NO_DATA_COLOR] : STATE_NO_DATA_COLOR;
}

function addStateBoundaryLayers() {
  map.addSource('state-boundaries', {
    type: 'vector',
    tiles: [STATE_BOUNDARY_TILES_URL],
    minzoom: 0,
    maxzoom: 10,
    attribution: "<a href='https://lgdirectory.gov.in' target='_blank' rel='noopener'>Local Government Directory</a>, <a href='https://datameet.org' target='_blank' rel='noopener'>Datameet Community</a>",
  });
  map.addLayer({
    id: 'state-boundaries-mask',
    type: 'fill',
    source: 'state-boundaries',
    'source-layer': 'LGD_States',
    // Covers every state at all times (so map clicks can hit-test states via
    // this layer); coloured by final-notification progress, with
    // setActiveStateOutline turning the active state white.
    paint: { 'fill-color': stateProgressColorExpr(), 'fill-opacity': STATE_MASK_OPACITY },
  });
  map.addLayer({
    id: 'state-boundaries-line',
    type: 'line',
    source: 'state-boundaries',
    'source-layer': 'LGD_States',
    paint: {
      'line-color': '#9ca3af',
      'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.5, 8, 1.2],
    },
  });
  map.addLayer({
    id: 'state-boundaries-label',
    type: 'symbol',
    source: 'state-boundaries',
    'source-layer': 'LGD_States',
    layout: {
      'text-field': ['get', 'STNAME'],
      // PT Sans Bold (the source's suggested font) isn't on this glyph server.
      'text-font': ['open_sans_bold'],
      'text-size': ['interpolate', ['linear'], ['zoom'], 3, 10, 6, 15],
      'text-padding': 50,
      'text-max-width': 8,
      'symbol-sort-key': 1,
    },
    paint: {
      'text-color': '#000000',
      'text-opacity': 0.8,
      'text-halo-color': '#ffffff',
      'text-halo-width': 1,
    },
  });
  // Yellow highlight under the black outline of the active state.
  map.addLayer({
    id: 'state-boundaries-active-halo',
    type: 'line',
    source: 'state-boundaries',
    'source-layer': 'LGD_States',
    filter: ['==', STATE_NAME_EXPR, ''],
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': HIGHLIGHT_YELLOW,
      'line-width': 5,
    },
  });
  map.addLayer({
    id: 'state-boundaries-active',
    type: 'line',
    source: 'state-boundaries',
    'source-layer': 'LGD_States',
    filter: ['==', STATE_NAME_EXPR, ''],
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': '#000000',
      'line-width': 1,
    },
  });
  // Label above the active outline so the line doesn't strike through it.
  map.moveLayer('state-boundaries-label');
  // The mask only fades the basemap: it sits directly above the basemap
  // rasters (OSM, Survey of India or satellite, whichever is shown), under every
  // overlay (ESZs, reserves, OSM PAs, markers, boundaries).
  const layerIds = map.getStyle().layers.map((l) => l.id);
  const topBasemap = ['maptiler-satellite', 'soi-osm', 'osm'].find((id) => layerIds.includes(id));
  const aboveBasemap = layerIds[layerIds.indexOf(topBasemap) + 1];
  if (aboveBasemap && aboveBasemap !== 'state-boundaries-mask') map.moveLayer('state-boundaries-mask', aboveBasemap);
  // Every state's tiles are loaded at the initial all-India view -- cache
  // their bboxes before the user can zoom away.
  map.once('idle', () => cacheStateBounds());
}

// Per-state bbox (keyed by LGD name) from the boundary polygons, cached the
// first time each state's tiles are seen. querySourceFeatures only covers
// tiles currently loaded, so the cache is filled for every state at once on
// the first idle at the all-India view (see addStateBoundaryLayers) and
// topped up from whatever's loaded on later lookups.
const stateBoundsCache = new Map();

function cacheStateBounds(filter) {
  const features = map.querySourceFeatures('state-boundaries', { sourceLayer: 'LGD_States', filter });
  for (const f of features) {
    const name = String(f.properties.STNAME || '').toUpperCase();
    if (!name) continue;
    const bounds = stateBoundsCache.get(name) || new maplibregl.LngLatBounds();
    const polygons = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    for (const polygon of polygons) for (const [lng, lat] of polygon[0]) bounds.extend([lng, lat]);
    stateBoundsCache.set(name, bounds);
  }
}

function stateBoundaryBounds(stateName) {
  const bbox = stateBboxByName.get(stateName);
  if (bbox) return new maplibregl.LngLatBounds([bbox[0], bbox[1]], [bbox[2], bbox[3]]);
  const name = lgdStateName(stateName);
  if (!stateBoundsCache.has(name)) cacheStateBounds(['==', STATE_NAME_EXPR, name]);
  return stateBoundsCache.get(name) || null;
}

// Outlines one state (by dashboard name) and washes every other state out in
// white (the active one keeps its faint progress colour), or clears both with
// null, restoring the all-India progress choropleth.
function setActiveStateOutline(stateName, { hover = false } = {}) {
  if (!map || !map.getLayer('state-boundaries-active')) return;
  const name = stateName ? lgdStateName(stateName) : '';
  labelStateName = stateName || '';
  updatePaLabelFilter();
  // The black outline stays on the selected state while another is hovered;
  // only the yellow halo follows the hover.
  const outlineName = selectedState ? lgdStateName(selectedState) : name;
  map.setFilter('state-boundaries-active', ['==', STATE_NAME_EXPR, outlineName]);
  map.setFilter('state-boundaries-active-halo', ['==', STATE_NAME_EXPR, name]);
  const isActive = ['==', STATE_NAME_EXPR, name];
  const progressColor = stateProgressColorExpr();
  map.setPaintProperty('state-boundaries-mask', 'fill-color',
    stateName ? ['case', ['any', isActive, ['==', STATE_NAME_EXPR, outlineName]], progressColor, STATE_ACTIVE_FILL_COLOR] : progressColor);
  map.setPaintProperty('state-boundaries-mask', 'fill-opacity',
    stateMaskOpacityExpr(stateName ? name : '', stateName ? outlineName : ''));
  // Hovered state's label: full opacity and placed first in collision
  // detection, so a neighbour's label can't knock it out.
  map.setPaintProperty('state-boundaries-label', 'text-halo-color',
    stateName ? ['case', isActive, HIGHLIGHT_YELLOW, '#ffffff'] : '#ffffff');
  map.setPaintProperty('state-boundaries-label', 'text-halo-width',
    stateName ? ['case', isActive, 2, 1] : 1);
  map.setPaintProperty('state-boundaries-label', 'text-opacity',
    stateName ? ['case', ['==', STATE_NAME_EXPR, name], 1, 0.8] : 0.8);
  map.setLayoutProperty('state-boundaries-label', 'symbol-sort-key',
    stateName ? ['case', ['==', STATE_NAME_EXPR, name], 0, 1] : 1);
  // Markers for PAs outside the active state are hidden outright.
  if (map.getLayer('protected-areas-markers')) {
    const opacity = stateName ? ['case', ['in', `|${stateName}|`, ['get', 'statesKey']], 1, 0] : 1;
    map.setPaintProperty('protected-areas-markers', 'circle-opacity', opacity);
    map.setPaintProperty('protected-areas-markers', 'circle-stroke-opacity', opacity);
    map.setPaintProperty('protected-areas-labels', 'text-opacity', opacity);
  }
  setStateHoverOsmFilter(hover ? stateName : null);
}

// While a state is hover-previewed, OSM features not linked to one of its PAs
// are hidden, matching the hidden markers. Each property's own opacity is
// kept and put back afterwards.
const stateHoverOsmBaseOpacity = new Map(); // "layer|prop" -> original value
function setStateHoverOsmFilter(stateName) {
  if (!map) return;
  let osmIds = null;
  if (stateName) {
    osmIds = new Set();
    for (const entry of paEntries) {
      if (!entry.state.includes(stateName)) continue;
      for (const id of entry.osmFeatureIds || []) osmIds.add(id);
      for (const id of entry.osmRelationIds || []) osmIds.add(`relation/${id}`);
      for (const id of entry.osmEszIds || []) osmIds.add(id);
      if (spatialOsmIdsByPaKey.has(entry.paKey)) osmIds.add(spatialOsmIdsByPaKey.get(entry.paKey));
    }
    osmIds = [...osmIds];
  }
  for (const [layer, prop] of SEARCH_HOVER_DIM_PROPS) {
    if (!layer.startsWith('osm-pa') || !map.getLayer(layer)) continue;
    const key = `${layer}|${prop}`;
    if (!osmIds) {
      if (stateHoverOsmBaseOpacity.has(key)) {
        map.setPaintProperty(layer, prop, stateHoverOsmBaseOpacity.get(key));
        stateHoverOsmBaseOpacity.delete(key);
      }
      continue;
    }
    if (!stateHoverOsmBaseOpacity.has(key)) stateHoverOsmBaseOpacity.set(key, map.getPaintProperty(layer, prop) ?? 1);
    map.setPaintProperty(layer, prop, ['case', ['in', ['get', '@id'], ['literal', osmIds]], stateHoverOsmBaseOpacity.get(key), 0]);
  }
}

// Adds the Eco-Sensitive Zone overlay as a fill + label layer pair, shown
// by default -- hidden when the map-layer-control checkbox is unchecked.
function addEszLayer() {
  addOsmPaHatchImages();
  map.addSource('india-esz', {
    type: 'vector',
    tiles: [ESZ_LAYER_URL],
    maxzoom: ESZ_LAYER_MAXZOOM,
    attribution: BHARATMAPS_ATTRIBUTION,
  });
  map.addLayer({
    id: 'india-esz-fill',
    type: 'fill',
    source: 'india-esz',
    'source-layer': ESZ_LAYER_SOURCE_LAYER,
    paint: { 'fill-pattern': NIC_ESZ_HATCH.image, 'fill-opacity': NIC_ESZ_HATCH_OPACITY },
  });
  map.addLayer(sourceTagLayer('india-esz-source-tag', 'india-esz', ESZ_LAYER_SOURCE_LAYER, 'BHARATMAPS', '#166534'));
  // e.g. "NELLAI WLS ESZ"
  map.addLayer({
    id: 'india-esz-label',
    type: 'symbol',
    source: 'india-esz',
    'source-layer': ESZ_LAYER_SOURCE_LAYER,
    minzoom: PARIVESH_LABEL_MINZOOM,
    filter: ['has', 'Name'],
    layout: { ...PARIVESH_LABEL_LAYOUT, 'text-field': ['concat', ['get', 'Name'], ' ESZ'] },
    paint: PARIVESH_LABEL_PAINT,
  });
}

// Basemap: OpenStreetMap (the style's 'osm' layer), the Survey of India map
// (raster, via Indian Open Maps) or MapTiler satellite imagery, picked with
// the switch on the map. The extra rasters sit just above the OSM layer,
// under every overlay; only one basemap is shown at a time. SOI tiles exist
// to z14 and are overzoomed beyond that.
const SOI_TILES_URL = 'https://indianopenmaps.com/soi/osm/{z}/{x}/{y}.webp';
// Referrer-restricted MapTiler key: only works from the dashboard's origins.
const MAPTILER_SATELLITE_TILES_URL = 'https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key=8n1qroRJ9APPiRFK8YVe';
// Basemap name (the switch's data-basemap) -> its raster layer id.
const BASEMAP_LAYERS = { osm: 'osm', soi: 'soi-osm', satellite: 'maptiler-satellite' };
let currentBasemap = 'osm';

function addSoiLayer() {
  map.addSource('soi-osm', {
    type: 'raster',
    tiles: [SOI_TILES_URL],
    tileSize: 256,
    maxzoom: 14,
    attribution: '<a href="https://onlinemaps.surveyofindia.gov.in/" target="_blank" rel="noopener">&copy; Survey of India</a>, '
      + '<a href="https://ramseraph.github.io/opendata/maps/SOI/" target="_blank" rel="noopener">Datameet Community</a>',
  });
  map.addLayer({ id: 'soi-osm', type: 'raster', source: 'soi-osm', layout: { visibility: 'none' } });
  map.addSource('maptiler-satellite', {
    type: 'raster',
    tiles: [MAPTILER_SATELLITE_TILES_URL],
    tileSize: 512,
    maxzoom: 19,
    attribution: '<a href="https://cloud.maptiler.com/tiles/" target="_blank" rel="noopener">&copy; MapTiler</a>',
  });
  map.addLayer({ id: 'maptiler-satellite', type: 'raster', source: 'maptiler-satellite', layout: { visibility: 'none' } });
  setBasemap(currentBasemap);
}

function setBasemap(name) {
  if (!BASEMAP_LAYERS[name]) name = 'osm';
  currentBasemap = name;
  for (const btn of document.querySelectorAll('#basemap-switch .basemap-option')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.basemap === name));
  }
  if (!map || !map.getLayer('maptiler-satellite')) return; // applied by addSoiLayer once the style loads
  for (const [key, layerId] of Object.entries(BASEMAP_LAYERS)) {
    map.setLayoutProperty(layerId, 'visibility', key === name ? 'visible' : 'none');
  }
}

function initBasemapSwitch() {
  document.getElementById('basemap-switch').addEventListener('click', (e) => {
    const btn = e.target.closest('.basemap-option');
    if (btn) setBasemap(btn.dataset.basemap);
  });
}

function setEszLayerVisibility(visible) {
  const visibility = visible ? 'visible' : 'none';
  for (const id of ['india-esz-fill', 'india-esz-source-tag', 'india-esz-label']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
}

function initEszLayerToggle() {
  const checkbox = document.getElementById('layer-toggle-esz');
  checkbox.addEventListener('change', () => setEszLayerVisibility(checkbox.checked));
}

// Adds the Wildlife Reserves & Corridors overlay (national parks, wildlife
// sanctuaries, tiger conservation corridors) as a fill + label layer pair.
// Shown by default, same toggle pattern as the ESZ layer above.
function addWildlifeReserveLayer() {
  map.addSource('india-wildlife-reserve', {
    type: 'vector',
    tiles: [WILDLIFE_RESERVE_LAYER_URL],
    maxzoom: WILDLIFE_RESERVE_LAYER_MAXZOOM,
    attribution: BHARATMAPS_ATTRIBUTION,
  });
  map.addLayer({
    id: 'india-wildlife-reserve-fill',
    type: 'fill',
    source: 'india-wildlife-reserve',
    'source-layer': WILDLIFE_RESERVE_LAYER_SOURCE_LAYER,
    paint: { 'fill-color': 'green', 'fill-opacity': PARIVESH_FILL_OPACITY },
  });
  // Dotted outline, so the faint fill's extent still reads.
  map.addLayer({
    id: 'india-wildlife-reserve-line',
    type: 'line',
    source: 'india-wildlife-reserve',
    'source-layer': WILDLIFE_RESERVE_LAYER_SOURCE_LAYER,
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#16a34a',
      'line-width': ['interpolate', ['linear'], ['zoom'], 5, 1, 12, 1.5],
      'line-dasharray': [0.1, 2],
      'line-opacity': 0.8,
    },
  });
  map.addLayer(sourceTagLayer('india-wildlife-reserve-source-tag', 'india-wildlife-reserve', WILDLIFE_RESERVE_LAYER_SOURCE_LAYER, 'BHARATMAPS', '#166534'));
  // e.g. "Periyar Tiger reserve"
  map.addLayer({
    id: 'india-wildlife-reserve-label',
    type: 'symbol',
    source: 'india-wildlife-reserve',
    'source-layer': WILDLIFE_RESERVE_LAYER_SOURCE_LAYER,
    minzoom: PARIVESH_LABEL_MINZOOM,
    filter: ['has', 'newname'],
    layout: {
      ...PARIVESH_LABEL_LAYOUT,
      'text-field': ['concat', ['get', 'newname'], ' ', ['coalesce', ['get', 'type'], '']],
    },
    paint: PARIVESH_LABEL_PAINT,
  });
}

function setWildlifeReserveLayerVisibility(visible) {
  const visibility = visible ? 'visible' : 'none';
  for (const id of ['india-wildlife-reserve-fill', 'india-wildlife-reserve-line', 'india-wildlife-reserve-source-tag', 'india-wildlife-reserve-label']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
}

function initWildlifeReserveLayerToggle() {
  const checkbox = document.getElementById('layer-toggle-wildlife-reserve');
  checkbox.addEventListener('change', () => setWildlifeReserveLayerVisibility(checkbox.checked));
}

// OSM protected areas, drawn above the Parivesh overlays: ESZ and
// eco-sensitive-area hatching at the bottom, then buffer zones, then the core
// areas filled by ESZ notification status, all with a 1px outline in their
// status colour.
function addOsmProtectedAreaLayer() {
  addOsmPaHatchImages();
  map.addSource('osm-protected-areas', {
    type: 'vector',
    url: `pmtiles://${OSM_PA_PMTILES_URL}`,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors',
  });
  const zone = osmPaZoneExpr();
  const statusById = osmPaStatusById();
  osmIdToPaKey = buildOsmIdToPaKey();
  const statusColor = osmPaStatusMatchExpr(statusById, (s) => PA_MARKER_STATUS_COLOR[s], OSM_PA_UNLINKED_COLOR);
  const eszHatch = osmPaStatusMatchExpr(statusById, osmPaEszHatchImage, osmPaEszHatchImage('unlinked'));
  const base = { source: 'osm-protected-areas', 'source-layer': OSM_PA_SOURCE_LAYER };
  map.addLayer({
    ...base,
    id: 'osm-pa-hatch',
    type: 'fill',
    filter: ['match', zone, ['esz', 'esa'], true, false],
    paint: { 'fill-pattern': ['case', ['==', zone, 'esa'], OSM_PA_ESA_HATCH.image, eszHatch] },
  });
  map.addLayer({
    ...base,
    id: 'osm-pa-buffer',
    type: 'fill',
    filter: ['==', zone, 'buffer'],
    paint: { 'fill-color': OSM_PA_BUFFER_COLOR, 'fill-opacity': OSM_PA_BUFFER_OPACITY },
  });
  map.addLayer({
    ...base,
    id: 'osm-pa-fill',
    type: 'fill',
    filter: ['==', zone, 'core'],
    paint: { 'fill-color': statusColor, 'fill-opacity': OSM_PA_CORE_OPACITY },
  });
  map.addLayer({
    ...base,
    id: 'osm-pa-core-zone',
    type: 'fill',
    filter: ['==', zone, 'core-zone'],
    paint: {
      'fill-pattern': ['step', ['zoom'], OSM_PA_CORE_ZONE_DOTS[0].image,
        ...OSM_PA_CORE_ZONE_DOTS.slice(1).flatMap((d) => [d.minzoom, d.image])],
    },
  });
  // The selected PA's features filled as in its static map (FIGURE_COLORS);
  // transparent while hovered (see setSelectedOsmPa / setOsmPaHover).
  map.addLayer({
    ...base,
    id: 'osm-pa-selected-fill',
    type: 'fill',
    filter: ['==', ['get', '@id'], ''],
    paint: {
      'fill-color': ['match', zone, ['esz', 'esa', 'buffer'], FIGURE_COLORS.esz, 'core', FIGURE_COLORS.pa, FIGURE_COLORS.core],
      'fill-opacity': SELECTED_FILL_OPACITY,
    },
  });
  map.addLayer({
    ...base,
    id: 'osm-pa-line',
    type: 'line',
    // Outlined in the same status colour as the core fill (grey when unlinked).
    // Core zones are left unoutlined: their dots alone mark them.
    filter: ['!=', zone, 'core-zone'],
    paint: { 'line-color': statusColor, 'line-width': 1 },
  });
  // The OSM polygon under the pointer, outlined boldly (see setOsmPaHover).
  map.addLayer({
    ...base,
    id: 'osm-pa-hover',
    type: 'line',
    filter: ['==', ['get', '@id'], ''],
    paint: { 'line-color': '#14532d', 'line-width': 2.5 },
  });
  // The selected PA's own boundary and its ESZ (see setSelectedOsmPa): a
  // white casing under a bold green line, so it reads over any fill.
  const none = ['==', ['get', '@id'], ''];
  map.addLayer({
    ...base,
    id: 'osm-pa-selected-casing',
    type: 'line',
    filter: none,
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 6, 'line-opacity': 0.85 },
  });
  map.addLayer({
    ...base,
    id: 'osm-pa-selected',
    type: 'line',
    filter: none,
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#14532d', 'line-width': 3 },
  });
  map.addLayer({
    ...sourceTagLayer('osm-pa-source-tag', base.source, base['source-layer'], 'OSM', statusColor),
    filter: ['!=', zone, 'core-zone'],
  });
  // Polygon names in dark-green italics, set apart from the PA marker labels
  // (which are placed first, so they win any collision).
  map.addLayer({
    ...base,
    id: 'osm-pa-label',
    type: 'symbol',
    minzoom: OSM_PA_LABEL_MINZOOM,
    filter: ['==', ['geometry-type'], 'Polygon'],
    layout: {
      'text-field': ['case', ['==', zone, 'core-zone'], OSM_PA_CORE_ZONE_LABEL,
        ['coalesce', ['get', 'name:en'], ['get', 'name']]],
      'text-font': ['open_sans_regular_italic'],
      'text-size': ['interpolate', ['linear'], ['zoom'], OSM_PA_LABEL_MINZOOM, 10, 12, 12],
      'text-max-width': 8,
      'text-padding': 4,
    },
    paint: { 'text-color': '#14532d', 'text-halo-color': '#ffffff', 'text-halo-width': 1.5 },
  });
}

// 'esz' | 'esa' | 'buffer' | 'core' for an OSM protected-area feature, from
// its name and protection_title (OSM has no dedicated zone tag): e.g. "Kali
// TR ESZ", protection_title=Eco-sensitive Zone; "Western Ghats Eco-Sensitive
// Area"; "Anamalai Tiger Reserve Buffer Area", "50m Wetland Buffer Zone",
// "Wetland Zone of Influence". protect_class=1 features are 'core-zone' (the
// strictly protected core inside a PA). Everything else is a core area.
function osmPaZoneExpr() {
  const text = ['downcase', ['concat',
    ['coalesce', ['get', 'name'], ''], ' | ', ['coalesce', ['get', 'name:en'], ''], ' | ',
    ['coalesce', ['get', 'protection_title'], '']]];
  const has = (...needles) => ['any', ...needles.map((n) => ['in', n, text])];
  return ['case',
    ['==', ['to-string', ['get', 'protect_class']], '1'], 'core-zone',
    has('sensitive area'), 'esa',
    has('sensitive zone', 'esz'), 'esz',
    has('buffer', 'zone of influence'), 'buffer',
    'core'];
}

// Each linked OSM feature's ESZ notification status: the PA's own polygons
// (osmFeatureIds by wikidata tag, osmRelationIds from the protected-area
// list) and its ESZ polygons (osmEszIds, matched by name in
// build-full-join.js). A feature linked to several PAs takes the most
// advanced status.
function osmPaStatusById() {
  const rank = { final: 2, draft: 1, none: 0 };
  const statusById = new Map();
  for (const entry of paEntries) {
    const status = entry.eszStatus in rank ? entry.eszStatus : 'none';
    const ids = [
      ...(entry.osmFeatureIds || []),
      ...(entry.osmRelationIds || []).map((id) => `relation/${id}`),
      ...(entry.osmEszIds || []),
    ];
    for (const id of ids) {
      const prev = statusById.get(id);
      if (!prev || rank[status] > rank[prev]) statusById.set(id, status);
    }
  }
  return statusById;
}

// A ['match', @id, ...] expression giving valueFor(status) for each linked
// feature and `fallback` for the rest.
function osmPaStatusMatchExpr(statusById, valueFor, fallback) {
  const expr = ['match', ['get', '@id']];
  for (const status of PA_MARKER_STATUSES) {
    const ids = [...statusById].filter(([, s]) => s === status).map(([id]) => id);
    if (ids.length) expr.push(ids, valueFor(status));
  }
  return expr.length > 2 ? [...expr, fallback] : fallback;
}

function hexToRgba(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

// Diagonal-stripe fill patterns: one per ESZ status colour (plus grey for an
// unlinked ESZ), and the eco-sensitive-area one.
function addOsmPaHatchImages() {
  const ratio = 2;
  const hatches = [
    ...PA_MARKER_STATUSES.map((status) => ({
      ...OSM_PA_ESZ_HATCH, image: osmPaEszHatchImage(status), color: hexToRgba(PA_MARKER_STATUS_COLOR[status], OSM_PA_ESZ_HATCH.alpha),
    })),
    { ...OSM_PA_ESZ_HATCH, image: osmPaEszHatchImage('unlinked'), color: hexToRgba(OSM_PA_UNLINKED_COLOR, OSM_PA_ESZ_HATCH.alpha) },
    OSM_PA_ESA_HATCH,
    NIC_ESZ_HATCH,
  ];
  for (const { image, color, spacing, width } of hatches) {
    if (map.hasImage(image)) continue;
    const size = spacing * ratio;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.strokeStyle = color;
    ctx.lineWidth = width * ratio;
    ctx.beginPath();
    // Three parallel 45° lines so the stripe stays continuous across tiles.
    for (const offset of [-size, 0, size]) {
      ctx.moveTo(offset, size);
      ctx.lineTo(offset + size, 0);
    }
    ctx.stroke();
    map.addImage(image, ctx.getImageData(0, 0, size, size), { pixelRatio: ratio });
  }
  for (const dots of OSM_PA_CORE_ZONE_DOTS) addOsmPaDotImage(dots, ratio);
}

// A dot-grid fill pattern: one dot per tile, at its centre.
function addOsmPaDotImage({ image, color, spacing, radius }, ratio) {
  if (map.hasImage(image)) return;
  const size = spacing * ratio;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, radius * ratio, 0, 2 * Math.PI);
  ctx.fill();
  map.addImage(image, ctx.getImageData(0, 0, size, size), { pixelRatio: ratio });
}

// OSM feature id -> the PA it's linked to (its own polygons, then its ESZ
// polygons), filled in by addOsmProtectedAreaLayer.
let osmIdToPaKey = new Map();

function buildOsmIdToPaKey() {
  const index = new Map();
  for (const field of ['own', 'esz']) {
    for (const entry of paEntries) {
      if (entry.coordinateLatitude == null) continue;
      const ids = field === 'own'
        ? [...(entry.osmFeatureIds || []), ...(entry.osmRelationIds || []).map((id) => `relation/${id}`)]
        : entry.osmEszIds || [];
      for (const id of ids) if (!index.has(id)) index.set(id, entry.paKey);
    }
  }
  return index;
}

// The topmost OSM polygon under a screen point (core fill over buffer over
// ESZ hatch) and the PA it's connected to: by its OSM id when the join
// linked it (wikidata tag / relation id / ESZ), otherwise -- for untagged
// polygons -- the PA whose point lies inside it (see osmPaKeyBySpatial).
// Returns { osmId, paKey } (paKey may be null), or null off every polygon.
const OSM_PA_CLICK_LAYERS = ['osm-pa-core-zone', 'osm-pa-fill', 'osm-pa-buffer', 'osm-pa-hatch'];
function osmPaHitAt(point) {
  const layers = OSM_PA_CLICK_LAYERS.filter((id) => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none');
  if (!layers.length) return null;
  let first = null;
  for (const f of map.queryRenderedFeatures(point, { layers })) {
    const osmId = f.properties['@id'];
    const linked = osmIdToPaKey.get(osmId);
    if (linked) return { osmId, paKey: linked };
    if (!first) first = { osmId, paKey: osmPaKeyBySpatial(osmId, f.properties) };
    if (first.paKey) return first;
  }
  return first;
}


// Untagged OSM polygon -> the PA whose Wikidata point falls inside it
// (when several do, only the one named like the polygon). Uses every loaded tile piece of
// the polygon (rendered features are clipped to their tile). Cached per
// polygon and integer zoom, since what's loaded varies with zoom.
const osmSpatialPaKeyCache = new Map();
function osmPaKeyBySpatial(osmId, props) {
  const cacheKey = `${osmId}@${Math.floor(map.getZoom())}`;
  if (osmSpatialPaKeyCache.has(cacheKey)) return osmSpatialPaKeyCache.get(cacheKey);
  const pieces = map.querySourceFeatures('osm-protected-areas', {
    sourceLayer: OSM_PA_SOURCE_LAYER,
    filter: ['==', ['get', '@id'], osmId],
  });
  const polygons = [];
  for (const f of pieces) {
    if (f.geometry.type === 'Polygon') polygons.push(f.geometry.coordinates);
    else if (f.geometry.type === 'MultiPolygon') polygons.push(...f.geometry.coordinates);
  }
  let paKey = null;
  if (polygons.length) {
    let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of polygons) for (const [x, y] of poly[0]) {
      w = Math.min(w, x); e = Math.max(e, x); s = Math.min(s, y); n = Math.max(n, y);
    }
    const inside = paEntries.filter((entry) => {
      const x = entry.coordinateLongitude, y = entry.coordinateLatitude;
      if (y == null || x < w || x > e || y < s || y > n) return false;
      return polygons.some((poly) => pointInPolygon([x, y], poly));
    });
    const osmName = normalizeOsmPaName(props['name:en'] || props.name || '');
    const byName = osmName && inside.find((entry) => {
      const name = normalizeOsmPaName(entry.name || '');
      return name && (name.includes(osmName) || osmName.includes(name));
    });
    // Several PAs inside and none named like the polygon: too ambiguous.
    paKey = (byName || (inside.length === 1 ? inside[0] : null))?.paKey || null;
  }
  osmSpatialPaKeyCache.set(cacheKey, paKey);
  return paKey;
}

// Lower-cased name with PA-type words and punctuation dropped, so
// "Dhyanganga WLS" and "Dnyanganga Wildlife Sanctuary" compare on the core.
function normalizeOsmPaName(name) {
  return name.toLowerCase()
    .replace(/\b(wildlife|sanctuary|wls|national|park|np|tiger|reserve|tr|bird|conservation|eco|sensitive|zone|esz)\b/g, ' ')
    .replace(/[^a-z]+/g, '');
}

// Ray-casting test against a polygon's rings (outer ring, then holes).
function pointInPolygon([x, y], rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

// Fill opacity by zone, as in the static map (initFigureMap).
const SELECTED_FILL_OPACITY = ['match', osmPaZoneExpr(), ['esz', 'esa', 'buffer'], 0.4, 'core', 0.6, 0.9];
let selectedFillIds = [];
let hoveredOsmIds = [];
function updateSelectedFillOpacity() {
  if (!map?.getLayer('osm-pa-selected-fill')) return;
  map.setPaintProperty('osm-pa-selected-fill', 'fill-opacity', hoveredOsmIds.length
    ? ['case', ['in', ['get', '@id'], ['literal', hoveredOsmIds]], 0, SELECTED_FILL_OPACITY]
    : SELECTED_FILL_OPACITY);
  // Yellow highlight under the hovered outline, in both maps.
  map.setPaintProperty('osm-pa-selected-casing', 'line-color', hoveredOsmIds.length
    ? ['case', ['in', ['get', '@id'], ['literal', hoveredOsmIds]], HIGHLIGHT_YELLOW, '#ffffff']
    : '#ffffff');
  const f = ['in', ['get', '@id'], ['literal', hoveredOsmIds]];
  for (const id of ['hover-casing', 'hover-line', 'latest-hover-casing', 'latest-hover-line']) {
    if (figureMap?.getLayer(id)) figureMap.setFilter(id, f);
  }
}

// Outlines the OSM features linked to a PA (its boundary and ESZ, plus a
// polygon clicked on the map that was matched to it by location).
const spatialOsmIdsByPaKey = new Map();
function setSelectedOsmPa(paKey) {
  if (!map || !map.getLayer('osm-pa-selected')) return;
  const entry = paKey ? entryByPaKey.get(paKey) : null;
  const ids = entry ? [
    ...(entry.osmFeatureIds || []),
    ...(entry.osmRelationIds || []).map((id) => `relation/${id}`),
    ...(entry.osmEszIds || []),
    ...(spatialOsmIdsByPaKey.has(paKey) ? [spatialOsmIdsByPaKey.get(paKey)] : []),
  ] : [];
  const filter = ['in', ['get', '@id'], ['literal', [...new Set(ids)]]];
  // The activated PA's own fills go transparent (its outline stays), and the
  // active state's mask drops to 0.
  for (const [layer, base] of [['osm-pa-buffer', OSM_PA_BUFFER_OPACITY], ['osm-pa-fill', OSM_PA_CORE_OPACITY], ['osm-pa-hatch', 1], ['osm-pa-core-zone', 1]]) {
    if (map.getLayer(layer)) map.setPaintProperty(layer, 'fill-opacity', ids.length ? ['case', filter, 0, base] : base);
  }
  selectedFillIds = [...new Set([...ids, ...(entry?.osmCoreIds || [])])];
  map.setFilter('osm-pa-selected-fill', ['in', ['get', '@id'], ['literal', selectedFillIds]]);
  paActiveOnMap = !!entry;
  if (map.getLayer('state-boundaries-mask')) {
    map.setPaintProperty('state-boundaries-mask', 'fill-opacity', stateMaskOpacityExpr(maskStateName, maskSelectedName));
  }
  map.setFilter('osm-pa-selected-casing', filter);
  map.setFilter('osm-pa-selected', filter);
}

// Hovering a search result fades every other PA on the map (markers,
// labels and OSM polygons) to SEARCH_HOVER_DIM_OPACITY, so the hovered one
// stands out. Each property's own value is kept for the hovered PA and put
// back when the hover ends.
const SEARCH_HOVER_DIM_OPACITY = 0.1;
const SEARCH_HOVER_DIM_PROPS = [
  ['protected-areas-markers', 'circle-opacity'],
  ['protected-areas-markers', 'circle-stroke-opacity'],
  ['protected-areas-labels', 'text-opacity'],
  ['osm-pa-hatch', 'fill-opacity'],
  ['osm-pa-buffer', 'fill-opacity'],
  ['osm-pa-fill', 'fill-opacity'],
  ['osm-pa-core-zone', 'fill-opacity'],
  ['osm-pa-line', 'line-opacity'],
  ['osm-pa-source-tag', 'text-opacity'],
  ['osm-pa-label', 'text-opacity'],
];
const searchHoverBaseOpacity = new Map(); // "layer|prop" -> original value
function setSearchHoverFocus(entry) {
  if (!map) return;
  const osmIds = entry ? [...new Set([
    ...(entry.osmFeatureIds || []),
    ...(entry.osmRelationIds || []).map((id) => `relation/${id}`),
    ...(entry.osmEszIds || []),
    ...(spatialOsmIdsByPaKey.has(entry.paKey) ? [spatialOsmIdsByPaKey.get(entry.paKey)] : []),
  ])] : [];
  for (const [layer, prop] of SEARCH_HOVER_DIM_PROPS) {
    if (!map.getLayer(layer)) continue;
    const key = `${layer}|${prop}`;
    if (!searchHoverBaseOpacity.has(key)) searchHoverBaseOpacity.set(key, map.getPaintProperty(layer, prop) ?? 1);
    const base = searchHoverBaseOpacity.get(key);
    if (!entry) { map.setPaintProperty(layer, prop, base); continue; }
    const isActive = layer.startsWith('protected-areas')
      ? ['==', ['get', 'wikidataId'], entry.wikidataId || '']
      : ['in', ['get', '@id'], ['literal', osmIds]];
    map.setPaintProperty(layer, prop, ['case', isActive, base, SEARCH_HOVER_DIM_OPACITY]);
  }
}

function setOsmPaHover(osmIds) {
  if (!map.getLayer('osm-pa-hover')) return;
  const ids = [].concat(osmIds || []).filter(Boolean);
  map.setFilter('osm-pa-hover', ['in', ['get', '@id'], ['literal', ids]]);
  hoveredOsmIds = ids;
  updateSelectedFillOpacity();
}

// Every OSM feature connected to a PA (boundary, ESZ, a location-matched
// polygon), so hovering the marker or any one polygon lights up all of them.
function paOsmIds(paKey, extraId) {
  const entry = entryByPaKey.get(paKey);
  return [...new Set([
    ...(entry ? [...(entry.osmFeatureIds || []), ...(entry.osmRelationIds || []).map((id) => `relation/${id}`), ...(entry.osmEszIds || [])] : []),
    ...(spatialOsmIdsByPaKey.has(paKey) ? [spatialOsmIdsByPaKey.get(paKey)] : []),
    ...(extraId ? [extraId] : []),
  ])];
}

// Map progress of a PA: 'none' without a linked OSM object; 'complete' when
// the OSM boundary's area is within MAP_COMPLETE_TOLERANCE of a reported
// reference area (Wikipedia or Wikidata; no gazette area is recorded yet);
// otherwise 'partial'. It also needs at least one gazette map georeferenced
// (`georeferenced`, from the notifications' georeferencedMaps counts).
const MAP_COMPLETE_TOLERANCE = 0.1;
function paMapStatus(entry) {
  if (!entryHasBoundaryData(entry)) return { status: 'none' };
  const osm = entry.osmAreaKm2 > 0 ? entry.osmAreaKm2 : 0;
  const refs = [['Wikipedia', entry.wikipediaAreaKm2], ['Wikidata', entry.wikidataArea]].filter(([, v]) => v > 0);
  const match = osm ? refs.find(([, v]) => Math.abs(osm / v - 1) <= MAP_COMPLETE_TOLERANCE) : null;
  const georeferenced = (entry.notifications || []).some((n) => n.georeferencedMaps > 0);
  return { status: match && georeferenced ? 'complete' : 'partial', osm, refs, match, georeferenced };
}

const stateTipCache = new Map();
function stateTipStats(stateName) {
  if (!stateTipCache.size) {
    const by = new Map();
    for (const e of paEntries) {
      const complete = paMapStatus(e).status === 'complete';
      const notified = e.eszStatus === 'final' || e.eszStatus === 'draft';
      for (const st of e.state) {
        const r = by.get(st) || { total: 0, notified: 0, complete: 0 };
        r.total += 1;
        if (notified) r.notified += 1;
        if (complete) r.complete += 1;
        by.set(st, r);
      }
    }
    for (const [k, v] of by) stateTipCache.set(k, v);
    stateTipCache.set('', null);
  }
  return stateTipCache.get(stateName) || null;
}

const MAP_TIP_ESZ_LABEL = { final: 'Final', draft: 'Draft', none: 'None' };
function mapTipHtml({ stateName, paKey }) {
  const row = (k, v) => `<div class="map-tip-row"><span>${k}</span><strong>${v}</strong></div>`;
  if (paKey) {
    const e = entryByPaKey.get(paKey);
    if (!e) return '';
    const m = paMapStatus(e);
    let digitized = { none: 'Not mapped', partial: 'Partial', complete: 'Complete' }[m.status];
    let foot = '';
    if (m.status !== 'none') {
      foot = `OSM ${formatAreaNumber(m.osm)} km²`
        + (m.refs.length ? ` vs ${m.refs.map(([n, v]) => `${n} ${formatAreaNumber(v)} km²`).join(', ')}` : ' (no reference area)');
    }
    if (m.status !== 'none') foot += m.georeferenced ? ' · gazette map georeferenced' : ' · no georeferenced gazette map';
    return `<div class="map-tip-title">${escapeHtml(e.name)}</div>`
      + row('ESZ', MAP_TIP_ESZ_LABEL[e.eszStatus] || 'None')
      + row('Map Digitized', digitized)
      + (foot ? `<div class="map-tip-foot">${escapeHtml(foot)}</div>` : '');
  }
  const st = stateTipStats(stateName);
  const pct = (n) => (st && st.total ? `${Math.round((n / st.total) * 100)}%` : '–');
  return `<div class="map-tip-title">${escapeHtml(stateName)}</div>`
    + row('ESZ', pct(st?.notified))
    + row('Map Digitized', pct(st?.complete));
}

// Tooltip following the pointer over the map: the PA under it (marker or any
// connected OSM polygon), else the state alone.
let mapTipEl = null;
function showMapTip(point, target) {
  if (!mapTipEl) {
    mapTipEl = document.createElement('div');
    mapTipEl.className = 'map-tip';
    mapTipEl.setAttribute('role', 'tooltip');
    map.getContainer().appendChild(mapTipEl);
  }
  const html = target ? mapTipHtml(target) : '';
  if (!html) { mapTipEl.hidden = true; return; }
  mapTipEl.innerHTML = html;
  mapTipEl.hidden = false;
  const box = map.getContainer().getBoundingClientRect();
  const w = mapTipEl.offsetWidth;
  const h = mapTipEl.offsetHeight;
  let left = point.x + 14;
  let top = point.y + 14;
  if (left + w > box.width - 6) left = point.x - w - 14;
  if (top + h > box.height - 6) top = point.y - h - 14;
  mapTipEl.style.left = `${Math.max(6, left)}px`;
  mapTipEl.style.top = `${Math.max(6, top)}px`;
}

// Ends a PA's selection from the map: clears it and closes its detail pane.
function deselectPa(paKey) {
  if (openDetailKey === paKey) closePaDetail();
  clearSelection();
}

// The PA under a screen point: the circle whose centre is nearest the
// pointer (within a few px of slop), and only failing that a label -- so a
// big label, e.g. the selected PA's bold one, never hides the circles
// beneath it.
const PA_MARKER_LAYERS = ['protected-areas-markers', 'protected-areas-labels', 'protected-areas-active', 'protected-areas-active-label'];
const PA_CIRCLE_LAYERS = ['protected-areas-markers', 'protected-areas-active'];
const PA_LABEL_LAYERS = ['protected-areas-active-label', 'protected-areas-labels'];
const PA_CIRCLE_HIT_SLOP = 4;
function paMarkerAt(point) {
  const existing = (ids) => ids.filter((id) => map.getLayer(id));
  const s = PA_CIRCLE_HIT_SLOP;
  const circles = map.queryRenderedFeatures(
    [[point.x - s, point.y - s], [point.x + s, point.y + s]],
    { layers: existing(PA_CIRCLE_LAYERS) },
  );
  let nearest = null;
  let nearestDist = Infinity;
  for (const f of circles) {
    const p = map.project(f.geometry.coordinates);
    const d = Math.hypot(p.x - point.x, p.y - point.y);
    if (d < nearestDist) { nearest = f; nearestDist = d; }
  }
  if (nearest) return nearest;
  const labels = map.queryRenderedFeatures(point, { layers: existing(PA_LABEL_LAYERS) });
  return labels[0] || null;
}

function setOsmPaLayerVisibility(visible) {
  const visibility = visible ? 'visible' : 'none';
  for (const id of ['osm-pa-hatch', 'osm-pa-buffer', 'osm-pa-fill', 'osm-pa-core-zone', 'osm-pa-selected-fill', 'osm-pa-line', 'osm-pa-hover', 'osm-pa-selected-casing', 'osm-pa-selected', 'osm-pa-source-tag', 'osm-pa-label']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
}

function initOsmPaLayerToggle() {
  const checkbox = document.getElementById('layer-toggle-osm-pa');
  checkbox.addEventListener('change', () => setOsmPaLayerVisibility(checkbox.checked));
}

function setPaPointsLayerVisibility(visible) {
  const visibility = visible ? 'visible' : 'none';
  for (const id of PA_MARKER_LAYERS) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visibility);
  }
}

function initPaPointsLayerToggle() {
  const checkbox = document.getElementById('layer-toggle-pa-points');
  checkbox.addEventListener('change', () => setPaPointsLayerVisibility(checkbox.checked));
}

// Size bucket used for the map marker: the Finder's size group, with an
// unknown area drawn as small.
function paMarkerSizeKey(entry) {
  const key = sizeGroupKey(entry);
  return key === 'unknown' ? 'small' : key;
}

// Builds a GeoJSON point feature straight from a PA entry's already-joined
// fields -- the map never needs to look anything up in a separate payload.
function entryToFeature(entry) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [entry.coordinateLongitude, entry.coordinateLatitude] },
    properties: {
      wikidataId: entry.wikidataId,
      wikidataUrl: entry.wikidataUrl,
      name: entry.name,
      protectedAreaType: entry.protectedAreaType,
      state: entry.state[0] || null,
      // Every state the PA spans, '|'-delimited, for the out-of-state marker
      // dimming in setActiveStateOutline (feature properties can't be arrays).
      statesKey: `|${entry.state.join('|')}|`,
      iucnCategory: entry.iucnCategory,
      area: entry.area,
      pageBanner: entry.pageBanner,
      image: entry.image,
      osmRelationIds: entry.osmRelationIds,
      enwikiUrl: entry.enwikiUrl,
      eszStatus: entry.eszStatus,
      shortName: abbreviatePaName(entry.name),
      markerScale: PA_MARKER_SIZE_SCALES[paMarkerSizeKey(entry)],
      markerStroke: PA_MARKER_STROKE_WIDTHS[paMarkerSizeKey(entry)],
      sizeUnknown: sizeGroupKey(entry) === 'unknown',
      // Draw-order area (unknown -> the upper end of Small, as in areaStats).
      markerArea: entry.area > 0 ? entry.area : unknownAreaDefault(),
      notificationCount: entry.notifications.length,
      notificationStatus: entry.latest ? entry.latest.status : null,
      notificationDate: entry.latest ? entry.latest.date : null,
      orderNumber: entry.latest ? entry.latest.orderNumber : null,
      notificationPdfLink: entry.latest ? entry.latest.pdfLink : null,
      notificationArchiveLink: entry.latest ? entry.latest.archiveLink : null,
    },
  };
}

// Every mappable PA entry, unfiltered -- used as the map source's initial
// data before the accordion (and its filters) has finished building.
// Largest first in the source data too: circle-sort-key only orders features
// within one tile, and this keeps the draw order where tiles overlap.
function sortFeaturesLargestFirst(features) {
  return features.sort((a, b) => b.properties.markerArea - a.properties.markerArea);
}

function allFeatureCollection() {
  return {
    type: 'FeatureCollection',
    features: sortFeaturesLargestFirst(paEntries.filter((entry) => entry.coordinateLatitude != null).map(entryToFeature)),
  };
}

function filteredFeatureCollection() {
  return {
    type: 'FeatureCollection',
    features: sortFeaturesLargestFirst(filteredEntries.filter((entry) => entry.coordinateLatitude != null).map(entryToFeature)),
  };
}

let fitBoundsTimer = null;

// Keeps the map markers in sync with the accordion's active filters, closing
// any selection the filter drops and flying to fit the remaining markers.
// The fit is debounced so typing in the search box doesn't fly the map on
// every keystroke.
function updateMapFilter() {
  if (!map || !map.getSource('protected-areas')) return;
  const collection = filteredFeatureCollection();
  map.getSource('protected-areas').setData(collection);

  if (selectedWikidataId && !collection.features.some((f) => f.properties.wikidataId === selectedWikidataId)) {
    clearSelection();
  }

  clearTimeout(fitBoundsTimer);
  if (!collection.features.length) return;
  fitBoundsTimer = setTimeout(() => {
    const bounds = new maplibregl.LngLatBounds();
    for (const f of collection.features) bounds.extend(f.geometry.coordinates);
    map.fitBounds(bounds, { padding: 48, maxZoom: 10, duration: 500 });
    mapViewState = null;
    mapViewPa = null;
  }, 250);
}

// Alphabetical by state/type/PA name so groups render in a stable, scannable
// order; within a PA, Final rows sort ahead of Draft rows (most recent first).
// Notification records carry `state` as a single string; synthetic
// no-notification rows carry it as an array -- normalize to a
// sortable/searchable string either way.
function stateAsString(state) {
  return Array.isArray(state) ? state.join(', ') : (state || '');
}

// ---------------------------------------------------------------------------
// State accordion: groups filteredEntries by state -> PA type, each type's
// PAs sorted by descending area, and renders it as an expandable list of PA
// cards. Each state's body HTML is only (re)built while that state is open,
// so filtering doesn't have to materialize ~800 cards' worth of DOM on every
// keystroke.

const UNSPECIFIED_STATE_LABEL = 'Unspecified state';

function statusCounts(entries) {
  let final = 0, draft = 0, none = 0;
  for (const e of entries) {
    if (e.eszStatus === 'final') final += 1;
    else if (e.eszStatus === 'draft') draft += 1;
    else none += 1;
  }
  return { final, draft, none, total: entries.length };
}

// Groups by protectedAreaType, sorted with a fixed type order (see
// PA_TYPE_ORDER below) and "Unspecified type" last.
function groupByType(entries) {
  const types = new Map();
  for (const entry of entries) {
    const type = entry.protectedAreaType || 'Unspecified type';
    const list = types.get(type) || [];
    list.push(entry);
    types.set(type, list);
  }
  return types;
}

// Display order for type groups within a state -- reserve/park types before
// sanctuaries, rather than alphabetical (which would put Bird before Tiger).
const PA_TYPE_ORDER = ['Tiger Reserve', 'National Park', 'Bird Sanctuary', 'Wildlife Sanctuary'];

function sortTypeNames(typeMap) {
  return [...typeMap.keys()].sort((a, b) => {
    if (a === 'Unspecified type') return b === 'Unspecified type' ? 0 : 1;
    if (b === 'Unspecified type') return -1;
    const ai = PA_TYPE_ORDER.indexOf(a);
    const bi = PA_TYPE_ORDER.indexOf(b);
    if (ai === -1 && bi === -1) return a.localeCompare(b);
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });
}

// Areas with an unknown size sort last, regardless of direction.
function sortEntriesByAreaDesc(entries) {
  return [...entries].sort((a, b) => {
    if (a.area == null && b.area == null) return (a.name || '').localeCompare(b.name || '');
    if (a.area == null) return 1;
    if (b.area == null) return -1;
    return b.area - a.area;
  });
}

// A PA spanning multiple states (a handful in the dataset) gets one card
// under each of its states, same as it always got one map marker regardless.
function buildStateGroups(entries) {
  const states = new Map();
  for (const entry of entries) {
    const stateList = entry.state.length ? entry.state : [UNSPECIFIED_STATE_LABEL];
    for (const state of stateList) {
      const list = states.get(state) || [];
      list.push(entry);
      states.set(state, list);
    }
  }
  return states;
}

function sortStateNames(states) {
  return [...states.keys()].sort((a, b) => {
    if (a === UNSPECIFIED_STATE_LABEL) return b === UNSPECIFIED_STATE_LABEL ? 0 : 1;
    if (b === UNSPECIFIED_STATE_LABEL) return -1;
    return a.localeCompare(b);
  });
}

// Sums each ESZ status's share of a group by PA area (km²) -- the group
// progress measure. A PA with no known area is weighed at the upper end of
// the "Small" size bucket (unknownAreaDefault), noted in the tooltip.
function unknownAreaDefault() {
  return getSizeThresholds()[1];
}

function areaStats(entries) {
  const area = { final: 0, draft: 0, none: 0 };
  const count = { final: 0, draft: 0, none: 0 };
  let unknownArea = 0;
  for (const e of entries) {
    const status = e.eszStatus === 'final' || e.eszStatus === 'draft' ? e.eszStatus : 'none';
    count[status] += 1;
    if (e.area > 0) area[status] += e.area;
    else {
      area[status] += unknownAreaDefault();
      unknownArea += 1;
    }
  }
  const totalArea = area.final + area.draft + area.none;
  return { area, count, totalArea, unknownArea, total: entries.length };
}

const STATUS_KEYS = ['final', 'draft', 'none'];
const STATUS_BAR_LABEL = { final: 'Final', draft: 'Draft', none: 'Not notified' };

function formatKm2(n) {
  return `${Math.round(n).toLocaleString()} km&sup2;`;
}

// A group's notification progress: one bar split by status, weighted by PA
// area. The per-status breakdown is in a tooltip (see initListTooltip) and
// visually-hidden text for screen readers.
function areaBarHtml(entries) {
  const s = areaStats(entries);
  const byArea = s.totalArea > 0;
  const value = (k) => (byArea ? s.area[k] : s.count[k]);
  const total = byArea ? s.totalArea : s.total;
  const pct = (k) => (total ? (value(k) / total) * 100 : 0);
  const rows = STATUS_KEYS.map((k) => `
    <span class="list-tip-row">
      <i class="dot dot-${k}" aria-hidden="true"></i>
      <span class="list-tip-label">${STATUS_BAR_LABEL[k]}</span>
      <span class="list-tip-value">${byArea ? formatKm2(s.area[k]) : `${s.count[k]} PAs`}</span>
      <span class="list-tip-pct">${Math.round(pct(k))}%</span>
    </span>`).join('');
  const heading = byArea
    ? `${formatKm2(s.totalArea)} of protected area`
    : `${s.total} PA${s.total === 1 ? '' : 's'}, by count (area unknown)`;
  const foot = byArea && s.unknownArea
    ? `<span class="list-tip-foot">${s.unknownArea} PA${s.unknownArea === 1 ? '' : 's'} with unknown area counted as ${formatKm2(unknownAreaDefault())} each (upper end of Small)</span>`
    : '';
  const tip = `<span class="list-tip-heading">${heading}</span>${rows}${foot}`;
  const srText = STATUS_KEYS.map((k) => `${STATUS_BAR_LABEL[k]} ${Math.round(pct(k))}%`).join(', ');
  return `
    <span class="area-bar-wrap">
      <span class="area-bar" data-tip="${escapeHtml(tip)}">
        ${STATUS_KEYS.map((k) => `<i class="area-bar-seg area-bar-${k}" style="width:${pct(k)}%"></i>`).join('')}
        <span class="visually-hidden">${byArea ? 'By area' : 'By count'}: ${srText}</span>
      </span>
      <span class="area-bar-pct">${Math.round(pct('final'))}%</span>
    </span>`;
}

// ---------------------------------------------------------------------------
// Grouping of the Finder list: by state (default), size or type -- one
// level only, each open group listing its PAs directly.

let groupBy = 'state';
const GROUP_BY_KEY = 'esz-dashboard-group-by';

// Size bucket thresholds (km²): the quartiles of known PA areas, rounded to
// a readable figure -- multiples of 50 above 50 km², of 10 above 10, of 5
// below that. Computed once over every PA so the buckets don't shift as
// filters change.
let sizeThresholds = null;
function getSizeThresholds() {
  if (sizeThresholds) return sizeThresholds;
  const areas = paEntries.map((e) => e.area).filter((a) => a > 0).sort((a, b) => a - b);
  if (!areas.length) return (sizeThresholds = [500, 100, 5]);
  const q = (p) => areas[Math.min(areas.length - 1, Math.floor(p * areas.length))];
  const nice = (v) => {
    if (v >= 50) return Math.max(50, Math.round(v / 50) * 50);
    if (v >= 10) return Math.round(v / 10) * 10;
    return Math.max(1, Math.round(v / 5) * 5) || 1;
  };
  const t = [nice(q(0.75)), nice(q(0.5)), nice(q(0.25))];
  // Keep them strictly decreasing even when quartiles round to the same figure.
  if (t[1] >= t[0]) t[1] = Math.max(1, t[0] / 2);
  if (t[2] >= t[1]) t[2] = Math.max(1, t[1] / 2);
  return (sizeThresholds = t);
}

const SIZE_GROUPS = ['large', 'medium', 'small', 'very-small', 'unknown'];

function sizeGroupKey(entry) {
  if (!(entry.area > 0)) return 'unknown';
  const [large, medium, small] = getSizeThresholds();
  if (entry.area >= large) return 'large';
  if (entry.area >= medium) return 'medium';
  if (entry.area >= small) return 'small';
  return 'very-small';
}

function sizeGroupLabel(key) {
  const [large, medium, small] = getSizeThresholds();
  const n = (v) => v.toLocaleString();
  return {
    large: ['Large', `${n(large)}+ km²`],
    medium: ['Medium', `${n(medium)}–${n(large)} km²`],
    small: ['Small', `${n(small)}–${n(medium)} km²`],
    'very-small': ['Very small', `under ${n(small)} km²`],
    unknown: ['Unknown size', 'no area data'],
  }[key];
}

// The top-level groups for the current groupBy, in display order:
// [{ key, name, note, entries, stateName?, type? }].
// "Group by status": the PA's ESZ notification status.
const STATUS_GROUPS = ['final', 'draft', 'none'];
const STATUS_GROUP_LABEL = { final: 'Final ESZ notified', draft: 'Draft ESZ notified', none: 'Not notified' };
const statusGroupKey = (entry) => (entry.eszStatus === 'final' || entry.eszStatus === 'draft' ? entry.eszStatus : 'none');

function buildListGroups(entries) {
  if (groupBy === 'size') {
    const buckets = new Map(SIZE_GROUPS.map((k) => [k, []]));
    for (const entry of entries) buckets.get(sizeGroupKey(entry)).push(entry);
    return SIZE_GROUPS.filter((k) => buckets.get(k).length).map((k) => {
      const [name, note] = sizeGroupLabel(k);
      return { key: k, name, note, entries: buckets.get(k) };
    });
  }
  if (groupBy === 'status') {
    const buckets = new Map(STATUS_GROUPS.map((k) => [k, []]));
    for (const entry of entries) buckets.get(statusGroupKey(entry)).push(entry);
    return STATUS_GROUPS.filter((k) => buckets.get(k).length)
      .map((k) => ({ key: k, name: STATUS_GROUP_LABEL[k], status: k, entries: buckets.get(k) }));
  }
  if (groupBy === 'type') {
    const types = groupByType(entries);
    return sortTypeNames(types).map((t) => ({ key: t, name: t, type: t, entries: types.get(t) }));
  }
  const states = buildStateGroups(entries);
  return sortStateNames(states).map((st) => ({ key: st, name: st, stateName: st, entries: states.get(st) }));
}

// The top-level group key(s) a PA is listed under in the current grouping.
function groupKeysForEntry(entry) {
  if (groupBy === 'size') return [sizeGroupKey(entry)];
  if (groupBy === 'type') return [entry.protectedAreaType || 'Unspecified type'];
  if (groupBy === 'status') return [statusGroupKey(entry)];
  return entry.state.length ? entry.state : [UNSPECIFIED_STATE_LABEL];
}

function typeIconHtml(type, extraClass = '') {
  const meta = paTypeMeta(type);
  return `<span class="pa-type-icon pa-type--${meta.modifier}${extraClass ? ` ${extraClass}` : ''}" aria-hidden="true">${meta.icon}</span>`;
}

// Group names longer than this wrap onto two smaller lines.
const STATE_ROW_LONG_NAME = 22;

function groupHeaderHtml(group, isOpen) {
  const n = group.entries.length;
  return `
    <button type="button" class="state-row-header${group.name.length > STATE_ROW_LONG_NAME ? ' is-long' : ''}" data-group="${escapeHtml(group.key)}"${group.stateName ? ` data-state="${escapeHtml(group.stateName)}"` : ''} aria-expanded="${isOpen}">
      <span class="state-row-chevron" aria-hidden="true">&#9656;</span>
      ${group.type ? typeIconHtml(group.type) : ''}
      ${group.status ? `<i class="dot dot-${group.status}" aria-hidden="true"></i>` : ''}
      <span class="state-row-name">${escapeHtml(group.name)} <span class="state-row-count" title="${n} protected area${n === 1 ? '' : 's'}">(${n})</span>${group.note ? ` <span class="state-row-note">${escapeHtml(group.note)}</span>` : ''}</span>
      ${areaBarHtml(group.entries)}
    </button>`;
}

// Icon + subtle accent colour per protected-area type, so type groups within
// an expanded state read at a glance instead of as identical grey sections.
// "modifier" drives the .pa-type--<modifier> icon colour in CSS.
const PA_TYPE_META = {
  'Tiger Reserve': {
    modifier: 'tiger',
    icon: `<svg viewBox="0 0 24 24" fill="currentColor"><ellipse cx="12" cy="15.5" rx="5.2" ry="4.3"/><ellipse cx="5.6" cy="9.5" rx="1.9" ry="2.5" transform="rotate(-18 5.6 9.5)"/><ellipse cx="10.2" cy="6.2" rx="2" ry="2.7" transform="rotate(-6 10.2 6.2)"/><ellipse cx="14.8" cy="6.2" rx="2" ry="2.7" transform="rotate(6 14.8 6.2)"/><ellipse cx="18.4" cy="9.5" rx="1.9" ry="2.5" transform="rotate(18 18.4 9.5)"/></svg>`,
  },
  'National Park': {
    modifier: 'np',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 19l6.5-10 4 6 2-3L21 19H2z"/><circle cx="17" cy="6" r="2"/></svg>`,
  },
  'Bird Sanctuary': {
    modifier: 'bird-sanctuary',
    icon: `<svg viewBox="0 0 32 14" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M1 8C5 -2 12 -2 16 6 20 -2 27 -2 31 8"/></svg>`,
  },
  'Wildlife Sanctuary': {
    modifier: 'wildlife-sanctuary',
    icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20c0-9 5-15 15-16-1 10-7 15-16 16z"/><path d="M6 18c3-4 7-7 12-9"/></svg>`,
  },
};
const PA_TYPE_META_DEFAULT = {
  modifier: 'other',
  icon: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s7-6.5 7-11.5A7 7 0 0 0 5 9.5C5 14.5 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.4"/></svg>`,
};

function paTypeMeta(type) {
  return PA_TYPE_META[type] || PA_TYPE_META_DEFAULT;
}

// Card thumbnails are small (~40px) but there can be hundreds on screen at
// once, so requesting Commons' full-resolution originals for all of them
// gets the burst rate-limited (429) by Wikimedia. Commons' Special:FilePath
// endpoint can render a downscaled thumbnail itself via a `width` param --
// ask for that instead of the original.
function commonsThumbnailUrl(url, width) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!/(^|\.)wikimedia\.org$/.test(u.hostname) || !u.pathname.includes('Special:FilePath')) return url;
    u.searchParams.set('width', String(width));
    return u.toString();
  } catch {
    return url;
  }
}

// Clicking a wiki-sourced thumbnail should land on the Commons/Wikipedia file
// description page (which has attribution/license info), not the raw image
// file -- so translate Special:FilePath and upload.wikimedia.org URLs into
// their corresponding File: page.
function commonsFilePageUrl(url) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!/(^|\.)wikimedia\.org$/.test(u.hostname) && !/(^|\.)wikipedia\.org$/.test(u.hostname)) return url;
    const fpMatch = u.pathname.match(/Special:FilePath\/(.+)$/);
    if (fpMatch) return `https://commons.wikimedia.org/wiki/File:${decodeURIComponent(fpMatch[1])}`;
    const upMatch = u.pathname.match(/\/wikipedia\/([^/]+)\/(?:thumb\/)?[0-9a-f]\/[0-9a-f]{2}\/([^/]+?)(?:\/\d+px-[^/]+)?$/);
    if (upMatch) {
      const [, project, filename] = upMatch;
      const host = project === 'commons' ? 'commons.wikimedia.org' : `${project}.wikipedia.org`;
      return `https://${host}/wiki/File:${decodeURIComponent(filename)}`;
    }
    return url;
  } catch {
    return url;
  }
}

// Wikipedia's summary API instead returns already-thumbnailed upload.wikimedia.org
// URLs (.../thumb/x/xx/Name.ext/300px-Name.ext) rather than Special:FilePath links,
// so resizing means swapping the "NNNpx-" segment for our own width.
function wikimediaThumbUrl(url, width) {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!/(^|\.)wikimedia\.org$/.test(u.hostname)) return url;
    const m = u.pathname.match(/^(.*\/thumb\/.*\/)\d+px-([^/]+)$/);
    if (!m) return commonsThumbnailUrl(url, width);
    u.pathname = `${m[1]}${width}px-${m[2]}`;
    return u.toString();
  } catch {
    return url;
  }
}

function eszStatusLabel(status) {
  return status === 'final' ? 'Final' : status === 'draft' ? 'Draft' : 'Not notified';
}

// Names longer than this wrap onto two smaller lines instead of truncating.
const PA_CARD_LONG_NAME = 30;

function formatAreaNumber(n) {
  return n < 10 ? n.toFixed(1) : Math.round(n).toLocaleString();
}

// "A km²" or, with a mapped ESZ polygon, "A+B km²"; green when the area comes
// from OSM, with a tooltip comparing it to the other known values.
function areaHtml(entry, cls) {
  if (!(entry.area > 0)) return '';
  const esz = entry.osmEszAreaKm2 > 0 ? `+${formatAreaNumber(entry.osmEszAreaKm2)}` : '';
  return `<span class="${cls}${entry.areaSource === 'osm' ? ' is-osm-area' : ''}" title="${escapeHtml(areaTooltip(entry))}">${formatAreaNumber(entry.area)}${esz} km&sup2;</span>`;
}

// Plain-text help for the area: where it comes from, and how the other known
// values compare (Wikidata, Wikipedia; the gazette notifications give no
// structured area) with their difference from the shown one.
function areaTooltip(entry) {
  const lines = [];
  if (entry.areaSource === 'osm') lines.push(`Area from the OpenStreetMap boundary polygon (${formatAreaNumber(entry.osmAreaKm2)} km², largest linked feature).`);
  else lines.push('No OpenStreetMap boundary is linked, so the Wikidata area is shown.');
  if (entry.osmEszAreaKm2 > 0) lines.push(`+${formatAreaNumber(entry.osmEszAreaKm2)} km² is the area of the ESZ polygon(s) mapped in OpenStreetMap (as mapped; may overlap the PA).`);
  const others = [['Wikidata', entry.wikidataArea], ['Wikipedia', entry.wikipediaAreaKm2]].filter(([, v]) => v > 0);
  if (others.length) {
    lines.push('Other sources:');
    for (const [name, v] of others) {
      if (entry.areaSource !== 'osm' && name === 'Wikidata') continue;
      const diff = ((v - entry.area) / entry.area) * 100;
      const cmp = Math.abs(diff) < 5 ? 'matches' : `${diff > 0 ? '+' : ''}${Math.round(diff)}%`;
      lines.push(`  ${name}: ${formatAreaNumber(v)} km² (${cmp})`);
    }
    if (entry.wikidataArea > 0 && entry.wikipediaAreaKm2 > 0 && Math.abs(entry.wikidataArea - entry.wikipediaAreaKm2) / entry.wikipediaAreaKm2 >= 0.05) {
      lines.push('Wikidata and Wikipedia disagree with each other.');
    }
  }
  lines.push('Gazette notification areas are not yet captured.');
  return lines.join('\n');
}

// One compact line per PA: type icon, name, area, ESZ status badge.
function cardCompactInnerHtml(entry) {
  const type = entry.protectedAreaType || 'Unspecified type';
  const status = entry.eszStatus === 'final' || entry.eszStatus === 'draft' ? entry.eszStatus : 'none';
  const area = areaHtml(entry, 'pa-card-area');
  return `
    <span title="${escapeHtml(type)}">${typeIconHtml(type)}</span>
    <span class="pa-card-name${(entry.name || '').length > PA_CARD_LONG_NAME ? ' is-long' : ''}">${escapeHtml(entry.name || '')}</span>
    ${area || '<span class="pa-card-area"></span>'}
    <span class="status-badge status-badge--${status}">${status === 'none' ? 'None' : eszStatusLabel(status)}</span>`;
}

// A list row only -- clicking it opens the PA's detail in the separate
// detail pane between the list and the map (see openPaDetail).
function cardOuterHtml(entry) {
  return `
    <div class="pa-card" data-pa-key="${escapeHtml(entry.paKey)}" title="${escapeHtml(entry.name || '')}">
      <div class="pa-card-row" tabindex="0" role="button" aria-pressed="false" aria-controls="pa-detail-pane">${cardCompactInnerHtml(entry)}</div>
    </div>`;
}

const NOTIFICATION_TYPE_LABEL = {
  Final: 'Final ESZ Notification',
  Draft: 'Draft ESZ Notification',
  Amendment: 'Amendment To Final ESZ Notification',
};
const NOTIFICATION_DOT_CLASS = { Final: 'dot-final', Amendment: 'dot-final', Draft: 'dot-draft' };

const DOC_ICON = {
  pdf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3h7l4 4v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M14 3v4h4"/><path d="M9 13h6M9 16.5h6M9 9.5h2"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4.2" rx="1"/><path d="M4.5 8.2V19a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1V8.2"/><path d="M10 12.5h4"/></svg>',
  findMaps: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="13" height="16" rx="1.5"/><path d="M6 8.5h7M6 12h3"/><circle cx="15.5" cy="14.5" r="3.3"/><path d="m18 17 3 3"/></svg>',
  map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4.5 3.5 6.7v13L9 17.5l6 2.2 5.5-2.2v-13L15 6.7l-6-2.2z"/><path d="M9 4.5v13M15 6.7v13"/><circle cx="12" cy="11.5" r="1.6"/></svg>',
  coords: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="1.5"/><path d="M3 9h18M3 14.5h18M9 4v16"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5"/><path d="M4.5 19.5h15"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5 3 8.2l9 4.7 9-4.7-9-4.7z"/><path d="M3 12.2l9 4.7 9-4.7"/><path d="M3 16.2l9 4.7 9-4.7"/></svg>',
};

// Simplified marks for Wikidata (three data bars) and OpenStreetMap (pin in
// a circle) -- monoline, single-color renditions matching DOC_ICON's style
// rather than the full-color trademarked logos.
const WIKIDATA_LOGO = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="2" y="10" width="5" height="9"/><rect x="9.5" y="4" width="5" height="15"/><rect x="17" y="7" width="5" height="12"/></svg>';
const OSM_LOGO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9.3"/><path d="M12 6.7c-2.1 0-3.7 1.6-3.7 3.6 0 2.7 3.7 6.4 3.7 6.4s3.7-3.7 3.7-6.4c0-2-1.6-3.6-3.7-3.6z" fill="currentColor" stroke="none"/></svg>';

// Guessed Wikipedia URL for a PA with no confirmed enwikiUrl -- same
// space-to-underscore convention Wikipedia itself uses for page titles, so
// the link at least lands on the right page if one exists under this exact
// name, and otherwise on Wikipedia's own "create this page" prompt.
function guessedWikipediaUrl(name) {
  return `https://en.wikipedia.org/wiki/${encodeURIComponent((name || '').trim().replace(/\s+/g, '_'))}`;
}

// Protected area title linked to its Wikipedia page -- styled as a Wikipedia
// "redlink" (class pa-title-link-new) when we have no confirmed enwikiUrl,
// same as Wikipedia does for an article that doesn't exist yet -- plus small
// Wikidata/OSM logo links when this PA has a matching item/relation.
function paTitleLinksHtml(entry) {
  const name = escapeHtml(entry.name || '');
  const hasWikipedia = !!entry.enwikiUrl;
  const wikiHref = entry.enwikiUrl || guessedWikipediaUrl(entry.name);
  const titleLink = `<a class="pa-title-link${hasWikipedia ? '' : ' pa-title-link-new'}" href="${wikiHref}" target="_blank" rel="noopener">${name}</a>`;
  const badges = [];
  if (entry.wikidataUrl) {
    badges.push(`<a class="pa-title-logo pa-title-logo-wikidata" href="${entry.wikidataUrl}" target="_blank" rel="noopener" title="View on Wikidata" aria-label="View on Wikidata">${WIKIDATA_LOGO}</a>`);
  }
  const osmId = entryOsmFeatureId(entry);
  if (osmId) {
    badges.push(`<a class="pa-title-logo pa-title-logo-osm" href="https://www.openstreetmap.org/${osmId}" target="_blank" rel="noopener" title="View on OpenStreetMap" aria-label="View on OpenStreetMap">${OSM_LOGO}</a>`);
  }
  return `<span class="pa-title-with-logos">${titleLink}${badges.length ? `<span class="pa-title-logos">${badges.join('')}</span>` : ''}</span>`;
}

function notificationTypeLabel(status) {
  return NOTIFICATION_TYPE_LABEL[status] || status || 'Not notified';
}

function formatNotificationDate(dateStr) {
  if (!dateStr) return '–';
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

// Each doc "descriptor" is { href, label, disabled } -- href is null when
// there's genuinely nothing to link to (rendered as a non-interactive,
// muted icon); disabled marks a link that works but is a fallback/search
// rather than the real document (rendered muted, but still clickable).
function moefPdfDoc(n) {
  return { href: n.notificationPdfLink || null, label: 'MoEF PDF', disabled: !n.notificationPdfLink };
}

// Unlinked notifications get a search for every MoEF notice in the central
// gazette on the notification date, a short list to browse by hand. The old
// date+description:(S.O. digits) query mirrored a matcher pass that had
// already failed for exactly these rows, so it always came back empty. The
// description's "Ministry: Ministry of Environment, ..." field stands in for
// the S.O. number, which these scans' metadata usually lacks.
function archivePdfDoc(n) {
  if (n.notificationArchiveLink) return { href: n.notificationArchiveLink, label: 'Archive PDF', disabled: false };
  if (!n.notificationDate) return { href: null, label: 'Archive PDF', disabled: true };
  const query = new URLSearchParams({
    query: `collection:"gazetteofindia" AND identifier:in.gazette.central.* AND date:${n.notificationDate} AND description:Environment`,
  }).toString();
  return {
    href: `https://archive.org/search?${query}`,
    label: 'Search Archive PDF',
    disabled: true,
  };
}

function gazetteMapsPanelHtml(n, entry) {
  const archiveId = archiveIdFromLink(n.notificationArchiveLink);
  if (!archiveId) return '';
  return `<div class="gazette-maps" hidden data-archive-id="${escapeHtml(archiveId)}" data-pa-name="${escapeHtml(entry.name || '')}" data-map-pages="${(n.gazetteMapPages || []).join(',')}" data-bbox="${(entry.allmapsBbox || []).join(',')}" data-overlay="${escapeHtml(entry.georefOverlay || '')}"></div>`;
}

// archive.org's BookReader page image: displayable without CORS and without
// loading the IIIF manifest first, so a timeline thumbnail shows at once.
const archivePageThumb = (archiveId, page, width = 160) => `https://archive.org/download/${archiveId}/page/n${page - 1}_w${width}.jpg`;

// The gazette thumbnail on a timeline item. Until Allmaps reports a
// georeferenced page (see attachTimelineThumb), it shows the first likely map
// page (else page 1) and opens the row's "Find maps" panel.
// Gazette front pages all look alike and are unreadable at this size, so a
// gazette with no likely map page shows one generic front page instead of
// fetching its own.
const GENERIC_GAZETTE_THUMB = archivePageThumb('in.gazette.central.e.2019-11-07.213850', 1);

function timelineThumbHtml(n, archiveId) {
  const page = (n.gazetteMapPages || [])[0];
  const title = 'Find the boundary map in this gazette and georeference it in Allmaps';
  return `<button type="button" class="pa-tl-thumb gazette-maps-trigger" aria-expanded="false" title="${title}" aria-label="${title}">
      <img src="${escapeHtml(page ? archivePageThumb(archiveId, page) : GENERIC_GAZETTE_THUMB)}" alt="" loading="lazy" />
      <span class="pa-tl-thumb-label">Georeference</span>
    </button>`;
}

// Calendar time between two notifications as "1y 2m" (whole months; zero
// parts left out), or "less than a month".
function timeBetweenLabel(laterDate, earlierDate) {
  const parse = (d) => { const [y, m, day] = (d || '').split('-').map(Number); return y && m && day ? { y, m: m - 1, d: day } : null; };
  const a = parse(laterDate);
  const b = parse(earlierDate);
  if (!a || !b) return null;
  // b moved forward by whole months, clamped to the month's last day.
  const addMonths = (n) => {
    const y = b.y + Math.floor((b.m + n) / 12);
    const m = (b.m + n) % 12;
    return Date.UTC(y, m, Math.min(b.d, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()));
  };
  const later = Date.UTC(a.y, a.m, a.d);
  if (later < Date.UTC(b.y, b.m, b.d)) return null;
  let months = (a.y - b.y) * 12 + (a.m - b.m);
  if (addMonths(months) > later) months -= 1;
  const parts = [];
  if (months >= 12) parts.push(`${Math.floor(months / 12)}y`);
  if (months % 12) parts.push(`${months % 12}m`);
  return parts.length ? parts.join(' ') : 'less than a month';
}

const ALERT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 4.2 2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17.4v.1"/></svg>';
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>';
const NOTIFICATION_SHORT_LABEL = { Final: 'Final', Draft: 'Draft', Amendment: 'Amendment' };

// Status icons beside a notification's date: the number of georeferenced
// maps in its gazette (filled in by syncTimelineSwitch once Allmaps answers)
// or, when no Gazette of India copy is linked, an alert that searches
// archive.org for MoEF notices of that date.
function timelineBadgesHtml(n, archiveId) {
  if (archiveId) return '<span class="pa-tl-badge pa-tl-badge--georef" hidden></span>';
  const search = archivePdfDoc(n);
  const title = `No Gazette of India copy found on archive.org${search.href ? ': search for MoEF notices of this date' : ''}`;
  const inner = `${ALERT_ICON}<span class="pa-tl-badge-text">No gazette copy</span>`;
  return search.href
    ? `<a class="pa-tl-badge pa-tl-badge--alert" href="${escapeHtml(search.href)}" target="_blank" rel="noopener" title="${title}" aria-label="${title}">${inner}</a>`
    : `<span class="pa-tl-badge pa-tl-badge--alert" title="${title}" aria-label="${title}">${inner}</span>`;
}

// One notification. The newest in each tab is "featured" (thumbnail,
// details and actions shown); older ones are a single compact line that
// expands to the same layout.
function timelineItemHtml(n, entry, older, featured) {
  const archiveId = archiveIdFromLink(n.notificationArchiveLink);
  const dotClass = NOTIFICATION_DOT_CLASS[n.notificationStatus] || 'dot-none';
  const actions = [];
  actions.push(n.notificationPdfLink
    ? `<a class="pa-tl-action" href="${escapeHtml(n.notificationPdfLink)}" target="_blank" rel="noopener" title="The notification PDF on the MoEF website">${DOC_ICON.pdf}Notification</a>`
    : `<span class="pa-tl-action is-disabled" title="No MoEF PDF on record for this notification">${DOC_ICON.pdf}Notification</span>`);
  if (archiveId) {
    actions.push(`<a class="pa-tl-action" href="${escapeHtml(n.notificationArchiveLink)}" target="_blank" rel="noopener" title="The Gazette of India scan on archive.org">${DOC_ICON.archive}Gazette</a>`);
    const mapCount = (n.gazetteMapPages || []).length;
    const label = mapCount ? `Find maps in this gazette (${mapCount} likely map page${mapCount === 1 ? '' : 's'})` : 'Find maps in this gazette';
    actions.push(`<button type="button" class="pa-tl-action gazette-maps-trigger" aria-expanded="false" title="${label}">${DOC_ICON.findMaps}Find maps</button>`);
    if (n.gazetteCoordinates) actions.push(coordTableButtonHtml(n));
  }
  const gapLabel = older ? timeBetweenLabel(n.notificationDate, older.notificationDate) : null;
  const gap = older?.notificationDate === n.notificationDate ? null : gapLabel;
  return `
    <li class="pa-notification-row pa-tl-item ${featured ? 'is-featured' : 'is-compact'}" data-date="${escapeHtml(n.notificationDate || '')}"${archiveId ? ` data-archive-id="${escapeHtml(archiveId)}" data-pa-name="${escapeHtml(entry.name || '')}" data-map-pages="${(n.gazetteMapPages || []).join(',')}"` : ''}>
      <div class="pa-tl-card">
        ${archiveId ? timelineThumbHtml(n, archiveId) : `<span class="pa-tl-thumb pa-tl-thumb--none" aria-hidden="true">${ALERT_ICON}</span>`}
        <div class="pa-tl-head">
          <i class="pa-tl-dot ${dotClass}" aria-hidden="true"></i>
          <span class="pa-tl-date"${gap ? ` title="${gap} after the previous notification"` : ''}>${escapeHtml(formatNotificationDate(n.notificationDate))}</span>
          <span class="pa-tl-type-short">${escapeHtml(NOTIFICATION_SHORT_LABEL[n.notificationStatus] || notificationTypeLabel(n.notificationStatus))}</span>
          ${timelineBadgesHtml(n, archiveId)}
          ${archiveId ? `<button type="button" class="pa-tl-switch" role="switch" aria-checked="false" disabled title="No georeferenced map in this gazette yet" aria-label="Show this notification's georeferenced maps on the map"><span class="pa-tl-switch-knob"></span></button>` : ''}
          ${featured ? '' : `<button type="button" class="pa-tl-expand" aria-expanded="false" aria-label="Show details">${CHEVRON_ICON}</button>`}
        </div>
        <div class="pa-tl-meta">
          <span class="pa-tl-type">${escapeHtml(notificationTypeLabel(n.notificationStatus))}</span>
          ${n.orderNumber ? `<span class="pa-tl-order">${escapeHtml(n.orderNumber)}</span>` : ''}
          ${gap ? `<span class="pa-tl-gap">${gap} after the previous one</span>` : ''}
        </div>
        <div class="pa-tl-actions">${actions.join('')}</div>
        ${gazetteMapsPanelHtml(n, entry)}
        ${archiveId && n.gazetteCoordinates ? `<div class="coord-table" hidden data-archive-id="${escapeHtml(archiveId)}" data-traced="${n.gazetteCoordinates.tracedZones ? 'true' : ''}" data-trace-rejected="${n.gazetteCoordinates.tracedLowConfidence ? 'true' : ''}"></div>` : ''}
      </div>
    </li>`;
}

function sortedNotifications(entry) {
  return [...entry.notifications].sort((a, b) => (b.notificationDate || '').localeCompare(a.notificationDate || ''));
}

// Final (final notifications and their amendments) and Draft tabs, each
// labelled with its status dot and the year of its latest notification.
// The Final tab opens first when there is one.
const TIMELINE_TABS = [
  { key: 'final', label: 'Final', dot: 'dot-final', match: (n) => n.notificationStatus !== 'Draft' },
  { key: 'draft', label: 'Draft', dot: 'dot-draft', match: (n) => n.notificationStatus === 'Draft' },
];

function notificationTimelineHtml(entry) {
  const sorted = sortedNotifications(entry);
  if (!sorted.length) return `<p class="pa-detail-empty">No ESZ notification on record yet.</p>`;
  const olderOf = (n) => sorted[sorted.indexOf(n) + 1];
  const tabs = TIMELINE_TABS.map((t) => ({ ...t, items: sorted.filter(t.match) })).filter((t) => t.items.length);
  const year = (n) => (n.notificationDate || '').slice(0, 4) || '–';
  const tabsHtml = tabs.map((t, i) => `<button type="button" class="pa-tl-tab" role="tab" data-tab="${t.key}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}" title="${t.items.length} ${t.label.toLowerCase()} notification${t.items.length === 1 ? '' : 's'}, latest in ${year(t.items[0])}">
      <i class="pa-tl-dot ${t.dot}" aria-hidden="true"></i><span class="pa-tl-tab-label">${t.label}</span><span class="pa-tl-tab-year">${year(t.items[0])}</span><span class="pa-tl-tab-count">(${t.items.length})</span>
    </button>`).join('');
  const panelsHtml = tabs.map((t, i) => {
    const [latest, ...rest] = t.items;
    return `<div class="pa-tl-panel" role="tabpanel" data-tab="${t.key}"${i === 0 ? '' : ' hidden'}>
        <ol class="pa-timeline">${timelineItemHtml(latest, entry, olderOf(latest), true)}</ol>
        ${rest.length ? `<p class="pa-tl-earlier">Earlier ${t.label.toLowerCase()} notifications</p>
        <ol class="pa-timeline pa-timeline--compact">${rest.map((n) => timelineItemHtml(n, entry, olderOf(n), false)).join('')}</ol>` : ''}
      </div>`;
  }).join('');
  return `<div class="pa-tl"><div class="pa-tl-tabs" role="tablist" aria-label="Notification status">${tabsHtml}</div>${panelsHtml}</div>`;
}

function selectTimelineTab(tl, key) {
  tl.querySelectorAll('.pa-tl-tab').forEach((t) => {
    const on = t.dataset.tab === key;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
  });
  tl.querySelectorAll('.pa-tl-panel').forEach((p) => { p.hidden = p.dataset.tab !== key; });
}

// Tab clicks, and expanding a compact row (its chevron, or a click on its
// header line outside links and buttons).
function handleTimelineTabsClick(e) {
  const tab = e.target.closest('.pa-tl-tab');
  if (tab) { tab.closest('.pa-detail-content').dataset.timelineTabTouched = 'true'; selectTimelineTab(tab.closest('.pa-tl'), tab.dataset.tab); return true; }
  const expand = e.target.closest('.pa-tl-expand')
    || (!e.target.closest('a, button') && e.target.closest('.pa-tl-item.is-compact:not(.is-expanded) .pa-tl-card, .pa-tl-item.is-compact .pa-tl-head'));
  if (!expand) return false;
  const item = expand.closest('.pa-tl-item');
  const open = !item.classList.contains('is-expanded');
  item.classList.toggle('is-expanded', open);
  const btn = item.querySelector('.pa-tl-expand');
  btn?.setAttribute('aria-expanded', String(open));
  btn?.setAttribute('aria-label', open ? 'Hide details' : 'Show details');
  return true;
}

function handleTimelineTabsKey(e) {
  const tab = e.target.closest?.('.pa-tl-tab');
  if (!tab || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
  const tabs = [...tab.parentElement.querySelectorAll('.pa-tl-tab')];
  const next = tabs[(tabs.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
  tab.closest('.pa-detail-content').dataset.timelineTabTouched = 'true';
  selectTimelineTab(tab.closest('.pa-tl'), next.dataset.tab);
  next.focus();
  e.preventDefault();
}

// ---------------------------------------------------------------------------
// Timeline rows as map layers. A row whose gazette has warpable maps in
// Allmaps can be switched on, which draws those maps (one WarpedMapLayer per
// gazette) above the OSM/Survey of India basemaps and the gazette mosaic, but
// under the OSM boundaries, so several notifications' maps can be compared
// with OSM. The newest such row is on by default until the user toggles one.
const TIMELINE_MAPS_OPACITY = 0.8;
const timelineMapLayers = new Map(); // archive id -> { layerId, layer, urls }

const warpableGeorefs = (state) => [...state.allmaps.values()].filter(isWarpable);

// Just above the gazette mosaic, under every vector overlay. getStyle() leaves
// custom layers (the mosaic is an Allmaps WarpedMapLayer) out of its list, so
// the mosaic can't be looked up there; the first layer added after it, the
// boundary corrections (see the load order in initMap), marks the spot.
function timelineMapsBeforeId() {
  return map.getLayer('ocean-fill') ? 'ocean-fill' : map.getStyle().layers.find((l) => l.id.startsWith('ibc-'))?.id;
}

function showTimelineMaps(archiveId, on) {
  let rec = timelineMapLayers.get(archiveId);
  if (!on) {
    if (rec && map?.getLayer(rec.layerId)) map.removeLayer(rec.layerId);
    timelineMapLayers.delete(archiveId);
    return;
  }
  const state = gazetteStates.get(archiveId);
  if (!map || !state || !map.getLayer(NOTIFICATION_MAPS_LAYER_ID)) return;
  if (!rec) {
    const layerId = `timeline-maps-${archiveId}`;
    const layer = new WarpedMapLayer({ layerId, opacity: TIMELINE_MAPS_OPACITY });
    map.addLayer(layer, timelineMapsBeforeId());
    rec = { layerId, layer, urls: new Set() };
    timelineMapLayers.set(archiveId, rec);
  }
  for (const georef of warpableGeorefs(state)) {
    if (rec.urls.has(georef.annotationUrl)) continue;
    rec.urls.add(georef.annotationUrl);
    rec.layer.addGeoreferenceAnnotationByUrl(georef.annotationUrl)
      .catch((err) => console.warn('Georeferenced map failed to load:', georef.annotationUrl, err));
  }
}

function clearTimelineMapLayers() {
  for (const archiveId of [...timelineMapLayers.keys()]) showTimelineMaps(archiveId, false);
  for (const archiveId of [...coordLayersShown]) showCoordLayers(archiveId, false);
}

function setTimelineItemOn(itemEl, on) {
  const sw = itemEl.querySelector('.pa-tl-switch');
  if (!sw) return;
  const value = on && itemEl.dataset.warpable === 'true';
  sw.setAttribute('aria-checked', String(value));
  itemEl.classList.toggle('is-on', value);
  showTimelineMaps(itemEl.dataset.archiveId, value);
}

// Enables a row's switch once its gazette has a warpable map, and adds maps
// found later to a row that's already on.
function syncTimelineSwitch(itemEl, state) {
  const count = warpableGeorefs(state).length;
  const sw = itemEl.querySelector('.pa-tl-switch');
  if (!sw || !count) return;
  const badge = itemEl.querySelector('.pa-tl-badge--georef');
  if (badge) {
    const title = `${count} georeferenced map${count === 1 ? '' : 's'} in this gazette`;
    badge.hidden = false;
    badge.title = title;
    badge.setAttribute('aria-label', title);
    badge.innerHTML = `${DOC_ICON.map}<span>${count}</span>`;
  }
  const wasWarpable = itemEl.dataset.warpable === 'true';
  itemEl.dataset.warpable = 'true';
  sw.disabled = false;
  sw.title = `Show ${count} georeferenced map${count === 1 ? '' : 's'} from this gazette on the map`;
  if (itemEl.classList.contains('is-on')) showTimelineMaps(itemEl.dataset.archiveId, true);
  if (!wasWarpable) applyDefaultTimelineToggle(itemEl.closest('.pa-detail-content'));
  syncGeorefFigure();
  syncStatusBarRectified();
}

// Switches on the latest notification (by date, across the Final and Draft
// tabs) that has a warpable georeferenced map, revealing its tab and row.
function applyDefaultTimelineToggle(contentEl) {
  if (!contentEl || contentEl.dataset.timelineTouched) return;
  const items = [...contentEl.querySelectorAll('.pa-tl-item')];
  const first = items
    .filter((it) => it.dataset.warpable === 'true')
    .sort((a, b) => (b.dataset.date || '').localeCompare(a.dataset.date || ''))[0];
  items.forEach((it) => { if (it.classList.contains('is-on') !== (it === first)) setTimelineItemOn(it, it === first); });
  if (!first) return;
  const panel = first.closest('.pa-tl-panel');
  if (panel?.hidden && !contentEl.dataset.timelineTabTouched) {
    const tl = panel.closest('.pa-tl');
    tl.querySelectorAll('.pa-tl-tab').forEach((t) => {
      const on = t.dataset.tab === panel.dataset.tab;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
    tl.querySelectorAll('.pa-tl-panel').forEach((p) => { p.hidden = p !== panel; });
  }
  if (first.classList.contains('is-compact') && !first.classList.contains('is-expanded')) {
    first.classList.add('is-expanded');
    first.querySelector('.pa-tl-expand')?.setAttribute('aria-expanded', 'true');
  }
}

// A click on a row (outside its links and buttons) or its switch toggles it.
function handleTimelineToggleClick(e) {
  const item = e.target.closest('.pa-tl-item');
  if (!item?.querySelector('.pa-tl-switch')) return false;
  const sw = e.target.closest('.pa-tl-switch');
  if (!sw && e.target.closest('a, button, .gazette-maps, .coord-table')) return false;
  if (!sw && item.classList.contains('is-compact') && !item.classList.contains('is-expanded')) return false;
  if (item.dataset.warpable !== 'true') return Boolean(sw);
  item.closest('.pa-detail-content').dataset.timelineTouched = 'true';
  setTimelineItemOn(item, !item.classList.contains('is-on'));
  return true;
}

// ---------------------------------------------------------------------------
// "Coordinates" on a timeline row: what digitize-gazette-maps.py extracted
// from the gazette (data/gazette-maps/<id>/) -- the coordinate tables
// (table-points.geojson: boundary vertices numbered as in the table, and
// village points) and the zones auto-traced from its map
// (boundaries.geojson). The panel lists them, draws them on the map (as a
// reference while georeferencing the gazette's map) and downloads them as
// one GeoJSON. Rows show the button disabled until a gazette is digitized.
const COORD_TABLE_COLORS = ['#db2777', '#ea580c', '#7c3aed', '#ca8a04', '#0891b2'];
const COORD_VILLAGE_COLOR = '#2563eb';
const COORD_ZONE_COLORS = { core: '#15803d', buffer: OSM_PA_BUFFER_COLOR, esz: '#d9731c' };
const COORD_ZONE_LABELS = { core: 'Core', buffer: 'Buffer', esz: 'Eco-sensitive zone' };
const coordDataCache = new Map(); // archive id -> Promise<{ tables, outlines, zones }>
const coordLayersShown = new Set(); // archive ids drawn on the map

function coordTableButtonHtml(n) {
  const c = n.gazetteCoordinates;
  if (!c) {
    return `<span class="pa-tl-action is-disabled" title="No coordinate table or traced map has been extracted from this gazette yet">${DOC_ICON.coords}Coordinates</span>`;
  }
  const parts = [];
  if (c.boundaryPoints) parts.push(`${c.boundaryPoints} boundary points`);
  if (c.villagePoints) parts.push(`${c.villagePoints} villages`);
  if (c.tracedZones) parts.push(`${c.tracedZones} zones traced from the map`);
  return `<button type="button" class="pa-tl-action coord-table-trigger" aria-expanded="false" title="Coordinate tables from this gazette: ${parts.join(', ')}">${DOC_ICON.coords}Coordinates</button>`;
}

// Tables as [{ key, annexure, title, kind, color, points: [Feature] }] in
// gazette order, with each point's colour in properties._color for the map.
// Traced zones are loaded only when build-full-join.js counted them (a trace
// the gazette's own table points disagree with is left out).
function loadCoordData(archiveId, withTrace) {
  if (!coordDataCache.has(archiveId)) {
    const get = (file) => fetch(`data/gazette-maps/${archiveId}/${file}`)
      .then((r) => (r.ok ? r.json() : { features: [] }), () => ({ features: [] }));
    const none = Promise.resolve({ features: [] });
    coordDataCache.set(archiveId, Promise.all([get('table-points.geojson'), withTrace ? get('boundaries.geojson') : none]).then(([table, traced]) => {
      const tables = new Map();
      const outlines = [];
      let boundaryTables = 0;
      for (const f of table.features || []) {
        const p = f.properties || {};
        const key = `${p.annexure}|${p.table}`;
        if (f.geometry?.type !== 'Point') {
          if (p.kind === 'outline') outlines.push({ key, feature: f });
          continue;
        }
        if (!tables.has(key)) {
          const color = p.kind === 'villages' ? COORD_VILLAGE_COLOR : COORD_TABLE_COLORS[boundaryTables++ % COORD_TABLE_COLORS.length];
          tables.set(key, { key, annexure: p.annexure, title: p.table, kind: p.kind, color, points: [] });
        }
        const t = tables.get(key);
        t.points.push({ ...f, properties: { ...p, _color: t.color, _layer: 'point' } });
      }
      // _layer picks the map layer: a table outline that closes is saved as
      // a Polygon, but it's still drawn as a dashed line, not a traced zone.
      for (const o of outlines) o.feature = { ...o.feature, properties: { ...o.feature.properties, _color: tables.get(o.key)?.color || COORD_TABLE_COLORS[0], _layer: 'outline' } };
      const zones = (traced.features || []).map((f) => ({ ...f, properties: { ...f.properties, _color: COORD_ZONE_COLORS[f.properties?.zone] || '#64748b', _layer: 'zone' } }));
      markCoordOutliers([...tables.values()].flatMap((t) => t.points));
      return { tables: [...tables.values()], outlines: outlines.map((o) => o.feature), zones };
    }));
  }
  return coordDataCache.get(archiveId);
}

// Points far from the rest of the gazette's points are misreads (prose read
// as a table, a dropped digit): flagged _outlier, they stay in the table but
// are left off the map. "Far" is COORD_OUTLIER_FACTOR times the median
// distance from the median point, at least COORD_OUTLIER_MIN_DEG.
const COORD_OUTLIER_FACTOR = 5;
const COORD_OUTLIER_MIN_DEG = 0.1;
function markCoordOutliers(points) {
  if (points.length < 4) return;
  const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const cx = median(points.map((f) => f.geometry.coordinates[0]));
  const cy = median(points.map((f) => f.geometry.coordinates[1]));
  const dist = points.map((f) => Math.hypot(f.geometry.coordinates[0] - cx, f.geometry.coordinates[1] - cy));
  const limit = Math.max(COORD_OUTLIER_FACTOR * median(dist), COORD_OUTLIER_MIN_DEG);
  points.forEach((f, i) => { if (dist[i] > limit) f.properties._outlier = true; });
}

const fmtCoord = (v) => (typeof v === 'number' ? v.toFixed(5) : '');

function renderCoordTable(panel, data) {
  const { tables, zones } = data;
  const archiveId = panel.dataset.archiveId;
  const on = coordLayersShown.has(archiveId);
  const tableHtml = (t) => `
    <details class="coord-table-group"${t.kind === 'villages' ? '' : ' open'}>
      <summary><i class="coord-swatch" style="background:${t.color}"></i>Annexure ${escapeHtml(t.annexure || '?')}: ${escapeHtml(t.title || 'Coordinates')} <span class="coord-count">${t.points.length} ${t.kind === 'villages' ? 'villages' : 'points'}${(() => { const n = t.points.filter((f) => f.properties._outlier).length; return n ? `, ${n} misread` : ''; })()}</span></summary>
      <div class="coord-scroll"><table>
        <thead><tr><th>#</th><th>Name</th><th>Latitude</th><th>Longitude</th></tr></thead>
        <tbody>${t.points.map((f) => {
          const [lon, lat] = f.geometry.coordinates;
          if (f.properties._outlier) return `<tr class="is-outlier" title="Far from the other points: probably misread from the gazette, so it isn't drawn on the map"><td>`
            + `${escapeHtml(f.properties.seq ?? '')}</td><td>${escapeHtml(f.properties.name || '')}</td><td>${fmtCoord(lat)}</td><td>${fmtCoord(lon)}</td></tr>`;
          return `<tr data-lon="${lon}" data-lat="${lat}" title="Show on the map"><td>${escapeHtml(f.properties.seq ?? '')}</td><td>${escapeHtml(f.properties.name || '')}</td><td>${fmtCoord(lat)}</td><td>${fmtCoord(lon)}</td></tr>`;
        }).join('')}</tbody>
      </table></div>
    </details>`;
  const zonesHtml = zones.length ? `
    <details class="coord-table-group" open>
      <summary><i class="coord-swatch coord-swatch--zone"></i>Traced from the gazette map <span class="coord-count">${zones.length} zone${zones.length === 1 ? '' : 's'}</span></summary>
      <div class="coord-scroll"><table>
        <thead><tr><th>Zone</th><th>Area</th><th>Map page</th></tr></thead>
        <tbody>${zones.map((f) => `<tr data-zone="${escapeHtml(f.properties.zone || '')}" title="Show on the map"><td><i class="coord-swatch" style="background:${f.properties._color}"></i>${escapeHtml(COORD_ZONE_LABELS[f.properties.zone] || f.properties.zone || '?')}</td><td>${f.properties.area_km2 != null ? `${Number(f.properties.area_km2).toLocaleString()} km²` : ''}</td><td>${escapeHtml(f.properties.source_page ?? '')}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="coord-note">Auto-traced from the scanned map: check against the tables before relying on it.</p>
    </details>` : '';
  panel.innerHTML = `
    <div class="gazette-maps-status">
      <span>Extracted from the gazette text and map.</span>
      <span class="gazette-maps-actions">
        <button type="button" class="gazette-maps-btn" data-coord-action="map" aria-pressed="${on}">Show on map</button>
        <button type="button" class="gazette-maps-btn" data-coord-action="download">${DOC_ICON.download}GeoJSON</button>
      </span>
    </div>
    ${tables.map(tableHtml).join('')}${zonesHtml}
    ${panel.dataset.traceRejected ? '<p class="coord-note coord-note--alone">A boundary traced from this gazette\'s map is left out: the table points above don\'t sit on it, so the trace is likely wrong.</p>' : ''}`;
}

// The points (numbered by table sequence), the outline each boundary table
// traces in listed order, and the traced zones, on top of every other layer.
function showCoordLayers(archiveId, on, data) {
  const id = `coords-${archiveId}`;
  const layerIds = ['fill', 'line', 'outline', 'pts', 'labels'].map((s) => `${id}-${s}`);
  if (!on) {
    coordLayersShown.delete(archiveId);
    if (!map) return;
    layerIds.forEach((l) => { if (map.getLayer(l)) map.removeLayer(l); });
    if (map.getSource(id)) map.removeSource(id);
    return;
  }
  if (!map || !data) return;
  coordLayersShown.add(archiveId);
  if (map.getSource(id)) return;
  map.addSource(id, {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [...data.zones, ...coordOutlines(data), ...coordMapPoints(data)] },
  });
  const isZone = ['==', ['get', '_layer'], 'zone'];
  map.addLayer({ id: `${id}-fill`, type: 'fill', source: id, filter: isZone, paint: { 'fill-color': ['get', '_color'], 'fill-opacity': 0.18 } });
  map.addLayer({ id: `${id}-line`, type: 'line', source: id, filter: isZone, paint: { 'line-color': ['get', '_color'], 'line-width': 2 } });
  map.addLayer({ id: `${id}-outline`, type: 'line', source: id, filter: ['==', ['get', '_layer'], 'outline'], paint: { 'line-color': ['get', '_color'], 'line-width': 1.5, 'line-dasharray': [2, 1.5], 'line-opacity': 0.8 } });
  map.addLayer({
    id: `${id}-pts`, type: 'circle', source: id, filter: ['==', ['get', '_layer'], 'point'],
    paint: {
      'circle-color': ['get', '_color'],
      'circle-radius': ['case', ['==', ['get', 'kind'], 'villages'], 3, 5],
      'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5,
    },
  });
  map.addLayer({
    id: `${id}-labels`, type: 'symbol', source: id, filter: ['==', ['get', '_layer'], 'point'],
    layout: {
      // Boundary points by their table number (as printed on most gazette
      // maps), with the name once zoomed in; villages by name only.
      // (MapLibre allows one zoom step per expression, so the kinds branch
      // inside it.)
      'text-field': ['step', ['zoom'],
        ['case', ['==', ['get', 'kind'], 'villages'], '', ['to-string', ['get', 'seq']]],
        11, ['case', ['==', ['get', 'kind'], 'villages'], ['coalesce', ['get', 'name'], ''], ['to-string', ['get', 'seq']]],
        12, ['case', ['==', ['get', 'kind'], 'villages'], ['coalesce', ['get', 'name'], ''],
          ['concat', ['to-string', ['get', 'seq']], ' ', ['coalesce', ['get', 'name'], '']]]],
      'text-font': PA_LABEL_FONT,
      'text-size': 11,
      'text-anchor': 'left',
      'text-offset': [0.6, 0],
      'text-optional': true,
    },
    paint: { 'text-color': ['get', '_color'], 'text-halo-color': '#fff', 'text-halo-width': 1.4 },
  });
}

const coordMapPoints = (data) => data.tables.flatMap((t) => t.points).filter((f) => !f.properties._outlier);
// Each boundary table's outline, through its points in listed order minus
// the misread ones.
function coordOutlines(data) {
  return data.tables.filter((t) => t.kind === 'boundary').map((t) => {
    const coords = t.points.filter((f) => !f.properties._outlier).map((f) => f.geometry.coordinates);
    return coords.length > 1 && { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { _color: t.color, _layer: 'outline' } };
  }).filter(Boolean);
}

function coordBounds(features) {
  const b = new maplibregl.LngLatBounds();
  const add = (c) => (typeof c[0] === 'number' ? b.extend(c) : c.forEach(add));
  features.forEach((f) => add(f.geometry.coordinates));
  return b;
}

function setCoordLayersOn(panel, on) {
  const archiveId = panel.dataset.archiveId;
  return loadCoordData(archiveId, panel.dataset.traced === 'true').then((data) => {
    showCoordLayers(archiveId, on, data);
    panel.querySelector('[data-coord-action="map"]')?.setAttribute('aria-pressed', String(on));
    return data;
  });
}

function downloadCoordGeojson(archiveId, data) {
  const strip = (f, extractedFrom) => {
    const { _color, _layer, _outlier, ...props } = f.properties;
    return { type: 'Feature', geometry: f.geometry, properties: { gazette: archiveId, ...props, extracted_from: extractedFrom, ...(_outlier ? { likely_misread: true } : {}) } };
  };
  const fc = {
    type: 'FeatureCollection',
    features: [
      ...data.tables.flatMap((t) => t.points).map((f) => strip(f, 'gazette coordinate table')),
      ...data.outlines.map((f) => strip(f, 'gazette coordinate table')),
      ...data.zones.map((f) => strip(f, 'traced from gazette map')),
    ],
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(fc, null, 1)], { type: 'application/geo+json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: `${archiveId}-coordinates.geojson` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Delegated: the row's "Coordinates" button, the panel's buttons, and a
// click on a table row (flies there, drawing the layers if they're off).
function handleCoordTableClick(e) {
  const trigger = e.target.closest('.coord-table-trigger');
  if (trigger) {
    const panel = trigger.closest('.pa-tl-card').querySelector('.coord-table');
    const open = trigger.getAttribute('aria-expanded') !== 'true';
    trigger.setAttribute('aria-expanded', String(open));
    panel.hidden = !open;
    if (open && !panel.dataset.attached) {
      panel.dataset.attached = 'true';
      panel.innerHTML = '<div class="gazette-maps-status">Loading coordinates…</div>';
      loadCoordData(panel.dataset.archiveId, panel.dataset.traced === 'true').then((data) => {
        renderCoordTable(panel, data);
        requestAnimationFrame(() => panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
      });
    } else if (open) {
      requestAnimationFrame(() => panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    }
    return true;
  }
  const panel = e.target.closest('.coord-table');
  if (!panel) return false;
  const archiveId = panel.dataset.archiveId;
  const btn = e.target.closest('[data-coord-action]');
  if (btn?.dataset.coordAction === 'map') {
    const on = !coordLayersShown.has(archiveId);
    setCoordLayersOn(panel, on).then((data) => {
      if (!on || !map) return;
      const all = [...data.zones, ...coordMapPoints(data)];
      if (all.length) map.fitBounds(coordBounds(all), { padding: mapOverlayPadding(24), maxZoom: 13, duration: 600 });
    });
    return true;
  }
  if (btn?.dataset.coordAction === 'download') {
    loadCoordData(archiveId, panel.dataset.traced === 'true').then((data) => downloadCoordGeojson(archiveId, data));
    return true;
  }
  const row = e.target.closest('tr[data-lon], tr[data-zone]');
  if (row) {
    setCoordLayersOn(panel, true).then((data) => {
      if (!map) return;
      if (row.dataset.lon) {
        map.flyTo({ center: [Number(row.dataset.lon), Number(row.dataset.lat)], zoom: Math.max(map.getZoom(), 13), essential: true });
      } else {
        const zone = data.zones.filter((f) => f.properties.zone === row.dataset.zone);
        if (zone.length) map.fitBounds(coordBounds(zone), { padding: mapOverlayPadding(24), maxZoom: 13, duration: 600 });
      }
    });
    return true;
  }
  return true;
}

// The first page of the gazette with control points in Allmaps, preferring
// one with enough of them to warp.
function firstGeoreferencedPage(state) {
  const pages = state.pages.filter((p) => state.allmaps.has(p.serviceId));
  return pages.find((p) => isWarpable(state.allmaps.get(p.serviceId))) || pages[0] || null;
}

// Swaps a timeline item's "Georeference" thumbnail for the gazette's first
// georeferenced page, linking to the warped map in the Allmaps viewer (or the
// editor, below three control points), once Allmaps reports one.
function attachTimelineThumb(itemEl, view) {
  const candidates = (itemEl.dataset.mapPages || '').split(',').filter(Boolean).map(Number);
  const state = gazetteState(itemEl.dataset.archiveId, candidates);
  const update = () => {
    if (!itemEl.isConnected) { state.listeners.delete(update); return; }
    syncTimelineSwitch(itemEl, state);
    const page = firstGeoreferencedPage(state);
    if (!page || itemEl.dataset.georefPage === String(page.page)) return;
    itemEl.dataset.georefPage = String(page.page);
    const georef = state.allmaps.get(page.serviceId);
    const warpable = isWarpable(georef);
    const title = warpable
      ? `Page ${page.page}, georeferenced with ${georef.gcps} control points: view the map in Allmaps`
      : `Page ${page.page} has ${georef.gcps} control point${georef.gcps === 1 ? '' : 's'} (3 needed to warp): continue in the Allmaps editor`;
    const link = document.createElement('a');
    link.className = 'pa-tl-thumb is-georeferenced';
    link.href = warpable ? allmapsViewerUrl(georef) : allmapsEditorUrl(state.manifestUrl, page.serviceId, view);
    link.target = '_blank';
    link.rel = 'noopener';
    link.title = title;
    link.setAttribute('aria-label', title);
    link.innerHTML = `<img src="${escapeHtml(page.pageThumb)}" alt="" loading="lazy" /><span class="pa-tl-thumb-label">${MARKER_ICON}${warpable ? 'View map' : `${georef.gcps} GCP${georef.gcps === 1 ? '' : 's'}`}</span>`;
    itemEl.querySelector('.pa-tl-thumb')?.replaceWith(link);
  };
  state.listeners.add(update);
  loadGazettePages(state).then(() => { checkAllmapsImages(state); update(); });
}

// ---------------------------------------------------------------------------
// Gazette map thumbnails, opened from the "Find maps" action on a
// notification row. Nothing is fetched until that button is pressed.
//
// 1. Likely map pages come with the data: build:gazette-maps records, per
//    gazette, the pages holding a map-size image embedded in the PDF (from the
//    Servants of Knowledge manifest, which the browser can't read itself: it
//    sends no CORS header) and the pages already georeferenced in Allmaps.
//    These show immediately.
// 2. "Scan all pages" (automatic when nothing was recorded, e.g. older scanned
//    gazettes) loads every page thumbnail from the archive.org IIIF manifest,
//    draws it to a canvas and keeps pages with enough clearly coloured pixels:
//    text and tables are black and white, annexure maps are in colour. Pages
//    are scanned last-first, because the annexures sit at the end.
// Opening the panel also asks Allmaps which pages already have control
// points: every map saved against the gazette's manifest (api.allmaps.org,
// which unlike annotations.allmaps.org also lists maps with fewer than three
// GCPs), then, image by image, any likely map page not found there (maps can
// be saved against a bare image). A page with control points counts as a map
// page, and shows a marker with its GCP count linking to Allmaps, plus an OSM
// menu to trace it in iD or JOSM over the warped map or the Survey of India
// basemap. The rest get "Add Georeferencing". Clicking a thumbnail opens that
// page in the Allmaps editor over the Survey of India basemap. "Show all"
// lists every page, with non-map pages greyed.
//
// Thumbnails come from archive.org's IIIF Image API (about 1 s each, with a
// CORS header so they can be measured). About one URL in four hangs and
// returns a 504 after a minute, and always the same URLs, while a different
// URL for the same page (v2 instead of v3, or a 1px different size) usually
// works. So a page that doesn't load within THUMB_TIMEOUT_MS is retried with
// the next URL variant. Allmaps links and annotation lookups use the v3 image
// id from the manifest, which is what Allmaps keys them by. A page whose
// variants all fail is reported as "couldn't be checked" and shown with
// archive.org's BookReader page image (displayable but, lacking CORS, not
// measurable).
const ALLMAPS_BG_URL = 'https://indianopenmaps.fly.dev/soi/osm/{z}/{x}/{y}.webp';
const GAZETTE_THUMB_SIZE = 160;
// Tuned on 2015-2024 gazettes: text pages score at most 0.02% coloured pixels,
// the faintest georeferenced 2015 map about 0.6%, modern colour maps 3-40%.
const COLOUR_CHROMA_MIN = 40; // max(r,g,b) - min(r,g,b) for a pixel to count as coloured
const COLOUR_FRACTION_MIN = 0.002; // share of coloured pixels for a page to count as a map
const THUMB_TIMEOUT_MS = 8000;
const THUMB_CONCURRENCY = 6;
const COLOUR_CACHE_KEY = 'gazettePageColour:v2';

const gazetteStates = new Map(); // archive id -> state, shared by every row showing that gazette
let colourCache = {};
try { colourCache = JSON.parse(localStorage.getItem(COLOUR_CACHE_KEY) || '{}'); } catch { colourCache = {}; }
function saveColourCache() {
  try { localStorage.setItem(COLOUR_CACHE_KEY, JSON.stringify(colourCache)); } catch { /* storage unavailable */ }
}

function archiveIdFromLink(link) {
  return link?.match(/archive\.org\/details\/([^/?#]+)/)?.[1] || null;
}

async function allmapsId(uri) {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(uri));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

// Where the Allmaps editor opens its georeference map: the PA's OSM
// boundary (padded), else its Wikidata "located in" districts, else its
// state (entry.allmapsBbox, from build-full-join.js), else all of India.
// When the PA has a reference overlay (build-georef-overlays.py: its OSM
// boundary and the gazette's coordinate-table points, as a georeferenced
// image), the editor shows it as a background georeference annotation.
const INDIA_BBOX = [68.1, 6.5, 97.4, 37.1];
const allmapsBboxParam = (bbox) => (bbox || INDIA_BBOX).join(',');

function allmapsEditorUrl(manifestUrl, imageServiceId, view) {
  const params = new URLSearchParams({
    url: manifestUrl, 'bg-preset': 'osm', 'bg-url': ALLMAPS_BG_URL, image: imageServiceId, bbox: allmapsBboxParam(view?.bbox),
  });
  if (view?.overlay) params.set('bg-annotation-url', new URL(view.overlay, document.baseURI).href);
  return `https://editor.allmaps.org/georeference?${params}`;
}

// The same for an editor link built at enrich time (data/enrichment-cache.csv).
function withAllmapsBbox(url, bbox) {
  if (!url) return url;
  const u = new URL(url);
  u.searchParams.set('bbox', allmapsBboxParam(bbox));
  return u.href;
}

// Throttles measurable thumbnail loads across every open panel. The most
// recently started scan is served first (a higher batch number wins), in the
// order its pages were queued.
const thumbQueue = [];
let thumbsInFlight = 0;
let thumbBatch = 0;
function queueThumb(task, batch) {
  return new Promise((resolve) => {
    thumbQueue.push({ task, resolve, batch });
    pumpThumbQueue();
  });
}
function pumpThumbQueue() {
  while (thumbsInFlight < THUMB_CONCURRENCY && thumbQueue.length) {
    let next = 0;
    for (let i = 1; i < thumbQueue.length; i += 1) if (thumbQueue[i].batch > thumbQueue[next].batch) next = i;
    const { task, resolve } = thumbQueue.splice(next, 1)[0];
    thumbsInFlight += 1;
    task().then(resolve, () => resolve(null)).finally(() => { thumbsInFlight -= 1; pumpThumbQueue(); });
  }
}

// Measured at the thumbnail's own size: shrinking it further averages thin
// coloured boundary lines away.
function measureColour(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => { img.src = ''; reject(new Error('timeout')); }, THUMB_TIMEOUT_MS);
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      clearTimeout(timer);
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      const { data } = ctx.getImageData(0, 0, w, h);
      let coloured = 0;
      for (let i = 0; i < data.length; i += 4) {
        const max = Math.max(data[i], data[i + 1], data[i + 2]);
        const min = Math.min(data[i], data[i + 1], data[i + 2]);
        if (max - min > COLOUR_CHROMA_MIN) coloured += 1;
      }
      resolve(coloured / (w * h));
    };
    img.onerror = () => { clearTimeout(timer); reject(new Error(`thumbnail failed: ${url}`)); };
    img.src = url;
  });
}

function thumbVariants(serviceId) {
  const v2 = serviceId.replace('/image/iiif/3/', '/image/iiif/2/');
  const v3 = serviceId.replace('/image/iiif/2/', '/image/iiif/3/');
  const n = GAZETTE_THUMB_SIZE;
  return [`${v2}/full/!${n},${n}/0/default.jpg`, `${v3}/full/!${n},${n}/0/default.jpg`, `${v2}/full/!${n + 1},${n + 1}/0/default.jpg`];
}

function gazetteState(archiveId, candidatePages) {
  if (!gazetteStates.has(archiveId)) {
    gazetteStates.set(archiveId, {
      archiveId,
      manifestUrl: `https://iiif.archive.org/iiif/${archiveId}/manifest.json`,
      candidates: new Set(candidatePages),
      pages: [],
      allmaps: new Map(), // image service id -> {mapId, gcps, bbox} from Allmaps
      allmapsChecked: new Set(), // image service ids already looked up one by one
      loading: null, // promise for manifest + annotations
      error: null,
      scan: 'idle', // 'idle' | 'running' | 'done'
      scanned: 0,
      listeners: new Set(),
    });
  }
  return gazetteStates.get(archiveId);
}

function notifyGazette(state) { state.listeners.forEach((fn) => fn()); }

function loadGazettePages(state) {
  state.loading ??= (async () => {
    try {
      const [manifest, maps] = await Promise.all([
        fetch(state.manifestUrl).then((r) => { if (!r.ok) throw new Error(`manifest HTTP ${r.status}`); return r.json(); }),
        allmapsId(state.manifestUrl).then((id) => fetchAllmapsMaps(`https://api.allmaps.org/manifests/${id}/maps`)),
      ]);
      maps.forEach((m) => addAllmapsMap(state, m));
      state.pages = (manifest.items || []).map((canvas, index) => {
        const body = canvas.items?.[0]?.items?.[0]?.body;
        const service = [].concat(body?.service || [])[0];
        const serviceId = service?.id || service?.['@id'];
        return serviceId ? {
          index,
          page: index + 1, // archive.org leaf 0 is page 1
          serviceId,
          thumbVariants: thumbVariants(serviceId),
          iiifThumb: thumbVariants(serviceId)[0], // replaced by whichever variant loaded
          pageThumb: `https://archive.org/download/${state.archiveId}/page/n${index}_w${GAZETTE_THUMB_SIZE}.jpg`,
          colour: colourCache[serviceId],
          failed: false,
        } : null;
      }).filter(Boolean);
    } catch (err) {
      state.error = err.message;
    }
    notifyGazette(state);
  })();
  return state.loading;
}

// Georeferenced maps from the Allmaps API ([] for a 404 or a network error).
function fetchAllmapsMaps(url) {
  return fetch(url).then((r) => (r.ok ? r.json() : [])).then((d) => (Array.isArray(d) ? d : [])).catch(() => []);
}

// Keeps the map with the most control points when an image has several.
function addAllmapsMap(state, m) {
  const imageId = m.resource?.id;
  const gcps = (m.gcps || []).filter((g) => Array.isArray(g.geo));
  if (!imageId || !gcps.length) return;
  if ((state.allmaps.get(imageId)?.gcps || 0) >= gcps.length) return;
  const lons = gcps.map((g) => g.geo[0]);
  const lats = gcps.map((g) => g.geo[1]);
  state.allmaps.set(imageId, {
    mapId: m.id.split('/').pop(),
    annotationUrl: m.id,
    gcps: gcps.length,
    bbox: [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)],
  });
}

// Looks up, one image at a time, likely map pages that the manifest lookup
// didn't return.
function checkAllmapsImages(state) {
  for (const p of state.pages) {
    if (state.allmaps.has(p.serviceId) || state.allmapsChecked.has(p.serviceId) || !isMapPage(state, p)) continue;
    state.allmapsChecked.add(p.serviceId);
    allmapsId(p.serviceId)
      .then((id) => fetchAllmapsMaps(`https://api.allmaps.org/images/${id}/maps`))
      .then((maps) => {
        const before = state.allmaps.size;
        maps.forEach((m) => addAllmapsMap(state, m));
        if (state.allmaps.size !== before) notifyGazette(state);
      });
  }
}

async function scanGazette(state) {
  if (state.scan !== 'idle') return;
  state.scan = 'running';
  notifyGazette(state);
  await loadGazettePages(state);
  const batch = ++thumbBatch;
  let sinceSave = 0;
  state.scanned = 0;
  await Promise.all([...state.pages].reverse().map((p) => {
    if (p.colour != null) { state.scanned += 1; return null; }
    return queueThumb(async () => {
      for (const url of p.thumbVariants) {
        try {
          p.colour = await measureColour(url);
          p.iiifThumb = url;
          p.failed = false;
          break;
        } catch {
          p.failed = true; // not cached, so a later scan tries again
        }
      }
      if (p.failed) return;
      colourCache[p.serviceId] = Math.round(p.colour * 100000) / 100000;
      if (++sinceSave >= 10) { sinceSave = 0; saveColourCache(); }
    }, batch).then(() => { state.scanned += 1; checkAllmapsImages(state); notifyGazette(state); });
  }));
  saveColourCache();
  state.scan = 'done';
  notifyGazette(state);
}

const isMapPage = (state, p) => state.allmaps.has(p.serviceId)
  || state.candidates.has(p.page)
  || (p.colour != null && p.colour >= COLOUR_FRACTION_MIN);

const MARKER_ICON = '<svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7Zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5Z"/></svg>';
// A simplified OpenStreetMap mark: a magnifier over a map sheet.

// Allmaps can warp (and so view or tile) a map only from three control points.
const isWarpable = (georef) => georef.gcps >= 3;
const allmapsViewerUrl = (georef) => `https://viewer.allmaps.org/?url=${encodeURIComponent(georef.annotationUrl)}`;

function gazetteThumbHtml(state, p, ignored, view) {
  const georef = state.allmaps.get(p.serviceId);
  const editorUrl = allmapsEditorUrl(state.manifestUrl, p.serviceId, view);
  let badge;
  if (georef) {
    const gcpLabel = `${georef.gcps} control point${georef.gcps === 1 ? '' : 's'}`;
    const markerTitle = isWarpable(georef) ? `${gcpLabel}: view the georeferenced map in Allmaps` : `${gcpLabel} (3 needed to warp): continue in the Allmaps editor`;
    badge = `<span class="gazette-thumb-badge is-done">
        <a class="gazette-thumb-gcps" href="${escapeHtml(isWarpable(georef) ? allmapsViewerUrl(georef) : editorUrl)}" target="_blank" rel="noopener" title="${escapeHtml(markerTitle)}" aria-label="${escapeHtml(markerTitle)}">${MARKER_ICON}${georef.gcps}</a>
      </span>`;
  } else {
    badge = '<span class="gazette-thumb-badge">Add Georeferencing</span>';
  }
  let title = `Page ${p.page}: ${georef ? 'open in the Allmaps editor' : 'add georeferencing in the Allmaps editor'}`;
  if (p.failed) title += " (couldn't check this page for colour)";
  // Same URL and crossorigin mode as the measuring load, so a measured page
  // comes straight from the browser cache.
  const img = p.failed
    ? `<img src="${escapeHtml(p.pageThumb)}" alt="Gazette page ${p.page}" loading="lazy" />`
    : `<img src="${escapeHtml(p.iiifThumb)}" alt="Gazette page ${p.page}" loading="lazy" crossorigin="anonymous" />`;
  // The badge holds links of its own, so it sits beside the thumbnail link
  // rather than inside it.
  return `<div class="gazette-thumb${ignored ? ' is-ignored' : ''}${p.failed ? ' is-unchecked' : ''}">
      <a class="gazette-thumb-link" href="${escapeHtml(editorUrl)}" target="_blank" rel="noopener" title="${escapeHtml(title)}">
        ${img}
        <span class="gazette-thumb-page">p. ${p.page}</span>
      </a>
      ${badge}
    </div>`;
}

function renderGazetteMaps(el, state) {
  const showAll = el.dataset.showAll === 'true';
  const view = {
    bbox: el.dataset.bbox ? el.dataset.bbox.split(',').map(Number) : null,
    overlay: el.dataset.overlay || null,
  };
  const maps = state.pages.filter((p) => isMapPage(state, p));
  const failed = state.pages.filter((p) => p.failed && !isMapPage(state, p));
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  let status;
  if (state.error) status = `Couldn't load the gazette scan (${escapeHtml(state.error)}).`;
  else if (!state.pages.length) status = 'Loading gazette pages&hellip;';
  else if (state.scan === 'running') status = `Scanning pages for colour maps&hellip; ${state.scanned} of ${state.pages.length}, ${maps.length} found`;
  else if (state.scan === 'done') {
    status = maps.length ? `${plural(maps.length, 'map page')} in this gazette` : 'No colour map pages found in this gazette';
    if (failed.length) status += ` &middot; ${plural(failed.length, 'page')} couldn't be checked`;
  } else {
    status = maps.length
      ? `${plural(maps.length, 'likely map page')}, from images in the gazette PDF and Allmaps`
      : 'No map pages recorded for this gazette';
  }
  if (state.allmaps.size && !state.error) status += ` &middot; ${plural(state.allmaps.size, 'page')} with control points in Allmaps`;
  const buttons = [];
  if (state.pages.length && state.scan === 'idle') {
    buttons.push('<button type="button" class="gazette-maps-btn" data-gazette-action="scan" title="Check every page for colour maps (slow: about a second a page)">Scan all pages</button>');
  }
  if (state.pages.length) {
    const finder = el.dataset.finder === 'true';
    const more = Math.max(0, state.pages.length - maps.length);
    buttons.push(`<button type="button" class="gazette-maps-btn" data-gazette-action="show-all" aria-pressed="${showAll}">${showAll ? (finder ? 'Show fewer' : 'Show maps only') : (finder ? `Show more (${more} page${more === 1 ? '' : 's'})` : `Show all (${state.pages.length})`)}</button>`);
  }
  const shown = showAll ? state.pages : maps;
  const scrollLeft = el.querySelector('.gazette-thumbs')?.scrollLeft || 0;
  el.innerHTML = `
    <div class="gazette-maps-status"><span>${status}</span><span class="gazette-maps-actions">${buttons.join('')}</span></div>
    ${shown.length ? `<div class="gazette-thumbs">${shown.map((p) => gazetteThumbHtml(state, p, showAll && !isMapPage(state, p), view)).join('')}</div>` : ''}`;
  const strip = el.querySelector('.gazette-thumbs');
  if (strip) strip.scrollLeft = scrollLeft;
}

// Wires a .gazette-maps panel to its gazette's shared state; re-renders as
// pages load and scanning progresses, until the panel leaves the DOM.
function attachGazettePanel(el) {
  const candidates = (el.dataset.mapPages || '').split(',').filter(Boolean).map(Number);
  const state = gazetteState(el.dataset.archiveId, candidates);
  let pending = false;
  const render = () => {
    if (!el.isConnected) { state.listeners.delete(render); return; }
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; if (el.isConnected) renderGazetteMaps(el, state); });
  };
  state.listeners.add(render);
  renderGazetteMaps(el, state);
  loadGazettePages(state).then(() => {
    // Nothing recorded for this gazette: scanning is the only way to find maps.
    if (!state.error && state.candidates.size === 0 && state.allmaps.size === 0) scanGazette(state);
    checkAllmapsImages(state);
  });
  return state;
}

// ---------------------------------------------------------------------------
// "Edit OpenStreetMap" menu on a georeferenced gazette page. iD takes a
// single custom background, so it gets one command per layer; JOSM's remote
// control (http://127.0.0.1:8111, JOSM running with remote control enabled)
// adds both as imagery layers and zooms to the map's control points.
const ALLMAPS_TILES = (georef) => `https://allmaps.xyz/maps/${georef.mapId}/{z}/{x}/{y}.png`;
const SOI_TILES_PNG = 'https://indianopenmaps.com/soi/osm/{z}/{x}/{y}.png'; // JOSM can't read webp

function georefView(georef) {
  const [w, s, e, n] = georef.bbox;
  const span = Math.max(e - w, (n - s) * 1.2, 0.005);
  const zoom = Math.max(10, Math.min(17, Math.floor(Math.log2(360 / span)) + 1));
  return { zoom, lat: (s + n) / 2, lon: (w + e) / 2 };
}

// Prefilled changeset tags: what is being mapped and where it came from.
function changesetTags(georef, ctx) {
  const name = ctx?.paName || 'protected area';
  const src = ['Gazette of India ESZ notification map'];
  if (ctx?.archiveId) src.push(`https://archive.org/details/${ctx.archiveId}`);
  src.push('georeferenced with Allmaps', `Survey of India Open Series Maps`);
  return {
    comment: `Add/update ${name} eco-sensitive zone boundary from Gazette of India notification map`,
    source: src.join('; '),
    hashtags: '#IndiaESZ',
  };
}

function idEditUrl(georef, tiles, ctx, view) {
  const { zoom, lat, lon } = view || georefView(georef);
  const t = changesetTags(georef, ctx);
  return `https://www.openstreetmap.org/edit?editor=id#map=${zoom}/${lat.toFixed(5)}/${lon.toFixed(5)}&background=custom:${encodeURIComponent(tiles)}&comment=${encodeURIComponent(t.comment)}&source=${encodeURIComponent(t.source)}&hashtags=${encodeURIComponent(t.hashtags)}`;
}

async function openInJosm(georefs, ctx, bounds, objectIds = []) {
  const rc = 'http://127.0.0.1:8111';
  const imagery = (title, tiles) => `${rc}/imagery?${new URLSearchParams({ title, type: 'tms', max_zoom: '19' })}&url=${encodeURIComponent(tiles.replace('{z}', '{zoom}'))}`;
  // Overpass answers 400 for an out-of-range box (a badly georeferenced map
  // can span the globe), and a huge one is pointless: clip to the main map's
  // view and keep the loaded area to about a degree.
  const view = mapBoundsArray();
  let [w, s, e, n] = [Math.max(bounds[0], view[0]), Math.max(bounds[1], view[1]), Math.min(bounds[2], view[2]), Math.min(bounds[3], view[3])];
  if (!(w < e && s < n)) [w, s, e, n] = bounds;
  const clampBox = ([a, b, c, d]) => [Math.max(-180, a), Math.max(-90, b), Math.min(180, c), Math.min(90, d)];
  [w, s, e, n] = clampBox([w, s, e, n]);
  if (e - w > 1) { const cx = (w + e) / 2; w = cx - 0.5; e = cx + 0.5; }
  if (n - s > 1) { const cy = (s + n) / 2; s = cy - 0.5; n = cy + 0.5; }
  const pad = 0.01;
  const calls = [
    imagery('Survey of India', SOI_TILES_PNG),
    // JOSM fills the changeset source from the imagery layer titles.
    ...georefs.map((g) => imagery(g.title || 'Gazette of India', ALLMAPS_TILES(g))),
  ];
  // The data layer comes from the main OSM API through JOSM itself, not
  // Overpass (whose public servers are often at capacity): the PA's linked
  // objects with their members, else everything in a small box around it.
  const t = changesetTags(null, ctx);
  const tagParams = { changeset_comment: t.comment, changeset_source: t.source, changeset_hashtags: t.hashtags };
  if (objectIds.length) {
    calls.push(`${rc}/load_object?${new URLSearchParams({ objects: objectIds.map(osmIdParam).join(','), new_layer: 'true', layer_name: 'OSM protected area', relation_members: 'true', ...tagParams })}`);
  } else {
    const cx = (w + e) / 2, cy = (s + n) / 2, r = 0.04;
    calls.push(`${rc}/load_and_zoom?${new URLSearchParams({ left: cx - r, right: cx + r, bottom: cy - r, top: cy + r, new_layer: 'true', layer_name: 'OSM data', ...tagParams })}`);
  }
  const zoom = `${rc}/zoom?${new URLSearchParams({ left: w - pad, right: e + pad, bottom: s - pad, top: n + pad })}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // Sequential, so the layers stack in order. JOSM sends no CORS header,
    // hence no-cors: an unreachable JOSM still rejects.
    for (const url of calls) await fetch(url, { mode: 'no-cors' });
    // JOSM adds imagery layers asynchronously and the first one resets the
    // view (to the whole world when nothing is loaded), which overrides a
    // zoom sent right away. Zoom after they settle, and once more in case a
    // layer was still loading.
    await sleep(1000);
    await fetch(zoom, { mode: 'no-cors' });
    await sleep(1500);
    await fetch(zoom, { mode: 'no-cors' });
  } catch {
    alert('Couldn\'t reach JOSM. Start JOSM and enable Remote Control (Preferences → Remote Control), then try again.');
  }
}

// ---------------------------------------------------------------------------
// OSM button on the PA's inset map (and a twin on the main map, which says
// what to do while no PA is open). The menu links to the PA's OSM objects and
// to iD / JOSM, and "Check for updates" pulls the current version of those
// objects from Overpass -- or, when the PA has none linked, searches a box
// around its location for the same wikidata tag, or protect_class plus a
// fuzzy name match. The result replaces the OSM figure (or creates it) and is
// outlined on the main map.
const OSM_LOGO_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="#7ebc6f" stroke="#2a2a2a" stroke-width="2"/><path d="M15.2 15.2 21 21" stroke="#2a2a2a" stroke-width="3.2" stroke-linecap="round"/><path d="M7 11.5c1.5-3 3-1 4-3.5s2 .5 3 1.5" fill="none" stroke="#fff" stroke-width="1.3" stroke-linecap="round"/></svg>';
const OVERPASS_ENDPOINTS = ['https://overpass.kumi.systems/api', 'https://overpass-api.de/api'];
const OSMTOGEOJSON_URL = 'https://cdn.jsdelivr.net/npm/osmtogeojson@3.0.0-beta.5/+esm';
const OSM_API = 'https://api.openstreetmap.org/api/0.6';
const OSM_LATEST_COLOR = '#d946ef';
const OSM_SEARCH_PAD_DEG = 0.15;
const latestOsm = new Map(); // paKey -> { fc, ids, fetchedAt, generated }

function osmZoneOf(tags) {
  if (String(tags.protect_class) === '1') return 'core-zone';
  const text = [tags.name, tags['name:en'], tags.protection_title].filter(Boolean).join(' | ').toLowerCase();
  if (text.includes('sensitive area')) return 'esa';
  if (text.includes('sensitive zone') || text.includes('esz')) return 'esz';
  if (text.includes('buffer') || text.includes('zone of influence')) return 'buffer';
  return 'core';
}

const NAME_NOISE = /\b(national park|wildlife sanctuary|wild life sanctuary|sanctuary|wls|np|reserve|conservation|community|tiger|bird|protected area|eco[- ]?sensitive (zone|area)|esz|esa|buffer|zone of influence|forest|the)\b/g;
const normName = (s) => String(s || '').toLowerCase().replace(NAME_NOISE, ' ').replace(/[^a-z0-9ऀ-ॿ ]+/g, ' ').replace(/\s+/g, ' ').trim();
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
// The PA's name plus its Wikidata label and aliases (English), so an OSM
// object named after an older or alternative name still matches.
const wikidataNamesCache = new Map();
async function entryNames(entry) {
  const names = new Set([entry.name].filter(Boolean));
  if (entry.wikidataId) {
    if (!wikidataNamesCache.has(entry.wikidataId)) {
      try {
        const res = await fetch(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${entry.wikidataId}&props=labels|aliases&languages=en&format=json&origin=*`, { signal: AbortSignal.timeout(10000) });
        const ent = (await res.json()).entities?.[entry.wikidataId];
        wikidataNamesCache.set(entry.wikidataId, [ent?.labels?.en?.value, ...(ent?.aliases?.en || []).map((a) => a.value)].filter(Boolean));
      } catch { wikidataNamesCache.set(entry.wikidataId, []); }
    }
    wikidataNamesCache.get(entry.wikidataId).forEach((n) => names.add(n));
  }
  return [...names];
}
const matchesAnyName = (osmNames, names) => osmNames.some((o) => names.some((n) => fuzzyNameMatch(o, n)));

function fuzzyNameMatch(a, b) {
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y || x.includes(y) || y.includes(x)) return true;
  return 1 - editDistance(x, y) / Math.max(x.length, y.length) >= 0.75;
}

async function overpassJson(query) {
  let lastErr;
  for (const ep of OVERPASS_ENDPOINTS) {
    try {
      const res = await fetch(`${ep}/interpreter`, { method: 'POST', body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(50000) });
      if (res.ok) return await res.json();
      lastErr = new Error(`Overpass answered ${res.status}`);
    } catch (err) { lastErr = err; }
  }
  throw lastErr || new Error('Overpass unreachable');
}

function osmEntryCenter(entry) {
  if (entry.coordinateLongitude != null) return [entry.coordinateLongitude, entry.coordinateLatitude];
  const b = entry.osmFigureBbox || entry.allmapsBbox;
  return b ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null;
}

// The current OSM objects of a PA as GeoJSON polygons/lines with `@id` and
// `zone` properties; `searched` says they were found by search, not by link.
async function fetchLatestOsm(entry) {
  const linked = paOsmIds(entry.paKey, null).concat(entry.osmCoreIds || []);
  const ids = [...new Set(linked)].map((id) => id.split('/')).filter(([k, n]) => (k === 'way' || k === 'relation') && /^\d+$/.test(n));
  let query;
  let searched = false;
  let data;
  if (ids.length) {
    // Known objects: the main OSM API's /full endpoint (the object plus its
    // member ways and nodes), far quicker than an Overpass query. Overpass
    // is the fallback if the API fails.
    try {
      const parts = await Promise.all(ids.map(async ([kind, n]) => {
        const res = await fetch(`${OSM_API}/${kind}/${n}/full.json`, { signal: AbortSignal.timeout(30000) });
        if (!res.ok) throw new Error(`OSM API answered ${res.status} for ${kind}/${n}`);
        return (await res.json()).elements || [];
      }));
      const seen = new Set();
      data = { elements: parts.flat().filter((el) => !seen.has(`${el.type}/${el.id}`) && seen.add(`${el.type}/${el.id}`)) };
    } catch (err) {
      console.warn('OSM API fetch failed, falling back to Overpass:', err);
      const byKind = (k) => ids.filter(([kind]) => kind === k).map(([, n]) => n).join(',');
      query = `[out:json][timeout:40];(${byKind('way') ? `way(id:${byKind('way')});` : ''}${byKind('relation') ? `relation(id:${byKind('relation')});` : ''});out geom;`;
    }
  } else {
    const c = osmEntryCenter(entry);
    if (!c) throw new Error('No known location to search around');
    searched = true;
    const bb = [c[1] - OSM_SEARCH_PAD_DEG, c[0] - OSM_SEARCH_PAD_DEG, c[1] + OSM_SEARCH_PAD_DEG, c[0] + OSM_SEARCH_PAD_DEG].map((v) => v.toFixed(5)).join(',');
    query = `[out:json][timeout:40];(${entry.wikidataId ? `nwr["wikidata"="${entry.wikidataId}"](${bb});` : ''}nwr["protect_class"]["name"](${bb});nwr["boundary"="protected_area"]["name"](${bb}););out geom;`;
  }
  data ||= await overpassJson(query);
  let elements = data.elements || [];
  if (searched) {
    const names = await entryNames(entry);
    elements = elements.filter((el) => el.type !== 'node' && el.tags && (
      el.tags.wikidata === entry.wikidataId
      || ((el.tags.protect_class || el.tags.boundary === 'protected_area') && matchesAnyName([el.tags.name, el.tags['name:en']], names))));
  }
  if (!elements.length) return { fc: { type: 'FeatureCollection', features: [] }, searched };
  const { default: osmtogeojson } = await import(OSMTOGEOJSON_URL);
  const gj = osmtogeojson({ ...data, elements });
  const features = gj.features
    .filter((f) => /Polygon|LineString/.test(f.geometry?.type) && /^(way|relation)\//.test(String(f.id)))
    .map((f) => ({ ...f, properties: { ...f.properties, '@id': String(f.id), zone: osmZoneOf(f.properties || {}) } }));
  return { fc: { type: 'FeatureCollection', features }, searched };
}

// The build-time data keeps no OSM version numbers, so "a different version"
// means the boundary's extent no longer matches the cached bbox (or there was
// no cached boundary at all).
function osmDiffersFromCache(entry, fc) {
  const cached = entry.osmBbox || entry.osmFigureBbox;
  if (!cached) return true;
  const own = new Set(paOsmIds(entry.paKey, null));
  const mine = { type: 'FeatureCollection', features: fc.features.filter((f) => own.has(f.properties['@id'])) };
  if (!mine.features.length) return true;
  const b = fcBounds(mine);
  return b.some((v, i) => Math.abs(v - cached[i]) > 1e-4);
}

// A changed boundary suggests the area was re-mapped, so also look for
// objects that didn't exist before -- typically a newly drawn ESZ -- around
// it: the PA's wikidata tag, or an ESZ/buffer-like title or name matching the
// PA's. Overpass only; failure leaves the main result intact.
async function fetchAdditionalOsm(entry, fc) {
  const [w, s, e, n] = fcBounds(fc);
  const px = Math.max(0.1, (e - w) * 0.5), py = Math.max(0.1, (n - s) * 0.5);
  const bb = [s - py, w - px, n + py, e + px].map((v) => v.toFixed(5)).join(',');
  const q = entry.wikidataId ? `nwr["wikidata"="${entry.wikidataId}"](${bb});` : '';
  // Key-existence filters only (cheap on the server); the name test is below.
  const data = await overpassJson(`[out:json][timeout:25];(${q}nwr["protection_title"](${bb});nwr["protect_class"]["name"](${bb}););out geom;`);
  const esz = /sensitive|buffer|\besz\b|zone of influence/i;
  const have = new Set(fc.features.map((f) => f.properties['@id']));
  const names = await entryNames(entry);
  const nameMatch = (el) => matchesAnyName([el.tags.name, el.tags['name:en']], names);
  const isEszLike = (el) => esz.test(`${el.tags.name || ''} ${el.tags.protection_title || ''}`);
  // Candidates: ESZ-like objects not already shown and not the ESZ of another
  // PA, plus anything carrying this PA's wikidata tag. Names decide first;
  // otherwise the shape must sit on this PA's boundary (see spatiallyRelated).
  const elements = (data.elements || []).filter((el) => el.type !== 'node' && el.tags && !have.has(`${el.type}/${el.id}`)
    && (el.tags.wikidata === entry.wikidataId || (isEszLike(el) && !osmIdToPaKey.has(`${el.type}/${el.id}`))));
  if (!elements.length) return [];
  const { default: osmtogeojson } = await import(OSMTOGEOJSON_URL);
  const own = new Set(paOsmIds(entry.paKey, null));
  const paShapes = fc.features.filter((f) => own.has(f.properties['@id']) && osmZoneOf(f.properties) === 'core');
  const elById = new Map(elements.map((el) => [`${el.type}/${el.id}`, el]));
  return osmtogeojson({ ...data, elements }).features
    .filter((f) => /Polygon|LineString/.test(f.geometry?.type) && elById.has(String(f.id)))
    .filter((f) => {
      const el = elById.get(String(f.id));
      return el.tags.wikidata === entry.wikidataId || (isEszLike(el) && (nameMatch(el) || spatiallyRelated(f, paShapes.length ? paShapes : fc.features)));
    })
    .map((f) => ({ ...f, properties: { ...f.properties, '@id': String(f.id), zone: osmZoneOf(f.properties || {}), matchedBy: 'search' } }));
}

// Spatial match for an ESZ-like candidate: it encloses at least half of the
// PA boundary's vertices (a zone around the PA), or at least a fifth of those
// vertices have a candidate vertex within ~50 m (a zone sharing its edge).
function spatiallyRelated(candidate, paShapes) {
  const ringsOf = (g) => (g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : []).flat();
  const rings = ringsOf(candidate.geometry);
  if (!rings.length) return false;
  const pa = paShapes.flatMap((f) => (f.geometry.type === 'LineString' ? f.geometry.coordinates : ringsOf(f.geometry).flat()));
  if (!pa.length) return false;
  const step = Math.max(1, Math.floor(pa.length / 200));
  const sample = pa.filter((_, i) => i % step === 0);
  const inRing = ([x, y], ring) => {
    let inside = false;
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
      const [xa, ya] = ring[a], [xb, yb] = ring[b];
      if ((ya > y) !== (yb > y) && x < ((xb - xa) * (y - ya)) / (yb - ya) + xa) inside = !inside;
    }
    return inside;
  };
  const inside = sample.filter((pt) => rings.some((r) => inRing(pt, r))).length;
  if (inside / sample.length >= 0.5) return true;
  const cand = rings.flat();
  const cstep = Math.max(1, Math.floor(cand.length / 400));
  const cs = cand.filter((_, i) => i % cstep === 0);
  const tol = 0.0005;
  const near = sample.filter(([x, y]) => cs.some(([cx, cy]) => Math.abs(cx - x) < tol && Math.abs(cy - y) < tol)).length;
  return near / sample.length >= 0.2;
}

function fcBounds(fc) {
  let w = 180, s = 90, e = -180, n = -90;
  const walk = (c) => { if (typeof c[0] === 'number') { w = Math.min(w, c[0]); e = Math.max(e, c[0]); s = Math.min(s, c[1]); n = Math.max(n, c[1]); } else c.forEach(walk); };
  fc.features.forEach((f) => walk(f.geometry.coordinates));
  return [w, s, e, n];
}

// ---- the latest shapes on the main map and the inset ----------------------
function hideLatestOnMain() {
  for (const id of ['osm-latest-line', 'osm-latest-casing']) if (map?.getLayer(id)) map.removeLayer(id);
  if (map?.getSource('osm-latest')) map.removeSource('osm-latest');
}
function showLatestOnMain(fc) {
  if (!map) return;
  hideLatestOnMain();
  map.addSource('osm-latest', { type: 'geojson', data: fc });
  const before = map.getLayer('osm-pa-source-tag') ? 'osm-pa-source-tag' : undefined;
  map.addLayer({ id: 'osm-latest-casing', type: 'line', source: 'osm-latest', layout: { 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 6, 'line-opacity': 0.9 } }, before);
  map.addLayer({ id: 'osm-latest-line', type: 'line', source: 'osm-latest', layout: { 'line-join': 'round' }, paint: { 'line-color': OSM_LATEST_COLOR, 'line-width': 2.5 } }, before);
}

const FIGURE_TILE_LAYERS = ['esz', 'esz-line', 'pa', 'pa-line', 'core', 'hover-casing', 'hover-line'];
function showLatestOnFigure(fc, { fit = true } = {}) {
  const fig = figureMap;
  if (!fig) return;
  const apply = () => {
    if (!fig.getSource('latest')) {
      fig.addSource('latest', { type: 'geojson', data: fc });
      const zoneIs = (...z) => ['match', ['get', 'zone'], z, true, false];
      const before = 'frame-fill';
      const L = (l) => fig.addLayer({ source: 'latest', ...l }, before);
      L({ id: 'latest-esz', type: 'fill', filter: zoneIs('esz', 'esa', 'buffer'), paint: { 'fill-color': FIGURE_COLORS.esz, 'fill-opacity': 0.4 } });
      L({ id: 'latest-esz-line', type: 'line', filter: zoneIs('esz', 'esa', 'buffer'), paint: { 'line-color': FIGURE_COLORS.esz, 'line-width': 1, 'line-dasharray': [3, 2] } });
      L({ id: 'latest-pa', type: 'fill', filter: zoneIs('core'), paint: { 'fill-color': FIGURE_COLORS.pa, 'fill-opacity': 0.6 } });
      L({ id: 'latest-pa-line', type: 'line', filter: zoneIs('core'), paint: { 'line-color': FIGURE_COLORS.core, 'line-width': 1.2 } });
      L({ id: 'latest-core', type: 'fill', filter: zoneIs('core-zone'), paint: { 'fill-color': FIGURE_COLORS.core, 'fill-opacity': 0.9 } });
      const none = ['in', ['get', '@id'], ['literal', hoveredOsmIds]];
      L({ id: 'latest-hover-casing', type: 'line', filter: none, layout: { 'line-join': 'round' }, paint: { 'line-color': HIGHLIGHT_YELLOW, 'line-width': 5 } });
      L({ id: 'latest-hover-line', type: 'line', filter: none, layout: { 'line-join': 'round' }, paint: { 'line-color': '#14532d', 'line-width': 2 } });
      for (const id of FIGURE_TILE_LAYERS) if (fig.getLayer(id)) fig.setLayoutProperty(id, 'visibility', 'none');
    } else {
      fig.getSource('latest').setData(fc);
    }
    if (fit && fc.features.length) {
      const [w, s, e, n] = fcBounds(fc);
      fig._bbox = [w, s, e, n];
      fig.fitBounds([[w, s], [e, n]], { padding: 12, duration: 0 });
      refitWhenSized(fig, [[w, s], [e, n]], { padding: 12 });
    }
  };
  if (fig.isStyleLoaded()) apply(); else fig.once('load', apply);
}

function applyLatestOsm(entry, rec, { fit = true } = {}) {
  showLatestOnFigure(rec.fc, { fit });
  showLatestOnMain(rec.fc);
  const noteEl = detailPaneBodyEl.querySelector('.pa-figure-note');
  if (noteEl) noteEl.textContent = `Latest OpenStreetMap data, fetched ${new Date(rec.fetchedAt).toLocaleString()}`;
  detailPaneBodyEl.querySelector('.pa-figure')?.classList.remove('is-empty');
}

// ---- the menu --------------------------------------------------------------
const osmObjHref = (id) => `https://www.openstreetmap.org/${id}`;
const osmIdParam = (id) => { const [k, n] = id.split('/'); return `${k[0]}${n}`; };

function paOsmMenuHtml(entry) {
  const rec = latestOsm.get(entry.paKey);
  const ids = [...new Set([...paOsmIds(entry.paKey, null), ...(entry.osmCoreIds || []), ...(rec?.fc.features.map((f) => f.properties['@id']) || [])])]
    .filter((id) => /^(way|relation)\/\d+$/.test(id));
  const t = changesetTags(null, { paName: entry.name });
  const tagQs = `comment=${encodeURIComponent(t.comment)}&source=${encodeURIComponent(t.source)}&hashtags=${encodeURIComponent(t.hashtags)}`;
  const c = osmEntryCenter(entry);
  const maps = paGeoreferencedMaps(entry);
  const ctx = { paName: entry.name, archiveId: maps[0]?.archiveId };
  const view = mainMapView();
  const idLinks = [
    ...maps.map((m) => `<a role="menuitem" href="${escapeHtml(idEditUrl(m.georef, ALLMAPS_TILES(m.georef), { ...ctx, archiveId: m.archiveId }))}" target="_blank" rel="noopener">Edit using iD <small>over the georeferenced map: ${escapeHtml(m.label)}</small></a>`),
    `<a role="menuitem" href="${escapeHtml(idEditUrl(null, SOI_TILES_URL, ctx, maps.length ? georefView(maps[0].georef) : view))}" target="_blank" rel="noopener">Edit using iD <small>over the Survey of India map</small></a>`,
  ].join('');
  const idUrl = ids.length
    ? `https://www.openstreetmap.org/edit?editor=id#id=${ids.map(osmIdParam).join(',')}&${tagQs}`
    : `https://www.openstreetmap.org/edit?editor=id#map=${c ? '13' : '5'}/${c ? c[1].toFixed(5) : '22'}/${c ? c[0].toFixed(5) : '79'}&${tagQs}`;
  const links = ids.map((id) => `<a role="menuitem" href="${escapeHtml(osmObjHref(id))}" target="_blank" rel="noopener">View ${escapeHtml(id)} <small>on openstreetmap.org</small></a>`).join('');
  return `
    <div class="gazette-osm-menu-head">OpenStreetMap · ${escapeHtml(entry.name || '')}</div>
    <a role="menuitem" href="${escapeHtml(idUrl)}" target="_blank" rel="noopener">Edit using iD <small>${ids.length ? 'the linked objects' : 'near its location, to draw a new boundary'}</small></a>
    ${idLinks}
    <button type="button" role="menuitem" data-josm>Edit using JOSM <small>${maps.length ? `${maps.length} georeferenced map${maps.length === 1 ? '' : 's'} + Survey of India + boundary/protect_class data` : 'Survey of India + boundary/protect_class data'}, via Remote Control</small></button>
    ${links || '<small class="pa-osm-none">No OSM object is linked to this protected area yet.</small>'}
    <button type="button" role="menuitem" data-check>Check for updates <small data-status>${ids.length ? 'Fetch the latest version of the linked shapes' : 'Search OSM near its location for a matching boundary'}</small></button>`;
}

function openInJosmForEntry(entry) {
  const maps = paGeoreferencedMaps(entry);
  const b = maps.length
    ? [Math.min(...maps.map((m) => m.georef.bbox[0])), Math.min(...maps.map((m) => m.georef.bbox[1])), Math.max(...maps.map((m) => m.georef.bbox[2])), Math.max(...maps.map((m) => m.georef.bbox[3]))]
    : mapBoundsArray();
  const objectIds = paOsmIds(entry.paKey, null).filter((id) => /^(way|relation)\/\d+$/.test(id));
  return openInJosm(maps.map((m) => m.georef), { paName: entry.name, archiveId: maps[0]?.archiveId }, b, objectIds);
}

const mapBoundsArray = () => { const b = map.getBounds(); return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]; };
function mainMapView() {
  const c = map.getCenter();
  return { zoom: Math.max(10, Math.min(17, Math.round(map.getZoom()))), lat: c.lat, lon: c.lng };
}
// Every warpable georeferenced gazette map of the PA that overlaps the main
// map's current view (the gazettes' Allmaps lookups run when its detail opens).
function paGeoreferencedMaps(entry) {
  const [vw, vs, ve, vn] = mapBoundsArray();
  const out = [];
  for (const n of sortedNotifications(entry)) {
    const archiveId = archiveIdFromLink(n.notificationArchiveLink);
    const state = archiveId && gazetteStates.get(archiveId);
    if (!state) continue;
    for (const [serviceId, georef] of state.allmaps) {
      if (!isWarpable(georef) || !georef.bbox) continue;
      const [w, s, e, nn] = georef.bbox;
      if (w > ve || e < vw || s > vn || nn < vs) continue;
      const page = state.pages?.find((p) => p.serviceId === serviceId)?.page;
      out.push({ georef: { ...georef, title: n.orderNumber ? `Gazette of India ${n.orderNumber}` : `Gazette of India ${formatNotificationDate(n.notificationDate)}` }, archiveId, label: `${formatNotificationDate(n.notificationDate)}${page ? `, page ${page}` : ''}` });
    }
  }
  return out;
}

// "Check for updates" runs in the background: the menu closes at once, the
// OSM buttons spin until it finishes, and the outcome is shown in the menu.
const osmUpdating = new Set();
const osmUpdateStatus = new Map();
function setOsmSpinners() {
  const busy = osmUpdating.has(openPaKey());
  document.querySelectorAll('.pa-osm-btn').forEach((b) => b.classList.toggle('is-loading', busy));
}
async function runOsmUpdate(entry) {
  if (osmUpdating.has(entry.paKey)) return;
  osmUpdating.add(entry.paKey);
  setOsmSpinners();
  const plural = (k) => `${k} shape${k === 1 ? '' : 's'}`;
  let message;
  try {
    const { fc, searched } = await fetchLatestOsm(entry);
    if (!fc.features.length) {
      message = searched ? 'Nothing in OSM matches this protected area near its location.' : 'OSM returned no geometry for the linked objects.';
    } else {
      // Show what the OSM API returned right away; the Overpass search for
      // additional areas below is slow and can fail, so it never holds this up.
      const generated = !figureHasOsm(entry);
      const rec = { fc, fetchedAt: Date.now(), generated };
      latestOsm.set(entry.paKey, rec);
      const show = () => { if (openDetailKey === entry.paKey) applyLatestOsm(entry, rec, { fit: false }); };
      if (openDetailKey === entry.paKey) {
        applyLatestOsm(entry, rec);
        if (generated && map) { const [w, s, e, n] = fcBounds(fc); map.fitBounds([[w, s], [e, n]], { padding: mapOverlayPadding(24), maxZoom: 14, duration: 600 }); }
      }
      message = `${searched ? 'Found' : 'Updated'} ${plural(fc.features.length)}; outlined on the map.`;
      if (!searched && (osmDiffersFromCache(entry, fc) || !(entry.osmEszIds || []).length)) {
        osmUpdateStatus.set(entry.paKey, `${message} Looking for additional areas (ESZ)…`);
        try {
          const more = await fetchAdditionalOsm(entry, fc);
          if (more.length) { fc.features.push(...more); show(); }
          message += more.length ? ` Also found ${more.length} additional area${more.length === 1 ? '' : 's'} (e.g. a new ESZ).` : ' No additional areas found.';
        } catch {
          message += ' The search for additional areas failed.';
        }
      }
    }
  } catch (err) {
    message = `Couldn't fetch: ${err.message}`;
  }
  osmUpdating.delete(entry.paKey);
  osmUpdateStatus.set(entry.paKey, message);
  setOsmSpinners();
}

function openPaOsmMenu(btn, entry) {
  const reopen = osmMenuEl?.dataset.mapId !== 'pa-osm' || osmMenuEl?.dataset.anchor !== (btn.className);
  closeOsmMenu();
  if (!reopen) return;
  const menu = document.createElement('div');
  menu.className = 'gazette-osm-menu';
  menu.setAttribute('role', 'menu');
  menu.dataset.mapId = 'pa-osm';
  menu.dataset.anchor = btn.className;
  if (!entry) {
    menu.innerHTML = '<div class="gazette-osm-menu-head">OpenStreetMap</div><small class="pa-osm-none">Select a protected area to digitize</small>';
  } else {
    menu.innerHTML = paOsmMenuHtml(entry);
    menu.querySelector('[data-josm]').addEventListener('click', () => { openInJosmForEntry(entry); closeOsmMenu(); });
    menu.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setTimeout(closeOsmMenu)));
    const check = menu.querySelector('[data-check]');
    const status = menu.querySelector('[data-status]');
    if (osmUpdateStatus.has(entry.paKey)) status.textContent = osmUpdateStatus.get(entry.paKey);
    if (osmUpdating.has(entry.paKey)) check.disabled = true;
    check.addEventListener('click', () => { runOsmUpdate(entry); closeOsmMenu(); });
  }
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${r.bottom + mh + 4 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
  osmMenuEl = menu;
  document.addEventListener('pointerdown', onOsmMenuOutside, true);
  document.addEventListener('keydown', onOsmMenuKey, true);
  window.addEventListener('scroll', closeOsmMenu, true);
}
const figureHasOsm = (entry) => Boolean(entry.osmFigureBbox);

class OsmDigitizeControl {
  onAdd() {
    const el = document.createElement('div');
    el.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    el.innerHTML = `<button type="button" class="pa-osm-btn pa-osm-btn--main" title="Digitize in OpenStreetMap" aria-label="Digitize in OpenStreetMap">${OSM_LOGO_SVG}</button>`;
    el.querySelector('button').addEventListener('click', (e) => {
      const key = openPaKey();
      openPaOsmMenu(e.currentTarget, key ? entryByPaKey.get(key) : null);
    });
    this.el = el;
    return el;
  }
  onRemove() { this.el.remove(); }
}

let osmMenuEl = null;
function closeOsmMenu() {
  osmMenuEl?.remove();
  osmMenuEl = null;
  document.removeEventListener('pointerdown', onOsmMenuOutside, true);
  document.removeEventListener('keydown', onOsmMenuKey, true);
  window.removeEventListener('scroll', closeOsmMenu, true);
}
function onOsmMenuOutside(e) { if (!osmMenuEl?.contains(e.target) && !e.target.closest('.pa-osm-btn, .pa-allmaps-btn')) closeOsmMenu(); }
function onOsmMenuKey(e) { if (e.key === 'Escape') closeOsmMenu(); }

// Delegated handler for the "Find maps" row action and the panel buttons.
function handleGazetteMapsClick(e) {
  const trigger = e.target.closest('.gazette-maps-trigger');
  if (trigger) {
    const row = trigger.closest('.pa-notification-row');
    const panel = row.querySelector('.gazette-maps');
    const open = trigger.getAttribute('aria-expanded') !== 'true';
    row.querySelectorAll('.gazette-maps-trigger').forEach((t) => t.setAttribute('aria-expanded', String(open)));
    panel.hidden = !open;
    if (open && !panel.dataset.attached) {
      panel.dataset.attached = 'true';
      attachGazettePanel(panel);
    }
    if (open) requestAnimationFrame(() => panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    return true;
  }
  const btn = e.target.closest('[data-gazette-action]');
  if (!btn) return false;
  const panel = btn.closest('.gazette-maps');
  const state = gazetteStates.get(panel.dataset.archiveId);
  if (!state) return true;
  if (btn.dataset.gazetteAction === 'scan') scanGazette(state);
  if (btn.dataset.gazetteAction === 'show-all') {
    panel.dataset.showAll = panel.dataset.showAll === 'true' ? 'false' : 'true';
    renderGazetteMaps(panel, state);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Detail pane: link buttons, photo banner, ESZ status, notification
// timeline, then the Wikipedia summary. The PA's name, state and type go in
// the pane header (see openPaDetail).

// Simplified marks in each project's own colours, greyed by CSS when the PA
// has no item there.
// The projects' original logos (Wikimedia Commons SVGs in assets/logos/).
const WIKI_LOGO_FILE = {
  wikidata: 'Wikidata-logo.svg',
  wikipedia: 'Wikipedia-logo-v2.svg',
  wikivoyage: 'Wikivoyage-Logo-v3-icon.svg',
  commons: 'Commons-logo.svg',
};
const wikiLogoImg = (key) => `<img class="pa-wiki-logo pa-wiki-logo--${key}" src="assets/logos/${WIKI_LOGO_FILE[key]}" alt="" />`;

function eszStatusLinkHtml(entry) {
  const status = entry.eszStatus === 'final' || entry.eszStatus === 'draft' ? entry.eszStatus : 'unknown';
  const label = { final: 'Final', draft: 'Draft', unknown: 'Unknown' }[status];
  const wanted = status === 'final' ? ['Final', 'Amendment'] : ['Draft'];
  const n = status === 'unknown' ? null : sortedNotifications(entry).find((x) => wanted.includes(x.notificationStatus) && x.notificationPdfLink);
  const inner = `<span class="pa-esz-status-key">ESZ Status</span><span class="status-badge status-badge--${status === 'unknown' ? 'none' : status}">${label}</span>`;
  return n
    ? `<a class="pa-esz-status" href="${escapeHtml(n.notificationPdfLink)}" target="_blank" rel="noopener" title="Open the ${escapeHtml(notificationTypeLabel(n.notificationStatus))} of ${escapeHtml(formatNotificationDate(n.notificationDate))} (MoEF PDF)">${inner}${DOC_ICON.pdf}</a>`
    : `<span class="pa-esz-status" title="${status === 'unknown' ? 'No ESZ notification on record' : 'No MoEF PDF on record'}">${inner}</span>`;
}

function eszStatusHtml(entry) {
  const osmId = entryOsmFeatureId(entry);
  const boundary = osmId
    ? `<a class="pa-boundary-link" href="${escapeHtml(osmBoundaryHref(osmId))}" target="_blank" rel="noopener" title="The protected area's boundary in ${osmId.startsWith('relation/') ? 'amche-atlas' : 'OpenStreetMap'}">${DOC_ICON.layers}Boundary data</a>`
    : `<span class="pa-boundary-link is-disabled" title="No mapped boundary in OpenStreetMap yet">${DOC_ICON.layers}No boundary data</span>`;
  const area = areaHtml(entry, 'pa-detail-area');
  return `<div class="pa-esz-row">${area}${boundary}</div>`;
}

// ---------------------------------------------------------------------------
// "How to map" guide. With a PA entry every link, tag and changeset value is
// specific to it; without one (the header modal) it's the generic workflow.
function howToTagsets(entry) {
  const name = entry?.name || '<protected area name>';
  const type = entry?.protectedAreaType;
  const cls = type === 'National Park' ? '2' : (type === 'Wildlife Sanctuary' || type === 'Bird Sanctuary') ? '4' : '<2 | 4>';
  const title = type === 'National Park' ? 'National Park' : type === 'Wildlife Sanctuary' ? 'Wildlife Sanctuary' : type === 'Bird Sanctuary' ? 'Bird Sanctuary' : type === 'Tiger Reserve' ? 'Tiger Reserve' : '<National Park | Wildlife Sanctuary>';
  const wd = entry?.wikidataId ? [`wikidata=${entry.wikidataId}`] : ['wikidata=<Q-id>'];
  return [
    { label: 'Protected area', tags: ['boundary=protected_area', `protect_class=${cls}`, `protection_title=${title}`, `name=${name}`, ...wd, 'source=Gazette of India'] },
    { label: 'Core zone', tags: ['boundary=protected_area', 'protect_class=1', 'protection_title=Core Zone', `name=${name} Core Zone`, 'source=Gazette of India'] },
    { label: 'Eco-Sensitive Zone (ESZ)', tags: ['boundary=protected_area', 'protect_class=6', 'protection_title=Eco-sensitive Zone', `name=${name} Eco-sensitive Zone`, 'source=Gazette of India'] },
  ];
}

function howToMapHtml(entry) {
  const a = (href, text) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener">${text}</a>`;
  const name = entry?.name;
  const ctxNote = name ? ` for <strong>${escapeHtml(name)}</strong>` : '';

  // Step 1: this PA's notifications on archive.org, else a search for its name.
  const archived = entry ? sortedNotifications(entry).filter((n) => archiveIdFromLink(n.notificationArchiveLink)) : [];
  const gazettes = [...new Map(archived.map((n) => [archiveIdFromLink(n.notificationArchiveLink), n])).entries()];
  const searchUrl = `https://archive.org/details/gazetteofindia?${new URLSearchParams({ tab: 'collection', query: `${name || 'MAP OF'} ECO-SENSITIVE ZONE`, sin: 'TXT' })}`;
  const step1 = entry
    ? `<p>${gazettes.length
        ? `${escapeHtml(name)}'s notification${gazettes.length > 1 ? 's are' : ' is'} already on archive.org. Find the page with the boundary map and coordinate table:`
        : `No archive.org copy of ${escapeHtml(name)}'s notification is linked yet. ${a(searchUrl, 'Search the Gazette of India collection')} for it, or open the row's archive search in the timeline below.`}</p>
       ${gazettes.length ? `<ul>${gazettes.map(([id, n]) => `<li>${a(n.notificationArchiveLink, `${escapeHtml(notificationTypeLabel(n.notificationStatus))}, ${escapeHtml(formatNotificationDate(n.notificationDate))}`)}${n.gazetteMapPages?.length ? ` (likely map page${n.gazetteMapPages.length > 1 ? 's' : ''} ${n.gazetteMapPages.join(', ')})` : ''}</li>`).join('')}</ul>` : ''}`
    : `<p>Every Gazette of India issue is mirrored on the Internet Archive. ${a(searchUrl, 'Search the collection for "MAP OF ECO-SENSITIVE ZONE"')} and find the notification for your protected area. The dashboard links each notification's archive copy in its timeline.</p>`;

  // Step 2: Allmaps editor on this PA's gazette(s), over the SOI basemap.
  const editorLink = (id) => `https://editor.allmaps.org/images?${new URLSearchParams({ url: `https://iiif.archive.org/iiif/${id}/manifest.json`, 'bg-preset': 'osm', 'bg-url': ALLMAPS_BG_URL })}`;
  const step2 = `<p>Open the gazette in the ${a('https://editor.allmaps.org', 'Allmaps Editor')} through its IIIF manifest (<code>https://iiif.archive.org/iiif/{identifier}/manifest.json</code>). ${entry ? 'The timeline below opens the right page for you.' : 'The dashboard\'s gazette panel opens the right page for you.'}</p>
    ${gazettes.length ? `<ul>${gazettes.map(([id, n]) => `<li>${a(editorLink(id), `Georeference ${escapeHtml(formatNotificationDate(n.notificationDate))} gazette in Allmaps`)}</li>`).join('')}</ul>` : ''}
    <ul>
      <li>Use <strong>Survey of India 1:50,000</strong> as the reference: <code>${escapeHtml(ALLMAPS_BG_URL)}</code></li>
      <li>Add at least 3 control points, spread far apart, from the map's coordinate ticks/table or clear features (rivers, roads, junctions).</li>
      <li>Check the result on the Results tab and adjust until the maps line up.</li>
    </ul>`;

  // Step 3: edit the PA's existing boundary, or start one near it.
  const ctx = { paName: name, archiveId: gazettes[0]?.[0] };
  const t = changesetTags(null, ctx);
  const tagQs = `comment=${encodeURIComponent(t.comment)}&source=${encodeURIComponent(t.source)}&hashtags=${encodeURIComponent(t.hashtags)}`;
  const osmId = entry ? entryOsmFeatureId(entry) : null;
  const bb = entry?.allmapsBbox;
  let osmLinks = '';
  if (osmId) {
    const [kind, id] = osmId.split('/');
    osmLinks = `<li>${a(`https://www.openstreetmap.org/edit?editor=id#id=${kind[0]}${id}&${tagQs}`, 'Edit the existing boundary in iD')} (${a(`https://www.openstreetmap.org/${osmId}`, osmId)} on openstreetmap.org)</li>`;
  } else if (entry) {
    const view = bb?.length === 4 ? `#map=11/${((bb[1] + bb[3]) / 2).toFixed(4)}/${((bb[0] + bb[2]) / 2).toFixed(4)}&` : '#';
    osmLinks = `<li>No boundary is mapped for ${escapeHtml(name)} yet. ${a(`https://www.openstreetmap.org/edit?editor=id${view}${tagQs}`, 'Open iD near it')} and draw a new area.</li>`;
  }
  // ESZ polygons already in OSM whose protection_title isn't the standard one,
  // each with a Level0 text-editor link to fix it.
  const ESZ_TITLE = 'Eco-sensitive Zone';
  const issues = Object.entries(entry?.osmEszTitles || {}).filter(([, title]) => title !== ESZ_TITLE);
  const issuesHtml = issues.length ? `<div class="howto-issues"><strong>Detected issues in OpenStreetMap</strong><ul>${issues.map(([id, title]) => {
    const [kind, num] = id.split('/');
    return `<li>${a(`https://www.openstreetmap.org/${id}`, escapeHtml(id))}: ${title ? `<code>protection_title=${escapeHtml(title)}</code>` : 'no <code>protection_title</code>'}.
      ${a(`https://level0.osmz.ru/?url=${kind[0]}${num}`, 'Fix in Level0')}: set <code>protection_title=${ESZ_TITLE}</code></li>`;
  }).join('')}</ul></div>` : '';
  const step3 = `<p>On a georeferenced gazette page in the timeline${ctxNote}, use the OSM button on the protected area's inset map to open <strong>iD</strong> or <strong>JOSM</strong> with its georeferenced gazette maps and the Survey of India layers loaded.
      Trace the boundary and tag it. The changeset comment and source are prefilled; keep them accurate.</p>
    ${osmLinks ? `<ul>${osmLinks}</ul>` : ''}
    ${issuesHtml}
    <p class="howto-tags-intro">Suggested tags${entry ? ' for this protected area' : ' (replace the &lt;placeholders&gt;)'}. <strong>Copy</strong> puts them on the clipboard for JOSM's tag editor (text view) or iD's text tag view.
      <strong>Send to JOSM</strong> adds them to the selected object through Remote Control.</p>
    <div class="howto-tagsets">${howToTagsets(entry).map((set) => `
      <div class="howto-tagset">
        <div class="howto-tagset-head"><strong>${set.label}</strong>
          <span><button type="button" class="btn howto-copy" data-copy>Copy</button> <button type="button" class="btn howto-copy" data-josm-tags>Send to JOSM</button></span></div>
        <pre>${escapeHtml(set.tags.join('\n'))}</pre>
      </div>`).join('')}</div>
    <p class="howto-tags-note">The dashboard recognises an ESZ by "Eco-sensitive Zone" (any capitalisation) in the name or <code>protection_title</code>, so keep that wording. The core zone tags are a suggestion; check the
      ${a('https://wiki.openstreetmap.org/wiki/Key:protect_class', 'protect_class wiki')} and local practice.</p>`;

  // Checklist: with a PA, steps already done show ticked and collapsed.
  const done = entry ? [
    gazettes.length > 0,
    entry.notifications.some((n) => n.georeferencedMaps > 0),
    (entry.osmEszIds || []).length > 0 && !issues.length,
  ] : [false, false, false];
  const doneNote = [
    'Notification found on archive.org',
    'Gazette map georeferenced in Allmaps',
    'ESZ boundary mapped in OpenStreetMap',
  ];
  const step = (i, title, body) => `<li class="howto-step${done[i] ? ' is-done' : ''}" data-step="${i}"><details${done[i] ? '' : ' open'}>
        <summary><span class="howto-check" aria-hidden="true">${done[i] ? '&#10003;' : ''}</span><span class="howto-step-title">${title}</span>${done[i] ? `<span class="howto-done-note">${doneNote[i]}</span>` : ''}</summary>
        <div class="howto-step-body">${body}</div></details></li>`;
  return `<ol class="howto-steps"${gazettes.length ? ` data-gazettes="${gazettes.map(([id]) => escapeHtml(id)).join(',')}"` : ''}>
      ${step(0, 'Digitize the notification using archive.org', step1)}
      ${step(1, 'Find and georeference the map using Allmaps with a Survey of India reference', step2)}
      ${step(2, 'Digitize the protected area boundaries in high resolution with OpenStreetMap', step3)}
    </ol>
    <h3 class="howto-sub">Tutorials &amp; references</h3>
    <ul class="howto-links">
      <li>${a('https://editor.allmaps.org', 'Allmaps Editor')} and ${a('https://allmaps.org/', 'Allmaps documentation')}</li>
      <li>${a('https://wiki.openstreetmap.org/wiki/Beginners%27_guide', 'OpenStreetMap beginners\' guide')} and ${a('https://wiki.openstreetmap.org/wiki/Tag:boundary%3Dprotected_area', 'protected area tagging')}</li>
      <li>${a('https://josm.openstreetmap.de/wiki/Help', 'JOSM help')} (enable Remote Control in Preferences to use the JOSM buttons)</li>
    </ul>`;
}

// The build-time data lags Allmaps by up to a week, so ask Allmaps live
// whether any of the PA's gazettes has a georeferenced map and tick step 2.
function hydrateHowTo(root) {
  const list = root.querySelector('.howto-steps[data-gazettes]');
  const li = list?.querySelector('[data-step="1"]');
  if (!li || li.classList.contains('is-done')) return;
  for (const id of list.dataset.gazettes.split(',')) {
    const state = gazetteState(id, []);
    loadGazettePages(state).then(() => {
      if (!li.isConnected || li.classList.contains('is-done')) return;
      if (![...state.allmaps.values()].some(isWarpable)) return;
      li.classList.add('is-done');
      li.querySelector('.howto-check').innerHTML = '&#10003;';
      li.querySelector('summary').insertAdjacentHTML('beforeend', '<span class="howto-done-note">Gazette map georeferenced in Allmaps</span>');
      li.querySelector('details').open = false;
    });
  }
}

function detailBodyHtml(entry) {
  return `
    ${heroHtml(entry)}
    ${eszStatusHtml(entry)}
    <section class="pa-detail-section">
      <h4 class="pa-section-heading"><a href="https://www.moef.gov.in/esz-notifications" target="_blank" rel="noopener">ESZ notification timeline</a></h4>
      ${notificationTimelineHtml(entry)}
    </section>
    <section class="pa-detail-section pa-detail-howto">
      <details>
        <summary class="pa-section-heading">How to map ${escapeHtml(entry.name || 'this protected area')}</summary>
        <div class="howto-body">${howToMapHtml(entry)}</div>
      </details>
    </section>`;
}

// ---------------------------------------------------------------------------
// Card header ("hero"): the PA's name over a slideshow of its Wikimedia
// Commons photos (photo-backdrop.js, a jQuery plugin loaded in index.html),
// its Hindi label and Wikivoyage guide from Wikidata, a two-line Wikipedia
// preview that expands, and on the side a figure-ground map of its OSM
// boundary (core / protected area / ESZ, with OSM-calculated areas) with an
// inset locator showing its state and position in India.
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
const HERO_PHOTO_WIDTH = 1200;
const FIGURE_COLORS = { ground: '#f1ebd9', esz: '#e08a2e', pa: '#2f8f6b', core: '#0f4d33' };

// One Wikidata call per PA, cached: Hindi label, Wikivoyage article and the
// Commons category (P373).
const wikidataExtrasCache = new Map();
async function fetchWikidataExtras(wikidataId) {
  if (wikidataExtrasCache.has(wikidataId)) return wikidataExtrasCache.get(wikidataId);
  const extras = { hindi: null, voyageUrl: null, category: null };
  try {
    const params = new URLSearchParams({ action: 'wbgetentities', ids: wikidataId, props: 'labels|sitelinks|claims', languages: 'hi', sitefilter: 'enwikivoyage', format: 'json', origin: '*' });
    const res = await fetch(`${WIKIDATA_API}?${params}`);
    if (res.ok) {
      const item = (await res.json()).entities?.[wikidataId];
      extras.hindi = item?.labels?.hi?.value ?? null;
      const voyage = item?.sitelinks?.enwikivoyage?.title;
      if (voyage) extras.voyageUrl = `https://en.wikivoyage.org/wiki/${encodeURIComponent(voyage.replace(/ /g, '_'))}`;
      extras.category = item?.claims?.P373?.[0]?.mainsnak?.datavalue?.value ?? null;
    }
  } catch { /* leave the extras empty */ }
  wikidataExtrasCache.set(wikidataId, extras);
  return extras;
}

const formatHeroKm2 = (km2) => `${km2.toLocaleString(undefined, { maximumFractionDigits: km2 < 10 ? 2 : 1 })} km²`;

function heroLegendRows(entry) {
  const rows = [];
  if (entry.osmCoreAreaKm2) rows.push(['core', 'Core zone', entry.osmCoreAreaKm2]);
  if (entry.osmAreaKm2) rows.push(['pa', 'Protected area', entry.osmAreaKm2]);
  if (entry.osmEszAreaKm2) rows.push(['esz', 'Eco-sensitive zone', entry.osmEszAreaKm2]);
  return rows;
}

// "<size> <type> in <state>", e.g. "Small Wildlife Sanctuary in Goa".
function heroSubtitle(entry) {
  const size = sizeGroupKey(entry);
  const sizeLabel = size === 'unknown' ? '' : sizeGroupLabel(size)[0];
  const state = stateAsString(entry.state);
  return `${[sizeLabel, entry.protectedAreaType || 'Protected area'].filter(Boolean).join(' ')}${state ? ` in ${state}` : ''}`;
}

// Progress of a PA through the mapping pipeline: the gazette is on
// archive.org, a gazette map is georeferenced (rectified) in Allmaps, and
// the ESZ is digitized in OpenStreetMap.
// The build data lags Allmaps: once a gazette's live lookup finds a warpable
// map, flip "Map Rectified" to yes (called as each lookup answers).
function syncStatusBarRectified() {
  const li = detailPaneBodyEl.querySelector('.pa-statusflag[data-flag="map-rectified"]');
  const entry = entryByPaKey.get(openDetailKey);
  if (!li || !entry || li.classList.contains('is-yes')) return;
  const found = (entry.notifications || []).some((n) => {
    const state = gazetteStates.get(archiveIdFromLink(n.notificationArchiveLink));
    return state && warpableGeorefs(state).length > 0;
  });
  if (!found) return;
  li.classList.replace('is-no', 'is-yes');
  li.title = `${li.dataset.title}: yes`;
  li.querySelector('.pa-statusflag-mark').innerHTML = '&#10003;';
  li.querySelector('.sr-only').textContent = ': yes';
}

function heroStatusBarHtml(entry) {
  const notes = entry.notifications || [];
  const flags = [
    ['Archive', notes.some((n) => archiveIdFromLink(n.notificationArchiveLink)), 'The notification is on archive.org'],
    ['Map Rectified', notes.some((n) => n.georeferencedMaps > 0), 'A gazette map is georeferenced in Allmaps'],
    ['Map Digitized', (entry.osmEszIds || []).length > 0 || entry.osmEszAreaKm2 > 0, 'The eco-sensitive zone is mapped in OpenStreetMap'],
  ];
  return `<ul class="pa-statusbar"><li>${eszStatusLinkHtml(entry)}</li>${flags.map(([label, ok, title]) => `<li data-flag="${label.replace(/\s+/g, '-').toLowerCase()}" data-title="${escapeHtml(title)}" class="pa-statusflag ${ok ? 'is-yes' : 'is-no'}" title="${escapeHtml(`${title}: ${ok ? 'yes' : 'no'}`)}"><span class="pa-statusflag-mark" aria-hidden="true">${ok ? '&#10003;' : '&#10007;'}</span>${label}<span class="sr-only">: ${ok ? 'yes' : 'no'}</span></li>`).join('')}</ul>`;
}

function heroHtml(entry) {
  const name = escapeHtml(entry.name || 'Protected area');
  const legend = heroLegendRows(entry);
  const hasLoc = entry.osmFigureBbox || entry.coordinateLongitude != null;
  const side = hasLoc ? `
    <div class="pa-hero-side">
      <div class="pa-figure-row">
        <div class="pa-insets">
          <div class="pa-locator pa-locator--india" title="Location in India"></div>
          <div class="pa-locator pa-locator--state" title="${escapeHtml(stateAsString(entry.state))}"></div>
        </div>
        <div class="pa-figure${entry.osmFigureBbox ? '' : ' is-empty'}" role="img" aria-label="Map of the OSM boundary of ${name}">
          <div class="pa-figure-map"></div>
          <span class="pa-figure-tag">OpenStreetMap</span>
          <button type="button" class="pa-osm-btn" title="OpenStreetMap: view, edit, check for updates" aria-label="OpenStreetMap: view, edit, check for updates">${OSM_LOGO_SVG}</button>
        </div>
        <div class="pa-figure pa-figure--georef is-empty" role="img" aria-label="Georeferenced gazette maps of ${name}">
          <div class="pa-figure-map pa-georef-map"></div>
          <span class="pa-figure-tag">Gazette maps</span>
          <button type="button" class="pa-allmaps-btn" title="Allmaps: align the gazette maps, open the notifications, show or hide the overlay" aria-label="Allmaps: align the gazette maps, open the notifications, show or hide the overlay">${ALLMAPS_LOGO_SVG}</button>
          <span class="pa-georef-empty">No georeferenced map yet</span>
        </div>
      </div>
      <div class="pa-figure-areas">
          <ul class="pa-figure-legend">${legend.map(([zone, label, km2]) => `<li><i class="pa-fig-swatch pa-fig-swatch--${zone}"></i><span>${label}</span><b>${formatHeroKm2(km2)}</b></li>`).join('')}</ul>
          <p class="pa-figure-note">${entry.osmFigureBbox ? 'Areas calculated from OpenStreetMap' : 'No OpenStreetMap boundary yet'}</p>
      </div>
    </div>` : '';
  return `
    <div class="pa-hero" data-has-map="${hasLoc ? 'true' : 'false'}">
      <button class="pa-detail-pane-close" type="button" aria-label="Close protected area details" title="Close">
        <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg>
      </button>
      <div class="pa-hero-main">
        <h4 class="pa-hero-name"><a class="pa-permalink" href="${escapeHtml(paKeyHash(entry.paKey))}" title="Link to this protected area" aria-label="Link to this protected area">#</a>${name}</h4>
        <div class="pa-hero-links" hidden></div>
        <p class="pa-hero-subtitle">${escapeHtml(heroSubtitle(entry))}</p>
        ${heroStatusBarHtml(entry)}
      </div>
      ${side}
      ${entry.enwikiUrl ? `<div class="pa-hero-wiki">
        <p class="pa-detail-excerpt" id="pa-hero-excerpt">Loading Wikipedia summary&hellip;</p>
        <button type="button" class="pa-hero-more" aria-expanded="false" aria-controls="pa-hero-excerpt" hidden>Read more</button>
      </div>` : ''}
    </div>`;
}

// The detail pane is still hidden while its maps are created, so MapLibre
// first fits the bounds to a 0x0 container. Refit once it has a real size.
function refitWhenSized(m, bounds, options) {
  const el = m.getContainer();
  const observer = new ResizeObserver(() => {
    if (!el.clientWidth || !el.clientHeight) return;
    observer.disconnect();
    m.resize();
    m.fitBounds(bounds, { ...options, duration: 0 });
  });
  observer.observe(el);
}

// The main map's current view, drawn as a frame on each static map.
const EMPTY_FRAME = { type: 'FeatureCollection', features: [] };
const FRAME_LAYERS = [
  { id: 'frame-fill', type: 'fill', source: 'frame', paint: { 'fill-color': '#e11d48', 'fill-opacity': 0.12 } },
  { id: 'frame-line', type: 'line', source: 'frame', paint: { 'line-color': '#e11d48', 'line-width': 1.6 } },
];
let heroFrameCleanup = null;
function updateHeroFrames() {
  if (!map) return;
  const b = map.getBounds();
  const data = { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[
    [b.getWest(), b.getSouth()], [b.getEast(), b.getSouth()], [b.getEast(), b.getNorth()], [b.getWest(), b.getNorth()], [b.getWest(), b.getSouth()],
  ]] } };
  for (const m of heroMaps) m.getSource('frame')?.setData(data);
}
function startHeroFrames() {
  heroFrameCleanup?.();
  let queued = false;
  const onMove = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; updateHeroFrames(); });
  };
  map.on('move', onMove);
  heroFrameCleanup = () => { map.off('move', onMove); heroFrameCleanup = null; };
}

// Hovering a static map previews that extent on the main map (and returns
// to where it was on leave); clicking keeps it. `camera()` returns the
// main map's fit for this map's extent.
// The inset the main map follows when a PA is selected: the boundary map by
// default; clicking the India or state inset makes that one the default for
// the PAs selected next.
let heroContext = 'figure';
const heroTargets = {};
function setHeroContext(key) {
  heroContext = key;
  for (const [k, t] of Object.entries(heroTargets)) t.el.classList.toggle('is-context', k === key);
}
function applyHeroContext() {
  const t = heroTargets[heroContext];
  if (t && heroContext !== 'figure') t.go(600); // the boundary view is what selecting a PA already frames
}

function bindMapTarget(el, camera, label, key) {
  heroTargets[key] = { el, go: (d) => { if (map) camera(d); } };
  if (key === heroContext) el.classList.add('is-context');
  let timer = null;
  let saved = null;
  el.classList.add('is-target');
  el.title = `${el.title ? `${el.title} \u00b7 ` : ''}${label}`;
  const go = (duration) => { if (map) camera(duration); };
  el.addEventListener('mouseenter', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!map) return;
      saved ||= { center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() };
      go(600);
    }, 250);
  });
  el.addEventListener('mouseleave', () => {
    clearTimeout(timer);
    if (saved && map) map.easeTo({ ...saved, duration: 500 });
    saved = null;
  });
  el.addEventListener('click', () => { clearTimeout(timer); saved = null; setHeroContext(key); go(700); });
}

// Maps and backdrop of the open PA; torn down when another PA replaces it.
let heroMaps = [];
let figureMap = null;
let heroBackdropEl = null;
function disposeHero() {
  heroFrameCleanup?.();
  for (const m of heroMaps) m.remove();
  heroMaps = [];
  georefFigure = null;
  for (const k of Object.keys(heroTargets)) delete heroTargets[k];
  figureMap = null;
  hideLatestOnMain();
  const inst = heroBackdropEl && window.jQuery?.data(heroBackdropEl, 'photoBackdrop');
  if (inst) { clearTimeout(inst.timer); inst.pool = []; inst.advance = async () => {}; }
  heroBackdropEl = null;
}

function initFigureMap(contentEl, entry) {
  const mapEl = contentEl.querySelector('.pa-figure-map');
  if (!mapEl) return;
  const figBbox = entry.osmFigureBbox || (entry.coordinateLongitude != null
    ? [entry.coordinateLongitude - 0.05, entry.coordinateLatitude - 0.05, entry.coordinateLongitude + 0.05, entry.coordinateLatitude + 0.05] : INDIA_BBOX);
  const ids = [...(entry.osmFeatureIds || []), ...(entry.osmRelationIds || []).map((id) => `relation/${id}`), ...(entry.osmEszIds || []), ...(entry.osmCoreIds || [])];
  const zone = osmPaZoneExpr();
  const base = { source: 'osm-pa', 'source-layer': OSM_PA_SOURCE_LAYER };
  const mine = ['in', ['get', '@id'], ['literal', ids]];
  const zoneIs = (...z) => ['all', mine, ['match', zone, z, true, false]];
  const fig = new maplibregl.Map({
    container: mapEl,
    interactive: false,
    attributionControl: false,
    bounds: figBbox,
    fitBoundsOptions: { padding: 12, duration: 0 },
    style: {
      version: 8,
      sources: { 'osm-pa': { type: 'vector', url: `pmtiles://${OSM_PA_PMTILES_URL}` }, ocean: { type: 'vector', tiles: [OCEAN_TILES_URL], maxzoom: 14 }, frame: { type: 'geojson', data: EMPTY_FRAME } },
      layers: [
        { id: 'ground', type: 'background', paint: { 'background-color': FIGURE_COLORS.ground } },
        { id: 'ocean-fill', type: 'fill', source: 'ocean', 'source-layer': 'ocean', paint: { 'fill-color': OCEAN_COLOR } },
        { ...base, id: 'esz', type: 'fill', filter: zoneIs('esz', 'esa'), paint: { 'fill-color': FIGURE_COLORS.esz, 'fill-opacity': 0.4 } },
        { ...base, id: 'esz-line', type: 'line', filter: zoneIs('esz', 'esa'), paint: { 'line-color': FIGURE_COLORS.esz, 'line-width': 1, 'line-dasharray': [3, 2] } },
        { ...base, id: 'pa', type: 'fill', filter: zoneIs('core'), paint: { 'fill-color': FIGURE_COLORS.pa, 'fill-opacity': 0.6 } },
        { ...base, id: 'pa-line', type: 'line', filter: zoneIs('core'), paint: { 'line-color': FIGURE_COLORS.core, 'line-width': 1.2 } },
        { ...base, id: 'core', type: 'fill', filter: zoneIs('core-zone'), paint: { 'fill-color': FIGURE_COLORS.core, 'fill-opacity': 0.9 } },
        { ...base, id: 'hover-casing', type: 'line', filter: ['all', mine, ['in', ['get', '@id'], ['literal', hoveredOsmIds]]], layout: { 'line-join': 'round' }, paint: { 'line-color': HIGHLIGHT_YELLOW, 'line-width': 5 } },
        { ...base, id: 'hover-line', type: 'line', filter: ['all', mine, ['in', ['get', '@id'], ['literal', hoveredOsmIds]]], layout: { 'line-join': 'round' }, paint: { 'line-color': '#14532d', 'line-width': 2 } },
        ...FRAME_LAYERS,
      ],
    },
  });
  figureMap = fig;
  if (latestOsm.has(entry.paKey)) applyLatestOsm(entry, latestOsm.get(entry.paKey));
  setOsmSpinners();
  fig._bbox = figBbox;
  refitWhenSized(fig, [[figBbox[0], figBbox[1]], [figBbox[2], figBbox[3]]], { padding: 12 });
  heroMaps.push(fig);
  const btn = mapEl.parentElement.querySelector('.pa-osm-btn');
  btn?.addEventListener('click', (e) => { e.stopPropagation(); openPaOsmMenu(btn, entry); });
  btn?.addEventListener('mouseenter', (e) => e.stopPropagation());
  bindMapTarget(mapEl.closest('.pa-figure'), (duration) => { const [w, s, e, n] = fig._bbox; map.fitBounds([[w, s], [e, n]], { padding: mapOverlayPadding(24), maxZoom: 14, duration }); }, 'Zoom the main map to this boundary', 'figure');
}

// The fourth inset: the OSM figure's twin (same extent and size, boundary
// lines only) with every georeferenced gazette map of the PA warped under the
// lines. Maps join as each gazette's Allmaps lookup answers (see
// syncTimelineSwitch).
let georefFigure = null; // { map, layer, urls, ready, entry, fitted }
function initGeorefMap(contentEl, entry) {
  georefFigure = null;
  const mapEl = contentEl.querySelector('.pa-georef-map');
  if (!mapEl) return;
  const figBbox = figureMap?._bbox || entry.osmFigureBbox || entry.allmapsBbox || INDIA_BBOX;
  const ids = [...(entry.osmFeatureIds || []), ...(entry.osmRelationIds || []).map((id) => `relation/${id}`), ...(entry.osmEszIds || []), ...(entry.osmCoreIds || [])];
  const zone = osmPaZoneExpr();
  const base = { source: 'osm-pa', 'source-layer': OSM_PA_SOURCE_LAYER };
  const zoneIs = (...z) => ['all', ['in', ['get', '@id'], ['literal', ids]], ['match', zone, z, true, false]];
  const gm = new maplibregl.Map({
    container: mapEl,
    interactive: false,
    attributionControl: false,
    bounds: figBbox,
    fitBoundsOptions: { padding: 12, duration: 0 },
    style: {
      version: 8,
      sources: { 'osm-pa': { type: 'vector', url: `pmtiles://${OSM_PA_PMTILES_URL}` }, ocean: { type: 'vector', tiles: [OCEAN_TILES_URL], maxzoom: 14 }, frame: { type: 'geojson', data: EMPTY_FRAME } },
      layers: [
        { id: 'ground', type: 'background', paint: { 'background-color': FIGURE_COLORS.ground } },
        { id: 'ocean-fill', type: 'fill', source: 'ocean', 'source-layer': 'ocean', paint: { 'fill-color': OCEAN_COLOR } },
        { ...base, id: 'esz-line', type: 'line', filter: zoneIs('esz', 'esa'), paint: { 'line-color': FIGURE_COLORS.esz, 'line-width': 1.2, 'line-dasharray': [3, 2] } },
        { ...base, id: 'pa-line', type: 'line', filter: zoneIs('core', 'core-zone'), paint: { 'line-color': FIGURE_COLORS.core, 'line-width': 1.4 } },
        ...FRAME_LAYERS,
      ],
    },
  });
  gm._bbox = figBbox;
  refitWhenSized(gm, [[figBbox[0], figBbox[1]], [figBbox[2], figBbox[3]]], { padding: 12 });
  heroMaps.push(gm);
  const rec = { map: gm, layer: null, urls: new Set(), ready: false, entry, fitted: Boolean(entry.osmFigureBbox) };
  georefFigure = rec;
  const btn = mapEl.parentElement.querySelector('.pa-allmaps-btn');
  btn?.addEventListener('click', (e) => { e.stopPropagation(); openAllmapsMenu(btn, entry); });
  gm.on('load', () => {
    rec.layer = new WarpedMapLayer({ layerId: 'gazette-figure-maps', opacity: 1 });
    gm.addLayer(rec.layer, 'esz-line'); // under the boundary lines
    setGeorefOverlayVisible(georefOverlayVisible);
    rec.ready = true;
    syncGeorefFigure();
  });
}

let georefOverlayVisible = true;
function setGeorefOverlayVisible(visible) {
  georefOverlayVisible = visible;
  const gm = georefFigure?.map;
  if (gm?.getLayer('gazette-figure-maps')) gm.setLayoutProperty('gazette-figure-maps', 'visibility', visible ? 'visible' : 'none');
}

const ALLMAPS_LOGO_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2Z" fill="#fde68a" stroke="#2a2a2a" stroke-width="1.8" stroke-linejoin="round"/><path d="M9 4v14M15 6v14" stroke="#2a2a2a" stroke-width="1.5"/><circle cx="12" cy="11" r="2.2" fill="#d946ef" stroke="#2a2a2a" stroke-width="1.2"/></svg>';

// Where to align a notification's gazette map in Allmaps: the editor on the
// page already georeferenced (or the first likely map page), else the whole
// manifest.
function allmapsAlignUrl(n, state, entry) {
  const view = { bbox: entry.allmapsBbox || null, overlay: entry.georefOverlay || null };
  const pages = state.pages || [];
  const candidate = pages.find((p) => (n.gazetteMapPages || []).includes(p.page));
  const page = firstGeoreferencedPage(state) || candidate;
  if (page) return allmapsEditorUrl(state.manifestUrl, page.serviceId, view);
  return `https://editor.allmaps.org/images?${new URLSearchParams({ url: state.manifestUrl, 'bg-preset': 'osm', 'bg-url': ALLMAPS_BG_URL, bbox: allmapsBboxParam(view.bbox) })}`;
}

function allmapsMenuHtml(entry) {
  const rows = sortedNotifications(entry).map((n) => {
    const archiveId = archiveIdFromLink(n.notificationArchiveLink);
    if (!archiveId) return '';
    const state = gazetteStates.get(archiveId) || gazetteState(archiveId, (n.gazetteMapPages || []));
    const georefs = state ? warpableGeorefs(state) : [];
    const head = `${escapeHtml(formatNotificationDate(n.notificationDate))} · ${escapeHtml(NOTIFICATION_SHORT_LABEL[n.notificationStatus] || notificationTypeLabel(n.notificationStatus))}${n.orderNumber ? ` · ${escapeHtml(n.orderNumber)}` : ''}`;
    return `<div class="gazette-osm-menu-head">${head}</div>
      <a role="menuitem" href="${escapeHtml(allmapsAlignUrl(n, state, entry))}" target="_blank" rel="noopener">Align the map in Allmaps <small>${georefs.length ? `${georefs.length} georeferenced already: refine it` : 'Georeference the notification map'}</small></a>
      ${georefs.map((g) => `<a role="menuitem" href="${escapeHtml(allmapsViewerUrl(g))}" target="_blank" rel="noopener">View in Allmaps <small>${g.gcps} control points</small></a>`).join('')}
      <a role="menuitem" href="${escapeHtml(n.notificationArchiveLink)}" target="_blank" rel="noopener">View the notification <small>Gazette of India on archive.org</small></a>`;
  }).join('');
  return `<div class="gazette-osm-menu-head">Allmaps · ${escapeHtml(entry.name || '')}</div>
    <button type="button" role="menuitemcheckbox" aria-checked="${georefOverlayVisible}" data-overlay-toggle>${georefOverlayVisible ? 'Hide' : 'Show'} the gazette map overlay <small>on the gazette maps inset</small></button>
    ${rows || '<small class="pa-osm-none">No gazette is linked to this protected area yet.</small>'}`;
}

// With no georeferenced map yet, the Allmaps button opens a finder instead:
// a grid of the map pages detected in the latest notification's gazette, a
// "Show more" for the gazette's other pages, and "Scan older notifications"
// to carry on into the next gazette, and the next.
function paHasGeoreferencedMap(entry) {
  return (entry.notifications || []).some((n) => {
    const state = gazetteStates.get(archiveIdFromLink(n.notificationArchiveLink));
    return n.georeferencedMaps > 0 || (state && warpableGeorefs(state).length > 0);
  });
}

function openGazetteFinder(btn, entry) {
  const gazettes = sortedNotifications(entry).filter((n) => archiveIdFromLink(n.notificationArchiveLink));
  const menu = document.createElement('div');
  menu.className = 'gazette-osm-menu gazette-finder';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', `Find the gazette map of ${entry.name || 'this protected area'}`);
  menu.dataset.mapId = 'pa-allmaps';
  menu.innerHTML = `<div class="gazette-osm-menu-head">Find the map · ${escapeHtml(entry.name || '')}</div>
    <div class="gazette-finder-list"></div>
    <div class="gazette-finder-foot"><button type="button" class="gazette-maps-btn" data-finder-older></button></div>`;
  const list = menu.querySelector('.gazette-finder-list');
  const older = menu.querySelector('[data-finder-older]');
  let shown = 0;
  const syncFooter = () => {
    older.hidden = !gazettes.length;
    older.disabled = shown >= gazettes.length;
    older.textContent = shown >= gazettes.length ? 'No older notifications' : shown ? 'Scan older notifications' : 'Scan the latest notification';
  };
  const addNext = () => {
    const n = gazettes[shown++];
    if (!n) return;
    const sec = document.createElement('section');
    sec.className = 'gazette-finder-section';
    const label = `${formatNotificationDate(n.notificationDate)} · ${NOTIFICATION_SHORT_LABEL[n.notificationStatus] || notificationTypeLabel(n.notificationStatus)}${n.orderNumber ? ` · ${n.orderNumber}` : ''}`;
    sec.innerHTML = `<div class="gazette-finder-head"><span>${escapeHtml(label)}</span><a href="${escapeHtml(n.notificationArchiveLink)}" target="_blank" rel="noopener" title="The Gazette of India scan on archive.org">Gazette</a></div>${gazetteMapsPanelHtml(n, entry)}`;
    const panel = sec.querySelector('.gazette-maps');
    panel.hidden = false;
    panel.dataset.attached = 'true';
    panel.dataset.finder = 'true';
    list.append(sec);
    attachGazettePanel(panel);
    syncFooter();
    sec.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };
  if (!gazettes.length) list.innerHTML = '<small class="pa-osm-none">No gazette is linked to this protected area yet.</small>';
  else addNext();
  syncFooter();
  menu.addEventListener('click', (e) => {
    if (e.target.closest('[data-finder-older]')) { addNext(); return; }
    handleGazetteMapsClick(e);
  });
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const mw = Math.min(34 * 16, window.innerWidth - 16);
  menu.style.width = `${mw}px`;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))}px`;
  const top = Math.min(r.bottom + 4, window.innerHeight * 0.4);
  menu.style.top = `${top}px`;
  menu.style.maxHeight = `${window.innerHeight - top - 8}px`;
  osmMenuEl = menu;
  document.addEventListener('pointerdown', onOsmMenuOutside, true);
  document.addEventListener('keydown', onOsmMenuKey, true);
}

function openAllmapsMenu(btn, entry) {
  const reopen = osmMenuEl?.dataset.mapId !== 'pa-allmaps';
  closeOsmMenu();
  if (!reopen) return;
  if (!paHasGeoreferencedMap(entry)) return openGazetteFinder(btn, entry);
  const menu = document.createElement('div');
  menu.className = 'gazette-osm-menu';
  menu.setAttribute('role', 'menu');
  menu.dataset.mapId = 'pa-allmaps';
  menu.innerHTML = allmapsMenuHtml(entry);
  menu.querySelector('[data-overlay-toggle]').addEventListener('click', () => { setGeorefOverlayVisible(!georefOverlayVisible); closeOsmMenu(); });
  menu.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setTimeout(closeOsmMenu)));
  document.body.appendChild(menu);
  const r = btn.getBoundingClientRect();
  const mw = menu.offsetWidth;
  const mh = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${r.bottom + mh + 4 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4}px`;
  osmMenuEl = menu;
  document.addEventListener('pointerdown', onOsmMenuOutside, true);
  document.addEventListener('keydown', onOsmMenuKey, true);
  window.addEventListener('scroll', closeOsmMenu, true);
}

function syncGeorefFigure() {
  const rec = georefFigure;
  if (!rec?.ready || !rec.map.getStyle()) return;
  const added = [];
  for (const n of rec.entry.notifications || []) {
    const state = gazetteStates.get(archiveIdFromLink(n.notificationArchiveLink));
    if (!state) continue;
    for (const georef of warpableGeorefs(state)) {
      if (rec.urls.has(georef.annotationUrl)) continue;
      rec.urls.add(georef.annotationUrl);
      added.push(georef);
      rec.layer.addGeoreferenceAnnotationByUrl(georef.annotationUrl)
        .catch((err) => console.warn('Georeferenced map failed to load:', georef.annotationUrl, err));
    }
  }
  if (!added.length) return;
  rec.map.getContainer().closest('.pa-figure')?.classList.remove('is-empty');
  // No OSM boundary to frame: use the gazette maps' own extent.
  if (!rec.fitted) {
    const bs = added.map((g) => g.bbox).filter(Boolean);
    if (bs.length) {
      rec.fitted = true;
      const b = [Math.min(...bs.map((x) => x[0])), Math.min(...bs.map((x) => x[1])), Math.max(...bs.map((x) => x[2])), Math.max(...bs.map((x) => x[3]))];
      rec.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: 12, duration: 0 });
    }
  }
}

// Insets: all India filled with the PA's state outlined and only this PA's
// position -- once at national scale, once zoomed onto the state.
function initLocatorMaps(contentEl, entry) {
  const states = (Array.isArray(entry.state) ? entry.state : [entry.state]).filter(Boolean);
  const lgdNames = states.map(lgdStateName);
  if (entry.coordinateLongitude == null && !entry.osmFigureBbox) return;
  const loc = entry.coordinateLongitude != null
    ? [entry.coordinateLongitude, entry.coordinateLatitude]
    : [(entry.osmFigureBbox[0] + entry.osmFigureBbox[2]) / 2, (entry.osmFigureBbox[1] + entry.osmFigureBbox[3]) / 2];
  const boxes = states.map((st) => stateBboxByName.get(st)).filter(Boolean);
  const stateBox = boxes.length
    ? [Math.min(...boxes.map((b) => b[0])), Math.min(...boxes.map((b) => b[1])), Math.max(...boxes.map((b) => b[2])), Math.max(...boxes.map((b) => b[3]))]
    : INDIA_BBOX;
  const make = (el, box, padding, markerRadius) => {
    const bounds = [[box[0], box[1]], [box[2], box[3]]];
    const m = new maplibregl.Map({
      container: el,
      interactive: false,
      attributionControl: false,
      bounds,
      fitBoundsOptions: { padding, duration: 0 },
      style: {
        version: 8,
        sources: {
          states: { type: 'vector', tiles: [STATE_BOUNDARY_TILES_URL], minzoom: 0, maxzoom: 10 },
          ocean: { type: 'vector', tiles: [OCEAN_TILES_URL], maxzoom: 14 },
          pa: { type: 'geojson', data: { type: 'Feature', geometry: { type: 'Point', coordinates: loc } } },
          frame: { type: 'geojson', data: EMPTY_FRAME },
        },
        layers: [
          { id: 'bg', type: 'background', paint: { 'background-color': '#ffffff' } },
          { id: 'india', type: 'fill', source: 'states', 'source-layer': 'LGD_States', paint: { 'fill-color': '#bdb394' } },
          { id: 'ocean-fill', type: 'fill', source: 'ocean', 'source-layer': 'ocean', paint: { 'fill-color': OCEAN_COLOR } },
          { id: 'india-line', type: 'line', source: 'states', 'source-layer': 'LGD_States', paint: { 'line-color': '#fff', 'line-width': 0.5 } },
          { id: 'active-fill', type: 'fill', source: 'states', 'source-layer': 'LGD_States', filter: ['in', STATE_NAME_EXPR, ['literal', lgdNames]], paint: { 'fill-color': FIGURE_COLORS.pa, 'fill-opacity': 0.35 } },
          { id: 'active', type: 'line', source: 'states', 'source-layer': 'LGD_States', filter: ['in', STATE_NAME_EXPR, ['literal', lgdNames]], paint: { 'line-color': '#211d14', 'line-width': 1.4 } },
          ...FRAME_LAYERS,
          { id: 'marker', type: 'circle', source: 'pa', paint: { 'circle-radius': markerRadius, 'circle-color': '#b3392b', 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.2 } },
        ],
      },
    });
    refitWhenSized(m, bounds, { padding });
    heroMaps.push(m);
    return bounds;
  };
  const india = contentEl.querySelector('.pa-locator--india');
  const state = contentEl.querySelector('.pa-locator--state');
  if (india) {
    make(india, INDIA_BBOX, 2, 3.5);
    bindMapTarget(india, (duration) => map.flyTo({ ...INITIAL_VIEW, duration, essential: true }), 'Show all of India on the main map', 'india');
  }
  if (state) {
    const bounds = make(state, stateBox, 6, 4);
    bindMapTarget(state, (duration) => map.fitBounds(bounds, { padding: mapOverlayPadding(24), duration }), 'Zoom the main map to this state', 'state');
  }
}

function initHeroBackdrop(contentEl, entry, extras) {
  const host = contentEl.querySelector('.pa-hero');
  const $ = window.jQuery;
  if (!host || !$?.fn?.photoBackdrop) return;
  const own = entry.pageBanner || entry.image;
  const photos = own ? [{ src: commonsThumbnailUrl(own, HERO_PHOTO_WIDTH), title: entry.name || '', url: commonsFilePageUrl(own) }] : [];
  const galleries = extras.category ? [`https://commons.wikimedia.org/wiki/Category:${encodeURIComponent(extras.category.replace(/ /g, '_'))}`] : [];
  if (!photos.length && !galleries.length) { host.classList.add('is-plain'); return; }
  heroBackdropEl = host;
  $(host).photoBackdrop({ photos, galleries, maxPerGallery: 60, overlay: 'linear-gradient(rgba(10,14,10,.55), rgba(10,14,10,.35) 50%, rgba(10,14,10,.72))' });
}

async function loadHero(entry, contentEl) {
  const extras = entry.wikidataId ? await fetchWikidataExtras(entry.wikidataId) : { hindi: null, voyageUrl: null, category: null };
  if (!contentEl.isConnected) return; // another PA replaced this one
  // One row: the translation linked to the Wikidata item and ending in its
  // logo (or just the Wikidata logo when there's no translation), then the
  // Wikipedia, Wikivoyage and Commons logos.
  const hasHindi = Boolean(extras.hindi && extras.hindi !== entry.name);
  const ext = (href, key, label, inner = wikiLogoImg(key), cls = 'pa-hero-logo') => `<a class="${cls}" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="${label}" aria-label="${label}">${inner}</a>`;
  const commonsUrl = extras.category ? `https://commons.wikimedia.org/wiki/Category:${encodeURIComponent(extras.category.replace(/ /g, '_'))}`
    : (entry.pageBanner || entry.image) ? commonsFilePageUrl(entry.pageBanner || entry.image) : null;
  const links = [
    entry.wikidataUrl ? (hasHindi
      ? ext(entry.wikidataUrl, 'wikidata', 'View on Wikidata', `<span lang="hi">${escapeHtml(extras.hindi)}</span>${wikiLogoImg('wikidata')}`, 'pa-hero-hindi-link')
      : ext(entry.wikidataUrl, 'wikidata', 'View on Wikidata')) : (hasHindi ? `<span class="pa-hero-hindi-link" lang="hi">${escapeHtml(extras.hindi)}</span>` : ''),
    entry.enwikiUrl ? ext(entry.enwikiUrl, 'wikipedia', 'View on Wikipedia') : '',
    extras.voyageUrl ? ext(extras.voyageUrl, 'wikivoyage', 'Travel guide on Wikivoyage') : '',
    commonsUrl ? ext(commonsUrl, 'commons', 'Images on Wikimedia Commons') : '',
  ].join('');
  const linksEl = contentEl.querySelector('.pa-hero-links');
  if (linksEl && links) { linksEl.innerHTML = links; linksEl.hidden = false; }
  initHeroBackdrop(contentEl, entry, extras);
}

// Wikipedia summary fetched once per PA and cached, so reopening a PA's
// detail doesn't re-fetch it.
const excerptCache = new Map();

async function loadExcerpt(entry, cardEl) {
  if (!entry.enwikiUrl || !entry.wikidataId) return;
  let result = excerptCache.get(entry.wikidataId);
  if (result === undefined) {
    const title = decodeURIComponent(entry.enwikiUrl.split('/').pop());
    let summary = null;
    try {
      const res = await fetch(`${WIKIPEDIA_SUMMARY_API}${encodeURIComponent(title)}`);
      if (res.ok) summary = await res.json();
    } catch { /* leave summary null */ }
    result = summary ? { extract: summary.extract || '' } : null;
    excerptCache.set(entry.wikidataId, result);
  }
  const excerptEl = cardEl.querySelector('.pa-detail-excerpt');
  if (!excerptEl) return; // replaced by another PA before the fetch resolved
  const wrap = excerptEl.closest('.pa-hero-wiki');
  if (!result?.extract) { wrap.remove(); return; }
  excerptEl.innerHTML = `${escapeHtml(result.extract)} <a class="pa-excerpt-more" href="${entry.enwikiUrl}" target="_blank" rel="noopener">Wikipedia</a>`;
  const toggle = wrap.querySelector('.pa-hero-more');
  // Only offer "Read more" when the two-line preview actually truncates.
  toggle.hidden = excerptEl.scrollHeight <= excerptEl.clientHeight + 1;
  toggle.onclick = () => {
    const open = wrap.classList.toggle('is-expanded');
    toggle.setAttribute('aria-expanded', String(open));
    toggle.textContent = open ? 'Show less' : 'Read more';
  };
}

// An open group's body: its PAs as one flat list, largest first.
function groupBodyHtml(group) {
  return `<div class="pa-card-list">${sortEntriesByAreaDesc(group.entries).map(cardOuterHtml).join('')}</div>`;
}

// While a search is active every group is expanded, so all matches show;
// groups collapsed by hand during that search stay collapsed until the
// search text changes.
const collapsedWhileSearching = new Set();
const isGroupOpen = (key) => (searchTerm ? !collapsedWhileSearching.has(key) : openGroups[groupBy].has(key));

function groupRowHtml(group) {
  const isOpen = isGroupOpen(group.key);
  return `
    <div class="state-row${isOpen ? ' is-open' : ''}" data-group-row="${escapeHtml(group.key)}"${group.stateName ? ` data-state-row="${escapeHtml(group.stateName)}"` : ''}>
      ${groupHeaderHtml(group, isOpen)}
      <div class="state-row-body">${isOpen ? groupBodyHtml(group) : ''}</div>
    </div>`;
}

// Top-level groups currently open, per grouping -- survives re-renders
// (filter changes) and switching the grouping back and forth.
const openGroups = { state: new Set(), size: new Set(), type: new Set(), status: new Set() };
const openStates = openGroups.state;
// The PA whose detail is showing in the detail pane (null when it's closed).
let openDetailKey = null;
const accordionEl = document.getElementById('pa-accordion');
const detailPaneEl = document.getElementById('pa-detail-pane');
const detailPaneBodyEl = document.getElementById('pa-detail-pane-body');

function renderAccordion() {
  accordionEl.innerHTML = buildListGroups(filteredEntries).map(groupRowHtml).join('');
  markOpenCard();
  highlightCard(selectedWikidataId);
}

// Marks the list row(s) of the PA open in the detail pane.
function markOpenCard() {
  for (const el of accordionEl.querySelectorAll('.pa-card')) {
    const isOpen = el.dataset.paKey === openDetailKey;
    el.classList.toggle('is-open', isOpen);
    el.querySelector('.pa-card-row')?.setAttribute('aria-pressed', String(isOpen));
  }
}

function selectEntryOnMap(entry) {
  if (!entry.wikidataId || entry.coordinateLatitude == null) {
    clearSelection();
    zoomToEntry(entry); // its OSM boundary if mapped, else its state
    return;
  }
  zoomToEntry(entry);
  selectedWikidataId = entry.wikidataId;
  highlightCard(selectedWikidataId);
}

// Zooms the map to a selected PA: fits its OSM boundary's bbox
// (entry.osmBbox, from build-full-join.js) when it's mapped in OSM, else
// flies to its Wikidata point.
function zoomToEntry(entry) {
  if (entry.osmBbox) {
    const [w, s, e, n] = entry.osmBbox;
    map.fitBounds([[w, s], [e, n]], { padding: mapOverlayPadding(24), maxZoom: 14, duration: 800 });
  } else if (entry.coordinateLatitude != null && entry.coordinateLongitude != null) {
    focusFeature(entryToFeature(entry), { zoom: 10 });
  } else {
    // No location: frame its state rather than flying to 0,0.
    if (entry.state[0]) fitMapToState(entry.state[0], { force: true });
    return;
  }
  mapViewState = null; // no longer framing a whole state
  mapViewPa = entry.wikidataId;
}

// The open PA: the selected one, else the one still showing in the detail
// pane (a map click clears the selection but leaves the pane open).
function openPaKey() {
  if (selectedWikidataId) return selectedWikidataId;
  // A PA with no location still counts: zoomToEntry frames its state.
  return openDetailKey && entryByPaKey.has(openDetailKey) ? openDetailKey : null;
}

// While a PA is open, puts the map back on it if something (a state-header
// hover, another card's hover, a manual pan/zoom) has moved the view away.
// Returns whether there is an open PA.
function returnToOpenPa() {
  const key = openPaKey();
  if (!map || !key) return false;
  const entry = entryByPaKey.get(key);
  if (mapViewPa !== entry.wikidataId) zoomToEntry(entry);
  return true;
}

// Shows a PA in the detail pane between the list and the map (replacing
// whichever PA was there) and marks its list row.
function openPaDetail(paKey, { syncMap = true } = {}) {
  const entry = entryByPaKey.get(paKey);
  if (!entry) return;
  const freshContent = openDetailKey !== paKey || !detailPaneBodyEl.childElementCount;
  if (freshContent) {
    openDetailKey = paKey;
    // A fresh element per PA, so a late excerpt/mosaic fetch for a PA that's
    // since been replaced lands on a detached node rather than this one.
    const contentEl = document.createElement('div');
    contentEl.className = 'pa-detail-content';
    contentEl.innerHTML = detailBodyHtml(entry);
    clearTimelineMapLayers();
    detailPaneBodyEl.replaceChildren(contentEl);
    hydrateHowTo(contentEl);
    detailPaneBodyEl.scrollTop = 0;
    disposeHero();
    initFigureMap(contentEl, entry);
    initGeorefMap(contentEl, entry);
    initLocatorMaps(contentEl, entry);
    if (heroMaps.length) { startHeroFrames(); heroMaps.forEach((m) => m.on('load', updateHeroFrames)); }
    const view = { bbox: entry.allmapsBbox || null, overlay: entry.georefOverlay || null };
    contentEl.querySelectorAll('.pa-tl-item[data-archive-id]').forEach((item) => attachTimelineThumb(item, view));
    loadExcerpt(entry, contentEl);
    loadHero(entry, contentEl);
  }
  const wasHidden = detailPaneEl.hidden;
  detailPaneEl.hidden = false;
  markOpenCard();
  if (wasHidden && map) map.resize();
  if (syncMap) {
    selectEntryOnMap(entry);
    if (freshContent) applyHeroContext();
  }
  syncUrlHash();
}

function closePaDetail() {
  if (!openDetailKey && detailPaneEl.hidden) return;
  const entry = entryByPaKey.get(openDetailKey);
  openDetailKey = null;
  detailPaneEl.hidden = true;
  detailPaneBodyEl.replaceChildren();
  disposeHero();
  clearTimelineMapLayers();
  markOpenCard();
  if (map) map.resize();
  if (entry && selectedWikidataId === entry.wikidataId) clearSelection();
  // Back to the PA's state if its section is still expanded, else all of
  // India (dropping any state selection too).
  const parentState = entry?.state.find((st) => openStates.has(st));
  if (parentState) {
    selectState(parentState);
    const header = [...accordionEl.querySelectorAll('.state-row-header')].find((el) => el.dataset.state === parentState);
    if (header) header.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else if (selectedState) deselectState();
  else showIndiaView();
  syncUrlHash();
}

function toggleCard(cardEl) {
  const paKey = cardEl.dataset.paKey;
  if (paKey === openDetailKey) closePaDetail();
  else openPaDetail(paKey);
}

function toggleSearchCollapse(key) {
  if (collapsedWhileSearching.has(key)) collapsedWhileSearching.delete(key);
  else collapsedWhileSearching.add(key);
  renderAccordion();
}

function toggleGroup(key) {
  if (searchTerm) { toggleSearchCollapse(key); return; }
  const open = openGroups[groupBy];
  if (open.has(key)) open.delete(key);
  else open.add(key);
  renderAccordion();
}

function toggleState(stateName) {
  if (searchTerm) { toggleSearchCollapse(stateName); return; }
  if (openStates.has(stateName)) {
    openStates.delete(stateName);
    if (stateName === selectedState) deselectState();
  } else {
    openStates.add(stateName);
    selectState(stateName);
  }
  renderAccordion();
}

// Opens a PA's state section(s), scrolls to its card, and shows its detail
// in the detail pane -- used when a map marker is clicked (the marker's own
// click handler already selected the PA and fitted its state, so map sync is
// skipped here).
function revealCard(paKey) {
  const entry = entryByPaKey.get(paKey);
  if (!entry) return;
  let changed = false;
  for (const key of groupKeysForEntry(entry)) {
    if (!openGroups[groupBy].has(key)) { openGroups[groupBy].add(key); changed = true; }
    if (collapsedWhileSearching.delete(key)) changed = true;
  }
  if (changed) renderAccordion();
  openPaDetail(paKey, { syncMap: false });
  const cardEl = [...accordionEl.querySelectorAll('.pa-card')].find((el) => el.dataset.paKey === paKey);
  cardEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// Bumped on every card hover enter/leave, so a PA focus waiting on a state
// fit (see onCardHoverEnter) is dropped if the pointer has moved on.
let cardHoverToken = 0;

// Hovering a PA card first makes sure the map is showing the card's state --
// fitting to it if the map is elsewhere (e.g. the pointer came straight from
// another state's header), or letting a fit to it that's still animating
// finish -- and only then pans to the PA and shows its name badge, so the PA
// focus doesn't cut the state fit short.
function onCardHoverEnter(cardEl) {
  // Coming back to the open PA's card brings it back into view.
  if (cardEl.dataset.paKey === openPaKey()) {
    returnToOpenPa();
    return;
  }
  // Works while a PA is open too: leaving the list goes back to it (see
  // resetMapAfterStateHover / returnToOpenPa).
  const entry = entryByPaKey.get(cardEl.dataset.paKey);
  if (!entry) return;
  const token = ++cardHoverToken;
  // Fit the PA's state into view (whatever the list is grouped by), then
  // highlight the PA's marker and OSM boundary within it.
  const stateName = cardEl.closest('.state-row')?.dataset.stateRow || entry.state[0];
  const highlight = () => {
    if (token !== cardHoverToken) return;
    if (entry.coordinateLatitude != null) setActivePaMarker(entry.wikidataId);
    setOsmPaHover(entryOsmFeatureId(entry));
    if (searchTerm) setSearchHoverFocus(entry);
  };
  if (stateName) {
    clearTimeout(stateHoverTimer); // a header hover's pending fit is superseded
    setActiveStateOutline(stateName);
    if (mapViewState !== stateName) fitMapToState(stateName, { force: true });
  }
  if (map.isMoving()) map.once('moveend', highlight);
  else highlight();
}

function onCardHoverLeave() {
  cardHoverToken += 1;
  setActivePaMarker(null); // falls back to the selected PA's marker, if any
  setOsmPaHover(null);
  setSearchHoverFocus(null);
  setActiveStateOutline(selectedState);
}

// The selected state: the most recently expanded accordion state, or one
// clicked on the map. It stays outlined (with the rest of the map masked)
// until it's collapsed or the map is clicked outside every state. Hovering
// another state's header previews that state, then falls back to this one.
let selectedState = null;

// Hovering a state header highlights that state over the all-India view.
// Debounced so sweeping the pointer down the list doesn't fly the map
// through every state on the way.
let stateHoverTimer = null;
// Set once a state hover has moved the map, so leaving the list knows to
// put the selected state's (or the all-India) view back.
let stateHoverMovedMap = false;
// The state the map was last fitted to (null once it's been moved to some
// other view: all-India, or a filter-driven fit), so a PA card hover knows
// whether it has to bring its state into view first.
let mapViewState = null;
// The PA the map was last zoomed to with zoomToEntry (null once the view has
// moved elsewhere), so leaving the list or re-hovering the selected card can
// put the selected PA back in view.
let mapViewPa = null;

function selectState(stateName) {
  clearTimeout(stateHoverTimer);
  selectedState = stateName;
  setActiveStateOutline(stateName);
  fitMapToState(stateName, { force: true });
  stateHoverMovedMap = false; // the map is where the selection wants it
}

function deselectState() {
  clearTimeout(stateHoverTimer);
  selectedState = null;
  stateHoverMovedMap = false;
  setActiveStateOutline(null);
  if (map) map.flyTo({ ...INITIAL_VIEW, duration: 500, essential: true });
  mapViewState = null;
  mapViewPa = null;
}

// LGD (upper-case) state name -> the dashboard's name for it, over every
// state any PA lists (filtered or not).
function dashboardStateName(lgdName) {
  for (const entry of paEntries) {
    for (const state of entry.state) if (lgdStateName(state) === lgdName) return state;
  }
  return null;
}

// Map click: on a state, switch the selection (and the expanded accordion
// row) to it and zoom to it -- re-zooming if it's already selected; outside
// every state, collapse and clear the selected state.
function onMapStateClick(e) {
  const hit = map.queryRenderedFeatures(e.point, { layers: ['state-boundaries-mask'] })[0];
  const lgdName = hit ? String(hit.properties.STNAME || '').toUpperCase() : '';
  if (!lgdName) {
    if (!selectedState) return;
    openStates.delete(selectedState);
    deselectState();
    renderAccordion();
    return;
  }
  // States with no PAs in the dataset have no accordion row, but can still
  // be selected on the map under their LGD name.
  const stateName = dashboardStateName(lgdName) || lgdName;
  if (stateName === selectedState) {
    // Already selected: just zoom back to it (the user may have panned away).
    fitMapToState(stateName, { force: true });
    stateHoverMovedMap = false;
  } else {
    if (selectedState) openStates.delete(selectedState);
    openStates.add(stateName);
    selectState(stateName);
    renderAccordion();
  }
  const header = [...accordionEl.querySelectorAll('.state-row-header')].find((el) => el.dataset.state === stateName);
  if (header) header.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// `force` is for an explicit state selection, which should move the map even
// while a PA is selected; a hover preview never yanks the map away from one.
function fitMapToState(stateName, { force = false } = {}) {
  if (!map || (selectedWikidataId && !force)) return;
  let bounds = stateBoundaryBounds(stateName);
  if (!bounds) {
    // No boundary polygon for this name (e.g. "Unspecified state") -- fall
    // back to the extent of its PA markers.
    const entries = buildStateGroups(filteredEntries).get(stateName) || [];
    bounds = new maplibregl.LngLatBounds();
    for (const entry of entries) {
      if (entry.coordinateLatitude == null) continue;
      bounds.extend([entry.coordinateLongitude, entry.coordinateLatitude]);
    }
    if (bounds.isEmpty()) return;
  }
  clearTimeout(fitBoundsTimer); // a pending filter-driven fit would undo this one
  map.fitBounds(bounds, { padding: mapOverlayPadding(24), maxZoom: 9, duration: 500 });
  mapViewState = stateName;
  mapViewPa = null;
  stateHoverMovedMap = true;
}

// fitBounds padding that clears the map's overlays -- the Layers control
// (top-right) and the attribution box (bottom) -- so a fitted state isn't
// hidden under them. Each side gets `base` plus whatever an overlay
// pinned to that edge covers.
function mapOverlayPadding(base) {
  const mapRect = map.getContainer().getBoundingClientRect();
  const pad = { top: base, bottom: base, left: base, right: base };
  const overlays = [
    document.getElementById('map-layer-control'),
    map.getContainer().querySelector('.maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib'),
    map.getContainer().querySelector('.maplibregl-ctrl-bottom-left .maplibregl-ctrl-attrib'),
  ];
  for (const el of overlays) {
    if (!el || !el.offsetParent) continue;
    const r = el.getBoundingClientRect();
    const fromTop = r.bottom - mapRect.top;
    const fromBottom = mapRect.bottom - r.top;
    if (fromTop < mapRect.height / 2) pad.top = Math.max(pad.top, fromTop + base);
    else if (fromBottom < mapRect.height / 2) pad.bottom = Math.max(pad.bottom, fromBottom + base);
  }
  // fitBounds can't fit if padding leaves no room; give up the extra then.
  if (pad.top + pad.bottom >= mapRect.height - 40) { pad.top = base; pad.bottom = base; }
  if (pad.left + pad.right >= mapRect.width - 80) { pad.left = base; pad.right = base; }
  return pad;
}

// Close/reopen the Finder beside the map. Its close button shrinks it to
// its header bar (the map takes the full width); clicking that bar reopens
// it -- the same pattern as the page rows (see initRows).
function initMapDock() {
  const dock = document.getElementById('map-dock');
  const toggle = document.getElementById('map-dock-toggle');
  const header = dock?.querySelector('.map-dock-header');
  if (!dock || !toggle || !header) return;
  // Hidden, the close button is visually hidden but stays focusable as the
  // keyboard way to reopen it.
  const setHidden = (hidden) => {
    dock.classList.toggle('is-hidden', hidden);
    toggle.setAttribute('aria-expanded', String(!hidden));
    toggle.setAttribute('aria-label', hidden ? 'Open the finder' : 'Close the finder');
    toggle.title = hidden ? '' : 'Close';
    if (map) map.resize();
  };
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setHidden(!dock.classList.contains('is-hidden'));
  });
  header.addEventListener('click', () => { if (dock.classList.contains('is-hidden')) setHidden(false); });
}

// Group by State / Size / Type above the Finder list; remembered per browser.
function initGroupBy() {
  const control = document.getElementById('group-by');
  if (!control) return;
  try {
    const stored = localStorage.getItem(GROUP_BY_KEY);
    if (['state', 'size', 'type', 'status'].includes(stored)) groupBy = stored;
  } catch { /* storage unavailable */ }
  const sync = () => {
    for (const btn of control.querySelectorAll('[data-group-by]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.groupBy === groupBy));
    }
  };
  sync();
  control.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-group-by]');
    if (!btn || btn.dataset.groupBy === groupBy) return;
    groupBy = btn.dataset.groupBy;
    try { localStorage.setItem(GROUP_BY_KEY, groupBy); } catch { /* ignore */ }
    sync();
    renderAccordion();
    if (openDetailKey) revealCard(openDetailKey);
  });
}

// One floating tooltip for every group progress bar in the Finder list,
// showing the bar's per-status area breakdown (its data-tip).
function initListTooltip() {
  const tip = document.createElement('div');
  tip.className = 'list-tip';
  tip.setAttribute('role', 'tooltip');
  tip.hidden = true;
  document.body.appendChild(tip);
  const show = (bar) => {
    tip.innerHTML = bar.dataset.tip;
    tip.hidden = false;
    const r = bar.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    let left = r.right - t.width;
    left = Math.max(8, Math.min(left, window.innerWidth - t.width - 8));
    let top = r.bottom + 6;
    if (top + t.height > window.innerHeight - 8) top = r.top - t.height - 6;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  };
  accordionEl.addEventListener('mouseover', (e) => {
    const bar = e.target.closest('.area-bar-wrap')?.querySelector('.area-bar');
    if (bar) show(bar);
  });
  accordionEl.addEventListener('mouseout', (e) => {
    const wrap = e.target.closest('.area-bar-wrap');
    if (wrap && !wrap.contains(e.relatedTarget)) tip.hidden = true;
  });
  accordionEl.addEventListener('scroll', () => { tip.hidden = true; }, true);
  document.getElementById('map-dock-body')?.addEventListener('scroll', () => { tip.hidden = true; });
}

// Flies to the all-India view for a state-header hover (unless the map is
// already there); leaving the list puts the open PA / selected state back.
function showIndiaView() {
  if (!map) return;
  const atIndia = !mapViewState && !mapViewPa
    && Math.abs(map.getZoom() - INITIAL_VIEW.zoom) < 0.05
    && map.getCenter().distanceTo(maplibregl.LngLat.convert(INITIAL_VIEW.center)) < 20000;
  if (!atIndia) map.flyTo({ ...INITIAL_VIEW, duration: 500, essential: true });
  mapViewState = null;
  mapViewPa = null;
  stateHoverMovedMap = true;
}

function resetMapAfterStateHover() {
  clearTimeout(stateHoverTimer);
  if (!map) return;
  // While a PA is open, the map always goes back to it.
  if (returnToOpenPa()) {
    stateHoverMovedMap = false;
    return;
  }
  if (!stateHoverMovedMap) return;
  if (selectedState) {
    fitMapToState(selectedState);
  } else {
    map.flyTo({ ...INITIAL_VIEW, duration: 500, essential: true });
    mapViewState = null;
    mapViewPa = null;
  }
  stateHoverMovedMap = false;
}

function initAccordionEvents() {
  accordionEl.addEventListener('click', (e) => {
    const row = e.target.closest('.pa-card-row');
    if (row) {
      const card = row.closest('.pa-card');
      if (card) toggleCard(card);
      return;
    }
    const header = e.target.closest('.state-row-header');
    if (!header) return;
    if (header.dataset.state) toggleState(header.dataset.state);
    else toggleGroup(header.dataset.group);
  });
  accordionEl.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.pa-card-row');
    if (row && e.target === row) {
      e.preventDefault();
      toggleCard(row.closest('.pa-card'));
    }
  });
  detailPaneEl.addEventListener('keydown', handleTimelineTabsKey);
  detailPaneEl.addEventListener('click', (e) => { if (e.target.closest('.pa-detail-pane-close')) { closePaDetail(); return; } if (!handleTimelineTabsClick(e) && !handleTimelineToggleClick(e) && !handleCoordTableClick(e)) handleGazetteMapsClick(e); });
  // mouseenter/mouseleave don't bubble, so delegation uses mouseover/mouseout
  // with a relatedTarget check to only fire once per card boundary crossing.
  accordionEl.addEventListener('mouseover', (e) => {
    const stateHeader = e.target.closest('.state-row-header[data-state]');
    if (stateHeader && !stateHeader.contains(e.relatedTarget)) {
      // Highlight the state as if selected, over the all-India view --
      // except the selected state's own header, which leaves the map on it
      // (clicking a header re-renders the list, so this fires again right
      // after the click has fitted the map to the newly selected state).
      clearTimeout(stateHoverTimer);
      setActiveStateOutline(stateHeader.dataset.state, { hover: true });
      if (stateHeader.dataset.state !== selectedState) stateHoverTimer = setTimeout(showIndiaView, 150);
    }
    const card = e.target.closest('.pa-card');
    if (card && !card.contains(e.relatedTarget)) onCardHoverEnter(card);
  });
  accordionEl.addEventListener('mouseout', (e) => {
    const stateHeader = e.target.closest('.state-row-header[data-state]');
    if (stateHeader && !stateHeader.contains(e.relatedTarget)) {
      clearTimeout(stateHoverTimer);
      setActiveStateOutline(selectedState);
    }
    const card = e.target.closest('.pa-card');
    if (card && !card.contains(e.relatedTarget)) onCardHoverLeave();
  });
  // mouseleave on the accordion itself fires once, when the pointer exits the list.
  accordionEl.addEventListener('mouseleave', resetMapAfterStateHover);
}

function anyDocFiltersActive() {
  return DOC_AVAILABILITY_FIELDS.some((field) => docAvailabilityFilters[field.key]);
}

function anyFiltersActive() {
  return !!searchTerm || !!paTypeFilter || !!paStateFilter || anyDocFiltersActive();
}

// Keeps the combined result-count/clear-filters control and the "Data
// filters" toggle's active-count badge in sync with the current filter
// state, so the clear button only appears once there's something to clear.
function updateFilterStatusUi() {
  document.getElementById('reset-filters').hidden = !anyFiltersActive();
  const docActiveCount = DOC_AVAILABILITY_FIELDS.filter((field) => docAvailabilityFilters[field.key]).length;
  const badge = document.getElementById('data-filters-badge');
  badge.hidden = docActiveCount === 0;
  badge.textContent = docActiveCount || '';
}

// Mapping progress below the map, over the PAs passing the current filters:
// - ESZ maps georeferenced: PAs with an ESZ notification whose gazette has
//   at least one map georeferenced in Allmaps (counts from build:gazette-maps);
// - Digitized on OSM: PAs linked to an OSM boundary.
function setProgress(prefix, done, total, desc) {
  const pct = total ? (done / total) * 100 : 0;
  document.getElementById(`progress-${prefix}-value`).textContent = total ? `${pct.toFixed(pct > 0 && pct < 1 ? 1 : 0)}%` : '–';
  const bar = document.getElementById(`progress-${prefix}-bar`);
  bar.setAttribute('aria-valuenow', pct.toFixed(1));
  bar.querySelector('.mapping-progress-fill').style.width = `${pct}%`;
  document.getElementById(`progress-${prefix}-desc`).textContent = desc;
}

function renderMappingProgress() {
  const fmt = (n) => n.toLocaleString();
  const notified = filteredEntries.filter((e) => e.notifications.length > 0);
  const withMaps = notified.filter((e) => e.notifications.some((n) => n.gazetteMaps > 0));
  const georeferenced = notified.filter((e) => e.notifications.some((n) => n.georeferencedMaps > 0));
  setProgress('georef', georeferenced.length, notified.length,
    `${fmt(georeferenced.length)} of ${fmt(notified.length)} protected areas with an ESZ notification · `
    + `${fmt(withMaps.length)} have map images found in their gazette`);
  const onOsm = filteredEntries.filter(entryHasBoundaryData);
  setProgress('osm', onOsm.length, filteredEntries.length,
    `${fmt(onOsm.length)} of ${fmt(filteredEntries.length)} protected areas have an OSM boundary linked by Wikidata ID`);
  document.getElementById('mapping-progress-scope').textContent = anyFiltersActive()
    ? 'For the protected areas matching the current filters.'
    : 'For all protected areas in the dashboard.';
}

function applyFilters() {
  filteredEntries = computeFilteredEntries();
  renderAccordion();
  updateMapFilter();
  renderMappingProgress();
  document.getElementById('result-count').textContent =
    `${filteredEntries.length.toLocaleString()} of ${paEntries.length.toLocaleString()} protected areas`;
  updateFilterStatusUi();
}

function csvEscape(value) {
  const s = value == null ? '' : String(value);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function exportFilteredCsv() {
  const columns = ['moefSNo', 'state', 'protectedAreaName', 'protectedAreaType', 'notificationStatus', 'notificationDate', 'orderNumber', 'notificationPdfLink', 'notificationArchiveLink', 'wikidataId'];
  const rows = [columns.join(',')];
  for (const r of flattenEntriesToRows(filteredEntries)) {
    rows.push(columns.map((c) => csvEscape(r[c])).join(','));
  }
  const blob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'esz-notifications-filtered.csv';
  a.click();
  URL.revokeObjectURL(url);
}

// Union of PA types across all joined entries, so the dropdown covers types
// even when a PA has no notification record.
function collectProtectedAreaTypes() {
  const types = new Set();
  for (const entry of paEntries) if (entry.protectedAreaType) types.add(entry.protectedAreaType);
  return [...types].sort();
}

// Nationwide count per type (unaffected by the current filters -- these
// label the dropdown's own options, not a live filtered result), keyed by
// UNSPECIFIED_TYPE for entries with no protectedAreaType at all.
function collectProtectedAreaTypeCounts() {
  const counts = new Map();
  for (const entry of paEntries) {
    const key = entry.protectedAreaType || UNSPECIFIED_TYPE;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function setPaTypeFilter(value) {
  paTypeFilter = value;
  applyFilters();
  renderQaList();
  renderNoCoordList();
}

function initTypeFilter() {
  const select = document.getElementById('pa-type-filter');
  const counts = collectProtectedAreaTypeCounts();
  select.querySelector('option[value=""]').textContent = `All types (${paEntries.length.toLocaleString()})`;
  for (const type of collectProtectedAreaTypes()) {
    const opt = document.createElement('option');
    opt.value = type;
    opt.textContent = `${type} (${(counts.get(type) || 0).toLocaleString()})`;
    select.appendChild(opt);
  }
  if (counts.has(UNSPECIFIED_TYPE)) {
    const opt = document.createElement('option');
    opt.value = UNSPECIFIED_TYPE;
    opt.textContent = `Unspecified type (${counts.get(UNSPECIFIED_TYPE).toLocaleString()})`;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => setPaTypeFilter(select.value));
}

// Same idea as collectProtectedAreaTypes, but flattening each entry's `state`
// array (a few PAs span multiple states).
function collectStates() {
  const states = new Set();
  for (const entry of paEntries) for (const s of entry.state) states.add(s);
  return [...states].sort();
}

// Nationwide count per state (a PA spanning multiple states counts once
// toward each), keyed by UNSPECIFIED_STATE for entries with no state at all.
function collectStateCounts() {
  const counts = new Map();
  for (const entry of paEntries) {
    const states = entry.state.length ? entry.state : [UNSPECIFIED_STATE];
    for (const s of states) counts.set(s, (counts.get(s) || 0) + 1);
  }
  return counts;
}

function setPaStateFilter(value) {
  paStateFilter = value;
  applyFilters();
  renderQaList();
  renderNoCoordList();
}

function initStateFilter() {
  const select = document.getElementById('pa-state-filter');
  const counts = collectStateCounts();
  select.querySelector('option[value=""]').textContent = `All states (${paEntries.length.toLocaleString()})`;
  for (const state of collectStates()) {
    const opt = document.createElement('option');
    opt.value = state;
    opt.textContent = `${state} (${(counts.get(state) || 0).toLocaleString()})`;
    select.appendChild(opt);
  }
  if (counts.has(UNSPECIFIED_STATE)) {
    const opt = document.createElement('option');
    opt.value = UNSPECIFIED_STATE;
    opt.textContent = `Unspecified state (${counts.get(UNSPECIFIED_STATE).toLocaleString()})`;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => setPaStateFilter(select.value));
}

function initDownloadDropdown() {
  const dropdown = document.getElementById('download-dropdown');
  const toggle = document.getElementById('download-toggle');
  const closeDropdown = () => {
    dropdown.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
  };
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = dropdown.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', String(isOpen));
  });
  dropdown.querySelectorAll('.dropdown-item').forEach((item) => {
    item.addEventListener('click', closeDropdown);
  });
  document.addEventListener('click', (e) => {
    if (!dropdown.contains(e.target)) closeDropdown();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDropdown();
  });
}

// Injects the same doc-link icons used in the notification history rows
// (see DOC_ICON) into the Advanced Search filter labels, so the two stay in
// sync from one definition instead of duplicating SVG markup in the HTML.
function initDocFilterIcons() {
  document.querySelectorAll('[data-doc-icon]').forEach((field) => {
    const icon = DOC_ICON[field.dataset.docIcon];
    const holder = field.querySelector('.doc-filter-icon');
    if (icon && holder) holder.innerHTML = icon;
  });
}

function initDocAvailabilityFilters() {
  initDocFilterIcons();
  for (const field of DOC_AVAILABILITY_FIELDS) {
    const select = document.getElementById(field.selectId);
    const availableCount = paEntries.filter(field.check).length;
    const missingCount = paEntries.length - availableCount;
    select.querySelector('option[value=""]').textContent = `Any (${paEntries.length.toLocaleString()})`;
    select.querySelector('option[value="available"]').textContent = `Available (${availableCount.toLocaleString()})`;
    select.querySelector('option[value="missing"]').textContent = `Missing (${missingCount.toLocaleString()})`;
    docAvailabilityFilters[field.key] = select.value;
    select.addEventListener('change', () => {
      docAvailabilityFilters[field.key] = select.value;
      applyFilters();
    });
  }
}

function resetDocAvailabilityFilters() {
  for (const field of DOC_AVAILABILITY_FIELDS) {
    document.getElementById(field.selectId).value = '';
    docAvailabilityFilters[field.key] = '';
  }
}

// The "Data filters" toggle button opens/closes the advanced-search-panel
// (doc-availability filters + nested Edit data QA lists), which is a plain
// hidden <div> rather than a <details> so the toggle can live in the
// combined toolbar-status-group instead of an inline <summary>.
function initDataFiltersToggle() {
  const toggle = document.getElementById('data-filters-toggle');
  const panel = document.getElementById('advanced-search-panel');
  toggle.addEventListener('click', () => {
    const willOpen = panel.hidden;
    panel.hidden = !willOpen;
    toggle.setAttribute('aria-expanded', String(willOpen));
  });
}

function initFilterEvents() {
  const searchInput = document.getElementById('filter-search');
  searchInput.addEventListener('input', () => {
    searchTerm = searchInput.value.trim().toLowerCase();
    collapsedWhileSearching.clear();
    applyFilters();
  });
  document.getElementById('reset-filters').addEventListener('click', () => {
    searchInput.value = '';
    searchTerm = '';
    document.getElementById('pa-type-filter').value = '';
    paTypeFilter = '';
    document.getElementById('pa-state-filter').value = '';
    paStateFilter = '';
    resetDocAvailabilityFilters();
    applyFilters();
    renderQaList();
    renderNoCoordList();
  });
  document.getElementById('export-filtered').addEventListener('click', exportFilteredCsv);
}

// Each page row (intro, stats, explorer -- see .row in index.html) has an
// expanded and a collapsed state. Collapsed rows keep a compact view rather
// than disappearing; the choice is remembered per browser.
const ROW_STATE_KEY = 'esz-dashboard-collapsed-rows';

function initRows() {
  // Rows start collapsed; a stored choice from an earlier visit overrides that.
  let collapsed = {};
  try { collapsed = JSON.parse(localStorage.getItem(ROW_STATE_KEY)) || {}; } catch { /* storage unavailable */ }

  const setRow = (row, isCollapsed) => {
    row.classList.toggle('is-collapsed', isCollapsed);
    // Collapsed, the close button is visually hidden (the whole row reopens
    // on click) but stays focusable as the keyboard way back in.
    const toggle = row.querySelector('.row-toggle');
    toggle.setAttribute('aria-expanded', String(!isCollapsed));
    toggle.setAttribute('aria-label', isCollapsed ? 'Open this section' : 'Close this section');
    toggle.title = isCollapsed ? '' : 'Close';
  };

  // Clicks on these keep their own behaviour instead of toggling the row.
  const INTERACTIVE = 'a, button:not(.row-toggle), input, select, textarea, summary, label, [role="button"], .dropdown-menu';

  document.querySelectorAll('.row[data-row]').forEach((row) => {
    const key = row.dataset.row;
    setRow(row, collapsed[key] ?? true);

    const toggleRow = () => {
      const next = !row.classList.contains('is-collapsed');
      setRow(row, next);
      collapsed[key] = next;
      try { localStorage.setItem(ROW_STATE_KEY, JSON.stringify(collapsed)); } catch { /* ignore */ }
    };

    // Expanded, only the close button collapses the row; collapsed, a click
    // anywhere on it (outside its own links/buttons) opens it again.
    row.addEventListener('click', (e) => {
      if (e.target.closest('.row-toggle')) { toggleRow(); return; }
      if (e.target.closest(INTERACTIVE)) return;
      if (row.classList.contains('is-collapsed')) toggleRow();
    });
  });
}

function renderEszIntro() {
  const el = document.getElementById('esz-intro');
  if (el) el.innerHTML = ESZ_INTRO_HTML;
}

async function main() {
  initRows();
  initMapDock();
  initGroupBy();
  initListTooltip();
  renderEszIntro();
  initSourceStatus().catch((err) => console.error(err));
  await loadData();
  initTypeFilter();
  initStateFilter();
  initDocAvailabilityFilters();
  initDataFiltersToggle();
  renderHeroStats();
  initHeroStatModals();
  initHowToModal();
  renderQaList();
  renderNoCoordList();
  initCopyQaList();
  initCopyQaQuickstatements();
  initQaModeToggle();
  initQaSearch();
  initHideMatchedToggle();
  initQaTableInteractions();
  initAtlasLink();
  initMap();
  initPaPointsLayerToggle();
  initEszLayerToggle();
  initWildlifeReserveLayerToggle();
  initOsmPaLayerToggle();
  initNotificationMapsLayerToggle();
  initBasemapSwitch();
  initAccordionEvents();
  applyFilters();
  initFilterEvents();
  initDownloadDropdown();
}

main().catch((err) => {
  console.error(err);
  document.querySelector('main').insertAdjacentHTML('afterbegin', `<p style="color:#d03b3b">Failed to load dashboard data: ${err.message}</p>`);
});
