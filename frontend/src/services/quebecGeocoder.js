/**
 * quebecGeocoder.js
 * Searches for cities, towns, villages, and municipalities strictly within Quebec.
 * Primary source: Natural Resources Canada Geographical Names Service (province=24).
 * Fallback source: OpenStreetMap Nominatim strictly filtered to Quebec state & bounding box.
 */

export const QUEBEC_BOUNDS = Object.freeze({
  minLon: -79.7625,
  maxLon: -57.1055,
  minLat: 44.9913,
  maxLat: 62.5825
});

const GEONAMES_ENDPOINT = 'https://geogratis.gc.ca/services/geoname/en/geonames.json';
const NOMINATIM_ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const GEONAMES_CONCISE_CODES = 'CITY,TOWN,VILL,MUN,UNP';

const TYPE_PRIORITY = Object.freeze({
  ADDR: 1,
  CITY: 2,
  TOWN: 3,
  MUN: 4,
  VILL: 5,
  ROAD: 6,
  UNP: 7
});

const TYPE_LABELS = Object.freeze({
  ADDR: 'Address',
  ROAD: 'Street',
  CITY: 'City',
  TOWN: 'Town',
  MUN: 'Municipality',
  VILL: 'Village',
  UNP: 'Community'
});

const TYPE_ZOOM = Object.freeze({
  ADDR: 17,
  ROAD: 15,
  CITY: 12,
  TOWN: 13,
  MUN: 13,
  VILL: 13.5,
  UNP: 14
});

const ADDRESS_ROAD_KEYWORDS = /\b(rue|chemin|ch\.?|avenue|ave?\.?|boulevard|boul\.?|rang|route|rte\.?|montee|allee|place|impasse|cote|croissant|terrasse|drive|dr\.?|road|rd\.?|street|st\.?|lane|way)\b/i;

/**
 * Heuristic to detect whether a query looks like a street address rather than a bare town/city name.
 * @param {string} query
 * @returns {boolean}
 */
export function isAddressLikeQuery(query) {
  const norm = normalizeSearchText(query);
  if (!norm) return false;
  if (/^\d+\s+\S/.test(norm) || /\b\d+[a-z]?\b/.test(norm)) return true;
  if (norm.includes(',')) return true;
  return ADDRESS_ROAD_KEYWORDS.test(norm);
}

const NOMINATIM_PLACE_TYPES = new Set([
  'city',
  'town',
  'village',
  'municipality',
  'hamlet',
  'suburb',
  'borough',
  'administrative'
]);

/**
 * Normalize text for accent-insensitive comparison.
 * @param {string} text
 * @returns {string}
 */
export function normalizeSearchText(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Verify coordinates fall within Quebec's geographic bounds.
 * @param {number} lon
 * @param {number} lat
 * @returns {boolean}
 */
export function isQuebecCoordinate(lon, lat) {
  return (
    Number.isFinite(lon) &&
    Number.isFinite(lat) &&
    lon >= QUEBEC_BOUNDS.minLon &&
    lon <= QUEBEC_BOUNDS.maxLon &&
    lat >= QUEBEC_BOUNDS.minLat &&
    lat <= QUEBEC_BOUNDS.maxLat
  );
}

/**
 * Extract a clean region/MRC label from Geogratis `location` string (e.g. "Magog; Memphrémagog" -> "Memphrémagog, QC").
 * @param {string} location
 * @param {string} name
 * @returns {string}
 */
function formatGeogratisRegion(location, name) {
  if (!location || typeof location !== 'string') return 'Québec';
  const parts = location
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return 'Québec';
  const last = parts[parts.length - 1];
  if (normalizeSearchText(last) === normalizeSearchText(name)) {
    return 'Québec';
  }
  return `${last}, QC`;
}

/**
 * Convert raw Geogratis items into normalized place records.
 * @param {Array} items
 * @returns {Array}
 */
export function parseGeogratisItems(items) {
  if (!Array.isArray(items)) return [];
  const parsed = [];
  for (const item of items) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const lat = Number(item?.latitude);
    const lon = Number(item?.longitude);
    const code = item?.concise?.code || 'TOWN';
    if (!name || !isQuebecCoordinate(lon, lat)) continue;
    if (!TYPE_PRIORITY[code]) continue;
    parsed.push({
      id: `geo:${item.id || `${name}:${lat.toFixed(4)},${lon.toFixed(4)}`}`,
      name,
      region: formatGeogratisRegion(item.location, name),
      code,
      typeLabel: TYPE_LABELS[code] || 'Town',
      lat,
      lon,
      zoom: TYPE_ZOOM[code] || 13
    });
  }
  return parsed;
}

