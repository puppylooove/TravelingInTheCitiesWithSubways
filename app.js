const TRANSFER_WEIGHT = 4;
const LODGING_ROUTE_CACHE_TTL = 5 * 60 * 1000;
const MAX_PLACE_SEARCH_ATTEMPTS = 5;
const PLACE_SEARCH_RETRY_DELAY = 200;

function buildNetwork(stations, lines) {
  const graph = new Map();
  const served = new Map();
  const key = (line, station) => JSON.stringify([line, station]);
  const connect = (a, b, stops, transfers) => {
    graph.get(a).push({ to: b, stops, transfers });
    graph.get(b).push({ to: a, stops, transfers });
  };
  const lineStations = new Map();
  for (const line of lines) {
    const names = [...new Set(line.paths.flat())];
    lineStations.set(line.id, names);
    for (const station of names) {
      const id = key(line.id, station);
      graph.set(id, []);
      if (!served.has(station)) served.set(station, []);
      served.get(station).push(id);
    }
    for (const path of line.paths) {
      for (let i = 1; i < path.length; i++) {
        connect(key(line.id, path[i - 1]), key(line.id, path[i]), 1, 0);
      }
    }
  }
  for (const stationNodes of served.values()) {
    stationNodes.forEach((node, index) => {
      for (const other of stationNodes.slice(index + 1)) connect(node, other, 0, 1);
    });
  }

  const score = (route) => route.stops + TRANSFER_WEIGHT * route.transfers;
  const compare = (a, b) => score(a) - score(b) || a.transfers - b.transfers;
  function distances(startNodes, previous) {
    const dist = new Map();
    const queue = new Set(startNodes);
    for (const node of queue) dist.set(node, { stops: 0, transfers: 0 });
    while (queue.size > 0) {
      let current;
      for (const node of queue) {
        if (current === undefined || compare(dist.get(node), dist.get(current)) < 0) current = node;
      }
      queue.delete(current);
      const cost = dist.get(current);
      for (const edge of graph.get(current)) {
        const next = { stops: cost.stops + edge.stops, transfers: cost.transfers + edge.transfers };
        if (!dist.has(edge.to) || compare(next, dist.get(edge.to)) < 0) {
          dist.set(edge.to, next);
          previous?.set(edge.to, current);
          queue.add(edge.to);
        }
      }
    }
    return dist;
  }

  function routes(line, from) {
    const start = key(line, from);
    const dist = graph.has(start) ? distances([start]) : new Map();
    const results = new Map();
    for (const [station, nodes] of served) {
      for (const node of nodes) {
        const route = dist.get(node);
        if (route && (!results.has(station) || compare(route, results.get(station)) < 0)) results.set(station, route);
      }
    }
    return results;
  }

  function journey(line, from, destinations) {
    const start = key(line, from);
    const previous = new Map();
    const dist = graph.has(start) ? distances([start], previous) : new Map();
    const segments = new Map();
    const reached = new Set();
    for (const stationId of destinations) {
      let node;
      for (const candidate of served.get(stationId) || []) {
        if (dist.has(candidate) && (!node || compare(dist.get(candidate), dist.get(node)) < 0)) node = candidate;
      }
      if (!node) continue;
      reached.add(stationId);
      while (previous.has(node)) {
        const parent = previous.get(node);
        const [lineId, to] = JSON.parse(node);
        const [previousLine, from] = JSON.parse(parent);
        if (lineId === previousLine) {
          if (!segments.has(lineId)) segments.set(lineId, new Map());
          const pair = from < to ? [from, to] : [to, from];
          segments.get(lineId).set(pair.join('|'), pair);
        }
        node = parent;
      }
    }
    return { segments, reached };
  }

  function nearest([lon, lat]) {
    let closest;
    let smallest = Infinity;
    const longitudeScale = Math.cos(lat * Math.PI / 180);
    for (const [stationId, { coords: [x, y] }] of Object.entries(stations)) {
      const distance = ((x - lon) * longitudeScale) ** 2 + (y - lat) ** 2;
      if (distance < smallest) {
        closest = stationId;
        smallest = distance;
      }
    }
    return closest;
  }

  function stationCandidates(points) {
    if (!points.length) return [];
    const costsByTarget = new Map();
    for (const { stationId } of points) {
      if (!costsByTarget.has(stationId)) costsByTarget.set(stationId, distances(served.get(stationId) || []));
    }
    const recommendations = [];
    for (const line of lines) {
      for (const stationId of lineStations.get(line.id)) {
        const routeList = points.map((point) => costsByTarget.get(point.stationId).get(key(line.id, stationId)));
        if (routeList.some((route) => !route)) continue;
        const total = routeList.reduce((sum, route) => sum + score(route), 0);
        const longest = Math.max(...routeList.map(score));
        const direct = routeList.filter((route) => route.transfers === 0).length;
        recommendations.push({ line, stationId, routeList, total, longest, direct });
      }
    }
    return recommendations;
  }

  const compareCandidates = (a, b) => a.total - b.total || a.longest - b.longest;
  const sortCandidates = (a, b) => compareCandidates(a, b) || b.direct - a.direct;
  function rank(points) {
    const byLine = new Map();
    for (const candidate of stationCandidates(points)) {
      const best = byLine.get(candidate.line.id);
      if (!best || compareCandidates(candidate, best) < 0) byLine.set(candidate.line.id, candidate);
    }
    return [...byLine.values()].sort(sortCandidates);
  }

  function rankStations(points, limit = 3) {
    const seen = new Set();
    const ranked = [];
    for (const candidate of stationCandidates(points).sort(sortCandidates)) {
      if (seen.has(candidate.stationId)) continue;
      seen.add(candidate.stationId);
      ranked.push(candidate);
      if (ranked.length === limit) break;
    }
    return ranked;
  }

  return { rank, rankStations, routes, journey, nearest };
}

function ctripSearchQuery(cityName, stationName) {
  const stationSearch = stationName.endsWith('地铁站') ? stationName : `${stationName}地铁站`;
  return `${cityName} ${stationSearch}`;
}

function groupLineSections({ paths }) {
  const edge = (a, b) => a < b ? `${a}|${b}` : `${b}|${a}`;
  const counts = new Map();
  for (const path of paths) {
    const edges = new Set(path.slice(1).map((id, i) => edge(path[i], id)));
    for (const id of edges) counts.set(id, (counts.get(id) || 0) + 1);
  }
  if (!Array.from(counts.values()).some((count) => count > 1)) {
    const seen = new Set();
    const sections = paths.map((path) => ({
      type: paths.length > 1 ? 'section' : 'whole',
      from: path[0],
      to: path.at(-1),
      stationIds: path.filter((id) => !seen.has(id) && seen.add(id))
    }));
    return { sections, junctions: [], terminals: [] };
  }

  const shared = new Map();
  const branches = [];
  for (const path of paths) {
    let start = 0;
    while (start < path.length - 1) {
      const isShared = counts.get(edge(path[start], path[start + 1])) > 1;
      let end = start + 1;
      while (end < path.length - 1 && (counts.get(edge(path[end], path[end + 1])) > 1) === isShared) end++;
      const segment = path.slice(start, end + 1);
      if (isShared) {
        const forward = segment.join('|');
        const reverse = [...segment].reverse().join('|');
        const key = forward < reverse ? forward : reverse;
        if (!shared.has(key)) shared.set(key, segment);
      } else branches.push(segment);
      start = end;
    }
  }

  const tracks = [...shared.values()];
  const sharedStations = new Set(tracks.flat());
  const junctions = new Set();
  const terminals = new Set();
  const used = new Set();
  const section = (type, path) => ({
    type, from: path[0], to: path.at(-1),
    stationIds: path.filter((id) => !used.has(id) && used.add(id))
  });
  const sections = tracks.map((path) => section('shared', path));
  for (const segment of branches) {
    const path = !sharedStations.has(segment[0]) && sharedStations.has(segment.at(-1)) ? [...segment].reverse() : segment;
    for (const end of [path[0], path.at(-1)]) {
      if (sharedStations.has(end)) junctions.add(end);
      else terminals.add(end);
    }
    const branch = section('branch', path);
    if (branch.stationIds.length) sections.push(branch);
  }
  return { sections, junctions: [...junctions], terminals: [...terminals] };
}

function getCtripStay(ctrip, cityName, stationId, stationName) {
  const base = `https://hotels.ctrip.com/hotel/${ctrip.cityPath}`;
  if (Object.hasOwn(ctrip.byStation, stationId)) return { url: `${base}/s${ctrip.byStation[stationId]}` };
  return { url: base, query: ctripSearchQuery(cityName, stationName) };
}

function getFliggyStay(city, stationName, checkIn, checkOut) {
  const url = new URL('https://hotel.fliggy.com/hotel_list3.htm');
  // Beijing and Shanghai use the municipality's city code on the hotel page.
  const cityCode = city.region.endsWith('0000') ? `${city.region.slice(0, 2)}0100` : city.region;
  url.search = new URLSearchParams({
    city: cityCode, cityName: `${city.name}市`,
    keywords: stationName.endsWith('站') ? stationName : `${stationName}地铁站`, _output_charset: 'utf8'
  });
  if (checkIn && checkOut > checkIn) {
    url.searchParams.set('checkIn', checkIn);
    url.searchParams.set('checkOut', checkOut);
  }
  return url.href;
}

function routeSteps({ legs }) {
  const steps = [];
  for (const [index, { line, board, alight, direction, stops }] of legs.entries()) {
    const previous = legs[index - 1];
    if (previous) {
      const transfer = previous.alight === board ? `在${board}` : `从${previous.alight}步行至${board}，`;
      steps.push({ kind: 'transfer', label: '换乘', title: `${transfer}换乘${line}` });
    }
    const heading = !direction ? '方向待确认' : /^(内圈|外圈|内环|外环)$/.test(direction) ? direction : `往${direction}`;
    const stopCount = Number.isInteger(stops) && stops > 0 ? `坐 ${stops} 站` : '站数待确认';
    steps.push({
      kind: 'ride', label: '乘车', title: `${line} · ${heading} · ${stopCount}`,
      detail: `${board}上车 → ${alight}下车`
    });
  }
  return steps;
}

function formatSteps(steps) {
  return steps.map(({ label, title, detail }) =>
    `【${label}】${title}${detail ? `｜${detail}` : ''}`).join('\n') || '步行可到';
}

function formatRoute(route) {
  return formatSteps(routeSteps(route));
}

const ACCESS_MODE_NAMES = { walking: '步行', bicycling: '骑行', driving: '驾车' };
const formatDuration = (seconds) => Number.isFinite(seconds) ? `约 ${Math.ceil(seconds / 60)} 分钟` : '耗时待确认';

function formatDistance(meters) {
  if (!Number.isFinite(meters)) return '距离待确认';
  return meters < 1000 ? `${Math.round(meters)} 米` : `${Math.round(meters / 100) / 10} 公里`;
}

function comparisonMinutes(route) {
  if (!route.access) return route.minutes;
  const parts = [route.access.first.seconds, route.metroSeconds, route.access.last.seconds];
  return parts.every(Number.isFinite) ? Math.ceil(parts.reduce((sum, seconds) => sum + seconds, 0) / 60) : null;
}

function tripSections(route, origin, destination) {
  const board = route.legs[0].board;
  const alight = route.legs.at(-1).alight;
  const section = (label, from, to, detail, steps) => ({ label, from, to, title: `${from} → ${to}`, detail, steps });
  const accessDetail = ({ mode, seconds, meters }) => `${ACCESS_MODE_NAMES[mode]} · ${formatDuration(seconds)} · ${formatDistance(meters)}`;
  return [
    section('出发接驳', origin, board, accessDetail(route.access.first)),
    section('地铁', board, alight, formatDuration(route.metroSeconds), routeSteps(route)),
    section('到达接驳', alight, destination, accessDetail(route.access.last))
  ];
}

