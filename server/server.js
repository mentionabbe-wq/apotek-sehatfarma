'use strict';
/* =====================================================================
   Server Apotek Dian Farma
   - Menyimpan data aplikasi admin (apotek-dian-farma.html)
   - API toko online (toko.html): produk, pesanan, cek status
   Tanpa dependensi luar: hanya Node.js 22.13+ (node:http + node:sqlite)
   ===================================================================== */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = +process.env.PORT || 3100;
// DB_DIR dipakai oleh instalasi CasaOS lama (/app/data) — tetap dibaca agar data lama ikut terbaca
const DATA_DIR = process.env.DATA_DIR || process.env.DB_DIR || path.join(__dirname, 'data');
const FRONT = path.resolve(process.env.FRONTEND_DIR || path.join(__dirname, '..', 'frontend'));
fs.mkdirSync(DATA_DIR, { recursive: true });

/* ---------- Database ---------- */
const db = new DatabaseSync(path.join(DATA_DIR, 'dianfarma.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, rev INTEGER DEFAULT 0, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, nama TEXT, salt TEXT, hash TEXT, must_change INTEGER DEFAULT 0, created_at TEXT);
  CREATE TABLE IF NOT EXISTS orders (
    kode TEXT PRIMARY KEY, created_at TEXT, updated_at TEXT, status TEXT, telp TEXT,
    data TEXT, resep TEXT, bukti TEXT);
  CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
  CREATE TABLE IF NOT EXISTS customers (
    telp TEXT PRIMARY KEY, nama TEXT, alamat TEXT, salt TEXT, hash TEXT,
    verified INTEGER DEFAULT 0, created_at TEXT, last_login TEXT);
`);
const now = () => new Date().toISOString();
const kvGet = k => db.prepare('SELECT value, rev FROM kv WHERE key=?').get(k);
const kvSet = (k, v, rev = 0) => db.prepare('INSERT OR REPLACE INTO kv (key,value,rev,updated_at) VALUES (?,?,?,?)').run(k, v, rev, now());

let SECRET = process.env.TOKEN_SECRET;
if (!SECRET) {
  const s = kvGet('secret');
  SECRET = s ? s.value : crypto.randomBytes(32).toString('hex');
  if (!s) kvSet('secret', SECRET);
}

/* ---------- Password & token ---------- */
const hashPw = (pw, salt) => crypto.scryptSync(String(pw), salt, 64).toString('hex');
function setPassword(username, pw, mustChange = 0) {
  const salt = crypto.randomBytes(16).toString('hex');
  db.prepare('UPDATE users SET salt=?, hash=?, must_change=? WHERE username=?').run(salt, hashPw(pw, salt), mustChange, username);
}
if (!db.prepare('SELECT 1 FROM users LIMIT 1').get()) {
  const pw = process.env.ADMIN_PASSWORD || 'admin123';
  db.prepare('INSERT INTO users (username,nama,salt,hash,must_change,created_at) VALUES (?,?,?,?,?,?)')
    .run('admin', 'Administrator', '', '', 0, now());
  setPassword('admin', pw, process.env.ADMIN_PASSWORD ? 0 : 1);
}
const b64u = s => Buffer.from(s).toString('base64url');
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
function makeToken(u) { const p = b64u(JSON.stringify({ u, exp: Date.now() + 12 * 3600e3 })); return p + '.' + sign(p); }
// Token pelanggan toko (berbeda dari admin: berisi "c", bukan "u"); berlaku 30 hari
function makeCustToken(telp, ver) { const p = b64u(JSON.stringify({ c: telp, v: ver, exp: Date.now() + 30 * 864e5 })); return p + '.' + sign(p); }
// Token salesman (berisi "s" = id salesman); ganti PIN = semua token lama tidak berlaku
const pinVer = pin => crypto.createHash('sha256').update('sl|' + String(pin)).digest('hex').slice(0, 12);
function makeSalesToken(sm) { const p = b64u(JSON.stringify({ s: String(sm.id), v: pinVer(sm.pin), exp: Date.now() + 30 * 864e5 })); return p + '.' + sign(p); }
function readToken(t) {
  if (!t || !t.includes('.')) return null;
  const [p, s] = t.split('.');
  const exp = sign(p);
  if (s.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(exp))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
}

/* ---------- Data aplikasi (state) ---------- */
// Pertama kali jalan: pindahkan data aplikasi lama (apotek.db) bila ada. File lama hanya dibaca.
if (!kvGet('state')) {
  const lama = path.join(DATA_DIR, 'apotek.db');
  try {
    const data = require('./import-lama').imporDariLama(lama);
    if (data) {
      kvSet('state', JSON.stringify(data), 1);
      kvSet('imported', JSON.stringify({ dari: lama, waktu: now() }));
      console.log(`  Data aplikasi lama diimpor: ${data.obat.length} obat, ${data.pelanggan.length - 1} pelanggan, ${data.sales.length} penjualan`);
    }
  } catch (e) { console.error('  Gagal impor data lama (data lama tetap aman):', e.message); }
}
let STATE = null; // cache {rev, data}
function getState() {
  if (STATE) return STATE;
  const r = kvGet('state');
  STATE = r ? { rev: r.rev, data: JSON.parse(r.value) } : { rev: 0, data: null };
  return STATE;
}

/* ---------- Util HTTP ---------- */
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'SAMEORIGIN' };
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SEC_HEADERS });
  res.end(body);
}
const fail = (res, code, message) => send(res, code, { success: false, message });
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Data terlalu besar'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Format JSON tidak valid'), { code: 400 })); } });
    req.on('error', reject);
  });
}
const RL = new Map();
function rateLimited(ip, key, max, windowMs) {
  const k = ip + '|' + key, t = Date.now();
  const arr = (RL.get(k) || []).filter(x => t - x < windowMs);
  arr.push(t); RL.set(k, arr);
  return arr.length > max;
}
setInterval(() => { const t = Date.now(); for (const [k, a] of RL) if (!a.some(x => t - x < 3600e3)) RL.delete(k); }, 600e3).unref();

const digits = s => String(s || '').replace(/\D/g, '');
const normTelp = s => { let d = digits(s); if (d.startsWith('62')) d = '0' + d.slice(2); return d; };
const isImg = s => typeof s === 'string' && s.length < 3.5e6 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s);
const str = (s, max) => String(s ?? '').trim().slice(0, max);

/* ---------- Logika toko ---------- */
const TOKO0 = { buka: true, ongkir: 10000, gratisOngkir: 0, minBelanja: 0, bayar: ['transfer', 'qris', 'cod'], rekening: '', qris: '', wa: '', jam: '', info: '' };
const tokoCfg = d => ({ ...TOKO0, ...((d && d.config && d.config.toko) || {}) });
const punya2 = o => !!(o.satuanBesar && o.isi > 1);
function reserved() {
  const m = {};
  for (const r of db.prepare("SELECT data FROM orders WHERE status='baru'").all()) {
    for (const it of JSON.parse(r.data).items) m[it.id] = (m[it.id] || 0) + it.qty * it.isi;
  }
  return m;
}
// Harga khusus pelanggan: Master Data → Harga Khusus berisi {pelanggan, margin}.
// Harga = harga beli + margin (dibulatkan), tidak melebihi harga normal; diskon kategori tidak dipakai.
const marginOf = pel => { const h = pel && (getState().data.harga || []).find(h => h.pelanggan === pel.nama && h.margin != null); return h ? +h.margin : null; };
const punyaMargin = pel => marginOf(pel) != null;
function hargaUntuk(d, o, isi, pel) {
  const normal = isi > 1 ? (o.jualBesar || (o.jual || 0) * isi) : (o.jual || 0);
  const m = marginOf(pel);
  if (m == null || !(o.beli > 0)) return normal;
  const b = Math.max(1, +(d.config && d.config.bulat) || 1);
  return Math.min(normal, Math.ceil(Math.round(o.beli * isi * (1 + m / 100)) / b) * b);
}
function produkList(d, pel, semua) { // semua = true untuk salesman (termasuk obat yang tidak tampil di toko)
  const res = reserved();
  return (d.obat || []).filter(o => semua || o.online !== false).map(o => {
    const avail = Math.max(0, (o.stok || 0) - (res[o.id] || 0));
    return {
      id: o.id, nama: o.nama, kategori: o.kategori || 'Umum', satuan: o.satuan, harga: hargaUntuk(d, o, 1, pel),
      besar: punya2(o) ? { nama: o.satuanBesar, isi: o.isi, harga: hargaUntuk(d, o, o.isi, pel) } : null,
      resep: !!o.resep, tersedia: avail,
    };
  });
}
function findPel(d, telp) {
  const t = normTelp(telp);
  if (!d || t.length < 9) return null;
  return (d.pelanggan || []).find(x => x.nama !== 'Pelanggan Umum' && normTelp(x.telp) === t) || null;
}
function diskonFor(d, telp) {
  const p = findPel(d, telp);
  if (!p) return null;
  const k = (d.katpel || []).find(k => k.nama === p.kategori);
  return { nama: p.nama, kategori: (k && k.nama) || 'Umum', diskon: (k && +k.diskon) || 0 };
}
const pinCocok = (pel, pin) => { pin = String(pin || '').trim(); return !!(pel && pel.pin && /^\d{6}$/.test(pin) && pel.pin.length === pin.length && crypto.timingSafeEqual(Buffer.from(pel.pin), Buffer.from(pin))); };
// Status pembayaran faktur tempo (piutang) sebuah penjualan
function fakturStatus(d, sale) {
  const h = (d.piutang || []).find(h => h.ref === sale.no || (sale.online && h.ref === sale.online));
  if (!h) return null;
  const dibayar = (h.bayar || []).reduce((a, x) => a + (+x.jumlah || 0), 0), sisa = h.status === 'Lunas' ? 0 : Math.max(0, h.jumlah - dibayar);
  const tglLunas = sisa <= 0 ? ((h.bayar || []).map(x => x.tgl).sort().pop() || h.jt) : null;
  return { jt: h.jt, tagihan: h.jumlah, dibayar, sisa, lunas: sisa <= 0, tglLunas, lewat: sisa > 0 && h.jt < new Date().toISOString().slice(0, 10) };
}
function tagihanFor(d, pel) {
  const dib = h => (h.bayar || []).reduce((s, x) => s + (+x.jumlah || 0), 0);
  const sisa = h => h.status === 'Lunas' ? 0 : Math.max(0, h.jumlah - dib(h));
  const today = new Date().toISOString().slice(0, 10);
  const L = (d.piutang || []).filter(h => h.pihak === pel.nama);
  const tagihan = L.filter(h => sisa(h) > 0).sort((a, b) => a.jt < b.jt ? -1 : 1)
    .map(h => ({ ref: h.ref, tgl: h.tgl || null, jt: h.jt, jumlah: h.jumlah, dibayar: dib(h), sisa: sisa(h), lewat: h.jt < today }));
  const bayar = L.flatMap(h => (h.bayar || []).map(x => ({ tgl: x.tgl, jumlah: x.jumlah, ref: h.ref }))).sort((a, b) => a.tgl < b.tgl ? 1 : -1).slice(0, 20);
  const total = tagihan.reduce((s, h) => s + h.sisa, 0);
  const bonus = (d.bonus || []).filter(x => x.pelanggan === pel.nama).reduce((s, x) => s + x.jumlah, 0);
  return { nama: pel.nama, total, limit: +pel.limit || 0, termin: +pel.termin || 0, tempo: !!pel.tempo,
    lewat: tagihan.filter(h => h.lewat).reduce((s, h) => s + h.sisa, 0), tagihan, bayar, bonus };
}
/* ---- akun pelanggan ---- */
const custBy = telp => db.prepare('SELECT * FROM customers WHERE telp=?').get(telp);
function custSetPw(telp, pw) { const salt = crypto.randomBytes(16).toString('hex'); db.prepare('UPDATE customers SET salt=?, hash=? WHERE telp=?').run(salt, hashPw(pw, salt), telp); return custBy(telp); }
// Password dari admin: kosong = dibuat acak; diisi = minimal 6 karakter (null = tidak valid)
function pwPilihan(v) { const p = String(v || '').trim(); if (!p) { const A = 'abcdefghjkmnpqrstuvwxyz23456789'; let r = ''; for (const x of crypto.randomBytes(8)) r += A[x % A.length]; return r; } return p.length >= 6 && p.length <= 64 ? p : null; }
const custToken = row => makeCustToken(row.telp, row.hash.slice(0, 10));
function custFromReq(req) {
  const t = readToken((req.headers.authorization || '').replace(/^Bearer /, ''));
  if (!t || !t.c) return null;
  const row = custBy(t.c);
  return row && row.hash.slice(0, 10) === t.v ? row : null;
}
function akunData(row) {
  const d = getState().data, pel = row.verified ? findPel(d, row.telp) : null;
  const pesanan = db.prepare('SELECT * FROM orders WHERE telp=? ORDER BY created_at DESC LIMIT 20').all(row.telp)
    .map(r => { const o = JSON.parse(r.data); return { kode: r.kode, status: r.status, created_at: r.created_at, total: o.total, items: o.items.length, alasan: o.alasan || '' }; });
  let member = null;
  if (pel) {
    const ds = diskonFor(d, row.telp);
    member = { ...tagihanFor(d, pel), kategori: ds.kategori, diskon: punyaMargin(pel) ? 0 : ds.diskon, hargaKhusus: marginOf(pel),
      belanja: (d.sales || []).filter(x => x.pelanggan === pel.nama && !x.rekap).slice(-15).reverse()
        .map(x => ({ no: x.no, tgl: x.tgl, total: x.total, metode: x.metode, items: (x.items || []).map(i => i.qty + ' ' + (i.unit || '') + ' ' + i.nama) })),
      faktur: (d.sales || []).filter(x => x.pelanggan === pel.nama && !x.rekap && (x.items || []).length)
        .map(x => { const st = fakturStatus(d, x); return st && { no: x.no, tgl: x.tgl, total: x.total + (x.ongkir || 0), ...st }; })
        .filter(Boolean).sort((a, b) => (a.lunas - b.lunas) || (a.tgl < b.tgl ? 1 : -1)).slice(0, 40) };
  }
  const adaDiApotek = !!findPel(d, row.telp);
  return { nama: row.nama, telp: row.telp, alamat: row.alamat || '', verified: !!row.verified, bisaVerifikasi: !row.verified && adaDiApotek, member, pesanan };
}
const BAYAR_LABEL = { transfer: 'Transfer Bank', qris: 'QRIS', cod: 'Bayar di Tempat' };
const STATUS_NEXT = { baru: ['diproses', 'dibatalkan'], diproses: ['dikirim', 'siap', 'selesai'], dikirim: ['selesai'], siap: ['selesai'], selesai: [], dibatalkan: [] };
/* ---------- Proses pesanan di server (dipakai Kantor AI & tombol Proses di aplikasi) ---------- */
let PP = null;
try { PP = require(path.join(FRONT, 'proses-pesanan.js')); } catch (e) { console.error('proses-pesanan.js tidak terbaca:', e.message); }
// tanggal lokal apotek (WIB), bukan UTC kontainer
const tglLokal = () => new Date(Date.now() + (+(process.env.TZ_OFFSET_JAM || 7)) * 3600e3).toISOString().slice(0, 10);
function prosesServer(kode, opt) {
  if (!PP) throw Object.assign(new Error('Fitur proses server belum tersedia'), { kode: 503 });
  const row = db.prepare('SELECT * FROM orders WHERE kode=?').get(kode);
  if (!row) throw Object.assign(new Error('Pesanan tidak ditemukan'), { kode: 404 });
  if (row.status !== 'baru') throw Object.assign(new Error(`Status pesanan sudah "${row.status}"`), { kode: 409, status: row.status });
  const cur = getState();
  if (!cur.data) throw Object.assign(new Error('Data aplikasi belum ada'), { kode: 503 });
  const o = JSON.parse(row.data), D = JSON.parse(JSON.stringify(cur.data)), waktu = now();
  const ini = { tgl: tglLokal(), waktu, salesman: str(opt.salesman, 80) || o.salesman || '', oleh: str(opt.oleh, 40) || 'admin' };
  const r = PP.prosesPesanan(D, o, ini); // melempar error jika stok tidak cukup
  const rev = cur.rev + 1;
  // catatan perubahan dari server: aplikasi yang sedang terbuka memakainya untuk menerapkan ulang tanpa kehilangan input lokal
  D.srvLog = [...(Array.isArray(D.srvLog) ? D.srvLog : []).slice(-49), { rev, kode, no: r.no, ...ini }];
  o.saleNo = r.no;
  o.riwayat.push({ t: waktu, status: 'diproses', ket: opt.ket ? str(opt.ket, 300) : 'Pesanan diproses', oleh: ini.oleh });
  db.exec('BEGIN');
  try {
    kvSet('state', JSON.stringify(D), rev);
    db.prepare('UPDATE orders SET status=?, data=?, updated_at=? WHERE kode=?').run('diproses', JSON.stringify(o), waktu, kode);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  STATE = { rev, data: D };
  return { no: r.no, rev };
}

function newKode(prefix = 'DF') {
  const d = new Date(), A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let r = ''; for (const b of crypto.randomBytes(5)) r += A[b % A.length];
  return prefix + String(d.getFullYear()).slice(2) + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0') + '-' + r;
}
/* ---------- Salesman (input pesanan lewat /sales) ---------- */
function salesFromReq(req) {
  const t = readToken((req.headers.authorization || '').replace(/^Bearer /, ''));
  if (!t || t.s == null) return null;
  const d = getState().data, sm = d && (d.salesman || []).find(x => String(x.id) === t.s);
  return sm && sm.pin && sm.aktif !== false && pinVer(sm.pin) === t.v ? sm : null;
}
const katDiskon = (d, pel) => { if (!pel || punyaMargin(pel)) return { kategori: pel ? pel.kategori || 'Umum' : null, diskon: 0 }; const k = (d.katpel || []).find(k => k.nama === pel.kategori); return { kategori: (k && k.nama) || pel.kategori || 'Umum', diskon: (k && +k.diskon) || 0 }; };
const SALES_BAYAR = { tunai: 'Tunai', transfer: 'Transfer Bank', tempo: 'Tempo' };
// Total pesanan tempo dari salesman yang belum diproses, per pelanggan (ikut dihitung ke limit kredit)
function tempoPending() {
  const m = {};
  for (const r of db.prepare("SELECT data FROM orders WHERE status='baru' AND kode LIKE 'SL%'").all()) {
    const o = JSON.parse(r.data);
    if (o.bayar === 'tempo' && o.pelanggan) m[o.pelanggan] = (m[o.pelanggan] || 0) + (+o.total || 0);
  }
  return m;
}
function publicOrder(row) {
  const o = JSON.parse(row.data);
  return { ...o, status: row.status, created_at: row.created_at, updated_at: row.updated_at, adaResep: !!row.resep, adaBukti: !!row.bukti };
}

/* ---------- Router ---------- */
async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  const ip = req.socket.remoteAddress || '';

  if (p === '/api/health') return send(res, 200, { success: true, app: 'dianfarma', time: now() });

  /* ===== Publik: toko online ===== */
  if (p === '/api/toko/info' && m === 'GET') {
    const d = getState().data;
    if (!d) return send(res, 200, { success: true, siap: false });
    const c = d.config || {}, t = tokoCfg(d);
    return send(res, 200, { success: true, siap: true, data: {
      nama: c.nama, tagline: c.tagline, alamat: c.alamat, telp: c.telp, logo: c.logo || '', ppn: c.ppn,
      buka: !!t.buka, ongkir: +t.ongkir || 0, gratisOngkir: +t.gratisOngkir || 0, minBelanja: +t.minBelanja || 0,
      bayar: (t.bayar || []).filter(b => BAYAR_LABEL[b]), rekening: String(t.rekening || '').split('\n').map(s => s.trim()).filter(Boolean),
      qris: t.qris || '', wa: digits(t.wa), jam: t.jam || '', info: t.info || '' } });
  }
  if (p === '/api/toko/produk' && m === 'GET') {
    const d = getState().data;
    if (!d) return send(res, 200, { success: true, items: [] });
    const acc = custFromReq(req), pel = acc && acc.verified ? findPel(d, acc.telp) : null;
    return send(res, 200, { success: true, items: produkList(d, pel), khusus: !!pel && punyaMargin(pel) });
  }
  if (p === '/api/toko/tagihan' && m === 'POST') {
    if (rateLimited(ip, 'tagihan', 8, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan, coba lagi 10 menit lagi');
    const b = await readBody(req, 4e3), d = getState().data, pel = findPel(d, b.telp);
    if (!pinCocok(pel, b.pin)) return fail(res, 404, 'Nomor HP atau PIN salah');
    return send(res, 200, { success: true, data: tagihanFor(d, pel) });
  }

  /* ===== Akun pelanggan toko ===== */
  if (p === '/api/akun/daftar' && m === 'POST') {
    if (rateLimited(ip, 'daftar', 6, 3600e3)) return fail(res, 429, 'Terlalu banyak pendaftaran dari perangkat ini, coba lagi nanti');
    const b = await readBody(req, 4e3), d = getState().data;
    const telp = normTelp(b.telp), nama = str(b.nama, 80), alamat = str(b.alamat, 300), pw = String(b.password || '');
    if (nama.length < 2) return fail(res, 400, 'Nama wajib diisi');
    if (telp.length < 9 || telp.length > 15) return fail(res, 400, 'Nomor HP tidak valid');
    if (pw.length < 6) return fail(res, 400, 'Password minimal 6 karakter');
    const pel = findPel(d, telp), ada = custBy(telp), pinOk = pinCocok(pel, b.pin);
    if (b.pin && !pinOk) return fail(res, 400, 'PIN dari apotek salah');
    if (ada && !(pinOk && !ada.verified)) return fail(res, 409, 'Nomor HP sudah terdaftar. Silakan masuk, atau pakai "Lupa password"');
    if (ada) db.prepare('UPDATE customers SET nama=?, alamat=?, verified=1 WHERE telp=?').run(nama, alamat, telp); // klaim akun dengan PIN
    else db.prepare('INSERT INTO customers (telp,nama,alamat,salt,hash,verified,created_at,last_login) VALUES (?,?,?,?,?,?,?,?)').run(telp, nama, alamat, '', '', pinOk ? 1 : 0, now(), now());
    const row = custSetPw(telp, pw);
    return send(res, 201, { success: true, token: custToken(row), data: akunData(row) });
  }
  if (p === '/api/akun/masuk' && m === 'POST') {
    if (rateLimited(ip, 'masuk', 10, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan, tunggu 10 menit');
    const b = await readBody(req, 4e3), row = custBy(normTelp(b.telp));
    if (!row || hashPw(b.password || '', row.salt) !== row.hash) return fail(res, 401, 'Nomor HP atau password salah');
    db.prepare('UPDATE customers SET last_login=? WHERE telp=?').run(now(), row.telp);
    return send(res, 200, { success: true, token: custToken(row), data: akunData(row) });
  }
  if (p === '/api/akun/reset' && m === 'POST') {
    if (rateLimited(ip, 'reset', 6, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan, tunggu 10 menit');
    const b = await readBody(req, 4e3), telp = normTelp(b.telp), row = custBy(telp), pel = findPel(getState().data, telp);
    if (!row || !pinCocok(pel, b.pin)) return fail(res, 400, 'Nomor HP atau PIN salah. Bila belum punya PIN, hubungi apotek');
    if (String(b.baru || '').length < 6) return fail(res, 400, 'Password baru minimal 6 karakter');
    db.prepare('UPDATE customers SET verified=1 WHERE telp=?').run(telp);
    const r2 = custSetPw(telp, b.baru);
    return send(res, 200, { success: true, token: custToken(r2), data: akunData(r2) });
  }
  if (p.startsWith('/api/akun/')) {
    const row = custFromReq(req);
    if (!row) return fail(res, 401, 'Silakan masuk lagi');
    if (p === '/api/akun/saya' && m === 'GET') return send(res, 200, { success: true, data: akunData(row) });
    const fm = p.match(/^\/api\/akun\/faktur\/([A-Za-z0-9-]{4,40})$/);
    if (fm && m === 'GET') {
      const d = getState().data, pel = row.verified ? findPel(d, row.telp) : null;
      if (!pel) return fail(res, 403, 'Akun belum terhubung ke data pelanggan apotek');
      const sale = (d.sales || []).find(x => x.no === fm[1] && x.pelanggan === pel.nama);
      if (!sale) return fail(res, 404, 'Faktur tidak ditemukan');
      const c = d.config || {}, ob = id => (d.obat || []).find(o => o.id == id) || {};
      return send(res, 200, { success: true, data: {
        toko: { nama: c.nama, alamat: c.alamat, telp: c.telp, npwp: c.npwp, nib: c.nib, logo: c.logoCetak !== false ? (c.logo || '') : '', apoteker: c.apoteker, sipa: c.sipa, ppn: c.ppn, catatan: c.fjCatatan || '',
          rekening: c.fjRekening !== false ? String((c.toko && c.toko.rekening) || '').split('\n').map(x => x.trim()).filter(Boolean) : [] },
        pel: { nama: pel.nama, alamat: pel.alamat, telp: pel.telp, npwp: pel.npwp },
        sale: { no: sale.no, tgl: sale.tgl, metode: sale.metode, salesman: sale.salesman, subtotal: sale.subtotal, diskon: sale.diskon, diskonPct: sale.diskonPct, pajak: sale.pajak, ppnMode: sale.ppnMode, ppnRate: sale.ppnRate,
          total: sale.total, ongkir: sale.ongkir || 0, bonusPakai: sale.bonusPakai || 0, dp: (sale.tempo && sale.tempo.dp) || 0,
          items: (sale.items || []).map(i => { const o = ob(i.id); return { nama: i.nama, qty: i.qty, isi: i.isi || 1, unit: i.unit || '', harga: i.harga, kode: o.kode || '', batch: o.batch || '', ed: o.ed || '' }; }) },
        status: fakturStatus(d, sale) } });
    }
    if (p === '/api/akun/profil' && m === 'PUT') {
      const b = await readBody(req, 4e3), nama = str(b.nama, 80);
      if (nama.length < 2) return fail(res, 400, 'Nama wajib diisi');
      db.prepare('UPDATE customers SET nama=?, alamat=? WHERE telp=?').run(nama, str(b.alamat, 300), row.telp);
      return send(res, 200, { success: true, data: akunData(custBy(row.telp)) });
    }
    if (p === '/api/akun/password' && m === 'POST') {
      const b = await readBody(req, 4e3);
      if (hashPw(b.lama || '', row.salt) !== row.hash) return fail(res, 400, 'Password lama salah');
      if (String(b.baru || '').length < 6) return fail(res, 400, 'Password baru minimal 6 karakter');
      const r2 = custSetPw(row.telp, b.baru);
      return send(res, 200, { success: true, token: custToken(r2) });
    }
    if (p === '/api/akun/verifikasi' && m === 'POST') {
      if (rateLimited(ip, 'verif', 8, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan, tunggu 10 menit');
      const b = await readBody(req, 4e3);
      if (!pinCocok(findPel(getState().data, row.telp), b.pin)) return fail(res, 400, 'PIN salah. Minta PIN ke apotek');
      db.prepare('UPDATE customers SET verified=1 WHERE telp=?').run(row.telp);
      return send(res, 200, { success: true, data: akunData(custBy(row.telp)) });
    }
    return fail(res, 404, 'Endpoint tidak ditemukan');
  }
  if (p === '/api/toko/pesanan' && m === 'POST') {
    if (rateLimited(ip, 'order', 10, 600e3)) return fail(res, 429, 'Terlalu banyak pesanan dari perangkat ini, coba lagi nanti');
    const b = await readBody(req, 6e6), d = getState().data;
    if (!d) return fail(res, 503, 'Toko belum siap');
    const t = tokoCfg(d);
    if (!t.buka) return fail(res, 400, 'Maaf, toko sedang tutup');
    const akun = custFromReq(req), pelAkun = akun && akun.verified ? findPel(d, akun.telp) : null;
    const nama = str(b.nama, 80), telp = akun ? akun.telp : normTelp(b.telp), alamat = str(b.alamat, 300), catatan = str(b.catatan, 300);
    const kirim = b.kirim === 'antar' ? 'antar' : 'ambil', bayar = String(b.bayar || '');
    if (nama.length < 2) return fail(res, 400, 'Nama wajib diisi');
    if (telp.length < 9 || telp.length > 15) return fail(res, 400, 'Nomor HP tidak valid');
    if (kirim === 'antar' && alamat.length < 5) return fail(res, 400, 'Alamat pengiriman wajib diisi');
    if (!(t.bayar || []).includes(bayar) || !BAYAR_LABEL[bayar]) return fail(res, 400, 'Metode pembayaran tidak tersedia');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return fail(res, 400, 'Keranjang kosong');
    const prod = Object.fromEntries((d.obat || []).map(o => [String(o.id), o]));
    const res0 = reserved(), pakai = {}, items = [];
    for (const it of b.items) {
      const o = prod[String(it.id)];
      if (!o || o.online === false) return fail(res, 400, 'Ada produk yang tidak tersedia lagi, muat ulang halaman');
      const qty = Math.floor(+it.qty);
      if (!(qty >= 1 && qty <= 999)) return fail(res, 400, 'Jumlah tidak valid');
      const besar = punya2(o) && +it.isi === o.isi, isi = besar ? o.isi : 1;
      const harga = hargaUntuk(d, o, isi, pelAkun);
      pakai[o.id] = (pakai[o.id] || 0) + qty * isi;
      if (pakai[o.id] > (o.stok || 0) - (res0[o.id] || 0)) return fail(res, 400, `Stok ${o.nama} tidak cukup`);
      items.push({ id: o.id, nama: o.nama, isi, unit: besar ? o.satuanBesar : o.satuan, qty, harga, sub: qty * harga, resep: !!o.resep });
    }
    const perluResep = items.some(i => i.resep);
    if (perluResep && !isImg(b.resep)) return fail(res, 400, 'Pesanan berisi obat keras — unggah foto resep dokter');
    const subtotal = items.reduce((s, i) => s + i.sub, 0);
    if (t.minBelanja && subtotal < t.minBelanja) return fail(res, 400, 'Minimal belanja Rp ' + Number(t.minBelanja).toLocaleString('id-ID'));
    const ds = pelAkun && !punyaMargin(pelAkun) ? diskonFor(d, telp) : null, diskonPct = ds ? ds.diskon : 0, diskon = Math.round(subtotal * diskonPct / 100);
    const ongkir = kirim === 'antar' && !(t.gratisOngkir && subtotal - diskon >= t.gratisOngkir) ? (+t.ongkir || 0) : 0;
    let kode; do { kode = newKode(); } while (db.prepare('SELECT 1 FROM orders WHERE kode=?').get(kode));
    const order = { kode, nama, telp, alamat, kirim, bayar, bayarLabel: BAYAR_LABEL[bayar], catatan, items, subtotal, diskonPct,
      kategori: ds ? ds.kategori : null, diskon, ongkir, total: subtotal - diskon + ongkir, ppn: (d.config && d.config.ppn) || 0,
      riwayat: [{ t: now(), status: 'baru' }] };
    db.prepare('INSERT INTO orders (kode,created_at,updated_at,status,telp,data,resep,bukti) VALUES (?,?,?,?,?,?,?,?)')
      .run(kode, now(), now(), 'baru', telp, JSON.stringify(order), perluResep ? b.resep : null, isImg(b.bukti) ? b.bukti : null);
    return send(res, 201, { success: true, data: { kode, total: order.total } });
  }
  let mm = p.match(/^\/api\/toko\/pesanan\/([A-Z0-9-]{6,20})$/);
  if (mm && m === 'GET') {
    if (rateLimited(ip, 'cek', 60, 600e3)) return fail(res, 429, 'Terlalu banyak permintaan');
    const row = db.prepare('SELECT * FROM orders WHERE kode=?').get(mm[1]);
    if (!row || row.telp !== normTelp(url.searchParams.get('telp'))) return fail(res, 404, 'Pesanan tidak ditemukan. Periksa kode & nomor HP');
    return send(res, 200, { success: true, data: publicOrder(row) });
  }
  mm = p.match(/^\/api\/toko\/pesanan\/([A-Z0-9-]{6,20})\/bukti$/);
  if (mm && m === 'POST') {
    if (rateLimited(ip, 'bukti', 10, 600e3)) return fail(res, 429, 'Terlalu banyak permintaan');
    const b = await readBody(req, 5e6);
    const row = db.prepare('SELECT * FROM orders WHERE kode=?').get(mm[1]);
    if (!row || row.telp !== normTelp(b.telp)) return fail(res, 404, 'Pesanan tidak ditemukan');
    if (!['baru', 'diproses'].includes(row.status)) return fail(res, 400, 'Pesanan sudah tidak menunggu pembayaran');
    if (!isImg(b.bukti)) return fail(res, 400, 'File bukti harus gambar JPG/PNG');
    const o = JSON.parse(row.data); o.riwayat.push({ t: now(), status: 'bukti', ket: 'Bukti pembayaran diunggah' });
    db.prepare('UPDATE orders SET bukti=?, data=?, updated_at=? WHERE kode=?').run(b.bukti, JSON.stringify(o), now(), row.kode);
    return send(res, 200, { success: true });
  }

  /* ===== Salesman: input pesanan untuk pelanggan (halaman /sales) ===== */
  if (p === '/api/sales/masuk' && m === 'POST') {
    if (rateLimited(ip, 'smasuk', 10, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan, tunggu 10 menit');
    const b = await readBody(req, 4e3), d = getState().data, t = normTelp(b.telp);
    const sm = d && t.length >= 9 ? (d.salesman || []).find(x => x.aktif !== false && normTelp(x.telp) === t) : null;
    if (!pinCocok(sm, b.pin)) return fail(res, 401, 'Nomor HP atau PIN salah');
    return send(res, 200, { success: true, token: makeSalesToken(sm), nama: sm.nama });
  }
  if (p.startsWith('/api/sales/')) {
    const sm = salesFromReq(req);
    if (!sm) return fail(res, 401, 'Silakan masuk lagi');
    const d = getState().data;
    if (p === '/api/sales/data' && m === 'GET') {
      const c = d.config || {}, pend = tempoPending();
      const pelanggan = (d.pelanggan || []).filter(x => x.nama !== 'Pelanggan Umum').map(x => {
        const tg = tagihanFor(d, x), kd = katDiskon(d, x);
        return { nama: x.nama, telp: x.telp || '', alamat: x.alamat && x.alamat !== '-' ? x.alamat : '', kategori: kd.kategori, diskon: kd.diskon, khusus: punyaMargin(x),
          tempo: !!x.tempo, termin: +x.termin || 30, limit: +x.limit || 0, hutang: tg.total, lewat: tg.lewat, pending: pend[x.nama] || 0 };
      }).sort((a, b) => a.nama.localeCompare(b.nama));
      return send(res, 200, { success: true, data: { salesman: { nama: sm.nama, komisi: +sm.komisi || 0 },
        toko: { nama: c.nama, logo: c.logo || '', ppn: c.ppn || 0, alamat: c.alamat || '', telp: c.telp || '' }, pelanggan } });
    }
    if (p === '/api/sales/produk' && m === 'GET') {
      const pel = (d.pelanggan || []).find(x => x.nama === url.searchParams.get('pel')) || null;
      return send(res, 200, { success: true, items: produkList(d, pel, true) });
    }
    if (p === '/api/sales/pesanan' && m === 'GET') {
      const items = db.prepare("SELECT kode,created_at,status,data FROM orders WHERE kode LIKE 'SL%' ORDER BY created_at DESC LIMIT 400").all()
        .map(r => ({ r, o: JSON.parse(r.data) })).filter(x => x.o.salesman === sm.nama).slice(0, 60)
        .map(({ r, o }) => ({ kode: r.kode, status: r.status, created_at: r.created_at, nama: o.nama, total: o.total, bayarLabel: o.bayarLabel,
          items: o.items.map(i => i.qty + ' ' + i.unit + ' ' + i.nama), alasan: o.alasan || '', saleNo: o.saleNo || '' }));
      return send(res, 200, { success: true, items });
    }
    if (p === '/api/sales/pesanan' && m === 'POST') {
      if (rateLimited(ip, 'sorder', 40, 600e3)) return fail(res, 429, 'Terlalu banyak pesanan, tunggu sebentar');
      const b = await readBody(req, 2e5);
      // pelanggan terdaftar (dipilih dari daftar) atau pelanggan baru
      let pel = null, nama, telp, alamat;
      if (b.pelanggan) {
        pel = (d.pelanggan || []).find(x => x.nama === b.pelanggan && x.nama !== 'Pelanggan Umum');
        if (!pel) return fail(res, 400, 'Pelanggan tidak ditemukan, muat ulang halaman');
        nama = pel.nama; telp = normTelp(pel.telp); alamat = str(b.alamat, 300) || (pel.alamat && pel.alamat !== '-' ? pel.alamat : '');
      } else {
        nama = str(b.nama, 80); telp = normTelp(b.telp); alamat = str(b.alamat, 300);
        if (nama.length < 2) return fail(res, 400, 'Nama pelanggan wajib diisi');
        if (telp && (telp.length < 9 || telp.length > 15)) return fail(res, 400, 'Nomor HP pelanggan tidak valid');
        if ((d.pelanggan || []).some(x => x.nama.toLowerCase() === nama.toLowerCase())) return fail(res, 400, 'Nama pelanggan sudah terdaftar — pilih dari daftar pelanggan');
      }
      const kirim = b.kirim === 'antar' ? 'antar' : 'ambil', bayar = String(b.bayar || ''), catatan = str(b.catatan, 300);
      if (!SALES_BAYAR[bayar]) return fail(res, 400, 'Pilih metode pembayaran');
      if (bayar === 'tempo' && !(pel && pel.tempo)) return fail(res, 400, 'Pelanggan ini tidak boleh tempo — atur di Master Data → Pelanggan');
      if (kirim === 'antar' && alamat.length < 5) return fail(res, 400, 'Alamat pengiriman wajib diisi');
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 80) return fail(res, 400, 'Belum ada obat yang dipesan');
      const prod = Object.fromEntries((d.obat || []).map(o => [String(o.id), o]));
      const res0 = reserved(), pakai = {}, items = [];
      for (const it of b.items) {
        const o = prod[String(it.id)];
        if (!o) return fail(res, 400, 'Ada obat yang sudah tidak ada, muat ulang halaman');
        const qty = Math.floor(+it.qty);
        if (!(qty >= 1 && qty <= 9999)) return fail(res, 400, 'Jumlah tidak valid');
        const besar = punya2(o) && +it.isi === o.isi, isi = besar ? o.isi : 1, harga = hargaUntuk(d, o, isi, pel);
        pakai[o.id] = (pakai[o.id] || 0) + qty * isi;
        if (pakai[o.id] > (o.stok || 0) - (res0[o.id] || 0)) return fail(res, 400, `Stok ${o.nama} tidak cukup`);
        items.push({ id: o.id, nama: o.nama, isi, unit: besar ? o.satuanBesar : o.satuan, qty, harga, sub: qty * harga, resep: !!o.resep });
      }
      const subtotal = items.reduce((s, i) => s + i.sub, 0), kd = katDiskon(d, pel), diskonPct = kd.diskon, diskon = Math.round(subtotal * diskonPct / 100), total = subtotal - diskon;
      if (bayar === 'tempo' && +pel.limit > 0) {
        const hut = tagihanFor(d, pel).total + (tempoPending()[pel.nama] || 0); // hutang + pesanan tempo yang belum diproses
        if (hut + total > +pel.limit) return fail(res, 400, `Melebihi limit kredit ${pel.nama} (sisa limit Rp ${Math.max(0, pel.limit - hut).toLocaleString('id-ID')})`);
      }
      let kode; do { kode = newKode('SL'); } while (db.prepare('SELECT 1 FROM orders WHERE kode=?').get(kode));
      const order = { kode, sumber: 'salesman', salesman: sm.nama, pelanggan: pel ? pel.nama : null, nama, telp, alamat, kirim, bayar, bayarLabel: SALES_BAYAR[bayar], catatan, items,
        subtotal, diskonPct, kategori: kd.kategori, diskon, ongkir: 0, total, ppn: (d.config && d.config.ppn) || 0, termin: pel ? +pel.termin || 30 : 30,
        riwayat: [{ t: now(), status: 'baru', ket: 'Dibuat oleh salesman ' + sm.nama, oleh: sm.nama }] };
      db.prepare('INSERT INTO orders (kode,created_at,updated_at,status,telp,data,resep,bukti) VALUES (?,?,?,?,?,?,?,?)')
        .run(kode, now(), now(), 'baru', telp || '', JSON.stringify(order), null, null);
      return send(res, 201, { success: true, data: { kode, total } });
    }
    return fail(res, 404, 'Endpoint tidak ditemukan');
  }

  /* ===== Login admin ===== */
  if (p === '/api/auth/login' && m === 'POST') {
    if (rateLimited(ip, 'login', 10, 600e3)) return fail(res, 429, 'Terlalu banyak percobaan login, tunggu 10 menit');
    const b = await readBody(req, 4e3);
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(str(b.username, 40));
    if (!u || hashPw(b.password || '', u.salt) !== u.hash) return fail(res, 401, 'Username atau password salah');
    return send(res, 200, { success: true, token: makeToken(u.username), nama: u.nama, mustChange: !!u.must_change });
  }

  /* ===== Admin (wajib token) ===== */
  const auth = readToken((req.headers.authorization || '').replace(/^Bearer /, ''));
  if (!auth || !auth.u) return fail(res, 401, 'Silakan login');

  if (p === '/api/auth/password' && m === 'POST') {
    const b = await readBody(req, 4e3);
    const u = db.prepare('SELECT * FROM users WHERE username=?').get(auth.u);
    if (hashPw(b.lama || '', u.salt) !== u.hash) return fail(res, 400, 'Password lama salah');
    if (String(b.baru || '').length < 6) return fail(res, 400, 'Password baru minimal 6 karakter');
    setPassword(auth.u, b.baru, 0);
    return send(res, 200, { success: true });
  }
  if (p === '/api/state' && m === 'GET') return send(res, 200, { success: true, ...getState() });
  if (p === '/api/state' && m === 'PUT') {
    const b = await readBody(req, 15e6), cur = getState();
    if (!b.data || !Array.isArray(b.data.obat)) return fail(res, 400, 'Data tidak valid');
    if (+b.rev !== cur.rev) return send(res, 409, { success: false, message: 'Data sudah diubah dari perangkat lain', rev: cur.rev });
    const rev = cur.rev + 1;
    kvSet('state', JSON.stringify(b.data), rev);
    STATE = { rev, data: b.data };
    return send(res, 200, { success: true, rev });
  }
  if (p === '/api/admin/akun' && m === 'GET') {
    const d = getState().data;
    return send(res, 200, { success: true, items: db.prepare('SELECT telp,nama,alamat,verified,created_at,last_login FROM customers ORDER BY created_at DESC').all()
      .map(r => ({ ...r, verified: !!r.verified, pelanggan: (r.verified && (findPel(d, r.telp) || {}).nama) || null })) });
  }
  // Admin membuatkan akun pelanggan (otomatis terhubung), atau menghubungkan akun yang sudah ada
  if (p === '/api/admin/akun' && m === 'POST') {
    const b = await readBody(req, 4e3), telp = normTelp(b.telp), nama = str(b.nama, 80);
    if (telp.length < 9 || telp.length > 15) return fail(res, 400, 'Nomor HP pelanggan belum diisi / tidak valid');
    const ada = custBy(telp);
    if (b.hubungkan) {
      if (!ada) return fail(res, 404, 'Akun belum ada');
      db.prepare('UPDATE customers SET verified=1 WHERE telp=?').run(telp);
      return send(res, 200, { success: true });
    }
    if (ada) return fail(res, 409, 'Akun sudah ada — gunakan Reset password');
    const pw = pwPilihan(b.password); if (pw === null) return fail(res, 400, 'Password minimal 6 karakter');
    db.prepare('INSERT INTO customers (telp,nama,alamat,salt,hash,verified,created_at,last_login) VALUES (?,?,?,?,?,?,?,?)').run(telp, nama || telp, str(b.alamat, 300), '', '', 1, now(), null);
    custSetPw(telp, pw);
    return send(res, 201, { success: true, telp, password: pw });
  }
  mm = p.match(/^\/api\/admin\/akun\/(\d{9,15})(\/reset)?$/);
  if (mm && m === 'POST' && mm[2]) {
    if (!custBy(mm[1])) return fail(res, 404, 'Akun tidak ditemukan');
    const b = await readBody(req, 4e3), pw = pwPilihan(b.password); if (pw === null) return fail(res, 400, 'Password minimal 6 karakter');
    custSetPw(mm[1], pw);
    return send(res, 200, { success: true, password: pw });
  }
  if (mm && m === 'DELETE' && !mm[2]) {
    db.prepare('DELETE FROM customers WHERE telp=?').run(mm[1]);
    return send(res, 200, { success: true });
  }
  if (p === '/api/admin/orders' && m === 'GET') {
    const rows = db.prepare('SELECT kode,created_at,updated_at,status,telp,data,(resep IS NOT NULL) AS r,(bukti IS NOT NULL) AS bk FROM orders ORDER BY created_at DESC LIMIT 500').all();
    return send(res, 200, { success: true, rev: getState().rev, items: rows.map(r => ({ ...JSON.parse(r.data), status: r.status, created_at: r.created_at, updated_at: r.updated_at, adaResep: !!r.r, adaBukti: !!r.bk })) });
  }
  mm = p.match(/^\/api\/admin\/orders\/([A-Z0-9-]{6,20})\/proses$/);
  if (mm && m === 'POST') {
    const b = await readBody(req, 4e3);
    try { return send(res, 200, { success: true, ...prosesServer(mm[1], { salesman: b.salesman, ket: b.ket, oleh: auth.u }) }); }
    catch (e) { return send(res, e.kode || 400, { success: false, message: e.message, status: e.status }); }
  }
  mm = p.match(/^\/api\/admin\/orders\/([A-Z0-9-]{6,20})$/);
  if (mm && m === 'GET') {
    const row = db.prepare('SELECT * FROM orders WHERE kode=?').get(mm[1]);
    if (!row) return fail(res, 404, 'Pesanan tidak ditemukan');
    return send(res, 200, { success: true, data: { ...publicOrder(row), resepImg: row.resep, buktiImg: row.bukti } });
  }
  if (mm && m === 'PATCH') {
    const b = await readBody(req, 2e4);
    const row = db.prepare('SELECT * FROM orders WHERE kode=?').get(mm[1]);
    if (!row) return fail(res, 404, 'Pesanan tidak ditemukan');
    if (!(STATUS_NEXT[row.status] || []).includes(b.status)) return send(res, 409, { success: false, message: `Status pesanan sudah "${row.status}", muat ulang daftar`, status: row.status });
    const o = JSON.parse(row.data);
    o.riwayat.push({ t: now(), status: b.status, ket: str(b.ket, 300), oleh: auth.u });
    if (b.saleNo) o.saleNo = str(b.saleNo, 40);
    if (b.status === 'dibatalkan') o.alasan = str(b.ket, 300);
    db.prepare('UPDATE orders SET status=?, data=?, updated_at=? WHERE kode=?').run(b.status, JSON.stringify(o), now(), row.kode);
    return send(res, 200, { success: true });
  }
  return fail(res, 404, 'Endpoint tidak ditemukan');
}

/* ---------- File statis ---------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.json': 'application/json' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/toko' || rel === '/toko/') rel = '/toko.html';
  if (rel === '/sales' || rel === '/sales/') rel = '/sales.html';
  if (rel === '/' || rel === '/admin' || rel === '/admin/' || rel === '/index.html') rel = '/apotek-dian-farma.html';
  const file = path.resolve(FRONT, '.' + rel);
  if (!file.startsWith(FRONT + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Halaman tidak ditemukan'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC_HEADERS });
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    try { await api(req, res, url); }
    catch (e) { if (!res.headersSent) fail(res, e.code === 413 || e.code === 400 ? e.code : 500, e.code ? e.message : 'Terjadi kesalahan server'); if (!e.code) console.error(e); }
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
  serveStatic(req, res, url);
});
server.listen(PORT, () => {
  const u = db.prepare('SELECT must_change FROM users WHERE username=?').get('admin');
  console.log('\n==============================================');
  console.log('  Server Apotek Dian Farma berjalan');
  console.log(`  Admin       : http://localhost:${PORT}/`);
  console.log(`  Toko online : http://localhost:${PORT}/toko`);
  if (u && u.must_change) console.log('  Login awal  : admin / admin123  (segera ganti password!)');
  console.log('==============================================\n');
});
