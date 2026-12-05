const http = require('node:http');
const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { CITY_INFO } = require('./cities-data.js');
const { findHotels, makeHotelQuotes, RADIUS_METERS, MAX_SAMPLES, HOTEL_TIERS } = require('./hotel-quotes.js');

const TRANSIT_CITY_CODES = { shanghai: '021', beijing: '010', guangzhou: '020', hangzhou: '0571', chengdu: '028' };
const MAX_COMPARE_STATIONS = 3;
const MAX_HOTEL_QUOTE_ATTEMPTS = 5;
const HOTEL_QUOTE_RETRY_DELAY = 200;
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
      unique.set(poi.id, { id: poi.id, name: poi.name.trim(), address, district, coords });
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

function makeTransitSearch(apiKey, request = fetch) {
  return async (cityCode, origin, destination, stationName, daytime = false) => {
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
    let response;
    try {
      response = await request(url, { signal: AbortSignal.timeout(6500) });
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('高德查路线超时，请重试。');
      throw error;
    }
    if (!response.ok) throw new Error('高德公交路线服务暂时不可用。');
    const data = await response.json();
    if (data.status !== '1') {
      if (['10001', '10002', '10005', '10009'].includes(data.infocode)) {
        throw new Error('高德 Web 服务 Key 无效或缺少公交路线权限。');
      }
      throw new Error('高德公交路线服务暂时不可用。');
    }
    const routes = Array.isArray(data.route?.transits)
      ? data.route.transits.map((route) => normalizeTransit(route, Boolean(stationName))).filter(Boolean) : [];
    if (stationName) {
      const name = (value) => value.replace(/站$/, '');
      const matches = routes.filter(({ legs }) => legs.length && legs.every(({ line }) => isMetroLine(line)) &&
        name(legs[0].board) === name(stationName));
      return matches.find(({ metroSeconds }) => metroSeconds !== null) ?? matches[0] ?? null;
    }
    return routes.find(({ legs }) => legs.some(({ line }) => isMetroLine(line))) ?? routes[0] ?? null;
  };
}

function makeAccessSearch(apiKey, request = fetch) {
  return async (mode, origin, destination) => {
    if (origin.every((value, index) => value === destination[index])) return { seconds: 0, meters: 0 };
    const url = new URL(`https://restapi.amap.com/v5/direction/${mode}`);
    url.search = new URLSearchParams({
      key: apiKey, origin: origin.join(','), destination: destination.join(','), show_fields: 'cost'
    }).toString();
    const response = await request(url, { signal: AbortSignal.timeout(6500) });
    if (!response.ok) return null;
    const data = await response.json();
    const path = data.route?.paths?.[0];
    return data.status === '1' && path ? { seconds: durationSeconds(path), meters: nonNegativeNumber(path.distance) } : null;
  };
}

