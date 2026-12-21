'use strict';
/* 골프 거리측정기 — 핸드폰의 GPS·카메라·기울기 센서·나침반·인터넷 날씨로
   핀까지 거리와 "실제로 쳐야 할 거리(보정 거리)"를 계산한다. */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const M2YD = 1.0936133, DEG = Math.PI / 180, KEY = 'golfDist.v1';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const norm = d => ((d % 360) + 360) % 360;

/* ---------------- 기본 클럽 (일반 아마추어 평균 캐리, 미터) ---------------- */
const DEFAULT_CLUBS = [
  ['DR', 'DR', '드라이버', 210], ['3W', '3W', '3번 우드', 190], ['5W', '5W', '5번 우드', 175],
  ['4H', '4H', '4번 유틸', 165], ['5I', '5I', '5번 아이언', 155], ['6I', '6I', '6번 아이언', 145],
  ['7I', '7I', '7번 아이언', 135], ['8I', '8I', '8번 아이언', 125], ['9I', '9I', '9번 아이언', 115],
  ['PW', 'PW', '피칭 웨지', 105], ['52', '52°', '52도 웨지', 90], ['56', '56°', '56도 웨지', 75],
  ['60', '60°', '60도 웨지', 60],
].map(([id, short, name, dist]) => ({ id, short, name, dist, on: true }));

/* ---------------- 저장되는 설정과 기록 ---------------- */
function loadState() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } }
const S = Object.assign({
  unit: 'm', adjustOn: true, flagH: 2.13, eyeH: 1.5, calib: 1, knownD: 100,
  windMode: 'auto', manualWind: { rel: 0, speed: 0 },
  clubs: DEFAULT_CLUBS.map(c => ({ ...c })), shots: [], pending: null,
}, loadState());
function save() { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* 저장 공간 없음 */ } }
let saveTimer;
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 400); }

/* ---------------- 실행 중 상태 ---------------- */
const R = {
  tab: 'measure', pos: null, gpsErr: null, weather: null, wxLoading: false, wxErr: false,
  cam: { on: false, spread: 60, zoom: 1, pitch: 0, pitchInit: false, heading: null, sensors: false, frozen: null, focal: null },
  map: { pin: null, lay: null, origin: null, pickOrigin: false, elevDiff: null, elevKey: null },
  sheet: null, pendingEnd: null,
  cr: null, cp: null, mr: null, mp: null,
};

/* ---------------- 단위 ---------------- */
const U = () => (S.unit === 'm' ? 'm' : 'yd');
const toU = m => (S.unit === 'm' ? m : m * M2YD);
const fromU = v => (S.unit === 'm' ? v : v / M2YD);
const ok = v => v != null && isFinite(v);
const fD = m => (ok(m) ? String(Math.round(toU(m))) : '---');
const fE = m => (ok(m) ? (m >= 0 ? '+' : '−') + Math.abs(toU(m)).toFixed(1) : '–');

