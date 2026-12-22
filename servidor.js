// Servidor web local: deja ver la app desde el celular (misma red WiFi)
// y sirve la vista para OBS. Lo único que puede guardar en la PC son las marcas "Lo vi / No".
// Desde la red hace falta la clave que viene en el QR; desde esta misma PC (OBS), no.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const TIPOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
};

function crearServidor({ dirApp, obtenerDatos, leerAjustes, obtenerClima, fotos, obtenerAviones, rutaAvion, clave, recibirObs }) {
  let srv = null;
  let actual = { puerto: 0, red: false };
  let cacheDatos = { firma: '', gz: null };

  function datosComprimidos() {
    const d = obtenerDatos();
    const firma = (d.fuentes || []).map((f) => f.id + ':' + (f.fecha || 0)).join('|');
    if (firma !== cacheDatos.firma || !cacheDatos.gz) {
      const json = JSON.stringify(d);
      cacheDatos = { firma, gz: zlib.gzipSync(json, { level: 6 }), json: Buffer.from(json) };
    }
    return cacheDatos;
  }

  function responder(res, codigo, tipo, cuerpo, extra = {}) {
    res.writeHead(codigo, { 'Content-Type': tipo, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra });
    res.end(cuerpo);
  }

  function permitido(req, url) {
    const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if ((ip === '127.0.0.1' || ip === '::1') && (host === 'localhost' || host === '127.0.0.1')) return true;
    if (!clave) return false;
    const galleta = (/(?:^|;\s*)satradar=([\w-]+)/.exec(req.headers.cookie || '') || [])[1];
    return url.searchParams.get('clave') === clave || galleta === clave;
  }
  const PEDIR_CLAVE = `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SatRadar</title>
<body style="background:#000;color:#b6e3c2;font:18px/1.5 'Segoe UI',Roboto,sans-serif;padding:24px;max-width:480px;margin:auto"><h1 style="font-size:24px">SatRadar</h1>
<p>Para ver el radar, volvé a escanear el código QR de la PC: <b>Ajustes → Ver en el celular</b>.</p>
<p>O escribí la clave que aparece al final de la dirección:</p>
<form action="/" method="get"><input name="clave" autocomplete="off" autocapitalize="none" aria-label="Clave" style="font-size:20px;padding:10px;width:60%;background:#111;color:#fff;border:1px solid #4a7"> <button style="font-size:20px;padding:10px 16px">Entrar</button></form></body></html>`;

  // Marcas del celular: se revisa cada campo antes de pasarlas a la app
  function leerObs(req) {
    return new Promise((ok, mal) => {
      let b = '';
      req.on('data', (d) => { b += d; if (b.length > 200000) { mal(new Error('muy largo')); req.destroy(); } });
      req.on('error', mal);
      req.on('end', () => {
        try {
          const num = (v, a, z) => typeof v === 'number' && v >= a && v <= z;
          const l = JSON.parse(b);
          ok(l.filter((o) => o && Number.isInteger(o.id) && o.id > 0 && num(o.t, 1.6e12, 4e12) && num(o.mag, -20, 20) && num(o.lim, -20, 20) && typeof o.visto === 'boolean').slice(-300)
            .map((o) => ({ k: o.id + ':' + Math.round(o.t / 300000), id: o.id, nombre: String(o.nombre || o.id).slice(0, 80), t: o.t, mag: o.mag, lim: o.lim, visto: o.visto })));
        } catch (e) { mal(e); }
      });
    });
  }

  async function manejar(req, res) {
    try {
      const url = new URL(req.url, 'http://x');
      const p = decodeURIComponent(url.pathname);
      if (!permitido(req, url)) {
        if (p === '/') return responder(res, 401, 'text/html; charset=utf-8', PEDIR_CLAVE);
        return responder(res, 401, 'text/plain', 'Falta la clave');
      }
      if (req.method === 'POST' && p === '/api/observaciones' && recibirObs && /^application\/json/.test(req.headers['content-type'] || '')) {
        let l;
        try { l = await leerObs(req); } catch { return responder(res, 400, 'text/plain', 'datos'); }
        if (l.length && !recibirObs(l)) return responder(res, 503, 'text/plain', 'La app no está lista');
        return responder(res, 200, 'application/json', '{"ok":true}');
      }
      if (req.method !== 'GET') return responder(res, 405, 'text/plain', 'Solo lectura');
      if (p === '/api/ping') return responder(res, 200, 'application/json', '{"satradar":true}');
      if (p === '/api/datos') {
        const c = datosComprimidos();
        if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return responder(res, 200, 'application/json', c.gz, { 'Content-Encoding': 'gzip' });
        return responder(res, 200, 'application/json', c.json);
      }
      if (p === '/api/ajustes') return responder(res, 200, 'application/json', JSON.stringify(leerAjustes() || {}));
      if (p === '/api/clima') {
        const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
        if (isNaN(lat) || isNaN(lon)) return responder(res, 400, 'text/plain', 'lat/lon');
        return responder(res, 200, 'application/json', JSON.stringify(await obtenerClima(lat, lon)));
      }
      if (p === '/api/aviones' && obtenerAviones) {
        const q = url.searchParams;
        return responder(res, 200, 'application/json', JSON.stringify(await obtenerAviones(parseFloat(q.get('lat')), parseFloat(q.get('lon')), parseFloat(q.get('km')))));
      }
      if (p === '/api/ruta' && rutaAvion) {
        return responder(res, 200, 'application/json', JSON.stringify(await rutaAvion(url.searchParams.get('vuelo') || '')));
      }
      if (p === '/api/fotos' && fotos) {
        const q = url.searchParams;
        const lat = parseFloat(q.get('lat')), lon = parseFloat(q.get('lon')), dias = parseInt(q.get('dias'), 10) || 30;
        if (isNaN(lat) || isNaN(lon)) return responder(res, 400, 'text/plain', 'lat/lon');
        try { return responder(res, 200, 'application/json', JSON.stringify({ lista: await fotos().buscar(lat, lon, Math.min(120, dias)) })); }
        catch (e) { return responder(res, 200, 'application/json', JSON.stringify({ error: e.message })); }
      }
      if (p === '/api/foto' && fotos) {
        const q = url.searchParams;
        const item = { id: q.get('id') || '', coleccion: q.get('col') || '' };
        const n = (k, d) => (isNaN(parseFloat(q.get(k))) ? d : parseFloat(q.get(k)));
        if (!/^[\w.-]+$/.test(item.id)) return responder(res, 400, 'text/plain', 'id');
        try {
          const buf = await fotos().imagen(item, n('lat', 0), n('lon', 0), Math.min(50, n('km', 3)), Math.min(2048, n('w', 320)), Math.min(2048, n('h', 240)));
          return responder(res, 200, 'image/jpeg', buf, { 'Cache-Control': 'max-age=86400' });
        } catch (e) { return responder(res, 502, 'text/plain', 'No se pudo obtener la imagen'); }
      }
      // Archivos de la app (sin salir de la carpeta)
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const f = path.resolve(dirApp, rel);
      if (!f.startsWith(path.resolve(dirApp) + path.sep) || rel.includes('datos-prueba')) return responder(res, 404, 'text/plain', 'No');
      // La clave queda recordada en el celular para los pedidos siguientes
      const extra = clave && url.searchParams.get('clave') === clave ? { 'Set-Cookie': `satradar=${clave}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax` } : {};
      fs.readFile(f, (err, buf) => {
        if (err) return responder(res, 404, 'text/plain', 'No encontrado');
        responder(res, 200, TIPOS[path.extname(f).toLowerCase()] || 'application/octet-stream', buf, extra);
      });
    } catch (e) {
      responder(res, 500, 'text/plain', 'Error');
    }
  }

  function ipsLocales() {
    const out = [];
    for (const lista of Object.values(os.networkInterfaces())) {
      for (const a of lista || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
    // Primero las típicas de casa (192.168.x / 10.x)
    return out.sort((a, b) => (/^192\.168\./.test(b) ? 1 : 0) - (/^192\.168\./.test(a) ? 1 : 0));
  }

  // red=true: celular (toda la red local). red=false: solo esta PC (OBS)
  // De a un cambio por vez: dos seguidos podían dejar un servidor abierto sin control
  let turno = Promise.resolve();
  function configurar(op) {
    const p = turno.then(() => aplicar(op));
    turno = p.catch(() => {});
    return p;
  }
  function aplicar({ activo, red, puerto }) {
    return new Promise((resolve) => {
      const quiere = activo ? { puerto: puerto || 8770, red: !!red } : null;
      const igual = srv && quiere && quiere.puerto === actual.puerto && quiere.red === actual.red;
      if (igual) return resolve(estado());
      const arrancar = () => {
        if (!quiere) { srv = null; actual.error = null; return resolve(estado()); }
        srv = http.createServer(manejar);
        srv.on('error', (e) => { actual.error = e.code === 'EADDRINUSE' ? `El puerto ${quiere.puerto} está ocupado` : e.message; srv = null; resolve(estado()); });
        srv.listen(quiere.puerto, quiere.red ? '0.0.0.0' : '127.0.0.1', () => {
          actual = { ...quiere, error: null };
          resolve(estado());
        });
      };
      if (srv) { const s = srv; srv = null; s.close(() => arrancar()); s.closeAllConnections?.(); }
      else arrancar();
    });
  }

  function estado() {
    if (!srv) return { activo: false, error: actual.error || null };
    const ips = actual.red ? ipsLocales() : [];
    return {
      activo: true, red: actual.red, puerto: actual.puerto,
      urlCelular: ips.length ? `http://${ips[0]}:${actual.puerto}/?clave=${clave}` : null,
      otrasIps: ips.slice(1).map((ip) => `http://${ip}:${actual.puerto}/?clave=${clave}`),
      urlObs: `http://localhost:${actual.puerto}/?modo=obs`,
    };
  }

  return { configurar, estado };
}

module.exports = { crearServidor };
