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
    let providerPassword, confirmedAt, confirmationSentAt, recoverySentAt;
    let confirmationUsed = false, recoveryUsed = false;
    const calls = [];
    const deliveries = [];
    let recoverStatus = 200;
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
        confirmation_sent_at: confirmationSentAt, recovery_sent_at: recoverySentAt, user_metadata: { full_name: registration.name }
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
            deliveries.push(request.headers.get("referer"));
            confirmationSentAt ??= new Date().toISOString();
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
        if (action === "recover") {
            deliveries.push(request.headers.get("referer"));
            if (recoverStatus === 200) {
                recoveryUsed = false;
                recoverySentAt = new Date().toISOString();
            }
            return Response.json({}, { status: recoverStatus });
        }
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
        deliveries,
        throttleRecovery() { recoverStatus = 429; },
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

test("hosted email sign-in consumes a recovery proof once, preserves the password and still requires MFA", async t => {
    const f = fixture(t);
    await f.post("register", registration);
    await f.post("identity-confirm", { ...registration, token: confirmToken });
    const receipt = await f.post("email-request-magic", { email: registration.email });
    assert.ok(receipt.ok && !receipt.enrollmentToken);
    assert.equal(f.deliveries.at(-1), origin + "/login?email_flow=magic");
    f.account.totp = { secret: "fixture", recovery: [] };
    const writes = f.calls.filter(call => call === "PUT user").length;
    const proof = { email: registration.email, token: recoveryToken, tokenType: "recovery" };
    const login = await f.post("identity-magic", proof);
    assert.ok(login.mfaRequired && !login.enrollmentToken);
    assert.equal((await f.post("identity-magic", proof)).ok, false);
    assert.equal(f.calls.filter(call => call === "PUT user").length, writes);
    assert.equal((await f.post("login", registration)).mfaRequired, true);
});

test("resend keeps the original signup password and sends only for an unconfirmed account", async t => {
    const f = fixture(t);
    await f.post("register", registration);
    const pending = f.account.identity.pendingPassword;
    assert.equal((await f.post("email-request-confirm", registration)).ok, true);
    assert.equal(f.deliveries.at(-1), origin + "/login?email_flow=confirm");
    assert.equal(f.account.identity.pendingPassword, pending);
    await f.post("identity-confirm", { ...registration, token: confirmToken });
    const count = f.deliveries.length;
    assert.equal((await f.post("email-request-confirm", registration)).ok, true);
    assert.equal(f.deliveries.length, count);
});

test("reset links cannot sign in and a throttled reset request preserves the existing sign-in action", async t => {
    const f = fixture(t);
    await f.post("register", registration);
    await f.post("identity-confirm", { ...registration, token: confirmToken });
    await f.post("email-request-reset", registration);
    assert.equal(f.deliveries.at(-1), origin + "/login?email_flow=reset");
    const proof = { email: registration.email, token: recoveryToken };
    const callsBefore = f.calls.filter(call => call === "POST verify").length;
    assert.ok((await f.post("identity-magic", proof)).checkEmailAction);
    assert.equal(f.calls.filter(call => call === "POST verify").length, callsBefore);
    await f.post("email-request-magic", registration);
    f.throttleRecovery();
    assert.equal((await f.post("email-request-reset", registration)).ok, false);
    assert.ok((await f.post("identity-magic", proof)).enrollmentToken);
});

test("correcting the action or address on a fresh email keeps the same one-use proof usable", async t => {
    const f = fixture(t);
    const { email, password } = registration;
    await f.post("register", registration);
    const signup = { email, password, token: confirmToken, tokenType: "signup" };
    assert.ok((await f.post("identity-magic", signup)).checkEmailAction);
    assert.ok((await f.post("identity-confirm", { ...signup, email: "mistyped@example.test" })).checkEmailAction);
    assert.ok(!f.calls.includes("POST verify"));
    assert.ok((await f.post("identity-confirm", signup)).ok);

    await f.post("email-request-magic", { email });
    const recovery = { email, token: recoveryToken, tokenType: "recovery" };
    assert.ok((await f.post("identity-reset", { ...recovery, password })).checkEmailAction);
    assert.ok((await f.post("identity-magic", recovery)).enrollmentToken);
    assert.equal((await f.post("identity-magic", recovery)).ok, false);

    await f.post("email-request-reset", { email });
    assert.ok((await f.post("identity-magic", recovery)).checkEmailAction);
    assert.ok((await f.post("identity-reset", { ...recovery, password })).ok);
});

test("hosted email actions for an unknown address do not create or email an account", async t => {
    const f = fixture(t);
    for (const kind of ["magic", "reset", "confirm"]) {
        assert.ok((await f.post("email-request-" + kind, { email: registration.email })).ok);
    }
    assert.deepEqual(f.calls, []);
    assert.equal(f.account, undefined);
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
    const reset = await f.post("identity-reset", { email, token: recoveryToken, password: nextPassword });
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

test("an older password account can sign in from its first Identity email and then reset its original password", async t => {
    const hash = await bcrypt.hash(registration.password, 4);
    const f = fixture(t, [{ ...registration, password: hash }]);
    const { email } = registration;
    assert.ok((await f.post("email-request-magic", { email })).ok);
    assert.equal(f.deliveries.at(-1), origin + "/login?email_flow=magic");
    const login = await f.post("identity-magic", { email, token: confirmToken, tokenType: "signup" });
    assert.ok(login.enrollmentToken, login.message);
    assert.equal(f.account.password, hash);
    assert.ok((await f.post("email-request-reset", { email })).ok);
    const password = "resetting the old credential";
    const reset = await f.post("identity-reset", { email, token: recoveryToken, tokenType: "recovery", password });
    assert.equal(reset.ok, true, reset.message);
    assert.equal((await f.post("login", registration)).ok, false);
    assert.ok((await f.post("login", { email, password })).enrollmentToken);
});

test("an older pending registration can resend confirmation and prove its original password", async t => {
    const password = "older";
    const f = fixture(t, [{ ...registration, password: await bcrypt.hash(password, 4), emailVerified: false }]);
    const { email } = registration;
    assert.ok((await f.post("email-request-confirm", { email })).ok);
    const linked = await f.post("identity-confirm", { email, password, token: confirmToken, tokenType: "signup" });
    assert.equal(linked.ok, true, linked.message);
    assert.ok((await f.post("login", { email, password })).enrollmentToken);
});
