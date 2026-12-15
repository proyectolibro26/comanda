// /api/mor — app de clientes de MÖR (sin cuenta, desde el celular del cliente).
//   GET  ?a=carta              productos visibles con foto, precio y si quedan (sin recetas ni costos)
//   GET  ?a=puntos&tel=...     puntos del cliente (solo el nombre de pila y el saldo)
//   GET  ?a=ofertas            ofertas de hoy y si el local tiene puntos
//   Con &local=<id> sirve también para otros locales de ta-ca, solo para puntos y ofertas.
//   POST {a:'pedido', ...}     pedido para retirar en el local: entra a la caja como "para llevar", descuenta stock
//   POST {a:'peya', ...}       pedido de puntos por una compra en PedidosYa: queda para que el local lo apruebe
// El celular del cliente nunca recibe la caja, los costos ni los datos de otros clientes.
process.env.TZ = 'America/Argentina/Buenos_Aires';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { sbRpc, sbSelect } = require('./_lib');

const LOCAL = 'mor-pasteleria';
const MEDIOS = ['efectivo', 'transferencia', 'mp', 'tarjeta'];
let nucleoSrc = null;

async function leer() {
  const [l] = await sbSelect(`taca_locales?select=id,data,version&id=eq.${LOCAL}`);
  return l || null;
}
// para mirar (carta y puntos) se traen solo las partes que hacen falta, no toda la historia del local
const PARTES = { carta: ['platos', 'insumos', 'ofertas', 'fidelidad', 'morInfo', 'negocio'], puntos: ['clientes', 'ptsSolic', 'fidelidad'], ofertas: ['ofertas', 'platos', 'fidelidad'] };
async function leerPartes(ks, id) {
  const [l] = await sbSelect(`taca_locales?select=${ks.map(k => `${k}:data->${k}`).join(',')}&id=eq.${encodeURIComponent(id || LOCAL)}`);
  if (!l) return null;
  const data = {}; ks.forEach(k => { if (l[k] != null) data[k] = l[k]; });
  return { data };
}
// corre el núcleo de ta-ca (el mismo de la app) sobre los datos del local
function nucleo(S, por) {
  if (!nucleoSrc) nucleoSrc = fs.readFileSync(path.join(__dirname, '..', 'nucleo.js'), 'utf8');
  S.clientes = S.clientes || {}; S.pedidos = S.pedidos || []; S.audit = S.audit || []; S.platos = S.platos || []; S.insumos = S.insumos || [];
  if (S.nextNum == null) S.nextNum = 1;
  const ctx = {
    S, console, Date, Math, JSON, Object, Array, String, Number, RegExp, Intl,
    save() {},
    audit(accion, detalle, monto) { S.audit.push({ id: Math.random().toString(36).slice(2, 9), ts: Date.now(), por, accion, detalle, monto: monto ?? null }); }
  };
  vm.createContext(ctx);
  vm.runInContext(nucleoSrc, ctx, { filename: 'nucleo.js' });
  // las funciones con const del núcleo no quedan en el contexto: se sacan por nombre
  ctx.disp = vm.runInContext('disp', ctx);
  return ctx;
}
const soloDig = t => String(t || '').replace(/\D/g, '');
// el mismo cliente puede estar cargado como 2804191295, 02804191295 o 5492804191295: se compara por los últimos 10 dígitos
function claveTel(S, tel) {
  const d = soloDig(tel), u = d.slice(-10);
  if (u.length < 8) return null;
  return Object.keys(S.clientes || {}).find(k => soloDig(k).slice(-10) === u) || u;
}
const limpio = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const fid = S => Object.assign({ activo: false, porMil: 20, minimo: 500 }, S.fidelidad || {});

async function guardarCon(cambio) {
  for (let i = 0; i < 5; i++) {
    const l = await leer();
    if (!l) return { error: 'El local no está disponible en este momento.' };
    const S = l.data || {};
    const r = cambio(S);
    if (r && r.error) return r;
    const g = await sbRpc('taca_guardar_servidor', { p_id: LOCAL, p_data: S, p_version: l.version });
    if (g && g.ok) return r || { ok: true };
    // otro equipo guardó al mismo tiempo: se vuelve a leer y se aplica de nuevo
  }
  return { error: 'El local está muy ocupado. Probá de nuevo en un ratito.' };
}

