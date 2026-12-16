// gdzieponiesie.pl — pośrednik do OpenRouteService (Cloudflare Worker), wersja 15
// v39: nakordoni.eu tylko dla krajów zatwierdzonych na koncie (NK_APPROVED: RS, MK, BA, NO); 403 → ponowienie po dobie.
// v38: ceny paliw UE z Weekly Oil Bulletin KE (KV „fuel_eu”, co tydzień z GitHub Actions); nakordoni.eu tylko dla krajów spoza biuletynu albo świeższych.
// v37: nakordoni.eu – HTTP 403 (kraj niezatwierdzony na koncie) pomija tylko tę granicę/kraj na 7 dni, zamiast przerywać cały cron (paliwo stało od 1.12).
// v36: nowy adres ORS api.heigit.org/openrouteservice (stary api.openrouteservice.org zwraca 410 Gone – błąd GP-1410).
// v35: budżet nakordoni.eu 185/dobę (limit 200): wszystkie granice z listy co 6 h (pierwszeństwo), paliwo co 3 dni z reszty budżetu.
// v34: pierwsze konto bez ADMIN_TOKEN – tylko dla pawel@modrzejewski.info i tylko gdy nie ma żadnego konta.
// v33: panel – winiety, ceny paliw, komunikaty, baner, listy, granice do kolejek, narzędzia.
// v32: panel administracyjny – logowanie e-mail + hasło, edycja promów (KV „data:promy”), /data dla strony.
// v31: kody błędów dla użytkownika (GP-xxx) i dziennik błędów w KV z podglądem /admin/log (sekret ADMIN_TOKEN).
// v30: /reverse z własnej bazy GeoNames – ORS używany już tylko do tras i (rzadko) do wyszukiwania małych miejscowości.
// v29: /prices – ceny paliw i kurs EUR dla strony niezależnie od tras (działa też bez ORS).
// v28: trasy zapamiętywane w KV na 30 dni (wspólnie dla wszystkich serwerowni), blokada zapytań do ORS po wyczerpaniu dziennego limitu.
// v27: własna baza ok. 20 tys. miejscowości z GeoNames (polskie nazwy), ORS tylko gdy w bazie nic nie ma.
// v26: ok. 450 miast i miejscowości turystycznych Europy w słowniku nazw.
// v25: tylko miejscowości (bez ulic i miejsc), ok. 250 polskich nazw miast Europy.
// v24: wyszukiwanie miejsc: polskie nazwy miast (Londyn, Ateny…), najpierw miejscowości bez ulic i stacji, etykiety po polsku.
// v23: więcej granic (m.in. Serbia–Macedonia, Macedonia–Grecja, Albania, Ukraina) – 42 kierunki co 3 h.
// v22: paliwo porcjami (8 krajów na uruchomienie, każdy raz na dobę), pomijanie krajów bez danych (404), 2 s odstępu.
// v21: /reverse (nazwy miejsc noclegów), więcej serwerów Overpass, krótsze limity czasu.
// v20: /poi (kempingi i miejsca dla kamperów przy noclegach) i /poi/lpg (stacje LPG wzdłuż trasy) z OpenStreetMap (Overpass), cache 7 dni.
// v19: wysokości punktów (elevation) do profilu trasy.
// v18: radiuses 5 km – punkty w porcie lub przy wodzie nie kończą się błędem „nie znaleziono drogi”.
// v17: cron pilnuje odstępów sam (kolejki min. co 3 h, paliwo raz na dobę ok. 4:00 UTC) – częstszy cron nic nie zmienia;
//      blokada przed dwoma uruchomieniami naraz; liczniki zapytań w /nk/status.
// v16: nakordoni.eu odpytywane WYŁĄCZNIE z crona (Cron Trigger) – zapytania użytkowników czytają tylko KV.
//      Paliwo raz na dobę, kolejki co 3 h. Wymaga powiązania KV o nazwie NK (patrz README).
// v15: kampery powyżej 3,5 t przyjmowane (trasa nadal profilem osobowym – lepszy do wstępnego planowania),
//      omijanie promów, odcinki promowe i płatne
//      w odpowiedzi, Węgry zawsze D2, kolejki na granicach z nakordoni.eu (/border).
// Jedno zapytanie = jeden wariant trasy, żeby wolna trasa nie blokowała pozostałych.
// Sekret w ustawieniach Workera: ORS_API_KEY

import MIASTA from './miasta.json';   // baza miejscowości z GeoNames (scripts/geonames.py)

// ORS przeniósł API: stary adres api.openrouteservice.org zwraca 410 Gone (grudzień 2026). Ten sam klucz działa pod nowym adresem.
const ORS_BASE = 'https://api.heigit.org/openrouteservice';
const ORS_URL = ORS_BASE + '/v2/directions/driving-car/geojson';
const ORS_URL_HGV = ORS_BASE + '/v2/directions/driving-hgv/geojson';
const ALLOWED_ORIGINS = ['https://gdzieponiesie.pl', 'https://www.gdzieponiesie.pl'];
const CACHE_SECONDS = 6 * 3600;
const ROUTE_KV_SECONDS = 30 * 24 * 3600;
// Wersja formatu zapisanej trasy – zmieniaj tylko, gdy zmienia się to, co zwraca summarize().
// (Wcześniej klucz zależał od CACHE_VERSION i każde wdrożenie Workera kasowało zapamiętane trasy.)
const ROUTE_FORMAT = 'r1';   // trasy w KV: 30 dni (drogi zmieniają się rzadko)
const CACHE_VERSION = 'v39';
const GEOCODE_URL = ORS_BASE + '/geocode/autocomplete';
const GEOCODE_CACHE_SECONDS = 24 * 3600;
const ORS_TIMEOUT_MS = 40000;

// Kalibracja czasu dla profilu osobowego ORS. Wartość startowa 1,1 (kamper jedzie wolniej niż osobówka),
// do sprawdzenia z czasami Google na kilku trasach (Kraków–Split w Google: 12 h 20 min).
const TIME_FACTOR = 1.1;

// Warianty trasy. Każdy to osobne zapytanie do ORS, wołane osobno przez stronę.
const VARIANTS = {
  fast: { title: 'Najszybsza', preference: 'fastest', tolls: true },
  shortest: { title: 'Najkrótsza', preference: 'shortest', tolls: true },
  free: { title: 'Bez opłat', preference: 'fastest', tolls: false },
};

// ---- Szacunkowe opłaty dla kampera do 3,5 t (klasa osobowa). Do zastąpienia tabelą z panelu admina. ----
const EUR_PLN = 4.25; // kurs awaryjny; normalnie bierzemy kurs średni NBP
// Awaryjne ceny paliwa (zł/l), gdy nakordoni.eu jest niedostępne: średnie z Polski z 20.10.2026 (API nakordoni.eu).
const FUEL_DEFAULTS_PLN = { diesel: 7.96, petrol: 6.98, lpg: 3.5 };
const FUEL_TYPES = new Set(['diesel', 'petrol', 'lpg']);
const FUEL_CACHE_SECONDS = 12 * 3600;
const FUEL_DOWN_SECONDS = 15 * 60; // po błędzie nie męczymy API przez 15 minut
const FX_CACHE_SECONDS = 12 * 3600;
// Kursy awaryjne (zł za 1 jednostkę), gdy NBP nie odpowiada. BAM, RSD i MKD liczone z EUR (stały lub stabilny kurs).
const FX_FALLBACK = { PLN: 1, EUR: 4.25, CZK: 0.175, HUF: 0.0108, RON: 0.85, CHF: 4.5, GBP: 4.95, DKK: 0.57, SEK: 0.385, NOK: 0.363 };
const EUR_PER = { BAM: 1.95583, RSD: 117.2, MKD: 61.5 }; // ile jednostek waluty za 1 EUR
// Winiety: cena najtańszej opcji na ok. 10 dni. Waluta lokalna przeliczana kursem NBP, reszta w EUR.
// HU: 10-dniowa winieta 2026 według kategorii z dowodu rejestracyjnego (D1: do 7 miejsc, M1, do 3,5 t; D2: pozostałe,
// m.in. N1 i powyżej 7 miejsc). D1 z NÚSZ, D2 z serwisów odsprzedaży (do weryfikacji na nemzetiutdij.hu).
const VIGNETTES = {
  AT: { eur: 12.8 },
  CZ: { cur: 'CZK', amount: 300 },
  SK: { eur: 10.8 },
  HU: { cur: 'HUF', D1: 6900, D2: 10040 },
  SI: { eur: 16 },
  BG: { eur: 10 },
  RO: { eur: 6 },
  CH: { cur: 'CHF', amount: 40 },
};
const HU_CATEGORIES = new Set(['D1', 'D2']);
// Opłaty za kilometr odcinka płatnego, w EUR/km.
const PER_KM = { HR: 0.09, IT: 0.085, FR: 0.15 };
// Kraje płatne, których nie wyceniamy (np. PL, ES, PT, GR), trafiają do listy "unpriced".

// ---- Granice. Stan na lato 2026; kontrole czasowe zmieniają się często, więc UI odsyła do listy Komisji. ----
// Państwa strefy Schengen (od 1.01.2025 Bułgaria i Rumunia także na granicach lądowych).
const SCHENGEN = new Set(['AT', 'BE', 'BG', 'CH', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IS',
  'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'NL', 'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']);
const OPEN_MICROSTATES = new Set(['MC', 'SM', 'VA']); // granice de facto otwarte
const OUTSIDE_EU_CUSTOMS = new Set(['CH', 'LI', 'NO', 'IS']); // Schengen, ale poza unią celną
// Kraje, które w 2026 przywróciły kontrole na części granic wewnętrznych (lipiec 2026, do weryfikacji).
const CONTROLS_2026 = new Set(['DE', 'AT', 'DK', 'FR', 'IT', 'NO', 'NL', 'PL', 'SI', 'SE', 'CH']);

const isOpen = (c) => SCHENGEN.has(c) || OPEN_MICROSTATES.has(c);

function crossingKind(a, b) {
  if (!isOpen(a) || !isOpen(b)) return 'external';
  if (OUTSIDE_EU_CUSTOMS.has(a) !== OUTSIDE_EU_CUSTOMS.has(b)) return 'customs';
  return 'internal';
}

function makeCrossing(from, to, atKm, point) {
  const kind = crossingKind(from, to);
  return {
    from, to, at_km: Math.round(atKm), kind,
    at: [Math.round(point[0] * 1e4) / 1e4, Math.round(point[1] * 1e4) / 1e4],
    outside: kind === 'external' ? [from, to].filter((c) => !isOpen(c)) : [],
    controls: kind !== 'external' && (CONTROLS_2026.has(from) || CONTROLS_2026.has(to)),
  };
}

// Identyfikatory krajów ORS (countryinfo) -> kody ISO. Nieznane zostają jako "#id".
const COUNTRIES = {
  2: 'AL', 4: 'AD', 11: 'AT', 16: 'BY', 17: 'BE', 23: 'BA', 30: 'BG', 49: 'HR', 51: 'CY',
  52: 'CZ', 53: 'DK', 63: 'EE', 69: 'FI', 70: 'FR', 74: 'DE', 75: 'DE', 78: 'GR', 88: 'HU',
  89: 'IS', 94: 'IE', 97: 'IT', 106: 'XK', 110: 'LV', 115: 'LI', 116: 'LT', 117: 'LU',
  118: 'MK', 124: 'MT', 129: 'MD', 130: 'MC', 132: 'ME', 141: 'NL', 148: 'NO', 159: 'PL',
  160: 'PT', 162: 'RO', 163: 'RU', 171: 'SM', 175: 'RS', 179: 'SK', 180: 'SI', 187: 'ES',
  192: 'SE', 193: 'CH', 200: 'NL', 206: 'TR', 211: 'UA', 213: 'GB', 218: 'VA', 228: 'SI',
  231: 'GR',
};

// Kody ISO -> identyfikator ORS do opcji avoid_countries.
const ISO_TO_ID = {
  AL: 2, AD: 4, AT: 11, BY: 16, BE: 17, BA: 23, BG: 30, HR: 49, CY: 51, CZ: 52, DK: 53,
  EE: 63, FI: 69, FR: 70, DE: 74, GR: 78, HU: 88, IS: 89, IE: 94, IT: 97, XK: 106, LV: 110,
  LI: 115, LT: 116, LU: 117, MK: 118, MT: 124, MD: 129, MC: 130, ME: 132, NL: 200, NO: 148,
  PL: 159, PT: 160, RO: 162, RU: 163, SM: 171, RS: 175, SK: 179, SI: 180, ES: 187, SE: 192,
  CH: 193, TR: 206, UA: 211, GB: 213, VA: 218,
};

export default {
  // Cron Trigger: ustaw w Cloudflare „0 */3 * * *” (co 3 godziny).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNakordoniCron(env, new Date(event.scheduledTime)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === '/nk/status' && request.method === 'GET') {
        return json(await nkStatus(env), 200, cors);
      }
      if (url.pathname === '/health') {
        return json({ ok: true, ors_key: Boolean(env.ORS_API_KEY), tomtom_key: Boolean(env.TOMTOM_KEY), version: CACHE_VERSION }, 200, cors);
      }
      if (url.pathname === '/nk/probe' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleNakordoniProbe(url, env, cors);
      }
      if (url.pathname === '/border' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleBorder(url, env, cors);
      }
      if (url.pathname === '/poi' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handlePoiNear(url, cors);
      }
      if (url.pathname === '/reverse' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handleReverse(url, env, cors);
      }
      if (url.pathname === '/poi/lpg' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handlePoiLpg(request, cors);
      }
      if (url.pathname === '/log' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'brak dostępu' }, 403, cors);
        return await handleClientLog(request, env, cors);
      }
      if (url.pathname === '/admin/log') {
        return await handleAdminLog(request, env, cors);
      }
      if (url.pathname === '/data' && request.method === 'GET') {
        return await handlePublicData(env, cors);
      }
      if (url.pathname.startsWith('/admin/')) {
        return await handleAdmin(request, url, env, cors);
      }
      if (url.pathname === '/prices' && request.method === 'GET') {
        return await handlePrices(env, cors);
      }
      if (url.pathname === '/geocode' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleGeocode(url, env, cors);
      }
      if (url.pathname === '/route' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleRoute(request, env, cors);
      }
      if (url.pathname === '/gps/route' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleGpsRoute(request, env, cors);
      }
      if (url.pathname === '/gps/tt-check' && request.method === 'GET') {
        const k = String(env.TOMTOM_KEY || '').trim();
        const masked = k ? k.slice(0, 4) + '…' + k.slice(-4) + ' (' + k.length + ' znaków)' : '(brak)';
        let status = null, msg = null;
        try {
          const r = await fetch(`https://api.tomtom.com/routing/1/calculateRoute/49.82,19.05:50.06,19.94/json?key=${encodeURIComponent(k)}&travelMode=car`, { signal: AbortSignal.timeout(15000) });
          status = r.status; const j = await r.json().catch(() => ({})); msg = j?.detailedError?.message || j?.error?.description || (j.routes ? 'OK, trasa policzona' : null);
        } catch (e) { msg = e.message; }
        let snap = null;
        try {
          const r2 = await fetch(snapUrl(k, [[19.05, 49.82], [19.06, 49.825], [19.07, 49.83]]), { signal: AbortSignal.timeout(15000) });
          const j2 = await r2.json().catch(() => ({}));
          snap = { status: r2.status, message: j2?.detailedError?.message || j2?.error?.description || (j2.route ? 'OK, ' + j2.route.length + ' odcinków' : JSON.stringify(j2).slice(0, 200)) };
        } catch (e) { snap = { status: null, message: e.message }; }
        return json({ key: masked, tomtom_status: status, tomtom_message: msg, snap_to_roads: snap }, 200, cors, { 'Cache-Control': 'no-store' });
      }
      if (url.pathname === '/gps/limits' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleGpsLimits(request, env, cors);
      }
      // --- kafelki TomTom przez Worker (klucz zostaje po stronie serwera; cache na brzegu)
      if (url.pathname.startsWith('/gps/tt/') && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin) && !ALLOWED_ORIGINS.includes('https://' + (request.headers.get('Referer') || '').split('/')[2])) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handleTtMap(request, url, env, cors);
      }
      if (url.pathname === '/gps/search' && request.method === 'GET') {
        if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handleGpsSearch(url, env, cors);
      }
      if (url.pathname === '/gps/report' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        let b; try { b = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
        const rep = { t: new Date().toISOString(), type: String(b.type || '').slice(0, 40), note: String(b.note || '').slice(0, 300), lat: b.lat, lon: b.lon, road: String(b.road || '').slice(0, 80), speed: b.speed, limit: b.limit, to: String(b.to || '').slice(0, 80), ver: String(b.ver || '').slice(0, 40), ua: (request.headers.get('User-Agent') || '').slice(0, 60) };
        if (env.NK) { const list = (await env.NK.get('gps:reports', 'json')) || []; list.unshift(rep); await env.NK.put('gps:reports', JSON.stringify(list.slice(0, 300))); }
        await logEvent(env, { code: 'GP-REPORT', path: '/gps/report', detail: rep.type + ' ' + rep.note });
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/gps/reports' && request.method === 'GET') {
        const list = env.NK ? ((await env.NK.get('gps:reports', 'json')) || []) : [];
        return json({ count: list.length, reports: list }, 200, cors, { 'Cache-Control': 'no-store' });
      }
      if (url.pathname === '/gps/osmlimits' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        let b; try { b = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
        const coords = (Array.isArray(b.coords) ? b.coords : []).filter(isPoint); if (coords.length < 2) return json({ ways: [] }, 200, cors);
        return await handleOsmLimits(coords, env, cors);
      }
      if (url.pathname === '/gps/restr' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        let b; try { b = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
        const coords = (Array.isArray(b.coords) ? b.coords : []).filter(isPoint); if (coords.length < 2) return json({ restrictions: [] }, 200, cors);
        const c = b.camper || {}; const dims = { height: clampNum(c.height, 2, 4.5, 3.1), width: clampNum(c.width, 1.8, 2.6, 2.1), weight: clampNum(c.weight, 1, 7.5, 3.5) };
        return json({ restrictions: await osmRestrictions(coords, dims, env) }, 200, cors);
      }
      if (url.pathname === '/gps/cams' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handleGpsCams(request, env, cors);
      }
      if (url.pathname === '/gps/lanes' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        return await handleGpsLanes(request, env, cors);
      }
      if (url.pathname === '/gps/revgeo' && request.method === 'GET') {
        if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
        if (!isPoint([lon, lat])) return json({ error: 'Złe współrzędne.' }, 400, cors);
        const k = String(env.TOMTOM_KEY || '').trim(); if (!k) return json({ name: lat.toFixed(4) + ', ' + lon.toFixed(4) }, 200, cors);
        try {
          const r = await fetch(`https://api.tomtom.com/search/2/reverseGeocode/${lat.toFixed(5)},${lon.toFixed(5)}.json?key=${encodeURIComponent(k)}&language=pl-PL&radius=200`, { signal: AbortSignal.timeout(8000) });
          const j = await r.json(); const ad = j?.addresses?.[0]?.address || {};
          const name = [ad.streetName && ad.streetNumber ? ad.streetName + ' ' + ad.streetNumber : ad.streetName, ad.municipality || ad.countrySecondarySubdivision].filter(Boolean).join(', ') || ad.freeformAddress || (lat.toFixed(4) + ', ' + lon.toFixed(4));
          return json({ name, country: iso2(ad.countryCode || '') }, 200, cors);
        } catch (e) { return json({ name: lat.toFixed(4) + ', ' + lon.toFixed(4) }, 200, cors); }
      }
      if (url.pathname === '/gps/poi' && request.method === 'POST') {
        if (!ALLOWED_ORIGINS.includes(origin)) {
          return json({ error: 'Ta strona nie ma dostępu do API.' }, 403, cors);
        }
        return await handleGpsPoi(request, env, cors);
      }
      return json({ error: 'Nie ma takiego adresu.' }, 404, cors);
    } catch (e) {
      await logEvent(env, { code: 'GP-500', path: new URL(request.url).pathname, detail: String(e && e.stack || e).slice(0, 500) });
      return json({ error: 'Wystąpił błąd serwera.', code: 'GP-500' }, 500, cors);
    }
  },
};

function corsHeaders(origin) {
  const h = {
    'Access-Control-Allow-Methods': 'POST, GET, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (ALLOWED_ORIGINS.includes(origin)) h['Access-Control-Allow-Origin'] = origin;
  return h;
}

function json(obj, status, cors, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...extra },
  });
}

function isPoint(p) {
  return Array.isArray(p) && p.length === 2 &&
    typeof p[0] === 'number' && typeof p[1] === 'number' &&
    p[0] >= -25 && p[0] <= 45 && p[1] >= 30 && p[1] <= 72; // Europa
}

function clampNum(v, min, max, def) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- Diagnostyka API nakordoni.eu (tymczasowa) ----
// Pokazuje prawdziwą odpowiedź API (przycięte listy), żeby zbudować integrację na faktycznych danych.
// Sekret w ustawieniach Workera: NAKORDONI_KEY
const NK_BASE = 'https://nakordoni.eu';

