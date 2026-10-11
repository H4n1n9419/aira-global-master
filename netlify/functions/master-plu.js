
const { createClient } = require("@supabase/supabase-js");

exports.handler = async (event) => {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  };

  const respond = (statusCode, body) => ({
    statusCode,
    headers,
    body: JSON.stringify(body),
  });

  if (event.httpMethod === "OPTIONS") {
    return {
      statusCode: 204,
      headers: {
        ...headers,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      },
      body: "",
    };
  }

  if (!["GET", "POST"].includes(event.httpMethod)) {
    return respond(405, { error: "Method not allowed" });
  }

  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    return respond(503, {
      error: "Backend belum dikonfigurasi",
    });
  }

  // Semua permintaan harus membawa token admin yang cocok.
  const expectedToken = process.env.MASTER_PLU_ADMIN_TOKEN;
  const auth = event.headers?.authorization || "";

  if (!expectedToken || auth !== `Bearer ${expectedToken}`) {
    return respond(401, { error: "Unauthorized" });
  }

  const supabase = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  try {
    if (event.httpMethod === "GET") {
      const { data, error } = await supabase
        .from("master_plu")
        .select("plu,nama_barang,barcode,updated_at")
        .order("plu", { ascending: true })
        .limit(1000);

      if (error) {
        return respond(500, { error: "Gagal membaca Master PLU" });
      }

      return respond(200, { data });
    }

    const payload = JSON.parse(event.body || "{}");

    if (!Array.isArray(payload.items) || payload.items.length > 500) {
      return respond(400, {
        error: "items harus berupa array, maksimal 500 data",
      });
    }

    const items = payload.items.map((item) => ({
      plu: String(item.plu || "").trim(),
      nama_barang: String(item.nama_barang || "").trim(),
      barcode: item.barcode ? String(item.barcode).trim() : null,
    }));

    if (
      items.some((item) => !item.plu || !item.nama_barang) ||
      new Set(items.map((item) => item.plu)).size !== items.length
    ) {
      return respond(400, {
        error: "PLU dan nama barang wajib; PLU duplikat dalam satu kiriman ditolak",
      });
    }

    if (items.length === 0) {
      return respond(200, { saved: 0 });
    }

    const { error } = await supabase
      .from("master_plu")
      .upsert(items, { onConflict: "plu" });

    if (error) {
      return respond(500, { error: "Gagal menyimpan Master PLU" });
    }

    return respond(200, { saved: items.length });
  } catch {
    return respond(400, { error: "Permintaan tidak valid" });
  }
};
                         
