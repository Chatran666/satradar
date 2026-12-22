// Aviones en tiempo real (ADS-B), de fuentes gratuitas y abiertas:
//  - adsb.lol y adsb.fi: redes de receptores de aficionados, sin cuenta.
//  - OpenSky Network: respaldo (sin cuenta tiene un cupo diario chico).
//  - Receptor propio: dump1090 / readsb / tar1090 corriendo en la PC o en la red.
// Se juntan todas y por cada avión se queda la posición más reciente.
const NM = 1.852; // km por milla náutica
const UA = { 'User-Agent': 'SatRadar (uso personal)' };

const FUENTES = [
  { id: 'adsblol', nombre: 'adsb.lol', cada: 10000,
    url: (la, lo, km) => `https://api.adsb.lol/v2/point/${la.toFixed(4)}/${lo.toFixed(4)}/${Math.ceil(km / NM)}` },
  { id: 'adsbfi', nombre: 'adsb.fi', cada: 6000,
    url: (la, lo, km) => `https://opendata.adsb.fi/api/v2/lat/${la.toFixed(4)}/lon/${lo.toFixed(4)}/dist/${Math.ceil(km / NM)}` },
  { id: 'opensky', nombre: 'OpenSky Network', cada: 90000, respaldo: true,
    url: (la, lo, km) => {
      const dLa = km / 111.32, dLo = km / (111.32 * Math.max(0.1, Math.cos((la * Math.PI) / 180)));
      return `https://opensky-network.org/api/states/all?lamin=${(la - dLa).toFixed(3)}&lomin=${(lo - dLo).toFixed(3)}&lamax=${(la + dLa).toFixed(3)}&lomax=${(lo + dLo).toFixed(3)}`;
    } },
  { id: 'local', nombre: 'Receptor propio (dump1090 / readsb)', cada: 2000, local: true },
];

