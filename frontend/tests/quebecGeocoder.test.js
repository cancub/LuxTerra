import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QUEBEC_BOUNDS,
  normalizeSearchText,
  isQuebecCoordinate,
  isAddressLikeQuery,
  parseGeogratisItems,
  parseNominatimItems,
  rankAndDedupeQuebecPlaces,
  searchQuebecTowns
} from '../src/services/quebecGeocoder.js';

test('normalizeSearchText strips accents and lowercases', () => {
  assert.equal(normalizeSearchText('  Montréal  '), 'montreal');
  assert.equal(normalizeSearchText('Trois-Rivières'), 'trois-rivieres');
  assert.equal(normalizeSearchText('Saint-Jérôme'), 'saint-jerome');
});

test('isQuebecCoordinate accepts Quebec locations and rejects outside coordinates', () => {
  // Montreal & Quebec City & Gaspe
  assert.equal(isQuebecCoordinate(-73.5673, 45.5017), true);
  assert.equal(isQuebecCoordinate(-71.208, 46.813), true);
  assert.equal(isQuebecCoordinate(-64.486, 48.831), true);

  // Outside Quebec (Toronto, Burlington VT, invalid)
  assert.equal(isQuebecCoordinate(-79.3832, 43.6532), false);
  assert.equal(isQuebecCoordinate(-73.2121, 44.4759), false);
  assert.equal(isQuebecCoordinate(NaN, 46.0), false);
  assert.ok(QUEBEC_BOUNDS.minLat < 45 && QUEBEC_BOUNDS.maxLat > 62);
});

test('parseGeogratisItems filters invalid/non-place items and formats region', () => {
  const parsed = parseGeogratisItems([
    {
      id: '1',
      name: 'Magog',
      latitude: 45.265,
      longitude: -72.147,
      location: 'Magog; Memphrémagog',
      concise: { code: 'CITY' }
    },
    {
      id: '2',
      name: 'Lac Magog',
      latitude: 45.3,
      longitude: -72.05,
      location: 'Magog',
      concise: { code: 'LAKE' }
    },
    {
      id: '3',
      name: 'Ottawa',
      latitude: 45.4215,
      longitude: -75.6972,
      location: 'Ottawa',
      concise: { code: 'CITY' }
    }
  ]);

  assert.equal(parsed.length, 2); // Lake filtered out; Ottawa filtered only if outside bounds (45.42 is inside bbox, Nominatim checks state)
  assert.equal(parsed[0].name, 'Magog');
  assert.equal(parsed[0].region, 'Memphrémagog, QC');
  assert.equal(parsed[0].typeLabel, 'City');
});

test('parseNominatimItems strictly rejects non-Quebec states', () => {
  const parsed = parseNominatimItems([
    {
      place_id: 101,
      name: 'Ottawa',
      lat: '45.4215',
      lon: '-75.6972',
      addresstype: 'city',
      address: { city: 'Ottawa', state: 'Ontario', country_code: 'ca' }
    },
    {
      place_id: 102,
      name: 'Plattsburgh',
      lat: '44.6995',
      lon: '-73.4529',
      addresstype: 'city',
      address: { city: 'Plattsburgh', state: 'New York', country_code: 'us' }
    },
    {
      place_id: 103,
      name: "Notre-Dame-de-l'Île-Perrot",
      lat: '45.3667',
      lon: '-73.9333',
      addresstype: 'municipality',
      address: { municipality: "Notre-Dame-de-l'Île-Perrot", county: 'Vaudreuil-Soulanges', state: 'Québec', country_code: 'ca' }
    }
  ]);

  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, "Notre-Dame-de-l'Île-Perrot");
  assert.equal(parsed[0].region, 'Vaudreuil-Soulanges, QC');
});

test('rankAndDedupeQuebecPlaces ranks exact match first and dedupes duplicates', () => {
  const ranked = rankAndDedupeQuebecPlaces(
    [
      { id: '1', name: 'Montréal-Nord', code: 'CITY', lat: 45.6, lon: -73.63, region: 'Montréal, QC' },
      { id: '2', name: 'Montréal', code: 'TOWN', lat: 45.508, lon: -73.554, region: 'Montréal, QC' },
      { id: '3', name: 'Montréal', code: 'CITY', lat: 45.509, lon: -73.554, region: 'Montréal, QC' }
    ],
    'montreal'
  );

  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].name, 'Montréal');
  assert.equal(ranked[0].code, 'CITY');
  assert.equal(ranked[1].name, 'Montréal-Nord');
});

test('searchQuebecTowns enforces province=24 and falls back to Quebec-filtered Nominatim', async () => {
  assert.deepEqual(await searchQuebecTowns('a'), []);

  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    if (url.includes('geogratis.gc.ca')) {
      return {
        ok: true,
        json: async () => ({ items: [] })
      };
    }
    return {
      ok: true,
      json: async () => [
        {
          place_id: 201,
          name: 'Saint-Sauveur',
          lat: '45.8957',
          lon: '-74.1531',
          addresstype: 'town',
          address: { town: 'Saint-Sauveur', county: "Les Pays-d'en-Haut", state: 'Québec', country_code: 'ca' }
        },
        {
          place_id: 202,
          name: 'Saint-Sauveur',
          lat: '47.5',
          lon: '-65.2',
          addresstype: 'village',
          address: { village: 'Saint-Sauveur', state: 'New Brunswick', country_code: 'ca' }
        }
      ]
    };
  };

  const results = await searchQuebecTowns('Saint-Sauveur', { fetchImpl: mockFetch });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('province=24'));
  assert.equal(results.length, 1);
  assert.equal(results[0].name, 'Saint-Sauveur');
  assert.equal(results[0].region, "Les Pays-d'en-Haut, QC");
});

test('isAddressLikeQuery and searchQuebecTowns support exact street addresses with city', async () => {
  assert.equal(isAddressLikeQuery('45 Chemin Cambria, Gore'), true);
  assert.equal(isAddressLikeQuery('1234 Rue Sainte-Catherine Ouest'), true);
  assert.equal(isAddressLikeQuery('Gore'), false);

  const calls = [];
  const mockFetch = async (url) => {
    calls.push(url);
    return {
      ok: true,
      json: async () => [
        {
          place_id: 301,
          lat: '45.7771',
          lon: '-74.2682',
          addresstype: 'house',
          address: {
            house_number: '45',
            road: 'Chemin Cambria',
            municipality: 'Gore',
            county: 'Argenteuil',
            state: 'Québec',
            country_code: 'ca'
          }
        },
        {
          place_id: 302,
          lat: '45.7810',
          lon: '-74.2650',
          addresstype: 'residential',
          address: {
            road: 'Chemin Cambria',
            municipality: 'Gore',
            county: 'Argenteuil',
            state: 'Québec',
            country_code: 'ca'
          }
        }
      ]
    };
  };

  const results = await searchQuebecTowns('45 Chemin Cambria, Gore', { fetchImpl: mockFetch });
  // Address queries go straight to Nominatim (skip Geogratis)
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('nominatim.openstreetmap.org'));
  assert.equal(results.length, 2);
  assert.equal(results[0].name, '45 Chemin Cambria');
  assert.equal(results[0].typeLabel, 'Address');
  assert.equal(results[0].region, 'Gore, Argenteuil, QC');
  assert.equal(results[0].zoom, 17);
  assert.equal(results[1].name, 'Chemin Cambria');
  assert.equal(results[1].typeLabel, 'Street');
});
