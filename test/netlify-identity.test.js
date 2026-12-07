import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { authenticate } from "../backend/auth.js";

const origin = "https://shop.example.test";
const site = { origin, allowedOrigins: [origin], identityOrigin: origin };
const registration = { name: "Test member", email: "member@example.test", password: "my coffee test password" };
const subject = "10c815a5-a1ee-4920-81d1-eceac29f19ab";
const confirmToken = "A".repeat(36);
const recoveryToken = "B".repeat(36);

function fixture(t, accounts = []) {
    let rows = accounts;
    let providerPassword, confirmedAt;
    let confirmationUsed = false, recoveryUsed = false;
    const calls = [];
    const store = {
        read() { return { users: rows, version: rows }; },
        save(users, version) {
            if (version !== rows) return false;
            rows = users;
            return true;
        }
    };
    const profile = () => ({
        id: subject, email: registration.email, confirmed_at: confirmedAt,
        confirmation_sent_at: new Date().toISOString(), user_metadata: { full_name: registration.name }
    });
    const bearer = "test-provider-access-token";
    const tokens = () => Response.json({ access_token: bearer, token_type: "bearer", refresh_token: "fixture-refresh" });
    const refused = () => Response.json({ error: "invalid_grant", error_description: "Invalid credentials" }, { status: 400 });
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.equal(url.origin, origin);
        assert.ok(url.pathname.startsWith("/.netlify/identity/"));
        const action = url.pathname.slice("/.netlify/identity/".length);
        calls.push(request.method + " " + action);
        if (action === "settings") return Response.json({ autoconfirm: false, disable_signup: false });
        if (action === "signup") {
            const body = await request.json();
            assert.equal(body.email, registration.email);
            assert.notEqual(body.password, registration.password);
            providerPassword ??= body.password;
            return Response.json(profile());
        }
        if (action === "token") {
            const params = new URLSearchParams(await request.text());
            return params.get("grant_type") === "password" && params.get("username") === registration.email &&
                params.get("password") === providerPassword && confirmedAt ? tokens() : refused();
        }
        if (action === "verify") {
            const { type, token } = await request.json();
            if (type === "signup" && token === confirmToken && !confirmationUsed) confirmationUsed = true;
            else if (type === "recovery" && token === recoveryToken && !recoveryUsed) recoveryUsed = true;
            else return refused();
            confirmedAt ??= new Date().toISOString();
            return tokens();
        }
        if (action === "recover") return Response.json({});
        if (action === "user") {
            if (request.headers.get("authorization") !== "Bearer " + bearer) return refused();
            if (request.method === "PUT") providerPassword = (await request.json()).password;
            return Response.json(profile());
        }
        if (action === "logout") return new Response(null, { status: 204 });
        assert.fail("Unexpected Identity request " + request.method + " " + action);
    });
    return {
        calls,
        get account() { return rows[0]; },
        async post(action, body, context = site) {
            const response = await authenticate(action, body, store, context);
            const result = await response.json();
            assert.ok(!JSON.stringify(result).includes(bearer));
            assert.ok(!Object.hasOwn(result, "refresh_token"));
            return result;
        }
    };
}

test("hosted signup requires mailbox confirmation, then the original password, and issues only an app grant", async t => {
    const f = fixture(t);
    const { email, password } = registration;
    assert.equal((await f.post("register", registration)).confirmationRequired, true);
    assert.equal(f.account.emailVerified, false);
    assert.equal((await f.post("login", { email, password })).ok, false);
    const wrong = await f.post("identity-confirm", { email, password: "incorrect password", token: confirmToken });
    assert.equal(wrong.ok, false);
    const confirmation = await f.post("identity-confirm", { email, password, token: confirmToken });
    assert.equal(confirmation.ok, true, confirmation.message);
    assert.equal(confirmation.enrollmentToken, undefined);
    assert.equal(f.account.emailVerified, true);
    assert.equal(f.account.password, false);
    assert.equal(f.account.identity.pendingPassword, undefined);
    assert.equal((await f.post("identity-confirm", { email, password, token: confirmToken })).ok, false);
    const login = await f.post("login", { email, password });
    assert.ok(login.ok && login.enrollmentToken, login.message);
});

test("Identity recovery changes the managed password, revokes old grants and preserves the app's second factor", async t => {
    const f = fixture(t);
    const { email, password } = registration;
    const nextPassword = "a different coffee password";
    await f.post("register", registration);
    await f.post("identity-confirm", { email, password, token: confirmToken });
    const first = await f.post("login", { email, password });
    assert.ok(first.enrollmentToken);
    f.account.totp = { secret: "fixture", recovery: [] };
    assert.equal((await f.post("email-request-reset", { email })).ok, true);
    assert.ok(f.calls.includes("POST recover"));
    const reset = await f.post("identity-reset", { token: recoveryToken, password: nextPassword });
    assert.equal(reset.ok, true, reset.message);
    assert.equal(reset.enrollmentToken, undefined);
    assert.equal((await f.post("mfa-list", { email }, { ...site, authorization: "Bearer " + first.enrollmentToken })).ok, false);
    assert.equal((await f.post("login", { email, password })).ok, false);
    const login = await f.post("login", { email, password: nextPassword });
    assert.ok(login.mfaRequired && !login.enrollmentToken);
});

test("existing password accounts still use the local verifier on the hosted site", async t => {
    const legacy = { ...registration, password: await bcrypt.hash(registration.password, 4) };
    const f = fixture(t, [legacy]);
    const login = await f.post("login", registration);
    assert.ok(login.enrollmentToken);
    await f.post("register", registration);
    assert.ok(!f.account.identity);
    assert.equal(f.account.password, legacy.password);
    assert.deepEqual(f.calls, []);
});