function formatShareMessage(destination, results, copy = null) {
  const routes = results.map(({ name, route, originName }) => {
    if (!route) return `从${name}出发的路线还待确认。`;
    if (!route.access) return `从${name}附近出发，约 ${route.minutes} 分钟\n${formatRoute(route)}`;
    const minutes = comparisonMinutes(route);
    const sections = tripSections(route, originName, destination).map(({ label, title, detail, steps }) =>
      `【${label}】${title} · ${detail}${steps ? `\n${formatSteps(steps)}` : ''}`);
    return [`经${name}出发，${minutes === null ? '总耗时待确认' : `总耗时约 ${minutes} 分钟`}`, ...sections].join('\n');
  });
  return [`目的地：${destination}`, ...routes, copy?.closing || '我们可以结合住宿价格选一个方便的站。'].join('\n\n');
}

function summaryDateLabel(value) {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(typeof value === 'string' ? value : '');
  return match ? `${Number(match[1])}月${Number(match[2])}日` : '';
}

// 总结里的每个数字都由这里拼进去，模板和 AI 文案共用同一份事实。
function buildSummaryTemplate(facts, copy) {
  const { city, checkIn, checkOut, nights, tierLabel, place, placeCount = 1, stations = [] } = facts || {};
  if (!stations.length) return '先勾选至少一个站点，再生成分享文案。';
  const ok = stations.filter((item) => item.ok);
  if (!ok.length) return '至少得有一个查到报价的站才能生成分享文案。';
  const unit = nights === 1 ? '/晚' : '';
  const dates = summaryDateLabel(checkIn) && summaryDateLabel(checkOut)
    ? `${summaryDateLabel(checkIn)}—${summaryDateLabel(checkOut)}` : '';
  const intro = [city, dates, `${tierLabel}酒店`, nights ? `${nights} 晚` : '报价'].filter(Boolean).join(' ').concat('：');
  const lines = stations.map((station) => {
    const commute = Number.isFinite(station.minutes) && place
      ? `；去${place}${placeCount > 1 ? '等地点' : ''}约 ${station.minutes} 分钟` : '';
    if (station.ok) {
      return `• ${station.name}：均价 ¥${station.mean}${unit}，中位价 ¥${station.median}${unit}，样本 ${station.sampleCount} 家${commute}。`;
    }
    return `• ${station.name}：${station.reasonLabel}，暂时不推荐。`;
  });
  const lowest = ok.reduce((best, item) => !best || item.mean < best.mean ? item : best, null);
  const extra = stations.length > ok.length
    ? `另外 ${stations.length - ok.length} 个站要么没酒店要么没像样的报价，别选。` : '';
  const advice = stations.length > 1
    ? `按上面的报价，${lowest.name}的均价最低，想省预算可以优先看它。`
    : `上面是${lowest.name}的报价，可以先按这个预算挑房。`;
  const pieces = [
    [copy?.intro, intro].filter(Boolean).join('\n'),
    lines.join('\n'),
    copy?.advice || [advice, extra].filter(Boolean).join(' ')
  ];
  return pieces.join('\n\n');
}

const SHARE_VERSION = 1;
const SHARE_PARAM = 's';
const SHARE_MODES = new Set(['walking', 'bicycling', 'driving']);
const SHARE_TIERS = new Set([3, 4, 5]);
const SHARE_MAX_PLACES = 40;
const SHARE_MAX_LENGTH = 4096;