// Numery krajów w API nakordoni.eu (lista z Sandboxa, 20.10.2026).
const NK_COUNTRY_IDS = {
  UA: 1, PL: 2, SK: 3, HU: 4, RO: 5, MD: 6, BY: 7, LT: 8, LV: 9, SI: 11, BG: 12, RS: 13, TR: 14,
  MK: 15, HR: 16, BA: 17, DE: 18, GR: 19, IT: 20, AL: 21, ME: 22, XK: 23,
};

// Ścieżka kolejek na granicy: "HU>RS" (kierunek jazdy), "HU>RS/4" (z typem) albo "4/13/4". Typ 4 = samochód.
function nkBorderPath(param, version) {
  let m = /^([A-Z]{2})>([A-Z]{2})(?:\/(\d{1,2}))?$/.exec(param);
  if (m) {
    const o = NK_COUNTRY_IDS[m[1]], d = NK_COUNTRY_IDS[m[2]];
    if (!o || !d) return null;
    return '/api/' + version + '/data/border/' + o + '/' + d + '/' + (m[3] || 4) + '?lang=en';
  }
  m = /^(\d{1,3})\/(\d{1,3})\/(\d{1,2})$/.exec(param);
  return m ? '/api/' + version + '/data/border/' + param + '?lang=en' : null;
}

function nkPath(what, param) {
  if (what === 'border4') return nkBorderPath(param, 'v4');
  if (what === 'checkpoints') return '/api/v1/data/checkpoints?lang=en';
  if (what === 'search' && /^[\p{L}\p{N} ,.'-]{2,60}$/u.test(param)) return '/api/v1/data/search?lang=en&name=' + encodeURIComponent(param);
  if (what === 'update-info' && /^id_\d{1,6}$/.test(param)) return '/api/v1/data/update-info?ppid=' + param;
  if (what === 'queue' && /^id_\d{1,6}$/.test(param)) return '/api/v1/data/queue?ppid=' + param;
  if (what === 'border' && /^(\d{1,3}|all)\/(\d{1,3}(,\d{1,3})*|all)\/\d{1,2}$/.test(param)) return '/api/v2/data/border/' + param + '?lang=en';
  return null;
}

// Przycina listy i długie teksty, żeby odpowiedź dało się wkleić do czatu.
function trimForProbe(v, depth = 0) {
  if (Array.isArray(v)) {
    const out = v.slice(0, 3).map((x) => trimForProbe(x, depth + 1));
    if (v.length > 3) out.push('… i ' + (v.length - 3) + ' kolejnych (łącznie ' + v.length + ')');
    return out;
  }
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trimForProbe(x, depth + 1)]));
  }
  if (typeof v === 'string' && v.length > 200) return v.slice(0, 200) + '…';
  return v;
}

// Zamienia HTML na czytelny tekst (bez skryptów, stylów i znaczników).
function visibleText(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ').trim();
}

