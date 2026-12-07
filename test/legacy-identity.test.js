import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { completeLegacyEmail, legacyConfirmationProof, sendLegacyEmail } from "../backend/legacy-identity.js";

const email = "original@example.test";
const password = "original local password";
const subject = "subject-for-the-original-account";
const profile = { id: subject, email, confirmed_at: new Date().toISOString() };

async function fixture(fields = {}, additional = []) {
    let rows = [{ email, name: "Original user", password: await bcrypt.hash(password, 4), ...fields }, ...additional];
    const issued = {};
    const calls = [];
    const store = {
        read() { return { users: rows, version: rows }; },
        save(users, version) {
            if (version !== rows) return false;
            rows = users;
            return true;
        }
    };
    const sender = {
        async signup(address) {
            calls.push(["signup", address]);
            return { id: subject, confirmation_sent_at: new Date().toISOString() };
        },
        async recover(address) { calls.push(["recover", address]); }
    };
    return {
        store, calls, sender,
        account: () => rows[0],
        request: (kind, transport = sender) => sendLegacyEmail(store, rows[0], kind, {
            async signup(...args) {
                const profile = await transport.signup(...args);
                issued.confirmation_sent_at = profile.confirmation_sent_at;
                return profile;
            },
            async recover(address) {
                await transport.recover(address);
                issued.recovery_sent_at = new Date().toISOString();
            }
        }),
        async finish(kind, tokenType, body = {}, verified = { ...profile, ...issued }) {
            const response = await completeLegacyEmail(store, kind, verified, body, tokenType);
            return { status: response.status, ...await response.json() };
        }
    };
}

test("legacy mailbox sign-in preserves existing passwords, provider subjects and the app MFA gate", async () => {
    const f = await fixture({ federated: { googleSubject: "already-linked" }, totp: { secret: "encrypted", recovery: [] } });
    const hash = f.account().password;
    await f.request("magic");
    assert.deepEqual(f.calls, [["signup", email]]);
    assert.equal((await f.finish("magic", "recovery")).ok, false);
    assert.equal((await f.finish("magic", "signup", {}, { ...profile, id: "different" })).ok, false);
    assert.equal((await f.finish("magic", "signup", {}, { ...profile, confirmation_sent_at: "2000-01-01" })).ok, false);
    assert.equal((await f.finish("reset", "signup", { password: "wrong operation" })).ok, false);
    const [a, b] = await Promise.all([f.finish("magic", "signup"), f.finish("magic", "signup")]);
    assert.equal([a, b].filter(result => result.mfaRequired && !result.enrollmentToken).length, 1);
    assert.equal(f.account().password, hash);
    assert.equal(f.account().federated.googleSubject, "already-linked");
    assert.equal(f.account().identity, undefined);
    assert.deepEqual(f.account().identityMailbox, { subject, confirmed: true });

    await f.request("reset");
    assert.deepEqual(f.calls.at(-1), ["recover", email]);
    const replacement = "replacement local password";
    assert.equal((await f.finish("reset", "recovery", { password: replacement })).ok, true);
    assert.ok(await bcrypt.compare(replacement, f.account().password));
    assert.deepEqual(f.account().mfaTickets, []);
    assert.equal(f.account().totp.secret, "encrypted");
});

test("resending an old pending registration requires original password and never creates a session", async () => {
    const f = await fixture({ emailVerified: false });
    const hash = f.account().password;
    await f.request("magic");
    assert.deepEqual(f.calls, []);
    await f.request("confirm");
    assert.deepEqual(f.calls, [["signup", email]]);
    assert.equal((await legacyConfirmationProof(f.store, email, "incorrect secret")).status, 400);
    assert.equal(await legacyConfirmationProof(f.store, email, password), null);
    assert.equal((await f.finish("confirm", "signup", { email, password: "wrong" })).ok, false);
    const confirmed = await f.finish("confirm", "signup", { email, password });
    assert.ok(confirmed.ok && !confirmed.enrollmentToken);
    assert.equal(f.account().password, hash);
    assert.equal(f.account().emailVerified, true);
});

test("social-only accounts can sign in by email without acquiring a password", async () => {
    const f = await fixture({ emailVerified: true, password: false, federated: { githubSubject: "git-user" } });
    await f.request("reset");
    await f.request("confirm");
    assert.deepEqual(f.calls, []);
    await f.request("magic");
    const response = await f.finish("magic", "signup");
    assert.ok(response.enrollmentToken && response.ok);
    assert.equal(f.account().password, false);
    await f.request("magic");
    assert.deepEqual(f.calls.at(-1), ["recover", email]);
    assert.ok((await f.finish("magic", "recovery")).ok);
});

