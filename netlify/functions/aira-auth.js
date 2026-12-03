/*
  aira-auth — backend AIRA (password, PIN admin, Master PLU global, Tracker EXP).
  Memakai Supabase. Environment variables yang dibutuhkan di Netlify:
    SUPABASE_URL
    SUPABASE_SERVICE_ROLE_KEY
  Opsional:
    DEFAULT_PLU_PIN   (PIN Tambah PLU awal, default 123456 — segera ganti lewat menu)
*/
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const DEFAULT_PASSWORDS = ["AIRA - 123456", "AIRA - 151530"];
const DEFAULT_ADMIN_PIN = "151530";
const DEFAULT_PLU_PIN = String(process.env.DEFAULT_PLU_PIN || "123456");
const PAGE = 1000;
const CHUNK = 1000;

const HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status, body) => ({ statusCode: status, headers: HEADERS, body: JSON.stringify(body) });

/* ---------- rahasia (password / PIN) disimpan sebagai hash ---------- */
function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(secret), salt, 32).toString("hex");
  return `${salt}:${hash}`;
}
function matchHash(stored, input) {
  try {
    const [salt, hash] = String(stored).split(":");
    const test = crypto.scryptSync(String(input), salt, 32);
    const ref = Buffer.from(hash, "hex");
    return ref.length === test.length && crypto.timingSafeEqual(ref, test);
  } catch (e) {
    return false;
  }
}
function matchPlain(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/* ---------- akses database ---------- */
function db() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Konfigurasi SUPABASE belum lengkap di Netlify");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}
async function getConfig(sb, key) {
  const { data, error } = await sb.from("aira_config").select("value").eq("key", key).maybeSingle();
  if (error) throw new Error("Gagal membaca konfigurasi: " + error.message);
  return data ? data.value : null;
}
async function setConfig(sb, key, value) {
  const { error } = await sb
    .from("aira_config")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw new Error("Gagal menyimpan konfigurasi: " + error.message);
}

async function checkPassword(sb, password) {
  const p = String(password || "").trim();
  if (!p) return false;
  const stored = await getConfig(sb, "passwords");
  if (Array.isArray(stored) && stored.length) return stored.some((h) => matchHash(h, p));
  return DEFAULT_PASSWORDS.some((d) => matchPlain(d, p));
}
async function checkAdmin(sb, pin) {
  const p = String(pin || "").trim();
  if (!p) return false;
  const stored = await getConfig(sb, "admin_pin");
  if (typeof stored === "string" && stored) return matchHash(stored, p);
  return matchPlain(DEFAULT_ADMIN_PIN, p);
}
async function checkPluPin(sb, pin) {
  const p = String(pin || "").trim();
  if (!p) return false;
  const stored = await getConfig(sb, "plu_pin");
  if (typeof stored === "string" && stored) return matchHash(stored, p);
  return matchPlain(DEFAULT_PLU_PIN, p);
}

/* ---------- Master PLU ---------- */
async function readAllMaster(sb) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb
      .from("master_plu")
      .select("plu,nama_barang,barcode")
      .order("plu", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error("Gagal membaca Master PLU: " + error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}
function cleanMaster(master, barcodes) {
  const out = new Map();
  const m = master && typeof master === "object" ? master : {};
  const b = barcodes && typeof barcodes === "object" ? barcodes : {};
  for (const [k, v] of Object.entries(m)) {
    const plu = String(k).trim();
    const nama = String(v == null ? "" : v).trim();
    if (!plu || !nama) continue;
    const bc = b[k] != null && String(b[k]).trim() ? String(b[k]).trim() : null;
    out.set(plu, { plu, nama_barang: nama, barcode: bc });
  }
  return out;
}
async function inChunks(items, size, fn) {
  const jobs = [];
  for (let i = 0; i < items.length; i += size) jobs.push(items.slice(i, i + size));
  for (let i = 0; i < jobs.length; i += 4) {
    await Promise.all(jobs.slice(i, i + 4).map(fn));
  }
}
async function upsertRows(sb, rows) {
  const now = new Date().toISOString();
  await inChunks(
    rows.map((r) => ({ ...r, updated_at: now })),
    CHUNK,
    async (chunk) => {
      const { error } = await sb.from("master_plu").upsert(chunk, { onConflict: "plu" });
      if (error) throw new Error("Gagal menyimpan Master PLU: " + error.message);
    }
  );
}
async function deleteRows(sb, plus) {
  await inChunks(plus, 200, async (chunk) => {
    const { error } = await sb.from("master_plu").delete().in("plu", chunk);
    if (error) throw new Error("Gagal menghapus PLU: " + error.message);
  });
}

/* ---------- handler ---------- */

/* ---------- Karyawan & pemakaian ---------- */
function cleanKaryawan(nik, nama) {
  const n = String(nik == null ? "" : nik).trim().replace(/\.0+$/, "");
  const nm = String(nama == null ? "" : nama).trim().replace(/\s+/g, " ").toUpperCase();
  if (!/^\d{4,12}$/.test(n) || !nm || nm.length > 60) return null;
  return { nik: n, nama: nm };
}
const potong = (v, n) => String(v == null ? "" : v).slice(0, n);
async function bersihkanChecklist(sb) {
  try {
    const kini = new Date();
    const batas = new Date(Date.UTC(kini.getUTCFullYear(), kini.getUTCMonth() - BULAN_SIMPAN, 1)).toISOString().slice(0, 10);
    const { data } = await sb.from("aira_checklist").select("kode_toko,tanggal,status").lt("tanggal", batas).limit(300);
    const lama = data || [];
    if (!lama.length) return;
    const foto = lama.flatMap((r) => (Array.isArray(r.status) ? r.status : []).flatMap((it) => (Array.isArray(it.foto) ? it.foto : [])));
    if (foto.length) { try { await sb.storage.from("aira-files").remove(foto); } catch (e) {} }
    for (const r of lama) await sb.from("aira_checklist").delete().eq("kode_toko", r.kode_toko).eq("tanggal", r.tanggal);
  } catch (e) { /* pembersihan tidak boleh menggagalkan permintaan */ }
}
const DEFAULT_CHECKLIST = [{"id": "d1", "txt": "Lantai disapu dan dipel"}, {"id": "d2", "txt": "Rak dan display dibersihkan dari debu"}, {"id": "d3", "txt": "Kaca pintu dan etalase dibersihkan"}, {"id": "d4", "txt": "Meja kasir dirapikan dan dibersihkan"}, {"id": "d5", "txt": "Tempat sampah dikosongkan"}, {"id": "d6", "txt": "Toilet / gudang dibersihkan"}, {"id": "d7", "txt": "Kulkas dan freezer dilap bagian luar"}, {"id": "d8", "txt": "Area depan toko / parkir disapu"}];

/* Tracker EXP: barang dihapus otomatis 30 hari setelah tanggal EXP-nya lewat.
   Barang yang belum EXP tidak pernah dihapus. Barang tanpa tanggal EXP valid juga tidak dihapus. */
const TRACKER_HARI_SETELAH_EXP = 30;
function trackerItemLama(it, kini) {
  try {
    const m = String((it && it.expDate) || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return false;
    const hariIni = Date.UTC(kini.getUTCFullYear(), kini.getUTCMonth(), kini.getUTCDate());
    return Date.UTC(+m[1], +m[2] - 1, +m[3]) < hariIni - TRACKER_HARI_SETELAH_EXP * 86400000;
  } catch (e) { return false; }
}

/* Hapus otomatis (tanpa jadwal berbayar): dijalankan saat ada file dikirim atau dashboard dibuka. */
const SIMPAN_FILE_HARI = 30;
const BULAN_SIMPAN = 3; // bulan berjalan + 3 bulan sebelumnya; bulan paling awal dihapus saat bulan baru berjalan
async function bersihkanPemakaian(sb) {
  try {
    const batasFile = new Date(Date.now() - SIMPAN_FILE_HARI * 86400000).toISOString();
    const { data } = await sb.from("aira_usage").select("id,file_path").not("file_path", "is", null).lt("waktu", batasFile).limit(200);
    const lama = (data || []).filter((r) => r.file_path);
    if (lama.length) {
      await sb.storage.from("aira-files").remove(lama.map((r) => r.file_path));
      await sb.from("aira_usage").update({ file_path: null }).in("id", lama.map((r) => r.id));
    }
    const kini = new Date();
    const batasLog = new Date(Date.UTC(kini.getUTCFullYear(), kini.getUTCMonth() - BULAN_SIMPAN, 1)).toISOString();
    await sb.from("aira_usage").delete().lt("waktu", batasLog);
  } catch (e) { /* pembersihan tidak boleh menggagalkan permintaan */ }
}

const TOKEN_ACTIONS = new Set(["global-master-get", "toko-get", "promo-get", "store-get", "tracker-upsert", "karyawan-get", "usage-log", "usage-file-send", "so-get", "so-save", "so-reset", "checklist-template-get", "checklist-get", "intranet-get", "checklist-save", "checklist-photo-send", "checklist-photo-url", "topup-label-get"]);
const SENSITIF = new Set(["verify", "verify-admin", "verify-plu-admin", "change", "change-admin", "change-plu-admin", "global-master-save", "global-master-add", "toko-add", "promo-save", "intranet-save", "karyawan-add", "karyawan-save", "usage-list", "usage-file-url", "checklist-template-save", "topup-label-save"]);
const GAGAL = new Set(["PIN_SALAH", "ADMIN_PIN_SALAH", "PIN_PLU_SALAH"]);
const BATAS_GAGAL = 10;
const JENDELA_MS = 15 * 60 * 1000;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

function kunciToken() {
  return crypto.createHash("sha256").update("aira-token|" + String(process.env.SUPABASE_SERVICE_ROLE_KEY || "")).digest();
}
async function versiPassword(sb) {
  const st = await getConfig(sb, "passwords");
  return crypto.createHash("sha256").update(JSON.stringify(st || "bawaan")).digest("hex").slice(0, 12);
}
function buatToken(pv) {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + TOKEN_TTL_MS, pv })).toString("base64url");
  const sig = crypto.createHmac("sha256", kunciToken()).update(payload).digest("base64url");
  return payload + "." + sig;
}
/* Mengembalikan "" bila token sah, atau kode alasan penolakan (untuk diagnosa). */
async function tokenAlasan(sb, token) {
  try {
    if (!token) return "token-kosong";
    const [payload, sig] = String(token).split(".");
    if (!payload || !sig) return "format-salah";
    const ref = crypto.createHmac("sha256", kunciToken()).update(payload).digest();
    const got = Buffer.from(sig, "base64url");
    if (got.length !== ref.length || !crypto.timingSafeEqual(got, ref)) return "tanda-tangan-beda";
    const { exp, pv } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!exp || Date.now() > exp) return "kedaluwarsa";
    if (pv !== (await versiPassword(sb))) return "password-berubah"; /* ganti password = semua token lama batal */
    return "";
  } catch (e) {
    return "error-" + String((e && e.message) || e).slice(0, 40);
  }
}
async function tokenValid(sb, token) {
  return (await tokenAlasan(sb, token)) === "";
}
function ipDari(event) {
  const h = event.headers || {};
  return String(h["x-nf-client-connection-ip"] || (h["x-forwarded-for"] || "").split(",")[0] || h["client-ip"] || "tidak-diketahui").trim();
}