// Wyciąga z HTML-a strony blokady Cloudflare tytuł, kod błędu i Ray ID.
function describeCloudflareBlock(html) {
  if (!/cloudflare/i.test(html)) return null;
  const title = (html.match(/<title>([^<]*)<\/title>/i) || [])[1] || null;
  const code = (html.match(/Error(?: code)?\s*(\d{3,4})/i) || [])[1] || null;
  const ray = (html.match(/Ray ID:\s*(?:<[^>]*>\s*)*([0-9a-f]{10,})/i) || [])[1] || null;
  const heading = visibleText((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '') || null;
  return { title, heading, error_code: code, ray_id: ray };
}

// Zdejmuje spacje, znaki nowej linii i cudzysłowy, które łatwo wkleić razem z kluczem.
function cleanNakordoniKey(raw) {
  return String(raw || '').trim().replace(/^["']+|["']+$/g, '').trim();
}

// Klucz gotowy do użycia albo null, gdy go brak lub ma zły format (złych kluczy nie wysyłamy).
function nakordoniKey(env) {
  const key = cleanNakordoniKey(env.NAKORDONI_KEY);
  return /^NKD-[A-Za-z0-9-]{6,}$/.test(key) ? key : null;
}

async function handleNakordoniProbe(url, env, cors) {
  const key = cleanNakordoniKey(env.NAKORDONI_KEY);
  if (!key) {
    return json({ error: 'Worker nie ma sekretu NAKORDONI_KEY. Dodaj go w Settings → Variables and Secrets.' }, 500, cors);
  }
  // nakordoni.eu blokuje nieznane adresy IP już po 2 błędnych kluczach, więc złego klucza nie wysyłamy wcale.
  if (!/^NKD-[A-Za-z0-9-]{6,}$/.test(key)) {
    return json({ error: 'Sekret NAKORDONI_KEY ma niepoprawny format (klucz zaczyna się od NKD-). Nie wysłano zapytania, żeby nie zużywać prób: nakordoni.eu blokuje nieznane adresy IP po 2 błędnych kluczach. Wklej klucz jeszcze raz, bez cudzysłowów i spacji.' }, 500, cors);
  }
  const what = url.searchParams.get('what') || '';
  const param = (url.searchParams.get('param') || '').trim();
  const path = nkPath(what, param);
  if (!path) {
    return json({ error: 'Niepoprawny rodzaj zapytania albo parametr. Dozwolone: checkpoints, search (nazwa), update-info i queue (ppid, np. id_13), border (np. 2/4/4), border4 (np. HU>RS).' }, 400, cors);
  }

  let res;
  try {
    res = await fetch(NK_BASE + path, {
      headers: {
        Authorization: 'Bearer ' + key,
        Accept: 'application/json',
        'User-Agent': 'gdzieponiesie.pl/1.0 (+https://gdzieponiesie.pl; planer tras kamperem)',
      },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    return json({ error: 'nakordoni.eu nie odpowiedziało: ' + e.message }, 504, cors);
  }

  const text = await res.text();
  let body;
  let isJson = true;
  try { body = trimForProbe(JSON.parse(text)); } catch { isJson = false; body = visibleText(text).slice(0, 700); }
  return json({
    path, http: res.status, json: isJson,
    content_type: res.headers.get('content-type'),
    headers: {
      cf_mitigated: res.headers.get('cf-mitigated'),
      cf_ray: res.headers.get('cf-ray'),
      server: res.headers.get('server'),
      retry_after: res.headers.get('retry-after'),
    },
    cloudflare_block: isJson ? null : describeCloudflareBlock(text),
    body,
  }, 200, cors);
}

// Kody krajów z geokodera (ISO 3166-1 alfa-3) -> kody ISO używane w reszcie planera.
const ISO3_TO_ISO2 = {
  ALB: 'AL', AND: 'AD', AUT: 'AT', BLR: 'BY', BEL: 'BE', BIH: 'BA', BGR: 'BG', HRV: 'HR', CYP: 'CY',
  CZE: 'CZ', DNK: 'DK', EST: 'EE', FIN: 'FI', FRA: 'FR', DEU: 'DE', GRC: 'GR', HUN: 'HU', ISL: 'IS',
  IRL: 'IE', ITA: 'IT', XKX: 'XK', LVA: 'LV', LIE: 'LI', LTU: 'LT', LUX: 'LU', MKD: 'MK', MLT: 'MT',
  MDA: 'MD', MCO: 'MC', MNE: 'ME', NLD: 'NL', NOR: 'NO', POL: 'PL', PRT: 'PT', ROU: 'RO', RUS: 'RU',
  SMR: 'SM', SRB: 'RS', SVK: 'SK', SVN: 'SI', ESP: 'ES', SWE: 'SE', CHE: 'CH', TUR: 'TR', UKR: 'UA',
  GBR: 'GB', VAT: 'VA',
};

// Podpowiedzi adresów: ORS (Pelias) przez Workera, z zapamiętywaniem na 24 h.
// Polskie nazwy miast Europy → nazwa w geokoderze (bez polskich znaków w kluczu). [szukana, wyświetlana]
const EXONYMS = Object.fromEntries(Object.entries({
  'Londyn': 'London', 'Edynburg': 'Edinburgh', 'Dublin': 'Dublin', 'Dover': 'Dover', 'Bruksela': 'Bruxelles',
  'Antwerpia': 'Antwerpen', 'Brugia': 'Brugge', 'Gandawa': 'Gent', 'Haga': 'Den Haag', 'Luksemburg': 'Luxembourg',
  'Paryż': 'Paris', 'Marsylia': 'Marseille', 'Nicea': 'Nice', 'Strasburg': 'Strasbourg', 'Tuluza': 'Toulouse',
  'Awinion': 'Avignon', 'Orlean': 'Orléans', 'Lille': 'Lille', 'Rouen': 'Rouen', 'Nantes': 'Nantes',
  'Reims': 'Reims', 'Metz': 'Metz', 'Grenoble': 'Grenoble', 'Dijon': 'Dijon', 'Calais': 'Calais',
  'Madryt': 'Madrid', 'Sewilla': 'Sevilla', 'Walencja': 'València', 'Saragossa': 'Zaragoza', 'Kordoba': 'Córdoba',
  'Grenada': 'Granada', 'Kadyks': 'Cádiz', 'Malaga': 'Málaga', 'Barcelona': 'Barcelona', 'Bilbao': 'Bilbao',
  'San Sebastian': 'Donostia', 'Lizbona': 'Lisboa', 'Porto': 'Porto', 'Koimbra': 'Coimbra', 'Faro': 'Faro',
  'Monachium': 'München', 'Kolonia': 'Köln', 'Akwizgran': 'Aachen', 'Norymberga': 'Nürnberg', 'Lipsk': 'Leipzig',
  'Drezno': 'Dresden', 'Ratyzbona': 'Regensburg', 'Pasawa': 'Passau', 'Moguncja': 'Mainz', 'Brema': 'Bremen',
  'Hanower': 'Hannover', 'Brunszwik': 'Braunschweig', 'Getynga': 'Göttingen', 'Trewir': 'Trier', 'Koblencja': 'Koblenz',
  'Fryburg': 'Freiburg im Breisgau', 'Frankfurt nad Menem': 'Frankfurt am Main', 'Frankfurt nad Odrą': 'Frankfurt (Oder)', 'Lubeka': 'Lübeck', 'Kilonia': 'Kiel',
  'Szlezwik': 'Schleswig', 'Berlin': 'Berlin', 'Hamburg': 'Hamburg', 'Rostock': 'Rostock', 'Stuttgart': 'Stuttgart',
  'Augsburg': 'Augsburg', 'Budziszyn': 'Bautzen', 'Chociebuż': 'Cottbus', 'Poczdam': 'Potsdam', 'Genewa': 'Genève',
  'Zurych': 'Zürich', 'Bazylea': 'Basel', 'Berno': 'Bern', 'Lozanna': 'Lausanne', 'Lucerna': 'Luzern',
  'Lugano': 'Lugano', 'Wiedeń': 'Wien', 'Grac': 'Graz', 'Salzburg': 'Salzburg', 'Innsbruck': 'Innsbruck',
  'Klagenfurt': 'Klagenfurt', 'Linz': 'Linz', 'Rzym': 'Roma', 'Mediolan': 'Milano', 'Wenecja': 'Venezia',
  'Neapol': 'Napoli', 'Florencja': 'Firenze', 'Turyn': 'Torino', 'Genua': 'Genova', 'Bolonia': 'Bologna',
  'Werona': 'Verona', 'Piza': 'Pisa', 'Padwa': 'Padova', 'Triest': 'Trieste', 'Trydent': 'Trento',
  'Bozen': 'Bolzano', 'Mesyna': 'Messina', 'Ankona': 'Ancona', 'Rawenna': 'Ravenna', 'Mantua': 'Mantova',
  'Lukka': 'Lucca', 'Asyż': 'Assisi', 'Bari': 'Bari', 'Palermo': 'Palermo', 'Rimini': 'Rimini',
  'Kopenhaga': 'København', 'Sztokholm': 'Stockholm', 'Goteborg': 'Göteborg', 'Malmo': 'Malmö', 'Uppsala': 'Uppsala',
  'Oslo': 'Oslo', 'Bergen': 'Bergen', 'Stavanger': 'Stavanger', 'Trondheim': 'Trondheim', 'Tromso': 'Tromsø',
  'Odense': 'Odense', 'Aarhus': 'Aarhus', 'Helsinki': 'Helsinki', 'Wilno': 'Vilnius', 'Kowno': 'Kaunas',
  'Kłajpeda': 'Klaipėda', 'Ryga': 'Riga', 'Tallin': 'Tallinn', 'Parnawa': 'Pärnu', 'Tartu': 'Tartu',
  'Praga': 'Praha', 'Brno': 'Brno', 'Ołomuniec': 'Olomouc', 'Ostrawa': 'Ostrava', 'Pilzno': 'Plzeň',
  'Karlowe Wary': 'Karlovy Vary', 'Czeskie Budziejowice': 'České Budějovice', 'Hradec Kralowe': 'Hradec Králové', 'Bratysława': 'Bratislava', 'Koszyce': 'Košice',
  'Żylina': 'Žilina', 'Preszów': 'Prešov', 'Bańska Bystrzyca': 'Banská Bystrica', 'Trenczyn': 'Trenčín', 'Poprad': 'Poprad',
  'Nitra': 'Nitra', 'Budapeszt': 'Budapest', 'Segedyn': 'Szeged', 'Debreczyn': 'Debrecen', 'Pecz': 'Pécs',
  'Egier': 'Eger', 'Siofok': 'Siófok', 'Lublana': 'Ljubljana', 'Maribor': 'Maribor', 'Bled': 'Bled',
  'Piran': 'Piran', 'Koper': 'Koper', 'Zagrzeb': 'Zagreb', 'Rijeka': 'Rijeka', 'Zadar': 'Zadar',
  'Szybenik': 'Šibenik', 'Split': 'Split', 'Trogir': 'Trogir', 'Makarska': 'Makarska', 'Omisz': 'Omiš',
  'Dubrownik': 'Dubrovnik', 'Pula': 'Pula', 'Rowinj': 'Rovinj', 'Porecz': 'Poreč', 'Sarajewo': 'Sarajevo',
  'Mostar': 'Mostar', 'Banja Luka': 'Banja Luka', 'Medziugorie': 'Međugorje', 'Belgrad': 'Beograd', 'Nowy Sad': 'Novi Sad',
  'Nisz': 'Niš', 'Kragujewac': 'Kragujevac', 'Subotica': 'Subotica', 'Nowy Pazar': 'Novi Pazar', 'Podgorica': 'Podgorica',
  'Kotor': 'Kotor', 'Budwa': 'Budva', 'Herceg Nowi': 'Herceg Novi', 'Ulcinj': 'Ulcinj', 'Bar': 'Bar',
  'Cetynia': 'Cetinje', 'Żabljak': 'Žabljak', 'Prisztina': 'Prishtinë', 'Prizren': 'Prizren', 'Tirana': 'Tirana',
  'Durres': 'Durrës', 'Szkodra': 'Shkodër', 'Wlora': 'Vlorë', 'Saranda': 'Sarandë', 'Gjirokastra': 'Gjirokastër',
  'Berat': 'Berat', 'Skopje': 'Skopje', 'Ochryda': 'Ohrid', 'Bitola': 'Bitola', 'Struga': 'Struga',
  'Ateny': 'Athens', 'Saloniki': 'Thessaloniki', 'Kawala': 'Kavala', 'Wolos': 'Volos', 'Larisa': 'Larissa',
  'Joanina': 'Ioannina', 'Patras': 'Patra', 'Kalamata': 'Kalamata', 'Korynt': 'Korinthos', 'Nauplion': 'Nafplio',
  'Igumenitsa': 'Igoumenitsa', 'Delfy': 'Delfoi', 'Kalambaka': 'Kalabaka', 'Parga': 'Parga', 'Lamia': 'Lamia',
  'Heraklion': 'Irakleio', 'Sofia': 'Sofia', 'Warna': 'Varna', 'Burgas': 'Burgas', 'Płowdiw': 'Plovdiv',
  'Wielkie Tyrnowo': 'Veliko Tarnovo', 'Ruse': 'Ruse', 'Słoneczny Brzeg': 'Slanchev Bryag', 'Złote Piaski': 'Zlatni Pyasatsi', 'Nesebyr': 'Nesebar',
  'Bukareszt': 'București', 'Kluż': 'Cluj-Napoca', 'Konstanca': 'Constanța', 'Braszów': 'Brașov', 'Sybin': 'Sibiu',
  'Jassy': 'Iași', 'Timiszoara': 'Timișoara', 'Oradea': 'Oradea', 'Sighișoara': 'Sighișoara', 'Stambuł': 'İstanbul',
  'Adrianopol': 'Edirne', 'Edirne': 'Edirne', 'Smyrna': 'İzmir', 'Izmir': 'İzmir', 'Ankara': 'Ankara',
  'Antalya': 'Antalya', 'Kiszyniów': 'Chișinău', 'Lwów': 'Lviv', 'Kijów': 'Kyiv', 'Odessa': 'Odesa',
  'Użhorod': 'Uzhhorod', 'Czerniowce': 'Chernivtsi', 'Opatija': 'Opatija', 'Krk': 'Krk', 'Hvar': 'Hvar',
  'Korczula': 'Korčula', 'Bol': 'Bol', 'Supetar': 'Supetar', 'Biograd na Moru': 'Biograd na Moru', 'Vodice': 'Vodice',
  'Primošten': 'Primošten', 'Baška Voda': 'Baška Voda', 'Tučepi': 'Tučepi', 'Podgora': 'Podgora', 'Brela': 'Brela',
  'Cavtat': 'Cavtat', 'Ston': 'Ston', 'Plitwice': 'Plitvička Jezera', 'Nin': 'Nin', 'Novalja': 'Novalja',
  'Senj': 'Senj', 'Crikvenica': 'Crikvenica', 'Umag': 'Umag', 'Novigrad': 'Novigrad', 'Labin': 'Labin',
  'Rab': 'Rab', 'Bohinj': 'Bohinjska Bistrica', 'Postojna': 'Postojna', 'Kranjska Gora': 'Kranjska Gora', 'Portorož': 'Portorož',
  'Izola': 'Izola', 'Tivat': 'Tivat', 'Petrowac': 'Petrovac', 'Sveti Stefan': 'Sveti Stefan', 'Virpazar': 'Virpazar',
  'Ksamil': 'Ksamil', 'Himara': 'Himarë', 'Pogradec': 'Pogradec', 'Korcza': 'Korçë', 'Meteory': 'Kalabaka',
  'Olimpia': 'Archaia Olympia', 'Mykeny': 'Mykines', 'Epidaur': 'Epidavros', 'Sparta': 'Sparti', 'Monemwazja': 'Monemvasia',
  'Pireus': 'Peiraias', 'Katerini': 'Katerini', 'Litochoro': 'Litochoro', 'Neos Marmaras': 'Neos Marmaras', 'Platamonas': 'Platamonas',
  'Sarti': 'Sarti', 'Korfu': 'Kerkyra', 'Lefkada': 'Lefkada', 'Preweza': 'Preveza', 'Nafpaktos': 'Nafpaktos',
  'Galaksidi': 'Galaxidi', 'Areopoli': 'Areopoli', 'Gythio': 'Gytheio', 'Chania': 'Chania', 'Retimno': 'Rethymno',
  'Riva del Garda': 'Riva del Garda', 'Sirmione': 'Sirmione', 'Desenzano': 'Desenzano del Garda', 'Malcesine': 'Malcesine', 'Bardolino': 'Bardolino',
  'Lazise': 'Lazise', 'Limone sul Garda': 'Limone sul Garda', 'Como': 'Como', 'Bellagio': 'Bellagio', 'Stresa': 'Stresa',
  'Verbania': 'Verbania', 'Monterosso': 'Monterosso al Mare', 'La Spezia': 'La Spezia', 'Sorrento': 'Sorrento', 'Amalfi': 'Amalfi',
  'Positano': 'Positano', 'Salerno': 'Salerno', 'Pompeje': 'Pompei', 'Tropea': 'Tropea', 'Taormina': 'Taormina',
  'Katania': 'Catania', 'Syrakuzy': 'Siracusa', 'Agrygent': 'Agrigento', 'Lecce': 'Lecce', 'Alberobello': 'Alberobello',
  'Matera': 'Matera', 'Caorle': 'Caorle', 'Bibione': 'Bibione', 'Lignano': 'Lignano Sabbiadoro', 'Jesolo': 'Jesolo',
  'Chioggia': 'Chioggia', 'Orvieto': 'Orvieto', 'San Gimignano': 'San Gimignano', 'Livorno': 'Livorno', 'Viareggio': 'Viareggio',
  'Akwileja': 'Aquileia', 'Udine': 'Udine', 'Meran': 'Merano', 'Siena': 'Siena', 'Hallstatt': 'Hallstatt',
  'Zell am See': 'Zell am See', 'Bad Gastein': 'Bad Gastein', 'Villach': 'Villach', 'Lienz': 'Lienz', 'Kitzbühel': 'Kitzbühel',
  'Mayrhofen': 'Mayrhofen', 'Sölden': 'Sölden', 'Bad Ischl': 'Bad Ischl', 'Sankt Wolfgang': 'Sankt Wolfgang im Salzkammergut', 'Berchtesgaden': 'Berchtesgaden',
  'Garmisch-Partenkirchen': 'Garmisch-Partenkirchen', 'Füssen': 'Füssen', 'Lindau': 'Lindau', 'Konstancja': 'Konstanz', 'Heidelberg': 'Heidelberg',
  'Rothenburg': 'Rothenburg ob der Tauber', 'Bamberga': 'Bamberg', 'Wirzburg': 'Würzburg', 'Binz': 'Binz', 'Sassnitz': 'Sassnitz',
  'Stralsund': 'Stralsund', 'Warnemünde': 'Warnemünde', 'Heringsdorf': 'Heringsdorf', 'Ahlbeck': 'Ahlbeck', 'Interlaken': 'Interlaken',
  'Zermatt': 'Zermatt', 'Grindelwald': 'Grindelwald', 'Montreux': 'Montreux', 'Sankt Moritz': 'St. Moritz', 'Annecy': 'Annecy',
  'Chamonix': 'Chamonix-Mont-Blanc', 'Carcassonne': 'Carcassonne', 'Arles': 'Arles', 'Nimes': 'Nîmes', 'Biarritz': 'Biarritz',
  'La Rochelle': 'La Rochelle', 'Saint-Malo': 'Saint-Malo', 'Mont-Saint-Michel': 'Le Mont-Saint-Michel', 'Kolmar': 'Colmar', 'Cannes': 'Cannes',
  'Antibes': 'Antibes', 'Menton': 'Menton', 'Monako': 'Monaco', 'Saint-Tropez': 'Saint-Tropez', 'Ajaccio': 'Ajaccio',
  'Benidorm': 'Benidorm', 'Alicante': 'Alicante', 'Tarragona': 'Tarragona', 'Salou': 'Salou', 'Lloret de Mar': 'Lloret de Mar',
  'Toledo': 'Toledo', 'Segowia': 'Segovia', 'Salamanka': 'Salamanca', 'Gibraltar': 'Gibraltar', 'Marbella': 'Marbella',
  'Ronda': 'Ronda', 'Lagos': 'Lagos', 'Albufeira': 'Albufeira', 'Sintra': 'Sintra', 'Nazare': 'Nazaré',
  'Fatima': 'Fátima', 'Evora': 'Évora', 'Czeski Krumlow': 'Český Krumlov', 'Kutna Hora': 'Kutná Hora', 'Mariańskie Łaźnie': 'Mariánské Lázně',
  'Liberec': 'Liberec', 'Szpindlerowy Młyn': 'Špindlerův Mlýn', 'Stary Smokowiec': 'Starý Smokovec', 'Lewocza': 'Levoča', 'Bardiów': 'Bardejov',
  'Liptowski Mikułasz': 'Liptovský Mikuláš', 'Hévíz': 'Hévíz', 'Keszthely': 'Keszthely', 'Tihany': 'Tihany', 'Szentendre': 'Szentendre',
  'Wyszehrad': 'Visegrád', 'Ostrzyhom': 'Esztergom', 'Tokaj': 'Tokaj', 'Miszkolc': 'Miskolc', 'Sozopol': 'Sozopol',
  'Bansko': 'Bansko', 'Bałczik': 'Balchik', 'Pomorie': 'Pomorie', 'Mamaja': 'Mamaia', 'Suczawa': 'Suceava',
  'Sinaia': 'Sinaia', 'Bran': 'Bran', 'Amsterdam': 'Amsterdam', 'Rotterdam': 'Rotterdam', 'Utrecht': 'Utrecht',
  'Maastricht': 'Maastricht', 'Lowanium': 'Leuven', 'Ostenda': 'Oostende', 'Dinant': 'Dinant', 'Alesund': 'Ålesund',
  'Geiranger': 'Geiranger', 'Flam': 'Flåm', 'Svolvaer': 'Svolvær', 'Kristiansand': 'Kristiansand', 'Larvik': 'Larvik',
  'Visby': 'Visby', 'Kalmar': 'Kalmar', 'Ystad': 'Ystad', 'Karlskrona': 'Karlskrona', 'Kiruna': 'Kiruna',
  'Skagen': 'Skagen', 'Ribe': 'Ribe', 'Esbjerg': 'Esbjerg', 'Hirtshals': 'Hirtshals', 'Troki': 'Trakai',
  'Połąga': 'Palanga', 'Jurmała': 'Jūrmala', 'Turku': 'Turku', 'Rovaniemi': 'Rovaniemi', 'Goreme': 'Göreme',
  'Kapadocja': 'Göreme', 'Efez': 'Selçuk', 'Bodrum': 'Bodrum', 'Fethiye': 'Fethiye', 'Marmaris': 'Marmaris',
  'Kusadasi': 'Kuşadası',
}).map(([pl, local]) => [pl.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l'), [local, pl]]));

const KRAJ_PL = { AD: 'Andora', AL: 'Albania', AT: 'Austria', BA: 'Bośnia i Hercegowina', BE: 'Belgia', BG: 'Bułgaria', BY: 'Białoruś',
  CH: 'Szwajcaria', CY: 'Cypr', CZ: 'Czechy', DE: 'Niemcy', DK: 'Dania', EE: 'Estonia', ES: 'Hiszpania', FI: 'Finlandia', FR: 'Francja',
  GB: 'Wielka Brytania', GE: 'Gruzja', GI: 'Gibraltar', GR: 'Grecja', HR: 'Chorwacja', HU: 'Węgry', IE: 'Irlandia', IS: 'Islandia', IT: 'Włochy',
  LI: 'Liechtenstein', LT: 'Litwa', LU: 'Luksemburg', LV: 'Łotwa', MC: 'Monako', MD: 'Mołdawia', ME: 'Czarnogóra', MK: 'Macedonia Północna',
  MT: 'Malta', NL: 'Holandia', NO: 'Norwegia', PL: 'Polska', PT: 'Portugalia', RO: 'Rumunia', RS: 'Serbia', SE: 'Szwecja', SI: 'Słowenia',
  SK: 'Słowacja', SM: 'San Marino', TR: 'Turcja', UA: 'Ukraina', VA: 'Watykan', XK: 'Kosowo' };
const foldName = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l').replace(/ß/g, 'ss');

// indeks miejscowości budowany raz na instancję Workera
let CITY_IDX = null;
function cityIndex() {
  if (CITY_IDX) return CITY_IDX;
  // polska nazwa → nazwa lokalna ze słownika (np. Wiedeń → Wien), żeby działało też „Wien”
  const exLocalByPl = {}, exPlByLocal = {};
  for (const [, [local, pl]] of Object.entries(EXONYMS)) { exLocalByPl[foldName(pl)] = local; exPlByLocal[foldName(local)] = pl; }
  CITY_IDX = MIASTA.miasta.map(([name, pl, ascii, lat, lon, cc, pop]) => {
    const plName = pl || exPlByLocal[foldName(name)] || exPlByLocal[foldName(ascii || name)] || '';
    const keys = new Set([name, pl, ascii, plName, exLocalByPl[foldName(plName)] || ''].filter(Boolean).map(foldName));
    return { name, pl: plName, lat, lon, cc, pop, keys: [...keys] };
  });
  return CITY_IDX;
}
function searchCities(q) {
  const fq = foldName(q.trim());
  if (fq.length < 2) return [];
  const hits = [];
  for (const c of cityIndex()) {
    let s = 0;
    for (const k of c.keys) {
      if (k === fq) { s = 3; break; }
      if (k.startsWith(fq)) s = Math.max(s, 2);
      else if (s < 1 && (k.includes(' ' + fq) || k.includes('-' + fq))) s = 1;
    }
    if (s) hits.push([s, c]);
  }
  hits.sort((a, b) => b[0] - a[0] || b[1].pop - a[1].pop);
  return hits.slice(0, 6).map(([, c]) => {
    const shown = c.pl || c.name;
    return { name: shown, label: shown + (c.pl && foldName(c.pl) !== foldName(c.name) ? ' (' + c.name + ')' : '') + ', ' + (KRAJ_PL[c.cc] || c.cc),
      lon: c.lon, lat: c.lat, country: c.cc };
  });
}

async function handleGeocode(url, env, cors) {
  if (!env.ORS_API_KEY) {
    return json({ error: 'Worker nie ma sekretu ORS_API_KEY.' }, 500, cors);
  }
  const q = (url.searchParams.get('q') || '').replace(/\s+/g, ' ').trim();
  if (q.length < 3 || q.length > 80) {
    return json({ error: 'Wpisz od 3 do 80 znaków.' }, 400, cors);
  }

  const cacheKey = new Request('https://cache.gdzieponiesie.internal/geo/' + await sha256('g5|' + q.toLowerCase()));
  const cached = await caches.default.match(cacheKey);
  if (cached) return json(await cached.json(), 200, cors, { 'X-Cache': 'HIT' });

  // 0) własna baza miejscowości (GeoNames): polskie i oryginalne nazwy, duże miasta na górze
  const local = searchCities(q);
  if (local.length) return json({ results: local, source: 'geonames' }, 200, cors, { 'X-Source': 'geonames' });

  // 1) polskie nazwy miast (Londyn, Ateny, Wiedeń…) → nazwa, którą zna geokoder
  const fold = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ł/g, 'l');
  const ex = EXONYMS[fold(q)] || (fold(q).length >= 5 ? Object.entries(EXONYMS).find(([k]) => k.startsWith(fold(q)))?.[1] : null);
  const text = ex ? ex[0] : q;

  const ask = async (layers, txt = text) => {
    const params = new URLSearchParams({
      api_key: env.ORS_API_KEY, text: txt, size: '8', lang: 'pl',
      'boundary.rect.min_lon': '-25', 'boundary.rect.min_lat': '30', 'boundary.rect.max_lon': '45', 'boundary.rect.max_lat': '72',
    });
    if (layers) params.set('layers', layers);
    const res = await fetch(GEOCODE_URL + '?' + params, { headers: { Authorization: env.ORS_API_KEY || '' }, signal: AbortSignal.timeout(8000) });
    if (res.status === 429) throw Object.assign(new Error('Limit wyszukiwań adresów wyczerpany. Spróbuj później.'), { code: 429 });
    if (!res.ok) throw Object.assign(new Error('Wyszukiwarka adresów zwróciła błąd (' + res.status + ').'), { code: 502 });
    return (await res.json()).features || [];
  };

  // 2) najpierw miejscowości i regiony (bez ulic, sklepów i stacji), dopiero potem wszystko
  let feats;
  try {
    // tylko miejscowości (miasta, wsie, gminy) – bez ulic, sklepów, stacji i regionów
    const COARSE = 'locality,localadmin';
    feats = await ask(COARSE);
    if (ex) feats = feats.concat(await ask(COARSE, q));   // np. „Praga” – także dzielnica Warszawy
  } catch (e) {
    const code = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'GP-302' : e.code === 429 ? 'GP-301' : 'GP-303';
    await logEvent(env, { code, path: '/geocode', detail: q + ' | ' + e.message });
    return json({ error: 'Wyszukiwanie miejscowości chwilowo nie działa.', code }, 502, cors);
  }

  const seen = new Set();
  const results = [];
  for (const f of feats) {
    const [lon, lat] = f.geometry?.coordinates || [];
    let label = f.properties?.label;
    if (typeof lon !== 'number' || typeof lat !== 'number' || !label || seen.has(label)) continue;
    seen.add(label);
    // znana polska nazwa miasta na początku etykiety (Ateny, Grecja zamiast Athens, Greece)
    if (ex && results.length === 0 && ['locality', 'localadmin', 'borough'].includes(f.properties?.layer)) label = ex[1] + ', ' + label.split(', ').slice(1).join(', ');
    results.push({ label, lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5, country: ISO3_TO_ISO2[f.properties?.country_a] || null });
    if (results.length >= 6) break;
  }

  const body = { results };
  await caches.default.put(cacheKey, new Response(JSON.stringify(body), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + GEOCODE_CACHE_SECONDS },
  }));
  return json(body, 200, cors, { 'X-Cache': 'MISS' });
}

async function handleRoute(request, env, cors) {
  if (!env.ORS_API_KEY) {
    return json({ error: 'Worker nie ma sekretu ORS_API_KEY.' }, 500, cors);
  }

  let body;
  try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }

  const via = Array.isArray(body.via) ? body.via : [];
  const points = [body.from, ...via, body.to];
  if (points.length > 8 || !points.every(isPoint)) {
    return json({ error: 'Punkty muszą być w formacie [długość, szerokość], w Europie, maks. 8.' }, 400, cors);
  }

  // Zawsze profil osobowy ORS – w testach sprawdzał się lepiej niż ciężarowy przy wstępnym planowaniu.
  // Masa powyżej 3,5 t jest przyjmowana; inne opłaty dla cięższych kamperów liczy strona.
  // Żeby wrócić do profilu ciężarowego, ustaw USE_HGV = true.
  const USE_HGV = false;
  const weight = clampNum(body.camper?.weight, 1, 18, 3.5);
  const heavy = USE_HGV && weight > 3.5;
  const dims = heavy ? {
    weight: Math.round(weight * 10) / 10,
    height: clampNum(body.camper?.height, 2, 4.5, 3.2),
    length: clampNum(body.camper?.length, 4, 18, 8),
    width: clampNum(body.camper?.width, 1.8, 2.6, 2.35),
  } : null;
  const fuel = {
    l100: clampNum(body.fuel?.l100, 4, 30, 10),
    type: FUEL_TYPES.has(body.fuel?.type) ? body.fuel.type : 'diesel',
  };

  // Węgry: kamper zawsze D2 (polskie dowody nie mają pola J – za D1 grozi mandat).
  const huCategory = 'D2';

  const variantId = body.variant;
  const variant = Object.prototype.hasOwnProperty.call(VARIANTS, variantId) ? VARIANTS[variantId] : null;
  if (!variant) {
    return json({ error: 'Nieznany wariant trasy (fast, shortest albo free).' }, 400, cors);
  }

  const o = body.options || {};
  const avoidHighways = o.avoid_highways === true;
  const avoidFerries = o.avoid_ferries === true;
  const avoidCountries = Array.isArray(o.avoid_countries) ? [...new Set(o.avoid_countries)].sort() : [];
  if (avoidCountries.length > 10 || !avoidCountries.every((k) => typeof k === 'string' && ISO_TO_ID[k])) {
    return json({ error: 'Niepoprawna lista krajów do ominięcia (maks. 10, kody ISO, np. AT, SK).' }, 400, cors);
  }

  // W cache trzymamy samą trasę. Koszt zależy od paliwa, więc liczymy go przy każdej odpowiedzi.
  const cacheKey = new Request('https://cache.gdzieponiesie.internal/route/' + await sha256(JSON.stringify({
    v: ROUTE_FORMAT, variantId, points, avoidHighways, avoidFerries, avoidCountries, dims,
  })));
  let route;
  let hit = false;
  const kvKey = 'route:' + cacheKey.url.split('/').pop();
  const cached = await caches.default.match(cacheKey);
  if (cached) {
    route = await cached.json();
    hit = true;
  } else if (env.NK && (route = await cGet(kvKey))) {
    // KV jest wspólny dla wszystkich serwerowni Cloudflare – ta sama trasa nie idzie drugi raz do ORS
    hit = true;
    await caches.default.put(cacheKey, new Response(JSON.stringify(route), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + CACHE_SECONDS } }));
  } else {
    // limit ORS wyczerpany – nie pytamy do północy UTC (każde kolejne zapytanie i tak by odbiło)
    const q = env.NK && await env.NK.get('ors:quota');
    if (q) return json({ error: 'Wyznaczanie tras jest chwilowo niedostępne.', code: 'GP-103' }, 503, cors);
    const res = await orsRoute(buildPayload(variant, { points, avoidHighways, avoidFerries, avoidCountries, dims }), env, heavy);
    if (!res.ok) {
      const os = res.orsStatus;
      const code = os === 403 ? 'GP-101' : os === 429 ? 'GP-102' : os === 404 ? 'GP-104' : res.status === 504 ? 'GP-105' : 'GP-1' + (os || res.status || 0);
      await logEvent(env, { code, path: '/route', detail: res.error + (res.detail && !String(res.error).includes(res.detail) ? ' | ' + res.detail : ''),
        variant: variantId, from: points[0], to: points[points.length - 1] });
      if (env.NK && (os === 403 || os === 429)) {
        // 429 = limit na minutę (40/min) – przerwa 1 min; 403 = limit dzienny – przerwa 30 min, potem próbujemy znowu
        await env.NK.put('ors:quota', String(os), { expirationTtl: os === 429 ? 60 : 1800 });
      }
      // użytkownik widzi prosty komunikat z kodem; szczegóły są w dzienniku (/admin/log)
      const userMsg = os === 404 ? res.error : 'Nie udało się wyznaczyć trasy.';
      return json({ error: userMsg, code }, os === 404 ? 404 : 502, cors);
    }
    // profil ciężarowy ma już wolniejsze prędkości, więc bez dodatkowego mnożnika
    route = { id: variantId, title: variant.title, profile: heavy ? 'hgv' : 'car', ...summarize(res.data, heavy ? 1 : TIME_FACTOR) };
    await caches.default.put(cacheKey, new Response(JSON.stringify(route), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + CACHE_SECONDS },
    }));
    if (env.NK) await cPut(kvKey, route, ROUTE_KV_SECONDS);
  }

  const [fx, fuelData] = await Promise.all([getFx(), getFuelPrices(Object.keys(route.countries), env)]);
  const cost = estimateCost(route, fuel, fx, fuelData, huCategory);
  return json({
    ...route, cost,
    fuel: { type: fuel.type, source: cost.fuel_source, updated: cost.fuel_updated, fx_source: fx.source },
    options: { avoid_highways: avoidHighways, avoid_ferries: avoidFerries, avoid_countries: avoidCountries },
  }, 200, cors, { 'X-Cache': hit ? 'HIT' : 'MISS' });
}

function buildPayload(variant, { points, avoidHighways, avoidFerries, avoidCountries, dims }) {
  const options = {};
  if (dims) {
    options.vehicle_type = 'hgv';
    options.profile_params = { restrictions: dims };
  }
  if (avoidCountries.length) options.avoid_countries = avoidCountries.map((k) => ISO_TO_ID[k]);
  const features = [];
  if (avoidHighways) features.push('highways');
  if (avoidFerries) features.push('ferries');
  if (!variant.tolls) features.push('tollways');
  if (features.length) options.avoid_features = features;

  const payload = {
    coordinates: points,
    // promień „przyciągania” punktu do drogi: porty promowe i punkty z geokodera często leżą kilkaset metrów od drogi
    radiuses: points.map(() => 5000),
    preference: variant.preference,
    extra_info: ['tollways', 'countryinfo', 'waycategory'],
    elevation: true, // wysokości punktów – do wykresu profilu trasy
  };
  if (Object.keys(options).length) payload.options = options;
  return payload;
}

async function orsRoute(payload, env, heavy = false) {
  // Jedno ponowienie po timeoucie, błędzie sieci albo błędzie 5xx. Błędy 4xx są ostateczne.
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    last = await orsOnce(payload, env, heavy ? ORS_URL_HGV : ORS_URL);
    if (last.ok || !last.retry) return last;
  }
  return last;
}

async function orsOnce(payload, env, endpoint = ORS_URL) {
  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: env.ORS_API_KEY,
        'Content-Type': 'application/json',
        Accept: 'application/geo+json, application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(ORS_TIMEOUT_MS),
    });
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || /timeout|aborted/i.test(String(e.message)));
    return {
      ok: false, status: 504, retry: true,
      error: timeout
        ? 'ORS nie zdążył policzyć tej trasy (publiczny serwer jest wolny). Spróbuj ponownie albo zmień ustawienia.'
        : 'ORS nie odpowiedział: ' + e.message,
    };
  }

  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* zostaje null */ }

  if (res.status === 429) return { ok: false, status: 429, orsStatus: 429, error: 'Limit zapytań ORS wyczerpany. Spróbuj później.', detail: text.slice(0, 200) };
  if (res.status === 404) {
    return { ok: false, status: 404, orsStatus: 404, error: 'Nie znaleziono trasy przy tych ograniczeniach. Odznacz część omijanych krajów albo autostrad.', detail: text.slice(0, 200) };
  }
  if (!res.ok || !data?.features?.[0]) {
    const msg = data?.error?.message || (typeof data?.error === 'string' ? data.error : text.slice(0, 300));
    return { ok: false, status: 502, orsStatus: res.status, retry: res.status >= 500, error: `ORS odpowiedział kodem ${res.status}: ${msg}`, detail: msg };
  }
  return { ok: true, data };
}

// Zamienia kwotę w walucie kraju na złote.
function toPln(value, currency, fx) {
  if (typeof value !== 'number' || !(value > 0) || !currency) return null;
  const rate = fx.rates[currency.toUpperCase()];
  return rate ? value * rate : null;
}

