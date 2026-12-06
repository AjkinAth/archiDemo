import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import bcrypt from "bcryptjs";
import { authenticate } from "../backend/auth.js";
import { openLocalStore } from "../backend/local-store.js";
import { validateAccounts } from "../backend/accounts.js";

function database(t, users = []) {
    const dir = mkdtempSync(join(tmpdir(), "coffee-db-test-"));
    const legacy = join(dir, "legacy.json");
    const filename = join(dir, "accounts.sqlite");
    const source = JSON.stringify({ users });
    writeFileSync(legacy, source);
    const connections = [];
    t.after(() => {
        for (const db of connections) db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const open = () => {
        const db = openLocalStore(filename, legacy);
        connections.push(db);
        return db;
    };
    return { open, legacy, source };
}

const user = { name: "Fixture", email: "fixture@example.com", password: false };

test("SQLite imports once, preserves legacy JSON and rejects a stale write from a second connection", t => {
    const { open, legacy, source } = database(t, [user]);
    const a = open(), b = open();
    const before = b.read();
    assert.deepEqual(before.users, [user]);
    assert.ok(a.save([{ ...user, name: "Renamed" }], before.version));
    assert.equal(b.save([], before.version), false);
    assert.equal(open().read().users[0].name, "Renamed");
    assert.equal(readFileSync(legacy, "utf8"), source);
    assert.equal(a.challengeKey(), b.challengeKey());
});

test("conflicting identities and invalid legacy data cannot replace an account snapshot", t => {
    const store = database(t, [user]).open();
    const other = { ...user, email: "other@example.com" };
    const conflicts = [[user, user], null];
    for (const field of ["googleSubject", "appleSubject", "githubSubject"]) {
        conflicts.push([user, other].map(account => ({ ...account, federated: { [field]: "123" } })));
    }
    conflicts.push([{ ...user, devices: [{ credentialID: "AQID" }] },
        { ...other, devices: [{ credentialID: { type: "Buffer", data: [1, 2, 3] } }] }]);
    for (const records of conflicts) {
        assert.throws(() => store.save(records, 0));
        assert.deepEqual(store.read().users, [user]);
    }
    const broken = database(t, [user, user]);
    assert.throws(broken.open);
    assert.equal(readFileSync(broken.legacy, "utf8"), broken.source);
    assert.throws(() => validateAccounts([{ email: "bad" }]));
});

test("registration validates names, addresses, short and multibyte passwords before persistence", async t => {
    const store = database(t).open();
    const valid = { ...user, password: "a twelve character password" };
    for (const body of [null, [], { ...valid, email: "a@@test.org" }, { ...valid, name: " " },
        { ...valid, name: "a".repeat(101) }, { ...valid, password: "short" }, { ...valid, password: "😀".repeat(19) }]) {
        const result = await authenticate("register", body, store);
        assert.equal(result.status, 400);
        assert.ok((await result.json()).message);
    }
    assert.deepEqual(store.read().users, []);
});

test("legacy password sign-in permits management until logout, and repeated failures are limited", async t => {
    const password = "legacy";
    const store = database(t, [{ ...user, password: await bcrypt.hash(password, 4) }]).open();
    const body = { email: user.email.toUpperCase(), password };
    const response = await (await authenticate("login", body, store)).json();
    assert.ok(response.enrollmentToken);
    const context = { authorization: "Bearer " + response.enrollmentToken };
    assert.equal((await authenticate("mfa-list", body, store, context)).status, 200);
    assert.equal((await authenticate("logout", body, store, context)).status, 200);
    assert.equal((await authenticate("mfa-list", body, store, context)).status, 401);
    for (let i = 0; i < 10; i++) {
        assert.equal((await authenticate("login", { ...body, password: "mistyped" }, store)).status, 401);
    }
    assert.equal((await authenticate("login", body, store)).status, 429);
});
