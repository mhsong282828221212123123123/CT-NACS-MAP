import { createSignedRouteVehicle } from './tesla-route.js';

const INFO_ENDPOINT = 'https://apis.data.go.kr/B552584/EvCharger/getChargerInfo';
const STATUS_ENDPOINT = 'https://apis.data.go.kr/B552584/EvCharger/getChargerStatus';

const NCP_DIRECTIONS_ENDPOINT = 'https://maps.apigw.ntruss.com/map-direction/v1/driving';
const NCP_GEOCODE_ENDPOINT = 'https://maps.apigw.ntruss.com/map-geocode/v2/geocode';
const NCP_REVERSE_GEOCODE_ENDPOINT = 'https://maps.apigw.ntruss.com/map-reversegeocode/v2/gc';
const NAVER_LOCAL_SEARCH_ENDPOINT = 'https://naverapihub.apigw.ntruss.com/search/v1/local';

const KV_SNAPSHOT_KEY = 'status_snapshot';
const KV_MASTER_INDEX_KEY = 'master_index';

const MASTER_TTL_MS = 6 * 60 * 60 * 1000;
const BATCH_SIZE = 25;
const BATCH_CONCURRENCY = 4;
const MAX_STATUS_PAGES = 5;
const PERIOD_MINUTES = '10';
const NUM_OF_ROWS = 9999;
const STATION_CACHE_TTL_SECONDS = 30;
const ROUTE_CACHE_TTL_SECONDS = 60;
const GEOCODE_CACHE_TTL_SECONDS = 300;
const ALLOWED_ROUTE_OPTIONS = new Set(['traoptimal', 'trafast', 'traavoidtoll']);
const CONTROLLED_ACCESS_ROAD_RE =
  /고속도로|고속국도|도시고속|고속화|외곽순환|제\d+순환|내부순환|강남순환|자유로|올림픽대로|강변북로|강북강변|동부간선|서부간선|북부간선|경부간선|분당수서|분당내곡|용인서울|제2경인|제3경인|우면산로/i;
const HIGHWAY_ENTER_GUIDE_TYPES = new Set([50, 52, 57, 59, 66, 68]);
const HIGHWAY_EXIT_GUIDE_TYPES = new Set([51, 53, 58, 60, 67, 69]);
const HIGHWAY_ENTER_INSTR_RE =
  /(고속도로|도시고속|고속화도로|외곽순환|제\d+순환|내부순환|강남순환|자유로|올림픽대로|강변북로|동부간선|서부간선|북부간선|분당수서|분당내곡|용인서울).*진입/i;
const HIGHWAY_EXIT_INSTR_RE =
  /(고속도로|도시고속|고속화도로|외곽순환|제\d+순환|내부순환|강남순환|자유로|올림픽대로|강변북로|동부간선|서부간선|북부간선|분당수서|분당내곡|용인서울).*(진출|출구)|나들목|IC\s*에서.*(방면|출구|진출)/i;

function mergeRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + 1) {
      if (end > last[1]) last[1] = end;
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  const str = String(value).trim();
  return str === 'null' ? '' : str;
}

function sanitizeApiKey(rawKey) {
  let cleaned = String(rawKey ?? '').trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/^serviceKey=/i.test(cleaned)) {
    cleaned = cleaned.slice('serviceKey='.length);
  }
  return cleaned.replace(/\s+/g, '');
}

function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function buildKeyCandidates(rawKey) {
  const cleaned = sanitizeApiKey(rawKey);
  const list = [];
  const pushUnique = (val) => {
    if (val && !list.includes(val)) list.push(val);
  };

  if (cleaned.includes('%')) {
    pushUnique(cleaned);
    pushUnique(encodeURIComponent(decodeURIComponentSafe(cleaned)));
    pushUnique(decodeURIComponentSafe(cleaned));
  } else {
    pushUnique(encodeURIComponent(cleaned));
    pushUnique(cleaned);
  }

  return list;
}

function buildApiUrl(endpoint, encodedServiceKey, pageNo, extraParams = {}) {
  const params = new URLSearchParams({
    pageNo: String(pageNo),
    numOfRows: String(NUM_OF_ROWS),
    dataType: 'JSON',
    ...extraParams,
  });
  return `${endpoint}?serviceKey=${encodedServiceKey}&${params.toString()}`;
}

async function requestSinglePage(endpoint, encodedKey, pageNo, extraParams, maxRetries) {
  const url = buildApiUrl(endpoint, encodedKey, pageNo, extraParams);
  let lastErr;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CT-NACS-MAP-Worker/1.0',
        },
        signal: AbortSignal.timeout(22000),
      });

      const text = await res.text();
      if (!res.ok) {
        const snippet = text.slice(0, 200).replace(/\s+/g, ' ');
        const err = new Error(
          `HTTP ${res.status} ${res.statusText}${snippet ? ` - ${snippet}` : ''}`,
        );
        err.status = res.status;
        err.noRetry = res.status === 401 || res.status === 403;
        throw err;
      }

      const data = JSON.parse(text);
      if (data.resultCode && data.resultCode !== '00') {
        throw new Error(`API error ${data.resultCode}: ${data.resultMsg ?? 'Unknown error'}`);
      }

      const itemsRaw = data.items?.item ?? [];
      const items = Array.isArray(itemsRaw) ? itemsRaw : itemsRaw ? [itemsRaw] : [];
      const totalCount = Number(data.totalCount ?? 0);

      return { items, totalCount };
    } catch (err) {
      lastErr = err;
      if (err?.noRetry || attempt >= maxRetries) {
        break;
      }
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }

  throw lastErr;
}

async function fetchEvChargerPage(endpoint, rawKey, pageNo, extraParams = {}, maxRetries = 2) {
  const candidates = buildKeyCandidates(rawKey);
  let lastErr;

  for (const candidateKey of candidates) {
    try {
      return await requestSinglePage(endpoint, candidateKey, pageNo, extraParams, maxRetries);
    } catch (err) {
      lastErr = err;
      const isKeyRegErr =
        err?.status === 403 && String(err.message).includes('SERVICE_KEY_IS_NOT_REGISTERED_ERROR');
      if (!isKeyRegErr) {
        break;
      }
    }
  }

  throw new Error(`Page ${pageNo} failed: ${lastErr?.message ?? 'Unknown error'}`);
}

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') ?? '';
  const allowedOrigin = (env.ALLOWED_ORIGIN ?? '').trim();
  const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
  const matched =
    origin && ((allowedOrigin && origin === allowedOrigin) || isLocal) ? origin : '';

  const headers = {
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Tesla-Session',
    Vary: 'Origin',
  };
  if (matched) {
    headers['Access-Control-Allow-Origin'] = matched;
  }
  return headers;
}

function getNcpHeaders(env) {
  const id = (env.NCP_CLIENT_ID ?? '').trim();
  const secret = (env.NCP_CLIENT_SECRET ?? '').trim();
  if (!id || !secret) return null;
  return {
    'x-ncp-apigw-api-key-id': id,
    'x-ncp-apigw-api-key': secret,
    Accept: 'application/json',
  };
}

function getNaverSearchHeaders(env) {
  const id = (env.NAVER_SEARCH_CLIENT_ID ?? '').trim();
  const secret = (env.NAVER_SEARCH_CLIENT_SECRET ?? '').trim();
  if (!id || !secret) return null;
  return {
    'X-NCP-APIGW-API-KEY-ID': id,
    'X-NCP-APIGW-API-KEY': secret,
    Accept: 'application/json',
  };
}

function stripHtmlEntities(raw) {
  return normalizeText(raw)
    .replace(/<[^>]*>/g, '')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .trim();
}

function isValidKoreaCoord(lat, lng) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lng >= 124 &&
    lng <= 133 &&
    lat >= 32 &&
    lat <= 39.5
  );
}

function parseLngLatPair(raw) {
  const parts = String(raw ?? '')
    .trim()
    .split(',');
  if (parts.length !== 2) return null;
  const lng = Number(parts[0].trim());
  const lat = Number(parts[1].trim());
  if (!isValidKoreaCoord(lat, lng)) return null;
  return {
    lng,
    lat,
    text: `${lng.toFixed(6)},${lat.toFixed(6)}`,
  };
}