/* ---------------- 지구 위 두 점 거리·방향 ---------------- */
function dist(a, b) {
  const r = 6371008.8, p1 = a.lat * DEG, p2 = b.lat * DEG, dp = p2 - p1, dl = (b.lng - a.lng) * DEG;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing(a, b) {
  const p1 = a.lat * DEG, p2 = b.lat * DEG, dl = (b.lng - a.lng) * DEG;
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return norm(Math.atan2(y, x) / DEG);
}
const DIR8 = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
const dirName = d => DIR8[Math.round(norm(d) / 45) % 8];

/* ---------------- 바람 ----------------
   rel = 목표 방향 기준으로 바람이 불어오는 쪽 (0=정면 맞바람, 90=오른쪽, 180=뒷바람, 270=왼쪽) */
function wind(brg) {
  if (S.windMode === 'manual') {
    const sp = S.manualWind.speed, rel = S.manualWind.rel;
    return { known: true, speed: sp, rel, head: sp * Math.cos(rel * DEG), cross: sp * Math.sin(rel * DEG) };
  }
  const w = R.weather;
  if (!w) return { known: false };
  if (brg == null) return { known: false, speed: w.windSpeed };
  const rel = norm(w.windDir - brg);
  return { known: true, speed: w.windSpeed, rel, head: w.windSpeed * Math.cos(rel * DEG), cross: w.windSpeed * Math.sin(rel * DEG) };
}
function windText(w, noDirMsg) {
  if (w.speed == null) return S.windMode === 'auto' ? (R.wxLoading ? '불러오는 중…' : '정보 없음') : '없음';
  if (w.speed < 0.5) return '거의 없음';
  const s = w.speed.toFixed(1) + 'm/s';
  if (!w.known) return s + ' ' + (noDirMsg || '');
  const parts = [];
  if (w.head > 0.5) parts.push('맞바람'); else if (w.head < -0.5) parts.push('뒷바람');
  if (Math.abs(w.cross) > 0.5) parts.push((w.cross > 0 ? '오른쪽' : '왼쪽') + '에서');
  return s + ' ' + parts.join('·');
}

/* ---------------- 보정 거리 계산 ----------------
   경사: 높이 차이만큼 더하고 뺌 / 맞바람 1m/s당 +2%, 뒷바람 1m/s당 −1%
   기온: 20°C 기준 1°C 낮을 때마다 +0.2% / 해발 300m마다 −1% / 옆바람: 1m/s당 거리의 1% 겨냥 */
function plays(raw, elev, brg) {
  if (!ok(raw)) return null;
  const w = wind(brg);
  if (!S.adjustOn) return { raw, total: raw, slope: 0, aim: 0, w, off: true };
  const slope = ok(elev) ? elev : 0;
  const base = raw + slope;
  let windPct = 0, aim = 0;
  if (w.known) { windPct = w.head >= 0 ? w.head * 0.02 : w.head * 0.01; aim = w.cross * raw * 0.01; }
  const wx = R.weather;
  const tempPct = wx ? (20 - wx.temp) * 0.002 : 0;
  const altPct = wx ? -(Math.max(0, wx.elev) / 300) * 0.01 : 0;
  return { raw, total: base * (1 + windPct + tempPct + altPct), slope, windPct, tempPct, altPct, aim, w };
}
function aimText(p) {
  if (!p || !p.w || !p.w.known || Math.abs(p.aim) < 1) return '';
  return `바람 때문에 ${p.aim > 0 ? '오른쪽' : '왼쪽'}으로 약 ${fD(Math.abs(p.aim))}${U()} 겨냥`;
}

/* ---------------- 클럽 ---------------- */
const clubById = id => S.clubs.find(c => c.id === id);
function clubFor(d) {
  const cs = S.clubs.filter(c => c.on);
  if (!ok(d) || !cs.length) return null;
  let best = cs[0];
  for (const c of cs) if (Math.abs(c.dist - d) < Math.abs(best.dist - d)) best = c;
  return best;
}

/* ---------------- 날씨 (Open-Meteo, 무료) ---------------- */
async function loadWeather(force) {
  if (!R.pos || R.wxLoading) return;
  if (!force && R.weather && Date.now() - R.weather.at < 10 * 60e3) return;
  R.wxLoading = true; refresh();
  try {
    const u = `https://api.open-meteo.com/v1/forecast?latitude=${R.pos.lat.toFixed(4)}&longitude=${R.pos.lng.toFixed(4)}`
      + '&current=temperature_2m,relative_humidity_2m,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=ms&timezone=auto';
    const j = await (await fetch(u)).json();
    const c = j.current;
    R.weather = { temp: c.temperature_2m, hum: c.relative_humidity_2m, pressure: c.surface_pressure,
      windSpeed: c.wind_speed_10m, windDir: c.wind_direction_10m, gust: c.wind_gusts_10m, elev: j.elevation || 0, at: Date.now() };
    R.wxErr = false;
    if (force) toast('날씨를 새로 받았어요');
  } catch (e) {
    R.wxErr = true;
    if (force) toast('날씨를 불러오지 못했어요. 인터넷 연결을 확인하세요');
  } finally { R.wxLoading = false; refresh(); }
}

/* ---------------- GPS ---------------- */
function startGPS() {
  if (!('geolocation' in navigator)) { R.gpsErr = '이 폰은 위치 기능이 없어요'; return; }
  navigator.geolocation.watchPosition(p => {
    const first = !R.pos;
    R.pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, at: Date.now() };
    R.gpsErr = null;
    if (first) { loadWeather(); if (map) map.setView([R.pos.lat, R.pos.lng], 17); }
    drawMap(); scheduleElev(); refresh();
  }, e => {
    R.gpsErr = e.code === 1 ? '위치 권한을 허락해 주세요' : 'GPS 신호를 찾는 중…';
    refresh();
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}
function gpsText() {
  if (R.map.origin) return '출발점: 지도에서 직접 지정';
  if (R.pos) return `GPS 오차 ±${Math.round(R.pos.acc)}m`;
  return R.gpsErr || 'GPS 찾는 중…';
}

/* ---------------- 기울기·나침반 센서 ---------------- */
let oriBound = false;
async function enableSensors() {
  try {
    if (window.DeviceOrientationEvent && typeof DeviceOrientationEvent.requestPermission === 'function') {
      const r = await DeviceOrientationEvent.requestPermission();
      if (r !== 'granted') { toast('기울기 센서 권한이 없어 높낮이를 잴 수 없어요'); return false; }
    }
  } catch (e) { return false; }
  if (!oriBound) {
    oriBound = true;
    if ('ondeviceorientationabsolute' in window) addEventListener('deviceorientationabsolute', onOri);
    else addEventListener('deviceorientation', onOri);
  }
  return true;
}
/* 폰 뒤 카메라가 향하는 방향을 지구 기준(동·북·위)으로 바꿔 올려본 각도와 나침반 방향을 구한다 */
function onOri(e) {
  if (e.beta == null) return;
  const a = (e.alpha || 0) * DEG, b = e.beta * DEG, g = (e.gamma || 0) * DEG;
  const sA = Math.sin(a), cA = Math.cos(a), sB = Math.sin(b), cB = Math.cos(b), sG = Math.sin(g), cG = Math.cos(g);
  const east = -(cA * sG + sA * sB * cG), north = -(sA * sG - cA * sB * cG), up = -cB * cG;
  const pitch = Math.asin(clamp(up, -1, 1)) / DEG;
  let heading = null;
  if (e.webkitCompassHeading != null && !isNaN(e.webkitCompassHeading)) heading = e.webkitCompassHeading;
  else if (e.absolute || e.type === 'deviceorientationabsolute') heading = norm(Math.atan2(east, north) / DEG);
  const c = R.cam;
  c.sensors = true;
  c.pitch = c.pitchInit ? c.pitch * 0.8 + pitch * 0.2 : pitch;
  c.pitchInit = true;
  if (heading != null) {
    if (c.heading == null) c.heading = heading;
    else { const d = ((heading - c.heading + 540) % 360) - 180; c.heading = norm(c.heading + d * 0.2); }
  }
}

/* ---------------- 카메라 ---------------- */
let wakeLock = null;
async function keepAwake() { try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 지원 안 함 */ } }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && R.cam.on) keepAwake(); });

