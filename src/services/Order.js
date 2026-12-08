import Menu from './Menu.js';
import { openDB as openIndexedDB } from 'idb';

let cartTask;
let memoryOnly = false;
const cartFileTypes = [{ description: "JSON Cart File", accept: { "application/json": [".json"] } }];

export function openDB() {
    return openIndexedDB("cm-storage", 1, {
        upgrade(db) {
            db.createObjectStore("order");
        }
    });
}

export { openDB as loadDB };

async function withCartStore(operation) {
    const db = await openDB();
    try {
        const tx = db.transaction("order", "readwrite");
        const [result] = await Promise.all([operation(tx.store), tx.done]);
        window.dispatchEvent(new CustomEvent("appstoragechange", { detail: { area: "cart", available: true } }));
        return result;
    } finally {
        db.close();
    }
}

function isCartItem(item) {
    return item?.product?.id != null && typeof item.product.name === "string" &&
        Number.isFinite(item.product.price) && Number.isSafeInteger(item.quantity) && item.quantity > 0;
}

function parseCart(raw) {
    if (raw == null) return null;
    try {
        const cart = JSON.parse(raw);
        if (Array.isArray(cart) && cart.every(isCartItem)) return cart;
    } catch {
        // A malformed JSON string and an invalid cart shape both need a fresh cart.
    }
    console.error("Data in Storage is corrupted");
    return null;
}

function readLegacyCart() {
    try {
        return localStorage.getItem("cart");
    } catch {
        return null;
    }
}

function useMemory(error) {
    memoryOnly = true;
    window.dispatchEvent(new CustomEvent("appstoragechange", { detail: { area: "cart", available: false } }));
    console.warn("Cart storage is unavailable. Changes will last for this visit.", error);
}

async function restoreCart() {
    let imported;
    let cart;
    try {
        cart = await withCartStore(async store => {
            const raw = await store.get("cart");
            if (raw !== undefined) return parseCart(raw) ?? [];
            const legacy = readLegacyCart();
            const previous = parseCart(legacy);
            if (previous) {
                await store.put(legacy, "cart");
                imported = legacy;
            }
            return previous ?? [];
        });
    } catch (error) {
        useMemory(error);
        cart = parseCart(readLegacyCart()) ?? app.store.cart;
    }
    // Retire the old copy only after the IndexedDB transaction commits.
    if (imported !== undefined && readLegacyCart() === imported) {
        try { localStorage.removeItem("cart"); } catch { /* IndexedDB already holds the cart. */ }
    }
    app.store.cart = cart;
}

export function load() {
    cartTask = (cartTask ?? Promise.resolve()).then(() => {
        if (!memoryOnly) return restoreCart();
    });
    return cartTask;
}

async function updateCart(update) {
    if (!memoryOnly) {
        try {
            // Read and change the latest cart in one transaction, including across tabs.
            const next = await withCartStore(async store => {
                const current = parseCart(await store.get("cart")) ?? [];
                const updated = update(current);
                await store.put(JSON.stringify(updated), "cart");
                return updated;
            });
            app.store.cart = next;
            return;
        } catch (error) {
            useMemory(error);
        }
    }
    app.store.cart = update(app.store.cart);
}

export function save(change) {
    const snapshot = app.store.cart;
    const update = change ?? (() => snapshot);
    cartTask = (cartTask ?? load()).then(() => updateCart(update));
    return cartTask;
}

export const loadData = Menu.load;

export async function getProductById(id) {
    if (app.store.menu==null) {
        await loadData();
    }
    for (let c of app.store.menu ?? []) {
        for (let p of c.products) {
            if (p.id==id) {
                return p;
            }
        }
    }
    return null;
}


export function placeOrder() {
    alert("Your order will be ready under the number " + 
    parseInt(Math.random()*100));
    app.store.menu = [];
}

export async function addToCart(id) {
    const product = await getProductById(id);
    if (!product) {
        throw new Error(`Product "${id}" was not found.`);
    }
    await save(cart => {
        if (cart.some(item => item.product.id == id)) {
            return cart.map(item => item.product.id == id ? { ...item, quantity: item.quantity + 1 } : item);
        }
        return [...cart, { product, quantity: 1 }];
    });
}

export function removeFromCart(id) {
    return save(cart => cart.filter(item => item.product.id != id));
}

export function clearCart() {
    return save(() => []);
}

export async function importCart() {
    const [handle] = await window.showOpenFilePicker({ types: cartFileTypes });
    const file = await handle.getFile();
    const items = JSON.parse(await file.text());
    console.log(items);
    if (!Array.isArray(items) || items.length === 0) throw new Error("File is invalid");

    const cart = [];
    const seen = new Set();
    for (const item of items) {
        const id = item?.product?.id ?? item?.id;
        if (typeof id !== "string" && !Number.isSafeInteger(id)) throw new Error("File is invalid");
        // Earlier exports stored just the menu ID and quantity.
        const entry = item.product === undefined
            ? { product: await getProductById(id), quantity: item.quantity }
            : item;
        if (!isCartItem(entry) || seen.has(String(entry.product.id))) throw new Error("File is invalid");
        seen.add(String(entry.product.id));
        cart.push(entry);
    }
    await save(() => cart);
}

export async function exportCart() {
    const handle = await window.showSaveFilePicker({
        suggestedName: "coffee-masters-cart.json",
        types: cartFileTypes
    });
    await (cartTask ?? load());
    const stream = await handle.createWritable();
    await stream.write(JSON.stringify(app.store.cart));
    await stream.close();
}
