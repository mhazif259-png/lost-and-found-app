'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const matching = require('../src/matching');

function item(overrides = {}) {
  return {
    name: 'Blue backpack',
    category: 'Bag',
    color: 'blue',
    brand: 'SkyBrand',
    description: 'Blue backpack with a notebook and a small keychain.',
    location_text: 'North Gate, Test Campus',
    lat: 12.9716,
    lng: 77.5946,
    occurred_at: new Date('2026-12-01T10:00:00Z'),
    phash: null,
    ...overrides
  };
}

test('tokens remove stop words and short words', () => {
  const result = matching.tokens('The blue bag is near the library');
  assert.ok(result.has('blue'));
  assert.ok(result.has('bag'));
  assert.ok(result.has('library'));
  assert.equal(result.has('the'), false);
  assert.equal(result.has('is'), false);
});

test('jaccard returns overlap between token sets', () => {
  assert.equal(matching.jaccard(new Set(['a', 'b']), new Set(['b', 'c'])), 1 / 3);
  assert.equal(matching.jaccard(new Set(), new Set(['b'])), 0);
});

test('haversine computes distance and handles missing coordinates', () => {
  const same = matching.haversineKm(12.9716, 77.5946, 12.9716, 77.5946);
  assert.equal(same, 0);
  const far = matching.haversineKm(12.9716, 77.5946, 13.9716, 77.5946);
  assert.ok(far > 100 && far < 120);
  assert.equal(matching.haversineKm(null, 1, 2, 3), null);
});

test('hamming similarity compares perceptual hashes', () => {
  assert.equal(matching.hammingSimilarity('ffffffffffffffff', 'ffffffffffffffff'), 1);
  assert.equal(matching.hammingSimilarity('0000000000000000', 'ffffffffffffffff'), 0);
  assert.equal(matching.hammingSimilarity('zz', 'ff'), null);
});

test('similar lost and found reports score highly with clear reasons', () => {
  const lost = item({
    description: 'Lost my blue backpack with a notebook and keychain near the north gate.',
    occurred_at: new Date('2026-12-01T11:00:00Z'),
    phash: 'ffffffffffffffff'
  });
  const found = item({
    description: 'Found a blue backpack with a notebook and keychain at the north gate.',
    occurred_at: new Date('2026-12-01T15:00:00Z'),
    phash: 'ffffffffffffffff'
  });

  const result = matching.scorePair(lost, found);
  assert.ok(result.pct >= 80, `expected a strong score, got ${result.pct}`);
  assert.ok(result.reasons.includes('same category'));
  assert.ok(result.reasons.includes('same colour'));
  assert.ok(result.reasons.includes('same brand'));
  assert.equal(result.factors.distanceKm, 0);
  assert.match(result.disclaimer, /not proof of ownership/i);
});

test('unrelated reports do not create a strong match', () => {
  const lost = item({
    name: 'Silver laptop charger',
    category: 'Electronics',
    color: 'silver',
    brand: 'Dell',
    description: 'A 65W laptop charger with a velcro tie.',
    location_text: 'MG Road metro station',
    occurred_at: new Date('2026-12-01T10:00:00Z')
  });
  const found = item({
    name: 'Wooden umbrella stand',
    category: 'Furniture',
    color: 'brown',
    brand: 'LocalMaker',
    description: 'A tall wooden stand for umbrellas.',
    location_text: 'Cubbon Park gate 2',
    occurred_at: new Date('2026-11-20T09:00:00Z')
  });

  const result = matching.scorePair(lost, found);
  assert.ok(result.pct < 30, `expected a weak score, got ${result.pct}`);
  assert.equal(result.reasons.includes('same category'), false);
});

test('rankMatches filters weak scores and sorts best first', () => {
  const lost = item();
  const strong = item({ name: 'Blue backpack', description: 'Blue backpack with notebook.' });
  const weak = item({
    name: 'Wooden umbrella stand',
    category: 'Furniture',
    color: 'brown',
    brand: 'LocalMaker',
    description: 'Tall wooden stand.',
    location_text: 'Cubbon Park',
    lat: 12.98,
    lng: 77.6,
    occurred_at: new Date('2026-11-20T09:00:00Z')
  });

  const ranked = matching.rankMatches(lost, [weak, strong], 40);
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].item.name, 'Blue backpack');
  assert.ok(ranked.every((x) => x.match.pct >= 40));
});
