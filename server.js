const http = require('node:http');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { CITY_INFO } = require('./cities-data.js');
const { buildSummaryTemplate } = require('./app.js');
const { findHotels, makeHotelQuotes, RADIUS_METERS, MAX_SAMPLES, HOTEL_TIERS } = require('./hotel-quotes.js');
const { createLodgingAgent } = require('./lodging-agent.js');

const TRANSIT_CITY_CODES = { shanghai: '021', beijing: '010', guangzhou: '020', hangzhou: '0571', chengdu: '028' };
const MAX_COMPARE_STATIONS = 3;
const MAX_HOTEL_QUOTE_ATTEMPTS = 5;
const HOTEL_QUOTE_RETRY_DELAY = 200;
const MAX_STATION_TRIP_RETRIES = 5;
const STATION_TRIP_RETRY_DELAY = 200;
const TRANSIT_KEY_ERROR = '高德 Web 服务 Key 无效或缺少公交路线权限。';
const ACCESS_MODES = new Set(['walking', 'bicycling', 'driving']);
const isMetroLine = (line) => /地铁|轨道交通|磁浮/.test(line);

function loadLocalConfig(file = path.join(__dirname, 'config.local.json'), env = process.env) {
  let local = {};
  if (env.RENDER !== 'true') {
    try {
      local = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('无法读取 config.local.json，请检查文件和 JSON 格式。');
    }
  }
  if (!local || typeof local !== 'object' || Array.isArray(local)) {
    throw new Error('config.local.json 必须包含一个 JSON 对象。');
  }
  const setting = (name) => {
    const value = local[name];
    if (value !== undefined && typeof value !== 'string') {
      throw new Error(`config.local.json 中的 ${name} 必须是字符串。`);
    }
    return value?.trim() || env[name]?.trim() || '';
  };
  return {
    amapKey: setting('AMAP_WEB_SERVICE_KEY'),
    flyaiKey: setting('FLYAI_API_KEY'),
    storyteller: {
      apiKey: setting('SILICONFLOW_API_KEY'),
      baseUrl: setting('SILICONFLOW_BASE_URL'),
      model: setting('STORYTELLER_MODEL_BUILD')
    }
  };
}

function makePlaceSearch(apiKey, request = fetch) {
  return async (region, query) => {
    if (!apiKey) {
      throw Object.assign(new Error('服务端尚未配置地点搜索所需的高德 Web 服务 Key。'), { status: 503 });
    }
    const params = new URLSearchParams({
      key: apiKey,
      keywords: query,
      region,
      city_limit: 'true',
      page_size: '25'
    });
    const url = new URL('https://restapi.amap.com/v5/place/text');
    url.search = params.toString();
    let response;
    try {
      response = await request(url, { signal: AbortSignal.timeout(6500) });
    } catch (error) {
      const causeCode = error?.cause?.code;
      console.warn('AMap place search transport failure', JSON.stringify({
        error: error?.name === 'TimeoutError' ? 'timeout' : 'network',
        causeCode: typeof causeCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(causeCode) ? causeCode : undefined
      }));
      throw error;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || data?.status !== '1' || !Array.isArray(data.pois)) {
      const code = String(data?.infocode ?? '');
      const infocode = /^\d{5}$/.test(code) ? code : undefined;
      const info = typeof data?.info === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(data.info) ? data.info : undefined;
      console.warn('AMap place search upstream failure', JSON.stringify({
        httpStatus: response.status, infocode, info, invalidJson: data === null || undefined
      }));
      if (response.ok && ['10001', '10002', '10005', '10009'].includes(infocode)) {
        throw new Error('高德 Web 服务 Key 无效或缺少地点搜索权限。');
      }
      throw new Error('地点搜索服务暂时不可用。');
    }

    const unique = new Map();
    for (const poi of data.pois) {
      if (typeof poi.id !== 'string' || !poi.id || typeof poi.name !== 'string' ||
        !poi.name.trim() || typeof poi.location !== 'string') continue;
      const values = poi.location.split(',');
      const coords = values.map(Number);
      if (values.length !== 2 || values.some((item) => !item.trim()) ||
        !coords.every(Number.isFinite) || Math.abs(coords[0]) > 180 || Math.abs(coords[1]) > 90) continue;
      const address = typeof poi.address === 'string' ? poi.address.trim() : '';
      const district = typeof poi.adname === 'string' ? poi.adname.trim() : '';
      const adcode = typeof poi.adcode === 'string' && /^\d{6}$/.test(poi.adcode) ? poi.adcode : '';
      if (!adcode || !adcode.startsWith(String(region).slice(0, 4))) continue;
      unique.set(poi.id, { id: poi.id, name: poi.name.trim(), address, district, adcode, coords });
    }
    return [...unique.values()].sort((a, b) => Number(b.name === query) - Number(a.name === query));
  };
}

