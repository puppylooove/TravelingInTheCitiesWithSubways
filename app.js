const TRANSFER_WEIGHT = 4;
const MAX_COMPARE_STATIONS = 3;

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
  function distances(startNodes) {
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

  function distanceFrom([lon, lat]) {
    const longitudeScale = Math.cos(lat * Math.PI / 180);
    return ([x, y]) => ((x - lon) * longitudeScale) ** 2 + (y - lat) ** 2;
  }

  function nearest(coords, stationIds = Object.keys(stations)) {
    let closest;
    let smallest = Infinity;
    const distanceTo = distanceFrom(coords);
    for (const stationId of stationIds) {
      const distance = distanceTo(stations[stationId].coords);
      if (distance < smallest) {
        closest = stationId;
        smallest = distance;
      }
    }
    return closest;
  }

  function rank(points) {
    if (!points.length) return [];
    const costsByTarget = new Map();
    for (const { stationId } of points) {
      if (!costsByTarget.has(stationId)) costsByTarget.set(stationId, distances(served.get(stationId) || []));
    }
    const recommendations = [];
    for (const line of lines) {
      let best;
      for (const stationId of lineStations.get(line.id)) {
        const routeList = points.map((point) => costsByTarget.get(point.stationId).get(key(line.id, stationId)));
        if (routeList.some((route) => !route)) continue;
        const total = routeList.reduce((sum, route) => sum + score(route), 0);
        const longest = Math.max(...routeList.map(score));
        const direct = routeList.filter((route) => route.transfers === 0).length;
        if (!best || total < best.total || (total === best.total && longest < best.longest)) {
          best = { line, stationId, routeList, total, longest, direct };
        }
      }
      if (best) recommendations.push(best);
    }
    return recommendations.sort((a, b) => a.total - b.total || a.longest - b.longest || b.direct - a.direct);
  }

  function rankFrom(coords, destinations) {
    const distanceTo = distanceFrom(coords);
    const nearby = lines.map((line) => {
      const stationId = nearest(coords, lineStations.get(line.id));
      return { line, stationId, distance: distanceTo(stations[stationId].coords) };
    }).sort((a, b) => a.distance - b.distance).slice(0, 3);
    if (!destinations.length) return nearby;
    for (const candidate of nearby) {
      const fromStation = routes(candidate.line.id, candidate.stationId);
      candidate.total = destinations.reduce((sum, point) => {
        const route = fromStation.get(point.stationId);
        return sum + (route ? score(route) : Infinity);
      }, 0);
    }
    return nearby.sort((a, b) => a.total - b.total || a.distance - b.distance);
  }

  return { rank, rankFrom, routes, nearest };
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

if (typeof module !== 'undefined') module.exports = { buildNetwork, getCtripStay, routeSteps, formatRoute, formatShareMessage, comparisonMinutes, groupLineSections };
if (typeof document !== 'undefined') startApp();

function startApp() {
  const points = new Map();
  const $ = (id) => document.getElementById(id);
  const pages = ['city-page', 'places-page', 'results-page'].map($);
  const map = $('metro-map');
  const styles = getComputedStyle(map);
  const pointColors = Object.fromEntries(['origin', 'boarding', 'place', 'added', 'preview', 'preview-label'].map((role) =>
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
  const comparisonStations = new Set();
  const accessRequests = new Map();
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
  let unproject;
  let pointer;
  let placing = false;
  let previewPoint = null;
  let districtsVisible = false;
  let districts = [];
  let showAllLines = false;
  let searchTimer;
  let searchRequest;
  let recommendation = [];
  let activeLine = '';
  let activeLineLayout;
  let activeStationId = '';
  let routeRequest;
  let shareRequest;
  let shareStationId;
  let comparedDestination = '';
  let comparedRoutes = [];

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
    $('preview-key').hidden = true;
    districtsVisible = false;
    districts = [];
    updateDistrictToggle();
    setDistrictFeedback('');
    $('recommendation-scope').value = '';
    comparisonStations.clear();
    $('compare-destination').replaceChildren();
    $('compare-origin').value = '';
    $('compare-first-mode').value = 'walking';
    $('compare-last-mode').value = 'walking';
    invalidateComparison();
    syncComparison();
    recommendation = [];
    activeLine = '';
    activeLineLayout = undefined;
    activeStationId = '';
    Object.assign(view, { zoom: 1, x: 0, y: 0 });
    $('point-query').value = '';
    $('point-form').hidden = true;
    $('add-point').setAttribute('aria-expanded', 'false');
    setPlacing(false);
    $('places-title').textContent = `${city.name}想去哪里？`;
    $('results-title').textContent = `沿${city.name}地铁找住宿`;
    $('map-title').textContent = `${city.name}地铁全线网`;
    $('line-picker').replaceChildren(new Option('选择线路', ''), ...lines.map((line) => new Option(line.id, line.id)));
    renderPlaceChoices();
  }

  function showPage(index) {
    if (index !== 2) {
      stopPlaceSearch();
      hideStationTooltip();
      setPointPreview(null);
    }
    pages.forEach((page, i) => { page.hidden = index !== i; });
    document.querySelectorAll('.steps li').forEach((step, i) => {
      if (index === i) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
    if (index === 1) updatePlaces();
    if (index === 2) {
      updateResults();
      if (!$('point-form').hidden) queuePlaceSearch();
    }
    window.scrollTo(0, 0);
    pages[index].querySelector('h1').focus({ preventScroll: true });
  }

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
  document.querySelectorAll('[data-page]').forEach((node) => {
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
    $('selection-count').textContent = points.size ? `已选 ${points.size} 个地点` : '自己添加景点';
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

  $('line-picker').addEventListener('change', () => openLine($('line-picker').value));
  const recommendationScope = $('recommendation-scope');
  recommendationScope.addEventListener('change', () => {
    syncTripPointColors();
    syncComparison(recommendationScope.value);
    refreshRecommendations();
    drawMap(map);
  });

  function pointRole(id, point) {
    if (id === recommendationScope.value) return 'origin';
    return point.added ? 'added' : 'place';
  }

  function syncTripPointColors() {
    for (const chip of $('trip-points').querySelectorAll('[data-point-id]')) {
      const id = chip.dataset.pointId;
      chip.dataset.pointRole = pointRole(id, points.get(id));
    }
  }

  function resultText(route) {
    if (!route) return '暂无可用地铁路线';
    if (route.stops === 0) return '景点邻近本站';
    return `乘坐 ${route.stops} 站 · ${route.transfers ? `换乘 ${route.transfers} 次` : '直达'}`;
  }

  function updateResults() {
    const previousScope = recommendationScope.value;
    recommendationScope.replaceChildren(new Option('未选出发地点', ''), ...[...points].map(([id, point]) =>
      new Option(point.address ? `${point.name} · ${point.address}` : point.name, id)));
    recommendationScope.value = points.has(previousScope) ? previousScope : '';
    recommendationScope.disabled = !points.size;
    $('trip-points').replaceChildren();
    for (const [id, point] of points) {
      const chip = button(point.name, 'chip trip-chip', () => {
        points.delete(id);
        updateResults();
        $('add-point').focus();
      });
      chip.dataset.pointId = id;
      chip.setAttribute('aria-label', `移除${point.name}${point.address ? ` · ${point.address}` : ''}`);
      if (point.address) chip.title = point.address;
      $('trip-points').append(chip);
    }
    syncTripPointColors();
    if (!points.size) $('trip-points').append(element('span', '添加地点后即可查看推荐。'));
    refreshRecommendations();
    renderStations();
    syncComparison();
    drawMap(map);
  }

  function refreshRecommendations() {
    const originId = recommendationScope.value;
    const origin = points.get(originId);
    const destinations = [...points].filter(([id]) => id !== originId).map(([, point]) => point);
    recommendation = origin ? network.rankFrom(origin.coords, destinations) : network.rank(destinations).slice(0, 3);
    $('recommendation-title').textContent = origin ? `从${origin.name}出发` : '推荐线路';
    $('recommendation-note').textContent = origin
      ? destinations.length ? '列出附近线路各自最近的车站，按到其他地点的站数和换乘排序。' : '按出发地点到各线路最近车站的直线距离排序。'
      : '按乘坐站数和换乘次数估算，未计入步行和候车。';
    renderRecommendations();
  }

  function renderRecommendations() {
    $('recommendations').replaceChildren();
    if (!recommendation.length) return;
    const stationPrefix = recommendationScope.value ? '最近' : '候选';
    for (const { line, stationId } of recommendation) {
      const card = button(undefined, 'recommendation', () => openLine(line.id, stationId, true));
      card.style.setProperty('--line-color', line.color);
      card.setAttribute('aria-pressed', String(activeLine === line.id));
      card.append(element('strong', line.id), element('span', `${stationPrefix}：${stationLabel(stations[stationId].name)}`));
      $('recommendations').append(card);
    }
  }

  function openLine(id, stationId = '', reveal = false) {
    if (activeLine !== id) activeLineLayout = id ? groupLineSections(lineById.get(id)) : undefined;
    activeLine = id;
    activeStationId = stationId;
    $('line-picker').value = id;
    renderRecommendations();
    renderStations();
    drawMap(map);
    if (reveal && id) {
      const heading = $('station-panel').querySelector('h2');
      heading.focus({ preventScroll: true });
      $('station-panel').scrollIntoView({ block: 'nearest' });
    }
  }

  function renderStations() {
    const panel = $('station-panel');
    const line = lineById.get(activeLine);
    panel.hidden = !line;
    panel.replaceChildren();
    if (!line) return;
    const heading = element('h2', `${line.id}沿线站点`);
    heading.tabIndex = -1;
    panel.append(heading);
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
          activeStationId = stationId;
          for (const b of panel.querySelectorAll('[data-station]')) {
            b.setAttribute('aria-pressed', String(b.dataset.station === stationId));
          }
          renderStationDetail();
          drawMap(map);
          $('station-detail').querySelector('h3').focus({ preventScroll: true });
          $('station-detail').scrollIntoView({ block: 'nearest' });
        });
        tag.dataset.station = stationId;
        tag.setAttribute('aria-pressed', String(activeStationId === stationId));
        tags.append(tag);
      }
      group.append(tags);
      panel.append(group);
    }
    const detail = element('div', undefined, 'station-detail');
    detail.id = 'station-detail';
    panel.append(detail);
    renderStationDetail();
  }

  function renderStationDetail() {
    const detail = $('station-detail');
    detail.replaceChildren();
    detail.hidden = !activeStationId;
    if (!activeStationId) return;
    const stationName = stations[activeStationId].name;
    const stationLabel = stationName.endsWith('站') ? stationName : `${stationName}站`;
    const title = element('h3', `${stationLabel}附近住宿`);
    title.tabIndex = -1;
    detail.append(title);
    const stay = getCtripStay(ctrip, city.name, activeStationId, stationName);
    const listing = element('a', '去携程找附近住宿', 'secondary');
    listing.href = stay.url;
    listing.target = '_blank';
    listing.rel = 'noopener noreferrer';
    const comparison = button(undefined, 'secondary', () => {
      if (toggleComparison(activeStationId)) updateCompareStationButton(comparison);
    });
    comparison.id = 'compare-station-toggle';
    updateCompareStationButton(comparison);
    const actions = element('div', undefined, 'actions');
    actions.append(listing, comparison);
    const row = element('div', undefined, 'city-input');
    const input = element('input');
    input.value = stay.query ?? ctripSearchQuery(city.name, stationName);
    input.readOnly = true;
    input.setAttribute('aria-label', '携程搜索词');
    const status = element('p', undefined, 'station-notes');
    status.setAttribute('role', 'status');
    const copy = button('复制城市和站名', 'secondary', async () => {
      try {
        await navigator.clipboard.writeText(input.value);
        status.textContent = '已复制。';
      } catch {
        input.focus();
        input.select();
        status.textContent = '已选中搜索词，请手动复制。';
      }
    });
    row.append(input, copy);
    detail.append(row, status, element('p', '先复制城市和站名，再打开携程，粘贴搜索', 'station-notes'), actions);
    detail.append(element('p', '酒店和民宿的房型、价格及可订状态以携程为准。', 'station-notes'));
    const routes = network.routes(activeLine, activeStationId);
    if (points.size) {
      const list = element('ul');
      for (const { name, stationId } of points.values()) {
        list.append(element('li', `${name} · ${resultText(routes.get(stationId))}`));
      }
      detail.append(list);
    }
  }

  function updateCompareStationButton(toggle) {
    const selected = comparisonStations.has(activeStationId);
    toggle.textContent = selected ? '移出候选上车站' : '设为候选上车站';
    toggle.setAttribute('aria-pressed', String(selected));
  }

  function stationLabel(name) {
    return name.endsWith('站') ? name : `${name}站`;
  }

  function toggleComparison(stationId) {
    if (comparisonStations.has(stationId)) comparisonStations.delete(stationId);
    else if (comparisonStations.size < MAX_COMPARE_STATIONS) comparisonStations.add(stationId);
    else {
      $('compare-feedback').textContent = '最多比较 3 个候选上车站，可以移除一站后再添加。';
      $('compare-panel').scrollIntoView({ block: 'nearest' });
      return false;
    }
    invalidateComparison();
    syncComparison();
    return true;
  }

  function clearShareDraft() {
    shareRequest?.abort();
    shareRequest = undefined;
    $('share-generate').disabled = false;
    $('share-panel').hidden = true;
    $('share-message').value = '';
    $('share-feedback').textContent = '';
  }

  function invalidateComparison() {
    routeRequest?.abort();
    routeRequest = undefined;
    for (const request of accessRequests.values()) request.abort();
    accessRequests.clear();
    comparedDestination = '';
    comparedRoutes = [];
    shareStationId = undefined;
    $('compare-results').replaceChildren();
    $('compare-feedback').textContent = '';
    $('share-generate').hidden = true;
    clearShareDraft();
  }

  function syncComparison(preferredOrigin) {
    const picker = $('compare-destination');
    const originPicker = $('compare-origin');
    for (const select of [originPicker, picker]) {
      const prior = select.value;
      const choices = [...points].map(([id, point]) =>
        new Option(point.address ? `${point.name} · ${point.address}` : point.name, id));
      if (select === originPicker) {
        const placeholder = new Option('请选择出发点', '');
        placeholder.disabled = true;
        placeholder.hidden = true;
        choices.unshift(placeholder);
      }
      select.replaceChildren(...choices);
      if (select === originPicker) {
        select.value = [preferredOrigin, prior, recommendationScope.value].find((id) => points.has(id)) ?? '';
      } else if (points.has(prior)) select.value = prior;
      if (select.value !== prior && (prior || select === originPicker)) invalidateComparison();
    }
    $('compare-access').hidden = !originPicker.value;
    $('compare-access').disabled = Boolean(routeRequest);

    $('compare-panel').hidden = !comparisonStations.size;
    $('compare-run').disabled = Boolean(routeRequest) || !comparisonStations.size || !originPicker.value || !picker.value;
    $('compare-stations').replaceChildren();
    for (const stationId of comparisonStations) {
      const name = stationLabel(stations[stationId].name);
      const chip = button(name, 'chip trip-chip', () => {
        toggleComparison(stationId);
        const toggle = $('compare-station-toggle');
        if (toggle) updateCompareStationButton(toggle);
        if ($('compare-panel').hidden) toggle?.focus();
        else ($('compare-stations').querySelector('button') || picker).focus();
      });
      chip.setAttribute('aria-label', `移除候选上车站${name}`);
      $('compare-stations').append(chip);
    }
    if (comparisonStations.size && !originPicker.value) {
      $('compare-feedback').textContent = points.size ? '请选择出发点。' : '先添加出发点和目的地，再查询路线。';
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
    if (!response.ok) throw new Error(body?.error || fallback);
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

  function syncShareCards() {
    for (const control of $('compare-results').querySelectorAll('.route-card-select')) {
      const included = !shareStationId || control.dataset.stationId === shareStationId;
      control.setAttribute('aria-pressed', String(included));
      control.closest('.route-card').classList.toggle('route-card-included', included);
    }
  }

  function selectShareCard(stationId) {
    shareStationId = shareStationId === stationId ? undefined : stationId;
    syncShareCards();
    const wasGenerating = Boolean(shareRequest);
    shareRequest?.abort();
    shareRequest = undefined;
    $('share-generate').disabled = Boolean(accessRequests.size);
    if (wasGenerating || !$('share-panel').hidden) {
      $('share-feedback').textContent = '路线选择已更改，点击「生成分享文案」更新。';
    }
  }

  function renderAccessEndpoints(section, from, to, detail) {
    const feedback = element('p', undefined, 'station-notes trip-copy-feedback');
    feedback.setAttribute('role', 'status');
    const copyName = (name) => {
      const control = button(name, 'trip-copy-name', async () => {
        try {
          await navigator.clipboard.writeText(name);
          feedback.textContent = `已复制：${name}`;
        } catch {
          feedback.textContent = `复制失败，请手动复制：${name}`;
        }
      });
      control.setAttribute('aria-label', `复制${name}`);
      return control;
    };
    const row = element('p');
    row.append(copyName(from), ' → ', copyName(to));
    section.append(row, element('p', detail), feedback);
  }

  function renderComparedRoutes() {
    const cards = [];
    for (const { stationId, name, route, error, originName } of comparedRoutes) {
      const card = element('article', undefined, 'route-card');
      const board = route?.legs[0]?.board;
      const title = board ? `从${stationLabel(board)}上车` : `从${stationLabel(name)}出发`;
      const heading = element('h3');
      card.append(heading);
      if (!route) {
        heading.textContent = title;
        card.append(element('p', error || '暂无可用路线。'));
      } else {
        const control = button(title, 'route-card-select', () => selectShareCard(stationId));
        control.dataset.stationId = stationId;
        control.setAttribute('aria-label', `分享${title}的路线`);
        control.disabled = Boolean(accessRequests.size);
        heading.append(control);
        const transfers = route.legs.length ? ` · ${route.legs.length > 1 ? `换乘 ${route.legs.length - 1} 次` : '直达'}` : '';
        const minutes = comparisonMinutes(route);
        const total = route.access ? minutes === null ? '总耗时待确认' : `总耗时约 ${minutes} 分钟` : `约 ${minutes} 分钟`;
        card.append(element('p', total + transfers));
        if (route.access) {
          const sections = element('ol', undefined, 'trip-sections');
          for (const { label, from, to, title, detail, steps } of tripSections(route, originName, comparedDestination)) {
            const section = element('li', undefined, 'trip-section');
            section.append(element('h4', label));
            if (steps) {
              section.append(element('p', title), element('p', detail));
              renderRouteSteps(section, steps);
            } else renderAccessEndpoints(section, from, to, detail);
            sections.append(section);
          }
          card.append(sections);
        } else if (route.legs.length) renderRouteSteps(card, routeSteps(route));
        else card.append(element('p', formatRoute(route)));
      }
      cards.push(card);
    }
    $('compare-results').replaceChildren(...cards);
    syncShareCards();
    const count = comparedRoutes.filter(({ route }) => route).length;
    const incomplete = comparedRoutes.some(({ route }) => route && comparisonMinutes(route) === null);
    $('compare-feedback').textContent = accessRequests.size ? '正在更新接驳耗时…' :
      count ? `已查到 ${count} 条到 ${comparedDestination} 的路线。${incomplete ? '部分路段耗时暂不可用。' : ''}` :
        '这次没有查到可用路线，请更换出发站或重试。';
    $('share-generate').hidden = !count;
    $('share-generate').disabled = Boolean(accessRequests.size || shareRequest);
  }

  for (const id of ['compare-origin', 'compare-destination']) {
    $(id).addEventListener('change', () => {
      invalidateComparison();
      syncComparison();
    });
  }

  async function updateAccess(side, mode) {
    const routes = comparedRoutes.filter(({ route }) => route?.access).map(({ route }) => route);
    if (!routes.length) return;
    accessRequests.get(side)?.abort();
    accessRequests.delete(side);
    clearShareDraft();
    for (const route of routes) route.access[side] = { ...route.access[side], mode, seconds: null, meters: null };
    const routable = routes.filter(({ access }) => access[side].from && access[side].to);
    if (!routable.length) {
      renderComparedRoutes();
      return;
    }
    const request = new AbortController();
    accessRequests.set(side, request);
    renderComparedRoutes();
    let feedback;
    try {
      const { results } = await postJson('/api/access-legs', {
        mode, legs: routable.map(({ access }) => {
          const { from, to } = access[side];
          return { from, to };
        })
      }, request.signal);
      if (accessRequests.get(side) !== request) return;
      routable.forEach((route, index) => { route.access[side] = results[index]; });
    } catch (error) {
      feedback = error.message;
    } finally {
      if (accessRequests.get(side) === request) {
        accessRequests.delete(side);
        renderComparedRoutes();
        if (feedback && !accessRequests.size) $('compare-feedback').textContent = feedback;
      }
    }
  }

  $('compare-first-mode').addEventListener('change', (event) => updateAccess('first', event.target.value));
  $('compare-last-mode').addEventListener('change', (event) => updateAccess('last', event.target.value));
  $('compare-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const origin = points.get($('compare-origin').value);
    const destination = points.get($('compare-destination').value);
    if (!origin || !destination || !comparisonStations.size || routeRequest) return;
    if (origin === destination) {
      $('compare-feedback').textContent = '请选择不同的出发点和目的地。';
      return;
    }
    invalidateComparison();
    const request = new AbortController();
    routeRequest = request;
    $('compare-run').disabled = true;
    $('compare-access').disabled = true;
    $('compare-feedback').textContent = '正在查询高德路线…';
    try {
      const { results } = await postJson('/api/routes', {
        cityId, stationIds: [...comparisonStations], destination: destination.coords,
        origin: origin.coords,
        firstMode: $('compare-first-mode').value,
        lastMode: $('compare-last-mode').value
      }, request.signal);
      if (routeRequest !== request) return;
      comparedDestination = destination.name;
      comparedRoutes = results.map((item) => ({ ...item, name: stations[item.stationId].name, originName: origin.name }));
      renderComparedRoutes();
    } catch (error) {
      if (routeRequest === request) $('compare-feedback').textContent = error.message || '路线查询失败，请重试。';
    } finally {
      if (routeRequest === request) {
        routeRequest = undefined;
        $('compare-run').disabled = false;
        $('compare-access').disabled = false;
      }
    }
  });

  async function generateShareMessage() {
    const routes = comparedRoutes.filter(({ stationId, route }) => route && (!shareStationId || shareStationId === stationId));
    if (!routes.length || shareRequest || accessRequests.size) return;
    const options = routes.map(({ route }) =>
      ({ minutes: comparisonMinutes(route), transfers: Math.max(0, route.legs.length - 1) }))
      .filter(({ minutes }) => minutes > 0);
    const request = new AbortController();
    shareRequest = request;
    $('share-generate').disabled = true;
    $('share-feedback').textContent = '正在生成分享文案…';
    let copy = null;
    let fallback = '已使用模板生成，可编辑后复制。';
    try {
      if (options.length) ({ copy } = await postJson('/api/share', { options }, request.signal));
    } catch {
      fallback = 'AI 暂时不可用，已使用模板生成。';
    }
    if (shareRequest !== request) return;
    shareRequest = undefined;
    $('share-generate').disabled = false;
    $('share-panel').hidden = false;
    $('share-message').value = formatShareMessage(comparedDestination, routes, copy);
    $('share-feedback').textContent = copy ? '已生成，可编辑后复制。' : fallback;
    $('share-message').focus();
  }

  $('share-generate').addEventListener('click', generateShareMessage);

  $('share-copy').addEventListener('click', async () => {
    const message = $('share-message');
    if (!message.value.trim()) {
      $('share-feedback').textContent = '请输入要复制的内容。';
      return;
    }
    try {
      await navigator.clipboard.writeText(message.value);
      $('share-feedback').textContent = '已复制，可发给同行人。';
    } catch {
      message.focus();
      message.select();
      $('share-feedback').textContent = '已选中文案，请手动复制。';
    }
  });

  function setPointFormOpen(open) {
    $('point-form').hidden = !open;
    $('add-point').setAttribute('aria-expanded', String(open));
    if (open) {
      queuePlaceSearch();
      $('point-query').focus();
    } else {
      setPlacing(false);
      $('add-point').focus({ preventScroll: true });
    }
  }

  $('add-point').addEventListener('click', () => setPointFormOpen($('point-form').hidden));
  $('close-point-form').addEventListener('click', () => setPointFormOpen(false));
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
    if (placing) {
      $('point-feedback').textContent = '点击地图添加点位。';
      return;
    }
    const query = $('point-query').value.trim();
    if (!query || $('point-form').hidden) return;
    const stationMatches = Object.entries(stations)
      .filter(([, station]) => station.name.includes(query))
      .map(([stationId, station]) => ({
        ...station, stationId, id: `station:${stationId}`, description: '地铁车站'
      }));
    const local = [...[...placesByName.values()].filter((place) => place.name.includes(query)), ...stationMatches].slice(0, 8);
    $('point-feedback').textContent = `正在搜索${city.name}的地点…`;
    renderMatches([], local);
    const id = cityId;
    searchTimer = window.setTimeout(async () => {
      const request = new AbortController();
      searchRequest = request;
      try {
        const params = new URLSearchParams({ city: id, q: query });
        const body = await requestJson(`/api/places?${params}`, { signal: request.signal }, '实时搜索暂时不可用，请重试。');
        if (searchRequest !== request) return;
        $('point-feedback').textContent = body.places.length
          ? '选择地点时请核对分店地址。'
          : '没有找到匹配地点，可尝试街道名称或在地图上落点。';
        renderMatches(body.places.map((place) => ({
          ...place, id: `poi:${place.id}`, description: '地图未提供详细地址'
        })), local);
      } catch (error) {
        if (searchRequest === request && error.name !== 'AbortError') {
          $('point-feedback').textContent = error.message || '实时搜索暂时不可用，请重试。';
        }
      }
    }, delay);
  }

  function renderMatches(remote, local) {
    const matches = $('point-matches');
    setPointPreview(null);
    matches.replaceChildren();
    for (const [label, results] of [['地点搜索结果', remote], ['已收录的景点和车站', local]]) {
      if (!results.length) continue;
      const group = element('div', undefined, 'match-group');
      group.append(element('p', label, 'station-notes'));
      for (const place of results) {
        const pointId = place.id || place.name;
        const match = button(undefined, 'place-match', () => {
          addPoint({ ...place, stationId: place.stationId || network.nearest(place.coords) });
        });
        match.disabled = points.has(pointId);
        const preview = () => { if (!match.disabled) setPointPreview(place); };
        const leave = () => { if (previewPoint === place) setPointPreview(null); };
        match.addEventListener('pointerenter', (event) => { if (event.pointerType === 'mouse') preview(); });
        match.addEventListener('pointerleave', leave);
        match.addEventListener('focus', preview);
        match.addEventListener('blur', leave);
        match.append(element('strong', place.name + (match.disabled ? ' · 已添加' : '')));
        const details = [place.district, place.address].filter(Boolean).join(' · ');
        match.append(element('small', details || place.description));
        group.append(match);
      }
      matches.append(group);
    }
  }

  function setPointPreview(point) {
    if (previewPoint === point) return;
    previewPoint = point;
    $('preview-key').hidden = !point;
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
    setPlacing(false);
    $('point-feedback').textContent = `已添加 ${point.name}，推荐已更新。`;
    updateResults();
    $('point-query').focus({ preventScroll: true });
  }

  function setPlacing(value) {
    placing = value;
    hideStationTooltip();
    $('pin-mode').setAttribute('aria-pressed', String(value));
    $('pin-mode').textContent = value ? '取消落点' : '在地图上落点';
    map.classList.toggle('is-placing', value);
    queuePlaceSearch();
  }

  $('pin-mode').addEventListener('click', () => setPlacing(!placing));
  $('all-lines-toggle').addEventListener('click', () => {
    showAllLines = !showAllLines;
    $('all-lines-toggle').setAttribute('aria-pressed', String(showAllLines));
    drawMap(map);
  });
  document.querySelectorAll('[data-zoom]').forEach((control) => {
    control.addEventListener('click', () => {
      if (control.dataset.zoom === 'reset') Object.assign(view, { zoom: 1, x: 0, y: 0 });
      else view.zoom = Math.max(1, Math.min(9, view.zoom * (control.dataset.zoom === 'in' ? 1.4 : 1 / 1.4)));
      if (view.zoom === 1) Object.assign(view, { x: 0, y: 0 });
      drawMap(map);
    });
  });

  const mapCoords = (event) => {
    const rect = map.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };

  function hideStationTooltip() {
    stationTooltip.hidden = true;
  }

  function showStationTooltip(x, y) {
    if (!project || placing) return hideStationTooltip();
    let nearest;
    let distance = 10;
    for (const station of Object.values(stations)) {
      const [sx, sy] = project(station.coords);
      if (sx < 0 || sx > map.clientWidth || sy < 0 || sy > map.clientHeight) continue;
      const offset = Math.hypot(x - sx, y - sy);
      if (offset < distance) {
        nearest = { name: station.name, x: sx, y: sy };
        distance = offset;
      }
    }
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
    if (placing) {
      const coords = unproject(x, y);
      const stationId = network.nearest(coords);
      const name = $('point-query').value.trim() || `${stations[stationId].name}附近点位`;
      if (points.has(name)) {
        $('point-feedback').textContent = '已有同名地点，请改个名称再落点。';
        return;
      }
      addPoint({ name, coords, stationId });
      return;
    }
    const near = findLineAt(x, y);
    if (near) openLine(near.line, near.stationId, true);
  });
  map.addEventListener('pointercancel', () => {
    pointer = undefined;
    hideStationTooltip();
    map.classList.remove('is-dragging');
  });

  function findLineAt(x, y) {
    let match;
    let threshold = 8;
    for (const { id, paths } of [...lines].sort((a, b) => Number(b.id === activeLine) - Number(a.id === activeLine))) {
      for (const path of paths) {
        for (let i = 1; i < path.length; i++) {
          const [ax, ay] = project(stations[path[i - 1]].coords);
          const [bx, by] = project(stations[path[i]].coords);
          const denom = (bx - ax) ** 2 + (by - ay) ** 2;
          if (!denom) continue;
          const position = Math.min(1, Math.max(0, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / denom));
          const distance = Math.hypot(x - (ax + position * (bx - ax)), y - (ay + position * (by - ay)));
          if (distance < threshold) {
            threshold = distance;
            match = { line: id, stationId: position < .5 ? path[i - 1] : path[i] };
          }
        }
      }
    }
    return match;
  }

  function drawMap(canvas) {
    if (canvas === map) hideStationTooltip();
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const cover = canvas !== map;
    if (!cover) $('district-key').hidden = !districtsVisible || !districts.length;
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
      unproject = (x, y) => [center[0] + (x - x0) / (scale * geoScale), center[1] - (y - y0) / scale];
      if (districtsVisible) drawDistrictLayer(ctx, toPixel, width, height);
    }

    const highlighted = new Set(recommendation.map(({ line }) => line.id));
    const priority = (line) => line.id === activeLine ? 2 : highlighted.has(line.id) ? 1 : 0;
    const ordered = cover ? coverData.lines : [...lines].sort((a, b) => priority(a) - priority(b));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (const line of ordered) {
      const weight = cover ? 0 : priority(line);
      const strong = weight > 0;
      const colored = cover || strong || showAllLines;
      ctx.globalAlpha = cover ? .82 : colored ? 1 : .37;
      ctx.strokeStyle = colored ? line.color : '#526966';
      ctx.lineWidth = weight === 2 ? 5.6 : strong ? 4.5 : colored ? 2.25 : 1.45;
      for (const path of line.paths) {
        ctx.beginPath();
        path.forEach((stationId, index) => {
          const [x, y] = toPixel(mapStations[stationId].coords);
          if (index === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
      if (!cover && (view.zoom >= 1.9 || strong || line.id === activeLine)) {
        ctx.fillStyle = strong ? '#ffffff' : '#edf3ed';
        for (const stationId of new Set(line.paths.flat())) {
          const [x, y] = toPixel(stations[stationId].coords);
          ctx.beginPath();
          ctx.arc(x, y, strong ? 1.7 : 1.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;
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
          const boarding = id === activeStationId;
          drawPin(toPixel(coords), prefix + name + suffix, boarding ? pointColors.boarding : selected.color,
            boarding ? 7 : 5, boarding ? pointColors.boarding : '#223e3a', 'branch');
        }
      }
    }
    if (activeStationId && !branchAnchors.has(activeStationId)) {
      const station = stations[activeStationId];
      drawPin(toPixel(station.coords), station.name, pointColors.boarding, 7);
    }
    for (const [id, point] of points) {
      const position = toPixel(point.coords);
      const role = pointRole(id, point);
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
  else updateCover();
}