/**
 * Convert raw Nominatim items into normalized address or place records, strictly restricted to Quebec.
 * @param {Array} items
 * @returns {Array}
 */
export function parseNominatimItems(items) {
  if (!Array.isArray(items)) return [];
  const parsed = [];
  for (const item of items) {
    const addr = item?.address || {};
    const state = normalizeSearchText(addr.state || '');
    const countryCode = String(addr.country_code || '').toLowerCase();
    if (countryCode && countryCode !== 'ca') continue;
    if (state !== 'quebec') continue;

    const lat = Number(item?.lat);
    const lon = Number(item?.lon);
    if (!isQuebecCoordinate(lon, lat)) continue;

    const addrestype = String(item?.addresstype || item?.type || '').toLowerCase();
    const locality = addr.city || addr.town || addr.village || addr.municipality || addr.hamlet || '';
    const county = addr.county || addr.state_district || '';

    // 1) Street address / road match
    if (addr.road) {
      const name = addr.house_number ? `${addr.house_number} ${addr.road}`.trim() : String(addr.road).trim();
      const code = addr.house_number ? 'ADDR' : 'ROAD';
      const regionParts = [];
      if (locality) regionParts.push(locality);
      if (county && normalizeSearchText(county) !== normalizeSearchText(locality)) {
        regionParts.push(county);
      }
      const region = regionParts.length > 0 ? `${regionParts.join(', ')}, QC` : 'Québec';
      parsed.push({
        id: `nom:${item.place_id || `${name}:${lat.toFixed(5)},${lon.toFixed(5)}`}`,
        name,
        region,
        code,
        typeLabel: TYPE_LABELS[code],
        lat,
        lon,
        zoom: TYPE_ZOOM[code]
      });
      continue;
    }

    // 2) City / town / village / municipality
    if (addrestype && !NOMINATIM_PLACE_TYPES.has(addrestype) && !addr.house_number) continue;

    const fallbackName = String(item?.display_name || '').split(',')[0].trim();
    const name = String(item?.name || locality || fallbackName || '').trim();
    if (!name) continue;

    const code = addr.house_number
      ? 'ADDR'
      : addrestype === 'city'
        ? 'CITY'
        : addrestype === 'village'
          ? 'VILL'
          : addrestype === 'municipality'
            ? 'MUN'
            : 'TOWN';
    const region = county ? `${county}, QC` : 'Québec';

    parsed.push({
      id: `nom:${item.place_id || `${name}:${lat.toFixed(4)},${lon.toFixed(4)}`}`,
      name,
      region,
      code,
      typeLabel: TYPE_LABELS[code] || 'Town',
      lat,
      lon,
      zoom: TYPE_ZOOM[code] || 13
    });
  }
  return parsed;
}

/**
 * Deduplicate and rank Quebec addresses and places against a user query.
 * @param {Array} places
 * @param {string} query
 * @param {number} limit
 * @returns {Array}
 */
