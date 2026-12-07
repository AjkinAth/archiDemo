import { createHash, randomBytes } from "node:crypto";
import { requireMfa } from "./mfa.js";

export function readEmail(value) {
    if (typeof value !== "string") return null;
    const email = value.trim().toLowerCase();
    if (email.length > 254 || /[\s\p{Cc}]/u.test(email)) return null;
    const [local, domain, extra] = email.split("@");
    if (!local || local.length > 64 || !domain || extra !== undefined) return null;
    if (!/^[\w.!#$%&'*+/=?^`{|}~-]+$/.test(local) || /^\.|\.$|\.\./.test(local)) return null;
    return domain.split(".").every(label => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(label)) ? email : null;
}

export function validateNewPassword(raw) {
    if (typeof raw !== "string" || [...raw].length < 12) return "Use at least 12 characters for your password.";
    if (Buffer.byteLength(raw, "utf8") > 72) return "Use a password of 72 UTF-8 bytes or fewer.";
    return null;
}

export function validateAccounts(users) {
    if (!Array.isArray(users)) throw new Error("Invalid account collection");
    const keys = new Set();
    function unique(type, id) {
        const key = type + ":" + id;
        if (!id || keys.has(key)) throw new Error("Invalid or duplicate account identifier");
        keys.add(key);
    }
    for (const account of users) {
        if (!account || typeof account.name !== "string" || !account.name.trim() ||
            typeof account.email !== "string" || account.email !== account.email.trim().toLowerCase() ||
            !/^[^\s@]+@[^\s@]+$/.test(account.email)) throw new Error("Invalid account record");
        unique("email", account.email);
        if (account.identity) {
            if (typeof account.identity.subject !== "string" || account.password !== false) {
                throw new Error("Invalid managed identity");
            }
            unique("netlify", account.identity.subject);
        }
        if (account.identityMailbox?.subject) {
            if (account.identity || typeof account.identityMailbox.subject !== "string") throw new Error("Invalid mailbox identity");
            unique("netlify", account.identityMailbox.subject);
        }
        for (const field of ["googleSubject", "appleSubject", "githubSubject"]) {
            if (account.federated?.[field]) unique(field, account.federated[field]);
        }
        for (const device of account.devices ?? []) {
            const id = device.credentialID;
            unique("passkey", typeof id === "string" ? id : Buffer.from(id?.data ?? id).toString("base64url"));
        }
    }
    return users;
}

// Retry against the latest snapshot when another request commits first.
export async function updateUsers(store, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const { users, version } = await store.read();
        const result = await change(users);
        if (!result.users || await store.save(validateAccounts(result.users), version)) return result.response;
    }
    return Response.json({ ok: false, message: "Please try again." }, { status: 503 });
}

export function accountUpdate(users, previous, account, response) {
    return {
        users: previous ? users.map(user => user === previous ? account : user) : [...users, account],
        response
    };
}

function tokenDigest(token) {
    return createHash("sha256").update(token).digest("base64url");
}

export function enrollmentGrant(user, authorization) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
    if (!token) return undefined;
    const digest = tokenDigest(token);
    return user?.enrollmentGrants?.find(grant => grant.digest === digest && grant.expiresAt > Date.now());
}

export function signedIn(users, previous, account, payload, { mfaVerified = false } = {}) {
    if (account.totp && !mfaVerified) return requireMfa(users, previous, account);
    // A verified sign-in authorizes adding a passkey to this account for ten minutes.
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const grants = (account.enrollmentGrants ?? []).filter(grant => grant.expiresAt > now).slice(-7);
    grants.push({ digest: tokenDigest(token), expiresAt: now + 10 * 60_000 });
    const response = Response.json({ ...payload, enrollmentToken: token }, {
        headers: { "Cache-Control": "no-store" }
    });
    return accountUpdate(users, previous, { ...account, enrollmentGrants: grants }, response);
}