async function startCamera() {
  const sensorP = enableSensors(); // 아이폰은 누른 순간에 권한을 물어야 해서 먼저 부른다
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('이 브라우저에서는 카메라를 쓸 수 없어요'); return;
  }
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    const v = $('#cam');
    v.srcObject = st;
    await v.play();
    R.cam.on = true;
    keepAwake();
  } catch (e) {
    toast('카메라를 켤 수 없어요. 카메라 권한을 허락해 주세요');
  }
  await sensorP;
  refresh();
}
/* 화면 픽셀 기준 초점 거리: 폰 카메라의 긴 변 화각을 약 67°로 보고, 화면을 꽉 채운 배율을 반영 */
function baseFocal() {
  const v = $('#cam');
  if (v.videoWidth && v.clientHeight) {
    const sc = Math.max(v.clientWidth / v.videoWidth, v.clientHeight / v.videoHeight);
    R.cam.focal = sc * Math.max(v.videoWidth, v.videoHeight) / (2 * Math.tan(33.5 * DEG));
  }
  return R.cam.focal;
}
function camReading() {
  const c = R.cam, f = baseFocal();
  if (!f) return null;
  const raw = S.flagH * f * c.zoom * S.calib / c.spread;
  const elev = c.sensors ? raw * Math.sin(c.pitch * DEG) + S.eyeH - S.flagH / 2 : null;
  return { raw, elev, heading: c.heading };
}
function applySpread() { $('#scr-measure').style.setProperty('--spread', R.cam.spread + 'px'); }
function applyZoom() { $('#cam').style.transform = `scale(${R.cam.zoom})`; }

/* 화면을 위아래로 끌어 두 줄 간격 조절 (한 손가락) */
(function dragZone() {
  const dz = $('#drag-zone'); let y = null;
  dz.addEventListener('pointerdown', e => { y = e.clientY; try { dz.setPointerCapture(e.pointerId); } catch (_) {} });
  dz.addEventListener('pointermove', e => {
    if (y == null) return;
    const dy = e.clientY - y; y = e.clientY;
    R.cam.spread = clamp(R.cam.spread - dy * 0.3, 4, 700);
    applySpread(); refresh();
  });
  const end = () => { y = null; };
  dz.addEventListener('pointerup', end); dz.addEventListener('pointercancel', end);
})();

