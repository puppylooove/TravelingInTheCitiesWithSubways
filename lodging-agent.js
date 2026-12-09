const path = require('node:path');
const { readFileSync } = require('node:fs');
const { CITY_INFO } = require('./cities-data.js');
const { buildNetwork } = require('./app.js');

const LODGING_SKILL_PATH = path.join(__dirname, 'skills', 'lodging-station-decision', 'SKILL.md');
const LODGING_SKILL_PROMPT = readFileSync(LODGING_SKILL_PATH, 'utf8')
  .replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, '')
  .trim();
const CITY_CODES = { shanghai: '021', beijing: '010', guangzhou: '020', hangzhou: '0571', chengdu: '028' };
const MAX_DESTINATIONS = 20;
const MAX_AGENT_CANDIDATES = 9;
const MAX_COMPARE_STATIONS = 3;
const FEWER_TRANSFER_PREFERENCE_PATTERN = /少换乘|换乘少|换乘越少越好|换乘尽量少|换乘少一些|尽量少换乘|尽量不换乘|不想频繁换乘|不想多次换乘|换乘次数少|少换线|换线少|直达|避免换乘/;
const DESTINATION_ALIASES = {
  '外滩': ['黄浦江边'],
  '故宫博物院': ['故宫', '紫禁城'],
  '广州塔': ['小蛮腰'],
  '西溪国家湿地公园': ['西溪湿地', '西溪公园', '西溪'],
  '春熙路': ['成都春熙路']
};

function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function todayInShanghai(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now);
}

function formatDateLabel(value) {
  if (!validDate(value)) return null;
  const [, month, day] = value.split('-').map(Number);
  return `${month}月${day}日`;
}

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

