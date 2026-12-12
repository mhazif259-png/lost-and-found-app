'use strict';

/**
 * Explainable, deterministic matching.
 * A score is a hint for humans. It is never proof of ownership and never
 * approves a claim automatically.
 */

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'near', 'from', 'that', 'this', 'was', 'were',
  'has', 'have', 'had', 'its', 'his', 'her', 'him', 'she', 'they', 'them',
  'then', 'than', 'when', 'where', 'what', 'which', 'who', 'why', 'how',
  'are', 'you', 'your', 'our', 'out', 'not', 'but', 'all', 'any', 'can',
  'one', 'two', 'some', 'very', 'just', 'also', 'into', 'over', 'under',
  'about', 'after', 'before', 'because', 'there', 'here', 'been', 'being'
]);

function tokens(value) {
  return new Set(
    String(value || '')
      .toLowerCase()
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]{3,}/gu)
      ?.filter((w) => !STOP_WORDS.has(w)) || []
  );
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection++;
  return intersection / (a.size + b.size - intersection);
}

function haversineKm(aLat, aLng, bLat, bLng) {
  if ([aLat, aLng, bLat, bLng].some((v) => v == null || Number.isNaN(Number(v)))) return null;
  const toRad = (d) => (Number(d) * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function bitsOf(hex) {
  if (!hex) return null;
  const clean = String(hex).trim();
  if (!/^[0-9a-f]+$/i.test(clean)) return null;
  return Buffer.from(clean, 'hex');
}

function hammingSimilarity(a, b) {
  const x = bitsOf(a);
  const y = bitsOf(b);
  if (!x || !y || x.length !== y.length || !x.length) return null;
  let differing = 0;
  for (let i = 0; i < x.length; i++) {
    let z = x[i] ^ y[i];
    while (z) { differing += z & 1; z >>= 1; }
  }
  return 1 - differing / (x.length * 8);
}

function same(a, b) {
  return Boolean(a && b && String(a).trim().toLowerCase() === String(b).trim().toLowerCase());
}

function dayDistance(a, b) {
  const t1 = new Date(a).getTime();
  const t2 = new Date(b).getTime();
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null;
  return Math.abs(t1 - t2) / 86400000;
}

/**
 * Compare one lost report with one found report.
 * Returns { pct, reasons, factors }.
 */
function scorePair(lost, found) {
  let score = 0;
  const reasons = [];
  const factors = {};

  const nameSim = jaccard(tokens(lost.name), tokens(found.name));
  const descSim = jaccard(tokens(lost.description), tokens(found.description));
  const textScore = nameSim * 0.6 + descSim * 0.4;
  factors.text = Math.round(textScore * 100);

  if (nameSim > 0.2) {
    score += nameSim * 35;
    reasons.push('very similar item name');
  } else if (descSim > 0.12) {
    score += descSim * 20;
    reasons.push('description words overlap');
  }

  if (same(lost.category, found.category)) {
    score += 20;
    reasons.push('same category');
  }

  if (same(lost.color, found.color)) {
    score += 14;
    reasons.push('same colour');
  }

  if (same(lost.brand, found.brand)) {
    score += 10;
    reasons.push('same brand');
  }

  const locationSim = jaccard(tokens(lost.location_text), tokens(found.location_text));
  if (locationSim > 0) {
    score += Math.min(locationSim * 30, 12);
    reasons.push('location words overlap');
  }

  const km = haversineKm(lost.lat, lost.lng, found.lat, found.lng);
  if (km != null) {
    factors.distanceKm = Math.round(km * 10) / 10;
    if (km <= 0.2) { score += 10; reasons.push('same place on the map'); }
    else if (km <= 1) { score += 7; reasons.push('within 1 km on the map'); }
    else if (km <= 5) { score += 3; reasons.push('within 5 km on the map'); }
  }

  const days = dayDistance(lost.occurred_at, found.occurred_at);
  if (days != null) {
    factors.daysApart = Math.round(days * 10) / 10;
    const lostFirst = new Date(lost.occurred_at) <= new Date(found.occurred_at);
    if (days <= 1 && lostFirst) { score += 8; reasons.push('found within a day of the loss'); }
    else if (days <= 3) { score += 5; reasons.push('reported within 3 days'); }
    else if (days <= 7) { score += 2; reasons.push('reported within the same week'); }
  }

  const imageSim = hammingSimilarity(lost.phash, found.phash);
  if (imageSim != null) {
    factors.imageSimilarity = Math.round(imageSim * 100);
    if (imageSim >= 0.85) { score += 12; reasons.push('photos look visually similar'); }
    else if (imageSim >= 0.7) { score += 6; reasons.push('photos have some visual similarity'); }
  }

  const pct = Math.max(0, Math.min(100, Math.round(score)));

  return {
    pct,
    reasons: reasons.length ? reasons : ['a few weak signals'],
    factors,
    disclaimer: 'An indicator only. It is not proof of ownership and never approves a claim.'
  };
}

function rankMatches(lost, foundItems, minimum = 25) {
  return foundItems
    .map((found) => ({ item: found, match: scorePair(lost, found) }))
    .filter((x) => x.match.pct >= minimum)
    .sort((a, b) => b.match.pct - a.match.pct);
}

module.exports = { tokens, jaccard, haversineKm, hammingSimilarity, scorePair, rankMatches };