function formatReverseGeocodeLabel(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return { label: '', roadAddress: '', jibunAddress: '' };
  }

  const buildAddr = (entry) => {
    if (!entry) return '';
    const region = entry.region ?? {};
    const land = entry.land ?? {};
    const areaTokens = [
      normalizeText(region.area1?.name),
      normalizeText(region.area2?.name),
      normalizeText(region.area3?.name),
    ];
    const roadName = normalizeText(land.name);
    const num1 = normalizeText(land.number1);
    const num2 = normalizeText(land.number2);
    const numPart = num1 && num2 ? `${num1}-${num2}` : num1;
    const building = normalizeText(land.addition0?.value);

    const tokens = [];
    for (const token of [...areaTokens, roadName, numPart]) {
      if (token && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
    const base = tokens.join(' ');
    if (building && base && !base.includes(building)) {
      return `${base} (${building})`;
    }
    return base || building;
  };

  const roadEntry = results.find((r) => r?.name === 'roadaddr');
  const jibunEntry = results.find((r) => r?.name === 'addr');
  const roadAddress = buildAddr(roadEntry);
  const jibunAddress = buildAddr(jibunEntry);
  return {
    label: roadAddress || jibunAddress || '',
    roadAddress,
    jibunAddress,
  };
}

function jsonResponse(payload, status, request, env, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...getCorsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

function extractChargerState(item) {
  return {
    stat: normalizeText(item.stat) || '0',
    statUpdDt: normalizeText(item.statUpdDt),
    lastTsdt: normalizeText(item.lastTsdt),
    lastTedt: normalizeText(item.lastTedt),
    nowTsdt: normalizeText(item.nowTsdt),
  };
}

function pickNewerText(a, b) {
  if (a && b) return a >= b ? a : b;
  return a || b || '';
}

function mergeChargerRecords(prev, incoming) {
  if (!prev) return incoming;
  if (!incoming) return prev;
  const prevUpd = prev.statUpdDt || '';
  const nextUpd = incoming.statUpdDt || '';
  const keepPrev = Boolean(prevUpd && nextUpd && nextUpd < prevUpd);
  const winningStat = keepPrev ? prev.stat : incoming.stat || prev.stat || '0';
  const winningUpd = keepPrev ? prevUpd : nextUpd || prevUpd;
  const nowTsdt = winningStat === '3' ? pickNewerText(prev.nowTsdt, incoming.nowTsdt) : '';
  return {
    stat: winningStat,
    statUpdDt: winningUpd,
    lastTsdt: pickNewerText(prev.lastTsdt, incoming.lastTsdt),
    lastTedt: pickNewerText(prev.lastTedt, incoming.lastTedt),
    nowTsdt,
  };
}

function recomputeStationCounts(stationEntry) {
  let availableCount = 0;
  let chargingCount = 0;
  for (const ch of Object.values(stationEntry.chargers ?? {})) {
    if (ch?.stat === '2') availableCount += 1;
    if (ch?.stat === '3') chargingCount += 1;
  }
  stationEntry.availableCount = availableCount;
  stationEntry.chargingCount = chargingCount;
}

async function getMasterIndex(env) {
  const cached = await env.STATUS_KV.get(KV_MASTER_INDEX_KEY, { type: 'json' });
  const cachedTs = cached?.updatedAt ? Date.parse(cached.updatedAt) : Number.NaN;
  if (
    cached &&
    Array.isArray(cached.statIds) &&
    cached.statIds.length > 0 &&
    Number.isFinite(cachedTs) &&
    Date.now() - cachedTs < MASTER_TTL_MS
  ) {
    return cached;
  }

  const masterUrl = (env.MASTER_JSON_URL ?? '').trim();
  if (!masterUrl) {
    return cached ?? { updatedAt: new Date().toISOString(), statIds: [], seedStations: {} };
  }

  const sep = masterUrl.includes('?') ? '&' : '?';
  const res = await fetch(`${masterUrl}${sep}t=${Date.now()}`, {
    headers: { Accept: 'application/json', 'User-Agent': 'CT-NACS-MAP-Worker/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    if (cached) return cached;
    throw new Error(`Master JSON fetch failed: HTTP ${res.status}`);
  }

  const data = await res.json();
  const statIds = [];
  const seedStations = {};

  for (const st of data.stations ?? []) {
    if (st.hasLiveStatus === false || !st.statId) continue;
    const statId = normalizeText(st.statId);
    if (!statId) continue;
    statIds.push(statId);

    const chargers = {};
    for (const ch of st.chargers ?? []) {
      const chgerId = normalizeText(ch.chgerId);
      if (!chgerId) continue;
      chargers[chgerId] = extractChargerState(ch);
    }

    const entry = {
      availableCount: 0,
      chargingCount: 0,
      chargers,
    };
    recomputeStationCounts(entry);
    seedStations[statId] = entry;
  }

  const nextIndex = {
    updatedAt: new Date().toISOString(),
    statIds,
    seedStations,
  };
  await env.STATUS_KV.put(KV_MASTER_INDEX_KEY, JSON.stringify(nextIndex));
  return nextIndex;
}

async function runSync(env) {
  const apiKey = (env.DATA_GO_KR_API_KEY ?? '').trim();
  if (!apiKey) {
    return { ok: false, configured: false };
  }

  const masterIndex = await getMasterIndex(env);
  const existing = await env.STATUS_KV.get(KV_SNAPSHOT_KEY, { type: 'json' });

  const stations = {};
  for (const statId of masterIndex.statIds) {
    const seed = masterIndex.seedStations?.[statId] ?? { chargers: {} };
    const prev = existing?.stations?.[statId];
    const chargers = {};

    const allChgerIds = new Set([
      ...Object.keys(seed.chargers ?? {}),
      ...Object.keys(prev?.chargers ?? {}),
    ]);
    for (const chgerId of allChgerIds) {
      chargers[chgerId] = prev?.chargers?.[chgerId] ?? seed.chargers?.[chgerId];
    }

    stations[statId] = {
      availableCount: 0,
      chargingCount: 0,
      chargers,
    };
  }

  let periodMatched = 0;
  const applyPeriodItems = (items) => {
    for (const item of items) {
      const statId = normalizeText(item.statId);
      const chgerId = normalizeText(item.chgerId);
      if (!statId || !chgerId || !stations[statId]) continue;
      const prev = stations[statId].chargers[chgerId];
      if (!prev) continue;

      const nextStat = normalizeText(item.stat) || '0';
      const nextUpd = normalizeText(item.statUpdDt);
      stations[statId].chargers[chgerId] = mergeChargerRecords(prev, {
        stat: nextStat,
        statUpdDt: nextUpd,
        lastTsdt: '',
        lastTedt: '',
        nowTsdt: '',
      });
      periodMatched += 1;
    }
  };

  try {
    const firstPage = await fetchEvChargerPage(
      STATUS_ENDPOINT,
      apiKey,
      1,
      { period: PERIOD_MINUTES },
      2,
    );
    applyPeriodItems(firstPage.items);

    const totalPages = Math.min(
      MAX_STATUS_PAGES,
      Math.max(1, Math.ceil(firstPage.totalCount / NUM_OF_ROWS)),
    );
    if (totalPages > 1) {
      const pageNumbers = Array.from({ length: totalPages - 1 }, (_, i) => i + 2);
      const pageResults = await Promise.allSettled(
        pageNumbers.map((pageNo) =>
          fetchEvChargerPage(STATUS_ENDPOINT, apiKey, pageNo, { period: PERIOD_MINUTES }, 1),
        ),
      );
      for (const res of pageResults) {
        if (res.status === 'fulfilled') {
          applyPeriodItems(res.value.items);
        } else {
          console.warn('period page warning:', res.reason?.message ?? res.reason);
        }
      }
    }
  } catch (err) {
    console.warn('period sync warning:', err?.message ?? err);
  }

  let batchSucceeded = 0;
  let nextCursor = 0;
  if (masterIndex.statIds.length > 0) {
    const total = masterIndex.statIds.length;
    const startCursor = Number.isInteger(existing?.batchCursor) ? existing.batchCursor % total : 0;
    const count = Math.min(BATCH_SIZE, total);
    const batch = [];
    for (let i = 0; i < count; i++) {
      batch.push(masterIndex.statIds[(startCursor + i) % total]);
    }
    nextCursor = (startCursor + count) % total;

    let idx = 0;
    const workers = Array.from({ length: Math.min(BATCH_CONCURRENCY, batch.length) }, async () => {
      while (idx < batch.length) {
        const statId = batch[idx++];
        try {
          const page = await fetchEvChargerPage(
            INFO_ENDPOINT,
            apiKey,
            1,
            { statId, numOfRows: '100' },
            1,
          );
          for (const item of page.items) {
            if (normalizeText(item.statId) !== statId) continue;
            const chgerId = normalizeText(item.chgerId);
            const prev = stations[statId].chargers[chgerId];
            if (!chgerId || !prev) continue;
            const nextState = extractChargerState(item);
            stations[statId].chargers[chgerId] = mergeChargerRecords(prev, nextState);
          }
          batchSucceeded += 1;
        } catch (err) {
          console.warn(`batch statId ${statId} failed:`, err?.message ?? err);
        }
      }
    });
    await Promise.all(workers);
  }

  for (const stationEntry of Object.values(stations)) {
    recomputeStationCounts(stationEntry);
  }

  const snapshot = {
    ok: true,
    updatedAt: new Date().toISOString(),
    stationCount: masterIndex.statIds.length,
    batchCursor: nextCursor,
    periodMatched,
    batchSucceeded,
    stations,
  };

  await env.STATUS_KV.put(KV_SNAPSHOT_KEY, JSON.stringify(snapshot));
  return snapshot;
}

async function fetchJsonFromCacheOrOrigin(cacheUrl, ttlSeconds, request, env, ctx, loader) {
  const cacheKey = new Request(cacheUrl);
  const cachedRes = await caches.default.match(cacheKey);
  if (cachedRes) {
    const body = await cachedRes.text();
    return new Response(body, {
      status: cachedRes.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': `public, max-age=${ttlSeconds}`,
        'X-Worker-Cache': 'HIT',
        ...getCorsHeaders(request, env),
      },
    });
  }

  const result = await loader();
  if (!result.ok) {
    return jsonResponse(result.payload, result.status, request, env, {
      'Cache-Control': 'no-store',
    });
  }

  const serialized = JSON.stringify(result.payload);
  ctx.waitUntil(
    caches.default.put(
      cacheKey,
      new Response(serialized, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${ttlSeconds}`,
        },
      }),
    ),
  );

  return new Response(serialized, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${ttlSeconds}`,
      'X-Worker-Cache': 'MISS',
      ...getCorsHeaders(request, env),
    },
  });
}

async function fetchNcpJson(url, ncpHeaders) {
  const res = await fetch(url, {
    headers: ncpHeaders,
    signal: AbortSignal.timeout(12000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { res, text, data };
}

const TESLA_AUTH_URL = 'https://auth.tesla.com/oauth2/v3/authorize';
const TESLA_TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const TESLA_DEFAULT_API_BASE = 'https://fleet-api.prd.na.vn.cloud.tesla.com';
const TESLA_SCOPE = 'openid offline_access vehicle_device_data';
const TESLA_ROUTE_SCOPE = 'vehicle_cmds';
const TESLA_ROUTE_REPLACE = 0;
const TESLA_ROUTE_APPEND = 2;
// Space adjacent navigation commands so the vehicle has time to apply each stop.
const TESLA_ROUTE_STOP_DELAY_MS = 10000;
const TESLA_STATE_PREFIX = 'tesla_oauth_state:';
const TESLA_SESSION_PREFIX = 'tesla_session:';
const TESLA_PARTNER_REG_PREFIX = 'tesla_partner_registered:';
const TESLA_STATE_TTL_SECONDS = 600;
const TESLA_SESSION_TTL_SECONDS = 2592000;
const MILE_TO_KM = 1.60934;

function randomHex(byteLength = 24) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function getTeslaConfig(env, requestUrl) {
  const clientId = (env.TESLA_CLIENT_ID ?? '').trim();
  const clientSecret = (env.TESLA_CLIENT_SECRET ?? '').trim();
  const publicKeyPem = (env.TESLA_PUBLIC_KEY_PEM ?? '').trim();
  const redirectUri =
    (env.TESLA_REDIRECT_URI ?? '').trim() || `${requestUrl.origin}/tesla/callback`;
  const appRedirectUrl =
    (env.TESLA_APP_REDIRECT_URL ?? '').trim() ||
    'https://mhsong282828221212123123123.github.io/CT-NACS-MAP/';
  return {
    clientId,
    clientSecret,
    publicKeyPem,
    redirectUri,
    appRedirectUrl,
    configured: Boolean(clientId && clientSecret),
    publicKeyConfigured: Boolean(publicKeyPem),
    routeConfigured: Boolean(clientId && clientSecret),
  };
}

function isAllowedReturnUrl(rawUrl, env) {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    const allowedOrigin = (env.ALLOWED_ORIGIN ?? '').trim();
    if (allowedOrigin && parsed.origin === allowedOrigin) return true;
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(parsed.origin);
  } catch {
    return false;
  }
}

function appendHashParam(baseUrl, key, value) {
  const cleanBase = String(baseUrl).split('#')[0];
  return `${cleanBase}#${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

async function loadValidTeslaSession(env, sessionId, requestUrl) {
  if (!sessionId || !env.STATUS_KV || !/^[a-f0-9]{16,128}$/i.test(sessionId)) {
    return null;
  }
  const session = await env.STATUS_KV.get(`${TESLA_SESSION_PREFIX}${sessionId}`, { type: 'json' });
  if (!session || !session.accessToken) return null;

  const expiresAt = Number(session.expiresAt ?? 0);
  if (Number.isFinite(expiresAt) && Date.now() < expiresAt - 60000) {
    return session;
  }

  const { clientId, configured } = getTeslaConfig(env, requestUrl);
  if (!session.refreshToken || !configured || !clientId) {
    return Date.now() < expiresAt ? session : null;
  }

  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: session.refreshToken,
    });
    const res = await fetch(TESLA_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) {
      return null;
    }
    const expiresInSec = Math.max(60, Number(data.expires_in ?? 28800));
    const updated = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || session.refreshToken,
      expiresAt: Date.now() + expiresInSec * 1000,
      apiBase: session.apiBase || TESLA_DEFAULT_API_BASE,
      scope: typeof data.scope === 'string' ? data.scope : session.scope,
    };
    await env.STATUS_KV.put(`${TESLA_SESSION_PREFIX}${sessionId}`, JSON.stringify(updated), {
      expirationTtl: TESLA_SESSION_TTL_SECONDS,
    });
    return updated;
  } catch {
    return null;
  }
}

async function registerTeslaPartnerAccount(env, requestUrl, apiBase = TESLA_DEFAULT_API_BASE) {
  const cfg = getTeslaConfig(env, requestUrl);
  if (!cfg.configured || !cfg.publicKeyConfigured) {
    return {
      ok: false,
      status: 400,
      domain: requestUrl.hostname,
      error: 'TESLA_CLIENT_ID, TESLA_CLIENT_SECRET, and TESLA_PUBLIC_KEY_PEM are required',
    };
  }

  try {
    const tokenBody = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: TESLA_SCOPE,
      audience: apiBase,
    });
    const tokenRes = await fetch(TESLA_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: tokenBody.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const tokenData = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenData?.access_token) {
      return {
        ok: false,
        status: tokenRes.status,
        domain: requestUrl.hostname,
        error: tokenData?.error_description || tokenData?.error || `Partner token HTTP ${tokenRes.status}`,
      };
    }

    const regRes = await fetch(`${apiBase}/api/1/partner_accounts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ domain: requestUrl.hostname }),
      signal: AbortSignal.timeout(15000),
    });
    const regText = await regRes.text();
    let regData = null;
    try {
      regData = JSON.parse(regText);
    } catch {
      regData = null;
    }

    if (!regRes.ok) {
      return {
        ok: false,
        status: regRes.status,
        domain: requestUrl.hostname,
        error: regData?.error || regData?.error_description || regText.slice(0, 300),
      };
    }

    if (env.STATUS_KV) {
      await env.STATUS_KV.put(`${TESLA_PARTNER_REG_PREFIX}${apiBase}`, new Date().toISOString()).catch(
        () => {},
      );
    }

    return {
      ok: true,
      status: regRes.status,
      domain: requestUrl.hostname,
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      domain: requestUrl.hostname,
      error: err?.message ?? 'Partner registration request failed',
    };
  }
}

