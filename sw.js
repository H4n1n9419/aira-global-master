/* AIRA - service worker.
   - Selalu mencoba versi TERBARU dari internet dulu (update dari GitHub langsung sampai).
   - Tanpa sinyal / sinyal sangat lambat: memakai versi tersimpan terakhir.
   - Data AIRA (/.netlify/functions/...) tidak pernah disimpan di sini.
   - Menerima file database lewat menu "Bagikan" (share target). */
const VERSI = "aira-pwa-v1";
const CACHE_SHARE = "aira-share-v1";
const TUNGGU_JARINGAN_MS = 4000;

self.addEventListener("install", (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(VERSI);
    await Promise.all(["./", "manifest.json", "icon-192.png", "icon-512.png"].map((u) => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    const nama = await caches.keys();
    await Promise.all(nama.filter((n) => n !== VERSI && n !== CACHE_SHARE).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (e) => { if (e.data === "SKIP_WAITING") self.skipWaiting(); });

async function simpanFileBagikan(request) {
  try {
    const form = await request.formData();
    let f = form.get("file");
    if (!(f instanceof File)) { for (const v of form.values()) { if (v instanceof File) { f = v; break; } } }
    if (f instanceof File) {
      const c = await caches.open(CACHE_SHARE);
      await c.put("/__aira_shared_file__", new Response(f, {
        headers: { "X-Filename": encodeURIComponent(f.name || "database.db"), "Content-Type": f.type || "application/octet-stream" }
      }));
    }
  } catch (err) { /* abaikan: halaman tetap dibuka */ }
  return Response.redirect(new URL("./?share=1", self.registration.scope).href, 303);
}

async function jaringanDulu(request) {
  const cache = await caches.open(VERSI);
  try {
    const res = await Promise.race([
      fetch(request),
      new Promise((_, tolak) => setTimeout(() => tolak(new Error("lambat")), TUNGGU_JARINGAN_MS))
    ]);
    if (res && res.ok && res.type !== "opaque") cache.put(request, res.clone()).catch(() => {});
    return res;
  } catch (err) {
    const simpanan = await cache.match(request, { ignoreSearch: request.mode === "navigate" });
    if (simpanan) return simpanan;
    if (request.mode === "navigate") { const awal = await cache.match("./"); if (awal) return awal; }
    return fetch(request);   // tidak ada simpanan: biarkan menunggu jaringan sampai selesai
  }
}

async function simpananDulu(request) {   // pustaka dari CDN (sql.js, jszip, dll): tersimpan agar bisa dipakai tanpa sinyal
  const cache = await caches.open(VERSI);
  const simpanan = await cache.match(request);
  const ambil = fetch(request).then((res) => { if (res && res.ok) cache.put(request, res.clone()).catch(() => {}); return res; }).catch(() => null);
  return simpanan || (await ambil) || Response.error();
}

self.addEventListener("fetch", (e) => {
  const req = e.request, url = new URL(req.url);
  if (req.method === "POST" && url.origin === location.origin && url.searchParams.get("share") === "1") {
    e.respondWith(simpanFileBagikan(req)); return;
  }
  if (req.method !== "GET" || !/^https?:$/.test(url.protocol)) return;
  if (url.pathname.indexOf("/.netlify/") === 0) return;                 // data & login AIRA: selalu langsung ke server
  if (url.origin === location.origin) { e.respondWith(jaringanDulu(req)); return; }
  if (/(^|\.)(cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net)$/.test(url.hostname)) { e.respondWith(simpananDulu(req)); }
});
