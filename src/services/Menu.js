import { openDB as openIndexedDB } from "idb";
import API from "./API.js";
import Store from "./Store.js";
import { getProductImageUrl } from "../data/productImages.js";

let pendingLoad;
const menuStores = ["categories", "products"];

function reportStorage(area, available) {
    window.dispatchEvent(new CustomEvent("appstoragechange", { detail: { area, available } }));
}

async function withMenuDB(operation) {
    let db;
    let available = false;
    try {
        db = await Menu.openDB();
        const result = await operation(db);
        available = true;
        return result;
    } finally {
        db?.close();
        reportStorage("menu", available);
    }
}

function byDisplayOrder(a, b) {
    return (a.displayOrder ?? Number.MAX_SAFE_INTEGER) - (b.displayOrder ?? Number.MAX_SAFE_INTEGER);
}

async function readCategories(db) {
    const tx = db.transaction(menuStores, "readonly");
    const [categories, products] = await Promise.all([
        tx.objectStore("categories").getAll(), tx.objectStore("products").getAll(), tx.done
    ]);
    const productsById = new Map(products.map(product => [product.id, product]));
    return categories.sort(byDisplayOrder).map(({ productIds, ...category }) => {
        const items = productIds.map(id => {
            const product = productsById.get(id);
            if (!product) throw new Error(`Missing cached menu product: ${id}`);
            return product;
        });
        return { ...category, items, products: items };
    });
}

async function writeMenu(tx, categories) {
    const writes = [tx.done];
    try {
        const categoryStore = tx.objectStore("categories");
        const productStore = tx.objectStore("products");
        writes.push(categoryStore.clear());
        writes.push(productStore.clear());
        for (const [displayOrder, { items, products = items, ...category }] of categories.entries()) {
            const productIds = products.map(product => product.id);
            writes.push(categoryStore.add({ ...category, displayOrder, productIds }));
            for (const product of products) writes.push(productStore.put(product));
        }
    } catch (error) {
        // A synchronous error while queuing a record must also roll back the clear.
        tx.abort();
        await Promise.allSettled(writes);
        throw error;
    }
    await Promise.all(writes);
}

async function loadCategories() {
    let categories;
    try {
        categories = await API.fetchMenu();
    } catch (networkError) {
        let cached;
        try {
            cached = await withMenuDB(readCategories);
        } catch (error) {
            console.warn("Could not read the menu cache.", error);
        }
        if (cached?.length) {
            Menu.source = "cache";
            console.log("Data from the cache");
            return cached;
        }
        console.log("No data is available");
        throw networkError;
    }

    console.log("Data from the network");
    try {
        await withMenuDB(db => writeMenu(db.transaction(menuStores, "readwrite"), categories));
    } catch (error) {
        console.warn("Could not save the latest menu to the cache.", error);
    }
    Menu.source = "network";
    return categories;
}

function canCacheImage(response) {
    return response?.status === 200 && !response.redirected &&
        /^image\//i.test(response.headers.get("Content-Type") || "") &&
        !/\b(?:private|no-store)\b/i.test(response.headers.get("Cache-Control") || "") &&
        !/(?:^|,)\s*(?:\*|cookie|authorization)\s*(?:,|$)/i.test(response.headers.get("Vary") || "");
}

async function cacheProductImages(categories) {
    if (!globalThis.caches) {
        reportStorage("images", false);
        return;
    }
    const cache = await caches.open("cm-images");
    const online = navigator.onLine;
    const urls = new Set(categories.flatMap(category => category.products.map(getProductImageUrl)).filter(Boolean));
    const results = await Promise.allSettled([...urls].map(async src => {
        const url = new URL(src, document.baseURI);
        if (url.origin !== location.origin || url.search ||
            !/^\/(?:assets|data\/images|src\/assets\/products)\/[\w./-]+\.(?:avif|gif|jpe?g|png|svg|webp)$/i.test(url.pathname)) return false;
        if (!online) return canCacheImage(await cache.match(url));
        let response;
        try {
            response = await fetch(url, {
                cache: "no-cache", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000)
            });
            if (!canCacheImage(response)) {
                throw new Error(`Invalid image response (${response.status}) for ${url.pathname}`);
            }
        } catch (error) {
            console.warn("Could not refresh a product image.", error);
            return canCacheImage(await cache.match(url));
        }
        await cache.put(url, response);
        return true;
    }));
    for (const result of results) {
        if (result.status === "rejected") console.warn("Could not cache a product image.", result.reason);
    }
    reportStorage("images", results.every(result => result.status === "fulfilled" && result.value));
}

const Menu = {
    loadError: null,
    source: null,

    async openDB() {
        return openIndexedDB("cm-menu", 2, {
            upgrade(db, oldVersion, newVersion, tx) {
                if (oldVersion === 0) db.createObjectStore("categories", { keyPath: "name" });
                db.createObjectStore("products", { keyPath: "id" });
                if (oldVersion === 1) {
                    // Queue the split while the versionchange transaction still owns both stores.
                    tx.objectStore("categories").getAll()
                        .then(categories => writeMenu(tx, categories.sort(byDisplayOrder)))
                        .catch(error => console.warn("Could not migrate the menu cache.", error));
                }
            }
        });
    },

    async refresh() {
        if (pendingLoad) await pendingLoad.catch(() => {});
        return Menu.load();
    },

    load() {
        pendingLoad ??= loadCategories()
            .then(async categories => {
                Menu.loadError = null;
                Store.menu = categories;
                try {
                    await cacheProductImages(categories);
                } catch (error) {
                    console.warn("Product image storage is unavailable.", error);
                    reportStorage("images", false);
                }
                return categories;
            }, error => {
                Menu.loadError = error;
                Menu.source = "unavailable";
                reportStorage("images", false);
                window.dispatchEvent(new Event("appmenuchange"));
                throw error;
            })
            .finally(() => { pendingLoad = undefined; });
        return pendingLoad;
    }
};

export default Menu;
