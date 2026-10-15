
const { createClient } = require("@supabase/supabase-js");

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };

  const respond = (statusCode, body) => ({
    statusCode,
    headers,
    body: JSON.stringify(body),
  });

  // Menangani permintaan CORS
  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers,
      body: "",
    };
  }

  // Hanya GET dan POST yang diizinkan
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return respond(405, {
      error: "Method not allowed",
    });
  }

  // Membaca konfigurasi dari Netlify
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const expectedToken = process.env.MASTER_PLU_ADMIN_TOKEN;

  if (!url || !key || !expectedToken) {
    return respond(503, {
      error: "Konfigurasi backend belum lengkap",
      hasUrl: Boolean(url),
      hasKey: Boolean(key),
      hasAdminToken: Boolean(expectedToken),
    });
  }

  // Memeriksa token Authorization
  const auth = String(
    event.headers?.authorization ||
    event.headers?.Authorization ||
    ""
  ).trim();

  const suppliedToken = auth
    .replace(/^Bearer\s+/i, "")
    .trim();

  const configuredToken = String(expectedToken).trim();

  if (
    !/^Bearer\s+/i.test(auth) ||
    !suppliedToken ||
    suppliedToken !== configuredToken
  ) {
    return respond(401, {
      error: "Unauthorized: token tidak cocok",
    });
  }

  try {
    // Koneksi database Supabase
    const supabase = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // GET: membaca Master PLU
    if (event.httpMethod === "GET") {
      const { data, error } = await supabase
        .from("master_plu")
        .select("plu,nama_barang,barcode,updated_at")
        .order("plu", { ascending: true })
        .limit(1000);

      if (error) {
        return respond(500, {
          error: "Gagal membaca Master PLU",
          detail: error.message,
        });
      }

      return respond(200, {
        data: data || [],
        total: (data || []).length,
      });
    }

    // POST: menyimpan atau memperbarui Master PLU
    let payload;

    try {
      payload = JSON.parse(event.body || "{}");
    } catch {
      return respond(400, {
        error: "Format JSON tidak valid",
      });
    }

    if (
      !Array.isArray(payload.items) ||
      payload.items.length > 500
    ) {
      return respond(400, {
        error: "items harus berupa array, maksimal 500 data",
      });
    }

    const items = payload.items.map((item) => ({
      plu: String(item.plu || "").trim(),
      nama_barang: String(item.nama_barang || "").trim(),
      barcode: item.barcode
        ? String(item.barcode).trim()
        : null,
    }));

    // PLU dan nama barang wajib diisi.
    // PLU duplikat dalam satu kiriman ditolak.
    if (
      items.some(
        (item) => !item.plu || !item.nama_barang
      ) ||
      new Set(items.map((item) => item.plu)).size !== items.length
    ) {
      return respond(400, {
        error: "PLU dan nama barang wajib; PLU duplikat ditolak",
      });
    }

    if (items.length === 0) {
      return respond(200, {
        saved: 0,
      });
    }

    const { error } = await supabase
      .from("master_plu")
      .upsert(items, {
        onConflict: "plu",
      });

    if (error) {
      return respond(500, {
        error: "Gagal menyimpan Master PLU",
        detail: error.message,
      });
    }

    return respond(200, {
      saved: items.length,
    });
  } catch (error) {
    return respond(500, {
      error: "Terjadi kesalahan pada backend",
      detail: error.message,
    });
  }
};