function nonNegativeNumber(raw) {
  const seconds = Number(raw);
  return (typeof raw === 'number' || typeof raw === 'string' && raw.trim()) &&
    Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function durationSeconds(item) {
  return nonNegativeNumber(item.cost?.duration ?? item.duration);
}

function normalizeTransit(transit, withAccess = false) {
  const duration = durationSeconds(transit);
  if (!duration || !Array.isArray(transit.segments)) return null;

  const legs = [];
  let walking = false;
  let initialWalk = 0;
  let pendingWalk = 0;
  let firstStop;
  let lastStop;
  for (const segment of transit.segments) {
    if (Number(segment.walking?.distance) > 0 || segment.walking?.steps?.length) walking = true;
    if (withAccess && segment.walking) {
      const seconds = durationSeconds(segment.walking) ?? (Number(segment.walking.distance) === 0 ? 0 : null);
      pendingWalk = pendingWalk === null || seconds === null ? null : pendingWalk + seconds;
    }
    if (segment.taxi?.distance || segment.railway?.id) return null;
    const alternatives = segment.bus?.buslines;
    if (!Array.isArray(alternatives) || !alternatives.length) continue;
    const leg = alternatives.find((item) => [item?.name, item?.departure_stop?.name, item?.arrival_stop?.name]
      .every((value) => typeof value === 'string' && value.trim()));
    if (!leg) return null;
    if (withAccess) {
      if (!legs.length) {
        firstStop = leg.departure_stop;
        initialWalk = pendingWalk;
      }
      lastStop = leg.arrival_stop;
      pendingWalk = 0;
    }
    const name = leg.name.trim();
    const terminals = name.match(/[(（][^()（）]+?(?:--|—+|–)\s*([^()（）]+)[)）]$/);
    const loop = name.match(/[(（]\s*(内圈|外圈|内环|外环)\s*[)）]$/);
    const direction = terminals?.[1].trim() || loop?.[1] || null;
    const suffix = direction ? terminals?.[0] ?? loop?.[0] : '';
    const viaCount = /^(0|[1-9]\d*)$/.test(String(leg.via_num ?? '').trim()) ? Number(leg.via_num) : NaN;
    // AMap's via count excludes the boarding and alighting stops.
    const stops = Number.isSafeInteger(viaCount + 1) ? viaCount + 1 :
      Array.isArray(leg.via_stops) ? leg.via_stops.length + 1 : null;
    legs.push({
      line: suffix ? name.slice(0, -suffix.length).trim() : name,
      direction,
      stops,
      board: leg.departure_stop.name.trim(),
      alight: leg.arrival_stop.name.trim()
    });
  }
  if (!legs.length && !walking) return null;
  const metroSeconds = initialWalk !== null && pendingWalk !== null ? duration - initialWalk - pendingWalk : null;
  return {
    minutes: Math.ceil(duration / 60), legs,
    ...(withAccess && firstStop ? {
      metroSeconds: metroSeconds > 0 ? metroSeconds : null,
      boardingCoords: districtCoords(firstStop.entrance?.location) ?? districtCoords(firstStop.location),
      alightingCoords: districtCoords(lastStop.exit?.location) ?? districtCoords(lastStop.location)
    } : {})
  };
}

async function queryAmap(request, url, signal, diagnostics) {
  const timeout = AbortSignal.timeout(6500);
  try {
    const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (diagnostics) diagnostics.httpStatus = response.status;
    const data = await response.json().catch((error) => {
      if (response.ok) throw error;
      return null;
    });
    if (diagnostics && /^\d{5}$/.test(String(data?.infocode))) diagnostics.infocode = String(data.infocode);
    return { response, data };
  } catch (error) {
    if (diagnostics) diagnostics.reason = error.name === 'TimeoutError' ? 'timeout'
      : error.name === 'SyntaxError' ? 'invalid_response' : 'request_error';
    throw error;
  }
}

function makeTransitSearch(apiKey, request = fetch) {
  return async (cityCode, origin, destination, stationName, daytime = false, signal, diagnostics) => {
    const url = new URL('https://restapi.amap.com/v5/direction/transit/integrated');
    url.search = new URLSearchParams({
      key: apiKey,
      city1: cityCode,
      city2: cityCode,
      origin: origin.map((value) => value.toFixed(6)).join(','),
      destination: destination.map((value) => value.toFixed(6)).join(','),
      strategy: '7',
      AlternativeRoute: '3',
      show_fields: 'cost'
    }).toString();
    if (daytime) {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
      url.searchParams.set('date', tomorrow.toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }));
      url.searchParams.set('time', '10-00');
      url.searchParams.set('nightflag', '0');
    }
    let upstream;
    try {
      upstream = await queryAmap(request, url, signal, diagnostics);
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('高德查路线超时，请重试。');
      throw error;
    }
    const { response, data } = upstream;
    const candidates = Array.isArray(data?.route?.transits) ? data.route.transits : [];
    if (diagnostics) diagnostics.candidateCount = candidates.length;
    if (!response.ok || data?.status !== '1') {
      if (diagnostics) diagnostics.reason = 'upstream_error';
      if (response.ok && ['10001', '10002', '10005', '10009'].includes(data?.infocode)) {
        throw new Error(TRANSIT_KEY_ERROR);
      }
      throw new Error('高德公交路线服务暂时不可用。');
    }
    const routes = candidates.map((route) => normalizeTransit(route, Boolean(stationName))).filter(Boolean);
    if (stationName) {
      const name = (value) => value.replace(/站$/, '');
      const matches = routes.filter(({ legs }) => legs.length && legs.every(({ line }) => isMetroLine(line)) &&
        name(legs[0].board) === name(stationName));
      const match = matches.find(({ metroSeconds }) => Number.isFinite(metroSeconds)) ?? matches[0] ?? null;
      if (diagnostics && !Number.isFinite(match?.metroSeconds)) {
        diagnostics.reason = match ? 'missing_duration' : candidates.length ? 'no_matching_metro' : 'no_candidates';
      }
      return match;
    }
    return routes.find(({ legs }) => legs.some(({ line }) => isMetroLine(line))) ?? routes[0] ?? null;
  };
}

