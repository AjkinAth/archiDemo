import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { accountUpdate, readEmail, signedIn, updateUsers, validateNewPassword } from "./accounts.js";

const minute = 60_000;
const links = {
    confirm: { subject: "Confirm your Coffee Masters email", minutes: 60 },
    reset: { subject: "Reset your Coffee Masters password", minutes: 15 },
    magic: { subject: "Sign in to Coffee Masters", minutes: 10 }
};
const requestMessage = "If this address is eligible, check your inbox and spam folder. You can request another email in a minute.";
const registrationMessage = "Check your inbox to confirm your email before signing in. You can request another confirmation from the login page.";
let previewDirectory;

function reply(payload, status = 200) {
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

function digest(value) {
    return createHash("sha256").update(value).digest("base64url");
}

function deliveryConfig(context) {
    const env = context.env ?? process.env;
    const allowed = context.allowedOrigins ?? [];
    const origin = allowed.includes(context.origin) ? context.origin : allowed[0];
    if (!origin) return null;
    const url = new URL(origin);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!(url.protocol === "https:" || (local && url.protocol === "http:"))) return null;
    if (env.EMAIL_DELIVERY === "preview") {
        if (!local || env.NETLIFY || env.NODE_ENV === "production") return null;
        return { origin: url.origin, preview: true };
    }
    if (!env.RESEND_API_KEY || !env.EMAIL_FROM) return null;
    return { origin: url.origin, from: env.EMAIL_FROM, key: env.RESEND_API_KEY };
}

async function sendLink(config, kind, email, token) {
    const link = new URL("/login", config.origin);
    link.hash = new URLSearchParams({ "email-action": kind, token }).toString();
    const { subject, minutes } = links[kind];
    const text = `${subject}\n\n${link.href}\n\nThis link expires in ${minutes} minutes. If you did not request it, you can ignore this email.`;
    if (config.preview) {
        previewDirectory ??= mkdtemp(join(tmpdir(), "coffee-masters-mail-")).then(directory => {
            console.info("Local email preview directory:", directory);
            return directory;
        }).catch(error => { previewDirectory = undefined; throw error; });
        await writeFile(join(await previewDirectory, randomBytes(12).toString("hex") + ".txt"),
            `To: ${email}\n${text}\n`, { flag: "wx", mode: 0o600 });
        return;
    }

    const body = JSON.stringify({ from: config.from, to: [email], subject, text });
    const headers = {
        Authorization: `Bearer ${config.key}`, "Content-Type": "application/json",
        "Idempotency-Key": digest(token)
    };
    for (let attempt = 0; attempt < 2; attempt++) {
        let response;
        try {
            response = await fetch("https://api.resend.com/emails", {
                method: "POST", headers, body, signal: AbortSignal.timeout(3500)
            });
        } catch {
            // A timeout can follow acceptance by the provider. Retry the identical message.
        }
        if (response?.ok) return;
        if (response && response.status < 500 && response.status !== 429) break;
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 300));
    }
    throw new Error("Email delivery failed");
}

function eligible(user, kind) {
    if (!user) return false;
    if (kind === "confirm") return user.emailVerified === false && Boolean(user.password);
    if (kind === "reset") return Boolean(user.password);
    return user.emailVerified !== false;
}

export function canEmailSignIn(account, context = {}) {
    if (context.identityOrigin && context.allowedOrigins?.includes(context.identityOrigin)) {
        return account?.emailVerified === true && Boolean(account.identity?.subject || account.identityMailbox?.confirmed);
    }
    return eligible(account, "magic") && Boolean(deliveryConfig(context));
}

