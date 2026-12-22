// Crea la lista de archivos que borra el desinstalador: solo los que instala SatRadar.
// Uso: node build/lista-archivos.js <carpeta empaquetada> <salida.nsh>
const fs = require('fs');
const path = require('path');
const [origen, salida] = process.argv.slice(2);
const lineas = [];
const esc = (r) => r.replace(/\$/g, '$$$$').replace(/\//g, '\\');
(function recorrer(rel) {
  const carpetas = [];
  for (const e of fs.readdirSync(path.join(origen, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) { recorrer(r); carpetas.push(r); } else lineas.push(`Delete "$INSTDIR\\${esc(r)}"`);
  }
  for (const c of carpetas) lineas.push(`RMDir "$INSTDIR\\${esc(c)}"`);
})('');
if (!lineas.some((l) => l.includes('SatRadar.exe'))) { console.error('No está SatRadar.exe en ' + origen); process.exit(1); }
fs.writeFileSync(salida, '\ufeff' + lineas.join('\r\n') + '\r\n');
console.log(lineas.length + ' entradas');