function estimateCost(r, fuel, fx, fuelData, huCategory = 'D2') {
  // Paliwo liczymy osobno dla każdego kraju: litry z km w kraju razy lokalna cena (po przeliczeniu na zł).
  const liveCountries = fuelData.byCountry;
  const livePrices = [];
  for (const code of Object.keys(r.countries)) {
    const p = livePrice(liveCountries[code], fuel.type, fx);
    if (p !== null) livePrices.push(p);
  }
  const avgLive = livePrices.length ? livePrices.reduce((a, b) => a + b, 0) / livePrices.length : null;
  const fallbackPrice = avgLive ?? FUEL_DEFAULTS_PLN[fuel.type];

  let fuelPln = 0, liveKm = 0, totalKm = 0;
  const fuelByCountry = {};
  for (const [code, km] of Object.entries(r.countries)) {
    const live = livePrice(liveCountries[code], fuel.type, fx);
    const price = live ?? fallbackPrice;
    const pln = (km * fuel.l100 / 100) * price;
    fuelPln += pln;
    fuelByCountry[code] = { pln: Math.round(pln), price: Math.round(price * 100) / 100, live: live !== null };
    totalKm += km;
    if (live !== null) liveKm += km;
  }
  const source = liveKm === 0 ? 'fallback' : (liveKm >= totalKm * 0.999 ? 'live' : 'mixed');
  const updatedDates = Object.values(liveCountries).map((c) => c?.updated).filter(Boolean).sort();

  const byCountry = {};
  const unpriced = [];
  let tollsPln = 0;
  for (const [code, km] of Object.entries(r.toll_by_country)) {
    let pln = null;
    const v = VIGNETTES[code];
    if (v) {
      if (v.eur !== undefined) pln = v.eur * fx.rates.EUR;
      else {
        const amount = code === 'HU' ? v[huCategory] : v.amount;
        pln = toPln(amount, v.cur, fx);
      }
    } else if (PER_KM[code] !== undefined) {
      pln = km * PER_KM[code] * fx.rates.EUR;
    }
    if (pln === null) { unpriced.push(code); continue; }
    tollsPln += pln;
    byCountry[code] = Math.round(pln);
  }
  return {
    fuel_pln: Math.round(fuelPln),
    tolls_pln: Math.round(tollsPln),
    total_pln: Math.round(fuelPln + tollsPln),
    tolls_by_country_pln: byCountry,
    fuel_by_country: fuelByCountry,
    fuel_source: source,
    fuel_updated: updatedDates.length ? updatedDates[updatedDates.length - 1] : null,
    unpriced,
  };
}

// Cena wybranego paliwa w zł/l dla kraju z danych API (albo null, gdy brak).
function livePrice(c, type, fx) {
  if (!c) return null;
  const local = toPln(c[type], c.currency, fx);
  if (local !== null) return local;
  if (type === 'lpg' && typeof c.lpg_eur === 'number' && c.lpg_eur > 0) return c.lpg_eur * fx.rates.EUR;
  return null;
}

// ---- Kursy walut z NBP (tabela A, średnie kursy w zł) ----
async function getFx() {
  const key = new Request('https://cache.gdzieponiesie.internal/fx/nbp-a');
  const cached = await caches.default.match(key);
  if (cached) return await cached.json();

  let fx = { source: 'fallback', rates: { ...FX_FALLBACK } };
  try {
    const res = await fetch('https://api.nbp.pl/api/exchangerates/tables/A/?format=json', {
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const table = (await res.json())?.[0];
      const rates = { PLN: 1 };
      for (const r of table?.rates || []) if (r.code && r.mid > 0) rates[r.code] = r.mid;
      if (rates.EUR) {
        for (const [cur, perEur] of Object.entries(EUR_PER)) rates[cur] = rates.EUR / perEur;
        fx = { source: 'nbp', date: table.effectiveDate || null, rates: { ...FX_FALLBACK, ...rates } };
      }
    }
  } catch { /* zostają kursy awaryjne */ }
  for (const [cur, perEur] of Object.entries(EUR_PER)) fx.rates[cur] ??= fx.rates.EUR / perEur;

  await caches.default.put(key, new Response(JSON.stringify(fx), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + (fx.source === 'nbp' ? FX_CACHE_SECONDS : 600) },
  }));
  return fx;
}

// ---- Ceny paliwa: tylko odczyt z KV (zapisuje je cron raz na dobę) ----
// Ceny paliw z dwóch źródeł:
//  - fuel_eu: Weekly Oil Bulletin Komisji Europejskiej (27 krajów UE, co tydzień; zapisuje GitHub Actions „Ceny paliw UE”),
//  - fuel:    nakordoni.eu (cron Workera; tylko kraje zatwierdzone na koncie, np. HR, MK).
// Dla krajów UE bazą jest biuletyn; nakordoni nadpisuje go tylko świeżymi danymi (do 3 dni). Poza UE – nakordoni.
async function mergedFuel(env) {
  if (!env.NK) return { byCountry: {}, updated: null, sources: [] };
  const [eu, nk] = await Promise.all([env.NK.get('fuel_eu', 'json'), env.NK.get('fuel', 'json')]);
  const byCountry = {}, src = {};
  for (const [c, d] of Object.entries(eu?.byCountry || {})) { byCountry[c] = d; src[c] = 'eu'; }
  const fresh = (iso) => iso && (Date.now() - new Date(iso)) / 3600e3 < 72;
  for (const [c, d] of Object.entries(nk?.byCountry || {})) {
    if (!byCountry[c] || fresh(nk.fetchedAt?.[c])) { byCountry[c] = d; src[c] = 'nakordoni'; }
  }
  const sources = [];
  if (Object.values(src).includes('eu')) sources.push({ name: 'Komisja Europejska – Weekly Oil Bulletin', date: eu.date || null });
  if (Object.values(src).includes('nakordoni')) sources.push({ name: 'nakordoni.eu', date: nk.updated || null });
  return { byCountry, src, sources, updated: eu?.date || nk?.updated || null };
}
let fuelMem = null, fuelMemAt = 0;
async function getFuelPrices(codes, env) {
  if (!env.NK) return { byCountry: {} };
  if (!fuelMem || Date.now() - fuelMemAt > 10 * 60 * 1000) {
    fuelMem = await mergedFuel(env);
    fuelMemAt = Date.now();
  }
  const byCountry = {};
  for (const c of new Set(codes)) if (fuelMem.byCountry?.[c]) byCountry[c] = fuelMem.byCountry[c];
  return { byCountry };
}

function haversineKm(a, b) {
  const r = 6371, rad = Math.PI / 180;
  const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

function roundSorted(map) {
  return Object.fromEntries(
    Object.entries(map).map(([k, v]) => [k, Math.round(v)]).filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1])
  );
}

function summarize(geo, timeFactor) {
  const f = geo.features[0];
  const coords = f.geometry.coordinates;
  const p = f.properties;
  const n = Math.max(coords.length - 1, 0);

  // Kraj i płatność każdego odcinka między kolejnymi punktami trasy.
  const countryAt = new Array(n).fill('?');
  for (const [a, b, id] of p.extras?.countryinfo?.values ?? []) {
    const code = COUNTRIES[id] || '#' + id;
    for (let i = a; i < b && i < n; i++) countryAt[i] = code;
  }
  const tollAt = new Array(n).fill(false);
  const tolls = [];
  for (const [a, b, v] of p.extras?.tollways?.values ?? []) {
    if (v === 1) { tolls.push([a, b]); for (let i = a; i < b && i < n; i++) tollAt[i] = true; }
  }
  // odcinki promowe (waycategory, bit 8 = prom)
  const ferries = [];
  for (const [a, b, v] of p.extras?.waycategory?.values ?? []) {
    if (v & 8) {
      const last = ferries[ferries.length - 1];
      if (last && last[1] === a) last[1] = b; else ferries.push([a, b]);
    }
  }

  const km = {}, toll = {};
  let tollTotal = 0, cum = 0, prev = null;
  const crossings = [], path = [];
  for (let i = 0; i < n; i++) {
    const d = haversineKm(coords[i], coords[i + 1]);
    const c = countryAt[i];
    km[c] = (km[c] || 0) + d;
    if (tollAt[i]) { toll[c] = (toll[c] || 0) + d; tollTotal += d; }
    if (c !== '?' && c[0] !== '#' && c !== prev) {
      if (prev) crossings.push(makeCrossing(prev, c, cum, coords[i]));
      path.push(c);
      prev = c;
    }
    cum += d;
  }

  const orsHours = (p.summary?.duration ?? 0) / 3600;
  return {
    km: Math.round((p.summary?.distance ?? 0) / 1000),
    hours: orsHours * timeFactor,
    hours_ors: orsHours,
    toll_km: Math.round(tollTotal),
    countries: roundSorted(km),
    toll_by_country: roundSorted(toll),
    ends: n ? [countryAt[0], countryAt[n - 1]] : [],
    path,
    crossings,
    tolls,
    ferries,
    coords: coords.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]),
    // wysokości n.p.m. (m) dla tych samych punktów; ascent/descent – suma podjazdów i zjazdów z ORS
    elev: coords.length && coords[0].length > 2 ? coords.map((c) => Math.round(c[2])) : null,
    ascent: Math.round(p.ascent ?? 0),
    descent: Math.round(p.descent ?? 0),
  };
}


// ---- Kolejki na granicach: tylko odczyt z KV (zapisuje je cron co 3 h) ----
// GET /border?from=HU&to=RS → przejścia dla samochodów osobowych w kierunku HU → RS.
async function handleBorder(url, env, cors) {
  const from = (url.searchParams.get('from') || '').toUpperCase();
  const to = (url.searchParams.get('to') || '').toUpperCase();
  if (!env.NK) return json({ checkpoints: [], note: 'brak powiązania KV (NK)' }, 200, cors);
  const pair = from + '>' + to;
  const all = await env.NK.get('borders', 'json');
  const hit = all?.pairs?.[pair];
  if (!hit) return json({ from, to, checkpoints: [], note: 'dane pojawią się w ciągu kilku godzin' }, 200, cors, { 'Cache-Control': 'public, max-age=600' });
  return json({ from, to, ...hit, source: 'nakordoni.eu' }, 200, cors, { 'Cache-Control': 'public, max-age=600' });
}

// ===================== CRON: jedyne miejsce, które pyta nakordoni.eu =====================
// Kraje, dla których pobieramy ceny paliwa (raz na dobę). Każdy kraj = 1 zapytanie.
// Kraje zatwierdzone na koncie nakordoni.eu (plan Explorer: 4 w cenie; zmiana w portalu deweloperskim → Account and data).
// Pytamy tylko o nie: inne odpowiadają HTTP 403. Ceny paliw UE i tak są z biuletynu KE (KV fuel_eu).
const NK_APPROVED = ['RS', 'MK', 'BA', 'NO'];
const FUEL_COUNTRIES = NK_APPROVED;
// Pary granic poza Schengen pobierane co 3 h (oba kierunki osobno). Każda para = 1 zapytanie.
// Lista celowo krótka: tylko granice z tras planera. Dopisz parę, gdy dojdzie nowy kierunek.
const BORDER_PAIRS_DEFAULT = (() => {
  // granice poza Schengen na trasach z Polski na Bałkany, do Turcji i na wschód (oba kierunki)
  const g = [['HU', 'RS'], ['HR', 'RS'], ['HR', 'BA'], ['HR', 'ME'], ['RS', 'ME'], ['RS', 'BA'], ['BA', 'ME'], ['RS', 'MK'], ['RS', 'BG'],
    ['RS', 'RO'], ['MK', 'GR'], ['MK', 'BG'], ['MK', 'AL'], ['ME', 'AL'], ['AL', 'GR'], ['BG', 'TR'], ['GR', 'TR'],
    ['PL', 'UA'], ['SK', 'UA'], ['HU', 'UA'], ['RO', 'MD']];
  return g.flatMap(([a, b]) => [a + '>' + b, b + '>' + a]);
})();
const FUEL_EVERY_H = 24;   // paliwo: każdy z krajów NK_APPROVED raz na dobę (4 zapytania)
const NK_DAILY_BUDGET = 185; // limit nakordoni.eu to 200 zapytań na dobę – 15 zostaje w zapasie
const FUEL_PER_RUN = 2;    // ile krajów paliwa na jedno uruchomienie crona (reszta w kolejnych)
const FUEL_HOUR_UTC = 4;   // …o tej godzinie UTC (pierwsze uruchomienie crona po niej)
const BORDERS_EVERY_H = 6; // kolejka każdej granicy z listy co 6 h (42 kierunki × 4 = 168 zapytań na dobę)
const PAUSE_MS = 2000;     // 2 s między zapytaniami – nakordoni.eu odcina serie (429)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function nkFetch(path, key) {
  const res = await fetch(NK_BASE + path, {
    headers: {
      Authorization: 'Bearer ' + key, Accept: 'application/json',
      'User-Agent': 'gdzieponiesie.pl/1.0 (+https://gdzieponiesie.pl; planer tras kamperem)',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json(); // strona blokady (HTML) też skończy się tu błędem
}

async function runNakordoniCron(env, now) {
  if (!env.NK) return;
  const key = nakordoniKey(env);
  if (!key) return; // zły lub brak klucza – nic nie wysyłamy (nakordoni blokuje IP po 2 błędnych kluczach)

  // blokada: dwa uruchomienia naraz nie pytają API podwójnie
  const lock = await env.NK.get('cron:lock');
  if (lock && now - new Date(lock) < 10 * 60 * 1000) return;
  await env.NK.put('cron:lock', now.toISOString(), { expirationTtl: 900 });

  const status = (await env.NK.get('status', 'json')) || {};
  const today = now.toISOString().slice(0, 10);
  if (status.day !== today) { status.day = today; status.calls_today = 0; status.border_calls_today = 0; status.fuel_calls_today = 0; }
  const log = { started: now.toISOString(), border_calls: 0, fuel_calls: 0, errors: [] };
  const hoursSince = (iso) => iso ? (now - new Date(iso)) / 3600000 : Infinity;
  let stop = false;

  // --- budżet: nakordoni.eu daje 200 zapytań na dobę (UTC); my zużywamy najwyżej NK_DAILY_BUDGET ---
  // Na każde uruchomienie przypada równa część tego, co zostało do północy UTC.
  const runsLeft = Math.max(1, Math.ceil((24 - now.getUTCHours()) / 3));
  let allowance = Math.max(0, Math.floor((NK_DAILY_BUDGET - (status.calls_today || 0)) / runsLeft));
  const spend = () => (allowance > 0 ? (allowance--, true) : false);
  log.budget = allowance;

  // --- kolejki: tylko granice z listy, o które ktoś pytał w ostatnich 3 dniach; każda najwyżej co BORDERS_EVERY_H ---
  const prev = (await env.NK.get('borders', 'json')) || { pairs: {} };
  {
    const pairs = { ...prev.pairs };
    const custom = (await env.NK.get('data:granice', 'json'))?.list;
    // tylko granice, których oba kraje są zatwierdzone na koncie nakordoni.eu
    const allowed = new Set((Array.isArray(custom) && custom.length ? custom : BORDER_PAIRS_DEFAULT)
      .filter((p) => p.split('>').every((c) => NK_APPROVED.includes(c))));
    // wszystkie granice z listy, każda najwyżej co BORDERS_EVERY_H; najpierw te, które czekają najdłużej
    // granice z krajem spoza zatwierdzonych na koncie nakordoni.eu (HTTP 403) pomijamy przez 7 dni
    const bskip = prev.skipFor === NK_APPROVED.join() ? (prev.skip || {}) : {};   // zmiana listy krajów → pomijanie od nowa
    const due = [...allowed].filter((p) => !(bskip[p] && new Date(bskip[p]) > now))
      .filter((p) => !pairs[p] || (now.getTime() / 1000 - (pairs[p].fetched_at || 0)) / 3600 >= BORDERS_EVERY_H - 0.25)
      .sort((a, b) => (pairs[a]?.fetched_at || 0) - (pairs[b]?.fetched_at || 0));
    log.borders_due = due.length;
    for (const p of due) {
      if (stop || !spend()) break;
      const path = nkBorderPath(p, 'v4');
      if (!path) continue;
      try {
        log.border_calls++;
        const data = await nkFetch(path, key);
        pairs[p] = { ...normalizeBorder(data), fetched_at: Math.floor(now.getTime() / 1000) };
      } catch (e) {
        log.errors.push(p + ': ' + e.message);
        // 403 = kraj niezatwierdzony na koncie nakordoni.eu – tylko ta granica, reszta idzie dalej
        if (/HTTP 403/.test(e.message)) bskip[p] = new Date(now.getTime() + 864e5).toISOString();   // np. kraj jeszcze w weryfikacji – ponów jutro
        if (/HTTP (401|429)/.test(e.message)) stop = true; // zły klucz lub limit – kończymy do następnego okna
      }
      await sleep(PAUSE_MS);
    }
    if (log.border_calls) await env.NK.put('borders', JSON.stringify({ pairs, skip: bskip, skipFor: NK_APPROVED.join(), updated: now.toISOString() }));
    log.borders_skipped = Object.keys(bskip).filter((p) => new Date(bskip[p]) > now);
  }

  // --- paliwo: każdy kraj raz na dobę, porcjami po FUEL_PER_RUN krajów na uruchomienie (bez serii zapytań) ---
  // Kraje, których nakordoni.eu nie obsługuje (404), pomijamy przez 30 dni.
  const fuelPrev = (await env.NK.get('fuel', 'json')) || { byCountry: {} };
  const skip = fuelPrev.skipFor === NK_APPROVED.join() ? (fuelPrev.skip || {}) : {};   // zmiana listy krajów → od nowa
  const fetchedAt = fuelPrev.fetchedAt || {};
  const due = FUEL_COUNTRIES.filter((c) => !(skip[c] && new Date(skip[c]) > now) && hoursSince(fetchedAt[c]) >= FUEL_EVERY_H - 1)
    .sort((a, b) => hoursSince(fetchedAt[b]) - hoursSince(fetchedAt[a])).slice(0, FUEL_PER_RUN);
  if (!stop && due.length) {
    const byCountry = { ...fuelPrev.byCountry };
    for (const c of due) {
      if (!spend()) break;
      try {
        log.fuel_calls++;
        const payload = await nkFetch('/api/v1/data/fuel?lang=en&country=' + c, key);
        const d = payload?.data?.data ?? payload?.data ?? payload;
        if (d && ['diesel', 'petrol', 'lpg'].some((t) => typeof d[t] === 'number' && d[t] > 0)) {
          byCountry[c] = { country: c, currency: d.currency || null, diesel: d.diesel ?? null, petrol: d.petrol ?? null,
            lpg: d.lpg ?? null, lpg_eur: d.lpg_eur ?? null, updated: d.updated || null };
        }
        fetchedAt[c] = now.toISOString();
      } catch (e) {
        log.errors.push('paliwo ' + c + ': ' + e.message);
        if (/HTTP 404/.test(e.message)) { skip[c] = new Date(now.getTime() + 30 * 864e5).toISOString(); fetchedAt[c] = now.toISOString(); }
        // 403 = kraj niezatwierdzony na koncie nakordoni.eu – pomijamy go 7 dni, pozostałe kraje idą dalej
        if (/HTTP 403/.test(e.message)) { skip[c] = new Date(now.getTime() + 864e5).toISOString(); fetchedAt[c] = now.toISOString(); }
        if (/HTTP (401|429)/.test(e.message)) break;   // zły klucz lub limit – reszta w następnym uruchomieniu
      }
      await sleep(PAUSE_MS);
    }
    await env.NK.put('fuel', JSON.stringify({ byCountry, fetchedAt, skip, skipFor: NK_APPROVED.join(), updated: now.toISOString() }));
    status.fuel_at = now.toISOString();
  } else log.fuel = due.length ? 'pominięte – blokada po błędzie kolejek' : 'wszystkie kraje aktualne';

  status.last_run = log;
  status.border_calls_today += log.border_calls;
  status.fuel_calls_today += log.fuel_calls;
  status.calls_today = status.border_calls_today + status.fuel_calls_today;
  if (log.border_calls) status.borders_at = now.toISOString();
  await env.NK.put('status', JSON.stringify(status));
  await env.NK.delete('cron:lock');
}

async function nkStatus(env) {
  if (!env.NK) return { error: 'Worker nie ma powiązania KV o nazwie NK.' };
  const [status, borders, fuel] = await Promise.all([env.NK.get('status', 'json'), env.NK.get('borders', 'json'), env.NK.get('fuel', 'json')]);
  const pairs = borders?.pairs || {};
  return {
    status: status || 'cron jeszcze nie działał',
    borders: { updated: borders?.updated || null, pairs: Object.keys(pairs).length,
      sample: Object.entries(pairs).slice(0, 1).map(([k, v]) => ({ pair: k, checkpoints: v.checkpoints?.slice(0, 2), raw: v.sample })) },
    fuel: { updated: fuel?.updated || null, countries: Object.keys(fuel?.byCountry || {}) },
  };
}

// Odpowiedź v4 sprowadzona do {checkpoints:[{name, lat, lon, wait_min, updated}]}.
// UWAGA: nazwy pól dobrane ostrożnie (kilka wariantów). Gdy nic nie pasuje, zwracamy "sample"
// z kluczami pierwszego elementu, żeby można było szybko poprawić mapowanie.
function normalizeBorder(payload) {
  const root = payload?.data?.data ?? payload?.data ?? payload;
  const list = Array.isArray(root) ? root
    : (root?.checkpoints || root?.items || root?.points || root?.list || []);
  const pick = (o, keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; };
  const checkpoints = [];
  for (const it of Array.isArray(list) ? list : []) {
    const name = pick(it, ['name', 'title', 'checkpoint', 'name_en', 'pp_name', 'point']);
    const lat = Number(pick(it, ['lat', 'latitude']) ?? pick(it.coords || it.location || {}, ['lat', 'latitude']));
    const lon = Number(pick(it, ['lon', 'lng', 'longitude']) ?? pick(it.coords || it.location || {}, ['lon', 'lng', 'longitude']));
    const wait = parseWait(pick(it, ['wait_min', 'wait_minutes', 'waiting_time', 'wait_time', 'queue_time', 'time', 'wait', 'queue']));
    const updated = pick(it, ['updated', 'updated_at', 'last_update', 'time_update']);
    if (name || wait !== null) checkpoints.push({ name: name ? String(name) : null, lat: Number.isFinite(lat) ? lat : null, lon: Number.isFinite(lon) ? lon : null, wait_min: wait, updated: updated || null });
  }
  const out = { checkpoints };
  if (!checkpoints.some((c) => c.wait_min !== null)) {
    const first = Array.isArray(list) ? list[0] : list;
    out.sample = first && typeof first === 'object' ? trimForProbe(first) : trimForProbe(root);
  }
  return out;
}

// "2h 30m", "02:30", "150", 150, "1.5 h" → minuty
function parseWait(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v >= 0 ? Math.round(v) : null;
  const s = String(v).toLowerCase().trim();
  let m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) return +m[1] * 60 + +m[2];
  const h = /(\d+(?:[.,]\d+)?)\s*(h|godz|hour)/.exec(s), mi = /(\d+)\s*(m|min)/.exec(s);
  if (h || mi) return Math.round((h ? parseFloat(h[1].replace(',', '.')) * 60 : 0) + (mi ? +mi[1] : 0));
  return /^\d+$/.test(s) ? +s : null;
}


// ===================== Miejsca z OpenStreetMap (Overpass) =====================
// Dane © współtwórcy OpenStreetMap (ODbL). Wyniki cache'ujemy 7 dni, żeby nie obciążać Overpass.
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const POI_CACHE_SECONDS = 7 * 24 * 3600;

async function overpass(query) {
  let last = 'brak odpowiedzi';
  for (const ep of OVERPASS) {
    try {
      const res = await fetch(ep, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'gdzieponiesie.pl/1.0 (+https://gdzieponiesie.pl)' },
        body: 'data=' + encodeURIComponent(query),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return (await res.json()).elements || [];
      last = ep.split('/')[2] + ': ' + res.status;
    } catch (e) { last = ep.split('/')[2] + ': ' + String(e.message || e); }
  }
  throw new Error(last);
}
const poiPoint = (e) => ({ lat: e.lat ?? e.center?.lat, lon: e.lon ?? e.center?.lon });
async function poiCached(key, make, cors) {
  const req = new Request('https://cache.gdzieponiesie.internal/poi/' + CACHE_VERSION + '/' + key);
  const hit = await caches.default.match(req);
  if (hit) return json(await hit.json(), 200, cors, { 'X-Cache': 'HIT' });
  let body;
  try { body = await make(); } catch (e) { return json({ items: [], error: 'Mapa miejsc chwilowo niedostępna: ' + e.message }, 200, cors); }
  await caches.default.put(req, new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + POI_CACHE_SECONDS } }));
  return json(body, 200, cors, { 'X-Cache': 'MISS' });
}