function makeAccessSearch(apiKey, request = fetch) {
  return async (mode, origin, destination, signal, diagnostics) => {
    if (origin.every((value, index) => value === destination[index])) return { seconds: 0, meters: 0 };
    const url = new URL(`https://restapi.amap.com/v5/direction/${mode}`);
    url.search = new URLSearchParams({
      key: apiKey, origin: origin.join(','), destination: destination.join(','), show_fields: 'cost'
    }).toString();
    const { response, data } = await queryAmap(request, url, signal, diagnostics);
    const paths = Array.isArray(data?.route?.paths) ? data.route.paths : [];
    if (diagnostics) diagnostics.candidateCount = paths.length;
    if (!response.ok || data?.status !== '1' || !paths[0]) {
      if (diagnostics) diagnostics.reason = response.ok && data?.status === '1' ? 'no_candidates' : 'upstream_error';
      return null;
    }
    return { seconds: durationSeconds(paths[0]), meters: nonNegativeNumber(paths[0].distance) };
  };
}

async function accessLeg(search, mode, from, to, signal) {
  const unavailable = { mode, from, to, seconds: null, meters: null };
  if (!search || !from || !to) return unavailable;
  try {
    const route = await search(mode, from, to, signal);
    return route ? { mode, from, to, ...route } : unavailable;
  } catch {
    signal?.throwIfAborted();
    return unavailable;
  }
}

async function retryStationTripPart(load, complete, signal, diagnostics) {
  let best = null;
  let lastError;
  for (let attempt = 0; attempt <= MAX_STATION_TRIP_RETRIES; attempt++) {
    if (attempt) await delay(STATION_TRIP_RETRY_DELAY, undefined, { signal });
    signal.throwIfAborted();
    diagnostics.retryCount = attempt;
    diagnostics.last = {};
    try {
      best = await load(diagnostics.last) ?? best;
      lastError = undefined;
    } catch (error) {
      signal.throwIfAborted();
      if (error.message === TRANSIT_KEY_ERROR) throw error;
      lastError = error;
    }
    if (complete(best)) break;
  }
  if (!best && lastError) throw lastError;
  return best;
}

async function findStationTrip({ cityId, stationId, station, destination, destinationStationId,
  destinationStation, lastMode, signal, transit, searchAccess }) {
  const failures = [];
  const record = (segment, diagnostics, reason) => {
    const { retryCount = 0, last = {} } = diagnostics;
    failures.push({ cityId, stationId, stationName: station.name, destinationStationId,
      destinationStationName: destinationStation.name, mode: lastMode, segment, retryCount,
      httpStatus: last.httpStatus ?? null, infocode: last.infocode ?? null,
      candidateCount: last.candidateCount ?? null, reason: last.reason ?? reason });
  };

  let metro;
  if (stationId === destinationStationId) {
    metro = { legs: [], metroSeconds: 0, alightingCoords: station.coords };
  } else {
    const diagnostics = {};
    try {
      metro = await retryStationTripPart(
        (detail) => transit(TRANSIT_CITY_CODES[cityId], station.coords, destination, station.name, true, signal, detail),
        (result) => Number.isFinite(result?.metroSeconds), signal, diagnostics);
    } catch {
      signal.throwIfAborted();
      diagnostics.last.reason ??= 'request_error';
    }
    if (!Number.isFinite(metro?.metroSeconds)) record('metro', diagnostics, metro ? 'missing_duration' : 'no_route');
  }

  const from = metro ? metro.alightingCoords : station.coords;
  const walking = { mode: lastMode, from, to: destination, seconds: null, meters: null };
  const diagnostics = {};
  if (searchAccess && from) {
    try {
      await retryStationTripPart(async (detail) => {
        const leg = await searchAccess(lastMode, from, destination, signal, detail);
        walking.seconds = leg?.seconds ?? walking.seconds;
        walking.meters = leg?.meters ?? walking.meters;
        return walking;
      }, (result) => Number.isFinite(result?.seconds) && (Boolean(metro) || Number.isFinite(result?.meters)), signal, diagnostics);
    } catch {
      signal.throwIfAborted();
      diagnostics.last.reason ??= 'request_error';
    }
  }
  if (!Number.isFinite(walking.seconds) || !Number.isFinite(walking.meters)) {
    record(metro?.legs.length ? 'last_leg' : 'direct', diagnostics,
      !searchAccess ? 'missing_provider' : !from ? 'missing_alighting_coords'
        : Number.isFinite(walking.seconds) ? 'missing_distance' : 'missing_duration');
  }
  signal.throwIfAborted();
  const routeAvailable = Boolean(metro) || Number.isFinite(walking.seconds) || Number.isFinite(walking.meters);
  const directFallback = !metro && routeAvailable;
  for (const failure of failures) console.warn('[route]', JSON.stringify({ ...failure, routeAvailable, directFallback }));
  if (!routeAvailable) {
    return { stationId, route: null, error: '暂时查不到地铁或所选方式的直达路线，请重试或切换出行方式。' };
  }
  return { stationId, route: { legs: metro?.legs ?? [], metroSeconds: metro ? metro.metroSeconds : 0, walking,
    ...(directFallback && { directFallback }) } };
}

