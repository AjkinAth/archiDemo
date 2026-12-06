import { getStore } from "@netlify/blobs";
import { authenticate } from "../../backend/auth.js";

export const config = { path: "/auth/:action" };

export default async function handler(request, context) {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    if (!request.headers.get("content-type")?.startsWith("application/json")) {
        return Response.json({ ok: false, message: "Expected JSON" }, { status: 415 });
    }

    const text = await request.text();
    if (Buffer.byteLength(text) > 16384) return new Response(null, { status: 413 });
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        return Response.json({ ok: false, message: "Data is invalid" }, { status: 400 });
    }
    try {
        const blobs = getStore({ name: "auth-accounts", consistency: "strong" });
        return await authenticate(context.params.action, body, {
            async read() {
                const record = await blobs.getWithMetadata("users", { type: "json" });
                return { users: record?.data ?? [], version: record?.etag };
            },
            async save(users, version) {
                const condition = version ? { onlyIfMatch: version } : { onlyIfNew: true };
                const result = await blobs.setJSON("users", users, condition);
                return result.modified;
            }
        });
    } catch (error) {
        console.error("Authentication service error:", error.name);
        return Response.json({ ok: false, message: "Authentication is temporarily unavailable." }, { status: 503 });
    }
}
