// Proceso principal: ventana, descarga de datos (ver fuentes.js) y copia local.
const { app, BrowserWindow, ipcMain, net, Menu, shell, clipboard, nativeImage } = require('electron');
const tcp = require('net');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { crearGestor } = require('./fuentes');
const { safeStorage } = require('electron');

const archivoCuenta = () => path.join(app.getPath('userData'), 'cuenta-spacetrack.bin');

function leerCuenta() {
  try {
    const buf = fs.readFileSync(archivoCuenta());
    const txt = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(buf) : buf.toString('utf8');
    const c = JSON.parse(txt);
    return c && c.usuario && c.clave ? c : null;
  } catch {
    return null;
  }
}
function guardarCuenta(c) {
  const txt = JSON.stringify(c);
  const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(txt) : Buffer.from(txt, 'utf8');
  fs.writeFileSync(archivoCuenta(), buf);
}

// Corta descargas que se quedan colgadas (sin recibir nada durante 60 s)
function fetchConEspera(url, op = {}) {
  const ctl = new AbortController();
  let to = setTimeout(() => ctl.abort(), 60000);
  return net.fetch(url, { ...op, signal: ctl.signal }).then((r) => {
    clearTimeout(to);
    if (!r.body || !r.body.getReader) return r;
    const lector = r.body.getReader();
    const cuerpo = new ReadableStream({
      async pull(c) {
        to = setTimeout(() => ctl.abort(), 60000);
        try {
          const { done, value } = await lector.read();
          clearTimeout(to);
          if (done) c.close(); else c.enqueue(value);
        } catch (e) { clearTimeout(to); c.error(new Error('la descarga se cortó (sin respuesta)')); }
      },
    });
    return new Response(cuerpo, { status: r.status, statusText: r.statusText, headers: r.headers });
  }, (e) => { clearTimeout(to); throw e.name === 'AbortError' ? new Error('el servidor no responde') : e; });
}

let gestor = null;
function getGestor() {
  if (!gestor) {
    gestor = crearGestor({
      dir: path.join(app.getPath('userData'), 'datos'),
      fetch: fetchConEspera,
      credenciales: leerCuenta,
    });
  }
  return gestor;
}

let enCurso = null;
async function obtenerDatos(forzar, sender) {
  if (!enCurso) {
    enCurso = getGestor()
      .actualizar(forzar, (info) => { try { sender.send('datos:aviso', info); } catch {} })
      .finally(() => { enCurso = null; });
  }
  await enCurso;
  return getGestor().combinar();
}

function escribirJson(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, f);
}
function leerJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
}

// Ajustes y marcas, con copia de respaldo por si el archivo se daña (corte de luz, disco)
const archivoAjustes = () => path.join(app.getPath('userData'), 'ajustes.json');
const respaldoAjustes = () => path.join(app.getPath('userData'), 'ajustes.anterior.json');
let relojRespaldo = null;
const esObjeto = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
function leerAjustesPc() {
  const f = archivoAjustes();
  const a = leerJson(f);
  if (esObjeto(a)) return a;
  if (!fs.existsSync(f)) return null;
  try { fs.copyFileSync(f, path.join(app.getPath('userData'), 'ajustes.danado.json')); } catch {}
  const b = leerJson(respaldoAjustes());
  if (!esObjeto(b)) return null;
  try { escribirJson(f, b); } catch {}
  return b;
}
function respaldarAjustes() {
  const a = leerJson(archivoAjustes());
  if (esObjeto(a)) try { escribirJson(respaldoAjustes(), a); } catch {}
}
function guardarAjustesPc(a) {
  if (!esObjeto(a)) return false;
  escribirJson(archivoAjustes(), a);
  clearTimeout(relojRespaldo);
  relojRespaldo = setTimeout(respaldarAjustes, 10000); // cuando el archivo ya quedó firme en el disco
  return true;
}
// Clave del celular: va en el QR, se crea una sola vez
function claveCelular() {
  const f = path.join(app.getPath('userData'), 'clave-celular.txt');
  try { const c = fs.readFileSync(f, 'utf8').trim(); if (/^[a-z0-9]{10}$/.test(c)) return c; } catch {}
  const letras = 'abcdefghjkmnpqrstuvwxyz23456789'; // sin las que se confunden
  const c = Array.from({ length: 10 }, () => letras[require('crypto').randomInt(letras.length)]).join('');
  try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); } catch {}
  return c;
}