function makeShareCopy({ apiKey, baseUrl, model } = {}, request = fetch) {
  return async (options) => {
    if (!apiKey || !baseUrl || !model) return null;
    const base = new URL(baseUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      throw new Error('SILICONFLOW_BASE_URL 无效。');
    }
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`;
    const response = await request(base, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(7500),
      body: JSON.stringify({
        model,
        stream: false,
        enable_thinking: false,
        max_tokens: 256,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: '用简体中文写一句适合发给朋友的收尾，放在住宿出行路线列表之后。像朋友商量行程，引导一起挑住处，不超过40字。软件会插入线路、站名、目的地、分钟数和换乘信息。请勿写具体路线、地名、分钟数或未提供的数据。只返回包含 closing 字符串字段的 JSON 对象。'
          },
          { role: 'user', content: JSON.stringify(options) }
        ]
      })
    });
    if (!response.ok) throw new Error('AI 生成失败');
    const data = await response.json();
    const copy = JSON.parse(data.choices?.[0]?.message?.content || 'null');
    const acceptable = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 65 &&
      !/[\r\n\d]|分钟|号线|上车|下车|换乘/.test(value);
    return acceptable(copy?.closing) ? { closing: copy.closing.trim() } : null;
  };
}

const SUMMARY_TIER_LABELS = new Set(['舒适型', '高档型', '豪华型']);
const SUMMARY_MAX_TEXT = 1200;

function summaryTextIsClean(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 120 &&
    !/[\r\n{}0-9０-９¥￥]|号线|换乘/.test(text) &&
    !/[零一二三四五六七八九十百千万亿两]\s*(家|晚|分钟|元|块|号|月|日|点|公里|米)/.test(text);
}

function logSummaryFailure(reason, details = {}) {
  console.warn('[summary]', JSON.stringify({ reason, ...details }));
  return null;
}

function makeSummaryCopy({ apiKey, baseUrl, model } = {}, request = fetch) {
  return async (facts) => {
    const started = Date.now();
    const fail = (reason, details) => logSummaryFailure(reason, { ...details, elapsedMs: Date.now() - started });
    if (!apiKey || !baseUrl || !model) return fail('missing_config');
    const base = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    if (!base || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      return fail('invalid_base_url');
    }
    try {
      base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`;
      const available = facts.stations.filter((station) => station.ok);
      const lowestPrice = Math.min(...available.map((station) => station.mean));
      const knownCommutes = available.filter((station) => Number.isFinite(station.minutes));
      const shortestCommute = Math.min(...knownCommutes.map((station) => station.minutes));
      const candidates = available.map((station, index) => ({
        id: index + 1,
        lowestPrice: available.some((item) => item.mean > lowestPrice) && station.mean === lowestPrice,
        quickest: knownCommutes.some((item) => item.minutes > shortestCommute) && station.minutes === shortestCommute
      }));
      const response = await request(base, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(12_000),
        body: JSON.stringify({
          model,
          stream: false,
          enable_thinking: false,
          max_tokens: 300,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: [
              '你在微信里和同行人商量住哪儿。说话像朋友，开头和理由各写一句。',
              '程序会插入日期、站名、报价、样本数和通勤详情。你只写开头和选站理由，不要在句子里写地名、数字、占位符或车次。',
              '从候选中选一个站。lowestPrice 为 true 表示均价较低，quickest 为 true 表示已知通勤较快。只有一个候选时，不做价格或时间比较。',
              '只返回 JSON：{"intro":"我们先看看住哪儿划算。","stationId":1,"advice":"可以按这个预算先看看有没有合适的房。"}。字段名保持一致，stationId 必须是候选的 id，advice 只写理由，不用第几站来称呼。'
            ].join('\n') },
            { role: 'user', content: JSON.stringify({ candidates }) }
          ]
        })
      });
      if (!response.ok) return fail('upstream_http_error', { httpStatus: response.status });
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) return fail('missing_content');
      const copy = JSON.parse(content);
      const id = copy?.stationId;
      const station = Number.isInteger(id) || (typeof id === 'string' && /^\d+$/.test(id))
        ? available[Number(id) - 1] : undefined;
      const intro = summaryTextIsClean(copy?.intro) ? copy.intro.trim() : '';
      const advice = station?.ok && summaryTextIsClean(copy?.advice)
        ? `可以先看看${station.name}。${copy.advice.trim()}` : '';
      if (!intro && !advice) {
        return fail('unusable_content', {
          introValid: Boolean(intro), stationValid: Boolean(station?.ok), adviceValid: summaryTextIsClean(copy?.advice)
        });
      }
      const text = buildSummaryTemplate(facts, { intro, advice });
      return text.length <= SUMMARY_MAX_TEXT ? text : fail('summary_too_long', { length: text.length });
    } catch (error) {
      return fail(error.name === 'TimeoutError' ? 'timeout' : error.name === 'SyntaxError' ? 'invalid_json' : 'request_error');
    }
  };
}

function summaryFactsFromInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { city, checkIn, checkOut, tierLabel, place, stations } = input;
  const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  if (typeof city !== 'string' || !city.trim() || city.trim().length > 20 ||
    !validDate(checkIn) || !validDate(checkOut) || checkOut <= checkIn) return null;
  if (!SUMMARY_TIER_LABELS.has(tierLabel)) return null;
  if (place !== undefined && (typeof place !== 'string' || place.trim().length > 40)) return null;
  if (!Array.isArray(stations) || stations.length < 1 || stations.length > MAX_COMPARE_STATIONS) return null;
  const integer = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  const normalized = [];
  for (const station of stations) {
    const name = typeof station?.name === 'string' ? station.name.trim() : '';
    if (!name || name.length > 30) return null;
    const ok = station.ok !== false; // 默认 true，前端必须显式传 ok=false 才会被当成无报价
    if (ok) {
      if (!integer(station.mean, 1, 1_000_000) || !integer(station.median, 1, 1_000_000) ||
        !integer(station.sampleCount, 1, MAX_SAMPLES)) return null;
      if (station.minutes != null && !integer(station.minutes, 1, 1440)) return null;
      normalized.push({ ok: true, name, mean: station.mean, median: station.median,
        sampleCount: station.sampleCount, minutes: station.minutes ?? null });
    } else {
      const reasonLabel = typeof station.reasonLabel === 'string' ? station.reasonLabel.trim() : '';
      if (!reasonLabel || reasonLabel.length > 80) return null;
      normalized.push({ ok: false, name, reasonLabel });
    }
  }
  // 至少得有一个 ok=true 的站来承担 summary 的主要内容
  if (!normalized.some((station) => station.ok)) return null;
  return {
    city: city.trim(),
    checkIn,
    checkOut,
    nights: Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000),
    tierLabel,
    place: place?.trim() ?? '',
    stations: normalized
  };
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function validCoords(coords) {
  return Array.isArray(coords) && coords.length === 2 && coords.every(Number.isFinite) &&
    Math.abs(coords[0]) <= 180 && Math.abs(coords[1]) <= 90;
}

function districtCoords(value) {
  if (typeof value !== 'string') return null;
  const parts = value.split(',');
  if (parts.length !== 2 || parts.some((part) => !part.trim())) return null;
  const coords = parts.map(Number);
  return validCoords(coords) ? coords : null;
}

function districtPaths(polyline) {
  if (typeof polyline !== 'string') return [];
  return polyline.split('|').map((ring) => {
    const points = [];
    for (const value of ring.split(';')) {
      const coords = districtCoords(value);
      if (!coords) continue;
      const previous = points.at(-1);
      if (!previous || Math.hypot(coords[0] - previous[0], coords[1] - previous[1]) >= 0.00055) points.push(coords);
    }
    return points;
  }).filter((ring) => ring.length >= 3);
}

function makeDistrictLookup(apiKey, request = fetch, intervalMs = 360) {
  let nextRequestAt = 0;
  async function lookup(code, subdistrict, extensions, diagnostics) {
    const time = Math.max(nextRequestAt, Date.now());
    nextRequestAt = time + intervalMs;
    if (time > Date.now()) await new Promise((resolve) => setTimeout(resolve, time - Date.now()));
    const url = new URL('https://restapi.amap.com/v3/config/district');
    url.search = new URLSearchParams({ key: apiKey, keywords: code, subdistrict, extensions }).toString();
    const { response, data } = await queryAmap(request, url, undefined, diagnostics);
    if (!response.ok || data?.status !== '1' || !Array.isArray(data.districts)) {
      diagnostics.reason = 'upstream_error';
      throw new Error('行政区查询失败');
    }
    return data.districts;
  }

  return async (region, cityId = region) => {
    const catalog = { segment: 'catalog', districtCode: null, infocode: null };
    let city;
    try {
      [city] = await lookup(region, '2', 'base', catalog);
    } catch (error) {
      console.warn('[district]', JSON.stringify({ city: cityId, failures: [catalog] }));
      throw error;
    }
    const pending = Array.isArray(city?.districts) ? [...city.districts] : [];
    const codes = new Set();
    while (pending.length) {
      const district = pending.shift();
      if (district.level === 'district' && /^\d{6}$/.test(district.adcode)) codes.add(district.adcode);
      else if (Array.isArray(district.districts)) pending.push(...district.districts);
    }
    if (!codes.size) {
      console.warn('[district]', JSON.stringify({ city: cityId, failures: [{ ...catalog, reason: 'empty_catalog' }] }));
      throw new Error('未返回区划目录');
    }

    const districts = [];
    const failures = [];
    for (const code of codes) {
      const diagnostics = { segment: 'boundary', districtCode: code, infocode: null };
      try {
        const boundaries = await lookup(code, '0', 'all', diagnostics);
        const area = boundaries.find((item) => item.adcode === code);
        const paths = districtPaths(area?.polyline);
        const center = districtCoords(area?.center);
        if (!paths.length || typeof area?.name !== 'string' || !area.name.trim()) {
          failures.push({ ...diagnostics, reason: 'missing_boundary' });
          continue;
        }
        districts.push({ name: area.name, center, paths });
      } catch {
        failures.push(diagnostics);
      }
    }
    if (failures.length) console.warn('[district]', JSON.stringify({ city: cityId, failures }));
    if (!districts.length) throw new Error('未返回行政区边界');
    return { districts, missing: failures.length };
  };
}

