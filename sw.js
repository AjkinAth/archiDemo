// Vite supplies the production release's public URLs and cache name at build time.
const shell = self.COFFEE_MASTERS_SHELL;
const shellPaths = new Set(shell?.files);
const productImage = /^\/(?:assets|data\/images|src\/assets\/products)\/[\w./-]+\.(?:avif|gif|jpe?g|png|svg|webp)$/i;

function canStore(path, response) {
    if (response.status !== 200 || response.redirected ||
        /\b(?:private|no-store)\b/i.test(response.headers.get("Cache-Control") || "") ||
        /(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(response.headers.get("Vary") || "")) return false;

    const type = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    if (path === "/") return type === "text/html";
    if (path.endsWith(".js")) return /(?:java|ecma)script$/.test(type);
    if (path.endsWith(".css")) return type === "text/css";
    if (path.endsWith(".webmanifest")) return type === "application/manifest+json" || type === "application/json";
    return type.startsWith("image/");
}

async function installShell() {
    const cache = await caches.open(shell.name);
    // Validate the entire release before replacing any cached asset.
    const assets = await Promise.all(shell.files.map(async path => {
        const response = await fetch(path, { cache: "reload", credentials: "omit", redirect: "error" });
        if (!canStore(path, response)) throw new Error(`Could not cache ${path}`);
        return [path, response];
    }));
    await Promise.all(assets.map(([path, response]) => cache.put(path, response)));
}

self.addEventListener("install", event => {
    if (shell) event.waitUntil(installShell());
});

self.addEventListener("activate", event => {
    event.waitUntil((async () => {
        if (shell) {
            const names = await caches.keys();
            await Promise.all(names.filter(name => name.startsWith("cm-shell-") && name !== shell.name)
                .map(name => caches.delete(name)));
        }
        await self.clients.claim();
    })());
});

async function networkFirst(event, cacheName, key) {
    let response;
    try {
        response = await fetch(event.request, { cache: "no-cache" });
    } catch (error) {
        const cached = await caches.match(key, { cacheName });
        if (cached) return cached;
        throw error;
    }

    // Only the anonymous build shell, fetched during install, represents public navigations.
    if (key !== "/" && canStore(key, response)) {
        const copy = response.clone();
        event.waitUntil(caches.open(cacheName).then(cache => cache.put(event.request, copy))
            .catch(error => console.warn("Could not refresh the offline asset.", error)));
    }
    return response;
}

self.addEventListener("fetch", event => {
    const request = event.request;
    const url = new URL(request.url);
    if (request.method !== "GET" || url.origin !== self.location.origin || url.search ||
        request.headers.has("Authorization") || request.headers.has("Range")) return;

    const path = url.pathname;
    if (shell && request.mode === "navigate" &&
        (path === "/" || path === "/order" || /^\/product-[\w-]+$/.test(path))) {
        event.respondWith(networkFirst(event, shell.name, "/"));
    } else if (path !== "/" && shellPaths.has(path)) {
        event.respondWith(networkFirst(event, shell.name, path));
    } else if (productImage.test(path)) {
        event.respondWith(networkFirst(event, "cm-images", path));
    }
});
