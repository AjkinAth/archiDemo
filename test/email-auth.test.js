import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { emailAuth, registerWithConfirmation } from "../backend/email-auth.js";

const email = "sam@example.test";
const password = "coffee and cinnamon";
const origin = "https://shop.example.test";
const context = { allowedOrigins: [origin], env: { RESEND_API_KEY: "test", EMAIL_FROM: "test@example.test" } };

function fixture(t) {
    let users = [];
    const store = {
        read() { return { users, version: users }; },
        save(next, version) {
            if (version !== users) return false;
            users = next;
            return true;
        }
    };
    const mail = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        assert.equal(url, "https://api.resend.com/emails");
        const message = JSON.parse(options.body);
        const link = new URL(message.text.split("\n\n")[1]);
        assert.equal(link.origin, origin);
        assert.equal(link.pathname, "/login");
        assert.deepEqual(message.to, [email]);
        const params = new URLSearchParams(link.hash.slice(1));
        mail.push({ kind: params.get("email-action"), token: params.get("token") });
        return Response.json({ id: "queued" });
    });
    const call = async (action, body) => (await emailAuth(action, body, store, context)).json();
    return { store, mail, call, users: () => users };
}

test("registration verification, email sign-in and password reset use one-time mailbox proofs", async t => {
    const { mail, store, call, users } = fixture(t);
    const registration = await registerWithConfirmation({
        email, name: "Sam", password: await bcrypt.hash(password, 4)
    }, store, { ...context, origin: "https://other.example.test" });
    assert.equal((await registration.json()).confirmationRequired, true);
    assert.equal(users()[0].emailVerified, false);
    assert.equal(mail[0].kind, "confirm");
    const token = mail[0].token;
    assert.ok(!JSON.stringify(users()).includes(token));
    await call("email-request-magic", { email });
    await call("email-request-confirm", { email });
    assert.equal(mail.length, 1);
    assert.equal((await call("email-use-confirm", { token, password: "incorrect" })).ok, false);
    assert.equal((await call("email-use-confirm", { token, password })).ok, true);
    assert.equal(users()[0].emailVerified, true);
    assert.equal((await call("email-use-confirm", { token, password })).ok, false);

    await call("email-request-magic", { email });
    assert.equal(mail.at(-1).kind, "magic");
    const assertion = { token: mail.at(-1).token };
    const results = await Promise.all([call("email-use-magic", assertion), call("email-use-magic", assertion)]);
    assert.equal(results.filter(result => result.ok && result.enrollmentToken).length, 1);
    assert.equal(users()[0].enrollmentGrants.length, 1);

    await call("email-request-reset", { email });
    const newPassword = "another coffee password";
    const reset = { token: mail.at(-1).token, password: newPassword };
    assert.equal((await call("email-use-reset", { ...reset, password: "short" })).ok, false);
    assert.equal((await call("email-use-reset", reset)).ok, true);
    assert.equal((await call("email-use-reset", reset)).ok, false);
    assert.deepEqual(users()[0].enrollmentGrants, []);
    assert.deepEqual(users()[0].emailLinks, []);
    assert.equal(await bcrypt.compare(newPassword, users()[0].password), true);
});

test("mailbox login honors TOTP and password recovery preserves enrolled factors", async t => {
    const { users, store, call, mail } = fixture(t);
    const enrolled = { secret: "test-only" };
    store.save([{ email, name: "Sam", password: await bcrypt.hash(password, 4), totp: enrolled }], users());
    const known = await call("email-request-magic", { email });
    const unknown = await call("email-request-magic", { email: "other@example.test" });
    assert.deepEqual(known, unknown);
    assert.equal(mail.length, 1);
    const verify = await call("email-use-magic", { token: mail[0].token });
    assert.equal(verify.mfaRequired, true);
    assert.equal(verify.enrollmentToken, undefined);
    assert.equal(users()[0].mfaTickets.length, 1);

    await call("email-request-reset", { email });
    assert.equal((await call("email-use-reset", { token: mail.at(-1).token, password })).ok, true);
    assert.deepEqual(users()[0].totp, enrolled);
    assert.deepEqual(users()[0].mfaTickets, []);
});

test("link purposes and expiration are enforced and hosted preview delivery is rejected", async t => {
    const { users, store, call, mail } = fixture(t);
    store.save([{ email, name: "Sam", password: false, emailVerified: true }], users());
    await call("email-request-magic", { email });
    const token = mail[0].token;
    assert.equal((await call("email-use-reset", { token, password })).ok, false);
    const [user] = users();
    store.save([{ ...user, emailLinks: [{ ...user.emailLinks[0], expiresAt: Date.now() - 1 }] }], users());
    assert.equal((await call("email-use-magic", { token })).ok, false);
    const unavailable = await emailAuth("email-request-magic", { email }, store, {
        ...context, env: { EMAIL_DELIVERY: "preview" }
    });
    assert.equal(unavailable.status, 503);
});

test("registration reports provider failure, retries use an idempotency key and resend can recover", async t => {
    const { users, store, mail, call } = fixture(t);
    const deliver = globalThis.fetch;
    const attempts = [];
    t.mock.method(console, "error", () => {});
    const unavailable = t.mock.method(globalThis, "fetch", async (_url, options) => {
        attempts.push(options.headers["Idempotency-Key"]);
        return new Response(null, { status: 503 });
    });
    const response = await registerWithConfirmation({ name: "Sam", email, password: await bcrypt.hash(password, 4) }, store, context);
    assert.equal(response.status, 503);
    assert.equal((await response.json()).ok, false);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
    assert.equal(users()[0].emailVerified, false);
    unavailable.mock.mockImplementation(deliver);
    assert.equal((await call("email-request-confirm", { email })).ok, true);
    assert.equal(mail[0].kind, "confirm");
    assert.equal((await call("email-use-confirm", { token: mail[0].token, password })).ok, true);
});