function addNights(checkIn, nights) {
  if (!validDate(checkIn) || !Number.isInteger(nights) || nights < 1 || nights > 90) return null;
  const date = new Date(`${checkIn}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + nights);
  return date.toISOString().slice(0, 10);
}

function parseMessageDates(message, today = todayInShanghai()) {
  const text = String(message || '');
  const tokens = [];
  const chineseNumbers = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const datePattern = /(20\d{2})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})\s*(?:日|号)?|(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)?|(?<!\d)(\d{1,2})\s*[/-]\s*(\d{1,2})(?!\d)/g;
  for (const match of text.matchAll(datePattern)) {
    const year = match[1] ? Number(match[1]) : null;
    const month = Number(match[2] || match[4] || match[6]);
    const day = Number(match[3] || match[5] || match[7]);
    tokens.push({ index: match.index, year, month, day });
  }
  // Accept compact check-in dates such as “1210入住” (December 10).
  const compactCheckIn = /(?<!\d)(\d{4})\s*(?:入住|住)/g;
  for (const match of text.matchAll(compactCheckIn)) {
    const month = Number(match[1].slice(0, 2));
    const day = Number(match[1].slice(2));
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      tokens.push({ index: match.index, year: null, month, day });
    }
  }
  // Accept natural date ranges such as “12月29号到31号” and “29号到31号”.
  // Extract the second day explicitly because it often omits the repeated month.
  const rangePattern = /(?:(20\d{2})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)?\s*(?:到|至|—|–|~|～|-|—)\s*(?:(20\d{2})\s*年\s*)?(?:(\d{1,2})\s*月\s*)?(\d{1,2})\s*(?:日|号)?/g;
  for (const match of text.matchAll(rangePattern)) {
    const firstYear = match[1] ? Number(match[1]) : null;
    const firstMonth = Number(match[2]);
    const firstDay = Number(match[3]);
    const secondYear = match[4] ? Number(match[4]) : firstYear;
    const secondMonth = Number(match[5] || firstMonth);
    const secondDay = Number(match[6]);
    if (firstMonth < 1 || firstMonth > 12 || secondMonth < 1 || secondMonth > 12 ||
      firstDay < 1 || firstDay > 31 || secondDay < 1 || secondDay > 31) continue;
    const firstExists = tokens.some((token) => token.index === match.index ||
      token.month === firstMonth && token.day === firstDay && Math.abs(token.index - match.index) < 5);
    if (!firstExists) tokens.push({ index: match.index, year: firstYear, month: firstMonth, day: firstDay });
    const endIndex = match.index + match[0].lastIndexOf(String(match[6]));
    if (!tokens.some((token) => token.index === endIndex)) {
      tokens.push({ index: endIndex, year: secondYear, month: secondMonth, day: secondDay });
    }
  }
  const bareRangePattern = /(?:(?:入住|退房|住店|日期|时间|住到|住)\s*)?(\d{1,2})\s*(?:日|号)?\s*(?:到|至|—|–|~|～|-|—)\s*(\d{1,2})\s*(?:日|号)/g;
  for (const match of text.matchAll(bareRangePattern)) {
    const month = new Date(`${today}T00:00:00Z`).getUTCMonth() + 1;
    const firstDay = Number(match[1]);
    const secondDay = Number(match[2]);
    if (firstDay < 1 || firstDay > 31 || secondDay < 1 || secondDay > 31) continue;
    const startIndex = match.index + match[0].indexOf(match[1]);
    const endIndex = match.index + match[0].lastIndexOf(match[2]);
    const startAlreadyParsed = tokens.some((token) => token.month === month && token.day === firstDay &&
      Math.abs(token.index - startIndex) < 8);
    if (!startAlreadyParsed) tokens.push({ index: startIndex, year: null, month, day: firstDay });
    if (!tokens.some((token) => token.index === endIndex)) tokens.push({ index: endIndex, year: null, month, day: secondDay });
  }
  // In “12月29入住31号走”, the checkout omits both the month and a range word.
  const shorthandCheckout = /(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号)?\s*(?:入住|住)\s*(\d{1,2})\s*(?:日|号)?\s*(?:走|退房|离店|回|离开|结束)/g;
  for (const match of text.matchAll(shorthandCheckout)) {
    const month = Number(match[1]);
    const day = Number(match[3]);
    const index = match.index + match[0].lastIndexOf(match[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && !tokens.some((token) => token.index === index)) {
      tokens.push({ index, year: null, month, day });
    }
  }
  // Accept compact checkout dates such as “12 月 10 号去 1212 退房”.
  // Only treat MMDD as a date when a check-in date was also mentioned.
  if (tokens.length) {
    const compactCheckout = /(?:去|到|至)\s*(\d{4})\s*(?=(?:退房|离店|结束|离开))/g;
    for (const match of text.matchAll(compactCheckout)) {
      const month = Number(match[1].slice(0, 2));
      const day = Number(match[1].slice(2));
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        tokens.push({ index: match.index + match[0].indexOf(match[1]), year: null, month, day });
      }
    }
  }
  const currentDate = new Date(`${today}T00:00:00Z`);
  const relative = /今天|明天|后天/g;
  const relativeOffsets = { 今天: 0, 明天: 1, 后天: 2 };
  for (const match of text.matchAll(relative)) {
    const date = new Date(currentDate);
    date.setUTCDate(date.getUTCDate() + relativeOffsets[match[0]]);
    tokens.push({ index: match.index, year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() });
  }
  const nightsMatch = text.match(/(?:住|入住|停留|待)?\s*(\d{1,2}|[一二两三四五六七八九十])\s*(?:晚|夜)/);
  const nights = nightsMatch
    ? Number(nightsMatch[1]) || chineseNumbers[nightsMatch[1]] || null
    : null;
  tokens.sort((a, b) => a.index - b.index);
  const distinct = tokens.filter((token, index) => index === 0 || token.index !== tokens[index - 1].index);
  const mentioned = distinct.length > 0 || nights != null || /下周|本周|这周|周[一二三四五六日天]|星期[一二三四五六日天]/.test(text);
  if (!mentioned) return { mentioned: false, checkIn: null, checkOut: null, nights: null };

  const dateTokens = distinct.slice(0, 2).map((token) => ({ ...token, explicitYear: token.year != null }));
  if (!dateTokens.length) return { mentioned: true, checkIn: null, checkOut: null, nights };
  const todayYear = Number(today.slice(0, 4));
  for (const token of dateTokens) if (token.year == null) token.year = todayYear;
  if (!dateTokens[0].explicitYear && isoDate(dateTokens[0].year, dateTokens[0].month, dateTokens[0].day) < today) {
    dateTokens[0].year++;
  }
  if (dateTokens.length > 1 && !dateTokens[1].explicitYear) {
    dateTokens[1].year = dateTokens[0].year;
    if (isoDate(dateTokens[1].year, dateTokens[1].month, dateTokens[1].day) <=
      isoDate(dateTokens[0].year, dateTokens[0].month, dateTokens[0].day)) dateTokens[1].year++;
  }
  const checkoutOnly = dateTokens.length === 1 && /退房|离店|离开|回程/.test(text) && !/入住|入店/.test(text);
  let checkIn = checkoutOnly ? null : isoDate(dateTokens[0].year, dateTokens[0].month, dateTokens[0].day);
  let checkOut = checkoutOnly ? isoDate(dateTokens[0].year, dateTokens[0].month, dateTokens[0].day)
    : dateTokens.length > 1 ? isoDate(dateTokens[1].year, dateTokens[1].month, dateTokens[1].day) : null;
  if (!checkOut && checkIn && nights) checkOut = addNights(checkIn, nights);
  return { mentioned: true, checkIn, checkOut, nights };
}

function mergeConstraints(previous = {}, next = {}) {
  const previousHard = previous.hardConstraints || {};
  const nextHard = next.hardConstraints || {};
  const previousPreferences = previous.preferences || {};
  const nextPreferences = next.preferences || {};
  return {
    hardConstraints: {
      maxPrice: nextHard.maxPrice ?? previousHard.maxPrice ?? null,
      budgetPeriod: nextHard.budgetPeriod ?? previousHard.budgetPeriod ?? null,
      budgetScope: nextHard.budgetScope ?? previousHard.budgetScope ?? null,
      hotelTier: nextHard.hotelTier ?? previousHard.hotelTier ?? null,
      priorityDestinationName: nextHard.priorityDestinationName ?? previousHard.priorityDestinationName ?? null,
      maxMinutesToPriorityDestination: nextHard.maxMinutesToPriorityDestination ?? previousHard.maxMinutesToPriorityDestination ?? null,
      maxTransfers: nextHard.maxTransfers ?? previousHard.maxTransfers ?? null
    },
    preferences: {
      priority: ['balanced', 'price', 'commute'].includes(nextPreferences.priority)
        ? nextPreferences.priority : previousPreferences.priority || 'balanced',
      preferFewerTransfers: typeof nextPreferences.preferFewerTransfers === 'boolean'
        ? nextPreferences.preferFewerTransfers : Boolean(previousPreferences.preferFewerTransfers),
      partySize: Number.isInteger(nextPreferences.partySize) && nextPreferences.partySize >= 1 && nextPreferences.partySize <= 20
        ? nextPreferences.partySize : previousPreferences.partySize ?? null,
      budgetConfirmed: nextPreferences.budgetConfirmed === true || previousPreferences.budgetConfirmed === true
    }
  };
}

function sanitizePreferences(value = {}) {
  const hard = value.hardConstraints || {};
  const preferences = value.preferences || {};
  const finite = (input, minimum, maximum) => Number.isFinite(input) && input >= minimum && input <= maximum ? input : null;
  return {
    hardConstraints: {
      maxPrice: finite(hard.maxPrice, 1, 1_000_000),
      budgetPeriod: ['per_night', 'total'].includes(hard.budgetPeriod) ? hard.budgetPeriod : null,
      budgetScope: ['per_room', 'group_total'].includes(hard.budgetScope) ? hard.budgetScope : null,
      hotelTier: [3, 4, 5].includes(Number(hard.hotelTier)) ? Number(hard.hotelTier) : null,
      priorityDestinationName: typeof hard.priorityDestinationName === 'string' ? hard.priorityDestinationName.slice(0, 100) : null,
      maxMinutesToPriorityDestination: finite(hard.maxMinutesToPriorityDestination, 1, 1440),
      maxTransfers: finite(hard.maxTransfers, 0, 20)
    },
    preferences: {
      priority: ['balanced', 'price', 'commute'].includes(preferences.priority) ? preferences.priority : 'balanced',
      preferFewerTransfers: preferences.preferFewerTransfers === true,
      partySize: Number.isInteger(preferences.partySize) && preferences.partySize >= 1 && preferences.partySize <= 20
        ? preferences.partySize : null,
      budgetConfirmed: preferences.budgetConfirmed === true || Number.isFinite(hard.maxPrice)
    },
    stayDates: {
      mentioned: value.stayDates?.mentioned === true || Boolean(value.stayDates?.checkIn || value.stayDates?.checkOut),
      checkIn: validDate(value.stayDates?.checkIn) ? value.stayDates.checkIn : null,
      checkOut: validDate(value.stayDates?.checkOut) ? value.stayDates.checkOut : null,
      nights: Number.isInteger(value.stayDates?.nights) && value.stayDates.nights >= 1 && value.stayDates.nights <= 90
        ? value.stayDates.nights : null
    }
  };
}

function fallbackParse(message, destinations, previousState = {}) {
  const text = String(message || '');
  const stayDates = parseMessageDates(text);
  const previousBudget = previousState.hardConstraints?.maxPrice;
  // In a multi-turn exchange users often revise only the amount (“那一天 600 呢”).
  // Treat a bare amount as a budget update only when a budget already exists and
  // the whole message has the shape of a short correction, avoiding date/party numbers.
  const contextualAmount = Number.isFinite(previousBudget)
    ? text.match(/^\s*(?:(?:那|改成|调到|提高到|降到|换成|改为)\s*)?(?:(?:一天|每天|每晚|一晚|预算)\s*)?(\d{2,7})\s*(?:元|块)?\s*(?:呢|吧|行)?[。！!?？]?\s*$/)
    : null;
  const moneyMatch = contextualAmount || text.match(/(?:预算|每晚|每夜|总价|总预算|不超过|以内|控制在)[^\d]{0,8}(\d{2,7})(?:\s*元|\s*块)?/i) ||
    text.match(/(\d{2,7})\s*(?:元|块)?\s*是[^。！？!?；;]{0,24}预算/i) ||
    text.match(/(\d{2,7})\s*(?:元|块)(?:以内|以下|左右|预算)?/i);
  const budgetPeriod = /每晚|每夜|一晚|每宿|每天|每日|一天|按天/.test(text) ? 'per_night'
    : /整个住宿|本次住宿|全程|全部住宿|住\s*\d+\s*晚(?:总价|一共|合计)|(?:总价|总额|总预算)/.test(text) ? 'total' : null;
  const numberWord = '(?:\\d{1,2}|[一二两三四五六七八九十])';
  const partyBudgetPhrase = new RegExp(`${numberWord}\\s*(?:个)?人(?:\\s*(?:一天|每天|一晚|每晚|每日|每夜|按天))?\\s*(?:的)?\\s*(?:总)?预算`);
  const budgetScope = /每间房|每个房间|每房|单间|一间房/.test(text) ? 'per_room'
    : /所有人|全体|大家|全家|总共|一共|合计|总计|总预算|全员/.test(text) || partyBudgetPhrase.test(text) ? 'group_total' : null;
  const hotelTierMatch = text.match(/(?:三档|三星(?:级)?|舒适型)|(?:四档|四星(?:级)?|高档型)|(?:五档|五星(?:级)?|豪华型)/);
  const hotelTier = hotelTierMatch
    ? /三档|三星|舒适型/.test(hotelTierMatch[0]) ? 3 : /四档|四星|高档型/.test(hotelTierMatch[0]) ? 4 : 5
    : null;
  const target = destinations.find((point) => text.includes(point.name));
  const requestedTarget = extractExplicitDestination(text);
  const minutesMatch = text.match(/(?:不超过|以内|少于|控制在|最多)\s*(\d{1,3})\s*(?:分钟|min)/i);
  const transferMatch = text.match(/(?:最多|不超过|少于)\s*(\d{1,2})\s*次?换乘/);
  const partySize = extractPartySize(text);
  const priority = /最便宜|最低价|价格从低到高|尽量省钱|越便宜越好/.test(text) ? 'price'
    : /少坐|省时|更快|通勤优先|少花时间/.test(text) ? 'commute' : 'balanced';
  return {
    hardConstraints: {
      maxPrice: moneyMatch ? Number(moneyMatch[1]) : null,
      budgetPeriod,
      budgetScope,
      hotelTier,
      priorityDestinationName: target?.name || requestedTarget || null,
      maxMinutesToPriorityDestination: minutesMatch ? Number(minutesMatch[1]) : null,
      maxTransfers: transferMatch ? Number(transferMatch[1]) : null
    },
    preferences: {
      priority,
      preferFewerTransfers: FEWER_TRANSFER_PREFERENCE_PATTERN.test(text),
      partySize,
      budgetConfirmed: Boolean(moneyMatch) || /预算不限|不设预算|没有预算上限|无上限|不限制预算/.test(text)
    },
    stayDates
  };
}

function extractPartySize(message) {
  const text = String(message || '');
  const number = '(?:\\d{1,2}|[一二两三四五六七八九十])';
  const toNumber = (value) => Number(value) || ({ 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[value] || null);
  const family = text.match(new RegExp(`(${number})\\s*大\\s*(${number})\\s*小`));
  if (family) return toNumber(family[1]) + toNumber(family[2]);
  const familyTotal = text.match(new RegExp(`一家(${number})\\s*(?:口|人)`));
  if (familyTotal) return toNumber(familyTotal[1]);
  if (/一对(?:夫妻|夫妇|情侣|恋人)/.test(text)) return 2;
  const group = text.match(new RegExp(`(?:我们|一共|总共|同行|共)?\\s*(${number})\\s*(?:个人|位|名成人|个大人|人|个朋友|个同学|个小伙伴|个)`));
  if (group) return toNumber(group[1]);
  const colloquial = text.match(new RegExp(`(?:我们|咱们|就)?\\s*(${number})(?:个|位)?(?:人|朋友|大人|小孩|孩子)`));
  if (colloquial) return toNumber(colloquial[1]);
  return null;
}

function extractExplicitDestination(message) {
  const original = String(message || '');
  const knownAliases = Object.values(DESTINATION_ALIASES).flat().sort((a, b) => b.length - a.length);
  const explicitAlias = knownAliases.find((alias) => original.includes(alias));
  if (explicitAlias) return explicitAlias;
  if (/迪士尼/.test(original)) return '迪士尼';
  const datePattern = /(20\d{2})\s*[年/-]\s*\d{1,2}\s*[月/-]\s*\d{1,2}\s*(?:日|号)?|\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)?|(?<!\d)\d{1,2}\s*[/-]\s*\d{1,2}(?!\d)/g;
  const dateRangePattern = /(?:(?:20\d{2}\s*年\s*)?\d{1,2}\s*月\s*)?\d{1,2}\s*(?:日|号)?\s*(?:到|至|—|–|~|～|-|—)\s*(?:(?:20\d{2}\s*年\s*)?\d{1,2}\s*月\s*)?\d{1,2}\s*(?:日|号)?/g;
  const text = original.replace(dateRangePattern, ' ')
    .replace(/(?:入住|日期|时间|住店时间)\s*(?:是|为|定在|安排在)?\s*\d{1,2}\s*(?:日|号)?/g, ' ')
    .replace(datePattern, ' ')
    .replace(/(?<!\d)\d{1,2}\s*(?:日|号)(?=\s*(?:住|入住|退房|离店|走|回|离开|结束|的|了|，|,|。|$))/g, ' ')
    // A range often omits the repeated month: “12月22日到24日住两晚”.
    // Remove the trailing day too, so it cannot be mistaken for a POI.
    .replace(/(?:到|至|—|–|~|～)\s*\d{1,2}\s*(?:日|号)?(?=\s*(?:住|入住|退房|离店|走|回|离开|结束|的|了|，|,|。|$))/gu, ' ')
    .replace(/(?<!\d)\d{1,2}\s*(?:日|号)(?=\s*(?:住\s*\d|住|入住|退房|离店|走|离开|结束|的房|的酒店|住宿|，|,|$))/gu, ' ')
    .replace(/(?:去|到|至)\s*\d{4}\s*(?=(?:退房|离店|结束|离开))/g, ' ')
    .replace(/入住|退房|离店|离开/g, ' ');
  const clean = (value) => value
    .split(/(?:少换乘|尽量|不换乘|少走路|少花时间|更快|比较近|较近|近一点|近一些|近点|更近|附近|方便|便利|省心|就行|就好|就可以|游玩|参观|逛|玩|附近住宿|住宿|酒店|路线|怎么去|预算|每晚|不超过|以内)/u)[0]
    .replace(/[的，,。！？!?；;：:\s]+$/u, '').trim();
  const nearPlace = text.match(/(?:想住在|住在|订|找|住|靠近|离|去|到|前往|优先考虑)\s*([\p{Script=Han}A-Za-z0-9·\s]{2,32}?)(?:附近|周边|一带|近一点|近一些|近点)/u);
  const proximity = text.match(/(?:离|靠近|邻近)\s*([\p{Script=Han}A-Za-z0-9·\s]{2,32})/u);
  const directed = text.match(/(?:目的地(?:是|为)|前往|想去|去|到)\s*([\p{Script=Han}A-Za-z0-9·\s]{2,32})/u);
  for (const candidate of [nearPlace?.[1], proximity?.[1], directed?.[1]]) {
    const target = candidate ? clean(candidate) : '';
    if (target.length >= 2 && /[\p{Script=Han}A-Za-z]/u.test(target) && !/^\d+$/u.test(target)) return target;
  }
  return null;
}

function normalizeDestinationName(value, city) {
  let normalized = String(value || '').toLocaleLowerCase().replace(/[\s·•，,。！？!?；;：:、（）()]/g, '');
  for (const alias of city?.aliases || []) {
    if (alias && alias.length > 1) normalized = normalized.replaceAll(alias.toLocaleLowerCase(), '');
  }
  return normalized;
}

function resolveSelectedDestination(requestedName, destinations, city) {
  if (!requestedName) return { destination: null, ambiguous: [] };
  const direct = destinations.filter((point) => point.name.includes(requestedName) || requestedName.includes(point.name));
  if (direct.length === 1) return { destination: direct[0], ambiguous: [] };
  if (direct.length > 1) return { destination: null, ambiguous: direct };
  const normalizedTarget = normalizeDestinationName(requestedName, city);
  if (normalizedTarget.length < 2) return { destination: null, ambiguous: [] };
  const normalizedMatches = destinations.filter((point) => {
    const normalizedName = normalizeDestinationName(point.name, city);
    const normalizedAliases = (DESTINATION_ALIASES[point.name] || [])
      .map((alias) => normalizeDestinationName(alias, city));
    return normalizedName === normalizedTarget || normalizedAliases.includes(normalizedTarget);
  });
  return normalizedMatches.length === 1
    ? { destination: normalizedMatches[0], ambiguous: [] }
    : { destination: null, ambiguous: normalizedMatches };
}

function makePreferenceParser(storyteller, request = fetch, timeoutMs = 8000) {
  return async (message, destinations, previousConstraints) => {
    if (!storyteller?.apiKey || !storyteller?.baseUrl || !storyteller?.model) {
      return { ...fallbackParse(message, destinations), parser: 'fallback' };
    }
    try {
      const base = new URL(storyteller.baseUrl);
      if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
        throw new Error('invalid model endpoint');
      }
      base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`;
      const response = await request(base, {
        method: 'POST',
        headers: { Authorization: `Bearer ${storyteller.apiKey}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: storyteller.model,
          stream: false,
          enable_thinking: false,
          max_tokens: 300,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: [
                '你只负责从用户的话中提取住宿偏好，不查询路线或酒店，不估算任何价格。',
                '严格返回 JSON：{"hardConstraints":{"maxPrice":number|null,"budgetPeriod":"per_night|total|null","budgetScope":"per_room|group_total|null","hotelTier":3|4|5|null,"priorityDestinationName":string|null,"maxMinutesToPriorityDestination":number|null,"maxTransfers":number|null},"preferences":{"priority":"balanced|price|commute","preferFewerTransfers":boolean,"partySize":number|null,"budgetConfirmed":boolean},"stayDates":{"mentioned":boolean,"checkIn":"YYYY-MM-DD"|null,"checkOut":"YYYY-MM-DD"|null,"nights":number|null}}。',
                LODGING_SKILL_PROMPT
              ].join('\n')
            },
            { role: 'user', content: JSON.stringify({ mode: 'extract', message, currentDate: todayInShanghai(), destinations: destinations.map(({ name }) => name), previousConstraints }) }
          ]
        })
      });
      if (!response.ok) throw new Error('preference extraction failed');
      const data = await response.json();
      const parsed = JSON.parse(data?.choices?.[0]?.message?.content || '{}');
      return { ...parsed, parser: 'model' };
    } catch {
      return { ...fallbackParse(message, destinations), parser: 'fallback' };
    }
  };
}

function makeAssistantReplyGenerator(storyteller, request = fetch, timeoutMs = 8000) {
  return async (scenario, verifiedFacts) => {
    if (!storyteller?.apiKey || !storyteller?.baseUrl || !storyteller?.model) return null;
    try {
      const base = new URL(storyteller.baseUrl);
      if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) return null;
      base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`;
      const response = await request(base, {
        method: 'POST',
        headers: { Authorization: `Bearer ${storyteller.apiKey}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          model: storyteller.model,
          stream: false,
          enable_thinking: false,
          max_tokens: 180,
          temperature: 0.35,
          messages: [
            {
              role: 'system',
              content: [
                '你负责把后端提供的住宿决策事实改写成自然、简短、友好的中文回复。',
                '事实对象是唯一可信来源。不得补充、推算或改写其中没有提供的价格、日期、人数、路线、档次、可订状态或结论。',
                '澄清时只围绕 facts.missingFields、facts.clarificationPrompts 或明确冲突提问；已知信息只简短带过，不重复盘问。发现日期、晚数或预算口径冲突时，明确指出冲突并请用户选择。',
                '推荐时用一到两句话说明优先站点和已核验的路线/报价事实；报价只是样本参考时要保留“样本/参考”口径。若 facts.recommendation.satisfiesHardConstraints 为 false，必须说明这是备选且未满足的条件，不得说完全符合。',
                '不用固定开场套话，不描述模型、工具或内部流程，不输出 JSON、Markdown、列表或引号。只返回最终要发给用户的一段话。',
                LODGING_SKILL_PROMPT
              ].join('\n')
            },
            { role: 'user', content: JSON.stringify({ mode: 'reply', scenario, facts: verifiedFacts }) }
          ]
        })
      });
      if (!response.ok) return null;
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') return null;
      const answer = content.trim().replace(/^["“”']+|["“”']+$/g, '');
      return answer && answer.length <= 600 ? answer : null;
    } catch {
      return null;
    }
  };
}

function routeTransferCount(route) {
  return Array.isArray(route?.legs) && route.legs.length ? Math.max(0, route.legs.length - 1) : null;
}

function rankEvaluations(items, priority, preferFewerTransfers, hasBudget) {
  const byField = (field, direction = 1) => {
    const present = items.filter((item) => Number.isFinite(item[field])).sort((a, b) => direction * (a[field] - b[field]));
    return new Map(present.map((item, index) => [item.stationId, index]));
  };
  const commuteRanks = byField('priorityMinutes');
  const transferRanks = byField('priorityTransfers');
  const priceRanks = byField('budgetComparisonPrice');
  const networkRanks = byField('networkScore');
  for (const item of items) {
    const fields = priority === 'price' ? [priceRanks, preferFewerTransfers ? transferRanks : networkRanks,
      preferFewerTransfers ? networkRanks : commuteRanks, preferFewerTransfers ? commuteRanks : transferRanks]
      : priority === 'commute' ? [commuteRanks, transferRanks, networkRanks, priceRanks]
        : preferFewerTransfers ? [transferRanks, networkRanks, commuteRanks, priceRanks]
          : [networkRanks, commuteRanks, transferRanks, priceRanks];
    item.preferenceScore = fields.reduce((sum, field) => sum + (field.get(item.stationId) ?? items.length + 1), 0);
  }
  return items.sort((a, b) => {
    if (hasBudget && a.budgetMatch !== b.budgetMatch) {
      const order = { true: 0, null: 1, false: 2 };
      return order[String(a.budgetMatch)] - order[String(b.budgetMatch)];
    }
    if (priority === 'price') {
      if (Number.isFinite(a.budgetComparisonPrice) !== Number.isFinite(b.budgetComparisonPrice)) return Number.isFinite(a.budgetComparisonPrice) ? -1 : 1;
      if (Number.isFinite(a.budgetComparisonPrice) && a.budgetComparisonPrice !== b.budgetComparisonPrice) {
        return a.budgetComparisonPrice - b.budgetComparisonPrice;
      }
      if (preferFewerTransfers && Number.isFinite(a.priorityTransfers) && Number.isFinite(b.priorityTransfers) &&
        a.priorityTransfers !== b.priorityTransfers) return a.priorityTransfers - b.priorityTransfers;
      return a.preferenceScore - b.preferenceScore || a.networkScore - b.networkScore;
    }
    if (hasBudget && a.budgetMatch === true && b.budgetMatch === true &&
      Number.isFinite(a.budgetComparisonPrice) && Number.isFinite(b.budgetComparisonPrice) &&
      a.budgetComparisonPrice !== b.budgetComparisonPrice) {
      return b.budgetComparisonPrice - a.budgetComparisonPrice;
    }
    return a.preferenceScore - b.preferenceScore || a.networkScore - b.networkScore;
  });
}

function createLodgingAgent({ storyteller, transit, getQuotes, request = fetch, modelTimeoutMs = 8000 } = {}) {
  const parsePreferences = makePreferenceParser(storyteller, request, modelTimeoutMs);
  const generateAssistantReply = makeAssistantReplyGenerator(storyteller, request, modelTimeoutMs);

  return async function runLodgingAgent(input) {
    const { conversationId = '', message, context, agentState } = input || {};
    if (typeof message !== 'string' || !message.trim() || message.length > 1200) {
      return { status: 'error', assistantMessage: '把你的出行想法告诉我吧，我来帮你看看住哪一站更方便。' };
    }
    const cityId = context?.cityId;
    if (!Object.hasOwn(CITY_INFO, cityId)) return { status: 'error', assistantMessage: '先选一个城市，我们再一起看看住哪儿合适。' };
    const city = CITY_INFO[cityId];
    const cityPath = path.join(__dirname, city.dataUrl.slice(1));
    const data = JSON.parse(readFileSync(cityPath, 'utf8'));
    if (!Array.isArray(context?.destinations) || !context.destinations.length || context.destinations.length > MAX_DESTINATIONS) {
      return { status: 'need_destinations', assistantMessage: '先把想去的地方加进来，我才能帮你比较住哪一站坐地铁更方便。' };
    }
    const destinations = [];
    const invalidDestinations = [];
    const regionPrefix = city.region.slice(0, 4);
    const isCityAdcode = (value) => typeof value === 'string' && /^\d{6}$/.test(value) && value.startsWith(regionPrefix);
    const coordsMatch = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === 2 && right.length === 2 &&
      Math.abs(left[0] - right[0]) <= 0.00003 && Math.abs(left[1] - right[1]) <= 0.00003;
    for (const point of context.destinations) {
      const name = typeof point?.name === 'string' ? point.name.trim().slice(0, 100) : '';
      const coords = point?.coords;
      if (!name || !Array.isArray(coords) || coords.length !== 2 || !coords.every(Number.isFinite) ||
        Math.abs(coords[0]) > 180 || Math.abs(coords[1]) > 90) {
        invalidDestinations.push(name || '未命名地点');
        continue;
      }
      const stationId = typeof point.stationId === 'string' && Object.hasOwn(data.stations, point.stationId)
        ? point.stationId : null;
      if (!stationId) {
        invalidDestinations.push(name);
        continue;
      }
      const id = String(point.id || stationId).slice(0, 100);
      const station = data.stations[stationId];
      const isMetroStation = id === `station:${stationId}` && coordsMatch(coords, station.coords);
      const isBuiltinPlace = (data.places || []).some((place) => place.name === name && place.stationId === stationId && coordsMatch(coords, place.coords));
      const isVerifiedPoi = isCityAdcode(point.adcode);
      if (!isMetroStation && !isBuiltinPlace && !isVerifiedPoi) {
        invalidDestinations.push(name);
        continue;
      }
      destinations.push({ id, name, coords, stationId, adcode: isCityAdcode(point.adcode) ? point.adcode : null });
    }
    if (invalidDestinations.length) {
      return {
        status: 'need_destinations',
        assistantMessage: `我暂时没法确认${invalidDestinations.slice(0, 3).join('、')}是在${city.name}的地点。你可以重新搜一下并添加，我再接着帮你比较。`,
        invalidDestinations: invalidDestinations.slice(0, 10)
      };
    }
    if (!destinations.length) return { status: 'need_destinations', assistantMessage: `先选好${city.name}想去的地方，我再帮你看看住哪一站更顺。` };

    const messageText = message.trim();
    const extracted = sanitizePreferences(await parsePreferences(messageText, destinations, agentState || {}));
    const deterministic = fallbackParse(messageText, destinations, agentState);
    if (/最便宜|最低价|价格从低到高|尽量省钱|越便宜越好/.test(messageText)) extracted.preferences.priority = 'price';
    else if (/预算优先|预算范围内/.test(messageText)) extracted.preferences.priority = 'balanced';
    else if (/通勤优先|交通优先|优先省时|更快到|少花时间/.test(messageText)) extracted.preferences.priority = 'commute';
    else if (agentState?.preferences?.priority) extracted.preferences.priority = agentState.preferences.priority;
    if (FEWER_TRANSFER_PREFERENCE_PATTERN.test(messageText)) {
      extracted.preferences.preferFewerTransfers = true;
      if (deterministic.hardConstraints.maxTransfers == null) extracted.hardConstraints.maxTransfers = null;
    } else if (typeof agentState?.preferences?.preferFewerTransfers === 'boolean') {
      extracted.preferences.preferFewerTransfers = agentState.preferences.preferFewerTransfers;
    }
    if (deterministic.hardConstraints.maxTransfers != null) {
      extracted.hardConstraints.maxTransfers = deterministic.hardConstraints.maxTransfers;
    }
    if (deterministic.preferences.partySize != null) extracted.preferences.partySize = deterministic.preferences.partySize;
    else if (agentState?.preferences?.partySize == null) extracted.preferences.partySize = null;
    if (deterministic.preferences.budgetConfirmed) extracted.preferences.budgetConfirmed = true;
    else if (extracted.hardConstraints.maxPrice == null && agentState?.preferences?.budgetConfirmed !== true) {
      extracted.preferences.budgetConfirmed = false;
    }
    if (deterministic.preferences.budgetConfirmed) extracted.preferences.budgetConfirmed = true;
    if (deterministic.hardConstraints.maxPrice != null) extracted.hardConstraints.maxPrice = deterministic.hardConstraints.maxPrice;
    if (deterministic.hardConstraints.budgetPeriod != null) extracted.hardConstraints.budgetPeriod = deterministic.hardConstraints.budgetPeriod;
    else if (agentState?.hardConstraints?.budgetPeriod == null) extracted.hardConstraints.budgetPeriod = null;
    if (deterministic.hardConstraints.budgetScope != null) extracted.hardConstraints.budgetScope = deterministic.hardConstraints.budgetScope;
    else if (agentState?.hardConstraints?.budgetScope == null) extracted.hardConstraints.budgetScope = null;
    if (deterministic.hardConstraints.hotelTier != null) extracted.hardConstraints.hotelTier = deterministic.hardConstraints.hotelTier;
    else if (agentState?.hardConstraints?.hotelTier == null) extracted.hardConstraints.hotelTier = null;
    const explicitDates = parseMessageDates(message.trim());
    const explicitCheckoutOnly = Boolean(explicitDates.checkOut && !explicitDates.checkIn);
    const rawPreferences = explicitDates.mentioned && (explicitDates.checkIn || explicitDates.checkOut)
      ? { ...extracted, stayDates: {
        mentioned: true,
        checkIn: explicitCheckoutOnly ? null : explicitDates.checkIn || extracted.stayDates.checkIn,
        checkOut: explicitDates.checkOut || extracted.stayDates.checkOut,
        nights: explicitDates.nights || extracted.stayDates.nights
      } }
      : extracted;
    const constraints = mergeConstraints(agentState, rawPreferences);
    if (/预算不限|不设预算|没有预算上限|无上限|不限制预算/.test(messageText)) {
      constraints.hardConstraints.maxPrice = null;
      constraints.hardConstraints.budgetPeriod = null;
      constraints.hardConstraints.budgetScope = null;
      constraints.preferences.budgetConfirmed = true;
    }
    if (/不限档次|档次不限|不限制档次|所有档次/.test(messageText)) constraints.hardConstraints.hotelTier = null;
    const hard = constraints.hardConstraints;
    const useSelectedDestinations = /按(?:照)?(?:当前|已选)(?:的)?目的地|就用(?:当前|已选)(?:的)?地点|继续按当前行程推荐/.test(messageText);
    const explicitTargetName = extractExplicitDestination(messageText);
    const pendingTarget = agentState?.pendingDestination?.cityId === cityId &&
      typeof agentState.pendingDestination.name === 'string' ? agentState.pendingDestination.name : null;
    const modelTargetName = typeof hard.priorityDestinationName === 'string' ? hard.priorityDestinationName.trim() : '';
    const modelTargetIsDateOrNumber = /^\d{1,4}$/.test(modelTargetName) ||
      /^(?:20\d{2}\s*[年/-]\s*)?\d{1,2}\s*月\s*\d{1,2}\s*(?:日|号)?$/.test(modelTargetName) ||
      /^\d{1,2}\s*(?:日|号)$/.test(modelTargetName) ||
      /^\d{1,2}\s*[/-]\s*\d{1,2}$/.test(modelTargetName);
    const safePendingTarget = pendingTarget && !/^\d{1,4}\s*(?:日|号)?$/.test(pendingTarget) ? pendingTarget : null;
    const requestedTargetName = useSelectedDestinations ? null
      : explicitTargetName || (!modelTargetIsDateOrNumber ? modelTargetName : null) || safePendingTarget;
    const targetResolution = resolveSelectedDestination(requestedTargetName, destinations, city);
    const requestedTarget = targetResolution.destination;
    const targetAmbiguous = targetResolution.ambiguous.length > 1;
    const targetMissingFromSelection = Boolean(requestedTargetName && !requestedTarget && !targetAmbiguous);
    if (useSelectedDestinations) hard.priorityDestinationName = null;
    else if (requestedTarget) hard.priorityDestinationName = requestedTarget.name;
    const priorChatDates = agentState?.stayDates?.mentioned ? agentState.stayDates : null;
    const currentExplicitNights = explicitDates.nights || null;
    const confirmsDateRange = Boolean(agentState?.pendingDateConflict) &&
      /(?:按|以|就按).{0,4}(?:日期|这两个日期)|日期为准|照日期|就住两晚|就两晚/.test(messageText);
    const priorExplicitNights = !confirmsDateRange && priorChatDates?.explicitNights === true ? priorChatDates.nights : null;
    const statedNights = currentExplicitNights || priorExplicitNights || null;
    const rememberedChatDates = rawPreferences.stayDates.mentioned
      ? {
        mentioned: true,
        checkIn: rawPreferences.stayDates.checkIn || priorChatDates?.checkIn || null,
        checkOut: rawPreferences.stayDates.checkOut || priorChatDates?.checkOut || null,
        nights: statedNights
      }
      : priorChatDates || null;
    const controlDates = {
      checkIn: context?.stay?.checkIn || null,
      checkOut: context?.stay?.checkOut || null
    };
    const chatDateMentioned = Boolean(rememberedChatDates?.mentioned);
    const resolvedStay = chatDateMentioned
      ? {
        checkIn: rememberedChatDates.checkIn || controlDates.checkIn,
        checkOut: rememberedChatDates.checkOut || null,
        nights: statedNights,
        source: 'message'
      }
      : { ...controlDates, nights: statedNights, source: 'controls' };
    if (resolvedStay.nights && resolvedStay.checkIn && !resolvedStay.checkOut) {
      resolvedStay.checkOut = addNights(resolvedStay.checkIn, resolvedStay.nights);
    }
    const dateRangeNights = validDate(resolvedStay.checkIn) && validDate(resolvedStay.checkOut) &&
      resolvedStay.checkOut > resolvedStay.checkIn
      ? Math.round((Date.parse(resolvedStay.checkOut) - Date.parse(resolvedStay.checkIn)) / 86400000)
      : null;
    const nightsConflict = statedNights != null && dateRangeNights != null && statedNights !== dateRangeNights;
    if (dateRangeNights != null && !nightsConflict) resolvedStay.nights = dateRangeNights;
    const nextAgentState = {
      ...constraints,
      ...(chatDateMentioned ? { stayDates: {
        mentioned: true,
        checkIn: resolvedStay.checkIn,
        checkOut: resolvedStay.checkOut,
        nights: statedNights ?? dateRangeNights,
        explicitNights: statedNights != null
      } } : {})
    };
    if (!nightsConflict) delete nextAgentState.pendingDateConflict;
    if (targetMissingFromSelection) {
      const pendingState = {
        ...nextAgentState,
        pendingDestination: { name: requestedTargetName, cityId }
      };
      const fallbackMessage = `我明白你想去“${requestedTargetName}”，不过它不在当前已选地点里。你可以把它加进来、切换城市；也可以回我“按当前目的地继续”，我就按已选地点帮你比较。`;
      const assistantMessage = await generateAssistantReply('destination_not_selected', {
        cityName: city.name,
        requestedDestination: requestedTargetName,
        selectedDestinations: destinations.map(({ name }) => name)
      }) || fallbackMessage;
      return {
        status: 'need_destinations',
        assistantMessage,
        agentState: pendingState,
        missingDestination: requestedTargetName
      };
    }
    if (targetAmbiguous) {
      const ambiguousNames = targetResolution.ambiguous.map((point) => point.name);
      const fallbackMessage = `“${requestedTargetName}”对应了几个已选地点：${ambiguousNames.join('、')}。你想去哪个？告诉我完整名称就好。`;
      const assistantMessage = await generateAssistantReply('destination_ambiguous', {
        requestedDestination: requestedTargetName,
        matches: ambiguousNames
      }) || fallbackMessage;
      return {
        status: 'need_destinations',
        assistantMessage,
        agentState: { ...nextAgentState, pendingDestination: { name: requestedTargetName, cityId } },
        ambiguousDestinations: ambiguousNames
      };
    }
    delete nextAgentState.pendingDestination;
    const stay = { ...(context.stay || {}), ...resolvedStay };
    const today = todayInShanghai();
    if (nightsConflict) {
      const conflictFacts = {
        partySize: constraints.preferences.partySize,
        statedNights,
        dateRangeNights,
        checkIn: resolvedStay.checkIn,
        checkOut: resolvedStay.checkOut
      };
      const fallbackMessage = '入住晚数和日期对不上，请确认以哪项为准。';
      const assistantMessage = await generateAssistantReply('date_nights_conflict', conflictFacts) || fallbackMessage;
      return {
        status: 'need_details',
        assistantMessage,
        agentState: { ...nextAgentState, pendingDateConflict: conflictFacts },
        missingFields: ['确认入住晚数与入住/退房日期'],
        dateConflict: conflictFacts
      };
    }
    const hasDates = validDate(stay.checkIn) && validDate(stay.checkOut) && stay.checkOut > stay.checkIn && stay.checkIn >= today;
    const missingFields = [];
    if (constraints.preferences.partySize == null) missingFields.push('同行人数');
    if (!hasDates) missingFields.push('入住日期和退房日期（或入住日期加住几晚）');
    if (!constraints.preferences.budgetConfirmed) missingFields.push('预算范围（每间房每晚或本次总价；也可以说不限）');
    if (hard.maxPrice != null && !['per_night', 'total'].includes(hard.budgetPeriod)) missingFields.push('预算按每晚还是整个住宿期间计算');
    if (hard.maxPrice != null && !['per_room', 'group_total'].includes(hard.budgetScope)) {
      missingFields.push('预算是每间房的额度，还是所有同行人的总额度');
    }
    if (missingFields.length) {
      const assistantMessage = await generateAssistantReply('need_details', {
        known: {
          partySize: constraints.preferences.partySize,
          checkIn: stay.checkIn,
          checkOut: stay.checkOut,
          nights: stay.nights,
          maxPrice: hard.maxPrice,
          budgetScope: hard.budgetScope,
          budgetPeriod: hard.budgetPeriod
        },
        missingFields
      }) || `我还需要确认：${missingFields.join('；')}。`;
      return {
        status: 'need_details',
        assistantMessage,
        agentState: nextAgentState,
        missingFields
      };
    }
    const tier = hard.hotelTier;
    const roomsAssumed = Math.ceil(constraints.preferences.partySize / 2);

    const network = buildNetwork(data.stations, data.lines);
    const candidates = network.rankStations(destinations, MAX_AGENT_CANDIDATES);
    if (!candidates.length) {
      const assistantMessage = await generateAssistantReply('no_candidate_stations', {
        cityName: city.name,
        destinations: destinations.map(({ name }) => name)
      }) || '按你选的这些地方，我暂时没找到合适的地铁站组合。可以试着调整目的地，我再帮你看看。';
      return { status: 'no_candidates', assistantMessage };
    }

    const targetName = hard.priorityDestinationName;
    const target = destinations.find((point) => targetName && point.name.includes(targetName)) || destinations[0];
    const nights = hasDates ? Math.max(1, Math.round((Date.parse(stay.checkOut) - Date.parse(stay.checkIn)) / 86400000)) : null;
    const targetMinutesLimit = hard.maxMinutesToPriorityDestination;
    const perRoomNightBudget = hard.maxPrice == null ? null
      : hard.maxPrice / (hard.budgetScope === 'group_total' ? roomsAssumed : 1) /
        (hard.budgetPeriod === 'total' ? nights : 1);
    const routeReady = typeof transit === 'function';
    const quoteReady = typeof getQuotes === 'function' && hasDates;
    const needsExpandedSearch = hard.maxPrice != null || constraints.preferences.priority === 'price';
    const maximum = needsExpandedSearch ? candidates.length : Math.min(MAX_COMPARE_STATIONS, candidates.length);
    const evaluated = [];
    const warnings = [];

    for (let start = 0; start < maximum; start += MAX_COMPARE_STATIONS) {
      const batch = candidates.slice(start, Math.min(start + MAX_COMPARE_STATIONS, maximum));
      const results = await Promise.all(batch.map(async (candidate) => {
        const station = data.stations[candidate.stationId];
        const stationSearchName = station.name.endsWith('站') ? station.name : `${station.name}地铁站`;
        const queryRoute = routeReady
          ? transit(CITY_CODES[cityId], station.coords, target.coords, station.name).catch(() => null)
          : Promise.resolve(null);
        const queryQuote = quoteReady
          ? getQuotes({ city: city.name, stationId: candidate.stationId, stationName: stationSearchName, coords: station.coords,
            checkIn: stay.checkIn, checkOut: stay.checkOut, tier, maxPrice: perRoomNightBudget }).catch(() => null)
          : Promise.resolve(null);
        const [route, quote] = await Promise.all([queryRoute, queryQuote]);
        const samplePrices = Array.isArray(quote?.samplePrices) ? quote.samplePrices.filter((price) => Number.isFinite(price) && price > 0) : [];
        const comparablePrices = samplePrices;
        const quoteMeanPerNight = quote?.mean ?? null;
        const budgetComparisonPrice = quoteMeanPerNight;
        const budgetMatchCount = perRoomNightBudget == null ? null : comparablePrices.filter((price) => price <= perRoomNightBudget).length;
        const allTrips = candidate.routeList || [];
        return {
          rank: start + batch.indexOf(candidate) + 1,
          lineId: candidate.line.id,
          stationId: candidate.stationId,
          stationName: station.name,
          networkScore: candidate.total,
          networkTransfers: allTrips.reduce((sum, item) => sum + item.transfers, 0),
          meanPerNight: quoteMeanPerNight,
          budgetComparisonPrice,
          priorityDestination: target.name,
          priorityMinutes: Number.isFinite(route?.minutes) ? route.minutes : null,
          priorityTransfers: routeTransferCount(route),
          routeLegs: Array.isArray(route?.legs) ? route.legs : [],
          quote: quote ? {
          status: quote.sampleCount > 0 ? 'available'
            : quote.reason === 'no-budget-match' ? 'no_budget_match'
              : quote.reason === 'no-nearby-hotels' ? 'no_nearby_hotels'
                : quote.reason === 'no-tier-hotels' ? 'no_tier_match' : 'no_exact_price',
          reason: quote.reason || null,
            sampleCount: quote.sampleCount || 0,
            mean: quote.mean ?? null,
            meanPerNight: quoteMeanPerNight,
            samplePrices,
            budgetMatchCount,
            budgetPeriod: hard.budgetPeriod,
            budgetScope: hard.budgetScope,
            tierLabel: tier ? ({ 3: '舒适型', 4: '高档型', 5: '豪华型' }[tier]) : '不限档次'
          } : { status: quoteReady ? 'unavailable' : hasDates ? 'provider_unavailable' : 'need_dates', sampleCount: 0 },
          // The card presents the sample mean as its price reference, so the budget gate
          // must use that same figure instead of treating one cheap sample as sufficient.
          budgetMatch: perRoomNightBudget == null ? null
            : Number.isFinite(quoteMeanPerNight) && quoteMeanPerNight <= perRoomNightBudget,
          budgetMatchCount,
          budgetMatchRate: budgetMatchCount != null && samplePrices.length ? budgetMatchCount / samplePrices.length : null,
          meetsCommuteLimit: Number.isFinite(targetMinutesLimit) && Number.isFinite(route?.minutes)
            ? route.minutes <= targetMinutesLimit : null,
          warnings: [
            ...(!route && routeReady ? ['高德暂未返回该站到优先目的地的可用路线'] : []),
            ...(!quote && quoteReady ? ['飞猪暂未返回有效报价'] : []),
            ...(quote?.sampleCount === 0 ? ['周边没有可用于比较的精确报价'] : [])
          ]
        };
      }));
      evaluated.push(...results);
      if (!needsExpandedSearch) break;
    }

    if (!routeReady) warnings.push('高德路线服务未配置，交通排序使用本地地铁网络数据。');
    else if (!evaluated.some((item) => Number.isFinite(item.priorityMinutes))) warnings.push('高德未返回可用路线，通勤信息未核验。');
    if (hard.maxPrice != null && !quoteReady) warnings.push('未能连接飞猪报价服务，预算条件无法核验。');
    else if (quoteReady && !evaluated.some((item) => ['available', 'no_budget_match'].includes(item.quote.status))) warnings.push('飞猪没有返回可用的精确报价样本，价格条件未核验。');
    const ordered = rankEvaluations(evaluated, constraints.preferences.priority, constraints.preferences.preferFewerTransfers, hard.maxPrice != null);
    const commuteFeasible = (item) => hard.maxMinutesToPriorityDestination == null || item.meetsCommuteLimit === true;
    const transfersFeasible = (item) => hard.maxTransfers == null || item.priorityTransfers != null && item.priorityTransfers <= hard.maxTransfers;
    const budgetFeasible = (item) => hard.maxPrice == null || item.budgetMatch === true;
    let recommendations = ordered.filter((item) => budgetFeasible(item) && commuteFeasible(item) && transfersFeasible(item)).slice(0, 3);
    for (const candidate of ordered) {
      if (recommendations.length >= 3) break;
      if (!recommendations.some((item) => item.stationId === candidate.stationId)) recommendations.push(candidate);
    }
    const unmet = [];
    const hasVerifiedQuote = ordered.some((item) => ['available', 'no_budget_match'].includes(item.quote.status));
    if (hard.maxPrice != null && (!quoteReady || !hasVerifiedQuote)) unmet.push('budget_unverified');
    else if (hard.maxPrice != null && !ordered.some((item) => item.budgetMatch === true)) unmet.push('budget');
    const hasVerifiedRoute = ordered.some((item) => Number.isFinite(item.priorityMinutes));
    if (hard.maxMinutesToPriorityDestination != null && !ordered.some((item) => item.meetsCommuteLimit === true)) {
      unmet.push(hasVerifiedRoute ? 'commute' : 'commute_unverified');
    }
    if (hard.maxTransfers != null && !ordered.some((item) => item.priorityTransfers != null && item.priorityTransfers <= hard.maxTransfers)) {
      unmet.push(hasVerifiedRoute ? 'transfers' : 'transfers_unverified');
    }
    if (!recommendations.length) recommendations = ordered.slice(0, 3);

    recommendations = recommendations.map((item, index) => {
      const constraintMatch = budgetFeasible(item) && commuteFeasible(item) && transfersFeasible(item);
      return { ...item, rank: index + 1, constraintMatch };
    });

    const first = recommendations[0];
    const firstHasRoute = Number.isFinite(first?.priorityMinutes);
    const quoteStatusLabel = {
      available: '有可核验报价样本',
      no_budget_match: '附近可核验报价样本均不符合预算',
      no_nearby_hotels: '站点附近没有查到酒店样本',
      no_tier_match: '附近没有符合指定档次的酒店',
      no_exact_price: '酒店报价没有可核验的精确价格',
      unavailable: '飞猪报价查询暂不可用'
    };
    const unmetLabels = {
      budget: '没有找到预算内的报价样本',
      budget_unverified: '报价不足以核验预算是否满足',
      commute: '没有查到满足通勤时间上限的路线',
      commute_unverified: '通勤时间暂时无法核验',
      transfers: '没有查到满足换乘次数上限的路线',
      transfers_unverified: '换乘次数暂时无法核验'
    };
    const assistantMessage = await generateAssistantReply('recommendation', {
      partySize: constraints.preferences.partySize,
      stay: { checkIn: stay.checkIn, checkOut: stay.checkOut, nights: stay.nights },
      budget: {
        amount: hard.maxPrice,
        scope: hard.budgetScope === 'per_room' ? '每间房' : hard.budgetScope === 'group_total' ? '全体同行人' : null,
        period: hard.budgetPeriod === 'per_night' ? '每晚' : hard.budgetPeriod === 'total' ? '整个住宿期间' : null,
        estimatedPerRoomPerNight: perRoomNightBudget
      },
      preference: {
        priority: constraints.preferences.priority === 'price' ? '优先价格' : constraints.preferences.priority === 'commute' ? '优先通勤' : '综合比较',
        preferFewerTransfers: constraints.preferences.preferFewerTransfers
      },
      recommendation: first ? {
        stationName: first.stationName,
        lineId: first.lineId,
        satisfiesHardConstraints: first.constraintMatch,
        isBackup: first.constraintMatch === false
      } : null,
      route: firstHasRoute ? {
        destination: target.name,
        minutes: first.priorityMinutes,
        transfers: first.priorityTransfers
      } : null,
      quote: first?.quote ? {
        status: quoteStatusLabel[first.quote.status] || '报价状态未知',
        meanPerNight: first.quote.meanPerNight,
        sampleCount: first.quote.sampleCount,
        tierLabel: first.quote.tierLabel
      } : null,
      unmetConstraints: unmet.map((item) => unmetLabels[item] || item),
      dataWarnings: warnings
    }) || (first
      ? '推荐结果已显示在下方卡片中，路线和报价请查看卡片信息。'
      : '这次暂时没有整理出可用推荐，请调整条件后再试。');

    return {
      status: unmet.length ? 'partial_data' : 'recommendations',
      conversationId: String(conversationId).slice(0, 120),
      assistantMessage,
      agentState: nextAgentState,
      recommendations,
      resolvedStay: { checkIn: stay.checkIn, checkOut: stay.checkOut, nights: stay.nights, source: resolvedStay.source },
      targetDestinationId: target.id,
      targetDestinationName: target.name,
      warnings,
      unmetConstraints: unmet,
      providerStatus: {
        amap: !routeReady ? 'unavailable' : evaluated.some((item) => Number.isFinite(item.priorityMinutes)) ? 'available' : 'no_route',
        fliggy: !hasDates ? 'needs_dates' : !getQuotes ? 'unavailable'
          : evaluated.some((item) => item.quote.status === 'available') ? 'available'
            : evaluated.some((item) => item.quote.status === 'no_budget_match') ? 'no_budget_match'
              : evaluated.some((item) => item.quote.status === 'unavailable') ? 'unavailable' : 'no_exact_prices'
      }
    };
  };
}

module.exports = { createLodgingAgent, makePreferenceParser, fallbackParse, mergeConstraints };