export function rankAndDedupeQuebecPlaces(places, query, limit = 8) {
  const normQuery = normalizeSearchText(query);
  if (!normQuery) return [];
  const addressMode = isAddressLikeQuery(query);
  const queryTokens = normQuery.split(/[\s,]+/).filter(Boolean);

  const deduped = new Map();
  for (const place of places) {
    if (!place || !place.name || !isQuebecCoordinate(place.lon, place.lat)) continue;
    const isAddr = place.code === 'ADDR' || place.code === 'ROAD';
    const coordPrecision = isAddr ? 4 : 2;
    const key = `${normalizeSearchText(place.name)}|${place.lat.toFixed(coordPrecision)}|${place.lon.toFixed(coordPrecision)}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, place);
    } else {
      const existingPrio = TYPE_PRIORITY[existing.code] ?? 99;
      const nextPrio = TYPE_PRIORITY[place.code] ?? 99;
      if (nextPrio < existingPrio) {
        deduped.set(key, place);
      }
    }
  }

  const scorePlace = (place) => {
    const normName = normalizeSearchText(place.name);
    const normFull = normalizeSearchText(`${place.name} ${place.region || ''}`);
    let matchScore = 5;
    if (normName === normQuery) matchScore = 0;
    else if (normName.startsWith(normQuery)) matchScore = 1;
    else if (normName.includes(`-${normQuery}`) || normName.includes(` ${normQuery}`)) matchScore = 2;
    else if (normName.includes(normQuery)) matchScore = 3;
    else if (queryTokens.length > 1 && queryTokens.every((t) => normFull.includes(t))) matchScore = 4;

    const basePrio = TYPE_PRIORITY[place.code] ?? 99;
    // In bare town queries, keep CITY/TOWN ahead of incidental ADDR/ROAD hits
    const typeScore = !addressMode && (place.code === 'ADDR' || place.code === 'ROAD')
      ? basePrio + 10
      : basePrio;
    return [matchScore, typeScore, normName.length, normName];
  };

  return Array.from(deduped.values())
    .sort((a, b) => {
      const sa = scorePlace(a);
      const sb = scorePlace(b);
      for (let i = 0; i < sa.length; i++) {
        if (sa[i] < sb[i]) return -1;
        if (sa[i] > sb[i]) return 1;
      }
      return 0;
    })
    .slice(0, limit);
}

/**
 * Search for addresses, streets, towns, cities, and municipalities in Quebec.
 * @param {string} query
 * @param {{ signal?: AbortSignal, fetchImpl?: typeof fetch, limit?: number }} options
 * @returns {Promise<Array>}
 */
export async function searchQuebecTowns(query, options = {}) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];

  const fetchImpl = options.fetchImpl || (typeof fetch !== 'undefined' ? fetch : null);
  if (!fetchImpl) return [];

  const limit = options.limit ?? 8;
  const signal = options.signal;
  const addressMode = isAddressLikeQuery(trimmed);
  let results = [];
  const fetchWithProviderTimeout = async (url, opts = {}, timeoutMs = 5000) => {
    if (typeof AbortController === 'undefined') {
      return fetchImpl(url, { ...opts, signal });
    }
    const ctrl = new AbortController();
    let timedOut = false;
    const onParentAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) {
        ctrl.abort();
      } else {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    const timer = setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, timeoutMs);
    try {
      return await fetchImpl(url, { ...opts, signal: ctrl.signal });
    } catch (err) {
      if (timedOut && !(signal && signal.aborted)) {
        const timeoutErr = new Error('Geocoder provider timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }
  };

  if (!addressMode) {
    try {
      const geoParams = new URLSearchParams({
        q: `${trimmed}*`,
        province: '24',
        concise: GEONAMES_CONCISE_CODES,
        num: '25'
      });
      const res = await fetchWithProviderTimeout(`${GEONAMES_ENDPOINT}?${geoParams.toString()}`);
      if (res.ok) {
        const data = await res.json();
        results = parseGeogratisItems(data?.items);
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
    }
  }

  // Query Nominatim for address/street queries, or when Geogratis has fewer than 3 hits
  if (addressMode || results.length < 3) {
    try {
      const hasQuebec = /\b(quebec|qc)\b/i.test(normalizeSearchText(trimmed));
      const nomQuery = hasQuebec ? trimmed : `${trimmed}, Quebec`;
      const nomParams = new URLSearchParams({
        format: 'jsonv2',
        addressdetails: '1',
        countrycodes: 'ca',
        viewbox: `${QUEBEC_BOUNDS.minLon},${QUEBEC_BOUNDS.minLat},${QUEBEC_BOUNDS.maxLon},${QUEBEC_BOUNDS.maxLat}`,
        bounded: '1',
        limit: '10',
        q: nomQuery
      });
      const res = await fetchWithProviderTimeout(`${NOMINATIM_ENDPOINT}?${nomParams.toString()}`, {
        headers: { Accept: 'application/json' }
      });
      if (res.ok) {
        const data = await res.json();
        results = results.concat(parseNominatimItems(data));
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
    }
  }

  return rankAndDedupeQuebecPlaces(results, trimmed, limit);
}
