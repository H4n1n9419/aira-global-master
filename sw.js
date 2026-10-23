/* AIRA service worker — hanya untuk menerima file lewat menu "Bagikan". Tidak menyimpan halaman (tidak ada cache usang). */
const SHARE_CACHE = "aira-share-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith((async () => {
      try {
        const form = await event.request.formData();
        let file = null;
        for (const v of form.values()) { if (v && typeof v === "object" && typeof v.size === "number") { file = v; break; } }
        if (file) {
          const cache = await caches.open(SHARE_CACHE);
          await cache.put("/__aira_shared_file__", new Response(file, {
            headers: { "Content-Type": file.type || "application/octet-stream", "X-Filename": encodeURIComponent(file.name || "database.db") }
          }));
        }
      } catch (e) {}
      return Response.redirect(url.origin + "/?share=1", 303);
    })());
  }
});
