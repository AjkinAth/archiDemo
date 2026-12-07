import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { getStore, setEnvironmentContext } from "@netlify/blobs";
import { BlobsServer } from "@netlify/blobs/server";
import handler from "../netlify/functions/auth.mjs";

const origin = "https://shop.example.test";
const user = { name: "Local tester", email: "tester@example.test", password: "my test coffee password" };

function request(action, body, headers = {}) {
    return handler(new Request(origin + "/auth/" + action, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin, ...headers },
        body: JSON.stringify(body)
    }), { params: { action } });
}

test("Netlify function validates requests before reading the account store", async () => {
    const url = origin + "/auth/login";
    const context = { params: { action: "login" } };
    const wrongMethod = await handler(new Request(url), context);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("Allow"), "POST");
    const cases = [
        ["text/plain", "{}", 415],
        ["application/json", "{", 400],
        ["application/json", JSON.stringify("x".repeat(16384)), 413]
    ];
    for (const [type, body, expected] of cases) {
        const response = await handler(new Request(url, {
            method: "POST", headers: { "Content-Type": type }, body
        }), context);
        assert.equal(response.status, expected);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.equal((await response.json()).ok, false);
    }
});

test("Netlify Blobs persists confirmed accounts, recent sign-in grants and the autofill key", async t => {
    const root = await realpath(tmpdir());
    const temp = await mkdtemp(join(root, "coffee-netlify-"));
    const blobs = new BlobsServer({ directory: temp, token: "local-fixture", logger: () => {} });
    t.after(async () => {
        await blobs.stop();
        const target = await realpath(temp);
        assert.equal(dirname(target), root);
        assert.ok(basename(target).startsWith("coffee-netlify-"));
        await rm(target, { recursive: true, force: true, maxRetries: 3 });
    });
    const { address } = await blobs.start();
    const env = { WEBAUTHN_ORIGIN: origin, RESEND_API_KEY: "local-fixture", EMAIL_FROM: "test@example.test", EMAIL_DELIVERY: "resend" };
    const original = Object.fromEntries([...Object.keys(env), "NETLIFY_BLOBS_CONTEXT"].map(key => [key, process.env[key]]));
    t.after(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    Object.assign(process.env, env);
    setEnvironmentContext({ apiURL: address, edgeURL: address, uncachedEdgeURL: address, siteID: "test", token: "local-fixture" });
    const store = getStore({ name: "auth-accounts", consistency: "strong" });
    const fetchBlobs = globalThis.fetch;
    let confirmation;
    const managedEmail = "managed@example.test";
    let identitySignups = 0;
    t.mock.method(globalThis, "fetch", async (input, options) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.href === origin + "/.netlify/identity/signup") {
            const body = JSON.parse(options.body);
            assert.equal(body.email, managedEmail);
            identitySignups++;
            return Response.json({ id: "c04856b8-8baa-4e4b-ad6e-d447f12cff94", email: managedEmail,
                confirmation_sent_at: new Date().toISOString() });
        }
        if (url.href === "https://api.resend.com/emails") {
            const message = JSON.parse(options.body);
            assert.deepEqual(message.to, [user.email]);
            const link = new URL(message.text.split("\n\n")[1]);
            assert.equal(link.origin, origin);
            confirmation = new URLSearchParams(link.hash.slice(1)).get("token");
            return Response.json({ id: "local-message" });
        }
        assert.equal(url.origin, new URL(address).origin);
        return fetchBlobs(input, options);
    });

    assert.equal((await request("register", [])).status, 400);
    assert.equal((await request("register", user, { Origin: "https://other.example.test" })).status, 403);
    const registration = await request("register", user);
    assert.equal((await registration.json()).confirmationRequired, true);
    assert.ok(confirmation);
    assert.equal((await request("login", user)).status, 403);
    assert.equal((await request("email-use-confirm", { token: confirmation, password: user.password })).status, 200);
    const { enrollmentToken } = await (await request("login", user)).json();
    assert.ok(enrollmentToken);
    assert.equal((await request("mfa-list", { email: user.email })).status, 401);
    const manager = await request("mfa-list", { email: user.email }, { Authorization: "Bearer " + enrollmentToken });
    assert.equal(manager.status, 200);
    assert.deepEqual((await manager.json()).devices, []);

    assert.equal(await store.get("autofill-signing-key"), null);
    const first = await (await request("webauth-autofill-options", {})).json();
    assert.equal(first.rpId, new URL(origin).hostname);
    const key = await store.get("autofill-signing-key");
    assert.match(key, /^[\w-]{43}$/);
    const second = await (await request("webauth-autofill-options", {})).json();
    assert.equal(second.rpId, first.rpId);
    assert.notEqual(second.challenge, first.challenge);
    assert.equal(await store.get("autofill-signing-key"), key);
    const [persisted] = await store.get("users", { type: "json" });
    assert.equal(persisted.emailVerified, true);
    assert.equal(persisted.email, user.email);

    // The production function selects Identity for a new registration even without Resend.
    delete process.env.RESEND_API_KEY;
    delete process.env.EMAIL_FROM;
    const result = await handler(new Request(origin + "/auth/register", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ ...user, email: managedEmail })
    }), { params: { action: "register" }, site: { url: origin } });
    const pending = await result.json();
    assert.equal(result.status, 200, pending.message);
    assert.equal(pending.confirmationRequired, true);
    assert.equal(identitySignups, 1);
    const managed = (await store.get("users", { type: "json" })).find(record => record.email === managedEmail);
    assert.equal(managed.emailVerified, false);
    assert.equal(managed.password, false);
});