function shareToBase64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function shareFromBase64Url(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) {
    throw new Error('分享链接参数格式不正确。');
  }
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  let binary;
  try {
    binary = atob(base64 + '='.repeat((4 - base64.length % 4) % 4));
  } catch {
    throw new Error('分享链接参数格式不正确。');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// LZ4-style back references keep the payload small without async compression APIs.
function compressShareBytes(input) {
  const output = [];
  const table = new Map();
  let flagIndex = -1;
  let flagBit = 0;
  const startToken = () => {
    if (flagIndex < 0 || flagBit === 8) {
      flagIndex = output.length;
      output.push(0);
      flagBit = 0;
    }
    return flagIndex;
  };
  const pair = (index) => (input[index] << 8) | input[index + 1];
  let index = 0;
  while (index < input.length) {
    let length = 0;
    let offset = 0;
    if (index + 2 < input.length) {
      const key = pair(index);
      const candidate = table.get(key);
      if (candidate !== undefined) {
        const distance = index - candidate;
        let matched = 0;
        while (matched < 18 && index + matched < input.length && input[candidate + matched] === input[index + matched]) matched++;
        if (matched >= 3 && distance <= 4096) {
          length = matched;
          offset = distance;
        }
      }
      table.set(key, index);
    }
    const flag = startToken();
    if (length) {
      output[flag] |= 1 << flagBit;
      flagBit++;
      const value = ((offset - 1) << 4) | (length - 3);
      output.push(value >> 8, value & 255);
      for (let next = index + 1; next < index + length; next++) {
        if (next + 2 < input.length) table.set(pair(next), next);
      }
      index += length;
    } else {
      flagBit++;
      output.push(input[index]);
      index++;
    }
  }
  return Uint8Array.from(output);
}

function decompressShareBytes(input) {
  const output = [];
  let flag = 0;
  let bit = 8;
  let index = 0;
  while (index < input.length) {
    if (bit === 8) {
      flag = input[index++];
      bit = 0;
    }
    if (flag & (1 << bit)) {
      if (index + 1 >= input.length) throw new Error('分享链接参数被截断。');
      const value = (input[index] << 8) | input[index + 1];
      index += 2;
      const offset = (value >> 4) + 1;
      const length = (value & 15) + 3;
      const start = output.length - offset;
      if (start < 0) throw new Error('分享链接参数格式不正确。');
      for (let i = 0; i < length; i++) output.push(output[start + i]);
    } else {
      output.push(input[index++]);
    }
    bit++;
  }
  return Uint8Array.from(output);
}

function encodeShareState(state) {
  return shareToBase64Url(compressShareBytes(new TextEncoder().encode(JSON.stringify(state))));
}

function decodeShareState(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > SHARE_MAX_LENGTH) {
    throw new Error('分享链接参数不完整。');
  }
  const bytes = decompressShareBytes(shareFromBase64Url(value));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function buildShareState({ cityId, lineId = '', stationId = '', checkIn = '', checkOut = '', tier = 3, lastMode = 'walking', points = [] }) {
  return {
    v: SHARE_VERSION,
    c: cityId,
    l: stationId ? lineId : '',
    s: stationId,
    in: checkIn,
    out: checkOut,
    t: Number(tier),
    m: lastMode,
    p: points.map((point) => point.added
      ? {
          n: point.name, a: 1, s: point.stationId, d: point.address || '',
          x: Number(Number(point.coords[0]).toFixed(5)), y: Number(Number(point.coords[1]).toFixed(5)),
          c: point.adcode || ''
        }
      : { n: point.name })
  };
}

function readShareState(raw, data) {
  const fail = () => { throw new Error('分享链接内容有误。'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail();
  if (raw.v !== SHARE_VERSION) fail();
  if (!data || typeof data.id !== 'string' || raw.c !== data.id) fail();

  const state = {
    cityId: raw.c, lineId: '', stationId: '',
    checkIn: '', checkOut: '', tier: 3, mode: 'walking', places: new Map()
  };
  const lineId = typeof raw.l === 'string' ? raw.l : '';
  const stationId = typeof raw.s === 'string' ? raw.s : '';
  if (stationId && !lineId) fail();
  if (lineId) {
    if (!Array.isArray(data.lines) || !data.lines.some((line) => line.id === lineId)) fail();
    state.lineId = lineId;
  }
  if (stationId) {
    if (!Object.hasOwn(data.stations, stationId)) fail();
    const line = data.lines.find((item) => item.id === lineId);
    if (!line.paths.some((path) => path.includes(stationId))) fail();
    state.stationId = stationId;
  }

  const checkIn = typeof raw.in === 'string' ? raw.in : '';
  const checkOut = typeof raw.out === 'string' ? raw.out : '';
  const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
  if (checkIn || checkOut) {
    if (!validDate(checkIn) || !validDate(checkOut) || checkOut <= checkIn) fail();
    state.checkIn = checkIn;
    state.checkOut = checkOut;
  } else if (raw.in || raw.out) {
    fail();
  }

  if (!SHARE_TIERS.has(raw.t)) fail();
  state.tier = raw.t;
  if (!SHARE_MODES.has(raw.m)) fail();
  state.mode = raw.m;

  if (!Array.isArray(raw.p) || raw.p.length > SHARE_MAX_PLACES) fail();
  const placesByName = new Map((data.places || []).map((place) => [place.name, place]));
  for (const item of raw.p) {
    if (!item || typeof item !== 'object') fail();
    const name = typeof item.n === 'string' ? item.n.trim() : '';
    if (!name || name.length > 80) fail();
    if (item.a) {
      const coords = [Number(item.x), Number(item.y)];
      if (!coords.every(Number.isFinite) || Math.abs(coords[0]) > 180 || Math.abs(coords[1]) > 90) fail();
      if (typeof item.s !== 'string' || !Object.hasOwn(data.stations, item.s)) fail();
      state.places.set(name, {
        id: name, name, coords, stationId: item.s, added: true,
        address: typeof item.d === 'string' ? item.d.slice(0, 120) : '',
        adcode: typeof item.c === 'string' && /^\d{6}$/.test(item.c) ? item.c : ''
      });
    } else {
      const place = placesByName.get(name);
      if (!place) fail();
      state.places.set(place.name, place);
    }
  }
  return state;
}

if (typeof module !== 'undefined') module.exports = {
  buildNetwork, getCtripStay, routeSteps, formatRoute, formatShareMessage, comparisonMinutes, groupLineSections,
  summaryDateLabel, buildSummaryTemplate,
  SHARE_VERSION, buildShareState, readShareState, encodeShareState, decodeShareState
};
if (typeof document !== 'undefined') startApp();

function startApp() {
  const points = new Map();
  const $ = (id) => document.getElementById(id);

  // ---- 数据埋点（TelemetryDeck）----
  const TD_APP_ID = '48F83509-FD59-4A48-BA25-E4BFA8A30571';
  const TD_NAMESPACE = 'com.puppylooove'; // dashboard 里找，没有就留空字符串
  const TD_ENDPOINT = TD_NAMESPACE
    ? `https://nom.telemetrydeck.com/v2/namespace/${TD_NAMESPACE}/`
    : 'https://nom.telemetrydeck.com/v2/';
  const isTelemetryTest = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  let tdClientUser = globalThis.crypto?.randomUUID?.();
  try {
    tdClientUser = localStorage.getItem('td_client_user') || tdClientUser;
    if (tdClientUser) localStorage.setItem('td_client_user', tdClientUser);
  } catch { /* Storage restrictions should not block the app. */ }
  function track(type, payload = {}) {
    if (!TD_APP_ID || !tdClientUser || location.protocol === 'file:') return;
    const body = JSON.stringify([{
      appID: TD_APP_ID,
      clientUser: tdClientUser,
      type,
      payload,
      isTestMode: isTelemetryTest,
      receivedAt: new Date().toISOString()
    }]);
    fetch(TD_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body,
      keepalive: true
    }).catch(() => {});  // 失败静默，不能影响主流程
  }

  const pages = ['city-page', 'places-page', 'results-page'].map($);
  const stepButtons = document.querySelectorAll('.steps button');
  let currentPageIndex = 0;
  const lodgingGuideStorageKey = 'ylz.lodgingGuideSeen.v3';
  let lodgingGuideStep = 'station';
  try {
    if (localStorage.getItem(lodgingGuideStorageKey) === '1') lodgingGuideStep = '';
  } catch { /* The guide can still be dismissed for the current page. */ }
  const map = $('metro-map');
  const styles = getComputedStyle(map);
  const pointColors = Object.fromEntries(['boarding', 'place', 'added', 'preview', 'preview-label'].map((role) =>
    [role, styles.getPropertyValue(`--map-${role}`).trim()]));
  const stationTooltip = $('station-tooltip');
  const districtToggle = $('district-toggle');
  const districtLayers = new Map();
  const cover = $('cover-map');
  const cityDataRequests = new Map();
  let coverData;
  let coverRequest;
  const view = { zoom: 1, x: 0, y: 0 };
  const checkboxes = new Map();
  const tripTrack = $('lodging-trips');
  const lodgingRouteCache = new Map();
  let cityId;
  let city;
  let stations;
  let lines;
  let ctrip;
  let network;
  let lineById;
  let placesByName;
  let bounds;
  let project;
  let pointer;
  let previewPoint = null;
  let districtsVisible = false;
  let districts = [];
  let showAllLines = false;
  let searchTimer;
  let searchRequest;
  let recommendation = [];
  let agentRecommendations = [];
  let agentState = {};
  let agentConversationId = globalThis.crypto?.randomUUID?.() || `stay-${Date.now()}`;
  let agentRequest;
  let agentPendingBubble;
  let hotelQuoteKey = '';
  let hotelQuoteTimer;
  let hotelQuoteRequest;
  let hotelQuotes;
  let stationQuote;
  let stationQuoteRequest;
  let mapJourney;
  let activeLine = '';
  let activeLineLayout;
  let activeStationId = '';
  let lastMode = 'walking';
  let lodgingTrips;

  function element(tag, label, className) {
    const node = document.createElement(tag);
    if (label !== undefined) node.textContent = label;
    if (className) node.className = className;
    return node;
  }

  function button(label, className, action) {
    const node = element('button', label, className);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  for (const [id, { name }] of Object.entries(CITY_INFO)) $('city').append(new Option(name, id));
  const cityNames = Object.values(CITY_INFO).map(({ name }) => name).join('、');
  $('supported-cities').textContent = `支持 ${cityNames}`;
  const localFile = location.protocol === 'file:';
  if (localFile) {
    $('local-service-notice').hidden = false;
    $('city-next').disabled = true;
  }
  const shareParam = new URLSearchParams(location.search).get(SHARE_PARAM);

  function cityBounds(stations) {
    const xs = Object.values(stations).map(({ coords: [lon] }) => lon);
    const ys = Object.values(stations).map(({ coords: [, lat] }) => lat);
    const minLon = Math.min(...xs), maxLon = Math.max(...xs);
    const minLat = Math.min(...ys), maxLat = Math.max(...ys);
    const center = [(minLon + maxLon) / 2, (minLat + maxLat) / 2];
    return { center, width: maxLon - minLon, height: maxLat - minLat, geoScale: Math.cos(center[1] * Math.PI / 180) };
  }

  function getCityData(id) {
    if (!cityDataRequests.has(id)) {
      const request = fetch(`.${CITY_INFO[id].dataUrl}`)
        .then((response) => {
          if (!response.ok) throw new Error('城市数据加载失败');
          return response.json();
        })
        .then((data) => ({ ...data, id, bounds: cityBounds(data.stations) }))
        .catch((error) => {
          cityDataRequests.delete(id);
          throw error;
        });
      cityDataRequests.set(id, request);
    }
    return cityDataRequests.get(id);
  }

  async function updateCover() {
    const id = $('city').value;
    if (localFile || !Object.hasOwn(CITY_INFO, id)) return;
    if (coverData?.id === id) return coverData;
    const request = getCityData(id);
    coverRequest = request;
    coverData = undefined;
    $('city-error').textContent = '';
    $('cover-city').textContent = CITY_INFO[id].name;
    $('cover-caption').textContent = '线网加载中…';
    drawMap(cover);
    try {
      const data = await request;
      if (coverRequest !== request || $('city').value !== id) return;
      coverData = data;
      $('cover-caption').textContent = '地铁线网';
      drawMap(cover);
      return data;
    } catch {
      if (coverRequest !== request || $('city').value !== id) return;
      $('cover-caption').textContent = '线网加载失败';
      $('city-error').textContent = '城市线网加载失败，请稍后重试。';
    }
  }

  function loadCity({ id, stations: nextStations, lines: nextLines, places, ctrip: nextCtrip, bounds: nextBounds }) {
    if (id === cityId) return;
    track('City.selected', { cityId: id, cityName: CITY_INFO[id]?.name ?? id });
    const nextNetwork = buildNetwork(nextStations, nextLines);
    cityId = id;
    city = CITY_INFO[id];
    stations = nextStations;
    lines = nextLines;
    ctrip = nextCtrip;
    network = nextNetwork;
    lineById = new Map(lines.map((line) => [line.id, line]));
    placesByName = new Map(places.map((place) => [place.name, place]));
    bounds = nextBounds;
    points.clear();
    previewPoint = null;
    districtsVisible = false;
    districts = [];
    updateDistrictToggle();
    setDistrictFeedback('');
    cancelLodgingTrips();
    cancelAgentRequest();
    recommendation = [];
    agentRecommendations = [];
    agentState = {};
    agentConversationId = globalThis.crypto?.randomUUID?.() || `stay-${Date.now()}`;
    $('stay-agent-messages').replaceChildren();
    resetHotelQuotes();
    resetStationQuote();
    mapJourney = undefined;
    activeLine = '';
    activeLineLayout = undefined;
    activeStationId = '';
    Object.assign(view, { zoom: 1, x: 0, y: 0 });
    $('point-query').value = '';
    queuePlaceSearch();
    $('places-title').textContent = `${city.name}想去哪里？`;
    $('results-title').textContent = `沿${city.name}地铁找住宿`;
    $('map-title').textContent = `${city.name}地铁全线网`;
    renderPlaceChoices();
  }

  function updatePageState(index) {
    stepButtons.forEach((step, i) => {
      step.disabled = i >= index;
      if (index === i) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
    if (index === 1) {
      $('places-search').append($('point-form'));
      updatePlaces();
    }
    if (index === 2) {
      $('map-sidebar').append($('point-form'));
      $('map-sidebar').append($('stay-agent-panel'));
      updateResults();
    }
    if (index !== 0) {
      $('point-query').placeholder = index === 1 ? '搜索想去的地方' : '输入地点名称或地址';
      queuePlaceSearch();
    }
    pages[index].querySelector('h1').focus({ preventScroll: true });
  }

  function showPage(index, navigation = 'push') {
    const state = history.state;
    const depth = state?.lodgingDepth ?? 0;
    const stepsBack = currentPageIndex - index;
    if (navigation === 'push' && stepsBack > 0 && stepsBack <= depth) {
      history.go(-stepsBack);
      return;
    }
    if (navigation === 'replace') {
      history.replaceState({ ...state, lodgingPage: index, lodgingDepth: 0 }, '');
    } else if (navigation === 'push' && index !== currentPageIndex) {
      const nextDepth = index === currentPageIndex + 1 ? depth + 1 : 0;
      history.pushState({ ...state, lodgingPage: index, lodgingDepth: nextDepth }, '');
    }
    if (index !== 2) {
      stopPlaceSearch();
      cancelLodgingTrips();
      hideStationTooltip();
      setPointPreview(null);
    }
    currentPageIndex = index;
    pages.forEach((page, i) => { page.hidden = i !== index; });
    if (index !== 2) renderLodgingGuide();
    window.scrollTo(0, 0);
    updatePageState(index);
  }

  history.replaceState({ ...history.state, lodgingPage: 0, lodgingDepth: 0 }, '');
  window.addEventListener('popstate', ({ state }) => {
    const page = state?.lodgingPage;
    if (!Number.isInteger(page) || !pages[page] || (page !== 0 && !cityId)) return;
    showPage(page, 'history');
  });

  const shareDialog = $('share-dialog');
  const shareLink = $('share-link');
  const shareStatus = $('share-status');
  let toastTimer;

  function showToast(message) {
    const toast = $('app-toast');
    toast.textContent = message;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { toast.hidden = true; }, 5200);
  }

  function setRestoreLoading(loading, message) {
    if (message) $('share-restore-text').textContent = message;
    $('share-restore').hidden = !loading;
  }

  function clearShareParam() {
    const url = new URL(location.href);
    url.searchParams.delete(SHARE_PARAM);
    try {
      history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // file:// 等场景不允许改写地址，忽略即可。
    }
  }

  function applyShareState(state) {
    points.clear();
    for (const [id, point] of state.places) points.set(id, point);
    $('city').value = state.cityId;
    $('hotel-check-in').value = state.checkIn;
    $('hotel-check-out').value = state.checkOut;
    $('hotel-tier').value = String(state.tier);
    setLastMode(state.mode);
    updatePlaces();
    if (state.lineId) setLodgingStation(state.lineId, state.stationId);
    showPage(2, 'replace');
  }

  function querySharedTrip() {
    if (activeStationId) queryStationQuote(activeStationId);
    const [firstCard] = lodgingTrips ? lodgingTrips.cards.values() : [];
    if (firstCard && !firstCard.requested) loadLodgingTrip(lodgingTrips, firstCard);
  }

  function fallbackShareLink() {
    setRestoreLoading(false);
    clearShareParam();
    updateCover();
    showToast('这个分享链接已失效，已回到默认选择。');
  }

  async function restoreSharedTrip(value) {
    setRestoreLoading(true, '正在还原分享的行程…');
    let raw;
    try {
      raw = await decodeShareState(value);
      if (!raw || raw.v !== SHARE_VERSION || typeof raw.c !== 'string' || !Object.hasOwn(CITY_INFO, raw.c)) {
        throw new Error('分享链接内容有误。');
      }
    } catch {
      fallbackShareLink();
      return;
    }
    let data;
    try {
      data = await getCityData(raw.c);
    } catch {
      setRestoreLoading(false);
      updateCover();
      showToast('城市线网加载失败，请稍后重试。');
      return;
    }
    let state;
    try {
      state = readShareState(raw, data);
    } catch {
      fallbackShareLink();
      return;
    }
    loadCity(data);
    applyShareState(state);
    setRestoreLoading(false);
    updateCover();
    querySharedTrip();
    showToast('已还原分享的行程，正在按同样的条件查询最新报价。');
  }

  function currentShareState() {
    return buildShareState({
      cityId,
      lineId: activeLine,
      stationId: activeStationId,
      checkIn: $('hotel-check-in').value,
      checkOut: $('hotel-check-out').value,
      tier: $('hotel-tier').value,
      lastMode,
      points: [...points.values()]
    });
  }

  async function copyShareLink(url) {
    try {
      await navigator.clipboard.writeText(url);
      return { ok: true, fallback: false };
    } catch {
      try {
        // 某些 iOS Safari / 旧浏览器不支持 writeText，退回到隐藏 a 标签的 execCommand 方案
        const a = document.createElement('a');
        a.href = url;
        a.textContent = url;
        a.style.position = 'fixed';
        a.style.top = '-10000px';
        document.body.append(a);
        const range = document.createRange();
        range.selectNode(a);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        const result = document.execCommand('copy');
        sel.removeAllRanges();
        a.remove();
        if (result) return { ok: true, fallback: false };
      } catch { /* ignore */ }
      return { ok: false, fallback: true };
    }
  }

  async function shareTrip() {
    if (!cityId) return;
    track('Share.clicked', { cityId, hasHotelQuotes: Boolean(hotelQuotes?.byStation?.size) });
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set(SHARE_PARAM, encodeShareState(currentShareState()));
    const href = url.href;
    const text = `${url.href}\n 来「沿线住」查看我在${city.name}的最新住宿规划。`;
    const { ok, fallback } = await copyShareLink(text);
    if (ok) {
      showToast(`已复制分享链接，对方打开后就能看到同样条件下的住宿规划。`);
      return;
    }
    // 真的不能写剪贴板，才弹输入框让用户手动选
    if (typeof shareDialog.showModal === 'function') {
      shareLink.value = href;
      shareStatus.textContent = '自动复制失败，请手动选中下面的链接复制。';
      if (!shareDialog.open) shareDialog.showModal();
    } else {
      showToast('自动复制失败，请手动选中链接复制：' + href);
    }
  }

  $('share-trip').addEventListener('click', shareTrip);
  $('share-copy').addEventListener('click', async () => {
    const { ok } = await copyShareLink(shareLink.value);
    shareStatus.textContent = ok ? '已复制链接' : '复制失败，请手动选中链接。';
  });
  $('share-close').addEventListener('click', () => shareDialog.close());

  const summaryDialog = $('summary-dialog');
  const summaryText = $('summary-text');
  const summaryStatus = $('summary-status');
  const summaryGenerate = $('summary-generate');
  const summaryLoading = $('summary-loading');
  const summaryCopy = $('summary-copy');
  let summaryRows = new Map();
  let summaryCommutes = new Map();
  let summaryCommuteKey = '';
  let summaryCommuteRequest;
  let summaryAiRequest;

  // 只列出已经查过报价的站点，顺序与推荐卡一致。
  function summaryItems() {
    const order = recommendation.map(({ stationId }) => stationId);
    for (const stationId of hotelQuotes?.byStation.keys() ?? []) {
      if (!order.includes(stationId)) order.push(stationId);
    }
    return order.filter((stationId) => hotelQuotes?.byStation.has(stationId)).map((stationId) => {
      const quote = hotelQuotes.byStation.get(stationId);
      const ok = !quote.unavailable && quote.sampleCount > 0;
      return {
        stationId,
        name: stationLabel(stations[stationId].name),
        ok,
        mean: quote.mean,
        median: quote.median,
        sampleCount: quote.sampleCount,
        reasonLabel: ok ? '' : emptyQuoteLabel(quote, hotelQuotes)
      };
    });
  }

  function summaryFacts() {
    const selected = [];
    for (const { item, input } of summaryRows.values()) {
      if (!input.checked) continue;
      if (item.ok) {
        selected.push({
          ok: true,
          name: item.name,
          mean: item.mean,
          median: item.median,
          sampleCount: item.sampleCount,
          minutes: summaryCommutes.get(item.stationId) ?? null
        });
      } else {
        selected.push({ ok: false, name: item.name, reasonLabel: item.reasonLabel });
      }
    }
    const checkIn = $('hotel-check-in').value;
    const checkOut = $('hotel-check-out').value;
    const nights = Date.parse(checkOut) > Date.parse(checkIn)
      ? Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000) : 0;
    const [first] = points.values();
    return {
      city: city?.name ?? '',
      checkIn,
      checkOut,
      nights,
      tierLabel: hotelQuotes?.tierLabel ?? '',
      place: first?.name ?? '',
      placeCount: points.size,
      stations: selected
    };
  }

  function renderSummaryStations() {
    const list = $('summary-stations');
    list.replaceChildren();
    summaryRows = new Map();
    for (const item of summaryItems()) {
      const row = element('label', undefined, 'summary-row');
      const input = element('input');
      input.type = 'checkbox';
      input.setAttribute('aria-label', `总结${item.name}`);
      row.append(input, element('span', item.name, 'summary-station-name'));
      row.append(element('span', item.ok
        ? `均价 ¥${item.mean}${hotelQuotes.unit} · 中位价 ¥${item.median}${hotelQuotes.unit} · 样本 ${item.sampleCount} 家`
        : item.reasonLabel, 'summary-station-quote'));
      if (!item.ok) row.append(element('span', '没查到，可选上', 'summary-badge'));
      input.addEventListener('change', resetSummaryDraft);
      list.append(row);
      summaryRows.set(item.stationId, { item, input });
    }
  }

  function resetSummaryDraft() {
    summaryAiRequest?.abort();
    summaryAiRequest = undefined;
    summaryLoading.hidden = true;
    summaryCopy.disabled = true;
    summaryText.readOnly = true;
    summaryText.value = '';
    const valid = [...summaryRows.values()].some(({ item, input }) => item.ok && input.checked);
    summaryGenerate.disabled = !valid;
    summaryStatus.textContent = valid ? '' : '勾选至少一个查到报价的站点。';
  }

  async function generateSummaryCopy() {
    if (!summaryDialog.open || summaryAiRequest) return;
    const facts = summaryFacts();
    if (!facts.stations.some((station) => station.ok)) return;
    summaryText.value = '';
    summaryCopy.disabled = true;
    summaryText.readOnly = true;
    summaryLoading.hidden = false;
    summaryGenerate.disabled = true;
    summaryStatus.textContent = '正在生成…';
    const request = new AbortController();
    summaryAiRequest = request;
    try {
      const { text } = await postJson('/api/summary', {
        city: facts.city,
        checkIn: facts.checkIn,
        checkOut: facts.checkOut,
        tierLabel: facts.tierLabel,
        place: facts.place,
        stations: facts.stations
      }, request.signal);
      if (summaryAiRequest !== request || !summaryDialog.open) return;
      if (typeof text !== 'string' || !text.trim()) throw new Error('总结内容为空');
      summaryText.value = text;
      summaryStatus.textContent = '已由 AI 整理成消息，数字来自报价结果。';
      track('Summary.aiResult', {
        success: true,
        stationCount: facts.stations.length,
        chars: text.length
      });
    } catch (error) {
      if (summaryAiRequest !== request || !summaryDialog.open || error?.name === 'AbortError') return;
      summaryText.value = buildSummaryTemplate(facts);
      summaryStatus.textContent = 'AI 暂时不可用，已用模板拼好，可直接复制。';
      track('Summary.aiResult', {
        success: false,
        stationCount: facts.stations.length,
        chars: summaryText.value.length
      });
    } finally {
      if (summaryAiRequest === request) {
        summaryAiRequest = undefined;
        summaryLoading.hidden = true;
        summaryCopy.disabled = !summaryText.value;
        summaryText.readOnly = summaryCopy.disabled;
        summaryGenerate.disabled = false;
      }
    }
  }

  async function loadSummaryCommutes() {
    const [first] = points.values();
    const stationIds = summaryItems().filter((item) => item.valid).map((item) => item.stationId);
    if (!first || !stationIds.length) return;
    const key = JSON.stringify([cityId, first.name, first.coords, lastMode]);
    if (summaryCommuteKey === key) return;
    summaryCommuteRequest?.abort();
    const request = new AbortController();
    summaryCommuteRequest = request;
    try {
      const { results } = await postJson('/api/routes', {
        cityId,
        stationIds,
        destination: first.coords,
        destinationStationId: first.stationId,
        stationTrip: true,
        lastMode
      }, request.signal);
      if (summaryCommuteRequest !== request) return;
      const minutes = new Map();
      for (const { stationId, route } of results) {
        const seconds = Number.isFinite(route?.metroSeconds) && Number.isFinite(route?.walking?.seconds)
          ? route.metroSeconds + route.walking.seconds : null;
        if (seconds === null) continue;
        const value = Math.ceil(seconds / 60);
        if (value > 0) minutes.set(stationId, value);
      }
      summaryCommutes = minutes;
      summaryCommuteKey = key;
    } catch {
      // 通勤时长查不到时，总结只写报价。
    } finally {
      if (summaryCommuteRequest === request) summaryCommuteRequest = undefined;
    }
  }

  function resetSummary() {
    summaryCommuteRequest?.abort();
    summaryCommuteRequest = undefined;
    summaryRows.clear();
    summaryCommutes.clear();
    summaryCommuteKey = '';
    resetSummaryDraft();
    if (summaryDialog.open) summaryDialog.close();
  }

  function openSummary() {
    if (!hotelQuotes?.byStation.size) {
      showToast('先查询住宿报价，再分享文案。');
      return;
    }
    track('Summary.open', { stationCount: hotelQuotes.byStation.size });
    if (typeof summaryDialog.showModal === 'function') {
      if (!summaryDialog.open) summaryDialog.showModal();
    } else {
      summaryDialog.open = true;
    }
    renderSummaryStations();
    resetSummaryDraft();
    loadSummaryCommutes();
  }

  $('generate-summary').addEventListener('click', openSummary);
  summaryGenerate.addEventListener('click', generateSummaryCopy);
  $('summary-close').addEventListener('click', () => summaryDialog.close());
  summaryDialog.addEventListener('close', () => {
    if (!summaryDialog.open) resetSummaryDraft();
  });
  summaryCopy.addEventListener('click', async () => {
    if (!summaryText.value.trim()) return;
    try {
      await navigator.clipboard.writeText(summaryText.value);
      summaryStatus.textContent = '已复制，可以直接粘贴给别人了。';
      track('Summary.copy', { chars: summaryText.value.length });
    } catch {
      summaryText.focus({ preventScroll: true });
      summaryText.select();
      summaryStatus.textContent = '复制失败，请手动选中文字复制。';
    }
  });

  $('city-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if ($('city-next').disabled) return;
    $('city-next').disabled = true;
    $('city').disabled = true;
    $('city-next').textContent = '加载中…';
    try {
      const data = await updateCover();
      if (!data) return;
      loadCity(data);
      showPage(1);
    } catch {
      $('city-error').textContent = '城市线网加载失败，请稍后重试。';
    } finally {
      $('city').disabled = false;
      $('city-next').disabled = false;
      $('city-next').textContent = '选择景点';
    }
  });
  $('city').addEventListener('change', updateCover);
  $('home').addEventListener('click', () => showPage(0));
  stepButtons.forEach((node) => {
    node.addEventListener('click', () => showPage(Number(node.dataset.page)));
  });

  function renderPlaceChoices() {
    checkboxes.clear();
    $('place-list').replaceChildren();
    for (const place of placesByName.values()) {
      const label = element('label', undefined, 'place-card');
      const input = element('input');
      input.type = 'checkbox';
      const title = element('span', place.name);
      title.append(element('small', place.description));
      label.append(input, title);
      $('place-list').append(label);
      checkboxes.set(place.name, input);
      input.addEventListener('change', () => {
        if (input.checked) points.set(place.name, place);
        else points.delete(place.name);
        updatePlaces();
      });
    }
  }

  function updatePlaces() {
    for (const [name, input] of checkboxes) input.checked = points.has(name);
    const addedPlaces = $('added-places');
    addedPlaces.replaceChildren();
    for (const [id, point] of points) {
      if (point.added) addedPlaces.append(pointChip(id, point, updatePlaces));
    }
    addedPlaces.hidden = !addedPlaces.childElementCount;
    $('selection-count').textContent = points.size ? `已选 ${points.size} 个地点` : '';
    $('select-all').disabled = [...checkboxes.keys()].every((name) => points.has(name));
    $('clear-all').disabled = points.size === 0;
  }

  $('select-all').addEventListener('click', () => {
    for (const place of placesByName.values()) points.set(place.name, place);
    updatePlaces();
  });
  $('clear-all').addEventListener('click', () => {
    points.clear();
    updatePlaces();
  });
  $('show-results').addEventListener('click', () => showPage(2));

  function renderLodgingGuide() {
    const ready = !pages[2].hidden && !$('lodging-current').hidden && !$('hotel-quotes-form').hidden;
    $('agent-guide').hidden = !ready || lodgingGuideStep !== 'agent';
    $('station-guide').hidden = !ready || lodgingGuideStep !== 'station';
    $('quote-guide').hidden = !ready || lodgingGuideStep !== 'quote';
    $('hotel-check-in').classList.toggle('guide-highlight', ready && lodgingGuideStep === 'quote');
    $('stay-agent-input').classList.toggle('guide-highlight', ready && lodgingGuideStep === 'agent');
  }

  $('map-workspace').addEventListener('click', (event) => {
    const action = event.target.closest('[data-lodging-guide]')?.dataset.lodgingGuide;
    if (!action) return;
    if (action === 'next') {
      lodgingGuideStep = lodgingGuideStep === 'station' ? 'quote' : 'agent';
      renderLodgingGuide();
      if (lodgingGuideStep === 'quote') {
        $('quote-guide-next').focus({ preventScroll: true });
        $('quote-guide').scrollIntoView({ block: 'nearest' });
      } else {
        $('agent-guide-done').focus({ preventScroll: true });
        $('agent-guide').scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    lodgingGuideStep = '';
    try {
      localStorage.setItem(lodgingGuideStorageKey, '1');
    } catch { /* Storage restrictions should not block navigation. */ }
    renderLodgingGuide();
    if (action !== 'done') {
      $('view-lodging-trips').focus();
    }
  });

  function stationLabel(name) {
    return name.endsWith('站') ? name : `${name}站`;
  }

  function pointChip(id, point, refresh) {
    const chip = button(point.name, 'chip trip-chip', () => {
      points.delete(id);
      refresh();
      $('point-query').focus({ preventScroll: true });
    });
    chip.dataset.pointRole = point.added ? 'added' : 'place';
    chip.setAttribute('aria-label', `移除${point.name}${point.address ? ` · ${point.address}` : ''}`);
    if (point.address) chip.title = point.address;
    return chip;
  }

  function cancelAgentRequest() {
    if (!agentRequest) return;
    agentRequest.abort();
    agentRequest = undefined;
    agentPendingBubble?.remove();
    agentPendingBubble = undefined;
    $('stay-agent-send').disabled = false;
  }

  function updateResults() {
    cancelAgentRequest();
    agentRecommendations = [];
    $('trip-points').replaceChildren(...Array.from(points, ([id, point]) => pointChip(id, point, updateResults)));
    if (!points.size) $('trip-points').append(element('span', '添加地点后即可查看推荐。'));
    recommendation = network.rankStations([...points.values()]);
    if (!activeStationId && recommendation[0]) {
      const { line, stationId } = recommendation[0];
      setLodgingStation(line.id, stationId);
    }
    refreshMapJourney();
    renderRecommendations();
    renderStations();
    renderLodgingTrips();
    renderLodgingGuide();
    drawMap(map);
    refreshHotelQuotes();
  }

  function renderRecommendations() {
    $('hotel-quotes-form').hidden = !recommendation.length;
    $('recommendations').replaceChildren();
    for (const [index, item] of recommendation.entries()) {
      const { line, stationId, agentData } = item;
      const card = button(undefined, 'recommendation', () => openLine(line.id, stationId));
      card.style.setProperty('--line-color', line.color);
      card.setAttribute('aria-pressed', String(activeStationId === stationId));
      if (agentData) card.append(element('span', `AI 推荐 ${agentData.rank}${agentData.constraintMatch === false ? ' · 备选' : ''}`, 'agent-rank'));
      card.append(element('strong', line.id), element('span', stationLabel(stations[stationId].name)));
      const quote = hotelQuotes?.byStation.get(stationId);
      if (quote && !agentData) {
        const label = quote.unavailable ? '暂时查不到报价' : !quote.sampleCount
          ? emptyQuoteLabel(quote, hotelQuotes)
          : `均价 ¥${quote.mean}${hotelQuotes.unit} · 中位价 ¥${quote.median}${hotelQuotes.unit} · ${quote.sampleCount} 家`;
        card.append(element('span', `${hotelQuotes.tierLabel}酒店 · ${label}`, 'hotel-quote'));
      }
      if (agentData) {
        const quoteText = agentData.quote?.status === 'available'
          ? `${agentData.quote.tierLabel || '不限档次'} · 飞猪样本均价 ¥${agentData.quote.displayMeanPerNight}/间/晚 · ${agentData.quote.sampleCount} 家样本`
          : agentData.quote?.status === 'no_budget_match' ? '附近可核验报价均超预算'
            : agentData.quote?.status === 'no_nearby_hotels' ? '站点附近没有查到酒店样本'
              : agentData.quote?.status === 'no_tier_match' ? '附近没有符合档次的酒店'
                : $('hotel-check-in').value && $('hotel-check-out').value ? '暂时没有可核验的精确报价' : '选择入住日期后可核对飞猪报价';
        card.append(element('span', quoteText, 'hotel-quote'));
      }
      $('recommendations').append(card);
    }
  }

  function addAgentMessage(text, role) {
    const bubble = element('p', text, `stay-agent-bubble ${role}`);
    $('stay-agent-messages').append(bubble);
    while ($('stay-agent-messages').children.length > 40) $('stay-agent-messages').firstElementChild.remove();
    $('stay-agent-messages').scrollTop = $('stay-agent-messages').scrollHeight;
    return bubble;
  }

  function addAgentWaitingMessage() {
    const bubble = element('p', '正在思考', 'stay-agent-bubble assistant stay-agent-waiting');
    bubble.setAttribute('role', 'status');
    const dots = document.createElement('span');
    dots.className = 'stay-agent-dots';
    dots.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < 3; index += 1) dots.append(document.createElement('i'));
    bubble.append(dots);
    $('stay-agent-messages').append(bubble);
    while ($('stay-agent-messages').children.length > 40) $('stay-agent-messages').firstElementChild.remove();
    $('stay-agent-messages').scrollTop = $('stay-agent-messages').scrollHeight;
    return bubble;
  }

  function showAgentRecommendations(result) {
    if (result.resolvedStay?.source === 'message') {
      $('hotel-check-in').value = result.resolvedStay.checkIn;
      $('hotel-check-out').value = result.resolvedStay.checkOut;
    }
    resetHotelQuotes();
    agentRecommendations = result.recommendations.map((item) => {
      const line = lineById.get(item.lineId);
      if (!line || !stations[item.stationId]) return null;
      const quote = item.quote || {};
      const displayMeanPerNight = quote.meanPerNight ?? quote.mean;
      return { ...item, quote: { ...quote, displayMeanPerNight } };
    }).filter(Boolean).slice(0, 3);
    recommendation = agentRecommendations.map((item) => ({
      line: lineById.get(item.lineId), stationId: item.stationId, agentData: item
    }));
    if (recommendation[0]) setLodgingStation(recommendation[0].line.id, recommendation[0].stationId);
    updateFliggyLink();
    refreshMapJourney();
    renderRecommendations();
    renderStations();
    renderLodgingTrips();
    drawMap(map);
    $('hotel-quotes-form').hidden = !recommendation.length;
    $('hotel-quotes-status').textContent = '';
    track('StayAgent.resultShown', {
      cityId, recommendationCount: agentRecommendations.length,
      fliggyStatus: result.providerStatus?.fliggy || 'unknown',
      amapStatus: result.providerStatus?.amap || 'unknown',
      unmetConstraintCount: result.unmetConstraints?.length || 0
    });
  }

  const stayAgentForm = $('stay-agent-form');
  stayAgentForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = $('stay-agent-input');
    const message = input.value.trim();
    if (!message || agentRequest) return;
    addAgentMessage(message, 'user');
    input.value = '';
    const request = new AbortController();
    agentRequest = request;
    $('stay-agent-send').disabled = true;
    agentPendingBubble = addAgentWaitingMessage();
    track('StayAgent.messageSubmitted', { cityId, destinationCount: points.size, characterCount: message.length });
    try {
      const result = await postJson('/api/lodging-agent', {
        conversationId: agentConversationId,
        message,
        context: {
          cityId,
          destinations: [...points.values()].map(({ id, name, coords, stationId, adcode }) => ({ id, name, coords, stationId, adcode })),
          stay: {
            checkIn: $('hotel-check-in').value,
            checkOut: $('hotel-check-out').value,
            tier: Number($('hotel-tier').value)
          }
        },
        agentState
      }, request.signal);
      if (agentRequest !== request) return;
      agentPendingBubble?.remove();
      agentPendingBubble = undefined;
      if (result.agentState) agentState = result.agentState;
      addAgentMessage(result.assistantMessage || '我已经比较好了，推荐站点在下面。', 'assistant');
      if (['recommendations', 'partial_data'].includes(result.status)) showAgentRecommendations(result);
    } catch (error) {
      if (agentRequest !== request) return;
      agentPendingBubble?.remove();
      agentPendingBubble = undefined;
      addAgentMessage(error.message || '刚才没能完成比较，稍后再试一次吧。', 'assistant');
    } finally {
      if (agentRequest === request) {
        agentRequest = undefined;
        $('stay-agent-send').disabled = false;
      }
    }
  });
  const viewedRecommendationCities = new Set();
  const recommendationObserver = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting || pages[2].hidden || !recommendation.length || viewedRecommendationCities.has(cityId)) return;
    viewedRecommendationCities.add(cityId);
    track('Lodging.recommendationsViewed', { cityId, stationCount: recommendation.length, destinationCount: points.size });
  });
  recommendationObserver.observe($('recommendations'));

  function resetHotelQuotes() {
    window.clearTimeout(hotelQuoteTimer);
    hotelQuoteKey = '';
    hotelQuoteRequest?.abort();
    hotelQuoteRequest = undefined;
    hotelQuotes = undefined;
    $('hotel-quotes-status').textContent = '';
    resetSummary();
  }

  function emptyQuoteLabel(quote, { radiusMeters = 800, tierLabel }) {
    if (!quote?.reason) return '暂无报价';
    if (quote.reason === 'no-nearby-hotels') return `${radiusMeters} 米内没有查到酒店样本`;
    if (quote.reason === 'no-tier-hotels') return `${radiusMeters} 米内没有${tierLabel}酒店`;
    if (quote.reason === 'no-budget-match') return `${radiusMeters} 米内可核验报价均超预算`;
    if (quote.reason === 'no-valid-prices') return `${radiusMeters} 米内有 ${quote.tierCount} 家${tierLabel}酒店，但暂无有效报价`;
    return `${radiusMeters} 米内没有酒店`;
  }

  function stationQuoteKey(stationId) {
    return JSON.stringify([cityId, stationId,
      $('hotel-check-in').value, $('hotel-check-out').value, $('hotel-tier').value]);
  }

  function renderStationQuote() {
    const node = $('station-quote');
    const state = stationQuote;
    if (!state) {
      node.textContent = '点选上方站点，查询该站酒店报价。';
      return;
    }
    if (state.status === 'loading') {
      node.textContent = '查询中…';
      return;
    }
    if (state.status === 'error') {
      node.textContent = state.message;
      return;
    }
    const quote = state.quote;
    const label = quote?.unavailable ? '暂时查不到报价'
      : !quote?.sampleCount ? emptyQuoteLabel(quote, state)
      : `均价 ¥${quote.mean}${state.unit} · 中位价 ¥${quote.median}${state.unit} · ${quote.sampleCount} 家`;
    node.textContent = `${stationLabel(stations[state.stationId].name)} · ${state.tierLabel}酒店 · ${label}`;
  }

  async function queryStationQuote(stationId) {
    const key = stationQuoteKey(stationId);
    if (stationQuote?.key === key && stationQuote.status !== 'error') {
      renderStationQuote();
      return;
    }
    stationQuoteRequest?.abort();
    stationQuoteRequest = undefined;
    const checkIn = $('hotel-check-in').value;
    const checkOut = $('hotel-check-out').value;
    const tier = $('hotel-tier').selectedOptions[0];
    const state = {
      key,
      stationId,
      tierLabel: tier.dataset.label,
      unit: checkOut > checkIn && Date.parse(checkOut) - Date.parse(checkIn) === 86_400_000 ? '/晚' : '',
      status: 'ready'
    };
    stationQuote = state;
    if (!checkIn || !checkOut) {
      Object.assign(state, { status: 'error', message: '请先在顶部选择入住和退房日期。' });
      renderStationQuote();
      return;
    }
    if (checkOut <= checkIn) {
      Object.assign(state, { status: 'error', message: '退房日期需晚于入住日期。' });
      renderStationQuote();
      return;
    }
    const request = new AbortController();
    stationQuoteRequest = request;
    state.status = 'loading';
    renderStationQuote();
    try {
      const { quotes: [quote], radiusMeters } = await postJson('/api/hotel-quotes', {
        city: cityId,
        stationIds: [stationId],
        checkIn,
        checkOut,
        tier: Number(tier.value)
      }, request.signal);
      if (stationQuote !== state || stationQuoteRequest !== request) return;
      state.radiusMeters = radiusMeters;
      state.quote = quote;
      state.status = 'ready';
      track('HotelQuote.stationResult', {
        cityId, stationId, tier: Number(tier.value),
        success: true,
        sampleCount: quote?.sampleCount ?? 0,
        mean: quote?.mean ?? 0,
        unavailable: Boolean(quote?.unavailable)
      });
    } catch (error) {
      if (stationQuote !== state || stationQuoteRequest !== request) return;
      Object.assign(state, { status: 'error', message: error.message || '暂时查不到本站报价。' });
      track('HotelQuote.stationResult', {
        cityId, stationId, tier: Number(tier.value),
        success: false,
        error: error.message?.slice(0, 100) ?? 'unknown'
      });
    } finally {
      if (stationQuoteRequest === request) {
        stationQuoteRequest = undefined;
        renderStationQuote();
      }
    }
  }

  function resetStationQuote() {
    stationQuoteRequest?.abort();
    stationQuoteRequest = undefined;
    stationQuote = undefined;
    renderStationQuote();
  }

  function refreshStationQuote() {
    if (stationQuote) queryStationQuote(stationQuote.stationId);
  }

  function hotelFiltersChanged() {
    cancelAgentRequest();
    if (agentRecommendations.length) {
      agentRecommendations = [];
      agentState = {};
      recommendation = recommendation.map(({ line, stationId }) => ({ line, stationId }));
      renderRecommendations();
      drawMap(map);
    }
    updateFliggyLink();
    refreshStationQuote();
    refreshHotelQuotes();
  }

  const hotelQuoteForm = $('hotel-quotes-form');
  hotelQuoteForm.addEventListener('input', hotelFiltersChanged);
  hotelQuoteForm.addEventListener('change', hotelFiltersChanged);
  hotelQuoteForm.addEventListener('submit', (event) => event.preventDefault());
  $('hotel-quotes-help').addEventListener('click', (event) => event.currentTarget.focus());

  function refreshHotelQuotes() {
    const checkIn = $('hotel-check-in').value;
    const checkOut = $('hotel-check-out').value;
    const tier = $('hotel-tier').selectedOptions[0];
    const stationIds = recommendation.map(({ stationId }) => stationId);
    const query = { city: cityId, stationIds, checkIn, checkOut, tier: Number(tier?.value) };
    const key = JSON.stringify(query);
    if (hotelQuoteKey === key) return;

    resetHotelQuotes();
    hotelQuoteKey = key;
    renderRecommendations();
    if (!stationIds.length || !checkIn || !checkOut || !tier) return;
    if (checkIn < new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })) {
      $('hotel-quotes-status').textContent = '入住日期不能早于今天。';
      return;
    }
    if (checkOut <= checkIn) {
      $('hotel-quotes-status').textContent = '退房日期需晚于入住日期。';
      return;
    }
    $('hotel-quotes-status').textContent = '正在查询酒店价格...';
    hotelQuoteTimer = window.setTimeout(() => queryHotelQuotes(query, tier.dataset.label), 250);
  }

  async function queryHotelQuotes(query, tierLabel) {
    const { city: cityId, stationIds, checkIn, checkOut, tier } = query;
    const request = new AbortController();
    hotelQuoteRequest = request;
    const metrics = { cityId, tier, stationCount: stationIds.length };
    try {
      const { quotes, radiusMeters, sampleLimit } = await postJson('/api/hotel-quotes', query, request.signal);
      if (hotelQuoteRequest !== request) return;
      hotelQuotes = {
        byStation: new Map(quotes.map((quote) => [quote.stationId, quote])),
        tierLabel,
        radiusMeters,
        unit: Date.parse(checkOut) - Date.parse(checkIn) === 86_400_000 ? '/晚' : ''
      };
      const viewPrices = element('a', '查询完成，查看价格');
      viewPrices.href = '#lodging-recommendations-title';
      viewPrices.addEventListener('click', (event) => {
        event.preventDefault();
        scrollToRecommendations();
      });
      $('hotel-quotes-status').replaceChildren(viewPrices);
      $('hotel-quotes-tip').textContent = `飞猪返回的站点直线 ${radiusMeters} 米内同档酒店报价，取最近 ${sampleLimit} 家。选中站点可打开飞猪查看。`;
      renderRecommendations();
      const quotedStationCount = quotes.filter((quote) => !quote.unavailable && quote.sampleCount > 0).length;
      const unavailableStationCount = quotes.filter((quote) => quote.unavailable).length;
      track('HotelQuote.compareResult', { ...metrics, quotedStationCount, unavailableStationCount, success: quotedStationCount > 0 });
    } catch (error) {
      if (hotelQuoteRequest !== request) return;
      $('hotel-quotes-status').textContent = error.message;
      track('HotelQuote.compareResult', { ...metrics, quotedStationCount: 0, unavailableStationCount: stationIds.length, success: false });
    } finally {
      if (hotelQuoteRequest === request) hotelQuoteRequest = undefined;
    }
  }

  function refreshMapJourney() {
    const candidate = activeStationId ? { line: lineById.get(activeLine), stationId: activeStationId } : recommendation[0];
    mapJourney = undefined;
    if (!candidate || !points.size) return;
    const { line, stationId } = candidate;
    const destinations = [...points.values()];
    const { segments, reached } = network.journey(line.id, stationId, new Set(destinations.map((point) => point.stationId)));
    const walks = destinations.filter((point) => reached.has(point.stationId))
      .map((point) => [stations[point.stationId].coords, point.coords])
      .filter(([from, to]) => from[0] !== to[0] || from[1] !== to[1]);
    mapJourney = { stationId, segments, walks };
  }

  function setLodgingStation(id, stationId) {
    if (activeStationId !== stationId) resetStationQuote();
    if (activeLine !== id) {
      activeLineLayout = groupLineSections(lineById.get(id));
    }
    activeLine = id;
    activeStationId = stationId;
  }

  function openLine(id, stationId = '') {
    setLodgingStation(id, stationId);
    refreshMapJourney();
    renderRecommendations();
    renderStations();
    renderLodgingTrips();
    drawMap(map);
  }

  function renderStations() {
    const panel = $('station-panel');
    const list = $('station-list');
    const line = lineById.get(activeLine);
    panel.hidden = !line || !activeStationId;
    list.replaceChildren();
    if (!line) return;
    if (activeStationId) {
      $('lodging-stations-line').textContent = line.id;
      $('lodging-stations-name').textContent = stationLabel(stations[activeStationId].name);
    }
    for (const section of activeLineLayout.sections) {
      const { stationIds, type, from, to } = section;
      const group = element('div', undefined, 'station-section');
      if (type !== 'whole') {
        const label = { shared: '共用段', branch: '支线', section: '运营区段' }[type];
        group.append(element('h3', `${label} · ${stations[from].name}—${stations[to].name}`, 'station-section-title'));
      }
      const tags = element('div', undefined, 'chip-list');
      for (const stationId of stationIds) {
        const tag = button(stations[stationId].name, 'chip', () => {
          openLine(line.id, stationId);
          queryStationQuote(stationId);
        });
        tag.dataset.station = stationId;
        tag.setAttribute('aria-pressed', String(activeStationId === stationId));
        tags.append(tag);
      }
      group.append(tags);
      list.append(group);
    }
  }

  async function requestJson(url, options, fallback) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error(fallback);
    }
    if (!response.headers.get('content-type')?.includes('application/json')) {
      if (response.ok || response.status === 404 || response.status === 405) {
        throw new Error('当前网址未连接到实时服务，请使用完整的试用链接。');
      }
      throw new Error(fallback);
    }
    const body = await response.json().catch(() => { throw new Error(fallback); });
    if (!response.ok) throw Object.assign(new Error(body?.error || body?.assistantMessage || fallback), { status: response.status });
    return body;
  }

  function postJson(url, payload, signal) {
    return requestJson(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal
    }, '实时服务暂时不可用，请稍后重试。');
  }

  function renderRouteSteps(container, steps) {
    const list = element('ol', undefined, 'route-steps');
    for (const { kind, label, title, detail } of steps) {
      const row = element('li', undefined, `route-step route-step-${kind}`);
      const text = element('div');
      text.append(element(kind === 'ride' ? 'strong' : 'span', title));
      if (detail) text.append(element('div', detail, 'route-step-detail'));
      row.append(element('span', label, 'route-step-label'), text);
      list.append(row);
    }
    container.append(list);
  }

  function cancelLodgingTrips() {
    lodgingTrips?.observer.disconnect();
    lodgingTrips?.request.abort();
    lodgingTrips = undefined;
  }

  function scrollToRecommendations() {
    const heading = $('lodging-recommendations-title');
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }

  $('view-lodging-trips').addEventListener('click', scrollToRecommendations);

  function renderLodgingTrips() {
    cancelLodgingTrips();
    tripTrack.replaceChildren();
    const station = stations[activeStationId];
    $('lodging-current').hidden = !station;
    $('lodging-panel').hidden = !station;
    if (!station) return;
    const name = stationLabel(station.name);
    if ($('lodging-station-name').textContent !== name) {
      $('lodging-station-name').textContent = name;
      $('lodging-route-station-name').textContent = name;
      $('lodging-copy-status').textContent = '';
    }
    $('lodging-ctrip').href = getCtripStay(ctrip, city.name, activeStationId, station.name).url;
    updateFliggyLink();
    if (!points.size) {
      tripTrack.append(element('p', '添加想去的地点后，这里会显示从本站出发的路线。'));
      return;
    }
    const cards = new Map();
    for (const point of points.values()) {
      const card = element('article', undefined, 'route-card');
      const body = element('div');
      card.append(element('h3', point.name), body);
      tripTrack.append(card);
      cards.set(card, { point, body });
    }
    const current = { stationId: activeStationId, request: new AbortController(), cards };
    current.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) cards.get(entry.target).visible = entry.intersectionRatio >= .55;
      loadVisibleLodgingTrip(current);
    }, { root: tripTrack, threshold: .55 });
    lodgingTrips = current;
    tripTrack.scrollLeft = 0;
    for (const card of cards.keys()) current.observer.observe(card);
  }

  function reloadLodgingTrips() {
    if (!lodgingTrips) return;
    const scrollLeft = tripTrack.scrollLeft;
    renderLodgingTrips();
    tripTrack.scrollLeft = scrollLeft;
  }

  function loadVisibleLodgingTrip(current) {
    if (lodgingTrips !== current || current.loading) return;
    const card = [...current.cards.values()].find((item) => item.visible && !item.requested);
    if (card) loadLodgingTrip(current, card);
  }

  async function loadLodgingTrip(current, card) {
    current.loading = true;
    card.requested = true;
    const status = element('p', '正在查询出行路线…', 'station-notes');
    status.setAttribute('role', 'status');
    card.body.replaceChildren(status);
    const showRetry = () => {
      card.body.append(button('重试', 'secondary', (event) => {
        event.currentTarget.disabled = true;
        card.requested = false;
        loadVisibleLodgingTrip(current);
      }));
    };
    try {
      const request = {
        cityId,
        stationIds: [current.stationId],
        destination: card.point.coords,
        destinationStationId: card.point.stationId,
        stationTrip: true,
        lastMode
      };
      const cacheKey = JSON.stringify(request);
      const cached = lodgingRouteCache.get(cacheKey);
      let route = cached?.expiresAt > Date.now() ? cached.route : null;
      if (!route) {
        lodgingRouteCache.delete(cacheKey);
        const { results: [result] } = await postJson('/api/routes', request, current.request.signal);
        if (lodgingTrips !== current || current.request.signal.aborted) return;
        if (!result.route) throw new Error(result.error || '暂时查不到这条路线。');
        route = result.route;
        if (Number.isFinite(route.metroSeconds) && Number.isFinite(route.walking.seconds) &&
          (!route.directFallback || Number.isFinite(route.walking.meters))) {
          lodgingRouteCache.set(cacheKey, { route, expiresAt: Date.now() + LODGING_ROUTE_CACHE_TTL });
        }
      }
      const { legs, metroSeconds, walking: lastLeg } = route;
      const seconds = Number.isFinite(metroSeconds) && Number.isFinite(lastLeg.seconds)
        ? metroSeconds + lastLeg.seconds : null;
      const modeName = ACCESS_MODE_NAMES[lastLeg.mode] || '步行';
      const modeLabel = legs.length ? `下车后${modeName}` : `从本站${modeName}`;
      card.body.replaceChildren(element('p', seconds === null ? '总耗时待确认' : `总耗时 ${formatDuration(seconds)}`));
      if (route.directFallback) {
        card.body.append(element('p', '未查到地铁方案，以下为直达路线。', 'station-notes'));
      }
      if (legs.length) {
        const transfers = legs.length === 1 ? '地铁直达' : `地铁换乘 ${legs.length - 1} 次`;
        card.body.append(element('p', transfers, 'station-notes'));
        renderRouteSteps(card.body, routeSteps(route));
      }
      card.body.append(element('p', `${modeLabel} · ${formatDistance(lastLeg.meters)} · ${formatDuration(lastLeg.seconds)}`, 'lodging-walk'));
      if (seconds === null || (route.directFallback && !Number.isFinite(lastLeg.meters))) showRetry();
    } catch (error) {
      if (lodgingTrips !== current) return;
      status.textContent = error.message || '暂时查不到这条路线。';
      showRetry();
    } finally {
      current.loading = false;
      loadVisibleLodgingTrip(current);
    }
  }

  function updateFliggyLink() {
    if (!activeStationId) return;
    $('lodging-fliggy').href = getFliggyStay(city, stations[activeStationId].name,
      $('hotel-check-in').value, $('hotel-check-out').value);
  }

  async function copyLodgingStation(event) {
    const stationId = activeStationId;
    const copyCity = cityId;
    const platform = event.currentTarget.id === 'lodging-ctrip' ? 'ctrip' : 'fliggy';
    track('Lodging.outbound', { cityId, stationId, platform });
    const query = stationLabel(stations[stationId].name);
    let message = '';
    try {
      await navigator.clipboard.writeText(query);
    } catch {
      message = `复制失败，请手动复制：${query}`;
    }
    if (activeStationId === stationId && cityId === copyCity) $('lodging-copy-status').textContent = message;
  }
  $('lodging-ctrip').addEventListener('click', copyLodgingStation);
  $('lodging-fliggy').addEventListener('click', copyLodgingStation);

  const lastModeButtons = [...$('lodging-last-mode').querySelectorAll('button')];
  function setLastMode(mode) {
    lastMode = mode;
    for (const item of lastModeButtons) item.setAttribute('aria-pressed', String(item.dataset.mode === mode));
  }
  $('lodging-last-mode').addEventListener('click', (event) => {
    const mode = event.target.closest('button')?.dataset.mode;
    if (!mode || mode === lastMode) return;
    setLastMode(mode);
    reloadLodgingTrips();
  });

  $('point-query').addEventListener('input', () => queuePlaceSearch());
  $('point-form').addEventListener('submit', (event) => {
    event.preventDefault();
    queuePlaceSearch(0);
  });

  function stopPlaceSearch() {
    window.clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = undefined;
  }

  function queuePlaceSearch(delay = 280) {
    stopPlaceSearch();
    setPointPreview(null);
    $('point-matches').replaceChildren();
    $('point-feedback').textContent = '';
    const query = $('point-query').value.trim();
    if (!query || (pages[1].hidden && pages[2].hidden)) return;
    const stationMatches = Object.entries(stations)
      .filter(([, station]) => station.name.includes(query))
      .map(([stationId, station]) => ({
        ...station, stationId, id: `station:${stationId}`, description: '地铁车站'
      }));
    const local = [...[...placesByName.values()].filter((place) => place.name.includes(query)), ...stationMatches].slice(0, 8);
    $('point-feedback').textContent = `正在搜索${city.name}的地点…`;
    renderMatches([], local);
    const params = new URLSearchParams({ city: cityId, q: query });
    const request = new AbortController();
    searchRequest = request;
    async function search(attempt = 1) {
      let body;
      let error;
      try {
        body = await requestJson(`/api/places?${params}`, { signal: request.signal }, '实时搜索暂时不可用，请重试。');
      } catch (cause) {
        error = cause;
      }
      if (searchRequest !== request || request.signal.aborted) return;
      const invalidRequest = error?.status >= 400 && error.status < 500;
      if (attempt < MAX_PLACE_SEARCH_ATTEMPTS && !invalidRequest && !body?.places?.length) {
        searchTimer = window.setTimeout(() => search(attempt + 1), PLACE_SEARCH_RETRY_DELAY);
        return;
      }
      if (error) {
        $('point-feedback').textContent = error.message || '实时搜索暂时不可用，请重试。';
      } else {
        $('point-feedback').textContent = body.places.length || local.length
          ? '' : '没有找到匹配地点，可尝试搜索街道或附近地标。';
        renderMatches(body.places.map((place) => ({
          ...place, id: `poi:${place.id}`, description: '地图未提供详细地址'
        })), local);
      }
    }
    searchTimer = window.setTimeout(search, delay);
  }

  function renderMatches(remote, local) {
    const matches = $('point-matches');
    setPointPreview(null);
    matches.replaceChildren();
    for (const results of [remote, local]) {
      if (!results.length) continue;
      const group = element('div', undefined, 'match-group');
      for (const place of results) {
        const pointId = place.id || place.name;
        const match = button(undefined, 'place-match', () => {
          addPoint({ ...place, stationId: place.stationId || network.nearest(place.coords) });
        });
        match.disabled = points.has(pointId);
        if (!pages[2].hidden) {
          const leave = () => { if (previewPoint === place) setPointPreview(null); };
          match.addEventListener('pointerenter', (event) => {
            if (event.pointerType === 'mouse' && !match.disabled) setPointPreview(place, true);
          });
          match.addEventListener('pointerleave', leave);
          match.addEventListener('focus', () => { if (!match.disabled) setPointPreview(place); });
          match.addEventListener('blur', leave);
        }
        match.append(element('strong', place.name + (match.disabled ? ' · 已添加' : '')));
        const details = [place.district, place.address].filter(Boolean).join(' · ');
        match.append(element('small', details || place.description));
        group.append(match);
      }
      matches.append(group);
    }
  }

  function setPointPreview(point, hovered = false) {
    if (!point || hovered || previewPoint !== point) $('preview-key').hidden = !hovered;
    if (previewPoint === point) return;
    previewPoint = point;
    drawMap(map);
  }

  function updateDistrictToggle() {
    districtToggle.setAttribute('aria-pressed', String(districtsVisible));
    districtToggle.textContent = districtsVisible ? '隐藏行政区' : '显示行政区';
  }

  function setDistrictFeedback(message) {
    const feedback = $('district-feedback');
    feedback.textContent = message;
    feedback.hidden = !message;
  }

  function loadDistricts(id) {
    return requestJson(`/api/districts?city=${encodeURIComponent(id)}`, undefined, '暂时无法加载行政区。');
  }

  districtToggle.addEventListener('click', async () => {
    districtsVisible = !districtsVisible;
    updateDistrictToggle();
    setDistrictFeedback('');
    if (!districtsVisible) {
      drawMap(map);
      return;
    }
    const id = cityId;
    setDistrictFeedback('正在加载行政区界…');
    if (!districtLayers.has(id)) districtLayers.set(id, loadDistricts(id));
    const request = districtLayers.get(id);
    try {
      const layer = await request;
      if (cityId !== id || !districtsVisible) return;
      districts = layer.districts;
      setDistrictFeedback(layer.missing ? `${layer.missing} 个区的边界暂不可用。` : '');
      drawMap(map);
    } catch (error) {
      if (districtLayers.get(id) === request) districtLayers.delete(id);
      if (cityId !== id || !districtsVisible) return;
      districtsVisible = false;
      updateDistrictToggle();
      setDistrictFeedback(error.message || '暂时无法加载行政区。');
    }
  });

  function addPoint(point) {
    points.set(point.id || point.name, { ...point, added: true });
    $('point-query').value = '';
    queuePlaceSearch();
    if (pages[2].hidden) {
      $('point-feedback').textContent = `已添加 ${point.name}。`;
      updatePlaces();
    } else {
      $('point-feedback').textContent = `已添加 ${point.name}，推荐已更新。`;
      updateResults();
    }
    $('point-query').focus({ preventScroll: true });
  }

  $('all-lines-toggle').addEventListener('click', () => {
    showAllLines = !showAllLines;
    $('all-lines-toggle').setAttribute('aria-pressed', String(showAllLines));
    drawMap(map);
  });

  function clampZoom(zoom) {
    return Math.max(1, Math.min(9, zoom));
  }

  document.querySelectorAll('[data-zoom]').forEach((control) => {
    control.addEventListener('click', () => {
      if (control.dataset.zoom === 'reset') Object.assign(view, { zoom: 1, x: 0, y: 0 });
      else view.zoom = clampZoom(view.zoom * (control.dataset.zoom === 'in' ? 1.4 : 1 / 1.4));
      if (view.zoom === 1) Object.assign(view, { x: 0, y: 0 });
      drawMap(map);
    });
  });

  const mapCoords = (event) => {
    const rect = map.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };

  map.addEventListener('wheel', (event) => {
    if (!project || !event.deltaY) return;
    event.preventDefault();
    const { width, height } = map.getBoundingClientRect();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
    const zoom = clampZoom(view.zoom * Math.pow(1.4, -event.deltaY * unit / 100));
    if (zoom === view.zoom) return;
    const [x, y] = mapCoords(event);
    const [centerX, centerY] = project(bounds.center);
    const ratio = zoom / view.zoom;
    view.x = x - (x - centerX) * ratio - width / 2;
    view.y = y - (y - centerY) * ratio - height / 2;
    view.zoom = zoom;
    drawMap(map);
  }, { passive: false });

  function hideStationTooltip() {
    stationTooltip.hidden = true;
  }

  function stationAt(x, y) {
    if (!project) return;
    let nearest;
    let distance = 10;
    for (const [id, station] of Object.entries(stations)) {
      const [sx, sy] = project(station.coords);
      if (sx < 0 || sx > map.clientWidth || sy < 0 || sy > map.clientHeight) continue;
      const offset = Math.hypot(x - sx, y - sy);
      if (offset < distance) {
        nearest = { id, name: station.name, x: sx, y: sy };
        distance = offset;
      }
    }
    return nearest;
  }

  function showStationTooltip(x, y) {
    const nearest = stationAt(x, y);
    if (!nearest) return hideStationTooltip();
    stationTooltip.textContent = nearest.name;
    stationTooltip.hidden = false;
    const { offsetWidth: w, offsetHeight: h } = stationTooltip;
    const top = nearest.y - h - 10;
    stationTooltip.style.left = `${Math.max(6, Math.min(map.clientWidth - w - 6, nearest.x - w / 2))}px`;
    stationTooltip.style.top = `${top > 6 ? top : Math.min(map.clientHeight - h - 6, nearest.y + 10)}px`;
  }

  map.addEventListener('pointerleave', hideStationTooltip);
  map.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    hideStationTooltip();
    const [x, y] = mapCoords(event);
    pointer = { id: event.pointerId, x, y, startX: view.x, startY: view.y, moved: false };
    map.setPointerCapture(event.pointerId);
  });
  map.addEventListener('pointermove', (event) => {
    const [x, y] = mapCoords(event);
    if (!pointer) {
      if (event.pointerType === 'mouse') showStationTooltip(x, y);
      return;
    }
    if (pointer.id !== event.pointerId) return;
    const dx = x - pointer.x;
    const dy = y - pointer.y;
    if (!pointer.moved && Math.hypot(dx, dy) < 5) return;
    pointer.moved = true;
    map.classList.add('is-dragging');
    view.x = pointer.startX + dx;
    view.y = pointer.startY + dy;
    drawMap(map);
  });
  map.addEventListener('pointerup', (event) => {
    if (pointer?.id !== event.pointerId) return;
    const moved = pointer.moved;
    pointer = undefined;
    map.classList.remove('is-dragging');
    if (moved || !project) return;
    const [x, y] = mapCoords(event);
    const station = stationAt(x, y);
    if (!station || station.id === activeStationId) return;
    const servesStation = (line) => line.paths.some((path) => path.includes(station.id));
    const currentLine = lineById.get(activeLine);
    const line = currentLine && servesStation(currentLine) ? currentLine : lines.find(servesStation);
    if (line) {
      openLine(line.id, station.id);
      // 地图点选时自动查价，避免用户还要手动点一次上方的站点按钮
      queryStationQuote(station.id);
    }
  });
  map.addEventListener('pointercancel', () => {
    pointer = undefined;
    hideStationTooltip();
    map.classList.remove('is-dragging');
  });

  function drawMap(canvas) {
    if (canvas === map) hideStationTooltip();
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const cover = canvas !== map;
    if (!cover) {
      $('district-key').hidden = !districtsVisible || !districts.length;
    }
    const pixelRatio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * pixelRatio);
    canvas.height = Math.round(height * pixelRatio);
    const ctx = canvas.getContext('2d');
    ctx.scale(pixelRatio, pixelRatio);

    ctx.strokeStyle = cover ? '#a0b9a526' : '#b3c8bb55';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 18; x < width; x += 30) { ctx.moveTo(x, 0); ctx.lineTo(x, height); }
    for (let y = 18; y < height; y += 30) { ctx.moveTo(0, y); ctx.lineTo(width, y); }
    ctx.stroke();

    const mapBounds = cover ? coverData?.bounds : bounds;
    if (!mapBounds) {
      const sketch = [
        ['#e9a272', [[.12, .73], [.31, .73], [.55, .48], [.87, .48]]],
        ['#78c1a5', [[.14, .44], [.42, .44], [.65, .67], [.87, .67]]],
        ['#c8c178', [[.34, .18], [.34, .37], [.58, .61], [.58, .83]]],
        ['#a8b9dc', [[.58, .19], [.58, .39], [.73, .54], [.73, .81]]]
      ];
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 3;
      for (const [color, path] of sketch) {
        ctx.strokeStyle = color;
        ctx.beginPath();
        path.forEach(([x, y], index) => {
          if (index === 0) ctx.moveTo(x * width, y * height);
          else ctx.lineTo(x * width, y * height);
        });
        ctx.stroke();
        for (const [x, y] of path) {
          ctx.beginPath();
          ctx.arc(x * width, y * height, 3.2, 0, Math.PI * 2);
          ctx.fillStyle = '#f3fbeb';
          ctx.fill();
        }
      }
      return;
    }
    const { center, width: geoWidth, height: geoHeight, geoScale } = mapBounds;
    const mapStations = cover ? coverData.stations : stations;
    const margin = cover ? 22 : 34;
    const fit = Math.min((width - 2 * margin) / (geoWidth * geoScale), (height - 2 * margin) / geoHeight);
    const scale = fit * (cover ? 1 : view.zoom);
    let x0 = width / 2 + (cover ? 0 : view.x);
    let y0 = height / 2 + (cover ? 0 : view.y);
    const toPixel = ([lon, lat]) => [x0 + (lon - center[0]) * scale * geoScale, y0 - (lat - center[1]) * scale];
    if (!cover) {
      if (previewPoint) {
        const [x, y] = toPixel(previewPoint.coords);
        const inset = 52;
        x0 += Math.max(inset, Math.min(width - inset, x)) - x;
        y0 += Math.max(inset, Math.min(height - inset, y)) - y;
      }
      project = toPixel;
      if (districtsVisible) drawDistrictLayer(ctx, toPixel, width, height);
    }

    const itinerary = cover ? undefined : mapJourney;
    const boardingStationId = activeStationId || itinerary?.stationId;
    const mapLines = cover ? coverData.lines : lines;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const isHighlighted = (line) => itinerary?.segments.has(line.id) || (!itinerary && line.id === activeLine);
    const orderedLines = cover ? mapLines : [
      ...mapLines.filter((line) => !isHighlighted(line)),
      ...mapLines.filter(isHighlighted)
    ];
    for (const line of orderedLines) {
      const highlighted = !cover && isHighlighted(line);
      const colored = cover || highlighted || showAllLines;
      ctx.globalAlpha = cover ? .82 : colored ? 1 : .37;
      ctx.strokeStyle = colored ? line.color : '#526966';
      ctx.lineWidth = highlighted ? 2.7 : colored ? 2.25 : 1.45;
      for (const path of line.paths) {
        ctx.beginPath();
        path.forEach((stationId, index) => {
          const [x, y] = toPixel(mapStations[stationId].coords);
          if (index === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
      if (!cover) {
        ctx.fillStyle = colored ? '#ffffff' : '#526966';
        for (const stationId of new Set(line.paths.flat())) {
          const [x, y] = toPixel(stations[stationId].coords);
          ctx.beginPath();
          ctx.arc(x, y, colored || view.zoom >= 1.9 ? 1.6 : 1.25, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;
    if (!cover) $('walk-key').hidden = !itinerary?.walks.length;
    if (itinerary) {
      const stops = new Set();
      for (const [lineId, segments] of itinerary.segments) {
        ctx.strokeStyle = lineById.get(lineId).color;
        ctx.lineWidth = 4.5;
        ctx.beginPath();
        for (const [from, to] of segments.values()) {
          ctx.moveTo(...toPixel(stations[from].coords));
          ctx.lineTo(...toPixel(stations[to].coords));
          stops.add(from);
          stops.add(to);
        }
        ctx.stroke();
      }
      ctx.fillStyle = '#ffffff';
      for (const id of stops) {
        ctx.beginPath();
        ctx.arc(...toPixel(stations[id].coords), 1.7, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.save();
      ctx.strokeStyle = '#536b60';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      for (const [from, to] of itinerary.walks) {
        ctx.moveTo(...toPixel(from));
        ctx.lineTo(...toPixel(to));
      }
      ctx.stroke();
      ctx.restore();
    }
    const markers = [];
    function drawPin([x, y], label, color, radius, labelColor = color, kind) {
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      if (label) markers.push({ x, y, label, color: labelColor, radius, kind });
    }
    function drawLabels() {
      ctx.textBaseline = 'middle';
      const used = markers.filter(({ radius }) => radius)
        .map(({ x, y, radius }) => [x - radius - 1, y - radius - 1, 2 * radius + 2, 2 * radius + 2]);
      for (const { x, y, label, color, radius, kind } of markers) {
        if (x < 0 || x > width || y < 0 || y > height) continue;
        ctx.font = kind === 'branch' ? '700 13px system-ui, sans-serif' : '600 12px system-ui, sans-serif';
        const text = kind || label.length <= 13 ? label : `${label.slice(0, 12)}…`;
        const w = ctx.measureText(text).width + 12;
        const h = kind ? 21 : 18;
        const gap = radius + 4;
        const options = [[x + gap, y - h / 2], [x - gap - w, y - h / 2], [x - w / 2, y - gap - h],
          [x - w / 2, y + gap], [x + gap, y + gap], [x - gap - w, y - gap - h]];
        if (kind === 'branch') {
          options.push([x + gap + 16, y - h - 12], [x - gap - w - 16, y + 12]);
        }
        const spot = options.find(([left, top]) => left >= 3 && top >= 3 && left + w <= width - 3 &&
          top + h <= height - 3 && !used.some(([a, b, c, d]) => left < a + c && left + w > a && top < b + d && top + h > b));
        if (!spot) continue;
        const [left, top] = spot;
        if (kind === 'branch') {
          const endX = Math.min(left + w, Math.max(left, x));
          const endY = Math.min(top + h, Math.max(top, y));
          ctx.lineWidth = 1;
          ctx.strokeStyle = '#405356';
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(endX, endY);
          ctx.stroke();
        }
        ctx.fillStyle = kind ? '#ffffff' : '#fffffff0';
        ctx.fillRect(left, top, w, h);
        ctx.fillStyle = color;
        ctx.fillText(text, left + 6, top + h / 2);
        used.push([left, top, w, h]);
      }
    }
    if (cover) {
      for (const { stationId } of coverData.places.slice(0, 4)) {
        drawPin(toPixel(mapStations[stationId].coords), '', '#f3fbeb', 2.7);
      }
      return;
    }
    const branchAnchors = new Set();
    if (activeLineLayout) {
      const selected = lineById.get(activeLine);
      for (const [ids, prefix, suffix] of [
        [activeLineLayout.junctions, '', '分岔'],
        [activeLineLayout.terminals, '往', '']
      ]) {
        for (const id of ids) {
          const { coords, name } = stations[id];
          branchAnchors.add(id);
          const boarding = id === boardingStationId;
          drawPin(toPixel(coords), prefix + name + suffix, boarding ? pointColors.boarding : selected.color,
            boarding ? 7 : 5, boarding ? pointColors.boarding : '#223e3a', 'branch');
        }
      }
    }
    if (boardingStationId && !branchAnchors.has(boardingStationId)) {
      const station = stations[boardingStationId];
      drawPin(toPixel(station.coords), station.name, pointColors.boarding, 7);
    }
    for (const point of points.values()) {
      const position = toPixel(point.coords);
      const role = point.added ? 'added' : 'place';
      const color = pointColors[role];
      drawPin(position, point.name, color, 5, role === 'added' ? '#8b560f' : color);
    }
    if (previewPoint) drawPin(toPixel(previewPoint.coords), previewPoint.name, pointColors.preview, 7, pointColors['preview-label']);
    drawLabels();
  }

  function drawDistrictLayer(ctx, toPixel, width, height) {
    const labels = [];
    ctx.save();
    const fills = ['#c3aed748', '#9dbda548', '#d9bb8f48', '#a4b9d948', '#c9a8b548'];
    ctx.strokeStyle = '#5e6d7baf';
    ctx.lineWidth = 1;
    for (const [index, district] of districts.entries()) {
      const path = new Path2D();
      const outlines = district.paths.map((outline) => outline.map(toPixel));
      for (const points of outlines) {
        path.moveTo(...points[0]);
        for (let i = 1; i < points.length; i++) path.lineTo(...points[i]);
        path.closePath();
      }
      ctx.fillStyle = fills[index % fills.length];
      ctx.fill(path, 'evenodd');
      ctx.stroke(path);
      if (view.zoom >= 1.9) labels.push({ name: district.name, outlines });
    }
    ctx.font = '650 13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#164b3dcc';
    for (const { name, outlines } of labels) {
      const position = visibleDistrictLabel(outlines, width, height, ctx.measureText(name).width + 8);
      if (position) ctx.fillText(name, ...position);
    }
    ctx.restore();
  }

  function visibleDistrictLabel(outlines, width, height, textWidth) {
    let top = height, bottom = 0;
    for (const outline of outlines) {
      for (const [, y] of outline) {
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    top = Math.max(10, top);
    bottom = Math.min(height - 10, bottom);
    if (top >= bottom) return;

    // Pair the crossings just like the even-odd fill, so holes stay outside the district.
    let position, widest = textWidth;
    for (const fraction of [.5, .4, .6, .3, .7, .2, .8, .1, .9]) {
      const y = top + (bottom - top) * fraction;
      const crossings = [];
      for (const outline of outlines) {
        let [ax, ay] = outline.at(-1);
        for (const [bx, by] of outline) {
          if ((ay > y) !== (by > y)) crossings.push(ax + (y - ay) * (bx - ax) / (by - ay));
          ax = bx;
          ay = by;
        }
      }
      crossings.sort((a, b) => a - b);
      for (let i = 1; i < crossings.length; i += 2) {
        const left = Math.max(4, crossings[i - 1]), right = Math.min(width - 4, crossings[i]);
        if (right - left <= widest) continue;
        widest = right - left;
        position = [(left + right) / 2, y];
      }
    }
    return position;
  }

  const observer = new ResizeObserver((entries) => {
    for (const { target } of entries) drawMap(target);
  });
  observer.observe(cover);
  observer.observe(map);
  if (localFile) drawMap(cover);
  else if (shareParam) restoreSharedTrip(shareParam);
  else updateCover();
}
