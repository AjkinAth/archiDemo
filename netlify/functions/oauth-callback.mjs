import { oauthCallback } from "../../backend/oauth-callback.js";

export const config = { path: "/auth/callback/:provider" };

export default async function handle(request, context) {
    const provider = context.params.provider;
    let params = new URL(request.url).searchParams;
    if (request.method === "POST" && provider === "apple") {
        if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/x-www-form-urlencoded") {
            return new Response(null, { status: 415 });
        }
        const body = await request.text();
        if (Buffer.byteLength(body) > 8192) return new Response(null, { status: 413 });
        params = new URLSearchParams(body);
    }
    return oauthCallback(provider, request.method, Object.fromEntries(params));
}