// GET /poi?lat=..&lon=..&r=15000 → kempingi (camp_site) i miejsca dla kamperów (caravan_site) w promieniu r metrów
async function handlePoiNear(url, cors) {
  const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
  const r = clampNum(url.searchParams.get('r'), 2000, 30000, 15000);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ error: 'brak lat/lon' }, 400, cors);
  const key = 'near/' + lat.toFixed(2) + ',' + lon.toFixed(2) + '/' + r;
  return poiCached(key, async () => {
    const q = `[out:json][timeout:12];(nwr["tourism"="camp_site"](around:${r},${lat},${lon});nwr["tourism"="caravan_site"](around:${r},${lat},${lon}););out center tags 60;`;
    const items = (await overpass(q)).map((e) => {
      const p = poiPoint(e), t = e.tags || {};
      return { id: e.type[0] + e.id, name: t.name || null, kind: t.tourism === 'caravan_site' ? 'kamper' : 'kemping',
        lat: p.lat, lon: p.lon, web: t.website || t['contact:website'] || null, tel: t.phone || t['contact:phone'] || null,
        fee: t.fee || null, power: t.power_supply || null, d: Math.round(haversineKm([lon, lat], [p.lon, p.lat]) * 10) / 10 };
    }).filter((x) => Number.isFinite(x.lat)).sort((a, b) => a.d - b.d).slice(0, 12);
    return { items, source: 'OpenStreetMap' };
  }, cors);
}

// POST /poi/lpg {pts:[[lon,lat],...]} (do 200 punktów wzdłuż trasy) → stacje z LPG w odległości do 3 km od trasy
async function handlePoiLpg(request, cors) {
  let b; try { b = await request.json(); } catch (e) { return json({ error: 'zły JSON' }, 400, cors); }
  const pts = (Array.isArray(b.pts) ? b.pts : []).filter(isPoint).slice(0, 200);
  if (pts.length < 2) return json({ error: 'za mało punktów' }, 400, cors);
  const key = 'lpg/' + (await sha256(JSON.stringify(pts.map(([x, y]) => [x.toFixed(2), y.toFixed(2)]))));
  return poiCached(key, async () => {
    const line = pts.map(([x, y]) => `${y.toFixed(4)},${x.toFixed(4)}`).join(',');
    const q = `[out:json][timeout:25];nwr["amenity"="fuel"]["fuel:lpg"="yes"](around:3000,${line});out center tags 400;`;
    const items = (await overpass(q)).map((e) => { const p = poiPoint(e), t = e.tags || {};
      return { id: e.type[0] + e.id, name: t.name || t.brand || null, brand: t.brand || null, lat: p.lat, lon: p.lon, hours: t.opening_hours || null }; })
      .filter((x) => Number.isFinite(x.lat));
    return { items, source: 'OpenStreetMap' };
  }, cors);
}


// GET /reverse?lat=..&lon=.. → najbliższa miejscowość z własnej bazy GeoNames (bez ORS) – do nazw noclegów.
// Wybiera większe miasto, jeśli jest niewiele dalej (ludność „przyciąga” w promieniu do 25 km).
async function handleReverse(url, env, cors) {
  const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return json({ error: 'brak lat/lon' }, 400, cors);
  let best = null, bestScore = Infinity, bestD = 0;
  for (const c of cityIndex()) {
    if (Math.abs(c.lat - lat) > 0.5 || Math.abs(c.lon - lon) > 0.8) continue;
    const d = haversineKm([lon, lat], [c.lon, c.lat]);
    if (d > 40) continue;
    const score = d - Math.min(15, Math.log10(Math.max(c.pop, 1000)) * 3 - 9);   // 10 tys. ≈ 3 km premii, 1 mln ≈ 9 km
    if (score < bestScore) { bestScore = score; best = c; bestD = d; }
  }
  const body = best ? { name: best.pl || best.name, country: best.cc, d: Math.round(bestD * 10) / 10 } : { name: null };
  return json(body, 200, cors, { 'Cache-Control': 'public, max-age=2592000' });
}


// GET /prices → ceny paliw (zł/l) ze wszystkich krajów w KV i kurs EUR z NBP – niezależnie od wyznaczania tras.
// Nie pyta nakordoni.eu (dane z crona); kurs NBP z pamięci Workera.
async function handlePrices(env, cors) {
  const [fx, fuel] = await Promise.all([getFx(), mergedFuel(env)]);
  const r2 = (v) => (v === null ? null : Math.round(v * 100) / 100);
  const prices = {};
  for (const [c, d] of Object.entries(fuel.byCountry || {})) {
    prices[c] = { diesel: r2(livePrice(d, 'diesel', fx)), petrol: r2(livePrice(d, 'petrol', fx)), lpg: r2(livePrice(d, 'lpg', fx)),
      updated: d.updated || null, src: fuel.src[c] };
  }
  return json({ eur_pln: r2(fx.rates.EUR), fx_source: fx.source, fx_date: fx.date || null, fuel_updated: fuel.updated, fuel_sources: fuel.sources, prices },
    200, cors, { 'Cache-Control': 'public, max-age=1800' });
}


// ===================== Dziennik błędów (KV „log”, ostatnie 300 wpisów) =====================
// Kody: GP-101 limit dzienny ORS, GP-102 limit na minutę, GP-103 przerwa po limicie, GP-104 brak trasy,
//       GP-105 ORS nie odpowiedział, GP-1xxx inny kod ORS, GP-2xx błędy po stronie przeglądarki,
//       GP-30x wyszukiwanie miejscowości, GP-500 błąd Workera.
const LOG_MAX = 300;
let logWrites = 0, logHour = 0;
// pamięć podręczna w izolacie Workera zamiast KV (KV free: 1000 zapisów/dzień; Cache API nie działa na workers.dev)
const MEMC = new Map(); const MEMC_MAX = 120;
function cGet(k) { const e = MEMC.get(k); if (!e) return null; if (e.exp < Date.now()) { MEMC.delete(k); return null; } MEMC.delete(k); MEMC.set(k, e); return e.v; }
function cPut(k, v, ttl) { if (MEMC.size >= MEMC_MAX) MEMC.delete(MEMC.keys().next().value); MEMC.set(k, { v, exp: Date.now() + (Number(ttl) || 600) * 1000 }); }

async function logEvent(env, entry) {
  if (!env.NK) return;
  const h = Math.floor(Date.now() / 3600e3);
  if (h !== logHour) { logHour = h; logWrites = 0; }
  if (++logWrites > 6) return;                 // limit zapisów na instancję i godzinę (KV ma dzienny limit zapisów)
  try {
    const list = (await env.NK.get('log', 'json')) || [];
    list.unshift({ t: new Date().toISOString(), ...entry });
    await env.NK.put('log', JSON.stringify(list.slice(0, LOG_MAX)));
  } catch { /* dziennik nie może psuć odpowiedzi */ }
}
async function handleClientLog(request, env, cors) {
  let b; try { b = await request.json(); } catch { return json({ ok: false }, 400, cors); }
  const s = (v, n) => String(v ?? '').slice(0, n);
  const code = /^GP-\d{3,4}$/.test(b.code) ? b.code : 'GP-299';
  await logEvent(env, { code, path: 'przeglądarka: ' + s(b.where, 60), detail: s(b.detail, 400), ua: s(request.headers.get('User-Agent'), 120) });
  return json({ ok: true }, 200, cors);
}
async function handleAdminLog(request, env, cors) {
  if (!(await adminUser(request, env))) return json({ error: 'brak dostępu' }, 401, cors);
  if (request.method === 'DELETE') { if (env.NK) await env.NK.put('log', '[]'); return json({ ok: true }, 200, cors); }
  const [list, quota, status] = env.NK ? await Promise.all([env.NK.get('log', 'json'), env.NK.get('ors:quota'), env.NK.get('status', 'json')]) : [[], null, null];
  return json({ version: CACHE_VERSION, ors_block: quota, cron: status?.last_run || null, entries: list || [] }, 200, cors, { 'Cache-Control': 'no-store' });
}