async function issue(kind, email, store, context, registration) {
    const config = deliveryConfig(context);
    if (!config) return reply({ ok: false, message: "Email delivery is unavailable. Please try again later." }, 503);
    const token = randomBytes(32).toString("base64url");
    const tokenDigest = digest(token);
    const result = await updateUsers(store, users => {
        const existing = users.find(user => user.email === email);
        const account = existing ?? registration;
        if (!eligible(account, kind)) return { response: false };
        const now = Date.now();
        const active = (account.emailLinks ?? []).filter(link => link.expiresAt > now);
        const sameKind = active.filter(link => link.kind === kind);
        if (sameKind.some(link => link.sentAt > now - minute)) return { response: false };
        // Keep a small delivery overlap so reordered mail does not invalidate a newer request.
        const emailLinks = active.filter(link => link.kind !== kind).concat(sameKind.slice(-2), {
            kind, digest: tokenDigest, sentAt: now, expiresAt: now + links[kind].minutes * minute
        });
        return accountUpdate(users, existing, { ...account, emailLinks }, true);
    });
    if (result instanceof Response) return result;
    if (result) {
        try {
            await sendLink(config, kind, email, token);
        } catch {
            console.error("Email delivery failed for", kind);
            // The provider may have accepted the timed-out call. Keep the link valid,
            // while letting the mailbox owner request another delivery immediately.
            await updateUsers(store, users => {
                const user = users.find(account => account.email === email);
                if (!user?.emailLinks?.some(link => link.digest === tokenDigest)) return { response: false };
                const emailLinks = user.emailLinks.map(link =>
                    link.digest === tokenDigest ? { ...link, sentAt: 0 } : link);
                return accountUpdate(users, user, { ...user, emailLinks }, true);
            });
            if (registration) {
                return reply({ ok: false, message: "We could not deliver your confirmation email. Retry registration or request a new confirmation email from login." }, 503);
            }
        }
    }
    return reply(registration
        ? { ok: true, confirmationRequired: true, message: registrationMessage }
        : { ok: true, message: requestMessage });
}

export function registerWithConfirmation(account, store, context) {
    return issue("confirm", account.email, store, context, { ...account, emailVerified: false });
}

function invalidLink() {
    return reply({ ok: false, message: "This link has expired or was already used. Request a new email." }, 400);
}

async function consume(kind, body, store) {
    if (typeof body?.token !== "string" || !/^[\w-]{43}$/.test(body.token)) return invalidLink();
    const password = body.password;
    if (kind === "confirm" && (typeof password !== "string" || !password || Buffer.byteLength(password) > 72)) {
        return reply({ ok: false, message: "Enter a password of at most 72 UTF-8 bytes." }, 400);
    }
    if (kind === "reset") {
        const message = validateNewPassword(password);
        if (message) return reply({ ok: false, message }, 400);
    }
    const tokenDigest = digest(body.token);
    let newHash;
    return updateUsers(store, async users => {
        const now = Date.now();
        const user = users.find(account => account.emailLinks?.some(link =>
            link.kind === kind && link.digest === tokenDigest && link.expiresAt > now));
        if (!eligible(user, kind)) return { response: invalidLink() };
        const account = { ...user, emailLinks: user.emailLinks.filter(link =>
            link.kind !== kind && link.expiresAt > now) };
        if (kind === "magic") {
            account.emailVerified = true;
            return signedIn(users, user, account, { ok: true, name: user.name, email: user.email });
        }
        if (kind === "confirm" && !await bcrypt.compare(password, user.password)) {
            return { response: reply({ ok: false, message: "Enter the password you chose at registration, or request a password reset." }, 400) };
        }
        account.emailVerified = true;
        if (kind === "reset") {
            newHash ??= await bcrypt.hash(password, 10);
            account.password = newHash;
            delete account.passwordAttempts;
            account.enrollmentGrants = [];
            account.webAuthnChallenges = {};
            account.mfaTickets = [];
            account.pendingTotp = null;
            account.emailLinks = [];
            if (account.identityMailbox) {
                const { subject, confirmed } = account.identityMailbox;
                account.identityMailbox = { subject, confirmed };
            }
        }
        const message = kind === "confirm" ? "Email confirmed. You can now sign in." : "Your password was changed. Sign in with your new password.";
        return accountUpdate(users, user, account, reply({ ok: true, message }));
    });
}

export function emailAuth(action, body, store, context = {}) {
    const route = /^email-(request|use)-(confirm|reset|magic)$/.exec(action);
    if (!route) return reply({ ok: false, message: "Unknown email action." }, 404);
    const [, operation, kind] = route;
    if (operation === "use") return consume(kind, body, store);
    const email = readEmail(body?.email);
    if (!email) return reply({ ok: false, message: "Enter a valid email address." }, 400);
    return issue(kind, email, store, context);
}
