import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { signedIn, updateUsers } from "../backend/accounts.js";
import { manageMfa } from "../backend/mfa.js";

const email = "test@example.com";
const env = { MFA_ENCRYPTION_KEY: randomBytes(32).toString("base64") };

function fixture(fields = {}) {
    let rows = [{ email, name: "Test", password: "example-hash", ...fields }];
    const store = {
        read() { return { users: rows, version: rows }; },
        save(next, version) {
            if (version !== rows) return false;
            rows = next;
            return true;
        }
    };
    async function signIn() {
        const result = await updateUsers(store, users => {
            const user = users[0];
            return signedIn(users, user, user, { ok: true, email, name: user.name });
        });
        return result.json();
    }
    async function call(action, body, token, config = env) {
        const result = await manageMfa("mfa-" + action, { email, ...body }, store,
            { env: config, authorization: token && "Bearer " + token });
        return { status: result.status, ...await result.json() };
    }
    return { call, signIn, account: () => rows[0] };
}

// Emulate the authenticator app from the manual setup key.
function codeFor(secret) {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bits = [...secret].map(ch => alphabet.indexOf(ch).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/[01]{8}/g).map(byte => parseInt(byte, 2)));
    const step = Buffer.alloc(8);
    step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const hash = createHmac("sha1", key).update(step).digest();
    const offset = hash.at(-1) & 0x0f;
    return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function enroll(f) {
    const { enrollmentToken } = await f.signIn();
    const setup = await f.call("totp-start", {}, enrollmentToken);
    assert.equal(setup.ok, true);
    assert.equal(setup.secret.length, 32);
    assert.equal(new URL(setup.uri).searchParams.get("secret"), setup.secret);
    assert.ok(!JSON.stringify(f.account()).includes(setup.secret));
    const result = await f.call("totp-confirm", { code: codeFor(setup.secret) }, enrollmentToken);
    assert.equal(result.ok, true);
    assert.equal(result.recoveryCodes.length, 8);
    assert.ok(!JSON.stringify(f.account()).includes(result.recoveryCodes[0]));
    return { enrollmentToken, secret: setup.secret, codes: result.recoveryCodes };
}

test("enrollment requires recent authentication and configured encrypted storage", async () => {
    const f = fixture();
    assert.equal((await f.call("totp-start", {})).status, 401);
    const { enrollmentToken } = await f.signIn();
    assert.equal((await f.call("totp-start", {}, enrollmentToken, { MFA_ENCRYPTION_KEY: "" })).status, 503);
    await f.call("totp-start", {}, enrollmentToken);
    assert.equal((await f.call("totp-confirm", { code: "incorrect" }, enrollmentToken)).ok, false);
    assert.equal(f.account().totp, undefined);
});

test("the setup code is consumed and a fresh code completes exactly one sign-in", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_792_000_000_000 });
    const f = fixture();
    const { secret } = await enroll(f);
    const { ticket, mfaRequired, enrollmentToken } = await f.signIn();
    assert.equal(mfaRequired, true);
    assert.equal(enrollmentToken, undefined);
    assert.equal((await f.call("verify", { ticket, code: codeFor(secret) })).ok, false);
    t.mock.timers.tick(30_000);
    const request = { ticket, code: codeFor(secret) };
    const results = await Promise.all([f.call("verify", request), f.call("verify", request)]);
    assert.equal(results.filter(result => result.ok && result.enrollmentToken).length, 1);
    const fresh = await f.signIn();
    assert.equal((await f.call("verify", { ticket: fresh.ticket, code: request.code })).ok, false);
    t.mock.timers.tick(301_000);
    assert.equal((await f.call("verify", { ticket: fresh.ticket, code: codeFor(secret) })).status, 401);
});

test("multiple sign-in attempts share a limit and single-use recovery codes can be replaced", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_792_000_000_000 });
    const f = fixture();
    const { codes } = await enroll(f);
    for (let i = 0; i < 5; i++) {
        const { ticket } = await f.signIn();
        const result = await f.call("verify", { ticket, code: "incorrect" });
        assert.equal(result.status, i === 4 ? 429 : 400);
    }
    let { ticket } = await f.signIn();
    assert.equal((await f.call("verify", { ticket, code: codes[0] })).status, 429);
    t.mock.timers.tick(301_000);
    ticket = (await f.signIn()).ticket;
    const { enrollmentToken } = await f.call("verify", { ticket, code: codes[0] }, null, { MFA_ENCRYPTION_KEY: "" });
    assert.ok(enrollmentToken);
    assert.equal((await f.call("list", {}, enrollmentToken)).recoveryRemaining, 7);
    ticket = (await f.signIn()).ticket;
    assert.equal((await f.call("verify", { ticket, code: codes[0] })).ok, false);
    const renewed = await f.call("recovery-renew", {}, enrollmentToken);
    assert.equal(renewed.recoveryCodes.length, 8);
    assert.equal((await f.call("verify", { ticket, code: codes[1] })).ok, false);
    assert.equal((await f.call("totp-disable", {}, enrollmentToken)).ok, true);
    assert.equal((await f.signIn()).ok, true);
});

test("manager handles legacy passkey IDs, validates names and preserves a primary sign-in", async () => {
    const device = { credentialID: { type: "Buffer", data: [1, 2, 3] } };
    const f = fixture({ devices: [device], password: false });
    const { enrollmentToken } = await f.signIn();
    assert.equal((await f.call("list", {})).status, 401);
    const { devices } = await f.call("list", {}, enrollmentToken);
    assert.deepEqual(devices, [{ id: "AQID", name: "Passkey 1" }]);
    assert.equal((await f.call("rename", { id: "AQID", name: "    " }, enrollmentToken)).ok, false);
    assert.equal((await f.call("rename", { id: "AQID", name: "Phone" }, enrollmentToken)).ok, true);
    assert.equal((await f.call("list", {}, enrollmentToken)).devices[0].name, "Phone");
    assert.equal((await f.call("remove", { id: "AQID" }, enrollmentToken)).status, 409);

    const withProvider = fixture({ devices: [device], password: false, federated: { googleSubject: "1234" } });
    const providerToken = (await withProvider.signIn()).enrollmentToken;
    assert.equal((await withProvider.call("remove", { id: "AQID" }, providerToken)).ok, true);
    assert.equal(withProvider.account().webauthn, false);
});