function distanciaKm(la1, lo1, la2, lo2) {
  const r = Math.PI / 180;
  const a = Math.sin(((la2 - la1) * r) / 2) ** 2 + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin(((lo2 - lo1) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Formato readsb/tar1090 (adsb.lol, adsb.fi, receptor propio) y el viejo de dump1090 (data.json)
function deReadsb(j, ahora) {
  const lista = Array.isArray(j) ? j : j.ac || j.aircraft || [];
  let base = ahora;
  if (j && typeof j.now === 'number') base = j.now > 1e12 ? j.now : j.now * 1000;
  const out = [];
  for (const a of lista) {
    if (typeof a.lat !== 'number' || typeof a.lon !== 'number' || !a.hex) continue;
    const enTierra = a.alt_baro === 'ground' || a.ground === true;
    const pies = typeof a.alt_geom === 'number' ? a.alt_geom : typeof a.alt_baro === 'number' ? a.alt_baro : typeof a.altitude === 'number' ? a.altitude : null;
    const nudos = typeof a.gs === 'number' ? a.gs : typeof a.speed === 'number' ? a.speed : null;
    const vsPies = typeof a.geom_rate === 'number' ? a.geom_rate : typeof a.baro_rate === 'number' ? a.baro_rate : typeof a.vert_rate === 'number' ? a.vert_rate : null;
    const edad = typeof a.seen_pos === 'number' ? a.seen_pos : typeof a.seen === 'number' ? a.seen : 0;
    if (edad > 60) continue;
    out.push({
      hex: String(a.hex).toLowerCase().replace(/^~/, ''),
      vuelo: String(a.flight || '').trim(),
      reg: a.r || '', tipo: a.t || '', desc: a.desc || '',
      lat: a.lat, lon: a.lon,
      altM: pies != null ? pies * 0.3048 : null,
      enTierra,
      velKmh: nudos != null ? nudos * NM : null,
      rumbo: typeof a.track === 'number' ? a.track : typeof a.true_heading === 'number' ? a.true_heading : null,
      vsMs: vsPies != null ? (vsPies * 0.3048) / 60 : null,
      squawk: a.squawk || '', emergencia: a.emergency && a.emergency !== 'none' ? a.emergency : '',
      t: base - edad * 1000,
    });
  }
  return out;
}

function deOpensky(j) {
  const out = [];
  for (const s of (j && j.states) || []) {
    const [hex, vuelo, pais, tPos, , lon, lat, altBaro, enTierra, vel, rumbo, vs, , altGeo, squawk] = s;
    if (typeof lat !== 'number' || typeof lon !== 'number' || !tPos) continue;
    out.push({
      hex: String(hex).toLowerCase(), vuelo: String(vuelo || '').trim(), reg: '', tipo: '', desc: '', pais: pais || '',
      lat, lon, altM: typeof altGeo === 'number' ? altGeo : typeof altBaro === 'number' ? altBaro : null,
      enTierra: !!enTierra, velKmh: typeof vel === 'number' ? vel * 3.6 : null,
      rumbo: typeof rumbo === 'number' ? rumbo : null, vsMs: typeof vs === 'number' ? vs : null,
      squawk: squawk || '', emergencia: '', t: tPos * 1000,
    });
  }
  return out;
}

function crearAviones({ fetch }) {
  const estado = {}; // id -> { ok, error, cantidad, fecha, ultimoIntento }
  const ultimos = {}; // id -> lista normalizada de la última respuesta buena
  let enCurso = null;
  let cache = { clave: '', fecha: 0, res: null };
  const rutas = new Map();

  async function bajar(url, ms) {
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { headers: UA, signal: ctl.signal });
      if (r.status === 429) {
        const err = new Error('pidió esperar un rato (demasiadas consultas)');
        err.espera = (Math.min(900, +r.headers.get('retry-after') || 120)) * 1000;
        throw err;
      }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } catch (e) {
      if (e.espera) throw e;
      throw new Error(e.name === 'AbortError' ? 'no responde' : e.message);
    } finally { clearTimeout(to); }
  }

  // PC y celular pueden pedir distancias distintas: se consulta la mayor de los últimos 30 s
  // y a cada uno se le devuelve solo lo que está dentro de la suya.
  let pedidos = [];
  const cerca = (op) => (a) => distanciaKm(op.lat, op.lon, a.lat, a.lon) <= op.km;

  async function consultarFuente(f, op) {
    const e = (estado[f.id] = estado[f.id] || {});
    const ahora = Date.now();
    // Respeta la frecuencia de cada servidor (y espera más si se quejó)
    const espera = e.error ? Math.max(f.cada, e.espera || 30000) : f.cada;
    if (e.ultimoIntento && ahora - e.ultimoIntento < espera) return ultimos[f.id] || [];
    e.ultimoIntento = ahora;
    try {
      let lista;
      if (f.local) {
        if (!/^https?:\/\//i.test(op.urlLocal || '')) throw new Error('sin dirección configurada');
        lista = deReadsb(await bajar(op.urlLocal, 4000), ahora);
      } else {
        const km = Math.max(op.km, ...pedidos.filter((q) => distanciaKm(q.lat, q.lon, op.lat, op.lon) < 5).map((q) => q.km));
        const j = await bajar(f.url(op.lat, op.lon, km * 1.1), 8000);
        lista = f.id === 'opensky' ? deOpensky(j) : deReadsb(j, ahora);
      }
      ultimos[f.id] = lista;
      Object.assign(e, { ok: true, error: null, espera: 0, cantidad: lista.length, fecha: ahora });
      return lista;
    } catch (err) {
      ultimos[f.id] = [];
      Object.assign(e, { ok: false, error: err.message, espera: err.espera || 0, cantidad: 0 });
      return [];
    }
  }

  // op: { lat, lon, km, fuentes: { adsblol, adsbfi, opensky, local }, urlLocal }
  async function obtener(op) {
    const clave = [op.lat.toFixed(3), op.lon.toFixed(3), op.km, JSON.stringify(op.fuentes || {}), op.urlLocal || ''].join('|');
    if (cache.clave === clave && Date.now() - cache.fecha < 1500 && cache.res) return cache.res;
    if (enCurso && enCurso.clave === clave) return enCurso.p;
    pedidos = pedidos.filter((q) => Date.now() - q.t < 30000 && q.clave !== clave).concat({ t: Date.now(), clave, lat: op.lat, lon: op.lon, km: op.km });
    const p = (async () => {
      const activas = FUENTES.filter((f) => (op.fuentes || {})[f.id] !== false && (!f.local || op.urlLocal) && !(f.local && !(op.fuentes || {}).local));
      const principales = activas.filter((f) => !f.respaldo);
      await Promise.all(principales.map((f) => consultarFuente(f, op)));
      // OpenSky solo si las otras no trajeron nada (tiene un cupo diario chico sin cuenta)
      const hayDatos = principales.some((f) => estado[f.id] && estado[f.id].ok);
      for (const f of activas.filter((x) => x.respaldo)) {
        if (!hayDatos) await consultarFuente(f, op);
        else { ultimos[f.id] = []; if (estado[f.id]) estado[f.id].enEspera = true; }
      }
      // Por cada avión, la posición más nueva
      const porHex = new Map();
      activas.forEach((f) => {
        for (const a of (ultimos[f.id] || []).filter(cerca(op))) {
          const prev = porHex.get(a.hex);
          if (!prev) { porHex.set(a.hex, { ...a, fuentes: [f.id] }); continue; }
          prev.fuentes.push(f.id);
          const mejor = a.t > prev.t ? { ...a, fuentes: prev.fuentes } : prev;
          // Completa datos que una fuente tiene y otra no
          for (const k of ['vuelo', 'reg', 'tipo', 'desc', 'pais']) if (!mejor[k] && (a[k] || prev[k])) mejor[k] = a[k] || prev[k];
          porHex.set(a.hex, mejor);
        }
      });
      const res = {
        fecha: Date.now(),
        aviones: [...porHex.values()].filter((a) => !a.enTierra && Date.now() - a.t < 90000),
        fuentes: FUENTES.map((f) => ({ id: f.id, nombre: f.nombre, activa: activas.includes(f), respaldo: !!f.respaldo, ...(estado[f.id] || {}), cantidad: (ultimos[f.id] || []).filter(cerca(op)).length })),
      };
      cache = { clave, fecha: Date.now(), res };
      return res;
    })();
    enCurso = { clave, p };
    try { return await p; } finally { if (enCurso && enCurso.p === p) enCurso = null; }
  }

  // Ruta del vuelo (origen y destino) por su indicativo, de adsbdb.com (gratis). Se guarda en memoria.
  async function ruta(vuelo) {
    const cs = String(vuelo || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{3,8}$/.test(cs)) return null;
    if (rutas.has(cs)) return rutas.get(cs);
    let r = null;
    try {
      const j = await bajar('https://api.adsbdb.com/v0/callsign/' + cs, 8000);
      const fr = j && j.response && j.response.flightroute;
      if (fr) {
        const lugar = (x) => x ? { ciudad: x.municipality || x.name || '', iata: x.iata_code || '', icao: x.icao_code || '', pais: x.country_name || '' } : null;
        r = { aerolinea: fr.airline ? fr.airline.name : '', origen: lugar(fr.origin), destino: lugar(fr.destination) };
      }
    } catch (e) {
      if (/HTTP 404/.test(e.message)) r = null; else return null; // error de red: no se guarda, se reintenta
    }
    if (rutas.size > 500) rutas.clear();
    rutas.set(cs, r);
    return r;
  }

  return { obtener, ruta };
}

module.exports = { crearAviones, deReadsb, deOpensky, distanciaKm, FUENTES_AVIONES: FUENTES };
