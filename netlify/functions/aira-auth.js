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
exports.handler = async (event) => {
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

    /* --- password login --- */
    if (action === "verify") {
      return reply(200, { ok: await checkPassword(sb, body.password) });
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
      const { error } = await sb
        .from("aira_tracker")
        .upsert({ kode_toko: kode, items: body.items, updated_at: updatedAt }, { onConflict: "kode_toko" });
      if (error) throw new Error("Gagal menyimpan tracker: " + error.message);
      return reply(200, { ok: true, updatedAt });
    }

    return reply(400, { ok: false, error: "Action tidak dikenal: " + action });
  } catch (e) {
    return reply(500, { ok: false, error: "SERVER_ERROR", detail: e.message });
  }
};
