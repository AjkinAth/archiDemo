import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, exportPKCS8, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { oauth } from "../backend/oauth.js";
import callback from "../netlify/functions/oauth-callback.mjs";

const origin = "https://coffee.example";
const context = { origin, allowedOrigins: [origin] };
function storeWith(users = []) {
    return {
        users,
        read() { return { users: this.users, version: this.users }; },
        save(next, version) {
            if (version !== this.users) return false;
            this.users = next;
            return true;
        }
    };
}
async function begin(provider) {
    return (await oauth("oauth-start", { provider }, null, context)).json();
}
function finish(provider, flow, store, overrides = {}) {
    return oauth("oauth-finish", { provider, state: flow.state, proof: flow.proof, code: "demo-code", ...overrides }, store, context);
}
function setConfig(t, values) {
    for (const [key, value] of Object.entries(values)) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
    }
}

test("GitHub binds the exchange to the initiating tab, checks primary email and preserves the MFA gate", async t => {
    setConfig(t, { GITHUB_CLIENT_ID: "demo-client", GITHUB_CLIENT_SECRET: "demo-client-secret" });
    const flow = await begin("github");
    const params = new URL(flow.url).searchParams;
    assert.equal(params.get("redirect_uri"), origin + "/auth/callback/github");
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.equal(params.get("state"), flow.state);
    assert.equal(params.get("scope"), "user:email");
    const store = storeWith();
    let verified = true;
    let userId = 12;
    let signedRequests = 0;
    t.mock.method(globalThis, "fetch", async (url, opts) => {
        if (url === "https://github.com/login/oauth/access_token") {
            signedRequests++;
            const verifier = opts.body.get("code_verifier");
            assert.equal(createHash("sha256").update(verifier).digest("base64url"), params.get("code_challenge"));
            return Response.json({ access_token: "mock-token" });
        }
        assert.equal(opts.headers.Authorization, "Bearer mock-token");
        if (url === "https://api.github.com/user") return Response.json({ id: userId, name: "Riley" });
        assert.equal(url, "https://api.github.com/user/emails");
        return Response.json([{ email: "riley@example.com", primary: true, verified }]);
    });
    assert.equal((await finish("github", flow, store, { proof: "x".repeat(43) })).status, 400);
    assert.equal(signedRequests, 0);
    assert.equal((await oauth("oauth-start", { provider: "github" }, null, { ...context, origin: "https://elsewhere.example" })).status, 403);
    verified = false;
    assert.equal((await finish("github", flow, store)).status, 401);
    assert.equal(store.users.length, 0);
    verified = true;
    const first = await (await finish("github", flow, store)).json();
    assert.ok(first.ok && first.enrollmentToken);
    assert.equal(store.users[0].federated.githubSubject, "12");
    assert.equal(store.users[0].emailVerified, true);
    store.users[0].totp = { secret: "test-enrolled" };
    const second = await (await finish("github", flow, store)).json();
    assert.ok(second.mfaRequired && second.ticket);
    assert.equal(second.enrollmentToken, undefined);
    assert.equal(store.users.length, 1);
    userId = 13;
    assert.equal((await finish("github", flow, store)).status, 409);
    assert.equal(store.users[0].federated.githubSubject, "12");
});

test("Apple signs the client assertion and verifies the returned identity token", async t => {
    const { privateKey: clientKey, publicKey: clientPublic } = await generateKeyPair("ES256", { extractable: true });
    const { privateKey: providerKey, publicKey } = await generateKeyPair("RS256");
    const providerJwk = { ...await exportJWK(publicKey), kid: "mock-key", use: "sig", alg: "RS256" };
    setConfig(t, {
        APPLE_CLIENT_ID: "demo.services", APPLE_TEAM_ID: "DEMO-TEAM", APPLE_KEY_ID: "CLIENT-KEY",
        APPLE_PRIVATE_KEY: await exportPKCS8(clientKey)
    });
    const flow = await begin("apple");
    const params = new URL(flow.url).searchParams;
    assert.equal(params.get("response_mode"), "form_post");
    assert.equal(params.get("response_type"), "code");
    assert.equal(params.get("redirect_uri"), origin + "/auth/callback/apple");
    const claims = { nonce: params.get("nonce"), email: "relay@example.com", email_verified: "true" };
    let audience = "demo.services";
    let signatureKey = providerKey;
    t.mock.method(globalThis, "fetch", async (url, opts) => {
        if (String(url) === "https://appleid.apple.com/auth/keys") return Response.json({ keys: [providerJwk] });
        assert.equal(String(url), "https://appleid.apple.com/auth/token");
        const { payload } = await jwtVerify(opts.body.get("client_secret"), clientPublic, {
            algorithms: ["ES256"], issuer: "DEMO-TEAM", audience: "https://appleid.apple.com"
        });
        assert.equal(payload.sub, "demo.services");
        const token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "mock-key" })
            .setIssuer("https://appleid.apple.com").setAudience(audience).setSubject("apple-subject")
            .setIssuedAt().setExpirationTime("5m").sign(signatureKey);
        return Response.json({ id_token: token });
    });
    const store = storeWith();
    assert.ok((await (await finish("apple", flow, store)).json()).ok);
    assert.equal(store.users[0].federated.appleSubject, "apple-subject");
    claims.nonce = "other-transaction";
    assert.equal((await finish("apple", flow, store)).status, 401);
    claims.nonce = params.get("nonce");
    claims.email_verified = false;
    assert.equal((await finish("apple", flow, store)).status, 401);
    claims.email_verified = true;
    audience = "other.services";
    assert.equal((await finish("apple", flow, store)).status, 401);
    audience = "demo.services";
    ({ privateKey: signatureKey } = await generateKeyPair("RS256"));
    assert.equal((await finish("apple", flow, store)).status, 401);
});

test("callback forwards code and state for GitHub GET and Apple form POST", async () => {
    const state = "1000000000000." + "x".repeat(43);
    for (const provider of ["github", "apple"]) {
        const path = origin + "/auth/callback/" + provider;
        const fields = new URLSearchParams({ state, code: "demo-code", user: "private-profile" });
        const request = provider === "github" ? new Request(path + "?" + fields) : new Request(path, { method: "POST", body: fields });
        const result = await callback(request, { params: { provider } });
        assert.equal(result.status, 303);
        const redirect = new URL(result.headers.get("location"), origin);
        assert.equal(redirect.pathname, "/login");
        assert.equal(redirect.search, "");
        assert.equal(redirect.hash.includes("private-profile"), false);
        assert.equal(new URLSearchParams(redirect.hash.slice(1)).get("state"), state);
    }
    const bad = await callback(new Request(origin), { params: { provider: "apple" } });
    assert.equal(bad.status, 405);
});
