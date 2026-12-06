import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { validateAccounts } from "./accounts.js";

// Keep the legacy JSON as a backup. Import and initialize once, under a write lock.
export function openLocalStore(filename, legacyFile) {
    closeSync(openSync(filename, "a", 0o600));
    const db = new DatabaseSync(filename);
    try {
        db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN IMMEDIATE");
        db.exec(`CREATE TABLE IF NOT EXISTS accounts (
            id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL,
            records TEXT NOT NULL CHECK(json_valid(records)), challenge_key TEXT NOT NULL)`);
        if (!db.prepare("SELECT id FROM accounts").get()) {
            let users = [];
            try {
                users = JSON.parse(readFileSync(legacyFile, "utf8")).users;
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            db.prepare("INSERT INTO accounts VALUES (1, 0, ?, ?)").run(
                JSON.stringify(validateAccounts(users)), randomBytes(32).toString("base64url")
            );
        }
        db.exec("COMMIT");
    } catch (error) {
        db.close();
        throw error;
    }
    return {
        read() {
            const { records, version } = db.prepare("SELECT records, version FROM accounts WHERE id=1").get();
            return { users: validateAccounts(JSON.parse(records)), version };
        },
        save(users, version) {
            return db.prepare("UPDATE accounts SET records=?, version=version+1 WHERE id=1 AND version=?")
                .run(JSON.stringify(validateAccounts(users)), version).changes === 1;
        },
        challengeKey() {
            return db.prepare("SELECT challenge_key FROM accounts WHERE id=1").get().challenge_key;
        },
        close() { db.close(); }
    };
}
