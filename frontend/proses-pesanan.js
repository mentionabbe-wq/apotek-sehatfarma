/* =====================================================================
   Proses pesanan toko online menjadi penjualan.
   Dipakai bersama oleh server (proses dari Kantor AI / otomatis) dan aplikasi admin
   (proses manual & sinkron ulang), sehingga hasilnya selalu identik:
   potong stok + kartu stok, penjualan, bonus off faktur, komisi, kas/piutang, jurnal.
   ===================================================================== */
(function (root) {
  'use strict';
  // nomor penjualan dari kode pesanan (DF261129-ABCDE -> OL-261129-ABCDE): unik tanpa nomor urut bersama
  function nomorPesanan(kode) { return 'OL-' + String(kode).replace(/^DF/, ''); }
  function sumBy(a, f) { return a.reduce(function (s, x) { return s + f(x); }, 0); }
  function normTelp(s) { var d = String(s || '').replace(/\D/g, ''); if (d.indexOf('62') === 0) d = '0' + d.slice(2); return d; }
  function addDays(tgl, n) { var d = new Date(tgl + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

  /**
   * D   : data aplikasi (diubah langsung)
   * o   : data pesanan ({kode, nama, telp, alamat, bayar, bayarLabel, items, subtotal, diskon, diskonPct, kategori, ongkir, ppn})
   * opt : { tgl:'YYYY-MM-DD' (wajib), waktu: ISO, salesman: nama, oleh: user, paksa: abaikan cek stok (sinkron ulang) }
   */
  function prosesPesanan(D, o, opt) {
    opt = opt || {};
    if (!opt.tgl) throw new Error('Tanggal proses wajib diisi');
    ['obat', 'sales', 'pelanggan', 'mutasi', 'jurnal', 'kas', 'piutang', 'bonus', 'komisi', 'salesman', 'audit'].forEach(function (k) { if (!Array.isArray(D[k])) D[k] = []; });
    var ada = D.sales.find(function (s) { return s.online === o.kode; });
    if (ada) return { no: ada.no, pelanggan: ada.pelanggan, sudah: true };
    var tgl = opt.tgl, no = opt.no || nomorPesanan(o.kode);
    var obatBy = function (id) { return D.obat.find(function (x) { return String(x.id) === String(id); }); };
    o.items.forEach(function (i) {
      var ob = obatBy(i.id);
      if (!ob) throw new Error(i.nama + ' sudah tidak ada di data obat');
      if (!opt.paksa && (ob.stok || 0) < i.qty * i.isi) throw new Error('Stok ' + i.nama + ' tidak cukup');
    });
    var sl = opt.salesman ? D.salesman.find(function (x) { return x.nama === opt.salesman; }) || null : null;
    var p = D.pelanggan.find(function (x) { return x.nama !== 'Pelanggan Umum' && normTelp(x.telp) === normTelp(o.telp); });
    if (!p) { p = { id: Date.parse(opt.waktu || '') || Date.now(), nama: o.nama, kategori: 'Umum', diskonOff: 0, telp: o.telp, alamat: o.alamat || '-', npwp: '' }; D.pelanggan.push(p); }
    var r = +o.ppn || 0, net = o.subtotal - o.diskon, pj = r ? Math.round(net * r / (100 + r)) : 0, tot = net + o.ongkir, cod = o.bayar === 'cod', dpp = net - pj;
    var off = p.diskonOff ? Math.round(dpp * p.diskonOff / 100) : 0, kom = sl ? Math.round(dpp * sl.komisi / 100) : 0;
    var items = o.items.map(function (i) { return { id: i.id, nama: i.nama, qty: i.qty, isi: i.isi, unit: i.unit, harga: i.harga }; });
    var hpp = sumBy(items, function (i) { var ob = obatBy(i.id); return i.qty * i.isi * ((ob && ob.beli) || 0); });
    items.forEach(function (i) {
      var n = i.qty * i.isi, ob = obatBy(i.id); ob.stok = (ob.stok || 0) - n;
      D.mutasi.unshift({ tgl: tgl, id: i.id, jenis: 'Penjualan Online', ref: no, masuk: 0, keluar: n, saldo: ob.stok });
    });
    D.sales.push({ no: no, tgl: tgl, pelanggan: p.nama, items: items, subtotal: o.subtotal, diskon: o.diskon, kategori: o.kategori || 'Umum', diskonPct: o.diskonPct || 0,
      pajak: pj, ppnMode: r ? 'include' : 'none', ppnRate: r, total: net, hpp: hpp, metode: o.bayarLabel + ' (online)', bayar: tot, trx: 1, online: o.kode,
      ongkir: o.ongkir, salesman: sl ? sl.nama : '', komisi: kom, diskonOff: off });
    if (off) D.bonus.push({ tgl: tgl, pelanggan: p.nama, ref: no, jenis: 'Bonus off faktur (online ' + o.kode + ')', dasar: dpp, persen: p.diskonOff, jumlah: off });
    if (kom) D.komisi.push({ tgl: tgl, salesman: sl.nama, ref: no, jenis: 'Komisi penjualan online', dasar: dpp, jumlah: kom });
    if (cod) D.piutang.push({ pihak: p.nama, ref: o.kode, jumlah: tot, jt: addDays(tgl, 3), status: 'Belum Lunas' });
    else D.kas.push({ tgl: tgl, uraian: 'Penjualan online ' + o.kode, jenis: 'Pemasukan', akun: 'Bank BCA', jumlah: tot });
    [cod ? ['113', 'Piutang Usaha', tot, 0] : ['112', 'Bank BCA', tot, 0], ['412', 'Pendapatan Penjualan', 0, net - pj], ['213', 'PPN Keluaran', 0, pj], ['413', 'Pendapatan Ongkir', 0, o.ongkir],
      ['511', 'HPP', hpp, 0], ['121', 'Persediaan', 0, hpp], ['613', 'Beban Diskon Off Faktur', off, 0], ['214', 'Utang Bonus Pelanggan', 0, off],
      ['612', 'Beban Komisi Salesman', kom, 0], ['215', 'Utang Komisi Salesman', 0, kom]]
      .filter(function (l) { return l[2] || l[3]; })
      .forEach(function (l) { D.jurnal.unshift({ tgl: tgl, kode: l[0], akun: l[1], uraian: 'Penjualan online ' + o.kode, debit: l[2], kredit: l[3] }); });
    D.audit.unshift({ t: opt.waktu || new Date().toISOString(), u: opt.oleh || 'admin', a: 'Proses pesanan online ' + o.kode + ' → ' + no });
    D.audit = D.audit.slice(0, 200);
    return { no: no, pelanggan: p.nama };
  }

  var api = { prosesPesanan: prosesPesanan, nomorPesanan: nomorPesanan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ProsesPesanan = api;
})(typeof self !== 'undefined' ? self : this);
