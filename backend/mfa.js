import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { accountUpdate, enrollmentGrant, readEmail, signedIn, updateUsers } from "./accounts.js";
import { canEmailSignIn } from "./email-auth.js";
import { canOAuthSignIn } from "./oauth-config.js";

const issuer = "The Daily Grind";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const lifetime = 5 * 60_000;
const attemptLimit = 5;

function json(data, status = 200) {
    return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

function failure(message, status = 400) {
    return { response: json({ ok: false, message }, status) };
}

function digest(value) {
    return createHash("sha256").update(value).digest("base64url");
}

function encryptionKey(context) {
    const encoded = context.env?.MFA_ENCRYPTION_KEY ?? process.env.MFA_ENCRYPTION_KEY;
    if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return null;
    return Buffer.from(encoded, "base64");
}

function encrypt(secret, key) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

function decrypt(value, key) {
    const data = Buffer.from(value, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
}

function base32(bytes) {
    let bits = 0, value = 0, result = "";
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            result += alphabet[(value >>> bits) & 31];
        }
    }
    if (bits) result += alphabet[(value << (5 - bits)) & 31];
    return result;
}

// RFC 6238 with the SHA-1, six-digit, 30-second settings used by authenticator apps.
function matchingStep(secret, code, lastStep = -1) {
    if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
    const current = Math.floor(Date.now() / 30_000);
    for (const step of [current, current - 1, current + 1]) {
        if (step <= lastStep) continue;
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step));
        const mac = createHmac("sha1", secret).update(counter).digest();
        const number = (mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1_000_000;
        if (timingSafeEqual(Buffer.from(String(number).padStart(6, "0")), Buffer.from(code))) return step;
    }
    return null;
}

function makeRecoveryCodes() {
    return Array.from({ length: 8 }, () => base32(randomBytes(10)).match(/.{4}/g).join("-"));
}

function recoveryDigest(code) {
    return digest(code.replaceAll("-", "").toUpperCase());
}

// Called only after verification of a primary sign-in method.
export function requireMfa(users, previous, account) {
    const ticket = randomBytes(32).toString("base64url");
    const now = Date.now();
    const tickets = (account.mfaTickets ?? []).filter(item => item.expiresAt > now).slice(-3);
    tickets.push({ digest: digest(ticket), expiresAt: now + lifetime });
    return accountUpdate(users, previous, { ...account, mfaTickets: tickets },
        json({ ok: false, mfaRequired: true, email: account.email, ticket }));
}

function verifyLogin(users, user, body, key) {
    const now = Date.now();
    const hash = typeof body.ticket === "string" && /^[\w-]{43}$/.test(body.ticket) && digest(body.ticket);
    const ticket = user?.mfaTickets?.find(item => item.digest === hash && item.expiresAt > now);
    if (!ticket || !user.totp) return failure("This sign-in attempt has expired. Sign in again.", 401);

    const attempts = user.mfaFailures?.until > now ? user.mfaFailures : { count: 0, until: now + lifetime };
    const locked = () => json({ ok: false, message: "Too many attempts. Try signing in again in five minutes." }, 429);
    if (attempts.count >= attemptLimit) return { response: locked() };

    const { code } = body;
    let totp = null;
    if (typeof code === "string" && /^\d{6}$/.test(code)) {
        if (!key) return failure("Authenticator codes are unavailable. Use a recovery code.", 503);
        let secret;
        try {
            secret = decrypt(user.totp.secret, key);
        } catch {
            return failure("Authenticator codes are unavailable. Use a recovery code.", 503);
        }
        const step = matchingStep(secret, code, user.totp.lastStep);
        if (step !== null) totp = { ...user.totp, lastStep: step };
    } else if (typeof code === "string" && /^(?:[A-Z2-7]{4}-?){3}[A-Z2-7]{4}$/i.test(code)) {
        const hash = recoveryDigest(code);
        if (user.totp.recovery.includes(hash)) {
            totp = { ...user.totp, recovery: user.totp.recovery.filter(item => item !== hash) };
        }
    }
    if (!totp) {
        const count = attempts.count + 1;
        const response = count >= attemptLimit ? locked() :
            json({ ok: false, message: "Use a fresh authenticator code or an unused recovery code." }, 400);
        return accountUpdate(users, user, { ...user, mfaFailures: { ...attempts, count } }, response);
    }
    return signedIn(users, user, { ...user, totp, mfaTickets: [], mfaFailures: null },
        { ok: true, email: user.email, name: user.name }, { mfaVerified: true });
}

function deviceID(device) {
    const value = device.credentialID;
    return Buffer.from(value?.data ?? value, typeof value === "string" ? "base64url" : undefined).toString("base64url");
}

function deviceList(user) {
    return (user.devices ?? []).map((device, i) => ({
        id: deviceID(device), name: device.name || `Passkey ${i + 1}`, rpID: device.rpID
    }));
}

