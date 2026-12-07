import { getStore } from "@netlify/blobs";
import { authenticate } from "../../backend/auth.js";
import { validateAccounts } from "../../backend/accounts.js";
import { randomBytes } from "node:crypto";

export const config = { path: "/auth/:action" };

export default async function handler(request, context) {
    const errorResponse = (status, message, headers = {}) => Response.json({ ok: false, message }, {
        status, headers: { "Cache-Control": "no-store", ...headers }
    });
    if (request.method !== "POST") return errorResponse(405, "Use POST.", { Allow: "POST" });
    if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return errorResponse(415, "Expected JSON.");
    }
    try {
        if (Number(request.headers.get("content-length")) > 16384) return errorResponse(413, "Request is too large.");
        const reader = request.body?.getReader();
        if (!reader) return errorResponse(400, "Invalid request body.");
        let length = 0;
        const chunks = [];
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            length += value.byteLength;
            if (length > 16384) { await reader.cancel(); return errorResponse(413, "Request is too large."); }
            chunks.push(value);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString()); }
        catch { return errorResponse(400, "Invalid request body."); }
        const blobs = getStore({ name: "auth-accounts", consistency: "strong" });
        const publicOrigin = process.env.WEBAUTHN_ORIGIN || "https://archidemo-1.netlify.app";
        const siteUrl = context.site?.url || process.env.URL;
        const productionHost = new URL(request.url).origin === publicOrigin;
        const siteMatches = siteUrl ? new URL(siteUrl).origin === publicOrigin : publicOrigin === "https://archidemo-1.netlify.app";
        const response = await authenticate(context.params.action, body, {
            async read() {
                const record = await blobs.getWithMetadata("users", { type: "json" });
                return { users: validateAccounts(record ? record.data : []), version: record?.etag };
            },
            async save(users, version) {
                const condition = version ? { onlyIfMatch: version } : { onlyIfNew: true };
                const result = await blobs.setJSON("users", users, condition);
                return result.modified;
            },
            async challengeKey() {
                let key = await blobs.get("autofill-signing-key");
                if (!key) {
                    key = randomBytes(32).toString("base64url");
                    const write = await blobs.set("autofill-signing-key", key, { onlyIfNew: true });
                    if (!write.modified) key = await blobs.get("autofill-signing-key");
                }
                if (!key) throw new Error("Missing challenge key");
                return key;
            }
        }, {
            origin: request.headers.get("origin"), authorization: request.headers.get("authorization"),
            allowedOrigins: [publicOrigin],
            identityOrigin: productionHost && siteMatches ? publicOrigin : undefined
        });
        response.headers.set("Cache-Control", "no-store");
        return response;
    } catch (error) {
        console.error("Authentication service error:", error.name);
        return errorResponse(503, "Authentication is temporarily unavailable. Please try again.");
    }
}