const assets = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/cities-data.js': ['cities-data.js', 'text/javascript'],
  ...Object.fromEntries(Object.values(CITY_INFO).map(({ dataUrl }) =>
    [dataUrl, [dataUrl.slice(1), 'application/json']]))
};

function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(payload));
}

async function hotelQuotesResponse(request, response, getQuotes) {
  if (request.method !== 'POST') return json(response, 405, { error: '请使用 POST 请求。' });
  let input;
  try {
    input = await readJson(request);
  } catch {
    return json(response, 400, { error: '请求格式不正确。' });
  }
  const { city, stationIds, checkIn, checkOut, tier = 3 } = input ?? {};
  if (typeof city !== 'string' || !Object.hasOwn(CITY_INFO, city) ||
    !Array.isArray(stationIds) || stationIds.length < 1 || stationIds.length > MAX_COMPARE_STATIONS ||
    new Set(stationIds).size !== stationIds.length || !stationIds.every((id) => typeof id === 'string')) {
    return json(response, 400, { error: '请选择有效的城市和住宿站。' });
  }
  if (!Number.isInteger(tier) || !Object.hasOwn(HOTEL_TIERS, tier)) {
    return json(response, 400, { error: '请选择有效的酒店档次。' });
  }
  const validDate = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  if (!validDate(checkIn) || !validDate(checkOut) || checkIn < today || checkOut <= checkIn) {
    return json(response, 400, { error: '请选择有效的入住和退房日期。' });
  }
  if (!getQuotes) {
    console.warn('[hotel-quotes]', JSON.stringify({ city, tier, stationCount: stationIds.length, reason: 'missing_config' }));
    return json(response, 503, { error: '实时住宿查价暂未开通，可前往飞猪查看。' });
  }
  const { name, dataUrl } = CITY_INFO[city];
  const { stations } = require('.' + dataUrl);
  if (!stationIds.every((id) => Object.hasOwn(stations, id))) {
    return json(response, 400, { error: '住宿站不属于该城市。' });
  }
  const started = Date.now();
  const attempts = new Map();
  const lastError = new Map();
  async function quoteStation(stationId) {
    const { name: stationName, coords } = stations[stationId];
    attempts.set(stationId, (attempts.get(stationId) ?? 0) + 1);
    try {
      const quote = await getQuotes({ city: name, stationId, stationName: stationName.endsWith('站') ? stationName : `${stationName}地铁站`, coords, checkIn, checkOut, tier });
      lastError.delete(stationId);
      return { stationId, ...quote };
    } catch (error) {
      const { httpStatus } = error ?? {};
      lastError.set(stationId, Number.isInteger(httpStatus) ? { reason: 'upstream_http_error', httpStatus }
        : { reason: error?.name === 'TimeoutError' ? 'timeout'
          : error?.name === 'SyntaxError' ? 'invalid_json' : 'provider_error' });
      return { stationId, unavailable: true };
    }
  }
  const quotes = await Promise.all(stationIds.map(quoteStation));
  const needsRetry = (quote) => quote.unavailable || quote.sampleCount === 0;
  for (let attempt = 1; attempt < MAX_HOTEL_QUOTE_ATTEMPTS && quotes.some(needsRetry); attempt++) {
    if (response.destroyed) return;
    await delay(HOTEL_QUOTE_RETRY_DELAY);
    for (const [index, quote] of quotes.entries()) {
      if (response.destroyed) return;
      if (needsRetry(quote)) quotes[index] = await quoteStation(quote.stationId);
    }
  }
  if (response.destroyed) return;
  const summary = quotes.map(({ stationId, unavailable, sampleCount, reason }) => ({
    stationId, stationName: stations[stationId].name, attempts: attempts.get(stationId),
    outcome: unavailable ? 'lookup_failed' : sampleCount > 0 ? 'quoted' : 'no_matching_quotes',
    sampleCount: unavailable ? null : sampleCount,
    ...(unavailable ? lastError.get(stationId) : { reason })
  }));
  const log = summary.some((station) => station.outcome === 'lookup_failed') ? console.warn : console.info;
  log('[hotel-quotes]', JSON.stringify({ city, tier, elapsedMs: Date.now() - started, stations: summary }));
  return json(response, 200, { quotes, radiusMeters: RADIUS_METERS, sampleLimit: MAX_SAMPLES });
}

