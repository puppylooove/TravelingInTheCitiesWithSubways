const crypto = require('node:crypto');
const https = require('node:https');
const { URL } = require('node:url');

const MCP_URL = 'https://flyai.open.fliggy.com/mcp';
const DEFAULT_SIGN_SECRET = 'XSbdYnucPARDc9knhD8+X6hxdD1Nh6ZGI6Hadg25kBw=';
const SIGN_VERSION = '7';
const RADIUS_METERS = 800;
const MAX_SAMPLES = 5;
const MAX_SEARCH_RESULTS = 30;
const MIN_VALID_HOTEL_PRICE = 30;
const CACHE_TTL = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const MAX_ACTIVE_LOOKUPS = 6;
const HOTEL_TIERS = {
  3: new Set(['舒适型', '三星级']),
  4: new Set(['高档型', '四星级']),
  5: new Set(['豪华型', '五星级'])
};

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}
function bearerHeader(apiKey) {
  apiKey = (apiKey ?? '').trim();
  return apiKey ? (apiKey.startsWith('Bearer ') ? apiKey : 'Bearer ' + apiKey) : '';
}
function signHeaders({ secret, body, pathname, timestampMs, apiKey }) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyHash = sha256hex(body);
  const authHash = sha256hex(bearerHeader(apiKey));
  const stringToSign = ['POST', pathname, String(timestampMs), nonce, bodyHash, authHash].join('\n');
  const sign = crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('base64url');
  return {
    'x-flyai-sign-ver': SIGN_VERSION,
    'x-flyai-sign-alg': 'hmac-sha256',
    'x-flyai-ts': String(timestampMs),
    'x-flyai-nonce': nonce,
    'x-flyai-sign': sign
  };
}

function mcpCall({ apiKey, signSecret, toolName, args, timeoutMs = 15_000 }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: toolName, arguments: args }
    });
    const url = new URL(MCP_URL);
    const timestampMs = Date.now();
    const signed = signHeaders({ secret: signSecret, body, pathname: url.pathname, timestampMs, apiKey });
    const req = https.request({
      hostname: url.hostname, path: url.pathname, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json',
        'Authorization': bearerHeader(apiKey), ...signed },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(Object.assign(new Error('FlyAI MCP timed out'), { name: 'TimeoutError' })); });
    req.write(body);
    req.end();
  });
}

function findHotels(apiKey, call = mcpCall) {
  return async ({ city, stationName, checkIn, checkOut, tier, nearbyFirst = false }) => {
    const stationKeyword = stationName.endsWith('站') ? stationName : `${stationName}地铁站`;
    const args = {
      destName: city,
      keyWords: stationKeyword,
      hotelTypes: '酒店',
      sort: nearbyFirst ? 'distance_asc'
        : [3, 4, 5].includes(Number(tier)) ? 'distance_asc' : 'price_asc',
      checkInDate: checkIn,
      checkOutDate: checkOut,
      limit: MAX_SEARCH_RESULTS
    };
    if ([3, 4, 5].includes(Number(tier))) args.hotelStars = String(tier);
    const { status, body } = await call({ apiKey, signSecret: DEFAULT_SIGN_SECRET, toolName: 'search_hotels', args });
    if (status !== 200) throw Object.assign(new Error('FlyAI MCP HTTP error'), { httpStatus: status });
    const response = JSON.parse(body);
    if (!response?.result?.content?.length) throw new Error('FlyAI MCP empty result');
    const text = response.result.content.find((c) => c.type === 'text')?.text;
    if (!text) throw new Error('FlyAI MCP missing text content');
    const data = JSON.parse(text);
    if (!Array.isArray(data?.data?.itemList)) throw new Error('FlyAI MCP malformed itemList');
    return data.data.itemList;
  };
}