// ===================== Panel administracyjny: konta, sesje, edytowalne dane =====================
// Konta w KV „users” ({email: {salt, hash, it}}), sesje „sess:<sha256(token)>” na 7 dni.
// Pierwsze konto zakłada się raz przez /admin/setup z nagłówkiem Authorization: Bearer <ADMIN_TOKEN>.
const ADMIN_EMAIL = 'pawel@modrzejewski.info';   // tylko ten adres może założyć pierwsze konto (bez tokenu)
const PBKDF2_IT = 5000;   // darmowy plan Workers ma limit czasu CPU; siłę daje dodatkowo sekret ADMIN_TOKEN jako „pieprz”
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const randomToken = (n = 32) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
async function hashPassword(password, salt, env, it = PBKDF2_IT) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password + '|' + (env.ADMIN_TOKEN || '')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: it }, key, 256);
  return b64(bits);
}
function safeEqual(a, b) { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0; }
async function adminUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ') || !env.NK) return null;
  const tok = auth.slice(7);
  if (env.ADMIN_TOKEN && safeEqual(tok, env.ADMIN_TOKEN)) return { email: 'token', setup: true };
  const s = await env.NK.get('sess:' + (await sha256(tok)), 'json');
  return s ? { email: s.email } : null;
}
async function audit(env, email, what) {
  const list = (await env.NK.get('audit', 'json')) || [];
  list.unshift({ t: new Date().toISOString(), email, what });
  await env.NK.put('audit', JSON.stringify(list.slice(0, 200)));
}
const FERRY_KEYS = ['id', 'trasa', 'operator', 'link', 'a', 'b', 'od', 'sezon', 'h', 'opis', 'tylkoNO', 'zachod', 'wschodNie', 'lokalny', 'sprawdzono'];
function validFerries(list) {
  if (!Array.isArray(list) || list.length > 200) return 'lista promów musi być tablicą (maks. 200)';
  const ids = new Set();
  for (const [i, f] of list.entries()) {
    const n = 'Prom ' + (i + 1) + ': ';
    if (!f || typeof f !== 'object') return n + 'zły format';
    if (!/^[a-z0-9-]{3,60}$/.test(f.id || '')) return n + 'id: małe litery, cyfry i myślniki';
    if (ids.has(f.id)) return n + 'id się powtarza'; ids.add(f.id);
    if (!/ – /.test(f.trasa || '')) return n + 'trasa w formacie „Port A – Port B”';
    for (const k of ['a', 'b']) if (!isPoint(f[k])) return n + 'współrzędne portu ' + k.toUpperCase() + ' [dł., szer.]';
    for (const k of ['od', 'sezon', 'h']) if (f[k] != null && !(typeof f[k] === 'number' && f[k] >= 0 && f[k] < 10000)) return n + k + ' musi być liczbą';
    if (f.link && !/^https:\/\//.test(f.link)) return n + 'link musi zaczynać się od https://';
    for (const k of Object.keys(f)) if (!FERRY_KEYS.includes(k)) return n + 'nieznane pole ' + k;
  }
  return null;
}
const CC_OK = (c) => /^[A-Z]{2}$/.test(c);
const str = (v, n) => typeof v === 'string' && v.length <= n;
const DATA_SETS = {
  promy: { label: 'Promy', public: true, validate: validFerries },
  winiety: { label: 'Winiety i opłaty', public: true, validate: (l) => {
    if (!Array.isArray(l) || l.length > 300) return 'lista pozycji (maks. 300)';
    for (const [i, x] of l.entries()) { const n = 'Pozycja ' + (i + 1) + ': ';
      if (!CC_OK(x.kraj)) return n + 'kraj (kod, np. HU)';
      if (!['wszystkie', 'kamper', 'ciezki', 'zestaw'].includes(x.typ)) return n + 'typ pojazdu';
      if (!str(x.k, 120) || !x.k) return n + 'nazwa (np. Winieta 10 dni)';
      if (x.eur != null && !(typeof x.eur === 'number' && x.eur >= 0 && x.eur < 5000)) return n + 'kwota w € (puste = wg km)';
      if (x.link && !/^https:\/\//.test(x.link)) return n + 'link https://';
      if (x.opis != null && !str(x.opis, 400)) return n + 'opis do 400 znaków'; }
    return null; } },
  paliwa: { label: 'Ceny paliw', public: true, validate: (l) => {
    if (!Array.isArray(l) || l.length > 60) return 'lista krajów';
    for (const [i, x] of l.entries()) { const n = 'Wiersz ' + (i + 1) + ': ';
      if (!CC_OK(x.kraj)) return n + 'kraj (kod, np. RS)';
      for (const k of ['on', 'pb', 'lpg']) if (x[k] != null && !(typeof x[k] === 'number' && x[k] > 0 && x[k] < 30)) return n + k.toUpperCase() + ' w zł/l';
      if (x.data != null && !str(x.data, 20)) return n + 'data'; }
    return null; } },
  komunikaty: { label: 'Komunikaty', public: true, validate: (l) => {
    if (!Array.isArray(l) || l.length > 100) return 'lista komunikatów';
    for (const [i, x] of l.entries()) { const n = 'Komunikat ' + (i + 1) + ': ';
      if (!(x.kraj === 'ALL' || CC_OK(x.kraj))) return n + 'kraj (kod albo „ALL”)';
      if (!str(x.tytul, 80) || !x.tytul) return n + 'tytuł do 80 znaków';
      if (!str(x.tekst, 500) || !x.tekst) return n + 'treść do 500 znaków';
      if (x.do != null && x.do !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(x.do)) return n + 'data „ważne do”';
      if (!['info', 'uwaga'].includes(x.poziom || 'info')) return n + 'poziom'; }
    return null; } },
  baner: { label: 'Baner', public: true, validate: (x) => {
    if (x === null) return null;
    if (typeof x !== 'object' || Array.isArray(x)) return 'zły format';
    if (!str(x.tekst, 300)) return 'treść do 300 znaków';
    if (x.do && !/^\d{4}-\d{2}-\d{2}$/.test(x.do)) return 'data „ważny do”';
    if (x.link && !/^https:\/\//.test(x.link)) return 'link https://';
    return null; } },
  listy: { label: 'Listy przed wyjazdem', public: true, validate: (l) => {
    if (!Array.isArray(l) || l.length > 20) return 'lista list (maks. 20)';
    for (const [i, g] of l.entries()) { const n = 'Lista ' + (i + 1) + ': ';
      if (!/^[a-z0-9-]{2,30}$/.test(g.id || '')) return n + 'identyfikator';
      if (!str(g.n, 60) || !g.n) return n + 'nazwa';
      if (!Array.isArray(g.p) || g.p.length > 60) return n + 'punkty (maks. 60)';
      for (const q of g.p) if (!Array.isArray(q) || !str(q[0], 120) || !q[0] || (q[1] != null && !str(q[1], 200))) return n + 'punkt: „nazwa | opis”'; }
    return null; } },
  granice: { label: 'Granice do kolejek', public: false, defaults: () => BORDER_PAIRS_DEFAULT, validate: (l) => {
    if (!Array.isArray(l) || l.length > 80) return 'lista par (maks. 80 kierunków)';
    for (const x of l) if (!/^[A-Z]{2}>[A-Z]{2}$/.test(x) || !nkBorderPath(x, 'v4')) return 'nieobsługiwana para: ' + x;
    return null; } },
};

async function handlePublicData(env, cors) {
  const out = {};
  if (env.NK) {
    const names = Object.keys(DATA_SETS).filter((n) => DATA_SETS[n].public);
    const vals = await Promise.all(names.map((n) => env.NK.get('data:' + n, 'json')));
    names.forEach((n, i) => { out[n] = vals[i]?.list ?? null; });
  }
  return json(out, 200, cors, { 'Cache-Control': 'public, max-age=300' });
}
async function handleAdmin(request, url, env, cors) {
  if (!env.NK) return json({ error: 'brak magazynu KV' }, 500, cors);
  const p = url.pathname, m = request.method;
  const body = async () => { try { return await request.json(); } catch { return {}; } };

  // pierwsze konto bez tokenu: tylko gdy nie ma jeszcze żadnego konta i tylko dla adresu administratora
  if (p === '/admin/setup') {
    const users = (await env.NK.get('users', 'json')) || {};
    const needed = Object.keys(users).length === 0;
    if (m === 'GET') return json({ needed, email: needed ? ADMIN_EMAIL : null }, 200, cors);
    if (m === 'POST') {
      if (!needed) return json({ error: 'Konto administratora już istnieje – zaloguj się.' }, 403, cors);
      const { email = '', password = '' } = await body();
      const e = String(email).toLowerCase().trim();
      if (e !== ADMIN_EMAIL) return json({ error: 'Pierwsze konto można założyć tylko dla adresu administratora.' }, 403, cors);
      if (String(password).length < 10) return json({ error: 'Hasło musi mieć co najmniej 10 znaków.' }, 400, cors);
      const salt = randomToken(16);
      await env.NK.put('users', JSON.stringify({ [e]: { salt, it: PBKDF2_IT, hash: await hashPassword(password, salt, env) } }));
      await audit(env, e, 'założone pierwsze konto administratora');
      return json({ ok: true }, 200, cors);
    }
  }

  // logowanie (z limitem prób na adres IP)
  if (p === '/admin/login' && m === 'POST') {
    const ip = request.headers.get('CF-Connecting-IP') || 'x';
    const rl = Number(await env.NK.get('rl:' + ip)) || 0;
    if (rl >= 8) return json({ error: 'Za dużo prób logowania. Spróbuj za 15 minut.' }, 429, cors);
    const { email = '', password = '' } = await body();
    const users = (await env.NK.get('users', 'json')) || {};
    const u = users[String(email).toLowerCase().trim()];
    const ok = u && safeEqual(await hashPassword(password, u.salt, env, u.it), u.hash);
    if (!ok) {
      await env.NK.put('rl:' + ip, String(rl + 1), { expirationTtl: 900 });
      await logEvent(env, { code: 'GP-401', path: '/admin/login', detail: 'nieudane logowanie: ' + String(email).slice(0, 80) + ' z ' + ip });
      return json({ error: 'Zły e-mail lub hasło.' }, 401, cors);
    }
    const token = randomToken();
    await env.NK.put('sess:' + (await sha256(token)), JSON.stringify({ email: String(email).toLowerCase().trim(), t: Date.now() }), { expirationTtl: 7 * 86400 });
    return json({ token, email: String(email).toLowerCase().trim() }, 200, cors);
  }

  const me = await adminUser(request, env);
  if (!me) return json({ error: 'Zaloguj się.' }, 401, cors);

  if (p === '/admin/logout' && m === 'POST') {
    const tok = (request.headers.get('Authorization') || '').slice(7);
    await env.NK.delete('sess:' + (await sha256(tok)));
    return json({ ok: true }, 200, cors);
  }
  if (p === '/admin/me') return json({ email: me.email }, 200, cors);

  // zakładanie i zmiana konta (pierwsze konto: tylko z ADMIN_TOKEN; potem także zalogowany użytkownik)
  if (p === '/admin/users' && m === 'POST') {
    const { email = '', password = '' } = await body();
    const e = String(email).toLowerCase().trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return json({ error: 'Podaj poprawny e-mail.' }, 400, cors);
    if (String(password).length < 10) return json({ error: 'Hasło musi mieć co najmniej 10 znaków.' }, 400, cors);
    const users = (await env.NK.get('users', 'json')) || {};
    const salt = randomToken(16);
    users[e] = { salt, it: PBKDF2_IT, hash: await hashPassword(password, salt, env) };
    await env.NK.put('users', JSON.stringify(users));
    await audit(env, me.email, 'konto ' + e + ' (założone/zmienione hasło)');
    return json({ ok: true, users: Object.keys(users) }, 200, cors);
  }
  if (p === '/admin/users' && m === 'GET') {
    const users = (await env.NK.get('users', 'json')) || {};
    return json({ users: Object.keys(users) }, 200, cors);
  }
  if (p === '/admin/users' && m === 'DELETE') {
    const { email = '' } = await body();
    const users = (await env.NK.get('users', 'json')) || {};
    if (Object.keys(users).length <= 1) return json({ error: 'Nie można usunąć ostatniego konta.' }, 400, cors);
    delete users[String(email).toLowerCase().trim()];
    await env.NK.put('users', JSON.stringify(users));
    await audit(env, me.email, 'usunięte konto ' + email);
    return json({ ok: true, users: Object.keys(users) }, 200, cors);
  }

  // dane edytowalne: /admin/data/<nazwa> (GET, PUT), /admin/data/<nazwa>/undo (POST)
  const dm = p.match(/^\/admin\/data\/([a-z]+)(\/undo)?$/);
  if (dm && DATA_SETS[dm[1]]) {
    const name = dm[1], key = 'data:' + name, ds = DATA_SETS[name];
    if (!dm[2] && m === 'GET') {
      const [cur, prev] = await Promise.all([env.NK.get(key, 'json'), env.NK.get(key + ':prev', 'json')]);
      return json({ list: cur?.list ?? null, updated: cur?.updated || null, by: cur?.by || null, prev: prev ? { updated: prev.updated, by: prev.by } : null,
        defaults: ds.defaults ? ds.defaults() : null }, 200, cors);
    }
    if (!dm[2] && m === 'PUT') {
      const { list } = await body();
      const err = ds.validate(list);
      if (err) return json({ error: err }, 400, cors);
      const cur = await env.NK.get(key);
      if (cur) await env.NK.put(key + ':prev', cur);
      await env.NK.put(key, JSON.stringify({ list, updated: new Date().toISOString(), by: me.email }));
      await audit(env, me.email, ds.label + ': zapisano' + (Array.isArray(list) ? ' (' + list.length + ' poz.)' : ''));
      return json({ ok: true }, 200, cors);
    }
    if (dm[2] && m === 'POST') {
      const prev = await env.NK.get(key + ':prev');
      if (!prev) return json({ error: 'Brak poprzedniej wersji.' }, 400, cors);
      const cur = await env.NK.get(key);
      await env.NK.put(key, prev);
      if (cur) await env.NK.put(key + ':prev', cur);
      await audit(env, me.email, ds.label + ': przywrócona poprzednia wersja');
      return json({ ok: true }, 200, cors);
    }
  }

  // narzędzia
  if (p === '/admin/tools/status') {
    const [status, quota, fuel, borders, routes] = await Promise.all([env.NK.get('status', 'json'), env.NK.get('ors:quota'),
      env.NK.get('fuel', 'json'), env.NK.get('borders', 'json'), env.NK.list({ prefix: 'route:', limit: 1000 })]);
    return json({ version: CACHE_VERSION, ors_block: quota, cron: status, fuel_updated: fuel?.updated || null, fuel_countries: Object.keys(fuel?.byCountry || {}),
      borders_updated: borders?.updated || null, border_pairs: Object.keys(borders?.pairs || {}).length,
      routes_cached: routes.keys.length + (routes.list_complete ? '' : '+'), cities: MIASTA.miasta.length }, 200, cors);
  }
  if (p === '/admin/tools/unblock' && m === 'POST') {
    await env.NK.delete('ors:quota'); await audit(env, me.email, 'narzędzia: zdjęta blokada tras ORS');
    return json({ ok: true }, 200, cors);
  }
  if (p === '/admin/tools/cron' && m === 'POST') {
    await runNakordoniCron(env, new Date());   // te same zasady co cron: kolejki min. co 3 h, paliwo raz na dobę
    await audit(env, me.email, 'narzędzia: ręczne uruchomienie crona');
    return json({ ok: true, status: await env.NK.get('status', 'json') }, 200, cors);
  }
  if (p === '/admin/tools/clear-routes' && m === 'POST') {
    const l = await env.NK.list({ prefix: 'route:', limit: 500 });
    for (const k of l.keys) await env.NK.delete(k.name);
    await audit(env, me.email, 'narzędzia: usunięte zapamiętane trasy (' + l.keys.length + ')');
    return json({ ok: true, deleted: l.keys.length, more: !l.list_complete }, 200, cors);
  }
  if (p === '/admin/audit') return json({ entries: (await env.NK.get('audit', 'json')) || [] }, 200, cors);
  return json({ error: 'Nie ma takiego adresu.' }, 404, cors);
}


// ---- Nawigacja (/gps): trasa z manewrami dla kampera ----
// POST /gps/route
//   { from:[lon,lat], to:[lon,lat], via:[[lon,lat]...], mode:'fast'|'main'|'notoll'|'eco',
//     camper:{height,width,length,weight}, avoid:{highways:bool, tolls:bool, countries:['AT',...]} }
// Zwraca geometrię i listę manewrów (ORS, język polski). Profil ciężarowy z ograniczeniami wymiarów –
// w nawigacji liczą się niskie wiadukty i limity masy; jeśli ORS nie znajdzie trasy HGV, liczymy osobowym.
const GPS_MODES = {
  fast: { preference: 'fastest' },
  main: { preference: 'recommended' },
  notoll: { preference: 'fastest', notoll: true },
  eco: { preference: 'shortest' },
};
const GPS_KV_SECONDS = 7 * 24 * 3600;

async function handleGpsRoute(request, env, cors) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
  const via = Array.isArray(body.via) ? body.via : [];
  const points = [body.from, ...via, body.to];
  if (points.length > 8 || !points.every(isPoint)) {
    return json({ error: 'Punkty muszą być w formacie [długość, szerokość], w Europie, maks. 8.' }, 400, cors);
  }
  const mode = GPS_MODES[body.mode] ? body.mode : 'fast';
  const m = GPS_MODES[mode];
  const c = body.camper || {};
  const dims = {
    height: clampNum(c.height, 2, 4.5, 3.1),
    width: clampNum(c.width, 1.8, 2.6, 2.1),
    length: clampNum(c.length, 4, 12, 6.4),
    weight: clampNum(c.weight, 1, 7.5, 3.5),
    maxSpeed: Math.round(clampNum(c.maxSpeed, 50, 140, 0)) || 0,
  };
  const av = body.avoid || {};
  const avoidCountries = Array.isArray(av.countries) ? [...new Set(av.countries)].filter((k) => ISO_TO_ID[k]).sort().slice(0, 10) : [];

  // silnik: 'osm' (domyślnie) = geometria i manewry z ORS na danych OSM (leży na mapie), korki/czas z TomTom nałożone po pozycji;
  // 'tomtom' = wszystko z TomTom; 'ors' = sam ORS
  let ttError = null;
  if (env.TOMTOM_KEY && env.ORS_API_KEY && (body.engine || 'osm') === 'osm') {
    const r = await osmEngineRoute({ points, mode, dims, av, env, body });
    if (r.ok) return json(r.out, 200, cors);
    ttError = r.error; // dalej zwykły TomTom
  }
  if (env.TOMTOM_KEY && body.engine !== 'ors') {
    const tt = await tomtomGpsRoute({ points, mode, dims, av, env, byCountry: body.avoidByCountry, avoidPts: body.avoidPts });
    if (tt.ok) return json(tt.out, 200, cors, { 'X-Cache': tt.cached ? 'HIT' : 'MISS' });
    ttError = tt.error;
    await logEvent(env, { code: 'GP-TT', path: '/gps/route', detail: tt.error });
  } else if (!env.TOMTOM_KEY) ttError = 'brak TOMTOM_KEY w Workerze';
  if (!env.ORS_API_KEY) return json({ error: 'Worker nie ma sekretu ORS_API_KEY.' }, 500, cors);
  const options = { vehicle_type: 'hgv', profile_params: { restrictions: dims } };
  const avoidPolys = (Array.isArray(body.avoidPts) ? body.avoidPts : []).filter(isPoint).slice(0, 10).map(([lon, lat]) => { const d = 0.0013, dl = d / Math.cos(lat * Math.PI / 180); return [[lon - dl, lat - d], [lon + dl, lat - d], [lon + dl, lat + d], [lon - dl, lat + d], [lon - dl, lat - d]]; });
  if (avoidPolys.length) options.avoid_polygons = { type: 'MultiPolygon', coordinates: avoidPolys.map((p) => [p]) };
  const features = [];
  if (av.highways === true) features.push('highways');
  if (av.tolls === true || m.notoll) features.push('tollways');
  if (features.length) options.avoid_features = features;
  if (avoidCountries.length) options.avoid_countries = avoidCountries.map((k) => ISO_TO_ID[k]);

  const payload = {
    coordinates: points,
    radiuses: points.map(() => 2000),
    preference: m.preference,
    instructions: true,
    instructions_format: 'text',
    language: 'pl',
    units: 'm',
    extra_info: ['countryinfo', 'tollways'],
    options,
  };
  const kvKey = 'gps:' + (await sha256(JSON.stringify(payload))).slice(0, 32);
  if (env.NK) {
    const hit = await cGet(kvKey);
    if (hit) return json({ ...hit, cached: true }, 200, cors, { 'X-Cache': 'HIT' });
  }

  let r = await orsRoute(payload, env, true);
  let profile = 'hgv';
  if (!r.ok && (r.orsStatus === 404 || r.orsStatus === 500 || r.orsStatus === 503)) {
    // profil ciężarowy nie znalazł trasy (np. brak danych o drogach lokalnych) – liczymy osobowym, ale mówimy o tym
    const carPayload = { ...payload, options: { ...options } };
    delete carPayload.options.vehicle_type; delete carPayload.options.profile_params;
    if (!Object.keys(carPayload.options).length) delete carPayload.options;
    r = await orsRoute(carPayload, env, false);
    profile = 'car';
  }
  if (!r.ok) {
    await logEvent(env, { code: 'GP-4' + (r.orsStatus || r.status), path: '/gps/route', detail: r.detail || r.error });
    return json({ error: r.error, code: 'GP-4' + (r.orsStatus || r.status) }, r.status || 502, cors);
  }

  const f = r.data.features[0];
  const coords = f.geometry.coordinates.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
  const p = f.properties;
  const n = Math.max(coords.length - 1, 0);
  const countryAt = new Array(n).fill('?');
  for (const [a, b, id] of p.extras?.countryinfo?.values ?? []) {
    const code = COUNTRIES[id] || '#' + id;
    for (let i = a; i < b && i < n; i++) countryAt[i] = code;
  }
  const tollAt = new Array(n).fill(false);
  for (const [a, b, v] of p.extras?.tollways?.values ?? []) if (v === 1) for (let i = a; i < b && i < n; i++) tollAt[i] = true;
  // dystans narastająco dla każdego punktu geometrii – klient liczy z tego postęp i odległość do manewru
  const cum = new Array(coords.length).fill(0);
  const path = []; let prev = null; const crossings = [];
  for (let i = 0; i < n; i++) {
    cum[i + 1] = cum[i] + haversineKm(coords[i], coords[i + 1]) * 1000;
    const cc = countryAt[i];
    if (cc !== '?' && cc[0] !== '#' && cc !== prev) { if (prev) crossings.push({ from: prev, to: cc, at: Math.round(cum[i]), idx: i }); path.push(cc); prev = cc; }
  }
  // odcinki płatne jako [startIdx, endIdx] – do oznaczenia na mapie
  const tolls = []; let ts = -1;
  for (let i = 0; i <= n; i++) { const on = i < n && tollAt[i]; if (on && ts < 0) ts = i; if (!on && ts >= 0) { tolls.push([ts, i]); ts = -1; } }
  const steps = [];
  for (const seg of p.segments || []) {
    for (const s of seg.steps || []) {
      steps.push({ t: s.type, i: s.instruction, n: s.name && s.name !== '-' ? s.name : '', d: Math.round(s.distance), s: Math.round(s.duration), wp: s.way_points, ...(s.exit_number ? { exit: s.exit_number } : {}) });
    }
  }
  // czas: profil ciężarowy liczy prędkości TIR-a – kamper do 3,5 t jedzie szybciej; osobowy – wolniej niż auto
  const tf = profile === 'hgv' ? 0.78 : 1.1;
  for (const s of steps) s.s = Math.round(s.s * tf);
  const out = {
    km: Math.round((p.summary?.distance ?? 0) / 100) / 10,
    sec: Math.round((p.summary?.duration ?? 0) * tf),
    coords, cum: cum.map(Math.round), steps, path, crossings, tolls, profile, mode, engine: 'ors', ttError,
    bbox: f.bbox || null,
  };
  if (env.NK) await cPut(kvKey, out, GPS_KV_SECONDS);
  return json(out, 200, cors);
}

// ---- TomTom Routing: trasa dla kampera (travelMode=truck z wymiarami), z korkami i sekcjami ----
const TT_URL = 'https://api.tomtom.com/routing/1/calculateRoute/';
const ISO3TO2 = { POL: 'PL', DEU: 'DE', CZE: 'CZ', SVK: 'SK', AUT: 'AT', HUN: 'HU', ITA: 'IT', SVN: 'SI', HRV: 'HR', FRA: 'FR', CHE: 'CH', NLD: 'NL', BEL: 'BE', LUX: 'LU', DNK: 'DK', SWE: 'SE', NOR: 'NO', FIN: 'FI', ESP: 'ES', PRT: 'PT', LTU: 'LT', LVA: 'LV', EST: 'EE', ROU: 'RO', BGR: 'BG', GRC: 'GR', SRB: 'RS', BIH: 'BA', MNE: 'ME', ALB: 'AL', MKD: 'MK', GBR: 'GB', IRL: 'IE', UKR: 'UA', BLR: 'BY', MDA: 'MD', TUR: 'TR', LIE: 'LI', AND: 'AD', MCO: 'MC', SMR: 'SM', VAT: 'VA', XKX: 'XK', KOS: 'XK', ISL: 'IS' };
const iso2 = (c) => (c && c.length === 3 ? ISO3TO2[c.toUpperCase()] || c : c);
const TT_MANEUVER = {
  TURN_LEFT: 0, TURN_RIGHT: 1, SHARP_LEFT: 2, SHARP_RIGHT: 3, BEAR_LEFT: 4, BEAR_RIGHT: 5, STRAIGHT: 6,
  ROUNDABOUT_LEFT: 7, ROUNDABOUT_RIGHT: 7, ROUNDABOUT_CROSS: 7, ROUNDABOUT_BACK: 7, ENTER_ROUNDABOUT: 7,
  EXIT_ROUNDABOUT: 8, TRY_MAKE_UTURN: 9, MAKE_UTURN: 9, ARRIVE: 10, ARRIVE_LEFT: 10, ARRIVE_RIGHT: 10,
  DEPART: 11, KEEP_LEFT: 12, KEEP_RIGHT: 13, TAKE_EXIT: 13, MOTORWAY_EXIT_LEFT: 12, MOTORWAY_EXIT_RIGHT: 13,
  ENTER_MOTORWAY: 6, ENTER_FREEWAY: 6, ENTER_HIGHWAY: 6, FOLLOW: 6, SWITCH_PARALLEL_ROAD: 13, SWITCH_MAIN_ROAD: 12,
  TAKE_FERRY: 6, WAYPOINT_LEFT: 6, WAYPOINT_RIGHT: 6, WAYPOINT_REACHED: 6,
};
function ttQuery({ mode, dims, av, env, alts = 0, avoidAreas = [] }) {
  // kamper do 3,5 t jedzie jak osobowy (zakazy „dla ciężarowych” go nie dotyczą); ograniczenia wysokości/masy sprawdzamy sami z OSM
  const noToll = av.tolls === true || mode === 'notoll';
  const truck = dims.weight > 3.5 && !noToll;
  const q = new URLSearchParams({
    key: String(env.TOMTOM_KEY).trim(), travelMode: truck ? 'truck' : 'car', traffic: 'true', computeTravelTimeFor: 'all',
    routeType: mode === 'eco' ? 'eco' : mode === 'short' ? 'shortest' : 'fastest',
    instructionsType: 'text', language: 'pl-PL', maxAlternatives: String(alts),
  });
  if (truck) { q.set('vehicleHeight', String(dims.height)); q.set('vehicleWidth', String(dims.width)); q.set('vehicleLength', String(dims.length)); q.set('vehicleWeight', String(Math.round(dims.weight * 1000))); q.set('vehicleCommercial', 'false'); q.set('vehicleMaxSpeed', String(dims.maxSpeed || 110)); }
  if (!truck && dims.maxSpeed) q.set('vehicleMaxSpeed', String(dims.maxSpeed));
  // strefy omijane idą w treści POST (GET ich nie obsługuje); z nimi bez alternatyw
  if (avoidAreas.length) { q.set('maxAlternatives', '0'); q._avoid = avoidAreas.slice(0, 10); }
  for (const s of ['traffic', 'tollRoad', 'tollVignette', 'country', 'tunnel', 'motorway', 'ferry']) q.append('sectionType', s);
  const avoid = new Set();
  if (av.highways === true) avoid.add('motorways');
  if (av.tolls === true || mode === 'notoll') avoid.add('tollRoads');
  if (mode === 'main') avoid.add('unpavedRoads');
  for (const a of avoid) q.append('avoid', a);
  return q;
}
// jedno wywołanie TomTom → znormalizowany odcinek (indeksy względne)
async function ttCalc(points, q) {
  const locs = points.map(([lon, lat]) => `${lat},${lon}`).join(':');
  const url = TT_URL + encodeURIComponent(locs) + '/json?' + q.toString();
  let res, data;
  const body = q._avoid && q._avoid.length ? JSON.stringify({ avoidAreas: { rectangles: q._avoid.map((a) => ({ southWestCorner: { latitude: a[0], longitude: a[1] }, northEastCorner: { latitude: a[2], longitude: a[3] } })) } }) : null;
  const opts = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(20000) } : { signal: AbortSignal.timeout(20000) };
  try {
    res = await fetch(url, opts);
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 1200)); res = await fetch(url, opts); }
    data = await res.json();
  } catch (e) { return { ok: false, error: 'TomTom: ' + (e.message || 'błąd sieci') }; }
  if (!res.ok || !data.routes?.length) return { ok: false, error: 'TomTom ' + res.status + ': ' + (data?.detailedError?.message || data?.error?.description || 'brak trasy') };
  const segs = data.routes.map(ttParse);
  return { ok: true, seg: segs[0], alts: segs.slice(1) };
}
function ttParse(r) {
  const coords = [];
  for (const leg of r.legs) for (const p of leg.points) {
    const c = [Math.round(p.longitude * 1e5) / 1e5, Math.round(p.latitude * 1e5) / 1e5];
    if (!coords.length || coords[coords.length - 1][0] !== c[0] || coords[coords.length - 1][1] !== c[1]) coords.push(c);
  }
  const n = coords.length - 1; const ci = (i) => Math.max(0, Math.min(n, i | 0));
  const secs = r.sections || []; const pick = (t) => secs.filter((s) => s.sectionType === t);
  const countryAt = new Array(coords.length).fill('');
  for (const s of pick('COUNTRY')) { const cc = iso2(s.countryCode); for (let i = ci(s.startPointIndex); i <= ci(s.endPointIndex); i++) countryAt[i] = cc; }
  // odcinki płatne: myto + winieta, scalone (bez podwójnego liczenia)
  const tollAt = new Array(coords.length).fill(false);
  for (const s of [...pick('TOLL_ROAD'), ...pick('TOLL_VIGNETTE')]) for (let i = ci(s.startPointIndex); i < ci(s.endPointIndex); i++) tollAt[i] = true;
  const traffic = pick('TRAFFIC').filter((s) => (s.delayInSeconds || 0) > 30 || (s.magnitudeOfDelay || 0) >= 1).map((s) => ({ a: ci(s.startPointIndex), b: ci(s.endPointIndex), delay: s.delayInSeconds || 0, mag: s.magnitudeOfDelay || 0, kmh: s.effectiveSpeedInKmh || null }));
  const tunnels = pick('TUNNEL').map((s) => ({ a: ci(s.startPointIndex), b: ci(s.endPointIndex), cat: s.tunnelCategory || null }));
  const ferries = pick('FERRY').map((s) => ({ a: ci(s.startPointIndex), b: ci(s.endPointIndex) }));
  const ins = r.guidance?.instructions || []; const steps = [];
  for (let k = 0; k < ins.length; k++) {
    const g = ins[k], next = ins[k + 1];
    const i0 = ci(g.pointIndex ?? 0), i1 = next ? ci(next.pointIndex ?? n) : n;
    const a = g.travelTimeInSeconds ?? 0, b = next ? (next.travelTimeInSeconds ?? a) : (r.summary.travelTimeInSeconds ?? a);
    const name = [g.roadNumbers?.length ? g.roadNumbers.join(' / ') : '', g.street || ''].filter(Boolean).join(' · ') || (g.signpostText || '');
    steps.push({ t: TT_MANEUVER[g.maneuver] ?? 6, i: g.message || '', n: name, d: 0, s: Math.max(0, Math.round(b - a)), wp: [i0, i1], ...(g.exitNumber ? { exit: g.exitNumber } : {}), ...(g.signpostText ? { sign: g.signpostText } : {}) });
  }
  const sum = r.summary;
  return { coords, countryAt, tollAt, traffic, tunnels, ferries, steps, sec: sum.travelTimeInSeconds, secNo: sum.noTrafficTravelTimeInSeconds ?? sum.travelTimeInSeconds, delay: sum.trafficDelayInSeconds ?? 0, len: sum.lengthInMeters };
}
function ttMerge(segs, mode) {
  const coords = [], countryAt = [], tollAt = [], traffic = [], tunnels = [], ferries = [], steps = [];
  let sec = 0, secNo = 0, delay = 0, len = 0;
  for (const s of segs) {
    let off = coords.length, skip = 0;
    if (off && s.coords.length && coords[off - 1][0] === s.coords[0][0] && coords[off - 1][1] === s.coords[0][1]) { skip = 1; off -= 1; }
    for (let i = skip; i < s.coords.length; i++) { coords.push(s.coords[i]); countryAt.push(s.countryAt[i]); tollAt.push(s.tollAt[i]); }
    const sh = (i) => Math.min(coords.length - 1, i + off);
    for (const t of s.traffic) traffic.push({ ...t, a: sh(t.a), b: sh(t.b) });
    for (const t of s.tunnels) tunnels.push({ ...t, a: sh(t.a), b: sh(t.b) });
    for (const t of s.ferries) ferries.push({ ...t, a: sh(t.a), b: sh(t.b) });
    for (const st of s.steps) { if (steps.length && st.t === 11) continue; if (steps.length && steps[steps.length - 1].t === 10 && s !== segs[segs.length - 1]) steps.pop(); steps.push({ ...st, wp: [sh(st.wp[0]), sh(st.wp[1])] }); }
    sec += s.sec; secNo += s.secNo; delay += s.delay; len += s.len;
  }
  // usuń „cel” z końców odcinków pośrednich
  for (let k = steps.length - 2; k >= 0; k--) if (steps[k].t === 10) steps.splice(k, 1);
  const n = coords.length - 1;
  const cum = new Array(coords.length).fill(0);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + haversineKm(coords[i], coords[i + 1]) * 1000;
  const path = [], crossings = []; let prev = '';
  for (let i = 0; i <= n; i++) { const cc = countryAt[i]; if (cc && cc !== prev) { if (prev) crossings.push({ from: prev, to: cc, at: Math.round(cum[i]), idx: i }); path.push(cc); prev = cc; } }
  const tolls = []; let ts = -1;
  for (let i = 0; i <= n; i++) { const on = i < n && tollAt[i]; if (on && ts < 0) ts = i; if (!on && ts >= 0) { tolls.push([ts, i]); ts = -1; } }
  for (const st of steps) st.d = Math.round(cum[st.wp[1]] - cum[st.wp[0]]);
  for (const t of tunnels) { t.at = Math.round(cum[t.a]); t.len = Math.round(cum[t.b] - cum[t.a]); }
  for (const t of ferries) t.at = Math.round(cum[t.a]);
  const secDelay = traffic.reduce((s, t) => s + (t.delay || 0), 0);
  return {
    engine: 'tomtom', profile: 'truck', mode,
    km: Math.round(len / 100) / 10, sec, secNoTraffic: secNo, delay: Math.max(delay, Math.min(secDelay, sec)),
    coords, cum: cum.map(Math.round), steps, path, crossings, tolls, traffic, limits: [], tunnels, ferries,
    bbox: [Math.min(...coords.map((c) => c[0])), Math.min(...coords.map((c) => c[1])), Math.max(...coords.map((c) => c[0])), Math.max(...coords.map((c) => c[1]))],
  };
}
// trasa: zwykła, albo – gdy są ustawienia per kraj – liczona odcinkami między granicami z różnymi „unikaj”
async function tomtomGpsRoute({ points, mode, dims, av, env, byCountry, avoidPts }) {
  const kvKey = 'gps:tt:' + (await sha256(JSON.stringify({ points, mode, dims, av, byCountry: byCountry || null, avoidPts: avoidPts || null }))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return { ok: true, out: { ...hit, cached: true }, cached: true }; }
  // strefy omijane podane przez klienta (po sprawdzeniu ograniczeń w /gps/restr)
  // prostokąty TomTom: SW:NE; ~150 m wokół punktu
  const avoidAreas = (Array.isArray(avoidPts) ? avoidPts : []).filter(isPoint).slice(0, 10).map(([lon, lat]) => { const d = 0.0013, dl = d / Math.cos(lat * Math.PI / 180); return [lat - d, lon - dl, lat + d, lon + dl]; });
  const first = await ttCalc(points, ttQuery({ mode, dims, av, env, alts: 2, avoidAreas }));
  if (!first.ok) return first;
  let out = ttMerge([first.seg], mode);
  out.avoided = avoidAreas.length; out.restrCheck = dims.weight <= 3.5 ? 'pending' : 'truck';
  out.alts = (first.alts || []).map((s) => { const o = ttMerge([s], mode); return { km: o.km, sec: o.sec, delay: o.delay, coords: o.coords, cum: o.cum, steps: o.steps, path: o.path, crossings: o.crossings, traffic: o.traffic, tunnels: o.tunnels, ferries: o.ferries, tolls: o.tolls, bbox: o.bbox }; });
  const bc = byCountry && typeof byCountry === 'object' ? byCountry : null;
  const relevant = bc && out.path.some((cc) => bc[cc] && (bc[cc].tolls || bc[cc].highways));
  if (relevant && out.crossings.length && out.crossings.length <= 8) {
    // punkty podziału: start, granice, via, cel – każdy odcinek z własnym „unikaj”
    const cuts = [0, ...out.crossings.map((c) => c.idx), out.coords.length - 1];
    const viaIdx = points.slice(1, -1).map((p) => { let bi = 0, bd = Infinity; for (let i = 0; i < out.coords.length; i += 2) { const d = haversineKm(out.coords[i], p); if (d < bd) { bd = d; bi = i; } } return bi; });
    const all = [...new Set([...cuts, ...viaIdx])].sort((a, b) => a - b);
    const segs = []; let changed = false;
    for (let k = 0; k < all.length - 1; k++) {
      const a = all[k], b = all[k + 1]; if (b - a < 2) continue;
      const country = (() => { const cr = out.crossings.find((c) => c.idx === a); if (cr) return cr.to; const before = out.crossings.filter((c) => c.idx < a); return before.length ? before[before.length - 1].to : out.path[0]; })();
      const rule = bc[country] || {};
      const av2 = { highways: av.highways === true || rule.highways === true, tolls: av.tolls === true || rule.tolls === true };
      if (rule.tolls || rule.highways) changed = true;
      const r = await ttCalc([out.coords[a], out.coords[b]], ttQuery({ mode, dims, av: av2, env }));
      if (!r.ok) return r;
      segs.push(r.seg);
    }
    if (changed && segs.length) { out = ttMerge(segs, mode); out.alts = []; }
    out.byCountry = bc;
  }
  if (env.NK) await cPut(kvKey, out, 600);
  return { ok: true, out };
}