async function teslaApiFetch(session, env, sessionId, apiPath, init = {}, requestUrl = null) {
  const baseUrl = session.apiBase || TESLA_DEFAULT_API_BASE;
  const doCall = async (host) => {
    const res = await fetch(`${host}${apiPath}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${session.accessToken}`,
        Accept: 'application/json',
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { res, text, data, host };
  };

  let result = await doCall(baseUrl);
  if (result.res.status === 421) {
    const regionCall = await doCall(
      baseUrl === TESLA_DEFAULT_API_BASE
        ? 'https://fleet-api.prd.eu.vn.cloud.tesla.com'
        : TESLA_DEFAULT_API_BASE,
    );
    const regionHost =
      regionCall.data?.response?.fleet_api_base_url || result.data?.response?.fleet_api_base_url;
    let nextHost = '';
    if (
      typeof regionHost === 'string' &&
      /^https:\/\/fleet-api\.prd\.[a-z0-9.-]+\.cloud\.tesla\.com$/i.test(regionHost.trim())
    ) {
      nextHost = regionHost.trim();
    } else {
      const userRegionRes = await fetch(`${baseUrl}/api/1/users/region`, {
        headers: {
          Authorization: `Bearer ${session.accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10000),
      }).catch(() => null);
      const userRegionJson = userRegionRes ? await userRegionRes.json().catch(() => null) : null;
      const candidateHost = userRegionJson?.response?.fleet_api_base_url;
      if (
        typeof candidateHost === 'string' &&
        /^https:\/\/fleet-api\.prd\.[a-z0-9.-]+\.cloud\.tesla\.com$/i.test(candidateHost.trim())
      ) {
        nextHost = candidateHost.trim();
      }
    }
    if (nextHost && nextHost !== baseUrl) {
      session.apiBase = nextHost;
      if (env.STATUS_KV && sessionId) {
        await env.STATUS_KV.put(`${TESLA_SESSION_PREFIX}${sessionId}`, JSON.stringify(session), {
          expirationTtl: TESLA_SESSION_TTL_SECONDS,
        });
      }
      result = await doCall(nextHost);
    }
  }

  if (
    !result.res.ok &&
    requestUrl &&
    (result.res.status === 412 ||
      /must be registered in the current region/i.test(String(result.data?.error || result.text || '')))
  ) {
    const reg = await registerTeslaPartnerAccount(env, requestUrl, result.host);
    if (reg.ok) {
      result = await doCall(result.host);
    }
  }

  return result;
}

async function handleTeslaRouteShare(request, env, url) {
  const respond = (payload, status = 200) =>
    jsonResponse(payload, status, request, env, { 'Cache-Control': 'no-store' });
  const sessionId = normalizeText(request.headers.get('X-Tesla-Session'));
  const session = await loadValidTeslaSession(env, sessionId, url);
  if (!session) {
    return respond({ ok: false, code: 'reconnect', error: 'Tesla 계정을 다시 연결해 주세요.' }, 401);
  }
  if (!session.scope?.split(/\s+/).includes(TESLA_ROUTE_SCOPE)) {
    return respond({
      ok: false, code: 'reconnect',
      error: 'Tesla 계정을 다시 연결하고 차량 명령 권한에 동의해 주세요.',
    }, 403);
  }
  const body = await request.json().catch(() => null);
  const { vin, points } = body ?? {};
  if (typeof vin !== 'string' || !/^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ||
      !Array.isArray(points) || points.length < 2 || points.length > 4 ||
      points.some((p) => !p || !isValidKoreaCoord(p.lat, p.lng) ||
        typeof p.label !== 'string' || !p.label.trim() || p.label.length > 180)) {
    return respond({ ok: false, error: '차량과 경유지·도착지를 다시 확인해 주세요.' }, 400);
  }

  let signedVehicle = null;
  let acceptedCount = 0;
  const errorResponse = (message, status, code) => respond({
    ok: false,
    ...(code ? { code } : {}),
    acceptedCount,
    error: acceptedCount
      ? `${points.length}개 지점 중 ${acceptedCount}개만 Tesla가 수락했습니다. 차량 내비를 확인해 주세요. ${message}`
      : message,
  }, status);

  try {
    for (const [index, point] of points.entries()) {
      const order = index === 0 ? TESLA_ROUTE_REPLACE : TESLA_ROUTE_APPEND;
      let result;
      let status;
      if (signedVehicle) {
        result = (await signedVehicle.navigation_gps_request(point.lat, point.lng, order))?.response;
      } else {
        const call = await teslaApiFetch(session, env, sessionId,
          `/api/1/vehicles/${vin}/command/navigation_gps_request`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lat: point.lat, lon: point.lng, order }),
          });
        status = call.res.status;
        if (status === 401 || /(?:insufficient|missing).{0,30}scope|vehicle_cmds/i.test(call.text)) {
          return errorResponse('Tesla 계정을 다시 연결하고 차량 명령 권한에 동의해 주세요.', 403, 'reconnect');
        }
        if (call.res.ok) result = call.data?.response;
        if (result?.result !== true && /vehicle command protocol required|signed command required/i.test(call.text)) {
          const privateKey = env.TESLA_PRIVATE_KEY_PEM?.trim();
          const publicKey = env.TESLA_PUBLIC_KEY_PEM?.trim();
          if (!privateKey || !publicKey) {
            return errorResponse('이 차량의 경로 전송에는 서버 서명 키와 Tesla 가상 키 등록이 필요합니다.', 503);
          }
          signedVehicle = createSignedRouteVehicle(
            { ...session, apiBase: call.host }, privateKey, publicKey, vin,
          );
          result = (await signedVehicle.navigation_gps_request(point.lat, point.lng, order))?.response;
        }
      }
      if (result?.result !== true) {
        if (status === 408 || /asleep|offline|unavailable/i.test(normalizeText(result?.reason))) {
          return errorResponse('차량이 오프라인이거나 절전 상태입니다. 차량을 깨운 뒤 다시 시도해 주세요.', 409);
        }
        return errorResponse('Tesla가 이 지점을 수락하지 않았습니다. 차량 연결과 가상 키를 확인해 주세요.', 502);
      }

      acceptedCount += 1;
      if (acceptedCount < points.length) {
        await new Promise((resolve) => setTimeout(resolve, TESLA_ROUTE_STOP_DELAY_MS));
      }
    }
    return respond({ ok: true, waypointCount: points.length - 1 });
  } catch {
    return errorResponse('전송 결과가 불확실합니다. 재시도 전에 차량 내비를 확인해 주세요.', 502);
  }
}

const ROUTE_MAP_URL = 'https://mhsong282828221212123123123.github.io/CT-NACS-MAP/';
const SHARE_ROUTE_KV_PREFIX = 'route_share:';
const SHARE_ROUTE_TTL_SECONDS = 90 * 24 * 60 * 60;
const BASE62_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function escapeHtml(value) {
  const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function parseSharePoint(value) {
  const raw = decodeURIComponentSafe(normalizeText(value));
  const parts = raw.split(',');
  if (parts.length !== 2) return null;
  const latStr = parts[0].trim();
  const lngStr = parts[1].trim();
  if (!latStr || !lngStr) return null;
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (!isValidKoreaCoord(lat, lng)) return null;
  return { lat, lng, formatted: `${lat.toFixed(5)},${lng.toFixed(5)}` };
}

function normalizeShareWaypoints(rawList) {
  if (!Array.isArray(rawList)) return [];
  const normalized = [];
  for (const item of rawList.slice(0, 3)) {
    const raw = decodeURIComponentSafe(normalizeText(item));
    const firstComma = raw.indexOf(',');
    const secondComma = firstComma >= 0 ? raw.indexOf(',', firstComma + 1) : -1;
    if (firstComma < 0 || secondComma < 0) continue;
    const thirdComma = raw.indexOf(',', secondComma + 1);

    const latStr = raw.slice(0, firstComma).trim();
    const lngStr = raw.slice(firstComma + 1, secondComma).trim();
    if (!latStr || !lngStr) continue;
    const lat = Number(latStr);
    const lng = Number(lngStr);
    if (!isValidKoreaCoord(lat, lng)) continue;

    const statId = (thirdComma >= 0
      ? raw.slice(secondComma + 1, thirdComma)
      : raw.slice(secondComma + 1)
    )
      .trim()
      .slice(0, 40);
    const label = (thirdComma >= 0 ? raw.slice(thirdComma + 1) : '')
      .trim()
      .slice(0, 100);

    normalized.push(`${lat.toFixed(5)},${lng.toFixed(5)},${statId},${label}`);
  }
  return normalized;
}

function buildRouteMapUrlFromData({ rs, rsn, rg, rgn, ro, rw }) {
  const queryParts = [
    'route=1',
    `rs=${rs}`,
    `rsn=${encodeURIComponent(rsn)}`,
    `rg=${rg}`,
    `rgn=${encodeURIComponent(rgn)}`,
    `ro=${encodeURIComponent(ro)}`,
  ];
  for (const stop of rw ?? []) {
    queryParts.push(`rw=${encodeURIComponent(stop)}`);
  }
  return `${ROUTE_MAP_URL}?${queryParts.join('&')}`;
}

async function computeShortRouteId(canonicalJson) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson));
  const bytes = new Uint8Array(digest);
  let id = '';
  for (let i = 0; i < 10; i++) {
    id += BASE62_ALPHABET[bytes[i] % BASE62_ALPHABET.length];
  }
  return id;
}

function routeShareErrorHtmlResponse(status, heading, detail, isHead) {
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Disposition': 'inline',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (isHead) {
    return new Response(null, { status, headers });
  }
  const safeHeading = escapeHtml(heading);
  const safeDetail = escapeHtml(detail);
  const safeMapUrl = escapeHtml(ROUTE_MAP_URL);
  return new Response(`<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeHeading} · CT NACS 충전지도</title>
<style>
body{margin:0;padding:24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;box-sizing:border-box}
main{max-width:420px;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:24px;text-align:center}
h1{font-size:18px;margin:0 0 10px}
p{font-size:14px;line-height:1.5;color:#cbd5e1;margin:0 0 20px}
a{display:inline-block;padding:10px 18px;border-radius:8px;background:#3b82f6;color:#fff;text-decoration:none;font-weight:600;font-size:14px}
</style>
</head>
<body>
<main><h1>${safeHeading}</h1><p>${safeDetail}</p><a href="${safeMapUrl}">CT NACS 충전지도로 이동</a></main>
</body>
</html>`, { status, headers });
}

const PREVIEW_BOT_UA_RE =
  /kakaotalk-scrap|facebookexternalhit|twitterbot|slackbot|discordbot|telegrambot|whatsapp|linkedinbot|applebot|yeti|googlebot|bingbot|daum|preview|crawler|spider/i;

function routeShareHtmlResponse(request, mapHref, start, goal, stopCount, canonicalShareHref, isHead) {
  const userAgent = request.headers.get('User-Agent') ?? '';
  if (!isHead && !PREVIEW_BOT_UA_RE.test(userAgent)) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: mapHref,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        Vary: 'User-Agent',
      },
    });
  }

  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Disposition': 'inline',
    'Cache-Control': 'public, max-age=300',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'User-Agent',
  };
  if (isHead) {
    return new Response(null, { status: 200, headers });
  }

  const title = escapeHtml(`CT NACS 충전지도 · ${goal}`);
  const description = escapeHtml(`${start} → ${goal}${stopCount ? ` · 경유 ${stopCount}곳` : ''}`);
  const image = escapeHtml(new URL('icon-512.png', ROUTE_MAP_URL).href);
  const safeMapHref = escapeHtml(mapHref);
  const safeCanonical = escapeHtml(canonicalShareHref);

  return new Response(`<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="CT NACS 충전지도">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${image}">
<meta property="og:url" content="${safeCanonical}">
<meta name="twitter:card" content="summary">
<meta http-equiv="refresh" content="0;url=${safeMapHref}">
</head>
<body>
<main><h1>${title}</h1><p>${description}</p><a id="route" href="${safeMapHref}">지도에서 경로 열기</a></main>
<script>location.replace(document.getElementById('route').href);</script>
</body>
</html>`, { status: 200, headers });
}

async function handleCreateShortRoute(request, env, url) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ ok: false, error: '올바른 JSON 요청이 아닙니다.' }, 400, request, env);
  }

  const startPoint = parseSharePoint(body?.rs);
  const goalPoint = parseSharePoint(body?.rg);
  if (!startPoint || !goalPoint) {
    return jsonResponse(
      { ok: false, error: '유효한 출발지·도착지 좌표가 필요합니다.' },
      400,
      request,
      env,
    );
  }

  if (!env.STATUS_KV) {
    return jsonResponse({ ok: false, error: 'STATUS_KV not configured' }, 503, request, env);
  }

  const rawOption = normalizeText(body?.ro);
  const ro = ALLOWED_ROUTE_OPTIONS.has(rawOption) ? rawOption : 'traoptimal';
  const rsn = decodeURIComponentSafe(normalizeText(body?.rsn)).slice(0, 100) || '출발지';
  const rgn = decodeURIComponentSafe(normalizeText(body?.rgn)).slice(0, 100) || '도착지';
  const rw = normalizeShareWaypoints(body?.rw);

  const payload = {
    rs: startPoint.formatted,
    rsn,
    rg: goalPoint.formatted,
    rgn,
    ro,
    rw,
  };
  const canonicalJson = JSON.stringify(payload);
  const id = await computeShortRouteId(canonicalJson);
  await env.STATUS_KV.put(`${SHARE_ROUTE_KV_PREFIX}${id}`, canonicalJson, {
    expirationTtl: SHARE_ROUTE_TTL_SECONDS,
  });

  const mapUrl = buildRouteMapUrlFromData(payload);
  return jsonResponse(
    {
      ok: true,
      id,
      url: `${url.origin}/r/${id}`,
      mapUrl,
    },
    200,
    request,
    env,
    { 'Cache-Control': 'no-store' },
  );
}

async function handleShortRouteRedirect(request, env, url, id) {
  const isHead = request.method === 'HEAD';
  const wantsJson = url.searchParams.get('format') === 'json';
  if (!env.STATUS_KV) {
    if (wantsJson) {
      return jsonResponse({ ok: false, error: 'STATUS_KV not configured' }, 503, request, env);
    }
    return routeShareErrorHtmlResponse(
      503,
      '공유 경로를 불러올 수 없습니다',
      '일시적인 서버 설정 오류입니다. 잠시 후 다시 시도해 주세요.',
      isHead,
    );
  }

  const stored = await env.STATUS_KV.get(`${SHARE_ROUTE_KV_PREFIX}${id}`, { type: 'json' }).catch(
    () => null,
  );
  const startPoint = stored ? parseSharePoint(stored.rs) : null;
  const goalPoint = stored ? parseSharePoint(stored.rg) : null;
  if (!stored || !startPoint || !goalPoint) {
    if (wantsJson) {
      return jsonResponse(
        { ok: false, error: '공유된 경로를 찾을 수 없습니다.' },
        404,
        request,
        env,
        { 'Cache-Control': 'no-store' },
      );
    }
    return routeShareErrorHtmlResponse(
      404,
      '공유된 경로를 찾을 수 없습니다',
      '공유 링크가 만료되었거나 주소가 올바르지 않습니다.',
      isHead,
    );
  }

  const normalized = {
    rs: startPoint.formatted,
    rsn: normalizeText(stored.rsn).slice(0, 100) || '출발지',
    rg: goalPoint.formatted,
    rgn: normalizeText(stored.rgn).slice(0, 100) || '도착지',
    ro: ALLOWED_ROUTE_OPTIONS.has(stored.ro) ? stored.ro : 'traoptimal',
    rw: normalizeShareWaypoints(stored.rw),
  };
  if (wantsJson) {
    return jsonResponse(
      {
        ok: true,
        id,
        ...normalized,
      },
      200,
      request,
      env,
      { 'Cache-Control': 'public, max-age=300' },
    );
  }

  const mapUrl = buildRouteMapUrlFromData(normalized);
  return routeShareHtmlResponse(
    request,
    mapUrl,
    normalized.rsn,
    normalized.rgn,
    normalized.rw.length,
    `${url.origin}/r/${id}`,
    isHead,
  );
}

function routeSharePreview(request, url) {
  const isHead = request.method === 'HEAD';
  const params = url.searchParams;
  const startPoint = parseSharePoint(params.get('rs'));
  const goalPoint = parseSharePoint(params.get('rg'));
  if (params.get('route') !== '1' || !startPoint || !goalPoint) {
    return routeShareErrorHtmlResponse(
      400,
      '경로가 올바르지 않습니다',
      '공유 링크 일부가 잘렸거나 형식이 올바르지 않습니다.',
      isHead,
    );
  }

  const rawOption = normalizeText(params.get('ro'));
  const ro = ALLOWED_ROUTE_OPTIONS.has(rawOption) ? rawOption : 'traoptimal';
  const start = decodeURIComponentSafe(normalizeText(params.get('rsn'))).slice(0, 100) || '출발지';
  const goal = decodeURIComponentSafe(normalizeText(params.get('rgn'))).slice(0, 100) || '도착지';
  const stops = normalizeShareWaypoints(params.getAll('rw'));
  const mapUrl = buildRouteMapUrlFromData({
    rs: startPoint.formatted,
    rsn: start,
    rg: goalPoint.formatted,
    rgn: goal,
    ro,
    rw: stops,
  });

  const share = new URL('/share/route', url);
  share.search = new URL(mapUrl).search;
  return routeShareHtmlResponse(request, mapUrl, start, goal, stops.length, share.href, isHead);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: getCorsHeaders(request, env) });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, request, env);
    }

    try {
      const url = new URL(request.url);
      if (
        request.method === 'POST' &&
        url.pathname !== '/tesla/disconnect' &&
        url.pathname !== '/tesla/share-route' &&
        url.pathname !== '/share/route'
      ) {
        return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, request, env);
      }
      if (url.pathname === '/share/route' && request.method === 'POST') {
        return await handleCreateShortRoute(request, env, url);
      }
      if (url.pathname === '/share/route') return routeSharePreview(request, url);

      const shortMatch = url.pathname.match(/^\/r\/([0-9A-Za-z]{6,24})\/?$/);
      if (shortMatch && (request.method === 'GET' || request.method === 'HEAD')) {
        return await handleShortRouteRedirect(request, env, url, shortMatch[1]);
      }

      const apiKey = (env.DATA_GO_KR_API_KEY ?? '').trim();
      const ncpHeaders = getNcpHeaders(env);
      const naverSearchHeaders = getNaverSearchHeaders(env);

      if (url.pathname === '/' || url.pathname === '/health') {
        const snapshot = env.STATUS_KV
          ? await env.STATUS_KV.get(KV_SNAPSHOT_KEY, { type: 'json' }).catch(() => null)
          : null;
        return jsonResponse(
          {
            ok: true,
            configured: Boolean(apiKey),
            routeSharePreview: true,
            routeShortShare: Boolean(env.STATUS_KV),
            ncpConfigured: Boolean(ncpHeaders),
            naverSearchConfigured: Boolean(naverSearchHeaders),
            updatedAt: snapshot?.updatedAt ?? null,
            stationCount: snapshot?.stationCount ?? 0,
          },
          200,
          request,
          env,
          { 'Cache-Control': 'no-store' },
        );
      }

      if (url.pathname === '/route') {
        if (!ncpHeaders) {
          return jsonResponse(
            { ok: false, error: 'NCP Maps credentials not configured' },
            503,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const start = parseLngLatPair(url.searchParams.get('start'));
        const goal = parseLngLatPair(url.searchParams.get('goal'));
        if (!start || !goal) {
          return jsonResponse(
            { ok: false, error: 'Invalid start or goal coordinates' },
            400,
            request,
            env,
          );
        }

        const rawOption = normalizeText(url.searchParams.get('option')) || 'traoptimal';
        if (!ALLOWED_ROUTE_OPTIONS.has(rawOption)) {
          return jsonResponse({ ok: false, error: 'Invalid route option' }, 400, request, env);
        }

        const rawWaypoints = normalizeText(url.searchParams.get('waypoints'));
        const waypointTexts = [];
        if (rawWaypoints) {
          const parts = rawWaypoints.split('|').filter(Boolean);
          if (parts.length > 5) {
            return jsonResponse(
              { ok: false, error: '경유지는 최대 5개까지 지원됩니다.' },
              400,
              request,
              env,
            );
          }
          for (const part of parts) {
            const parsed = parseLngLatPair(part);
            if (!parsed) {
              return jsonResponse({ ok: false, error: 'Invalid waypoint coordinates' }, 400, request, env);
            }
            waypointTexts.push(parsed.text);
          }
        }

        const cacheParams = new URLSearchParams({
          start: start.text,
          goal: goal.text,
          option: rawOption,
        });
        if (waypointTexts.length > 0) {
          cacheParams.set('waypoints', waypointTexts.join('|'));
        }

        return fetchJsonFromCacheOrOrigin(
          `https://cache.ct-nacs-status.local/v3/route?${cacheParams.toString()}`,
          ROUTE_CACHE_TTL_SECONDS,
          request,
          env,
          ctx,
          async () => {
            const upstreamParams = new URLSearchParams({
              start: start.text,
              goal: goal.text,
              option: rawOption,
            });
            if (waypointTexts.length > 0) {
              upstreamParams.set('waypoints', waypointTexts.join('|'));
            }

            const { res, text, data } = await fetchNcpJson(
              `${NCP_DIRECTIONS_ENDPOINT}?${upstreamParams.toString()}`,
              ncpHeaders,
            );

            if (!res.ok) {
              return {
                ok: false,
                status: res.status === 401 || res.status === 403 ? res.status : 502,
                payload: {
                  ok: false,
                  upstreamStatus: res.status,
                  error: data?.error?.message || data?.message || `Directions HTTP ${res.status}`,
                  detail: text.slice(0, 200),
                },
              };
            }

            if (!data || data.code !== 0) {
              return {
                ok: false,
                status: 400,
                payload: {
                  ok: false,
                  code: data?.code ?? null,
                  error: data?.message || '경로를 찾을 수 없습니다.',
                },
              };
            }

            const candidate =
              data.route?.[rawOption]?.[0] ?? Object.values(data.route ?? {})[0]?.[0];
            if (!candidate || !Array.isArray(candidate.path) || candidate.path.length < 2) {
              return {
                ok: false,
                status: 404,
                payload: { ok: false, error: '탐색된 도로 경로가 없습니다.' },
              };
            }

            const rawSummary = candidate.summary ?? {};
            const path = [];
            const indexMap = [];
            for (let i = 0; i < candidate.path.length; i++) {
              const pt = candidate.path[i];
              if (!Array.isArray(pt) || pt.length < 2) {
                indexMap.push(-1);
                continue;
              }
              const lng = Number(pt[0]);
              const lat = Number(pt[1]);
              if (!Number.isFinite(lng) || !Number.isFinite(lat)) {
                indexMap.push(-1);
                continue;
              }
              indexMap.push(path.length);
              path.push([Number(lng.toFixed(5)), Number(lat.toFixed(5))]);
            }

            const sections = [];
            if (Array.isArray(candidate.section)) {
              for (const sec of candidate.section) {
                const rawStart = Number(sec?.pointIndex);
                const rawCount = Number(sec?.pointCount);
                const name = normalizeText(sec?.name);
                if (
                  !Number.isInteger(rawStart) ||
                  !Number.isInteger(rawCount) ||
                  rawCount <= 0 ||
                  !name
                ) {
                  continue;
                }
                const clampedStart = Math.max(0, Math.min(rawStart, indexMap.length - 1));
                const clampedEnd = Math.max(
                  clampedStart,
                  Math.min(rawStart + rawCount - 1, indexMap.length - 1),
                );
                const mappedStart = indexMap[clampedStart];
                const mappedEnd = indexMap[clampedEnd];
                if (mappedStart >= 0 && mappedEnd >= mappedStart) {
                  sections.push({
                    pointIndex: mappedStart,
                    pointCount: mappedEnd - mappedStart + 1,
                    name,
                  });
                }
              }
            }

            const rawControlled = [];
            for (const sec of sections) {
              if (CONTROLLED_ACCESS_ROAD_RE.test(sec.name)) {
                rawControlled.push([sec.pointIndex, sec.pointIndex + sec.pointCount - 1]);
              }
            }

            if (Array.isArray(candidate.guide) && path.length > 0) {
              let enterIdx = -1;
              for (const g of candidate.guide) {
                const rawIdx = Number(g?.pointIndex);
                if (!Number.isInteger(rawIdx) || indexMap.length === 0) continue;
                const clamped = Math.max(0, Math.min(rawIdx, indexMap.length - 1));
                const mappedIdx = indexMap[clamped];
                if (mappedIdx < 0) continue;

                const gType = Number(g?.type);
                const instr = normalizeText(g?.instructions);
                const isEnter =
                  HIGHWAY_ENTER_GUIDE_TYPES.has(gType) ||
                  (HIGHWAY_ENTER_INSTR_RE.test(instr) && !/출구|진출/i.test(instr));
                const isExit =
                  !isEnter &&
                  (HIGHWAY_EXIT_GUIDE_TYPES.has(gType) ||
                    (HIGHWAY_EXIT_INSTR_RE.test(instr) && !/진입|분기점|JC/i.test(instr)));

                if (isEnter) {
                  if (enterIdx < 0) {
                    enterIdx = mappedIdx;
                  }
                } else if (isExit) {
                  if (enterIdx >= 0 && mappedIdx >= enterIdx) {
                    rawControlled.push([enterIdx, mappedIdx]);
                  }
                  enterIdx = -1;
                }
              }
              if (enterIdx >= 0) {
                rawControlled.push([enterIdx, path.length - 1]);
              }
            }

            const controlledRanges = mergeRanges(rawControlled);

            return {
              ok: true,
              payload: {
                ok: true,
                option: rawOption,
                summary: {
                  distance: Number(rawSummary.distance ?? 0),
                  duration: Number(rawSummary.duration ?? 0),
                  tollFare: Number(rawSummary.tollFare ?? 0),
                  bbox: Array.isArray(rawSummary.bbox) ? rawSummary.bbox : undefined,
                },
                path,
                sections,
                controlledRanges,
              },
            };
          },
        );
      }

      if (url.pathname === '/place-search') {
        if (!naverSearchHeaders && !ncpHeaders) {
          return jsonResponse(
            { ok: false, error: 'Search credentials not configured' },
            503,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const query = normalizeText(url.searchParams.get('query'));
        if (!query || query.length > 100) {
          return jsonResponse({ ok: false, error: 'Invalid query' }, 400, request, env);
        }

        return fetchJsonFromCacheOrOrigin(
          `https://cache.ct-nacs-status.local/v3/place-search?query=${encodeURIComponent(query)}`,
          GEOCODE_CACHE_TTL_SECONDS,
          request,
          env,
          ctx,
          async () => {
            const placeTask = naverSearchHeaders
              ? fetchNcpJson(
                  `${NAVER_LOCAL_SEARCH_ENDPOINT}?query=${encodeURIComponent(query)}&display=5&start=1&sort=random&format=json`,
                  naverSearchHeaders,
                )
              : Promise.resolve(null);
            const geoTask = ncpHeaders
              ? fetchNcpJson(`${NCP_GEOCODE_ENDPOINT}?query=${encodeURIComponent(query)}`, ncpHeaders)
              : Promise.resolve(null);

            const [placeSettled, geoSettled] = await Promise.allSettled([placeTask, geoTask]);

            const placeResults = [];
            const geoResults = [];
            let placeFailed = null;
            let geoFailed = null;

            if (placeSettled.status === 'fulfilled' && placeSettled.value) {
              const { res, text, data } = placeSettled.value;
              if (res.ok) {
                for (const item of data?.items ?? []) {
                  const lng = Number(item.mapx) / 1e7;
                  const lat = Number(item.mapy) / 1e7;
                  if (!isValidKoreaCoord(lat, lng)) continue;
                  const label = stripHtmlEntities(item.title);
                  if (!label) continue;
                  placeResults.push({
                    kind: 'place',
                    label,
                    roadAddress: normalizeText(item.roadAddress),
                    jibunAddress: normalizeText(item.address),
                    category: normalizeText(item.category),
                    lat: Number(lat.toFixed(6)),
                    lng: Number(lng.toFixed(6)),
                  });
                }
              } else {
                placeFailed = {
                  status: res.status,
                  error: data?.errorMessage || data?.message || `Local Search HTTP ${res.status}`,
                  detail: text.slice(0, 200),
                };
              }
            } else if (placeSettled.status === 'rejected') {
              placeFailed = { status: 502, error: placeSettled.reason?.message || 'Local search error' };
            }

            if (geoSettled.status === 'fulfilled' && geoSettled.value) {
              const { res, text, data } = geoSettled.value;
              if (res.ok) {
                for (const item of (Array.isArray(data?.addresses) ? data.addresses : []).slice(0, 5)) {
                  const lng = Number(item.x);
                  const lat = Number(item.y);
                  if (!isValidKoreaCoord(lat, lng)) continue;
                  const roadAddress = normalizeText(item.roadAddress);
                  const jibunAddress = normalizeText(item.jibunAddress);
                  const label = roadAddress || jibunAddress;
                  if (!label) continue;
                  geoResults.push({
                    kind: 'address',
                    label,
                    roadAddress,
                    jibunAddress,
                    lat: Number(lat.toFixed(6)),
                    lng: Number(lng.toFixed(6)),
                  });
                }
              } else {
                geoFailed = {
                  status: res.status,
                  error: data?.error?.message || data?.message || `Geocoding HTTP ${res.status}`,
                  detail: text.slice(0, 200),
                };
              }
            } else if (geoSettled.status === 'rejected') {
              geoFailed = { status: 502, error: geoSettled.reason?.message || 'Geocoding error' };
            }

            const bothConfigured = Boolean(naverSearchHeaders && ncpHeaders);
            const allFailed =
              (bothConfigured && placeFailed && geoFailed) ||
              (!naverSearchHeaders && geoFailed) ||
              (!ncpHeaders && placeFailed);

            if (allFailed) {
              const primaryErr = placeFailed || geoFailed;
              return {
                ok: false,
                status:
                  primaryErr.status === 401 || primaryErr.status === 403 ? primaryErr.status : 502,
                payload: {
                  ok: false,
                  upstreamStatus: primaryErr.status,
                  error: primaryErr.error,
                  detail: primaryErr.detail || '',
                },
              };
            }

            const seen = new Set();
            const merged = [];
            for (const item of [...placeResults, ...geoResults]) {
              const dedupKey = `${item.lat.toFixed(4)},${item.lng.toFixed(4)}:${item.label}`;
              if (seen.has(dedupKey)) continue;
              seen.add(dedupKey);
              merged.push(item);
              if (merged.length >= 8) break;
            }

            if (merged.length === 0 && (placeFailed || geoFailed)) {
              const primaryErr = placeFailed || geoFailed;
              return {
                ok: false,
                status:
                  primaryErr.status === 401 || primaryErr.status === 403 ? primaryErr.status : 502,
                payload: {
                  ok: false,
                  upstreamStatus: primaryErr.status,
                  error: primaryErr.error,
                  detail: primaryErr.detail || '',
                },
              };
            }

            return {
              ok: true,
              payload: {
                ok: true,
                results: merged,
                ...(placeFailed ? { placeWarning: placeFailed.error } : {}),
              },
            };
          },
        );
      }

      if (url.pathname === '/geocode') {
        if (!ncpHeaders) {
          return jsonResponse(
            { ok: false, error: 'NCP Maps credentials not configured' },
            503,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const query = normalizeText(url.searchParams.get('query'));
        if (!query || query.length > 100) {
          return jsonResponse({ ok: false, error: 'Invalid query' }, 400, request, env);
        }

        return fetchJsonFromCacheOrOrigin(
          `https://cache.ct-nacs-status.local/v1/geocode?query=${encodeURIComponent(query)}`,
          GEOCODE_CACHE_TTL_SECONDS,
          request,
          env,
          ctx,
          async () => {
            const upstreamUrl = `${NCP_GEOCODE_ENDPOINT}?query=${encodeURIComponent(query)}`;
            const { res, text, data } = await fetchNcpJson(upstreamUrl, ncpHeaders);

            if (!res.ok) {
              return {
                ok: false,
                status: res.status === 401 || res.status === 403 ? res.status : 502,
                payload: {
                  ok: false,
                  upstreamStatus: res.status,
                  error: data?.error?.message || data?.message || `Geocoding HTTP ${res.status}`,
                  detail: text.slice(0, 200),
                },
              };
            }

            const addresses = Array.isArray(data?.addresses) ? data.addresses : [];
            const results = [];
            for (const item of addresses.slice(0, 8)) {
              const lng = Number(item.x);
              const lat = Number(item.y);
              if (!isValidKoreaCoord(lat, lng)) continue;
              const roadAddress = normalizeText(item.roadAddress);
              const jibunAddress = normalizeText(item.jibunAddress);
              const label = roadAddress || jibunAddress;
              if (!label) continue;
              results.push({
                label,
                roadAddress,
                jibunAddress,
                lat,
                lng,
              });
            }

            return {
              ok: true,
              payload: {
                ok: true,
                results,
              },
            };
          },
        );
      }

      if (url.pathname === '/reverse-geocode') {
        if (!ncpHeaders) {
          return jsonResponse(
            { ok: false, error: 'NCP Maps credentials not configured' },
            503,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const lat = Number(url.searchParams.get('lat'));
        const lng = Number(url.searchParams.get('lng'));
        if (!isValidKoreaCoord(lat, lng)) {
          return jsonResponse({ ok: false, error: 'Invalid lat or lng' }, 400, request, env);
        }

        const cacheLat = lat.toFixed(4);
        const cacheLng = lng.toFixed(4);
        return fetchJsonFromCacheOrOrigin(
          `https://cache.ct-nacs-status.local/v1/reverse-geocode?lat=${cacheLat}&lng=${cacheLng}`,
          GEOCODE_CACHE_TTL_SECONDS,
          request,
          env,
          ctx,
          async () => {
            const upstreamParams = new URLSearchParams({
              coords: `${lng.toFixed(6)},${lat.toFixed(6)}`,
              orders: 'roadaddr,addr',
              output: 'json',
            });
            const { res, text, data } = await fetchNcpJson(
              `${NCP_REVERSE_GEOCODE_ENDPOINT}?${upstreamParams.toString()}`,
              ncpHeaders,
            );

            if (!res.ok) {
              return {
                ok: false,
                status: res.status === 401 || res.status === 403 ? res.status : 502,
                payload: {
                  ok: false,
                  upstreamStatus: res.status,
                  error:
                    data?.error?.message || data?.message || `Reverse Geocoding HTTP ${res.status}`,
                  detail: text.slice(0, 200),
                },
              };
            }

            const formatted = formatReverseGeocodeLabel(data?.results);
            return {
              ok: true,
              payload: {
                ok: true,
                label: formatted.label || `${lat.toFixed(4)}, ${lng.toFixed(4)}`,
                roadAddress: formatted.roadAddress,
                jibunAddress: formatted.jibunAddress,
              },
            };
          },
        );
      }

      if (url.pathname === '/.well-known/appspecific/com.tesla.3p.public-key.pem') {
        const pem = (env.TESLA_PUBLIC_KEY_PEM ?? '').trim();
        if (!pem) {
          return new Response('Tesla public key not configured\n', {
            status: 404,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
          });
        }
        const normalizedPem = `${pem.replace(/\r\n/g, '\n').trimEnd()}\n`;
        return new Response(normalizedPem, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=3600',
          },
        });
      }

      if (url.pathname === '/tesla/config') {
        const cfg = getTeslaConfig(env, url);
        let partnerRegistration = null;
        if (url.searchParams.get('register') === '1') {
          partnerRegistration = await registerTeslaPartnerAccount(env, url, TESLA_DEFAULT_API_BASE);
        }
        const partnerRegistered = Boolean(
          partnerRegistration?.ok ||
            (env.STATUS_KV
              ? await env.STATUS_KV.get(`${TESLA_PARTNER_REG_PREFIX}${TESLA_DEFAULT_API_BASE}`).catch(
                  () => null,
                )
              : null),
        );
        return jsonResponse(
          {
            ok: true,
            configured: cfg.configured,
            publicKeyConfigured: cfg.publicKeyConfigured,
            routeConfigured: cfg.routeConfigured,
            partnerRegistered,
            redirectUri: cfg.redirectUri,
            publicKeyUrl: `${url.origin}/.well-known/appspecific/com.tesla.3p.public-key.pem`,
            regionBase: TESLA_DEFAULT_API_BASE,
            ...(partnerRegistration ? { partnerRegistration } : {}),
          },
          200,
          request,
          env,
          { 'Cache-Control': 'no-store' },
        );
      }

      if (url.pathname === '/tesla/auth-start') {
        const cfg = getTeslaConfig(env, url);
        if (!cfg.configured || !env.STATUS_KV) {
          return jsonResponse(
            { ok: false, error: 'Tesla Fleet API credentials not configured' },
            503,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }
        const rawReturnTo = normalizeText(url.searchParams.get('returnTo'));
        const returnTo = isAllowedReturnUrl(rawReturnTo, env) ? rawReturnTo : cfg.appRedirectUrl;
        const state = randomHex(20);
        const scope = cfg.routeConfigured ? `${TESLA_SCOPE} ${TESLA_ROUTE_SCOPE}` : TESLA_SCOPE;
        await env.STATUS_KV.put(
          `${TESLA_STATE_PREFIX}${state}`,
          JSON.stringify({ returnTo, scope }),
          { expirationTtl: TESLA_STATE_TTL_SECONDS },
        );
        const authParams = new URLSearchParams({
          response_type: 'code',
          client_id: cfg.clientId,
          redirect_uri: cfg.redirectUri,
          scope,
          state,
        });
        if (cfg.routeConfigured) {
          authParams.set('prompt_missing_scopes', 'true');
        }
        return Response.redirect(`${TESLA_AUTH_URL}?${authParams.toString()}`, 302);
      }

      if (url.pathname === '/tesla/callback') {
        const cfg = getTeslaConfig(env, url);
        const state = normalizeText(url.searchParams.get('state'));
        const code = normalizeText(url.searchParams.get('code'));
        const oauthError = normalizeText(url.searchParams.get('error'));

        let returnTo = cfg.appRedirectUrl;
        let stateValid = false;
        let requestedScope = TESLA_SCOPE;
        if (state && env.STATUS_KV && /^[a-f0-9]{16,128}$/i.test(state)) {
          const stateKey = `${TESLA_STATE_PREFIX}${state}`;
          const stored = await env.STATUS_KV.get(stateKey, { type: 'json' }).catch(() => null);
          await env.STATUS_KV.delete(stateKey).catch(() => {});
          if (stored && typeof stored === 'object') {
            stateValid = true;
            requestedScope = stored.scope || TESLA_SCOPE;
            if (isAllowedReturnUrl(stored.returnTo, env)) {
              returnTo = stored.returnTo;
            }
          }
        }

        if (oauthError) {
          return Response.redirect(appendHashParam(returnTo, 'tesla_error', oauthError), 302);
        }
        if (!stateValid || !code || !cfg.configured || !env.STATUS_KV) {
          return Response.redirect(appendHashParam(returnTo, 'tesla_error', 'invalid_state'), 302);
        }

        const tokenBody = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          audience: TESLA_DEFAULT_API_BASE,
          redirect_uri: cfg.redirectUri,
        });
        const tokenRes = await fetch(TESLA_TOKEN_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: tokenBody.toString(),
          signal: AbortSignal.timeout(15000),
        });
        const tokenData = await tokenRes.json().catch(() => null);
        if (!tokenRes.ok || !tokenData?.access_token) {
          return Response.redirect(
            appendHashParam(returnTo, 'tesla_error', 'token_exchange_failed'),
            302,
          );
        }

        const sessionId = randomHex(24);
        const expiresInSec = Math.max(60, Number(tokenData.expires_in ?? 28800));
        await env.STATUS_KV.put(
          `${TESLA_SESSION_PREFIX}${sessionId}`,
          JSON.stringify({
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token || '',
            expiresAt: Date.now() + expiresInSec * 1000,
            apiBase: TESLA_DEFAULT_API_BASE,
            scope: typeof tokenData.scope === 'string' ? tokenData.scope : requestedScope,
          }),
          { expirationTtl: TESLA_SESSION_TTL_SECONDS },
        );

        return Response.redirect(appendHashParam(returnTo, 'tesla_session', sessionId), 302);
      }

      if (url.pathname === '/tesla/share-route' && request.method === 'POST') {
        return await handleTeslaRouteShare(request, env, url);
      }

      if (url.pathname === '/tesla/vehicles') {
        const sessionId = normalizeText(request.headers.get('X-Tesla-Session'));
        const session = await loadValidTeslaSession(env, sessionId, url);
        if (!session) {
          return jsonResponse(
            { ok: false, error: '테슬라 연동 세션이 만료되었거나 유효하지 않습니다.' },
            401,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }
        const { res, data } = await teslaApiFetch(session, env, sessionId, '/api/1/vehicles', {}, url);
        if (!res.ok) {
          return jsonResponse(
            {
              ok: false,
              error: data?.error || data?.error_description || `Tesla API HTTP ${res.status}`,
            },
            res.status === 401 ? 401 : 502,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }
        const rawList = Array.isArray(data?.response) ? data.response : [];
        const vehicles = rawList.map((v) => ({
          id: String(v.id ?? v.vehicle_id ?? ''),
          vin: normalizeText(v.vin),
          displayName: normalizeText(v.display_name) || normalizeText(v.vin) || 'Tesla 차량',
          state: normalizeText(v.state) || 'unknown',
        }));
        return jsonResponse({ ok: true, vehicles }, 200, request, env, {
          'Cache-Control': 'no-store',
        });
      }

      if (url.pathname === '/tesla/charge-state') {
        const sessionId = normalizeText(request.headers.get('X-Tesla-Session'));
        const session = await loadValidTeslaSession(env, sessionId, url);
        if (!session) {
          return jsonResponse(
            { ok: false, error: '테슬라 연동 세션이 만료되었거나 유효하지 않습니다.' },
            401,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }
        const vin = normalizeText(url.searchParams.get('vin'));
        if (!/^(?:[A-HJ-NPR-Z0-9]{17}|\d{5,25})$/i.test(vin)) {
          return jsonResponse({ ok: false, error: 'Invalid vehicle identifier' }, 400, request, env);
        }

        const wake = url.searchParams.get('wake') === '1';
        if (wake) {
          const wakeCall = await teslaApiFetch(
            session,
            env,
            sessionId,
            `/api/1/vehicles/${vin}/wake_up`,
            { method: 'POST' },
            url,
          );
          if (wakeCall.data?.response?.state !== 'online') {
            for (let attempt = 0; attempt < 3; attempt++) {
              await new Promise((r) => setTimeout(r, 2000));
              const ping = await teslaApiFetch(
                session,
                env,
                sessionId,
                `/api/1/vehicles/${vin}`,
                {},
                url,
              );
              if (ping.data?.response?.state === 'online') break;
            }
          }
        }

        const { res, data } = await teslaApiFetch(
          session,
          env,
          sessionId,
          `/api/1/vehicles/${vin}/vehicle_data?endpoints=charge_state`,
          {},
          url,
        );

        if (res.status === 408) {
          return jsonResponse(
            {
              ok: false,
              asleep: true,
              error: '차량이 절전 상태입니다. 깨워서 상태를 불러올 수 있습니다.',
            },
            200,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        if (!res.ok) {
          return jsonResponse(
            {
              ok: false,
              error: data?.error || data?.error_description || `Tesla API HTTP ${res.status}`,
            },
            res.status === 401 ? 401 : 502,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const cs = data?.response?.charge_state;
        if (!cs) {
          return jsonResponse(
            { ok: false, error: '충전 상태 데이터를 가져오지 못했습니다.' },
            502,
            request,
            env,
            { 'Cache-Control': 'no-store' },
          );
        }

        const rawBatteryLevel = Math.round(Number(cs.battery_level ?? 0));
        const usableRaw = cs.usable_battery_level;
        const batteryLevel =
          usableRaw !== null && usableRaw !== undefined && Number.isFinite(Number(usableRaw))
            ? Math.round(Number(usableRaw))
            : rawBatteryLevel;
        const estMiles = Number(cs.est_battery_range || cs.battery_range || 0);
        const ratedMiles = Number(cs.battery_range || cs.est_battery_range || 0);
        const estRangeKm = Math.round(estMiles * MILE_TO_KM);
        const ratedRangeKm = Math.round(ratedMiles * MILE_TO_KM);

        return jsonResponse(
          {
            ok: true,
            vin,
            batteryLevel,
            rawBatteryLevel,
            estRangeKm,
            ratedRangeKm,
            chargingState: normalizeText(cs.charging_state),
            chargeLimitSoc: Math.round(Number(cs.charge_limit_soc ?? 80)),
            fetchedAt: new Date().toISOString(),
          },
          200,
          request,
          env,
          { 'Cache-Control': 'no-store' },
        );
      }

      if (request.method === 'POST' && url.pathname === '/tesla/disconnect') {
        const sessionId = normalizeText(request.headers.get('X-Tesla-Session'));
        if (sessionId && env.STATUS_KV && /^[a-f0-9]{16,128}$/i.test(sessionId)) {
          await env.STATUS_KV.delete(`${TESLA_SESSION_PREFIX}${sessionId}`).catch(() => {});
        }
        return jsonResponse({ ok: true }, 200, request, env, {
          'Cache-Control': 'no-store',
        });
      }

      if (!apiKey) {
        return jsonResponse(
          { ok: false, configured: false, error: 'DATA_GO_KR_API_KEY not configured' },
          503,
          request,
          env,
          { 'Cache-Control': 'no-store' },
        );
      }

      if (url.pathname === '/status') {
        let snapshot = await env.STATUS_KV.get(KV_SNAPSHOT_KEY, { type: 'json' });
        if (!snapshot) {
          snapshot = await runSync(env);
        }
        return jsonResponse(snapshot, 200, request, env, {
          'Cache-Control': 'no-store',
        });
      }

      if (url.pathname === '/station') {
        const statId = normalizeText(url.searchParams.get('statId'));
        if (!/^[A-Za-z0-9_-]{2,40}$/.test(statId)) {
          return jsonResponse({ ok: false, error: 'Invalid statId' }, 400, request, env);
        }

        const cacheKey = new Request(
          `https://cache.ct-nacs-status.local/v2/station?statId=${encodeURIComponent(statId)}`,
        );
        const cachedRes = await caches.default.match(cacheKey);
        if (cachedRes) {
          const body = await cachedRes.text();
          return new Response(body, {
            status: cachedRes.status,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${STATION_CACHE_TTL_SECONDS}`,
              'X-Worker-Cache': 'HIT',
              ...getCorsHeaders(request, env),
            },
          });
        }

        const [page, snapshot] = await Promise.all([
          fetchEvChargerPage(INFO_ENDPOINT, apiKey, 1, { statId, numOfRows: '100' }, 2),
          env.STATUS_KV
            ? env.STATUS_KV.get(KV_SNAPSHOT_KEY, { type: 'json' }).catch(() => null)
            : Promise.resolve(null),
        ]);

        const infoChargers = {};
        for (const item of page.items) {
          if (normalizeText(item.statId) !== statId) continue;
          const chgerId = normalizeText(item.chgerId);
          if (!chgerId) continue;
          infoChargers[chgerId] = extractChargerState(item);
        }

        const kvChargers = snapshot?.stations?.[statId]?.chargers ?? {};
        const chargers = {};
        const allIds = new Set([...Object.keys(kvChargers), ...Object.keys(infoChargers)]);
        for (const chgerId of allIds) {
          chargers[chgerId] = mergeChargerRecords(kvChargers[chgerId], infoChargers[chgerId]);
        }

        const payload = {
          ok: true,
          statId,
          fetchedAt: new Date().toISOString(),
          chargers,
        };
        const serialized = JSON.stringify(payload);

        ctx.waitUntil(
          caches.default.put(
            cacheKey,
            new Response(serialized, {
              status: 200,
              headers: {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': `public, max-age=${STATION_CACHE_TTL_SECONDS}`,
              },
            }),
          ),
        );

        return new Response(serialized, {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': `public, max-age=${STATION_CACHE_TTL_SECONDS}`,
            'X-Worker-Cache': 'MISS',
            ...getCorsHeaders(request, env),
          },
        });
      }

      return jsonResponse({ ok: false, error: 'Not Found' }, 404, request, env);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err?.message ?? 'Upstream error' },
        502,
        request,
        env,
        { 'Cache-Control': 'no-store' },
      );
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runSync(env));
  },
};
