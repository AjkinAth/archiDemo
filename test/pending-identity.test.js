import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { authenticate } from "../backend/auth.js";

const origin = "https://shop.example.test";
const site = { origin, allowedOrigins: [origin], identityOrigin: origin };
const email = "pending@example.test";
const password = "the original registration password";
const alreadyRegistered = "A user with this email address has already been registered";

async function fixture(t, signupError = alreadyRegistered) {
    let rows = [{ email, name: "Pending", emailVerified: false, password: false,
        identity: { subject: "existing-subject", pendingPassword: await bcrypt.hash(password, 4) },
        totp: { secret: "fixture" } }];
    const calls = [];
    const profile = { id: "existing-subject", email, confirmed_at: new Date().toISOString() };
    const store = {
        read() { return { users: rows, version: rows }; },
        save(users, version) {
            if (version !== rows) return false;
            rows = users;
            return true;
        }
    };
    t.mock.method(globalThis, "fetch", async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        assert.equal(url.origin, origin);
        const route = request.method + " " + url.pathname.slice("/.netlify/identity/".length);
        calls.push(route);
        if (route === "POST signup") return Response.json({ code: 400, msg: signupError }, { status: 400 });
        if (route === "POST recover") {
            assert.deepEqual(await request.json(), { email });
            assert.equal(request.headers.get("referer"), origin + "/login?email_flow=confirm");
            profile.recovery_sent_at = new Date().toISOString();
            return Response.json({});
        }
        if (route === "POST verify") {
            assert.deepEqual(await request.json(), { type: "recovery", token: "fixture-token" });
            return Response.json({ access_token: "fixture-bearer" });
        }
        if (route === "PUT user") assert.deepEqual(await request.json(), { password });
        if (route === "PUT user" || route === "GET user") {
            assert.equal(request.headers.get("authorization"), "Bearer fixture-bearer");
            return Response.json(profile);
        }
        assert.fail("Unexpected Identity request " + route);
    });
    const call = (action, data) => authenticate(action, data, store, site);
    return {
        calls, profile, get user() { return rows[0]; },
        request() { return call("email-request-confirm", { email }); },
        confirm(enteredPassword = password) {
            return call("identity-confirm", { email, password: enteredPassword, token: "fixture-token", tokenType: "recovery" });
        }
    };
}

test("resend completes a previously consumed signup with a recovery link and the original password", async t => {
    const f = await fixture(t);
    assert.equal((await f.confirm()).status, 400);
    assert.deepEqual(f.calls, []);
    assert.equal((await f.request()).status, 200);
    assert.deepEqual(f.calls, ["POST signup", "POST recover"]);
    assert.equal(f.user.identityMailRequest.kind, "confirm");
    const wrong = await f.confirm("a different registration password");
    assert.equal(wrong.status, 401);
    assert.ok(!f.calls.includes("POST verify"));
    const result = await (await f.confirm()).json();
    assert.ok(result.ok, result.message);
    assert.equal(result.enrollmentToken, undefined);
    assert.equal(f.user.emailVerified, true);
    assert.deepEqual(f.user.totp, { secret: "fixture" });
    assert.equal(f.user.identityMailRequest, undefined);
    assert.equal((await f.confirm()).status, 400);
    assert.equal(f.calls.filter(call => call === "PUT user").length, 1);
});

test("an unrelated signup error cannot trigger a recovery confirmation", async t => {
    const f = await fixture(t, "Signup requires a valid password");
    assert.equal((await f.request()).status, 400);
    assert.deepEqual(f.calls, ["POST signup"]);
    assert.equal(f.user.identityMailRequest, undefined);
});

test("an expired resend or another email action cannot consume a confirmation proof", async t => {
    const f = await fixture(t);
    await f.request();
    const request = f.user.identityMailRequest;
    request.kind = "reset";
    assert.equal((await f.confirm()).status, 400);
    request.kind = "confirm";
    request.expiresAt = Date.now() - 1;
    assert.equal((await f.confirm()).status, 400);
    assert.ok(!f.calls.includes("POST verify"));
});

test("recovery confirmation checks the pinned subject and when the token was issued", async t => {
    const f = await fixture(t);
    await f.request();
    f.profile.id = "different-subject";
    assert.equal((await f.confirm()).status, 400);
    f.profile.id = f.user.identity.subject;
    f.profile.recovery_sent_at = new Date(Date.now() - 3_600_000).toISOString();
    assert.equal((await f.confirm()).status, 400);
    assert.ok(!f.calls.includes("PUT user"));
    assert.equal(f.user.emailVerified, false);
});