// ---- Ograniczenia wysokości/masy/szerokości wzdłuż trasy (OSM maxheight/maxweight/maxwidth) ----
const parseM = (s) => { if (!s) return null; const m = String(s).replace(',', '.').match(/([\d.]+)\s*(m|ft|'|t|lbs)?/i); if (!m) return null; let v = parseFloat(m[1]); if (/ft|'/.test(m[2] || '')) v *= 0.3048; if (/lbs/i.test(m[2] || '')) v *= 0.000453592; return v; };
async function osmRestrictions(coords, dims, env) {
  const step = Math.max(1, Math.ceil(coords.length / 300));
  const pts = coords.filter((_, i) => i % step === 0 || i === coords.length - 1);
  const kvKey = 'gps:restr:' + (await sha256(JSON.stringify(pts))).slice(0, 32);
  let ways = env.NK ? await cGet(kvKey) : null;
  if (!ways) {
    ways = null;
    // jedno zapytanie na całą trasę (wąski korytarz 12 m jest tani), krótki limit; kilka serwerów równolegle – pierwszy wygrywa
    const line = pts.map(([x, y]) => `${y.toFixed(4)},${x.toFixed(4)}`).join(',');
    const ql = `[out:json][timeout:8];(way(around:12,${line})["maxheight"];way(around:12,${line})["maxweight"];way(around:12,${line})["maxwidth"];node(around:12,${line})["maxheight"];node(around:12,${line})["barrier"="height_restrictor"];);out tags center 300;`;
    const one = async (ep) => { const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(ql), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(9000) }); if (!r.ok) throw new Error('' + r.status); return r.json(); };
    try { const d = await Promise.any(OVERPASS.slice(0, 3).map(one)); ways = []; for (const el of d.elements || []) { const t = el.tags || {}; const lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon; if (lat == null) continue; ways.push({ lat, lon, h: parseM(t.maxheight), w: parseM(t.maxweight), wd: parseM(t.maxwidth), name: t.name || '' }); } } catch (e) { ways = []; }
    if (env.NK && ways.length !== undefined) await cPut(kvKey, ways, 14 * 24 * 3600);
  }
  const H = dims.height + 0.1, W = dims.weight, WD = dims.width;
  return ways.filter((x) => (x.h && x.h < H) || (x.w && x.w < W) || (x.wd && x.wd < WD)).map((x) => ({ lat: Math.round(x.lat * 1e5) / 1e5, lon: Math.round(x.lon * 1e5) / 1e5, maxheight: x.h, maxweight: x.w, maxwidth: x.wd, name: x.name }));
}

// ---- POI przy trasie (OSM Overpass): kempingi, zrzuty, woda, stacje (LPG) ----
// (OVERPASS zdefiniowany wyżej)
async function handleGpsPoi(request, env, cors) {
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
  const coords = Array.isArray(body.coords) ? body.coords.filter(isPoint) : [];
  if (coords.length < 2) return json({ error: 'Brak trasy.' }, 400, cors);
  const radius = clampNum(body.radius, 500, 10000, 3000);
  // korytarz dzielimy na kawałki po ~20 punktów (ok. 40–60 km) – małe zapytania Overpass są szybkie i można je puścić równolegle
  const chunks = [];
  for (let i = 0; i < coords.length - 1; i += 18) chunks.push(coords.slice(i, i + 20));
  const kvAll = 'gps:poi:' + (await sha256(JSON.stringify(coords) + '|' + radius)).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvAll); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  const q = (line) => `[out:json][timeout:20];(
    nwr["tourism"~"^(camp_site|caravan_site)$"](around:${radius},${line});
    nwr["amenity"="sanitary_dump_station"](around:${radius},${line});
    nwr["amenity"="fuel"](around:${Math.min(radius, 1200)},${line});
    nwr["highway"~"^(rest_area|services)$"](around:${Math.min(radius, 800)},${line});
    nwr["amenity"="parking"]["motorhome"="yes"](around:${radius},${line});
  );out center tags 300;`;
  const byId = new Map(); let errors = 0, lastErr = '';
  const run = async (chunk, k) => {
    const line = chunk.map(([x, y]) => `${y.toFixed(4)},${x.toFixed(4)}`).join(',');
    const ck = 'gps:poic:' + (await sha256(line + '|' + radius)).slice(0, 32);
    if (env.NK) { const hit = await cGet(ck); if (hit) { for (const it of hit) byId.set(it.id, it); return; } }
    const eps = [...OVERPASS.slice(k % OVERPASS.length), ...OVERPASS.slice(0, k % OVERPASS.length)];
    for (const ep of eps) {
      try {
        const res = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q(line)), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(22000) });
        if (!res.ok) { lastErr = 'Overpass ' + res.status; continue; }
        const data = await res.json(); const items = [];
        for (const el of data.elements || []) {
          const t = el.tags || {}; const lat = el.lat ?? el.center?.lat; const lon = el.lon ?? el.center?.lon; if (lat == null) continue;
          let kind = 'camp';
          if (t.amenity === 'fuel') kind = 'fuel'; else if (t.amenity === 'sanitary_dump_station') kind = 'dump'; else if (t.tourism === 'caravan_site') kind = 'caravan';
          else if (t.highway === 'services') kind = 'mop'; else if (t.highway === 'rest_area') kind = 'rest'; else if (t.amenity === 'parking') kind = 'parking';
          items.push({ id: el.type[0] + el.id, kind, lon: Math.round(lon * 1e5) / 1e5, lat: Math.round(lat * 1e5) / 1e5, name: t.name || t.brand || t.operator || '', brand: t.brand || '',
            h24: t.opening_hours === '24/7', hours: t.opening_hours || '', fee: t.fee || '', web: t.website || t['contact:website'] || '',
            water: t.drinking_water === 'yes' ? true : undefined, dump: t['sanitary_dump_station'] === 'yes' || kind === 'dump' ? true : undefined, motorhome: t.motorhome === 'yes' ? true : undefined });
        }
        if (env.NK) await cPut(ck, items, 3 * 24 * 3600);
        for (const it of items) byId.set(it.id, it);
        return;
      } catch (e) { lastErr = 'Overpass: ' + (e.message || 'błąd'); }
    }
    errors++;
  };
  // po 4 naraz
  for (let i = 0; i < chunks.length; i += 4) await Promise.all(chunks.slice(i, i + 4).map((c, j) => run(c, i + j)));
  const items = [...byId.values()];
  if (!items.length && errors) { await logEvent(env, { code: 'GP-POI', path: '/gps/poi', detail: lastErr }); return json({ error: lastErr || 'Overpass nie odpowiada' }, 502, cors); }
  const out = { items, count: items.length, radius, chunks: chunks.length, errors, updated: new Date().toISOString() };
  if (env.NK && !errors) await cPut(kvAll, out, 24 * 3600);
  return json(out, 200, cors);
}