/* ---------------- 지도 (Leaflet + Esri 위성사진) ---------------- */
let map = null, meDot = null, meAcc = null, line = null;
const MK = {};
function initMap() {
  if (map) return;
  if (!window.L) { $('#map').innerHTML = '<div class="map-err">지도를 불러오지 못했어요.<br>인터넷 연결을 확인하세요.</div>'; return; }
  const c = R.pos ? [R.pos.lat, R.pos.lng] : [37.5665, 126.978];
  map = L.map('map', { zoomControl: false, doubleClickZoom: false }).setView(c, R.pos ? 17 : 12);
  L.tileLayer(ESRI, { maxZoom: 21, maxNativeZoom: 19, attribution: '위성사진 © Esri' }).addTo(map);
  map.on('click', e => onMapTap(e.latlng));
  drawMap();
}
function setMk(k, pt, cls, html) {
  if (!pt) { if (MK[k]) { map.removeLayer(MK[k]); MK[k] = null; } return; }
  if (!MK[k]) {
    MK[k] = L.marker([pt.lat, pt.lng], { interactive: false,
      icon: L.divIcon({ className: 'mk', html: `<div class="${cls}">${html}</div>`, iconSize: [46, 46], iconAnchor: [23, 23] }) }).addTo(map);
  } else MK[k].setLatLng([pt.lat, pt.lng]);
}
function drawMap() {
  if (!map) return;
  const M = R.map, o = mapOrigin();
  if (R.pos) {
    const ll = [R.pos.lat, R.pos.lng];
    if (!meDot) {
      meAcc = L.circle(ll, { radius: R.pos.acc, color: '#5BB8FF', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(map);
      meDot = L.circleMarker(ll, { radius: 10, color: '#fff', weight: 3, fillColor: '#2F8FFF', fillOpacity: 1, interactive: false }).addTo(map);
    } else { meDot.setLatLng(ll); meAcc.setLatLng(ll).setRadius(R.pos.acc); }
  }
  setMk('ori', M.origin, 'mk-ori', '<i class="fas fa-golf-ball"></i>');
  setMk('lay', M.pin && M.lay, 'mk-lay', '<i class="fas fa-dot-circle"></i>');
  setMk('pin', M.pin, 'mk-pin', '<i class="fas fa-flag"></i>');
  const pts = (o && M.pin) ? [o, M.lay, M.pin].filter(Boolean).map(p => [p.lat, p.lng]) : [];
  if (pts.length) {
    if (!line) line = L.polyline(pts, { color: '#D7FF3A', weight: 4, dashArray: '10 8', interactive: false }).addTo(map);
    else line.setLatLngs(pts);
  } else if (line) { map.removeLayer(line); line = null; }
}
const mapOrigin = () => R.map.origin || R.pos;
function onMapTap(ll) {
  const pt = { lat: ll.lat, lng: ll.lng }, M = R.map;
  if (M.pickOrigin) { M.origin = pt; M.pickOrigin = false; toast('출발점을 정했어요'); }
  else if (!M.pin) M.pin = pt;
  else M.lay = pt;
  if (navigator.vibrate) navigator.vibrate(20);
  drawMap(); scheduleElev(); refresh();
}
let elevTimer;
function scheduleElev() { clearTimeout(elevTimer); elevTimer = setTimeout(updateElev, 700); }
async function updateElev() {
  const o = mapOrigin(), p = R.map.pin;
  if (!o || !p) return;
  const key = `${o.lat.toFixed(4)},${o.lng.toFixed(4)}|${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
  if (R.map.elevKey === key) return;
  try {
    const u = `https://api.open-meteo.com/v1/elevation?latitude=${o.lat.toFixed(5)},${p.lat.toFixed(5)}&longitude=${o.lng.toFixed(5)},${p.lng.toFixed(5)}`;
    const j = await (await fetch(u)).json();
    if (j.elevation && j.elevation.length === 2) {
      R.map.elevKey = key; R.map.elevDiff = j.elevation[1] - j.elevation[0]; refresh();
    }
  } catch (e) { /* 높이 정보 없으면 경사 보정 없이 계산 */ }
}
function mapReading() {
  const o = mapOrigin(), p = R.map.pin;
  if (!o || !p) return null;
  return { raw: dist(o, p), elev: R.map.elevDiff, bearing: bearing(o, p) };
}
function mapHint() {
  const M = R.map;
  if (M.pickOrigin) return '지도에서 출발점(내 공 위치)을 누르세요';
  if (!mapOrigin()) return '내 위치(GPS)를 찾는 중이에요. 출발점 버튼으로 직접 찍어도 돼요';
  if (!M.pin) return '지도에서 핀(깃대) 자리를 한 번 누르세요';
  if (!M.lay) return '한 번 더 누르면 중간 지점(레이업) 거리도 보여요';
  return '';
}

/* ---------------- 샷 기록 ---------------- */
function stats() {
  const m = {};
  for (const s of S.shots) (m[s.club] = m[s.club] || []).push(s.dist);
  const out = {};
  for (const k in m) {
    const a = m[k];
    out[k] = { n: a.length, avg: a.reduce((x, y) => x + y, 0) / a.length, max: Math.max(...a) };
  }
  return out;
}
function fmtTime(t) {
  const d = new Date(t);
  return `${d.getMonth() + 1}월 ${d.getDate()}일<br>${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function renderRecordLists() {
  const st = stats();
  const rows = S.clubs.filter(c => st[c.id]).map(c => {
    const s = st[c.id];
    return `<div class="stat-row"><b>${c.short}</b><div class="s-main"><div class="s-avg">평균 ${fD(s.avg)}${U()}</div>`
      + `<div class="s-sub">${s.n}번 · 최고 ${fD(s.max)}${U()} · 지금 설정 ${fD(c.dist)}${U()}</div></div>`
      + `<button class="btn" data-act="useavg" data-v="${c.id}">평균 쓰기</button></div>`;
  }).join('');
  $('#rec-stats').innerHTML = rows || '<p class="empty">아직 기록이 없어요.</p>';
  $('#rec-list').innerHTML = S.shots.slice(0, 40).map((s, i) => {
    const c = clubById(s.club);
    return `<div class="shot-row"><b>${c ? c.short : s.club}</b><span class="d">${fD(s.dist)}<small>${U()}</small></span>`
      + `<span class="t">${fmtTime(s.t)}</span><button class="del" data-act="delshot" data-v="${i}" aria-label="이 기록 지우기"><i class="fas fa-times"></i></button></div>`;
  }).join('') || '<p class="empty">친 자리와 떨어진 자리를 저장하면 여기에 쌓여요.</p>';
}
function renderPick() {
  $('#sheet-pick').innerHTML = `<h2><i class="fas fa-golf-ball"></i> 어떤 클럽으로 쳤나요?</h2>`
    + `<div class="pick-dist num-xl">${fD(R.pendingEnd)}<small>${U()}</small></div>`
    + `<div class="pick-grid">${S.clubs.map(c => `<button class="btn" data-act="pick" data-v="${c.id}"><b>${c.short}</b><small>${c.name}</small></button>`).join('')}</div>`;
}

/* ---------------- 클럽 화면 ---------------- */
function renderClubList() {
  $('#club-list').innerHTML = S.clubs.map(c => `
    <div class="club-row" data-on="clubon:${c.id}">
      <button class="tog" data-act="clubtog" data-v="${c.id}" aria-label="${c.name} 켜기/끄기"><i class="fas fa-check"></i></button>
      <div class="cname"><b>${c.short}</b><span>${c.name}</span></div>
      <button class="btn round" data-hold="club" data-v="${c.id}:-1" aria-label="줄이기"><i class="fas fa-minus"></i></button>
      <div class="cval"><span data-bind="club:${c.id}"></span><small data-bind="unit"></small></div>
      <button class="btn round" data-hold="club" data-v="${c.id}:1" aria-label="늘리기"><i class="fas fa-plus"></i></button>
    </div>`).join('');
}
function renderGaps() {
  const cs = S.clubs.filter(c => c.on).slice().sort((a, b) => b.dist - a.dist);
  if (!cs.length) { $('#gap-chart').innerHTML = '<p>켜진 클럽이 없어요.</p>'; return; }
  const max = cs[0].dist;
  let h = '<div class="gap-legend"><span><i class="dot ok"></i>알맞음</span><span><i class="dot wide"></i>너무 넓음(15m 넘음)</span><span><i class="dot tight"></i>너무 좁음(7m 미만)</span></div>';
  cs.forEach((c, i) => {
    h += `<div class="gbar"><b>${c.short}</b><div class="bar" style="width:${Math.max(20, c.dist / max * 100)}%">${fD(c.dist)}${U()}</div></div>`;
    const n = cs[i + 1];
    if (n) {
      const g = c.dist - n.dist, cls = g > 15 ? 'wide' : g < 7 ? 'tight' : 'ok';
      const msg = cls === 'wide' ? ' · 사이에 클럽이 하나 더 있으면 좋아요' : cls === 'tight' ? ' · 두 클럽이 거의 같아요' : '';
      h += `<div class="ggap ${cls}"><i class="fas fa-arrows-alt-v"></i> ${fD(g)}${U()} 차이${msg}</div>`;
    }
  });
  $('#gap-chart').innerHTML = h;
}

/* ---------------- 화면 글자 자동 갱신 ---------------- */
function recompute() {
  const c = R.cam;
  R.cr = c.frozen || (c.on ? camReading() : null);
  R.cp = R.cr ? plays(R.cr.raw, R.cr.elev, R.cr.heading) : null;
  R.mr = mapReading();
  R.mp = R.mr ? plays(R.mr.raw, R.mr.elev, R.mr.bearing) : null;
}
const camWind = () => (R.cp ? R.cp.w : wind(R.cam.heading));
const BIND = {
  unit: () => U(),
  adj: () => (S.adjustOn ? '보정 켬' : '보정 끔(대회)'),
  'm.plays': () => fD(R.cp && R.cp.total),
  'm.raw': () => fD(R.cp && R.cp.raw),
  'm.elev': () => (R.cr && ok(R.cr.elev) ? fE(R.cr.elev) : '–'),
  'm.club': () => { const c = R.cp && clubFor(R.cp.total); return c ? c.short : '--'; },
  'm.aim': () => aimText(R.cp),
  'm.wspeed': () => { const w = camWind(); return w.speed != null ? w.speed.toFixed(1) + 'm/s' : '바람'; },
  'm.freeze': () => (R.cam.frozen ? '고정됨 · 다시 재기' : '측정 고정'),
  'mp.raw': () => fD(R.mp && R.mp.raw),
  'mp.elev': () => (R.mr && ok(R.mr.elev) ? fE(R.mr.elev) : '–'),
  'mp.plays': () => fD(R.mp && R.mp.total),
  'mp.club': () => { const c = R.mp && clubFor(R.mp.total); return c ? c.short : '--'; },
  'mp.lay1': () => { const o = mapOrigin(), l = R.map.lay; return o && l ? fD(dist(o, l)) + U() : ''; },
  'mp.lay2': () => { const l = R.map.lay, p = R.map.pin; return l && p ? fD(dist(l, p)) + U() : ''; },
  'mp.aim': () => aimText(R.mp),
  'mp.hint': () => mapHint(),
  'mp.wind': () => windText(R.mp ? R.mp.w : wind(null), '(핀을 찍으면 방향 계산)'),
  'mp.originBtn': () => (R.map.origin ? 'GPS로' : R.map.pickOrigin ? '지도 누르기' : '출발점'),
  gps: () => gpsText(),
  wx: () => (R.weather ? `${R.weather.temp.toFixed(0)}°C · 해발 ${Math.round(R.weather.elev)}m` : R.wxLoading ? '날씨 불러오는 중…' : '날씨 없음'),
  'wx.long': () => (R.weather
    ? `기온 ${R.weather.temp.toFixed(1)}°C · 습도 ${Math.round(R.weather.hum)}% · 기압 ${Math.round(R.weather.pressure)}hPa · 해발 ${Math.round(R.weather.elev)}m`
    : R.wxLoading ? '날씨를 불러오는 중이에요…' : '내 위치를 찾으면 날씨를 자동으로 받아요.'),
  club: id => { const c = clubById(id); return c ? fD(c.dist) : ''; },
  'rec.live': () => (S.pending && R.pos ? fD(dist(S.pending, R.pos)) : '---'),
  'set.flagH': () => S.flagH.toFixed(2) + ' m',
  'set.eyeH': () => S.eyeH.toFixed(1) + ' m',
  'set.knownD': () => fD(S.knownD) + ' ' + U(),
  'set.calib': () => (Math.abs(S.calib - 1) < 1e-6 ? '아직 맞추지 않았어요' : `맞춘 값 ×${S.calib.toFixed(3)}`),
  'w.speed': () => S.manualWind.speed.toFixed(1),
  'w.auto': () => (R.weather
    ? `지금 이곳 바람: ${dirName(R.weather.windDir)}쪽에서 ${R.weather.windSpeed.toFixed(1)}m/s (순간 최대 ${ok(R.weather.gust) ? R.weather.gust.toFixed(1) : '-'}m/s). 지도에서 찍은 핀 방향이나 카메라 나침반으로 맞바람·뒷바람을 자동으로 계산해요.`
    : '아직 날씨 정보가 없어요. 내 위치를 찾으면 자동으로 받아요.'),
  'w.manualText': () => {
    const w = S.manualWind;
    if (w.speed < 0.5) return '바람 없음';
    const names = { 0: '정면 맞바람', 45: '앞 오른쪽에서', 90: '오른쪽에서', 135: '뒤 오른쪽에서', 180: '뒷바람', 225: '뒤 왼쪽에서', 270: '왼쪽에서', 315: '앞 왼쪽에서' };
    return `${names[w.rel] || ''} ${w.speed.toFixed(1)}m/s`;
  },
  'w.summary': () => (S.windMode === 'manual'
    ? `직접 입력: ${BIND['w.manualText']()}`
    : `자동: ${R.weather ? dirName(R.weather.windDir) + '쪽에서 ' + R.weather.windSpeed.toFixed(1) + 'm/s' : '날씨 정보를 기다리는 중'}`),
};
const ON = {
  unit: v => S.unit === v,
  adj: v => (v === 'on') === S.adjustOn,
  adjoff: () => !S.adjustOn,
  zoom: v => R.cam.zoom === +v,
  frozen: () => !!R.cam.frozen,
  tab: v => R.tab === v,
  wmode: v => S.windMode === v,
  wrel: v => S.manualWind.rel === +v,
  clubon: id => { const c = clubById(id); return !!(c && c.on); },
  origin: () => !!(R.map.origin || R.map.pickOrigin),
};
const SHOW = {
  camoff: () => !R.cam.on,
  'mp.lay': () => !!(R.map.lay && R.map.pin),
  'mp.aim': () => !!aimText(R.mp),
  'mp.hint': () => !!mapHint(),
  'rec.idle': () => !S.pending,
  'rec.pending': () => !!S.pending,
  'wmode.auto': () => S.windMode === 'auto',
  'wmode.manual': () => S.windMode === 'manual',
  'inst.native': () => R.inst === 'native',
  'inst.ios': () => R.inst === 'ios',
  'inst.other': () => R.inst === 'other',
  'inst.notyet': () => !isInstalled(),
};
const ROT = { 'm.wind': () => { const w = camWind(); return w.known ? w.rel : null; } };

function refresh() {
  recompute();
  for (const el of $$('[data-bind]')) {
    const [k, arg] = el.dataset.bind.split(':');
    const f = BIND[k];
    if (f) { const v = f(arg); if (el.textContent !== v) el.textContent = v; }
  }
  for (const el of $$('[data-on]')) {
    const [k, arg] = el.dataset.on.split(':');
    if (ON[k]) el.classList.toggle('on', !!ON[k](arg));
  }
  for (const el of $$('[data-show]')) {
    const f = SHOW[el.dataset.show];
    if (f) el.hidden = !f();
  }
  for (const el of $$('[data-rot]')) {
    const f = ROT[el.dataset.rot];
    const r = f ? f() : null;
    el.style.transform = r == null ? '' : `rotate(${r}deg)`;
    el.style.opacity = r == null ? '.35' : '1';
  }
}

/* ---------------- 안내 문구 ---------------- */
let toastT;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2800);
}

/* ---------------- 올라오는 창 ---------------- */
function openSheet(name) {
  R.sheet = name;
  $('#sheet-wind').hidden = name !== 'wind';
  $('#sheet-pick').hidden = name !== 'pick';
  $('#sheet-install').hidden = name !== 'install';
  if (name === 'pick') renderPick();
  if (name === 'install') R.inst = installPrompt ? 'native' : IS_IOS ? 'ios' : 'other';
  $('#sheet').hidden = false;
  refresh();
}
function closeSheet() { $('#sheet').hidden = true; R.sheet = null; }

/* ---------------- 홈 화면 설치 안내 (처음 한 번만) ---------------- */
let installPrompt = null;
const IS_IOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
addEventListener('beforeinstallprompt', e => {
  e.preventDefault();          // 브라우저 기본 안내 대신 우리 창으로 보여 준다
  installPrompt = e;
  if (R.sheet === 'install') { R.inst = 'native'; refresh(); }  // 안내 창이 이미 떠 있으면 설치 버튼으로 바꾼다
  maybeShowInstall();
});
addEventListener('appinstalled', () => { installPrompt = null; S.installShown = true; save(); refresh(); });
function maybeShowInstall() {
  if (S.installShown || isInstalled() || R.sheet) return;
  S.installShown = true; save();
  openSheet('install');
}
/* 화면 실제 높이 맞추기: 아이폰 홈 화면 앱은 innerHeight가 위쪽 상태 표시줄만큼 짧게 나와
   아래 탭이 떠 보인다 → 그때는 폰 화면 전체 높이(screen.height)를 쓴다 */
function fitHeight() {
  let h = innerHeight;
  if (IS_IOS && isInstalled()) {
    const full = innerWidth < innerHeight ? screen.height : screen.width;
    if (full > h && full - h < 140) h = full;
  }
  document.documentElement.style.setProperty('--app-h', h + 'px');
}
addEventListener('resize', fitHeight);
addEventListener('orientationchange', () => setTimeout(fitHeight, 300));

function scheduleInstallHint() {
  if (S.installShown || isInstalled()) return;
  // 안드로이드 크롬은 설치 신호(beforeinstallprompt)가 오면 바로 띄우고,
  // 아이폰·다른 브라우저는 잠시 뒤 설치 방법을 보여 준다
  setTimeout(() => { if (IS_IOS || !installPrompt) maybeShowInstall(); }, IS_IOS ? 1200 : 4000);
}

/* ---------------- 탭 이동 ---------------- */
function showTab(t) {
  R.tab = t;
  for (const s of $$('.screen')) s.classList.toggle('active', s.id === 'scr-' + t);
  if (t === 'map') { initMap(); setTimeout(() => map && map.invalidateSize(), 60); }
  if (t === 'measure' && R.cam.on) $('#cam').play().catch(() => {});
  if (t === 'record') renderRecordLists();
  if (t === 'clubs') renderGaps();
  refresh();
}

/* ---------------- 버튼 동작 (한 번 누르기) ---------------- */
const ACT = {
  tab: el => showTab(el.dataset.v),
  camstart: () => startCamera(),
  freeze: () => {
    const c = R.cam;
    if (c.frozen) c.frozen = null;
    else {
      const r = camReading();
      if (!r) { toast('먼저 카메라를 켜세요'); return; }
      c.frozen = r;
      if (navigator.vibrate) navigator.vibrate(30);
    }
    refresh();
  },
  zoom: el => { R.cam.zoom = +el.dataset.v; applyZoom(); refresh(); },
  adj: () => { S.adjustOn = !S.adjustOn; save(); toast(S.adjustOn ? '보정 거리를 계산해요' : '대회 모드: 보정 없이 직선 거리만 보여요'); refresh(); },
  setadj: el => { S.adjustOn = el.dataset.v === 'on'; save(); refresh(); },
  unit: el => { S.unit = el.dataset.v; save(); renderGaps(); renderRecordLists(); refresh(); },
  windsheet: () => openSheet('wind'),
  wmode: el => { S.windMode = el.dataset.v; save(); refresh(); },
  wrel: el => { S.manualWind.rel = +el.dataset.v; S.windMode = 'manual'; save(); refresh(); },
  closesheet: () => closeSheet(),
  installsheet: () => openSheet('install'),
  install: async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    const r = await installPrompt.userChoice.catch(() => ({}));
    installPrompt = null; closeSheet(); refresh();
    if (r.outcome === 'accepted') toast('설치했어요! 홈 화면의 아이콘을 누르세요');
  },
  wxrefresh: () => { if (!R.pos) { toast('내 위치를 아직 못 찾았어요'); return; } loadWeather(true); },
  me: () => {
    if (!map) return;
    if (!R.pos) { toast(R.gpsErr || 'GPS 위치를 찾는 중이에요'); return; }
    map.setView([R.pos.lat, R.pos.lng], Math.max(map.getZoom(), 17));
  },
  zin: () => map && map.zoomIn(),
  zout: () => map && map.zoomOut(),
  origin: () => {
    const M = R.map;
    if (M.origin || M.pickOrigin) { M.origin = null; M.pickOrigin = false; toast('GPS 내 위치를 출발점으로 써요'); }
    else { M.pickOrigin = true; toast('지도에서 출발점(내 공 위치)을 누르세요'); }
    drawMap(); scheduleElev(); refresh();
  },
  clearpin: () => {
    Object.assign(R.map, { pin: null, lay: null, elevDiff: null, elevKey: null });
    drawMap(); refresh();
  },
  clubtog: el => { const c = clubById(el.dataset.v); c.on = !c.on; save(); renderGaps(); refresh(); },
  resetclubs: () => {
    if (!confirm('클럽 거리를 기본값으로 되돌릴까요?')) return;
    S.clubs = DEFAULT_CLUBS.map(c => ({ ...c })); save(); renderClubList(); renderGaps(); refresh();
  },
  recstart: () => {
    if (!R.pos) { toast(R.gpsErr || 'GPS 위치를 아직 못 찾았어요'); return; }
    S.pending = { lat: R.pos.lat, lng: R.pos.lng, acc: R.pos.acc, t: Date.now() }; save(); refresh();
    toast(R.pos.acc > 15 ? `저장했어요. GPS 오차가 ±${Math.round(R.pos.acc)}m라 조금 부정확할 수 있어요` : '친 자리를 저장했어요. 공 있는 곳으로 가서 누르세요');
  },
  recend: () => {
    if (!R.pos) { toast(R.gpsErr || 'GPS 위치를 아직 못 찾았어요'); return; }
    R.pendingEnd = dist(S.pending, R.pos); openSheet('pick');
  },
  reccancel: () => { if (!confirm('이번 기록을 취소할까요?')) return; S.pending = null; save(); refresh(); },
  pick: el => {
    const c = clubById(el.dataset.v);
    S.shots.unshift({ club: c.id, dist: R.pendingEnd, t: Date.now() });
    S.pending = null; save(); closeSheet(); renderRecordLists(); refresh();
    toast(`${c.short} ${fD(R.pendingEnd)}${U()} 기록했어요`);
  },
  useavg: el => {
    const id = el.dataset.v, st = stats()[id], c = clubById(id);
    if (!st || !c) return;
    c.dist = st.avg; save(); renderGaps(); renderRecordLists(); refresh();
    toast(`${c.short} 거리를 ${fD(st.avg)}${U()}로 바꿨어요`);
  },
  delshot: el => {
    if (!confirm('이 기록을 지울까요?')) return;
    S.shots.splice(+el.dataset.v, 1); save(); renderRecordLists();
  },
  recclear: () => {
    if (!S.shots.length) { toast('지울 기록이 없어요'); return; }
    if (!confirm('모든 샷 기록을 지울까요? 되돌릴 수 없어요.')) return;
    S.shots = []; save(); renderRecordLists();
  },
  calib: () => {
    const f = baseFocal();
    if (!R.cam.on || !f) { toast('먼저 측정 탭에서 카메라를 켜고, 거리를 아는 깃대에 두 줄을 맞추세요'); return; }
    S.calib = S.knownD * R.cam.spread / (S.flagH * f * R.cam.zoom);
    save(); refresh(); toast('카메라를 맞췄어요');
  },
  calibreset: () => { S.calib = 1; save(); refresh(); toast('카메라 보정을 처음 값으로 되돌렸어요'); },
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const f = ACT[el.dataset.act];
  if (f) f(el, e);
});

/* ---------------- 꾹 누르면 계속 바뀌는 버튼 (－ ＋) ---------------- */
const HOLD = {
  spread: v => { const c = R.cam; c.spread = clamp(c.spread + (+v) * (c.spread < 30 ? 0.5 : 1), 4, 700); applySpread(); },
  club: v => {
    const [id, d] = v.split(':'), c = clubById(id);
    c.dist = fromU(clamp(Math.round(toU(c.dist)) + (+d), 5, 400)); saveSoon(); renderGaps();
  },
  flagH: v => { S.flagH = clamp(Math.round((S.flagH + v * 0.01) * 100) / 100, 1, 3); saveSoon(); },
  eyeH: v => { S.eyeH = clamp(Math.round((S.eyeH + v * 0.1) * 10) / 10, 0.5, 2.2); saveSoon(); },
  knownD: v => { S.knownD = fromU(clamp(Math.round(toU(S.knownD)) + (+v), 5, 600)); saveSoon(); },
  wspeed: v => { S.manualWind.speed = clamp(Math.round((S.manualWind.speed + v * 0.5) * 10) / 10, 0, 20); S.windMode = 'manual'; saveSoon(); },
};
let holdT1, holdT2;
document.addEventListener('pointerdown', e => {
  const el = e.target.closest('[data-hold]');
  if (!el) return;
  e.preventDefault();
  const k = el.dataset.hold, v = el.dataset.v;
  const run = () => { if (HOLD[k]) { HOLD[k](v); refresh(); } };
  stopHold(); run();
  holdT1 = setTimeout(() => { holdT2 = setInterval(run, 80); }, 450);
});
function stopHold() { clearTimeout(holdT1); clearInterval(holdT2); }
['pointerup', 'pointercancel', 'blur'].forEach(ev => addEventListener(ev, stopHold));

/* ---------------- 시작 ---------------- */
function init() {
  fitHeight();
  renderClubList(); renderGaps(); renderRecordLists();
  applySpread(); applyZoom();
  startGPS();
  refresh();
  scheduleInstallHint();
  setInterval(() => { if (R.tab === 'measure' && R.cam.on && !R.cam.frozen) refresh(); }, 150);
  setInterval(() => loadWeather(false), 60e3);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();

/* 점검용 (화면에는 영향 없음) */
window.__golf = { S, R, dist, bearing, plays, wind, clubFor, camReading };