function changeDevice(action, users, user, body, grant, context) {
    const devices = user.devices ?? [];
    const device = devices.find(item => deviceID(item) === body.id);
    if (!device) return failure("This passkey is no longer registered.", 404);
    let updated;
    if (action === "mfa-rename") {
        const name = typeof body.name === "string" && body.name.trim();
        if (!name || name.length > 64 || /[\p{Cc}\p{Cf}]/u.test(name)) return failure("Enter a passkey name of 1–64 visible characters.");
        updated = devices.map(item => item === device ? { ...item, name } : item);
    } else {
        updated = devices.filter(item => item !== device);
        const alternative = (user.password && user.emailVerified !== false) ||
            (user.identity && user.emailVerified === true && context.identityOrigin) ||
            user.federated?.googleSubject || canOAuthSignIn(user, context) ||
            (user.emailVerified === true && canEmailSignIn(user, context)) ||
            updated.some(item => !item.rpID || item.rpID === device.rpID);
        if (!alternative) return failure("Add another sign-in method before removing this passkey.", 409);
    }
    const account = { ...user, devices: updated, webauthn: updated.length > 0 };
    if (action === "mfa-remove") {
        account.enrollmentGrants = [grant];
        account.webAuthnChallenges = {};
    }
    return accountUpdate(users, user, account, json({ ok: true }));
}

function startSetup(users, user, grant, key) {
    if (user.totp) return failure("An authenticator app is already enabled.", 409);
    if (!key) return failure("Authenticator app setup is unavailable. Try again later.", 503);
    const bytes = randomBytes(20);
    const secret = base32(bytes);
    const label = encodeURIComponent(issuer) + ":" + encodeURIComponent(user.email);
    const uri = `otpauth://totp/${label}?${new URLSearchParams({ issuer, secret, algorithm: "SHA1", digits: "6", period: "30" })}`;
    const pendingTotp = { secret: encrypt(bytes, key), grant: grant.digest, expiresAt: Date.now() + lifetime, attempts: 0 };
    return accountUpdate(users, user, { ...user, pendingTotp }, json({ ok: true, secret, uri }));
}

function confirmSetup(users, user, grant, key, code) {
    const pending = user.pendingTotp;
    if (user.totp || !pending || pending.grant !== grant.digest || pending.expiresAt <= Date.now()) {
        return failure("Start authenticator setup again.", 409);
    }
    if (!key) return failure("Authenticator app setup is unavailable. Try again later.", 503);
    let secret;
    try {
        secret = decrypt(pending.secret, key);
    } catch {
        return failure("Start authenticator setup again.", 409);
    }
    const step = matchingStep(secret, code);
    if (step === null) {
        const attempts = pending.attempts + 1;
        const pendingTotp = attempts >= attemptLimit ? null : { ...pending, attempts };
        const message = pendingTotp ? "Enter the current six-digit code from your app." : "Start authenticator setup again.";
        return accountUpdate(users, user, { ...user, pendingTotp }, json({ ok: false, message }, 400));
    }
    const recoveryCodes = makeRecoveryCodes();
    const totp = { secret: pending.secret, lastStep: step, recovery: recoveryCodes.map(recoveryDigest) };
    return accountUpdate(users, user, { ...user, totp, pendingTotp: null, enrollmentGrants: [grant],
        webAuthnChallenges: {}, mfaTickets: [], mfaFailures: null }, json({ ok: true, recoveryCodes }));
}

export async function manageMfa(action, body, store, context = {}) {
    const email = readEmail(body?.email);
    if (!email) return failure("Enter a valid email address.").response;
    const key = encryptionKey(context);
    return updateUsers(store, users => {
        const user = users.find(account => account.email === email);
        if (action === "mfa-verify") return verifyLogin(users, user, body, key);
        const grant = enrollmentGrant(user, context.authorization);
        if (!grant) return failure("Sign in again to manage your authentication methods.", 401);
        switch (action) {
        case "mfa-list":
            return { response: json({ ok: true, devices: deviceList(user),
                totpEnabled: Boolean(user.totp), recoveryRemaining: user.totp?.recovery.length ?? 0 }) };
        case "mfa-rename":
        case "mfa-remove":
            return changeDevice(action, users, user, body, grant, context);
        case "mfa-totp-start":
            return startSetup(users, user, grant, key);
        case "mfa-totp-confirm":
            return confirmSetup(users, user, grant, key, body.code);
        case "mfa-totp-disable":
            return accountUpdate(users, user, { ...user, totp: null, pendingTotp: null, mfaTickets: [],
                mfaFailures: null, enrollmentGrants: [grant], webAuthnChallenges: {} }, json({ ok: true }));
        case "mfa-recovery-renew": {
            if (!user.totp) return failure("Enable an authenticator app first.", 409);
            const recoveryCodes = makeRecoveryCodes();
            const totp = { ...user.totp, recovery: recoveryCodes.map(recoveryDigest) };
            return accountUpdate(users, user, { ...user, totp }, json({ ok: true, recoveryCodes }));
        }
        default:
            return failure("Unknown authentication action.", 404);
        }
    });
}