function carta(S) {
  const X = nucleo(S, 'App clientes');
  const ins = id => { const i = S.insumos.find(x => x.id === id); return i ? { id: i.id, nombre: i.nombre, stock: Math.max(0, Math.floor(+i.stock || 0)) } : null; };
  const platos = X.ordenCat(S.platos.filter(p => p.activo !== false && +p.precio > 0)).map(p => {
    const of = X.ofertaHoy(p);
    const o = { id: p.id, nombre: p.nombre, cat: p.cat || 'Otros', precio: of ? +of.precio : +p.precio, foto: p.foto || '', desc: p.desc || '', quedan: X.disp(p) };
    if (of) { o.antes = +p.precio; o.oferta = of.nota || ''; }
    if (p.surtido) {
      o.total = Object.values(p.receta || {}).reduce((a, c) => a + (+c || 0), 0);
      o.gustos = Object.keys(p.receta || {}).map(ins).filter(Boolean);
      o.bebidas = (p.bebidas || []).map(ins).filter(Boolean);
      const hay = o.gustos.reduce((a, g) => a + g.stock, 0);
      o.quedan = o.total ? Math.floor(hay / o.total) : 0;
      if (o.bebidas.length) o.quedan = Math.min(o.quedan, o.bebidas.reduce((a, b) => a + b.stock, 0));
      for (const [k, c] of Object.entries(p.fijos || {})) { const i = S.insumos.find(x => x.id === k); o.quedan = Math.min(o.quedan, i && c > 0 ? Math.floor((+i.stock || 0) / c + 1e-6) : 0); }
    }
    return o;
  });
  const f = fid(S);
  return { ok: true, negocio: S.negocio || 'MÖR', platos, puntos: { activo: !!f.activo, porMil: f.porMil, minimo: f.minimo }, info: S.morInfo || {} };
}

function puntos(S, tel) {
  const k = claveTel(S, tel);
  if (!k) return { error: 'Escribí tu número de celular con la característica.' };
  const c = (S.clientes || {})[k], f = fid(S);
  return {
    ok: true, activo: !!f.activo, porMil: f.porMil, minimo: f.minimo,
    nombre: c && c.nombre ? String(c.nombre).split(' ')[0] : '',
    puntos: c ? Math.max(0, Math.floor(c.puntos || 0)) : 0,
    movs: c ? (c.movs || []).slice(-6).reverse().map(m => ({ ts: m.ts, n: m.n, motivo: String(m.motivo || '').replace(/ en .*$/, '') })) : [],
    pendientes: (S.ptsSolic || []).filter(x => soloDig(x.tel).slice(-10) === soloDig(k).slice(-10)).length
  };
}

function validarPedido(S, b) {
  const nombre = limpio(b.nombre, 40), tel = soloDig(b.tel);
  if (nombre.length < 2) return { error: 'Escribí tu nombre.' };
  if (tel.length < 8 || tel.length > 15) return { error: 'Escribí tu celular con la característica (ej. 280 419 1295).' };
  const pago = MEDIOS.includes(b.pago) ? b.pago : 'efectivo';
  const dia = b.dia === 'manana' ? 'manana' : 'hoy';
  const hora = /^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.hora || '')) ? b.hora : '';
  if (!Array.isArray(b.lines) || !b.lines.length || b.lines.length > 30) return { error: 'El pedido está vacío.' };
  const lines = [];
  for (const l of b.lines) {
    const p = S.platos.find(x => x.id === l.id && x.activo !== false && +x.precio > 0);
    if (!p) return { error: 'Uno de los productos ya no está disponible. Actualizá la página.' };
    const cant = Math.floor(+l.cant || 0);
    if (cant < 1 || cant > 30) return { error: 'Revisá las cantidades.' };
    const ln = { id: p.id, cant, mods: [] };
    if (p.surtido) {
      const rec = {}, T = Object.values(p.receta || {}).reduce((a, c) => a + (+c || 0), 0);
      let s = 0, beb = 0;
      for (const [k, v] of Object.entries(l.rec || {})) {
        const n = Math.floor(+v || 0); if (n <= 0) continue;
        if (k in (p.receta || {})) { rec[k] = n; s += n; }
        else if ((p.bebidas || []).includes(k)) { rec[k] = (rec[k] || 0) + n; beb += n; }
        else return { error: 'Revisá los gustos elegidos.' };
      }
      if (s !== T) return { error: `En ${p.nombre} tienen que ser ${T} en total.` };
      if ((p.bebidas || []).length && beb !== 1) return { error: `Elegí la bebida de ${p.nombre}.` };
      ln.rec = rec;
    }
    lines.push(ln);
  }
  return { nombre, tel, pago, dia, hora, nota: limpio(b.nota, 200), lines };
}

function pedido(S, b) {
  const v = validarPedido(S, b);
  if (v.error) return v;
  const k = claveTel(S, v.tel);
  const abiertos = (S.pedidos || []).filter(p => p.web && !p.cobrado && !p.anulado && soloDig(p.tel).slice(-10) === soloDig(k).slice(-10));
  if (abiertos.length >= 3) return { error: 'Ya tenés pedidos esperando. Escribinos por WhatsApp si querés cambiar algo.' };
  const X = nucleo(S, 'App clientes');
  const cuando = `${v.dia === 'manana' ? 'mañana' : 'hoy'}${v.hora ? ' ' + v.hora : ''}`;
  const ped = X.crearPedido({ origen: 'mostrador', por: 'App clientes', cliente: v.nombre, tel: k, medio: v.pago, nota: [`Retira ${cuando}`, v.nota].filter(Boolean).join(' · '), lines: v.lines });
  if (ped.error) return { error: ped.error.replace('No alcanza el stock para', 'No nos queda suficiente de') + '. Probá con menos o con otro producto.' };
  ped.web = true; ped.retiro = { dia: v.dia, hora: v.hora, fecha: X.fechaISO(v.dia === 'manana' ? new Date(Date.now() + 864e5) : new Date()) };
  const c = S.clientes[k] = S.clientes[k] || { tel: k, nombre: '', dir: '', pedidos: 0, gastado: 0, ult: Date.now() };
  if (!c.nombre || c.nombre === 'Cliente') c.nombre = v.nombre;
  X.audit('Pedido de la app', `#${ped.num} · ${v.nombre} · retira ${cuando}`, ped.total);
  return { ok: true, num: ped.num, total: ped.total, items: ped.items.map(i => ({ cant: i.cant, nombre: i.nombre, precio: i.precio, mods: i.mods })), cuando };
}

