// Only the authorization code crosses this redirect. The matching proof stays
// on the initiating origin, and the application removes the fragment on return.
export function oauthCallback(provider, method, params) {
    const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
    if (!["apple", "github"].includes(provider)) return new Response(null, { status: 404, headers });
    const expected = provider === "apple" ? "POST" : "GET";
    if (method !== expected) return new Response(null, { status: 405, headers: { ...headers, Allow: expected } });
    const fragment = new URLSearchParams({ oauth: provider });
    if (typeof params?.state === "string" && /^\d{13}\.[\w-]{43}$/.test(params.state)) fragment.set("state", params.state);
    if (["access_denied", "user_cancelled_authorize"].includes(params?.error)) {
        fragment.set("error", "cancelled");
    } else if (params?.error || typeof params?.code !== "string" || !/^[A-Za-z0-9._~-]{1,2048}$/.test(params.code)) {
        fragment.set("error", "invalid");
    } else {
        fragment.set("code", params.code);
    }
    return new Response(null, { status: 303, headers: { ...headers, Location: "/login#" + fragment } });
}