function createServer(search, options = {}) {
  const { amapKey, storyteller, flyaiKey } = options.config ?? loadLocalConfig();
  search ??= makePlaceSearch(amapKey);
  const transit = options.transit ?? (amapKey ? makeTransitSearch(amapKey) : null);
  const searchAccess = options.access ?? (amapKey ? makeAccessSearch(amapKey) : null);
  const writeShare = options.writeShare ?? makeShareCopy(storyteller);
  const summaryReady = Boolean(storyteller?.apiKey && storyteller.baseUrl && storyteller.model);
  const writeSummary = options.summary ?? (summaryReady ? makeSummaryCopy(storyteller) : null);
  const getDistricts = options.districts ?? (amapKey ? makeDistrictLookup(amapKey) : null);
  const getQuotes = options.hotelQuotes ?? (flyaiKey ? makeHotelQuotes(findHotels(flyaiKey)) : null);
  const runLodgingAgent = options.lodgingAgent ?? createLodgingAgent({ storyteller, transit, getQuotes });
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/hotel-quotes') return hotelQuotesResponse(request, response, getQuotes);
    if (url.pathname === '/api/lodging-agent') {
      if (request.method !== 'POST') return json(response, 405, { error: '请使用 POST 请求。' });
      let input;
      try { input = await readJson(request); }
      catch { return json(response, 400, { error: '请求格式不正确。' }); }
      try {
        const result = await runLodgingAgent(input);
        return json(response, result.status === 'error' ? 400 : 200, result);
      } catch (error) {
        const safeMessage = String(error?.message || 'unknown error')
          .replace(/Bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
          .replace(/([?&](?:key|api[_-]?key|token)=)[^&\s]+/gi, '$1[redacted]')
          .slice(0, 180);
        console.warn('[lodging-agent]', JSON.stringify({
          reason: error?.name === 'TimeoutError' ? 'timeout' : 'runtime_error',
          errorName: String(error?.name || 'Error').slice(0, 40),
          message: safeMessage
        }));
        return json(response, 502, {
          status: 'error',
          error: '住宿推荐服务内部异常。请查看运行服务的终端日志中的 [lodging-agent] 记录。',
          assistantMessage: '刚才没能算出推荐结果，稍后再试一次吧。'
        });
      }
    }
    if (['/api/routes', '/api/share', '/api/access-legs', '/api/summary'].includes(url.pathname)) {
      if (request.method !== 'POST') return json(response, 405, { error: '请使用 POST 请求。' });
      let body;
      try {
        body = await readJson(request);
      } catch {
        return json(response, 400, { error: '请求格式不正确。' });
      }

      if (url.pathname === '/api/share') {
        const routeOptions = body?.options;
        if (!Array.isArray(routeOptions) || routeOptions.length < 1 || routeOptions.length > MAX_COMPARE_STATIONS ||
          routeOptions.some((route) => !Number.isInteger(route?.minutes) || route.minutes < 1 ||
            !Number.isInteger(route.transfers) || route.transfers < 0)) {
          return json(response, 400, { error: '请先查询至少一条路线。' });
        }
        try {
          return json(response, 200, { copy: await writeShare(routeOptions.map(({ minutes, transfers }) => ({ minutes, transfers }))) });
        } catch {
          return json(response, 502, { error: 'AI 暂时不可用，可用模板导出。' });
        }
      }

      if (url.pathname === '/api/summary') {
        const facts = summaryFactsFromInput(body);
        if (!facts) return json(response, 400, { error: '总结所需的信息不完整。' });
        if (!writeSummary) {
          logSummaryFailure('missing_config');
          return json(response, 503, { error: 'AI 整理暂未配置，可使用模板。' });
        }
        try {
          const text = await writeSummary(facts);
          if (!text) return json(response, 502, { error: 'AI 暂时不可用，可使用模板。' });
          return json(response, 200, { text });
        } catch {
          logSummaryFailure('summary_error');
          return json(response, 502, { error: 'AI 暂时不可用，可使用模板。' });
        }
      }

      if (url.pathname === '/api/access-legs') {
        const { mode, legs } = body || {};
        if (!ACCESS_MODES.has(mode) || !Array.isArray(legs) || !legs.length || legs.length > MAX_COMPARE_STATIONS ||
          legs.some((leg) => !validCoords(leg?.from) || !validCoords(leg.to))) {
          return json(response, 400, { error: '请选择有效的接驳方式和起终点。' });
        }
        if (!searchAccess) return json(response, 503, { error: '接驳查询需要配置高德 Web 服务 Key。' });
        return json(response, 200, { results: await Promise.all(legs.map(({ from, to }) => accessLeg(searchAccess, mode, from, to))) });
      }

      const { cityId, stationIds, destination, destinationStationId, stationTrip, origin,
        firstMode = 'walking', lastMode = 'walking' } = body || {};
      if (!Object.hasOwn(CITY_INFO, cityId) || !validCoords(destination) ||
        !Array.isArray(stationIds) || stationIds.length < 1 || stationIds.length > MAX_COMPARE_STATIONS ||
        stationIds.some((id) => typeof id !== 'string') || new Set(stationIds).size !== stationIds.length) {
        return json(response, 400, { error: '请选择城市、目的地和 1–3 个不同的出发站。' });
      }
      if (origin !== undefined && (!validCoords(origin) || !ACCESS_MODES.has(firstMode) || !ACCESS_MODES.has(lastMode))) {
        return json(response, 400, { error: '请选择有效的住宿出发点和接驳方式。' });
      }
      if (stationTrip && !ACCESS_MODES.has(lastMode)) {
        return json(response, 400, { error: '请选择有效的最后一段出行方式。' });
      }
      if (!transit) return json(response, 503, { error: '服务端尚未配置路线查询所需的高德 Web 服务 Key。' });
      let stations;
      try {
        const file = path.join(__dirname, CITY_INFO[cityId].dataUrl.slice(1));
        ({ stations } = JSON.parse(await fs.readFile(file, 'utf8')));
      } catch {
        return json(response, 500, { error: '读取出发站失败。' });
      }
      if (stationIds.some((id) => !Object.hasOwn(stations, id))) {
        return json(response, 400, { error: '出发站不在当前城市。' });
      }
      if (stationTrip && (stationIds.length !== 1 || !Object.hasOwn(stations, destinationStationId))) {
        return json(response, 400, { error: '请选择一个住宿站和当前城市的目的地。' });
      }
      const tripRequest = stationTrip ? new AbortController() : null;
      if (tripRequest) response.once('close', () => tripRequest.abort());
      const results = await Promise.all(stationIds.map(async (stationId) => {
        try {
          const station = stations[stationId];
          if (stationTrip) {
            return await findStationTrip({ cityId, stationId, station, destination, destinationStationId,
              destinationStation: stations[destinationStationId], lastMode, signal: tripRequest.signal, transit, searchAccess });
          }
          const route = await transit(TRANSIT_CITY_CODES[cityId], station.coords, destination,
            origin ? station.name : undefined);
          if (!origin) return { stationId, route };
          if (!route) return { stationId, route: null, error: '未查到从这个站上车的地铁路线，请试试其他站。' };
          const { boardingCoords, alightingCoords, metroSeconds, legs } = route;
          const [first, last] = await Promise.all([
            accessLeg(searchAccess, firstMode, origin, boardingCoords),
            accessLeg(searchAccess, lastMode, alightingCoords, destination)
          ]);
          return { stationId, route: { legs, metroSeconds, access: { first, last } } };
        } catch (error) {
          const known = ['高德查路线超时，请重试。', TRANSIT_KEY_ERROR];
          return { stationId, route: null, error: known.includes(error.message) ? error.message : '该站暂时查不到路线。' };
        }
      }));
      if (!response.destroyed) return json(response, 200, { results });
      return;
    }
    if (request.method !== 'GET') return json(response, 405, { error: '仅支持 GET 请求。' });

    if (url.pathname === '/api/districts') {
      const cityId = url.searchParams.get('city');
      if (!Object.hasOwn(CITY_INFO, cityId)) return json(response, 400, { error: '请选择已支持的城市。' });
      if (!getDistricts) return json(response, 503, { error: '行政区查询需要配置高德 Web 服务 Key。' });
      try {
        return json(response, 200, await getDistricts(CITY_INFO[cityId].region, cityId));
      } catch {
        return json(response, 502, { error: '暂时查不到行政区界，请稍后重试。' });
      }
    }

    if (url.pathname === '/api/places') {
      const cityId = url.searchParams.get('city');
      const query = url.searchParams.get('q')?.trim();
      if (!Object.hasOwn(CITY_INFO, cityId) || !query || query.length > 80) {
        return json(response, 400, { error: '请选择已支持的城市，并输入地点名称或地址。' });
      }
      try {
        const places = await search(CITY_INFO[cityId].region, query);
        return json(response, 200, { places });
      } catch (error) {
        if (error.status === 503) return json(response, 503, { error: error.message });
        if (error.name === 'TimeoutError') return json(response, 504, { error: '地点搜索超时，请稍后重试。' });
        const message = error.message.startsWith('高德 Web 服务 Key') ? error.message : '地点搜索服务暂时不可用。';
        return json(response, 502, { error: message });
      }
    }

    if (!Object.hasOwn(assets, url.pathname)) return json(response, 404, { error: '页面不存在。' });
    const [file, type] = assets[url.pathname];
    try {
      const body = await fs.readFile(path.join(__dirname, file));
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      response.end(body);
    } catch {
      json(response, 500, { error: '读取页面失败。' });
    }
  });
}

module.exports = { createServer, loadLocalConfig, makePlaceSearch, makeTransitSearch, makeAccessSearch, makeShareCopy, makeDistrictLookup, makeSummaryCopy };
if (require.main === module) {
  const port = Number(process.env.PORT || '8717');
  const host = process.env.RENDER === 'true' ? '0.0.0.0' : '127.0.0.1';
  const config = loadLocalConfig();
  createServer(undefined, { config }).listen(port, host, () => {
    console.log(`沿线住：http://${host}:${port}`);
    if (!config.amapKey) {
      console.log('未配置 AMAP_WEB_SERVICE_KEY，实时搜索、行政区和路线查询不可用。');
    }
    if (!config.storyteller.apiKey || !config.storyteller.baseUrl || !config.storyteller.model) {
      console.log('硅基流动配置不完整，分享文案将使用模板。');
    }
  });
}