// ---- Ograniczenia prędkości wzdłuż trasy: TomTom Snap to Roads (paczki po 100 punktów) ----
function snapUrl(key, pts) {
  const fields = '{route{type,geometry{type,coordinates},properties{speedLimits{value,unit,type}}}}';
  return 'https://api.tomtom.com/snap-to-roads/1/snap-to-roads?key=' + encodeURIComponent(key) + '&points=' + pts.map(([lon, lat]) => lat.toFixed(5) + ',' + lon.toFixed(5)).join(';') + '&fields=' + encodeURIComponent(fields);
}
async function handleGpsLimits(request, env, cors) {
  const k = String(env.TOMTOM_KEY || '').trim();
  if (!k) return json({ error: 'brak TOMTOM_KEY' }, 500, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
  const pts = (Array.isArray(body.coords) ? body.coords : []).filter(isPoint).slice(0, 1200);
  if (pts.length < 2) return json({ error: 'Brak trasy.' }, 400, cors);
  const kvKey = 'gps:lim:' + (await sha256(JSON.stringify(pts))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  const segs = []; let calls = 0, errors = 0, lastErr = '';
  for (let i = 0; i < pts.length - 1; i += 99) {
    const chunk = pts.slice(i, i + 100); if (chunk.length < 2) break;
    calls++;
    try {
      const r = await fetch(snapUrl(k, chunk), { signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { errors++; lastErr = r.status + ': ' + (j?.detailedError?.message || j?.error?.description || ''); continue; }
      for (const f of j.route || []) {
        const c = f.geometry?.coordinates || []; if (c.length < 2) continue;
        const lim = (f.properties?.speedLimits || []).find((s) => s.value > 0);
        if (!lim) continue;
        const kmh = lim.unit === 'MPH' ? Math.round(lim.value * 1.609) : Math.round(lim.value);
        const a = c[0], b = c[c.length - 1];
        segs.push([Math.round(a[0] * 1e5) / 1e5, Math.round(a[1] * 1e5) / 1e5, Math.round(b[0] * 1e5) / 1e5, Math.round(b[1] * 1e5) / 1e5, kmh]);
      }
    } catch (e) { errors++; lastErr = e.message; }
  }
  const out = { segs, calls, errors, lastErr: errors ? lastErr : undefined };
  if (env.NK && segs.length) await cPut(kvKey, out, 7 * 24 * 3600);
  return json(out, 200, cors);
}

// ---- Mapa TomTom (Map Display API) przez Worker: styl, kafelki, sprite, glyphy ----
const TT_STYLE_URL = 'https://api.tomtom.com/style/1/style/22.2.1-9?map=2/basic_street-light';
async function handleTtMap(request, url, env, cors) {
  const k = String(env.TOMTOM_KEY || '').trim(); if (!k) return json({ error: 'brak TOMTOM_KEY' }, 500, cors);
  const cache = caches.default; const ck = new Request(url.toString(), { method: 'GET' });
  const hit = await cache.match(ck); if (hit) return hit;
  const self = url.origin + '/gps/tt/';
  let target, ttl = 86400;
  if (url.pathname === '/gps/tt/style.json') {
    const r = await fetch(TT_STYLE_URL + '&key=' + encodeURIComponent(k));
    if (!r.ok) return json({ error: 'TomTom style ' + r.status }, 502, cors);
    let txt = await r.text();
    // wszystkie adresy api.tomtom.com → nasz Worker, bez klucza
    txt = txt.replace(/https:\/\/api\.tomtom\.com\//g, self).replace(/([?&])key=[^&"]*/g, '$1').replace(/\?"/g, '"').replace(/\?&/g, '?');
    const res = new Response(txt, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', ...cors } });
    await cache.put(ck, res.clone()); return res;
  }
  // /gps/tt/<ścieżka api.tomtom.com>
  const rest = url.pathname.slice('/gps/tt/'.length) + url.search;
  target = 'https://api.tomtom.com/' + rest + (rest.includes('?') ? '&' : '?') + 'key=' + encodeURIComponent(k);
  if (/\/tile\//.test(rest)) ttl = 7 * 86400;
  const r = await fetch(target, { headers: { 'Accept': request.headers.get('Accept') || '*/*' } });
  const h = new Headers(cors); h.set('Content-Type', r.headers.get('Content-Type') || 'application/octet-stream'); h.set('Cache-Control', 'public, max-age=' + ttl);
  const res = new Response(await r.arrayBuffer(), { status: r.status, headers: h });
  if (r.ok) await cache.put(ck, res.clone());
  return res;
}

// ---- Pasy ruchu przy manewrach (OSM turn:lanes) ----
async function handleGpsLanes(request, env, cors) {
  let body; try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
  const pts = (Array.isArray(body.points) ? body.points : []).filter(isPoint).slice(0, 80);
  if (!pts.length) return json({ lanes: [] }, 200, cors);
  const kvKey = 'gps:lanes:' + (await sha256(JSON.stringify(pts))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  // jedno zapytanie: dla każdego punktu drogi z turn:lanes w promieniu 45 m, w osobnych zbiorach
  const parts = pts.map(([lon, lat], i) => `way(around:45,${lat.toFixed(5)},${lon.toFixed(5)})["turn:lanes"]->.w${i}; .w${i} out tags center;`).join('\n');
  const ql = `[out:json][timeout:25];\n${parts}`;
  let data = null;
  for (const ep of OVERPASS) {
    try { const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(ql), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(25000) }); if (!r.ok) continue; data = await r.json(); break; } catch (e) {}
  }
  if (!data) return json({ lanes: [], error: 'Overpass' }, 200, cors);
  // przypisz drogi do punktów po odległości środka (Overpass nie oznacza, z którego zbioru pochodzi element)
  const ways = (data.elements || []).filter((e) => e.center && e.tags && e.tags['turn:lanes']);
  const lanes = pts.map(([lon, lat]) => {
    let best = null, bd = Infinity;
    for (const w of ways) { const d = haversineKm([lon, lat], [w.center.lon, w.center.lat]) * 1000; if (d < bd) { bd = d; best = w; } }
    return best && bd < 400 ? { l: best.tags['turn:lanes'], name: best.tags.name || best.tags.ref || '' } : null;
  });
  const out = { lanes };
  if (env.NK) await cPut(kvKey, out, 30 * 24 * 3600);
  return json(out, 200, cors);
}

// ---- Fotoradary (OSM highway=speed_camera) w korytarzu trasy ----
async function handleGpsCams(request, env, cors) {
  let body; try { body = await request.json(); } catch { return json({ error: 'Niepoprawny JSON.' }, 400, cors); }
  const coords = Array.isArray(body.coords) ? body.coords.filter(isPoint) : [];
  if (coords.length < 2) return json({ cams: [] }, 200, cors);
  const kvKey = 'gps:cams3:' + (await sha256(JSON.stringify(coords))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  const chunks = []; for (let i = 0; i < coords.length - 1; i += 24) chunks.push(coords.slice(i, i + 26));
  const cams = new Map(), sections = new Map(); let errors = 0;
  const run = async (chunk, k) => {
    const line = chunk.map(([x, y]) => `${y.toFixed(4)},${x.toFixed(4)}`).join(',');
    const ql = `[out:json][timeout:20];(node["highway"="speed_camera"](around:60,${line});node["enforcement"="maxspeed"](around:60,${line});relation["type"="enforcement"]["enforcement"~"average_speed|maxspeed|traffic_signals"](around:80,${line});node["highway"="speed_camera"]["camera:type"~"red_light|traffic_signals"](around:60,${line}););out tags 300;>;out skel 600;`;
    const eps = [...OVERPASS.slice(k % OVERPASS.length), ...OVERPASS.slice(0, k % OVERPASS.length)];
    for (const ep of eps) {
      try {
        const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(ql), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(22000) });
        if (!r.ok) continue; const d = await r.json();
        const nodes = new Map(); for (const el of d.elements || []) if (el.type === 'node' && el.lat != null) nodes.set(el.id, el);
        for (const el of d.elements || []) {
          if (el.type === 'relation') {
            const t = el.tags || {}; const from = (el.members || []).filter((m) => m.role === 'from' && nodes.has(m.ref)).map((m) => nodes.get(m.ref));
            const to = (el.members || []).filter((m) => m.role === 'to' && nodes.has(m.ref)).map((m) => nodes.get(m.ref));
            const isAvg = /average/.test(t.enforcement || '') || t.average_speed === 'yes' || /section|odcink/i.test(t.name || '');
            if (t.enforcement === 'traffic_signals') { const dev = (el.members || []).filter((m) => (m.role === 'device' || m.role === 'from' || m.role === '') && nodes.has(m.ref)).map((m) => nodes.get(m.ref)); const n = dev[0] || [...from, ...to][0]; if (n) cams.set('rl' + el.id, { id: 'rl' + el.id, lon: Math.round(n.lon * 1e5) / 1e5, lat: Math.round(n.lat * 1e5) / 1e5, max: 0, dir: '', avg: false, red: true }); continue; }
            if (isAvg && from.length && to.length) sections.set('r' + el.id, { id: 'r' + el.id, from: [Math.round(from[0].lon * 1e5) / 1e5, Math.round(from[0].lat * 1e5) / 1e5], to: [Math.round(to[0].lon * 1e5) / 1e5, Math.round(to[0].lat * 1e5) / 1e5], max: parseInt(t.maxspeed) || 0, name: t.name || '' });
            else if (!isAvg) { for (const n of [...from, ...to]) { const nt = n.tags || {}; if (!cams.has('n' + n.id)) cams.set('n' + n.id, { id: 'n' + n.id, lon: Math.round(n.lon * 1e5) / 1e5, lat: Math.round(n.lat * 1e5) / 1e5, max: parseInt(t.maxspeed) || parseInt(nt.maxspeed) || 0, dir: '', avg: false }); } }
            continue;
          }
          if (el.type !== 'node' || el.lat == null) continue; const t = el.tags || {}; if (!t.highway && !t.enforcement) continue;
          cams.set('n' + el.id, { id: 'n' + el.id, lon: Math.round(el.lon * 1e5) / 1e5, lat: Math.round(el.lat * 1e5) / 1e5, max: parseInt(t.maxspeed) || 0, dir: t.direction || '', avg: /average|section/i.test((t.enforcement || '') + ' ' + (t.speed_camera || '') + ' ' + (t.camera_type || '')), red: /red_light|traffic_signals/.test((t['camera:type'] || '') + ' ' + (t.enforcement || '')) });
        }
        return;
      } catch (e) {}
    }
    errors++;
  };
  for (let i = 0; i < chunks.length; i += 4) await Promise.all(chunks.slice(i, i + 4).map((c, j) => run(c, i + j)));
  const out = { cams: [...cams.values()], sections: [...sections.values()], errors };
  if (env.NK && !errors) await cPut(kvKey, out, 14 * 24 * 3600);
  return json(out, 200, cors);
}

// ---- Wyszukiwanie miejsc i adresów: Photon (OSM) + miasta planera; wyniki ważone odległością ----
async function handleGpsSearch(url, env, cors) {
  const q = (url.searchParams.get('q') || '').trim(); if (q.length < 2) return json({ results: [] }, 200, cors);
  const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon')); const hasPos = Number.isFinite(lat) && Number.isFinite(lon);
  const kvKey = 'gps:srch3:' + (await sha256(q.toLowerCase() + '|' + (hasPos ? lat.toFixed(1) + ',' + lon.toFixed(1) : ''))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  const out = [];
  // 1) miasta z planera (szybkie, polskie nazwy)
  try { for (const c of searchCities(q).slice(0, 4)) out.push({ name: c.name, label: c.label, lon: c.lon, lat: c.lat, type: 'city', country: c.country }); } catch (e) {}
  // 2) Photon: ulice, adresy, miejsca
  try {
    const p = new URLSearchParams({ q, limit: '10' }); if (hasPos) { p.set('lat', lat.toFixed(4)); p.set('lon', lon.toFixed(4)); p.set('zoom', '10'); p.set('location_bias_scale', '0.3'); }
    const r = await fetch('https://photon.komoot.io/api/?' + p.toString(), { headers: { 'User-Agent': 'Azimo/1.0 (gdzieponiesie.pl)' }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 120));
    const j = await r.json();
    for (const f of j.features || []) {
      const pr = f.properties || {}; const [flon, flat] = f.geometry.coordinates;
      const name = pr.name || [pr.street, pr.housenumber].filter(Boolean).join(' ') || pr.city || '';
      if (!name) continue;
      const addr = [pr.street && pr.name !== pr.street ? [pr.street, pr.housenumber].filter(Boolean).join(' ') : (pr.housenumber && !pr.name ? '' : ''), pr.city || pr.town || pr.village || pr.county, pr.country].filter(Boolean).join(', ');
      const type = pr.osm_key === 'highway' ? (/bus_stop|platform|stop/.test(pr.osm_value || '') ? 'transit' : 'street') : pr.osm_key === 'railway' ? 'transit' : pr.osm_key === 'place' ? 'city' : (pr.osm_key === 'tourism' || pr.osm_key === 'amenity' || pr.osm_key === 'shop' || pr.osm_key === 'leisure') ? 'poi' : pr.housenumber ? 'address' : 'other';
      const kind = pr.osm_value || '';
      out.push({ name, label: addr, lon: Math.round(flon * 1e5) / 1e5, lat: Math.round(flat * 1e5) / 1e5, type, kind, country: (pr.countrycode || '').toUpperCase() });
    }
  } catch (e) { var photonErr = String(e && e.message || e); }
  // dedup + odległość
  const seen = new Set(); const res = [];
  for (const x of out) { const k = x.type === 'street' ? 'st|' + x.name.toLowerCase() + '|' + (x.label || '').toLowerCase() : x.name.toLowerCase() + '|' + x.lon.toFixed(2) + ',' + x.lat.toFixed(2); if (seen.has(k)) continue; seen.add(k); if (hasPos) x.dist = Math.round(haversineKm([lon, lat], [x.lon, x.lat]) * 10) / 10; res.push(x); }
  if (hasPos) res.sort((a, b) => (a.type === 'city' && a.name.toLowerCase().startsWith(q.toLowerCase()) ? -1 : 0) - (b.type === 'city' && b.name.toLowerCase().startsWith(q.toLowerCase()) ? -1 : 0) || a.dist - b.dist);
  const o = { results: res.slice(0, 12), ...(typeof photonErr !== 'undefined' && photonErr ? { photonErr } : {}) };
  if (env.NK && !o.photonErr) await cPut(kvKey, o, 24 * 3600);
  return json(o, 200, cors);
}

// ---- Ograniczenia prędkości z OSM (maxspeed) wzdłuż trasy – drogi z geometrią, klient mapuje na odcinki trasy ----
const parseKmh = (s) => { if (!s) return 0; const m = String(s).match(/(\d+)\s*(mph)?/i); if (!m) return ({ 'PL:urban': 50, 'PL:rural': 90, 'PL:motorway': 140, 'PL:expressway': 120, 'DE:urban': 50, 'DE:rural': 100, 'CZ:urban': 50, 'CZ:rural': 90, 'SK:urban': 50, 'SK:rural': 90, 'AT:urban': 50, 'AT:rural': 100, 'HU:urban': 50, 'HU:rural': 90 })[String(s)] || 0; return m[2] ? Math.round(parseInt(m[1]) * 1.609) : parseInt(m[1]); };
async function handleOsmLimits(coords, env, cors) {
  const kvKey = 'gps:osmlim:' + (await sha256(JSON.stringify(coords))).slice(0, 32);
  if (env.NK) { const hit = await cGet(kvKey); if (hit) return json({ ...hit, cached: true }, 200, cors); }
  const chunks = []; for (let i = 0; i < coords.length - 1; i += 40) chunks.push(coords.slice(i, i + 42));
  const ways = new Map(); let errors = 0;
  const run = async (chunk, k) => {
    const line = chunk.map(([x, y]) => `${y.toFixed(4)},${x.toFixed(4)}`).join(',');
    const ql = `[out:json][timeout:15];way(around:10,${line})["highway"]["maxspeed"];out tags geom 400;`;
    const eps = [...OVERPASS.slice(k % OVERPASS.length), ...OVERPASS.slice(0, k % OVERPASS.length)];
    for (const ep of eps) {
      try { const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(ql), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(18000) }); if (!r.ok) continue; const d = await r.json();
        for (const el of d.elements || []) { if (!el.geometry) continue; const t = el.tags || {}; const kmh = parseKmh(t.maxspeed); if (!kmh) continue;
          const g = el.geometry.filter((_, i) => i % 2 === 0 || i === el.geometry.length - 1).map((p) => [Math.round(p.lon * 1e5) / 1e5, Math.round(p.lat * 1e5) / 1e5]);
          ways.set(el.id, { id: el.id, kmh, fwd: parseKmh(t['maxspeed:forward']) || 0, bwd: parseKmh(t['maxspeed:backward']) || 0, g }); }
        return; } catch (e) {}
    }
    errors++;
  };
  for (let i = 0; i < chunks.length; i += 4) await Promise.all(chunks.slice(i, i + 4).map((c, j) => run(c, i + j)));
  const out = { ways: [...ways.values()], errors };
  if (env.NK && !errors) await cPut(kvKey, out, 14 * 24 * 3600);
  return json(out, 200, cors);
}

// ---- Silnik „osm”: ORS (car ≤3,5 t / hgv >3,5 t) daje geometrię i manewry zgodne z mapą; TomTom daje czas z korkami i odcinki korków ----
async function osmEngineRoute({ points, mode, dims, av, env, body }) {
  const avoidPolys = (Array.isArray(body.avoidPts) ? body.avoidPts : []).filter(isPoint).slice(0, 10).map(([lon, lat]) => { const d = 0.0013, dl = d / Math.cos(lat * Math.PI / 180); return [[lon - dl, lat - d], [lon + dl, lat - d], [lon + dl, lat + d], [lon - dl, lat + d], [lon - dl, lat - d]]; });
  const heavy = dims.weight > 3.5;
  const options = heavy ? { vehicle_type: 'hgv', profile_params: { restrictions: dims } } : {};
  const features = []; if (av.highways === true) features.push('highways'); if (av.tolls === true || mode === 'notoll') features.push('tollways');
  if (features.length) options.avoid_features = features;
  if (avoidPolys.length) options.avoid_polygons = { type: 'MultiPolygon', coordinates: avoidPolys.map((p) => [p]) };
  const bc = body.avoidByCountry && typeof body.avoidByCountry === 'object' ? body.avoidByCountry : null;
  const avoidCountries = bc ? Object.keys(bc).filter((k) => bc[k] && bc[k].highways && ISO_TO_ID[k]) : [];
  const payload = { coordinates: points, radiuses: points.map(() => 2000), preference: mode === 'eco' || mode === 'main' ? 'recommended' : 'fastest', instructions: true, instructions_format: 'text', language: 'pl', units: 'm', extra_info: ['countryinfo', 'tollways'], ...(Object.keys(options).length ? { options } : {}) };
  if (points.length === 2 && !avoidPolys.length) payload.alternative_routes = { target_count: 3, share_factor: 0.6, weight_factor: 1.6 };
  const kvKey = 'gps:osm:' + (await sha256(JSON.stringify(payload) + heavy)).slice(0, 32);
  let data = env.NK ? await cGet(kvKey) : null;
  if (!data) {
    const r = await orsRoute(payload, env, heavy);
    if (!r.ok) return { ok: false, error: 'ORS ' + (r.orsStatus || r.status) + ': ' + (r.error || '') };
    data = r.data; if (env.NK) await cPut(kvKey, data, 7 * 24 * 3600);
  }
  const routes = (data.features || []).map((f) => orsToRoute(f, mode, heavy, dims.maxSpeed));
  if (!routes.length) return { ok: false, error: 'ORS: brak trasy' };
  // TomTom: czas z korkami + odcinki korków dla głównej trasy (i alternatyw) – po punktach pośrednich co ~15 km, żeby TomTom jechał tą samą drogą
  for (const [ri, rt] of routes.entries()) {
    if (ri > 0) { rt.ttTime = false; continue; } // alternatywy: czas z ORS (oszczędzamy limit 5 zapytań/s TomToma)
    try {
      const n = rt.coords.length; const wp = [rt.coords[0]]; let next = 15000; for (let i = 1; i < n - 1; i++) { if (rt.cum[i] >= next) { wp.push(rt.coords[i]); next = rt.cum[i] + 15000; } if (wp.length >= 18) break; } wp.push(rt.coords[n - 1]);
      const q = new URLSearchParams({ key: String(env.TOMTOM_KEY).trim(), travelMode: 'car', traffic: 'true', computeTravelTimeFor: 'all', routeType: 'fastest', maxAlternatives: '0', routeRepresentation: 'polyline' }); q.append('sectionType', 'traffic'); q.append('sectionType', 'tunnel');
      if (dims.maxSpeed) q.set('vehicleMaxSpeed', String(dims.maxSpeed));
      const orsSec = rt.sec;
      const tt = await ttCalc(wp, q);
      if (tt.ok) {
        const seg = tt.seg; rt.delay = seg.delay || 0; rt.sec = Math.round(Math.max(seg.sec, dims.maxSpeed ? orsSec + rt.delay : 0)); rt.secNoTraffic = Math.round(Math.max(seg.secNo, dims.maxSpeed ? orsSec : 0));
        // odcinki korków TomToma → indeksy naszej geometrii (najbliższy punkt), tylko gdy leżą blisko
        const samp = rt.coords.map((c, i) => [c, i]).filter((_, i) => i % Math.max(1, Math.ceil(n / 1500)) === 0);
        const near = (p) => { let best = Infinity, bi = -1; for (const [c, i] of samp) { const d = haversineKm(c, p) * 1000; if (d < best) { best = d; bi = i; } } return best < 60 ? bi : -1; };
        rt.traffic = []; for (const t of seg.traffic || []) { const a = near(seg.coords[t.a]), b = near(seg.coords[t.b]); if (a >= 0 && b > a) rt.traffic.push({ a, b, delay: t.delay, mag: t.mag, kmh: t.kmh }); }
        rt.tunnels = []; for (const t of seg.tunnels || []) { const a = near(seg.coords[t.a]), b = near(seg.coords[t.b]); if (a >= 0 && b > a) rt.tunnels.push({ a, b, at: Math.round(rt.cum[a]), len: Math.round(rt.cum[b] - rt.cum[a]), cat: t.cat }); }
        rt.ttTime = true;
      } else rt.ttError = tt.error;
    } catch (e) { rt.ttError = String(e && e.message || e); }
  }
  const out = routes[0]; out.alts = routes.slice(1).map((o) => ({ km: o.km, sec: o.sec, delay: o.delay, coords: o.coords, cum: o.cum, steps: o.steps, path: o.path, crossings: o.crossings, traffic: o.traffic, tunnels: o.tunnels, ferries: [], tolls: o.tolls, bbox: o.bbox }));
  out.engine = 'osm'; out.profile = heavy ? 'hgv' : 'car'; out.avoided = avoidPolys.length; out.restrCheck = heavy ? 'truck' : 'pending';
  if (avoidCountries.length) out.note = 'ORS nie umie unikać autostrad tylko w wybranym kraju – użyj „Unikaj autostrad” globalnie.';
  return { ok: true, out };
}
function orsToRoute(f, mode, heavy, vmax = 0) {
  const coords = f.geometry.coordinates.map(([x, y]) => [Math.round(x * 1e5) / 1e5, Math.round(y * 1e5) / 1e5]);
  const p = f.properties; const n = Math.max(coords.length - 1, 0);
  const countryAt = new Array(n).fill('?');
  for (const [a, b, id] of p.extras?.countryinfo?.values ?? []) { const code = COUNTRIES[id] || '#' + id; for (let i = a; i < b && i < n; i++) countryAt[i] = code; }
  const cum = new Array(coords.length).fill(0); const path = []; let prev = null; const crossings = [];
  for (let i = 0; i < n; i++) { cum[i + 1] = cum[i] + haversineKm(coords[i], coords[i + 1]) * 1000; const cc = countryAt[i]; if (cc !== '?' && cc[0] !== '#' && cc !== prev) { if (prev) crossings.push({ from: prev, to: cc, at: Math.round(cum[i]), idx: i }); path.push(cc); prev = cc; } }
  const steps = [];
  for (const seg of p.segments || []) for (const s of seg.steps || []) steps.push({ t: s.type, i: s.instruction, n: s.name && s.name !== '-' ? s.name : '', d: Math.round(s.distance), s: Math.round(s.duration * (heavy ? 0.78 : 1.1)), wp: s.way_points, ...(s.exit_number ? { exit: s.exit_number } : {}) });
  const tf = heavy ? 0.78 : 1.1;
  let sec = Math.round((p.summary?.duration ?? 0) * tf);
  // prędkość podróżna kampera: żaden krok nie szybciej niż vmax
  if (vmax) { const v = vmax / 3.6; let s2 = 0; for (const st of steps) { st.s = Math.max(st.s, Math.round(st.d / v)); s2 += st.s; } sec = Math.max(sec, s2); }
  return { km: Math.round((p.summary?.distance ?? 0) / 100) / 10, sec, coords, cum: cum.map(Math.round), steps, path, crossings, tolls: [], traffic: [], limits: [], tunnels: [], ferries: [], mode, delay: 0, bbox: f.bbox || [Math.min(...coords.map((c) => c[0])), Math.min(...coords.map((c) => c[1])), Math.max(...coords.map((c) => c[0])), Math.max(...coords.map((c) => c[1]))] };
}