async function core(event) {
  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: HEADERS, body: "" };
  if (event.httpMethod !== "POST") return reply(405, { ok: false, error: "Method not allowed" });

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch (e) {
    return reply(400, { ok: false, error: "Format JSON tidak valid" });
  }
  const action = String(body.action || "");

  try {
    const sb = db();

    if (TOKEN_ACTIONS.has(action)) {
      const alasan = await tokenAlasan(sb, body.token);
      if (alasan) return reply(200, { ok: false, error: "TOKEN_TIDAK_VALID", alasan });
    }

    /* --- password login --- */
    if (action === "verify") {
      const benar = await checkPassword(sb, body.password);
      return reply(200, benar ? { ok: true, token: buatToken(await versiPassword(sb)) } : { ok: false });
    }

    /* --- verifikasi PIN --- */
    if (action === "verify-admin") {
      return reply(200, { ok: await checkAdmin(sb, body.adminPin) });
    }
    if (action === "verify-plu-admin") {
      return reply(200, { ok: await checkPluPin(sb, body.pluAdminPin) });
    }

    /* --- ubah password / PIN (hanya Admin Penuh) --- */
    if (action === "change") {
      if (!(await checkAdmin(sb, body.adminPin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      const p1 = String(body.password1 || "").trim();
      const p2 = String(body.password2 || "").trim();
      if (p1.length < 6 || p2.length < 6 || p1 === p2) return reply(200, { ok: false, error: "PASSWORD_TIDAK_VALID" });
      await setConfig(sb, "passwords", [hashSecret(p1), hashSecret(p2)]);
      return reply(200, { ok: true });
    }
    if (action === "change-admin") {
      if (!(await checkAdmin(sb, body.oldPin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      const n = String(body.newPin || "").trim();
      if (n.length < 6) return reply(200, { ok: false, error: "PIN_TIDAK_VALID" });
      await setConfig(sb, "admin_pin", hashSecret(n));
      return reply(200, { ok: true });
    }
    if (action === "change-plu-admin") {
      if (!(await checkAdmin(sb, body.adminPin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      const n = String(body.newPin || "").trim();
      if (n.length < 6) return reply(200, { ok: false, error: "PIN_TIDAK_VALID" });
      await setConfig(sb, "plu_pin", hashSecret(n));
      return reply(200, { ok: true });
    }

    /* --- Master PLU global --- */
    if (action === "global-master-get") {
      const rows = await readAllMaster(sb);
      const master = {};
      const barcodes = {};
      for (const r of rows) {
        master[r.plu] = r.nama_barang;
        if (r.barcode) barcodes[r.plu] = r.barcode;
      }
      const initialized = (await getConfig(sb, "master_initialized")) === true;
      return reply(200, { ok: true, master, barcodes, masterInitialized: initialized, total: rows.length });
    }

    if (action === "global-master-save") {
      if (!(await checkAdmin(sb, body.masterAdminPin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      const wanted = cleanMaster(body.master, body.barcodes);
      if (wanted.size > 100000) return reply(200, { ok: false, error: "DATA_TERLALU_BANYAK" });
      const existing = new Map((await readAllMaster(sb)).map((r) => [r.plu, r]));
      const toUpsert = [];
      for (const row of wanted.values()) {
        const old = existing.get(row.plu);
        if (!old || old.nama_barang !== row.nama_barang || (old.barcode || null) !== row.barcode) toUpsert.push(row);
      }
      const toDelete = [...existing.keys()].filter((p) => !wanted.has(p));
      await upsertRows(sb, toUpsert);
      await deleteRows(sb, toDelete);
      await setConfig(sb, "master_initialized", true);
      return reply(200, { ok: true, saved: toUpsert.length, deleted: toDelete.length, total: wanted.size });
    }

    if (action === "global-master-add") {
      const pin = body.pluAdminPin;
      const allowed = (await checkPluPin(sb, pin)) || (await checkAdmin(sb, pin));
      if (!allowed) return reply(200, { ok: false, error: "PIN_PLU_SALAH" });
      const wanted = cleanMaster(body.master, body.barcodes);
      if (wanted.size > 5000) return reply(200, { ok: false, error: "DATA_TERLALU_BANYAK" });
      const existing = new Set((await readAllMaster(sb)).map((r) => r.plu));
      const fresh = [...wanted.values()].filter((r) => !existing.has(r.plu)); // hanya PLU baru
      await upsertRows(sb, fresh);
      return reply(200, { ok: true, added: fresh.length, skipped: wanted.size - fresh.length });
    }

    /* --- Daftar Toko (tambahan dari admin; daftar dasar ada di toko-bawaan.json) --- */
    if (action === "toko-get") {
      const toko = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from("aira_toko").select("kode,nama").order("kode", { ascending: true }).range(from, from + PAGE - 1);
        if (error) throw new Error("Gagal membaca daftar toko: " + error.message);
        toko.push(...(data || []));
        if (!data || data.length < PAGE) break;
      }
      return reply(200, { ok: true, toko, total: toko.length });
    }
    if (action === "toko-add") {
      const isAdmin = await checkAdmin(sb, body.pin);
      const isPlu = isAdmin ? false : await checkPluPin(sb, body.pin);
      if (!isAdmin && !isPlu) return reply(200, { ok: false, error: "PIN_SALAH" });
      const kode = String(body.kode || "").trim().toUpperCase().replace(/\s+/g, "");
      const nama = String(body.nama || "").trim().toUpperCase();
      if (!/^[A-Z0-9]{2,12}$/.test(kode) || !nama || nama.length > 80) return reply(200, { ok: false, error: "DATA_TOKO_TIDAK_VALID" });
      const { data: ada, error: e1 } = await sb.from("aira_toko").select("nama").eq("kode", kode).maybeSingle();
      if (e1) throw new Error("Gagal memeriksa toko: " + e1.message);
      if (ada && !isAdmin) return reply(200, { ok: false, error: "TOKO_SUDAH_ADA" });
      const { error } = await sb.from("aira_toko").upsert({ kode, nama, updated_at: new Date().toISOString() }, { onConflict: "kode" });
      if (error) throw new Error("Gagal menyimpan toko: " + error.message);
      return reply(200, { ok: true, kode, nama, updated: !!ada });
    }

    /* --- Daftar tautan INTRANET — bisa diubah Admin Penuh tanpa GitHub --- */
    if (action === "intranet-get") {
      const v = await getConfig(sb, "intranet_links");
      return reply(200, { ok: true, items: Array.isArray(v) ? v : null });
    }
    if (action === "intranet-save") {
      if (!(await checkAdmin(sb, body.pin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      if (!Array.isArray(body.items) || body.items.length > 60) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const items = [];
      for (const it of body.items) {
        const nama = String((it && it.nama) || "").trim().slice(0, 60);
        const url = String((it && it.url) || "").trim().slice(0, 500);
        if (!nama || !url) continue;
        items.push({ nama, url, ikon: String((it && it.ikon) || "🔗").trim().slice(0, 8) });
      }
      await setConfig(sb, "intranet_links", items);
      return reply(200, { ok: true, items });
    }

    /* --- Daftar Promo (PWP, SUEGER, SEGA, PSM, CEBAN) — diperbarui admin tiap minggu / 2 minggu --- */
    if (action === "promo-get") {
      const { data, error } = await sb.from("aira_promo").select("kategori,periode,items,updated_at");
      if (error) throw new Error("Gagal membaca daftar promo: " + error.message);
      const promo = {};
      (data || []).forEach((r) => { promo[r.kategori] = { periode: r.periode || "", items: Array.isArray(r.items) ? r.items : [], updated_at: r.updated_at }; });
      return reply(200, { ok: true, promo });
    }
    if (action === "promo-save") {
      const allowed = (await checkPluPin(sb, body.pin)) || (await checkAdmin(sb, body.pin));
      if (!allowed) return reply(200, { ok: false, error: "PIN_SALAH" });
      const kategori = String(body.kategori || "").trim().toUpperCase();
      if (!["PWP", "SUEGER", "SEGA", "PSM", "CEBAN"].includes(kategori)) return reply(200, { ok: false, error: "KATEGORI_TIDAK_VALID" });
      const periode = String(body.periode || "").trim().slice(0, 60);
      if (!Array.isArray(body.items) || body.items.length > 3000) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const seen = new Set();
      const items = [];
      for (const it of body.items) {
        const plu = String((it && it.plu) || "").trim();
        if (!/^\d{3,7}$/.test(plu) || seen.has(plu)) continue;
        seen.add(plu);
        const out = { plu, nama: String((it && it.nama) || "").trim().toUpperCase().slice(0, 80) };
        /* Aturan per barang yang boleh diubah admin: masa berlaku, per-N pcs, mekanisme, jenis, harga. */
        const t = it || {};
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(t.dari || ""))) out.dari = String(t.dari);
        if (/^\d{4}-\d{2}-\d{2}$/.test(String(t.sampai || ""))) out.sampai = String(t.sampai);
        const per = parseInt(t.per, 10);
        if (per > 1 && per <= 99) out.per = per;
        if (t.mek) out.mek = String(t.mek).trim().slice(0, 160);
        if (["gratis", "hadiah", "potharga"].includes(t.jenis)) out.jenis = t.jenis;
        for (const kk of ["coret", "konsumen"]) { const n = Number(t[kk]); if (Number.isFinite(n) && n >= 0 && n < 1e9) out[kk] = Math.round(n); }
        if (t.v === 2) out.v = 2;
        items.push(out);
      }
      const { error } = await sb.from("aira_promo").upsert({ kategori, periode, items, updated_at: new Date().toISOString() }, { onConflict: "kategori" });
      if (error) throw new Error("Gagal menyimpan daftar promo: " + error.message);
      return reply(200, { ok: true, kategori, periode, total: items.length });
    }

    /* --- Label Jenis Top Up (mis. VIRGO, GOPAY), berdasarkan kode pk_topup --- */
    if (action === "topup-label-get") {
      const v = await getConfig(sb, "topup_labels");
      return reply(200, { ok: true, labels: v && typeof v === "object" ? v : {} });
    }
    if (action === "topup-label-save") {
      const isAdmin = await checkAdmin(sb, body.pin);
      const isPlu = isAdmin ? false : await checkPluPin(sb, body.pin);
      if (!isAdmin && !isPlu) return reply(200, { ok: false, error: "PIN_SALAH" });
      const kode = potong(body.kode, 20).trim();
      const nama = potong(body.nama, 30).trim().toUpperCase();
      if (!kode || !nama) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const labels = (await getConfig(sb, "topup_labels")) || {};
      labels[kode] = nama;
      await setConfig(sb, "topup_labels", labels);
      return reply(200, { ok: true, labels });
    }

    /* --- Daftar Karyawan (NIK + nama) --- */
    if (action === "karyawan-get") {
      const out = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await sb.from("aira_karyawan").select("nik,nama").order("nik", { ascending: true }).range(from, from + PAGE - 1);
        if (error) throw new Error("Gagal membaca daftar karyawan: " + error.message);
        out.push(...(data || []));
        if (!data || data.length < PAGE) break;
      }
      return reply(200, { ok: true, karyawan: out, total: out.length });
    }
    if (action === "karyawan-add") {
      const isAdmin = await checkAdmin(sb, body.pin);
      const isPlu = isAdmin ? false : await checkPluPin(sb, body.pin);
      if (!isAdmin && !isPlu) return reply(200, { ok: false, error: "PIN_SALAH" });
      const k = cleanKaryawan(body.nik, body.nama);
      if (!k) return reply(200, { ok: false, error: "DATA_KARYAWAN_TIDAK_VALID" });
      const { data: ada, error: e1 } = await sb.from("aira_karyawan").select("nama").eq("nik", k.nik).maybeSingle();
      if (e1) throw new Error("Gagal memeriksa karyawan: " + e1.message);
      if (ada && !isAdmin) return reply(200, { ok: false, error: "NIK_SUDAH_ADA" });
      const { error } = await sb.from("aira_karyawan").upsert({ nik: k.nik, nama: k.nama, updated_at: new Date().toISOString() }, { onConflict: "nik" });
      if (error) throw new Error("Gagal menyimpan karyawan: " + error.message);
      return reply(200, { ok: true, nik: k.nik, nama: k.nama, updated: !!ada });
    }
    if (action === "karyawan-save") {
      if (!(await checkAdmin(sb, body.pin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      if (!Array.isArray(body.karyawan) || body.karyawan.length > 5000) return reply(200, { ok: false, error: "DATA_TERLALU_BANYAK" });
      const bersih = new Map();
      for (const it of body.karyawan) { const k = cleanKaryawan(it && it.nik, it && it.nama); if (k) bersih.set(k.nik, k); }
      const now = new Date().toISOString();
      const rows = Array.from(bersih.values()).map((k) => ({ ...k, updated_at: now }));
      for (let i = 0; i < rows.length; i += CHUNK) {
        const { error } = await sb.from("aira_karyawan").upsert(rows.slice(i, i + CHUNK), { onConflict: "nik" });
        if (error) throw new Error("Gagal menyimpan karyawan: " + error.message);
      }
      return reply(200, { ok: true, saved: rows.length, dilewati: body.karyawan.length - rows.length });
    }

    /* --- Pemakaian (dashboard Admin Penuh) --- */
    if (action === "usage-log") {
      const jenis = potong(body.jenis, 20);
      if (!["buka", "upload"].includes(jenis)) return reply(200, { ok: false, error: "JENIS_TIDAK_VALID" });
      const { error } = await sb.from("aira_usage").insert({
        jenis,
        kode_toko: potong(body.kodeToko, 12).toUpperCase(),
        nama_toko: potong(body.namaToko, 80),
        tanggal_data: potong(body.tanggalData, 12),
        nama_file: potong(body.namaFile, 120),
        ukuran: Number(body.ukuran) || null,
        perangkat: potong(body.perangkat, 140),
      });
      if (error) throw new Error("Gagal mencatat pemakaian: " + error.message);
      return reply(200, { ok: true });
    }
    if (action === "usage-file-send") {
      const buf = Buffer.from(String(body.dataB64 || ""), "base64");
      if (!buf.length || buf.length > 5 * 1024 * 1024) return reply(200, { ok: false, error: "UKURAN_FILE_TIDAK_VALID" });
      const aman = potong(body.namaFile, 100).replace(/[^A-Za-z0-9._-]/g, "_") || "database";
      const path = new Date().toISOString().slice(0, 10) + "/" + crypto.randomBytes(6).toString("hex") + "-" + aman;
      const { error: eu } = await sb.storage.from("aira-files").upload(path, buf, { contentType: "application/octet-stream", upsert: false });
      if (eu) throw new Error("Gagal menyimpan file: " + eu.message);
      const { error } = await sb.from("aira_usage").insert({
        jenis: "kirim-file",
        kode_toko: potong(body.kodeToko, 12).toUpperCase(),
        tanggal_data: potong(body.tanggalData, 12),
        nama_file: potong(body.namaFile, 120),
        ukuran: buf.length,
        perangkat: potong(body.perangkat, 140),
        file_path: path,
      });
      if (error) throw new Error("Gagal mencatat file: " + error.message);
      await bersihkanPemakaian(sb);
      return reply(200, { ok: true });
    }
    if (action === "usage-list") {
      if (!(await checkAdmin(sb, body.pin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      await bersihkanPemakaian(sb);
      const { data, error } = await sb.from("aira_usage").select("id,waktu,jenis,kode_toko,nama_toko,tanggal_data,nama_file,ukuran,perangkat,file_path").order("waktu", { ascending: false }).range(0, 1499);
      if (error) throw new Error("Gagal membaca pemakaian: " + error.message);
      const per = new Map();
      for (const r of data || []) {
        const k = r.kode_toko || "-";
        const t = per.get(k) || { kode: k, nama: "", buka: 0, upload: 0, kirim: 0, terakhir: r.waktu, perangkat: r.perangkat || "" };
        if (r.jenis === "buka") t.buka++; else if (r.jenis === "upload") t.upload++; else if (r.jenis === "kirim-file") t.kirim++;
        if (!t.nama && r.nama_toko) t.nama = r.nama_toko;
        if (!t.perangkat && r.perangkat) t.perangkat = r.perangkat;
        per.set(k, t);
      }
      return reply(200, { ok: true, ringkas: Array.from(per.values()), terbaru: (data || []).slice(0, 100) });
    }
    if (action === "usage-file-url") {
      if (!(await checkAdmin(sb, body.pin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      const path = String(body.path || "");
      const { data: ada, error: e1 } = await sb.from("aira_usage").select("file_path,nama_file").eq("file_path", path).maybeSingle();
      if (e1 || !ada) return reply(200, { ok: false, error: "FILE_TIDAK_DITEMUKAN" });
      const { data, error } = await sb.storage.from("aira-files").createSignedUrl(path, 120, { download: ada.nama_file || true });
      if (error || !data) return reply(200, { ok: false, error: "FILE_TIDAK_DITEMUKAN" });
      return reply(200, { ok: true, url: data.signedUrl });
    }

    /* --- SO RAWAN (SO Tebus & SO Pejabat), tersimpan per toko sampai di-reset --- */
    if (action === "so-get") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      if (!kode) return reply(200, { ok: false, error: "KODE_TOKO_KOSONG" });
      const { data, error } = await sb.from("aira_so").select("jenis,judul,tanggal,items,format,updated_at").eq("kode_toko", kode);
      if (error) throw new Error("Gagal membaca SO: " + error.message);
      const so = { tebus: null, pejabat: null, custom: null };
      for (const r of data || []) {
        if (Object.prototype.hasOwnProperty.call(so, r.jenis)) so[r.jenis] = { judul: r.judul || "", tanggal: r.tanggal || "", items: Array.isArray(r.items) ? r.items : [], format: r.format || null, updated_at: r.updated_at };
      }
      return reply(200, { ok: true, so });
    }
    if (action === "so-save") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      const jenis = String(body.jenis || "");
      if (!kode || !["tebus", "pejabat", "custom"].includes(jenis)) return reply(200, { ok: false, error: "DATA_SO_TIDAK_VALID" });
      if (!Array.isArray(body.items) || body.items.length > 400) return reply(200, { ok: false, error: "ITEMS_TIDAK_VALID" });
      const items = [];
      for (const it of body.items) {
        if (it && it.s) { items.push({ s: 1 }); continue; }
        const p = potong(it && it.p, 12).trim();
        const n = potong(it && it.n, 120).trim();
        if (/^[A-Za-z0-9]{1,12}$/.test(p) && n) items.push({ p, n });
      }
      const updatedAt = new Date().toISOString();
      const { error } = await sb.from("aira_so").upsert({ kode_toko: kode, jenis, judul: potong(body.judul, 80), tanggal: potong(body.tanggal, 40), items, format: body.format == null ? null : potong(body.format, 1500), updated_at: updatedAt }, { onConflict: "kode_toko,jenis" });
      if (error) throw new Error("Gagal menyimpan SO: " + error.message);
      return reply(200, { ok: true, updatedAt });
    }
    if (action === "so-reset") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      const jenis = String(body.jenis || "");
      if (!kode || !["tebus", "pejabat", "custom"].includes(jenis)) return reply(200, { ok: false, error: "DATA_SO_TIDAK_VALID" });
      const { error } = await sb.from("aira_so").delete().eq("kode_toko", kode).eq("jenis", jenis);
      if (error) throw new Error("Gagal mereset SO: " + error.message);
      return reply(200, { ok: true });
    }


    /* --- CHECKLIST KEBERSIHAN: daftar tugas global (Admin), status harian per toko --- */
    if (action === "checklist-template-get") {
      const v = await getConfig(sb, "checklist_template");
      return reply(200, { ok: true, items: Array.isArray(v) ? v : DEFAULT_CHECKLIST });
    }
    if (action === "checklist-template-save") {
      if (!(await checkAdmin(sb, body.pin))) return reply(200, { ok: false, error: "ADMIN_PIN_SALAH" });
      if (!Array.isArray(body.items) || body.items.length > 60) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const items = body.items.map((it) => ({ id: potong(it && it.id, 16) || crypto.randomBytes(4).toString("hex"), txt: potong(it && it.txt, 120).trim() })).filter((it) => it.txt);
      if (!items.length) return reply(200, { ok: false, error: "DAFTAR_KOSONG" });
      await setConfig(sb, "checklist_template", items);
      return reply(200, { ok: true, items });
    }
    if (action === "checklist-get") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      const tanggal = potong(body.tanggal, 10);
      if (!kode || !tanggal) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const { data, error } = await sb.from("aira_checklist").select("status,updated_at").eq("kode_toko", kode).eq("tanggal", tanggal).maybeSingle();
      if (error) throw new Error("Gagal membaca checklist: " + error.message);
      return reply(200, { ok: true, status: data && Array.isArray(data.status) ? data.status : [], updatedAt: data ? data.updated_at : null });
    }
    if (action === "checklist-save") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      const tanggal = potong(body.tanggal, 10);
      if (!kode || !tanggal || !Array.isArray(body.status)) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const FOTO_RE = new RegExp("^checklist/" + kode + "/" + tanggal + "/[A-Za-z0-9_-]{1,16}/[A-Za-z0-9._-]{1,80}$");
      const status = body.status.slice(0, 60).map((it) => {
        const chk = !!(it && it.chk);
        const foto = Array.isArray(it && it.foto) ? it.foto.filter((p) => typeof p === "string" && FOTO_RE.test(p)).slice(0, 10) : [];
        return { id: potong(it && it.id, 16), chk, jam: potong(it && it.jam, 8), oleh: potong(it && it.oleh, 40).trim(), foto: chk ? foto : [] };
      });
      const { data: lama } = await sb.from("aira_checklist").select("status").eq("kode_toko", kode).eq("tanggal", tanggal).maybeSingle();
      const fotoBaru = new Set(status.flatMap((it) => it.foto));
      const fotoHapus = ((lama && lama.status) || []).flatMap((it) => (Array.isArray(it.foto) ? it.foto : [])).filter((p) => !fotoBaru.has(p));
      if (fotoHapus.length) { try { await sb.storage.from("aira-files").remove(fotoHapus); } catch (e) {} }
      const updatedAt = new Date().toISOString();
      const { error } = await sb.from("aira_checklist").upsert({ kode_toko: kode, tanggal, status, updated_at: updatedAt }, { onConflict: "kode_toko,tanggal" });
      if (error) throw new Error("Gagal menyimpan checklist: " + error.message);
      await bersihkanChecklist(sb);
      return reply(200, { ok: true, updatedAt });
    }

    if (action === "checklist-photo-send") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      const tanggal = potong(body.tanggal, 10);
      const itemId = potong(body.itemId, 16).replace(/[^A-Za-z0-9_-]/g, "");
      if (!kode || !/^\d{4}-\d{2}-\d{2}$/.test(tanggal) || !itemId) return reply(200, { ok: false, error: "DATA_TIDAK_VALID" });
      const buf = Buffer.from(String(body.dataB64 || ""), "base64");
      if (!buf.length || buf.length > 1.5 * 1024 * 1024) return reply(200, { ok: false, error: "FOTO_TERLALU_BESAR" });
      const path = "checklist/" + kode + "/" + tanggal + "/" + itemId + "/" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ".jpg";
      const { error } = await sb.storage.from("aira-files").upload(path, buf, { contentType: "image/jpeg", upsert: false });
      if (error) throw new Error("Gagal mengunggah foto: " + error.message);
      return reply(200, { ok: true, path });
    }
    if (action === "checklist-photo-url") {
      const path = String(body.path || "");
      if (!/^checklist\/[A-Z0-9]{1,12}\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]{1,16}\/[A-Za-z0-9._-]{1,80}$/.test(path)) return reply(200, { ok: false, error: "PATH_TIDAK_VALID" });
      const { data, error } = await sb.storage.from("aira-files").createSignedUrl(path, 180);
      if (error || !data) return reply(200, { ok: false, error: "FILE_TIDAK_DITEMUKAN" });
      return reply(200, { ok: true, url: data.signedUrl });
    }

    /* --- Tracker EXP per Kode Toko --- */
    if (action === "store-get") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      if (!kode) return reply(200, { ok: false, error: "KODE_TOKO_KOSONG" });
      const { data, error } = await sb.from("aira_tracker").select("items,updated_at").eq("kode_toko", kode).maybeSingle();
      if (error) throw new Error("Gagal membaca tracker: " + error.message);
      return reply(200, {
        ok: true,
        tracker: data && Array.isArray(data.items) ? data.items : [],
        updatedAt: data ? data.updated_at : null,
      });
    }
    if (action === "tracker-upsert") {
      const kode = String(body.kodeToko || "").trim().toUpperCase();
      if (!kode) return reply(200, { ok: false, error: "KODE_TOKO_KOSONG" });
      if (!Array.isArray(body.items) || body.items.length > 10000) return reply(200, { ok: false, error: "ITEMS_TIDAK_VALID" });
      const updatedAt = new Date().toISOString();
      const kini = new Date();
      const items = body.items.filter((it) => !trackerItemLama(it, kini));
      const { error } = await sb
        .from("aira_tracker")
        .upsert({ kode_toko: kode, items, updated_at: updatedAt }, { onConflict: "kode_toko" });
      if (error) throw new Error("Gagal menyimpan tracker: " + error.message);
      return reply(200, { ok: true, updatedAt, dihapus: body.items.length - items.length });
    }

    return reply(400, { ok: false, error: "Action tidak dikenal: " + action });
  } catch (e) {
    return reply(500, { ok: false, error: "SERVER_ERROR", detail: e.message });
  }
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return core(event);
  let action = "";
  try { action = String(JSON.parse(event.body || "{}").action || ""); } catch (e) {}
  if (!SENSITIF.has(action)) return core(event);

  let sb;
  try { sb = db(); } catch (e) { return core(event); }
  const kunci = "fail:" + crypto.createHash("sha256").update(ipDari(event)).digest("hex").slice(0, 16);
  const now = Date.now();
  let st = null;
  try { st = await getConfig(sb, kunci); } catch (e) {}
  const aktif = st && st.t && now - st.t < JENDELA_MS ? st : null;
  if (aktif && aktif.n >= BATAS_GAGAL) {
    return reply(200, { ok: false, error: "TERLALU_BANYAK_PERCOBAAN" });
  }
  const res = await core(event);
  let gagal = false;
  try {
    const b = JSON.parse(res.body);
    gagal = b.ok === false && (GAGAL.has(b.error) || action === "verify" || action === "verify-admin" || action === "verify-plu-admin");
  } catch (e) {}
  try {
    if (gagal) await setConfig(sb, kunci, { n: (aktif ? aktif.n : 0) + 1, t: aktif ? aktif.t : now });
    else if (st) await setConfig(sb, kunci, { n: 0, t: now });
  } catch (e) {}
  return res;
};