test("Identity mailbox setup rejects collisions with a managed login and resumes a previously pinned signup via recovery", async () => {
    const collision = await fixture({}, [
        { name: "Another", email: "other@example.test", identity: { subject }, password: false }
    ]);
    assert.equal((await collision.request("magic")).status, 409);
    assert.equal(collision.account().identityMailbox?.subject, undefined);

    const f = await fixture({ identityMailbox: { subject } });
    const duplicate = Object.assign(new Error("Already confirmed"), { status: 409 });
    await f.request("magic", { ...f.sender, async signup() { throw duplicate; } });
    assert.deepEqual(f.calls, [["recover", email]]);
    assert.equal((await f.finish("magic", "signup")).ok, false);
    assert.ok((await f.finish("magic", "recovery")).ok);
});

test("a failed delivery does not consume an outstanding intent or leave a send in progress", async () => {
    const f = await fixture();
    await f.request("magic");
    const pending = f.account().identityMailbox.pending;
    const error = Object.assign(new Error("Provider throttled"), { status: 429 });
    await assert.rejects(() => f.request("reset", { ...f.sender, async signup() { throw error; } }), error);
    assert.deepEqual(f.account().identityMailbox.pending, pending);
    assert.equal(f.account().identityMailbox.dispatch, undefined);
    assert.ok((await f.finish("magic", "signup")).ok);
});

test("a throttled Identity signup response cannot change an outstanding link's action or extend its expiry", async () => {
    const f = await fixture();
    let response;
    const sender = { ...f.sender, async signup() {
        return response ??= { id: subject, confirmation_sent_at: new Date().toISOString() };
    } };
    assert.equal(await f.request("reset", sender), null);
    const pending = { ...f.account().identityMailbox.pending };
    assert.equal((await f.request("magic", sender)).status, 429);
    assert.deepEqual(f.account().identityMailbox.pending, pending);
    assert.equal(await f.request("reset", sender), null);
    assert.deepEqual(f.account().identityMailbox.pending, pending);
    assert.equal((await f.finish("magic", "signup")).ok, false);
    assert.equal((await f.finish("reset", "signup", { password: "my intentional new password" })).ok, true);
});

test("legacy confirmation handles whole-second timestamps for a freshly created provider account", async t => {
    const now = 1_800_000_000_731;
    t.mock.method(Date, "now", () => now);
    const f = await fixture({ emailVerified: false });
    const wholeSecond = new Date(now - 731).toISOString();
    const fractional = new Date(now).toISOString();
    const sender = { ...f.sender, async signup() {
        return { id: subject, created_at: fractional, confirmation_sent_at: wholeSecond };
    } };
    assert.equal(await f.request("confirm", sender), null);
    const body = { email, password };
    assert.equal((await f.finish("confirm", "signup", body,
        { ...profile, confirmation_sent_at: new Date(now - 1732).toISOString() })).ok, false);
    assert.equal((await f.finish("confirm", "signup", body, { ...profile, confirmation_sent_at: fractional })).ok, true);

    const old = await fixture();
    const unrelated = { ...old.sender, async signup() {
        return { id: subject, created_at: new Date(now - 86_400_000).toISOString(), confirmation_sent_at: wholeSecond };
    } };
    assert.equal((await old.request("magic", unrelated)).status, 429);
    assert.equal(old.account().identityMailbox.pending, undefined);
});

test("overlapping timestamp ranges never assign an existing link to a different action", async t => {
    const start = 1_800_000_000_000;
    let now = start;
    let sent = start;
    t.mock.method(Date, "now", () => now);
    const f = await fixture();
    const sender = { ...f.sender, async signup() {
        return { id: subject, confirmation_sent_at: new Date(sent).toISOString() };
    } };
    assert.equal(await f.request("magic", sender), null);
    const original = { ...f.account().identityMailbox.pending };
    now += 80_000;
    sent = start + 799;
    assert.equal((await f.request("reset", sender)).status, 429);
    assert.deepEqual(f.account().identityMailbox.pending, original);
    assert.equal(await f.request("magic", sender), null);
    assert.deepEqual(f.account().identityMailbox.pending, original);
    sent = now - 700;
    assert.equal(await f.request("magic", sender), null);
    assert.ok(f.account().identityMailbox.pending.expiresAt > original.expiresAt);
    now += 80_000;
    sent = now;
    assert.equal(await f.request("reset", sender), null);
    const body = { password: "my intentional new password" };
    assert.equal((await f.finish("reset", "signup", body,
        { ...profile, confirmation_sent_at: new Date(start).toISOString() })).ok, false);
    assert.ok((await f.finish("reset", "signup", body)).ok);
});