ipcMain.handle('datos:obtener', (e, forzar) => obtenerDatos(!!forzar, e.sender));
ipcMain.handle('datos:copia', () => getGestor().combinar());

// Pronóstico de nubes (Open-Meteo, gratis y sin cuenta). Se guarda 1 h.
ipcMain.handle('clima:obtener', (_e, lat, lon) => obtenerClima(lat, lon));
async function obtenerClima(lat, lon) {
  const f = path.join(app.getPath('userData'), 'datos', 'clima.json');
  const c = leerJson(f);
  const misma = c && Math.abs(c.lat - lat) < 0.1 && Math.abs(c.lon - lon) < 0.1;
  if (misma && Date.now() - c.fecha < 3600000) return c;
  try {
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat.toFixed(3) + '&longitude=' + lon.toFixed(3) +
      '&hourly=cloud_cover,cloud_cover_low,cloud_cover_mid,cloud_cover_high&forecast_days=8&timezone=GMT&timeformat=unixtime';
    const r = await net.fetch(url, { headers: { 'User-Agent': 'SatRadar/1.5 (uso personal)' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const h = j.hourly || {};
    const horas = (h.time || []).map((t, i) => {
      const ms = typeof t === 'number' ? t * 1000 : Date.parse(String(t) + 'Z');
      return [ms, h.cloud_cover?.[i], h.cloud_cover_low?.[i], h.cloud_cover_mid?.[i], h.cloud_cover_high?.[i]];
    }).filter((x) => !isNaN(x[0]));
    if (!horas.length) throw new Error('sin datos');
    const nuevo = { lat, lon, fecha: Date.now(), horas, error: null };
    escribirJson(f, nuevo);
    return nuevo;
  } catch (err) {
    return misma ? { ...c, error: err.message } : { lat, lon, fecha: null, horas: [], error: err.message };
  }
}

// ---------- Fotos reales de satélites ----------
const { crearFotos } = require('./fotos');
let fotosMod = null;
function fotos() {
  if (!fotosMod) {
    fotosMod = crearFotos({
      dir: path.join(app.getPath('userData'), 'fotos'),
      fetch: (url, op) => net.fetch(url, op),
      imagenDesdePng: (buf) => nativeImage.createFromBuffer(buf).toBitmap(),
    });
  }
  return fotosMod;
}
ipcMain.handle('fotos:buscar', async (_e, lat, lon, dias) => {
  try { return { lista: await fotos().buscar(+lat, +lon, +dias || 30) }; } catch (err) { return { error: err.message }; }
});
ipcMain.handle('fotos:imagen', async (_e, item, lat, lon, km, ancho, alto) => {
  try {
    const buf = await fotos().imagen(item, +lat, +lon, +km, Math.min(2048, +ancho), Math.min(2048, +alto));
    return 'data:image/jpeg;base64,' + buf.toString('base64');
  } catch (err) { return { error: err.message }; }
});

// ---------- Aviones en tiempo real ----------
const { crearAviones } = require('./aviones');
const aviones = crearAviones({ fetch: (url, op) => net.fetch(url, op) });
function opcionesAviones(lat, lon, km) {
  const a = leerAjustesPc() || {};
  return {
    lat: +lat, lon: +lon, km: Math.min(250, Math.max(10, +km || 80)),
    fuentes: { adsblol: a.avAdsbLol !== false, adsbfi: a.avAdsbFi !== false, opensky: a.avOpensky !== false, local: !!a.avLocal },
    urlLocal: String(a.avUrlLocal || ''),
  };
}
async function obtenerAviones(lat, lon, km) {
  if (!isFinite(+lat) || !isFinite(+lon)) return { error: 'ubicación inválida' };
  try { return await aviones.obtener(opcionesAviones(lat, lon, km)); } catch (e) { return { error: e.message }; }
}
ipcMain.handle('aviones:obtener', (_e, lat, lon, km) => obtenerAviones(lat, lon, km));
ipcMain.handle('aviones:ruta', (_e, vuelo) => aviones.ruta(vuelo));

// ---------- Servidor para el celular y OBS ----------
const { crearServidor } = require('./servidor');
const servidor = crearServidor({
  dirApp: path.join(__dirname, 'app'),
  obtenerDatos: () => getGestor().combinar(),
  leerAjustes: () => leerAjustesPc(),
  obtenerClima,
  fotos: () => fotos(),
  obtenerAviones,
  rutaAvion: (v) => aviones.ruta(v),
  clave: claveCelular(),
  // Las marcas las guarda la ventana, que es la que tiene los ajustes en memoria
  recibirObs: (l) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w || w.webContents.isLoading()) return false;
    w.webContents.send('obs:celular', l);
    return true;
  },
});
async function configurarServidor(a) {
  a = a || {};
  return servidor.configurar({ activo: !!(a.servCelular || a.servObs), red: !!a.servCelular, puerto: +a.servPuerto || 8770 });
}
ipcMain.handle('servidor:config', async (_e, a) => {
  const est = await configurarServidor(a);
  if (est.urlCelular) {
    try { est.qr = await require('qrcode').toDataURL(est.urlCelular, { margin: 1, width: 220, color: { dark: '#000000', light: '#ffffff' } }); } catch {}
  }
  return est;
});

// ---------- Control del SDR por rigctl (SDR++, SDR# con plugin, gqrx) ----------
let rig = { sock: null, clave: '', listo: false, error: null };
ipcMain.handle('rig:frecuencia', (_e, host, puerto, hz) => new Promise((resolve0) => {
  let listo = false;
  const resolve = (v) => { if (!listo) { listo = true; resolve0(v); } };
  const clave = host + ':' + puerto;
  const enviar = () => {
    try { rig.sock.write('F ' + Math.round(hz) + '\n'); resolve({ ok: true }); }
    catch (e) { resolve({ ok: false, error: e.message }); }
  };
  if (rig.sock && rig.clave === clave && rig.listo) return enviar();
  if (rig.sock) { try { rig.sock.destroy(); } catch {} }
  rig = { sock: null, clave, listo: false, error: null };
  let s;
  try { s = tcp.createConnection({ host, port: +puerto }, () => { rig.listo = true; enviar(); }); }
  catch (e) { return resolve({ ok: false, error: 'puerto o dirección inválidos' }); }
  rig.sock = s;
  s.setTimeout(3000, () => { if (!rig.listo) { rig.error = 'El programa SDR no responde'; s.destroy(); } else s.setTimeout(0); });
  s.on('data', () => {});
  s.on('error', (e) => { rig.listo = false; rig.error = e.code === 'ECONNREFUSED' ? 'El programa SDR no acepta conexiones (¿activaste el servidor rigctl?)' : e.message; resolve({ ok: false, error: rig.error }); });
  s.on('close', () => { rig.listo = false; if (rig.sock === s) rig.sock = null; resolve({ ok: false, error: rig.error || 'El programa SDR no responde' }); });
}));
ipcMain.handle('rig:soltar', () => { if (rig.sock) try { rig.sock.destroy(); } catch {} rig.sock = null; return true; });

// ---------- Actualizaciones ----------
function versionMayor(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
ipcMain.handle('act:buscar', async (_e, url) => {
  const actual = app.getVersion();
  if (!url) return { actual, error: 'Sin dirección de actualizaciones configurada' };
  try {
    const r = await net.fetch(url, { headers: { 'User-Agent': 'SatRadar/' + actual } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    return { actual, ultima: j.version, nueva: versionMayor(j.version, actual), url: j.url, notas: j.notas || '' };
  } catch (e) {
    return { actual, error: e.message };
  }
});
ipcMain.handle('act:instalar', async (e, url) => {
  try {
    if (!/^https:\/\//.test(url)) throw new Error('dirección inválida');
    const r = await net.fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const total = +r.headers.get('content-length') || 0;
    const lector = r.body.getReader();
    const partes = [];
    let recibido = 0;
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      partes.push(Buffer.from(value));
      recibido += value.length;
      try { e.sender.send('act:progreso', total ? recibido / total : 0); } catch {}
    }
    const f = path.join(os.tmpdir(), 'SatRadar-Setup-nuevo.exe');
    fs.writeFileSync(f, Buffer.concat(partes));
    const err = await shell.openPath(f);
    if (err) throw new Error(err);
    setTimeout(() => app.quit(), 1500);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('portapapeles', (_e, txt) => { clipboard.writeText(String(txt)); return true; });
// Solo abre direcciones del propio servidor local (vista previa de OBS)
ipcMain.handle('abrir:local', (_e, url) => {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(String(url))) return false;
  shell.openExternal(url);
  return true;
});

// Ubicación del servicio de Windows (wifi/red, o GPS si la PC tiene). No necesita claves.
const SCRIPT_UBICACION = `
$ErrorActionPreference = 'Stop'
$r = @{ metodo = ''; estado = ''; lat = $null; lon = $null; prec = $null }
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Devices.Geolocation.Geolocator,Windows.Devices.Geolocation,ContentType=WindowsRuntime]
  $acc = [Windows.Devices.Geolocation.Geolocator]::RequestAccessAsync()
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
  $t1 = $asTask.MakeGenericMethod([Windows.Devices.Geolocation.GeolocationAccessStatus]).Invoke($null, @($acc))
  $null = $t1.Wait(5000)
  $r.estado = "$($t1.Result)"
  if ($r.estado -eq 'Allowed') {
    $g = New-Object Windows.Devices.Geolocation.Geolocator
    $g.DesiredAccuracyInMeters = 30
    $t2 = $asTask.MakeGenericMethod([Windows.Devices.Geolocation.Geoposition]).Invoke($null, @($g.GetGeopositionAsync()))
    if ($t2.Wait(15000)) {
      $c = $t2.Result.Coordinate
      $r.metodo = 'winrt'; $r.lat = $c.Point.Position.Latitude; $r.lon = $c.Point.Position.Longitude; $r.prec = $c.Accuracy
    }
  }
} catch { $r.error1 = $_.Exception.Message }
if ($r.lat -eq $null -and $r.estado -ne 'Denied') {
  try {
    Add-Type -AssemblyName System.Device
    $w = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::High)
    $null = $w.TryStart($false, [TimeSpan]::FromSeconds(5))
    $fin = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $fin) {
      if ("$($w.Permission)" -eq 'Denied' -or "$($w.Status)" -eq 'Disabled') { break }
      $p = $w.Position.Location
      if (-not $p.IsUnknown -and $p.HorizontalAccuracy -le 150) { break }
      Start-Sleep -Milliseconds 500
    }
    $p = $w.Position.Location
    $r.estado2 = "$($w.Permission)/$($w.Status)"
    if (-not $p.IsUnknown) { $r.metodo = 'device'; $r.lat = $p.Latitude; $r.lon = $p.Longitude; $r.prec = $p.HorizontalAccuracy }
    $w.Stop()
  } catch { $r.error2 = $_.Exception.Message }
}
$r | ConvertTo-Json -Compress
`;
let ubicacionEnCurso = null;
ipcMain.handle('ubicacion:detectar', () => {
  if (process.platform !== 'win32') return { ok: false, motivo: 'no-windows' };
  if (ubicacionEnCurso) return ubicacionEnCurso;
  ubicacionEnCurso = new Promise((resolve) => {
    const { execFile } = require('child_process');
    const cod = Buffer.from(SCRIPT_UBICACION, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', cod],
      { windowsHide: true, timeout: 45000 }, (err, stdout) => {
        try {
          const j = JSON.parse(String(stdout).trim().split(/\r?\n/).pop());
          const lat = Number(j.lat), lon = Number(j.lon);
          if (j.lat != null && Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0)) {
            return resolve({ ok: true, lat, lon, prec: Number(j.prec) || null, metodo: j.metodo });
          }
          const apagada = j.estado === 'Denied' || /Denied|Disabled/.test(j.estado2 || '');
          resolve({ ok: false, motivo: apagada ? 'apagada' : 'sin-dato', detalle: j });
        } catch {
          resolve({ ok: false, motivo: 'error', detalle: err ? err.message : String(stdout).slice(0, 300) });
        }
      });
  }).finally(() => setTimeout(() => (ubicacionEnCurso = null), 0));
  return ubicacionEnCurso;
});
ipcMain.handle('ubicacion:abrirAjustes', () => shell.openExternal('ms-settings:privacy-location'));

ipcMain.on('ventana:llamar', (e) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (w && !w.isFocused()) w.flashFrame(true);
});
ipcMain.handle('cuenta:estado', () => { const c = leerCuenta(); return c ? { usuario: c.usuario } : null; });
ipcMain.handle('cuenta:guardar', (_e, c) => {
  if (!c || !c.usuario || !c.clave) return false;
  guardarCuenta({ usuario: String(c.usuario).trim(), clave: String(c.clave) });
  return true;
});
ipcMain.handle('cuenta:borrar', () => { try { fs.unlinkSync(archivoCuenta()); } catch {} return true; });
ipcMain.handle('ajustes:leer', () => leerAjustesPc());
ipcMain.handle('ajustes:guardar', (_e, a) => guardarAjustesPc(a));

function crearVentana() {
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#000000',
    title: 'SatRadar',
    icon: path.join(__dirname, 'app', 'icono.png'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Arranca maximizada (ocupa toda la pantalla, con la barra de Windows a la vista)
  win.maximize();
  win.show();
  win.loadFile(path.join(__dirname, 'app', 'index.html'));
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') win.setFullScreen(!win.isFullScreen());
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
}

// Una sola ventana: si se abre de nuevo, se trae al frente la que ya está abierta
if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => {
  const w = BrowserWindow.getAllWindows()[0];
  if (w) { if (w.isMinimized()) w.restore(); w.show(); w.focus(); }
});
app.setAppUserModelId('com.mariano.satradar');
// Permite que suenen los avisos aunque no se haya tocado la ventana
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.whenReady().then(() => {
  // Limpia archivos de la versión 1.0 (reemplazados por una copia por fuente)
  for (const f of ['orbitas.json', 'satcat.json']) {
    try { fs.unlinkSync(path.join(app.getPath('userData'), 'datos', f)); } catch {}
  }
  // Instalado: acceso del menú Inicio con el mismo ID de la app (lo pide Windows para mostrar notificaciones)
  if (process.platform === 'win32' && /\\Programs\\SatRadar\\/i.test(process.execPath)) {
    try {
      const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'SatRadar.lnk');
      shell.writeShortcutLink(lnk, fs.existsSync(lnk) ? 'update' : 'create', { target: process.execPath, appUserModelId: 'com.mariano.satradar', description: 'SatRadar' });
    } catch {}
  }
  crearVentana();
  configurarServidor(leerAjustesPc());
  respaldarAjustes();
});
app.on('window-all-closed', () => app.quit());