function peya(S, b) {
  const nombre = limpio(b.nombre, 40), tel = soloDig(b.tel), ref = limpio(b.ref, 24), monto = Math.round(+String(b.monto || '').replace(/[^\d]/g, '') || 0);
  if (nombre.length < 2) return { error: 'Escribí tu nombre.' };
  if (tel.length < 8) return { error: 'Escribí tu celular con la característica.' };
  if (ref.replace(/\D/g, '').length < 3) return { error: 'Escribí el número de pedido de PedidosYa.' };
  if (monto < 500 || monto > 1000000) return { error: 'Escribí cuánto pagaste.' };
  S.ptsSolic = S.ptsSolic || [];
  if (S.ptsSolic.some(x => x.ref === ref) || Object.values(S.clientes || {}).some(c => (c.movs || []).some(m => m.ref === 'peya:' + ref)))
    return { error: 'Ese pedido ya está anotado.' };
  if (S.ptsSolic.length >= 200) return { error: 'No pudimos anotarlo ahora. Mandanos el número por WhatsApp.' };
  const k = claveTel(S, tel);
  S.ptsSolic.push({ id: 'ps' + Math.random().toString(36).slice(2, 9), ts: Date.now(), tel: k, nombre, ref, monto });
  const c = S.clientes[k] = S.clientes[k] || { tel: k, nombre: '', dir: '', pedidos: 0, gastado: 0, ult: Date.now() };
  if (!c.nombre || c.nombre === 'Cliente') c.nombre = nombre;
  const f = fid(S);
  return { ok: true, puntos: f.activo ? Math.floor(monto / 1000 * (+f.porMil || 0)) : 0 };
}

function cuerpo(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') { try { return Promise.resolve(JSON.parse(req.body)); } catch (e) { return Promise.resolve({}); } }
  return new Promise(ok => { let s = ''; req.on('data', c => { s += c; if (s.length > 2e4) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { ok({}); } }); });
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      if (!PARTES[q.a]) return res.status(400).json({ error: 'Acción desconocida' });
      // otros locales de ta-ca (app de clientes por QR): solo se pueden mirar los puntos y las ofertas del día
      const otro = q.local && q.local !== LOCAL;
      if (otro && (!/^[a-z0-9-]{3,60}$/.test(String(q.local)) || !['puntos', 'ofertas'].includes(q.a))) return res.status(400).json({ error: 'Acción desconocida' });
      const l = await leerPartes(PARTES[q.a], otro ? String(q.local) : LOCAL);
      if (!l) return res.status(404).json({ error: 'Local no encontrado' });
      const S = l.data || {};
      // la carta se guarda unos segundos en el servidor de Vercel: los clientes la reciben al instante
      if (q.a === 'carta') { res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=15, stale-while-revalidate=300'); return res.status(200).json(carta(S)); }
      if (q.a === 'puntos') { const r = puntos(S, q.tel); return res.status(r.error ? 400 : 200).json(r); }
      if (q.a === 'ofertas') {
        const h = new Date().toLocaleDateString('sv-SE'), ids = new Set((S.platos || []).filter(p => p.activo !== false).map(p => p.id));
        res.setHeader('Cache-Control', 'public, max-age=0, s-maxage=15, stale-while-revalidate=120');
        return res.status(200).json({ ok: true, fidelidad: !!fid(S).activo, ofertas: (S.ofertas || []).filter(o => o.dia === h && +o.precio > 0 && ids.has(o.platoId)).map(o => ({ platoId: o.platoId, precio: +o.precio, nota: limpio(o.nota, 60), dia: o.dia })) });
      }
      return res.status(400).json({ error: 'Acción desconocida' });
    }
    if (req.method !== 'POST') return res.status(405).end();
    const b = await cuerpo(req);
    if (b.web) return res.status(200).json({ ok: true }); // campo trampa para robots
    const f = b.a === 'pedido' ? pedido : b.a === 'peya' ? peya : null;
    if (!f) return res.status(400).json({ error: 'Acción desconocida' });
    const r = await guardarCon(S => f(S, b));
    return res.status(r.error ? 409 : 200).json(r);
  } catch (e) {
    console.error('mor', e.message);
    return res.status(500).json({ error: 'No pudimos conectarnos. Probá de nuevo en un rato.' });
  }
};
module.exports._test = { carta, puntos, pedido, peya, validarPedido };