async function accessLeg(search, mode, from, to) {
  const unavailable = { mode, from, to, seconds: null, meters: null };
  if (!from || !to) return unavailable;
  try {
    const route = await search(mode, from, to);
    return route ? { mode, from, to, ...route } : unavailable;
  } catch {
    return unavailable;
  }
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

function summaryDateLabel(value) {
  const match = /^\d{4}-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${Number(match[1])}月${Number(match[2])}日` : '';
}

function summaryPlaceholders(facts) {
  const values = {
    city: facts.city,
    in: summaryDateLabel(facts.checkIn),
    out: summaryDateLabel(facts.checkOut),
    nights: facts.nights,
    tier: facts.tierLabel,
    place: facts.place || null
  };
  facts.stations.forEach((station, index) => {
    const position = index + 1;
    const ok = Boolean(station.ok);
    values[`ok${position}`] = ok;
    values[`s${position}`] = station.name;
    values[`e${position}`] = !ok && typeof station.reasonLabel === 'string' ? station.reasonLabel : null;
    values[`avg${position}`] = ok ? station.mean : null;
    values[`med${position}`] = ok ? station.median : null;
    values[`n${position}`] = ok ? station.sampleCount : null;
    values[`t${position}`] = ok && Number.isFinite(station.minutes) ? station.minutes : null;
  });
  return values;
}

// 去掉占位符后再检查数字，确保模型没有自己写数字。
function summaryTextIsClean(text) {
  const bare = text.replace(/\{\{\s*[a-z0-9]+\s*\}\}/gi, '');
  return !/[0-9０-９]/.test(bare) &&
    !/[零一二三四五六七八九十百千万亿两]\s*(家|晚|分钟|元|块|号|月|日|点|公里|米)/.test(bare) &&
    !/号线|换乘|[¥￥]/.test(bare);
}

function renderSummaryText(text, values) {
  let valid = true;
  const rendered = text.replace(/\{\{\s*([a-z0-9]+)\s*\}\}/gi, (match, key) => {
    const value = values[key.toLowerCase()];
    if (value === undefined || value === null) valid = false;
    return value == null ? '' : String(value);
  });
  if (!valid || rendered.includes('{{') || rendered.includes('}}')) return null;
  return rendered;
}

function summarySystemPrompt(stations) {
  const count = stations.length;
  const tokens = [];
  for (let index = 1; index <= count; index++) {
    tokens.push(`第 ${index} 个站：{{s${index}}} 站名、{{ok${index}}} 布尔(true=查到报价, false=没查到)、{{avg${index}}} {{med${index}}} {{n${index}}} {{t${index}}} 只在 ok 为 true 时有值、{{e${index}}} 是 ok 为 false 时的原因文案(例如"800 米内没有高档型酒店")`);
  }
  return [
    '你是和同行的朋友商量行程的人，要把酒店选址的报价整理成一段能直接复制给朋友的微信消息。',
    '语气：短句、口语、像聊天，不要书面腔、不要给 AI 腔。可以用"看看、先、顺手、省点、划算、方便、有点贵、ok、干脆、算了、别、就、先看看"这些词。适度带一点主观偏好，不要假装自己是客观报告。',
    '所有数字和专有信息都必须原样用下面的占位符，绝对不能自己写任何数字（阿拉伯数字或中文数字），不要编造线路名、换乘次数、酒店数量或其他数据。',
    '可用占位符：{{city}} 城市、{{in}} 入住日期、{{out}} 退房日期、{{nights}} 晚数、{{tier}} 酒店档次、{{place}} 目的地。',
    ...tokens,
    'user 消息的 placeholders 给出了每个占位符的值，值为 null 或 {{okX}}=false 时，对应的 avg/med/n/t 占位符绝对不能用，用了整条线会被判错。{{okX}}=false 的站只能用 {{sX}} 和 {{eX}}。',
    '三段要求：',
    '  intro：一句话开头，像开口说"我们这次在{{city}}住{{tier}}酒店 {{nights}} 晚，先看看几个地儿的价格啊"这种。不要只机械报信息。',
    `  lines：${count} 个字符串，与站点一一对应。{{okX}}=true 的站，每行以{{sX}}开头，要说清{{avgX}}均价、{{medX}}中位价、{{nX}}样本数，有{{tX}}时可补一句通勤；{{okX}}=false 的站，以{{sX}}开头，直接用{{eX}}的文案，再给个负面的倾向性，比如"{{eX}}，感觉住这里不太好"。不要自己改{{eX}}里的字。`,
    '  advice：一句话给一个具体的倾向性建议，不要空话。比如"想省点钱就先从{{s1}}看起"、"预算宽裕的话{{s2}}去目的地更顺手"、"另外几个站都没查到像样的酒店，干脆就看{{s1}}吧"。可以点名某个占位符的站，但绝对不要推荐 {{okX}}=false 的站。绝对不要写"根据数据"、"综合来看"、"建议优先"这种 AI 腔。',
    '返回 JSON：{ intro, lines: [...], advice }。intro 和 advice 是单行字符串，lines 是与站点数一致的数组，每一行只写该站对应的内容，每行必须以该站的 {{sX}} 占位符开头。不要加列表符号、不要加换行。'
  ].join('\n');
}

function makeSummaryCopy({ apiKey, baseUrl, model } = {}, request = fetch) {
  return async (facts) => {
    try {
    if (!apiKey || !baseUrl || !model) return null;
    const base = new URL(baseUrl);
    if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
      throw new Error('SILICONFLOW_BASE_URL 无效。');
    }
    base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`;
    const values = summaryPlaceholders(facts);
    const response = await request(base, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12_000),
      body: JSON.stringify({
        model,
        stream: false,
        enable_thinking: false,
        max_tokens: 900,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: summarySystemPrompt(facts.stations) },
          { role: 'user', content: JSON.stringify({ placeholders: values }) }
        ]
      })
    });
    if (!response.ok) throw new Error('AI 生成失败');
    const data = await response.json();
    const copy = JSON.parse(data.choices?.[0]?.message?.content || 'null');
    const singleLine = (value, max) => typeof value === 'string' && value.trim().length > 0 &&
      value.length <= max && !/[\r\n]/.test(value) && !/^[•\-*]/.test(value.trim());
    if (!copy || !singleLine(copy.intro, 120) || !singleLine(copy.advice, 120) ||
      !Array.isArray(copy.lines) || copy.lines.length !== facts.stations.length) {
      console.warn('[summary] AI 输出格式不合格', JSON.stringify(copy));
      return null;
    }
    // 每一行都必须以对应占位符开头（ok=true 的站 sX 必填；ok=false 的站 sX + eX 必填）
    for (let index = 0; index < facts.stations.length; index++) {
      const item = copy.lines[index];
      const station = facts.stations[index];
      const placeholders = new Set(item.match(/\{\{\s*[a-z0-9]+\s*\}\}/gi) || []);
      const hasS = placeholders.has(`{{s${index + 1}}}`);
      if (!hasS) { console.warn(`[summary] 第${index+1}行缺少 s${index+1}`, item); return null; }
      if (station.ok) {
        const single = singleLine(item, 180);
        const usesWrong = !single || placeholders.has(`{{e${index + 1}}}`);
        if (usesWrong || placeholders.has(`{{ok${index + 1}}}`)) {
          console.warn(`[summary] 第${index+1}行 ok=true 但用了禁用占位符`, item);
          return null;
        }
      } else {
        if (!placeholders.has(`{{e${index + 1}}}`)) { console.warn(`[summary] 第${index+1}行 ok=false 但没 e${index+1}`, item); return null; }
        const forbidden = [`avg${index + 1}`, `med${index + 1}`, `n${index + 1}`, `t${index + 1}`, `ok${index + 1}`];
        if (forbidden.some((key) => placeholders.has(`{{${key}}}`))) {
          console.warn(`[summary] 第${index+1}行 ok=false 但用了数字占位符`, item);
          return null;
        }
        if (!singleLine(item, 180)) { console.warn(`[summary] 第${index+1}行过长或含换行`, item); return null; }
      }
    }
    const banned = /综上所述|综合来看|根据(数据|以上)|整理(好了|如下)|一目了然|建议优先|推荐|值得关注|需要注意|以下是|概括|总之|因此|综上|分析|仅供参考|希望对你|祝你玩得开心/g;
    if (banned.test(copy.intro) || banned.test(copy.advice) || copy.lines.some((line) => banned.test(line))) {
      console.warn('[summary] AI 腔禁词命中', { intro: copy.intro, advice: copy.advice });
      return null;
    }
    // advice 不能点名 ok=false 的站
    for (let index = 0; index < facts.stations.length; index++) {
      const adviceRef = facts.stations[index].ok ? null : advice.match(new RegExp(`\\{\\{\\s*s${index + 1}\\s*\\}\\}`, 'g'));
      if (adviceRef && adviceRef.length) {
        console.warn(`[summary] advice 点名了 ok=false 的站 s${index+1}`, copy.advice);
        return null;
      }
    }
    const parts = [copy.intro.trim(), copy.lines.map((item) => item.trim()).join('\n'), copy.advice.trim()];
    const cleaned = parts.map((part) => {
      if (!summaryTextIsClean(part)) { console.warn('[summary] 去掉占位符后仍有数字/专用词', part); return null; }
      return renderSummaryText(part, values);
    });
    if (cleaned.some((part) => part === null)) return null;
    const text = cleaned.map((part, idx) => (idx === 1 ? part.split('\n').map((line) => `• ${line}`).join('\n') : part)).join('\n\n');
    if (text.length > SUMMARY_MAX_TEXT) { console.warn('[summary] 最终文字过长', text.length); return null; }
    return text;
  } catch (error) {
    console.warn('[summary] AI 调用异常', error?.message || error);
    return null;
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
  async function lookup(code, subdistrict, extensions) {
    const time = Math.max(nextRequestAt, Date.now());
    nextRequestAt = time + intervalMs;
    if (time > Date.now()) await new Promise((resolve) => setTimeout(resolve, time - Date.now()));
    const url = new URL('https://restapi.amap.com/v3/config/district');
    url.search = new URLSearchParams({ key: apiKey, keywords: code, subdistrict, extensions }).toString();
    const response = await request(url, { signal: AbortSignal.timeout(6500) });
    if (!response.ok) throw new Error('行政区查询失败');
    const data = await response.json();
    if (data.status !== '1' || !Array.isArray(data.districts)) throw new Error('行政区查询失败');
    return data.districts;
  }

  return async (region) => {
    const [city] = await lookup(region, '2', 'base');
    const pending = Array.isArray(city?.districts) ? [...city.districts] : [];
    const codes = new Set();
    while (pending.length) {
      const district = pending.shift();
      if (district.level === 'district' && /^\d{6}$/.test(district.adcode)) codes.add(district.adcode);
      else if (Array.isArray(district.districts)) pending.push(...district.districts);
    }
    if (!codes.size) throw new Error('未返回区划目录');

    const districts = [];
    let missing = 0;
    for (const code of codes) {
      try {
        const boundaries = await lookup(code, '0', 'all');
        const area = boundaries.find((item) => item.adcode === code);
        const paths = districtPaths(area?.polyline);
        const center = districtCoords(area?.center);
        if (!paths.length || typeof area?.name !== 'string' || !area.name.trim()) {
          missing++;
          continue;
        }
        districts.push({ name: area.name, center, paths });
      } catch {
        missing++;
      }
    }
    if (!districts.length) throw new Error('未返回行政区边界');
    return { districts, missing };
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
  if (!getQuotes) return json(response, 503, { error: '实时住宿查价暂未开通，可前往飞猪查看。' });

  const { name, dataUrl } = CITY_INFO[city];
  const { stations } = require('.' + dataUrl);
  if (!stationIds.every((id) => Object.hasOwn(stations, id))) {
    return json(response, 400, { error: '住宿站不属于该城市。' });
  }
  async function quoteStation(stationId) {
    const { name: stationName, coords } = stations[stationId];
    try {
      const quote = await getQuotes({ city: name, stationId, stationName: stationName.endsWith('站') ? stationName : `${stationName}地铁站`, coords, checkIn, checkOut, tier });
      return { stationId, ...quote };
    } catch (error) {
      console.warn('FlyAI hotel lookup failed', { city, stationId, stationName: stations[stationId]?.name,
        code: error.code === 'MODULE_NOT_FOUND' ? 'cli_missing' : 'lookup_failed',
        message: error?.message?.slice(0, 300) || String(error).slice(0, 300),
        stderr: (error?.stderr || '').toString().slice(0, 300)
      });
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
  const getQuotes = options.hotelQuotes ?? (flyaiKey ? makeHotelQuotes(findHotels({ apiKey: flyaiKey, signSecret: setting('FLYAI_SIGN_SECRET') })) : null);
  return http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/api/hotel-quotes') return hotelQuotesResponse(request, response, getQuotes);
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
        if (!writeSummary) return json(response, 503, { error: 'AI 整理暂未配置，可使用模板。' });
        try {
          const text = await writeSummary(facts);
          if (!text) return json(response, 502, { error: 'AI 暂时不可用，可使用模板。' });
          return json(response, 200, { text });
        } catch {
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
      const results = await Promise.all(stationIds.map(async (stationId) => {
        try {
          const station = stations[stationId];
          if (stationTrip && stationId === destinationStationId) {
            const walking = await accessLeg(searchAccess, lastMode, station.coords, destination);
            return { stationId, route: { legs: [], metroSeconds: 0, walking } };
          }
          const route = await transit(TRANSIT_CITY_CODES[cityId], station.coords, destination,
            origin || stationTrip ? station.name : undefined, Boolean(stationTrip));
          if (stationTrip) {
            if (!route) return { stationId, route: null, error: '暂时查不到从本站去这个地点的地铁路线。' };
            const walking = await accessLeg(searchAccess, lastMode, route.alightingCoords, destination);
            return { stationId, route: { legs: route.legs, metroSeconds: route.metroSeconds, walking } };
          }
          if (!origin) return { stationId, route };
          if (!route) return { stationId, route: null, error: '未查到从这个站上车的地铁路线，请试试其他站。' };
          const { boardingCoords, alightingCoords, metroSeconds, legs } = route;
          const [first, last] = await Promise.all([
            accessLeg(searchAccess, firstMode, origin, boardingCoords),
            accessLeg(searchAccess, lastMode, alightingCoords, destination)
          ]);
          return { stationId, route: { legs, metroSeconds, access: { first, last } } };
        } catch (error) {
          const known = ['高德查路线超时，请重试。', '高德 Web 服务 Key 无效或缺少公交路线权限。'];
          return { stationId, route: null, error: known.includes(error.message) ? error.message : '该站暂时查不到路线。' };
        }
      }));
      return json(response, 200, { results });
    }
    if (request.method !== 'GET') return json(response, 405, { error: '仅支持 GET 请求。' });

    if (url.pathname === '/api/districts') {
      const cityId = url.searchParams.get('city');
      if (!Object.hasOwn(CITY_INFO, cityId)) return json(response, 400, { error: '请选择已支持的城市。' });
      if (!getDistricts) return json(response, 503, { error: '行政区查询需要配置高德 Web 服务 Key。' });
      try {
        return json(response, 200, await getDistricts(CITY_INFO[cityId].region));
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