function distanceMeters([lon, lat], [otherLon, otherLat]) {
  const radians = Math.PI / 180;
  const h = Math.sin((otherLat - lat) * radians / 2) ** 2 +
    Math.cos(lat * radians) * Math.cos(otherLat * radians) * Math.sin((otherLon - lon) * radians / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function summarizeQuotes(hotels, { city, stationName, coords, tier, maxPrice }) {
  const returnedHotels = new Set();
  const nearbyHotels = new Set();
  const tierHotels = new Set();
  const exactPriceHotels = new Set();
  const overBudgetHotels = new Set();
  const quotesByHotel = new Map();
  for (const hotel of hotels) {
    if (!hotel?.shId) continue;
    const key = String(hotel.shId);
    returnedHotels.add(key);
    if (!hotel.longitude || !hotel.latitude) continue;
    const hotelCoords = [Number(hotel.longitude), Number(hotel.latitude)];
    if (!hotelCoords.every(Number.isFinite)) continue;
    const distance = distanceMeters(coords, hotelCoords);
    if (distance > RADIUS_METERS) continue;
    nearbyHotels.add(key);
    if (tier != null && !HOTEL_TIERS[tier]?.has(hotel.star)) continue;
    tierHotels.add(key);
    // FlyAI can return masked prices such as ¥5xx or omit the price entirely.
    const exactPrice = String(hotel.price ?? '').trim().match(/^(?:[¥￥]|CNY\s*)?\s*(\d+(?:\.\d{1,2})?)\s*(?:元)?$/i);
    if (!exactPrice) continue;
    const price = Number(exactPrice[1]);
    // Extremely low values are likely placeholders, partial fees, or malformed quotes rather than a room-night rate.
    if (!Number.isFinite(price) || price < MIN_VALID_HOTEL_PRICE) continue;
    exactPriceHotels.add(key);
    if (Number.isFinite(maxPrice) && maxPrice > 0 && price > maxPrice) {
      overBudgetHotels.add(key);
      continue;
    }
    const previous = quotesByHotel.get(key);
    quotesByHotel.set(key, {
      distance: Math.min(previous?.distance ?? distance, distance),
      price: Math.min(previous?.price ?? price, price)
    });
  }
  // With a budget, AI queries use the best-priced samples under that cap; without one, use low-price samples.
  const samples = [...quotesByHotel.values()]
    .sort((a, b) => Number.isFinite(maxPrice) && maxPrice > 0 ? b.price - a.price
      : tier == null ? a.price - b.price : a.distance - b.distance)
    .slice(0, MAX_SAMPLES)
    .map(({ price }) => price)
    .sort((a, b) => a - b);
  const sampleCount = samples.length;
  const tierDescription = tier == null ? '全档次' : '同档';
  const sampleDescription = Number.isFinite(maxPrice) && maxPrice > 0 ? '预算内高价样本'
    : tier == null ? '低价样本' : '近距离样本';
  console.log(`飞猪查价｜${city} ${stationName}｜返回 ${returnedHotels.size} 家，${RADIUS_METERS} 米内 ${nearbyHotels.size} 家，${tierDescription} ${tierHotels.size} 家，${tierDescription}有效报价 ${quotesByHotel.size} 家，计入${sampleDescription} ${sampleCount} 家`);
  if (!sampleCount) {
    const reason = !nearbyHotels.size ? 'no-nearby-hotels'
      : !tierHotels.size ? 'no-tier-hotels'
      : Number.isFinite(maxPrice) && maxPrice > 0 && exactPriceHotels.size > 0 &&
        exactPriceHotels.size === overBudgetHotels.size ? 'no-budget-match'
      : 'no-valid-prices';
    return { sampleCount: 0, reason, nearbyCount: nearbyHotels.size, tierCount: tierHotels.size };
  }
  return {
    sampleCount,
    samplePrices: samples,
    median: Math.round((samples[Math.floor((sampleCount - 1) / 2)] + samples[Math.floor(sampleCount / 2)]) / 2),
    mean: Math.round(samples.reduce((sum, price) => sum + price, 0) / sampleCount)
  };
}

function makeHotelQuotes(search) {
  const cache = new Map();
  let active = 0;
  return async ({ city, stationId, stationName, coords, checkIn, checkOut, tier, maxPrice }) => {
    const key = JSON.stringify([city, stationId, checkIn, checkOut, tier, maxPrice ?? null]);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    if (active >= MAX_ACTIVE_LOOKUPS) throw new Error('FlyAI hotel lookup busy');
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);

    active++;
    const result = Promise.resolve()
      // Fetch a broad, station-nearby candidate set first. Apply the budget locally
      // after distance, tier, and exact-price validation so provider-side limits
      // cannot hide nearby hotels before we inspect them.
      .then(() => search({ city, stationName, checkIn, checkOut, tier, nearbyFirst: true }))
      .then((hotels) => summarizeQuotes(hotels, { city, stationName, coords, tier, maxPrice }))
      .then((quote) => {
        // An empty result should be fetched again on the next attempt.
        if (!quote.sampleCount && cache.get(key)?.result === result) cache.delete(key);
        return quote;
      })
      .catch((error) => {
        if (cache.get(key)?.result === result) cache.delete(key);
        throw error;
      })
      .finally(() => { active--; });
    cache.set(key, { result, expires: Date.now() + CACHE_TTL });
    return result;
  };
}

module.exports = { findHotels, makeHotelQuotes, RADIUS_METERS, MAX_SAMPLES, HOTEL_TIERS };
