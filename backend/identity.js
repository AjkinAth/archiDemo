import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { accountUpdate, readEmail, signedIn, updateUsers, validateNewPassword } from "./accounts.js";
import { completeLegacyEmail, legacyConfirmationProof, legacyEmailEligible, sendLegacyEmail } from "./legacy-identity.js";

const checkInbox = "Check your inbox and spam folder for a confirmation email. If you already have an account, sign in or request a password reset.";
const resetReceipt = "If this address has a password account, check your inbox and spam folder. Open the latest message and choose Reset password. Allow 15 minutes before requesting another.";
const confirmReceipt = "If your registration is awaiting confirmation, check your inbox and spam folder. Netlify may label the email as password recovery. Open the latest message, choose Confirm your email and enter your original registration password.";
const invalidLink = "Check that the email address and action match your request. If they do, this link may have expired or already been used. Request a fresh email and open the newest message.";
const wrongPassword = "The email or password is incorrect.";
const retryReset = "Request a new password reset email to finish setting your password.";
const magicReceipt = "If this address is eligible, check your inbox and spam folder. Netlify may label the email as password recovery or confirmation. Open it and choose Sign in with this link. Your password stays the same.";
const signInLifetime = 15 * 60_000;

function reply(payload, status = 200) {
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

class IdentityError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}

async function provider(origin, path, { method = "POST", data, token, emailFlow } = {}) {
    const form = data instanceof URLSearchParams;
    const headers = { Accept: "application/json" };
    if (data) headers["Content-Type"] = form ? "application/x-www-form-urlencoded" : "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    if (emailFlow) headers.Referer = origin + "/login?email_flow=" + emailFlow;
    let response, body;
    try {
        response = await fetch(origin + "/.netlify/identity" + path, {
            method, headers, body: form ? data : JSON.stringify(data),
            redirect: "error", signal: AbortSignal.timeout(8000)
        });
        if (response.ok && path !== "/recover") body = await response.json();
    } catch {
        throw new IdentityError(503, "The email sign-in service is temporarily unavailable.");
    }
    if (response.status === 429) throw new IdentityError(429, "Too many requests. Please wait before trying again.");
    if (!response.ok) {
        if (path === "/verify" && [400, 401, 403, 404, 422].includes(response.status)) throw new IdentityError(400, invalidLink);
        if (path === "/token" && [400, 401, 403, 422].includes(response.status)) throw new IdentityError(401, wrongPassword);
        if (path === "/signup" && [400, 422].includes(response.status)) {
            const details = await response.json().catch(() => null);
            if (response.status === 400 && details?.msg === "A user with this email address has already been registered") {
                throw new IdentityError(409, "Unable to register this address. Try signing in or requesting a password reset.");
            }
            throw new IdentityError(400, "The email service could not accept this registration. Check the email address and try again.");
        }
        throw new IdentityError(503, "The email sign-in service is temporarily unavailable.");
    }
    return body;
}

function validSubject(subject) {
    return typeof subject === "string" && subject.length > 0 && subject.length <= 255;
}

async function signup(origin, email, name, emailFlow = "confirm") {
    // The chosen password can only become active after the mailbox owner opens the link.
    const randomPassword = randomBytes(32).toString("base64url");
    const profile = await provider(origin, "/signup", { emailFlow, data: { email, password: randomPassword, data: { full_name: name } } });
    if (!validSubject(profile?.id) || readEmail(profile.email) !== email || profile.confirmed_at) {
        throw new IdentityError(503, "Email confirmation could not be started. Please try again later.");
    }
    return profile;
}

async function register(store, origin, { email, name, password }, existing) {
    const response = reply({ ok: true, confirmationRequired: true, message: checkInbox });
    if (existing && (!existing.identity || existing.emailVerified !== false)) return response;
    const { id: subject } = await signup(origin, email, existing?.name ?? name);
    if (existing) {
        if (existing.identity.subject !== subject) throw new IdentityError(409, "Sign in with the existing method for this account.");
        return response;
    }
    const pendingPassword = await bcrypt.hash(password, 10);
    return updateUsers(store, users => {
        if (users.some(user => user.email === email || user.identity?.subject === subject)) return { response };
        return accountUpdate(users, null, { email, name, password: false, emailVerified: false,
            identity: { subject, pendingPassword } }, response);
    });
}

async function userFromSession(origin, session) {
    const token = session?.access_token;
    if (typeof token !== "string" || !token) throw new IdentityError(503, "The sign-in service returned an incomplete response.");
    const user = await provider(origin, "/user", { method: "GET", token });
    if (!validSubject(user?.id) || !readEmail(user.email) || !Number.isFinite(Date.parse(user.confirmed_at))) {
        throw new IdentityError(403, "Confirm your email before signing in.");
    }
    return user;
}

function matches(user, profile) {
    return user?.identity?.subject === profile.id && user.email === readEmail(profile.email);
}

function rateLimited() {
    return reply({ ok: false, message: "Too many attempts. Please try again in 10 minutes." }, 429);
}

function recentAttempts(user) {
    return user?.passwordAttempts?.until > Date.now() ? user.passwordAttempts : null;
}

function recordFailure(store, account) {
    return updateUsers(store, users => {
        const user = users.find(user => user.identity?.subject === account.identity.subject);
        const response = reply({ ok: false, message: wrongPassword }, 401);
        if (!user || user.identity.revision !== account.identity.revision) return { response };
        const recent = recentAttempts(user);
        if (recent?.count >= 10) return { response: rateLimited() };
        const passwordAttempts = { count: (recent?.count ?? 0) + 1, until: recent?.until ?? Date.now() + 600_000 };
        return accountUpdate(users, user, { ...user, passwordAttempts }, response);
    });
}

async function pendingProof(store, user, password) {
    if (recentAttempts(user)?.count >= 10) return rateLimited();
    if (!user?.identity?.pendingPassword || !await bcrypt.compare(password, user.identity.pendingPassword)) {
        return user?.identity ? recordFailure(store, user) : reply({ ok: false, message: wrongPassword }, 401);
    }
    return null;
}

function recoveryConfirmation(user) {
    const request = user?.identityMailRequest;
    return user?.emailVerified === false && validSubject(user.identity?.subject) && request?.kind === "confirm" &&
        request.revision === user.identity.revision && request.expiresAt > Date.now() &&
        Number.isFinite(request.startedAt) && Number.isFinite(request.acceptedAt) &&
        !(user.identity.changingUntil > Date.now() || user.identityMailDispatch?.expiresAt > Date.now());
}

async function login(store, origin, account, password) {
    if (account.identity.changingUntil > Date.now()) {
        return reply({ ok: false, message: "Your password is being updated. Please try again shortly." }, 409);
    }
    if (recentAttempts(account)?.count >= 10) return rateLimited();
    if (account.emailVerified !== true) {
        const error = await pendingProof(store, account, password);
        return error ?? reply({ ok: false, message: "Confirm your email before signing in. If the link was already used, request another confirmation email." }, 403);
    }
    let session;
    try {
        session = await provider(origin, "/token", { data: new URLSearchParams({
            grant_type: "password", username: account.email, password
        }) });
    } catch (error) {
        if (error.status === 401) return recordFailure(store, account);
        throw error;
    }
    const profile = await userFromSession(origin, session);
    return updateUsers(store, users => {
        const user = users.find(item => item.email === account.email);
        if (!matches(user, profile) || !user.emailVerified || user.identity.revision !== account.identity.revision) {
            return { response: reply({ ok: false, message: "Your sign-in details changed. Please sign in again." }, 401) };
        }
        const updated = { ...user };
        delete updated.passwordAttempts;
        return signedIn(users, user, updated, { ok: true, email: user.email, name: user.name });
    });
}

function canSubmitEmailAction(account, kind, tokenType) {
    if (!account) return false;
    const now = Date.now();
    if (!account.identity) {
        const box = account.identityMailbox;
        const pending = box?.pending;
        return legacyEmailEligible(account, kind) && box?.subject && !(box.dispatch?.until > now) &&
            pending?.kind === kind && pending.tokenType === tokenType && pending.expiresAt > now;
    }
    if (account.identity.changingUntil > now || account.identityMailDispatch?.expiresAt > now) return false;
    if (kind === "confirm" && tokenType === "signup") return account.emailVerified === false;
    if (tokenType !== "recovery") return false;
    if ((kind === "magic" && !account.emailVerified) || (kind === "confirm" && account.emailVerified !== false)) return false;
    const intent = account.identityMailRequest;
    // Older password reset emails predate stored intents. Their native recovery token
    // still expires at Netlify, and can only be used here to reset a managed password.
    if (!intent) return kind === "reset";
    return intent.kind === kind && intent.revision === account.identity.revision &&
        (kind === "reset" || intent.expiresAt > now);
}

async function finish(store, origin, body, kind, initial) {
    const { token, password } = body;
    const confirmation = kind === "confirm";
    const tokenType = body.tokenType ?? (confirmation ? "signup" : "recovery");
    if (!["signup", "recovery"].includes(tokenType)) throw new IdentityError(400, invalidLink);
    if (typeof token !== "string" || token.length > 2048 || !/^[\w.~-]+$/.test(token)) {
        throw new IdentityError(400, invalidLink);
    }
    // Netlify spends a token as soon as /verify succeeds. Catch a mistyped
    // address or mismatched form while the user can still correct it.
    const enteredEmail = readEmail(body.email);
    if (kind === "reset" || (confirmation && initial?.identity)) {
        const message = validateNewPassword(password);
        if (message) throw new IdentityError(400, message);
    }
    if (!canSubmitEmailAction(initial, kind, tokenType)) throw new IdentityError(400, invalidLink);
    if (confirmation) {
        if (!initial || initial.emailVerified !== false) throw new IdentityError(400, invalidLink);
        if (initial.identity && tokenType === "recovery" && !recoveryConfirmation(initial)) throw new IdentityError(400, invalidLink);
        const invalid = initial.identity ? await pendingProof(store, initial, password)
            : await legacyConfirmationProof(store, initial.email, password);
        if (invalid) return invalid;
    }
    const session = await provider(origin, "/verify", { data: { type: tokenType, token } });
    const profile = await userFromSession(origin, session);
    const email = readEmail(profile.email);
    const account = (await store.read()).users.find(user => user.email === email);
    if (enteredEmail !== email) throw new IdentityError(400, invalidLink);
    if (account && !account.identity) return completeLegacyEmail(store, kind, profile, body, tokenType);
    if (!confirmation && tokenType !== "recovery") throw new IdentityError(400, invalidLink);
    if (!matches(account, profile) || (confirmation && (!matches(initial, profile) || account.emailVerified !== false))) {
        throw new IdentityError(400, invalidLink);
    }
    const recoveryConfirm = confirmation && tokenType === "recovery";
    if (recoveryConfirm) {
        const request = initial.identityMailRequest;
        const issuedAt = Date.parse(profile.recovery_sent_at);
        if (!Number.isFinite(issuedAt) || issuedAt < request.startedAt - 5000 || issuedAt > request.acceptedAt + 5000) {
            throw new IdentityError(400, invalidLink);
        }
    }
    if (kind === "magic") {
        return updateUsers(store, users => {
            const user = users.find(item => item.email === email);
            const intent = user?.identityMailRequest;
            if (!matches(user, profile) || !user.emailVerified || user.identity.changingUntil > Date.now() ||
                user.identityMailDispatch?.expiresAt > Date.now() || intent?.kind !== "magic" ||
                intent.expiresAt <= Date.now() || intent.revision !== user.identity.revision) {
                return { response: reply({ ok: false, message: "Request a new email sign-in link and open the latest message." }, 400) };
            }
            const updated = { ...user };
            delete updated.identityMailRequest;
            return signedIn(users, user, updated, { ok: true, name: user.name, email });
        });
    }

    // Revoke outstanding grants before changing a credential at the external provider.
    // A partial failure can be retried with a fresh recovery email.
    const revision = randomUUID();
    const prepared = await updateUsers(store, users => {
        const user = users.find(item => item.email === email);
        if (!matches(user, profile) || user.identity.revision !== account.identity.revision || user.identity.changingUntil > Date.now() ||
            (confirmation && user.emailVerified !== false) || (recoveryConfirm &&
                (!recoveryConfirmation(user) || user.identityMailRequest.id !== initial.identityMailRequest.id)) ||
            (!confirmation && (user.identityMailDispatch?.expiresAt > Date.now() ||
                (user.identityMailRequest && user.identityMailRequest.kind !== "reset")))) {
            return { response: reply({ ok: false, message: retryReset }, 409) };
        }
        const updated = { ...user, identity: { ...user.identity, revision, changingUntil: Date.now() + 60_000 }, emailLinks: [], enrollmentGrants: [],
            webAuthnChallenges: {}, mfaTickets: [], pendingTotp: null };
        delete updated.identityMailRequest;
        delete updated.identityMailDispatch;
        return accountUpdate(users, user, updated, true);
    });
    if (prepared !== true) return prepared;
    try {
        await provider(origin, "/user", { method: "PUT", data: { password }, token: session.access_token });
    } catch {
        throw new IdentityError(503, retryReset);
    }
    return updateUsers(store, users => {
        const user = users.find(item => item.email === email);
        if (!matches(user, profile) || user.identity.revision !== revision) {
            return { response: reply({ ok: false, message: retryReset }, 409) };
        }
        const updated = { ...user, identity: { subject: profile.id, revision: randomUUID() }, emailVerified: true,
            enrollmentGrants: [], webAuthnChallenges: {}, mfaTickets: [], pendingTotp: null, emailLinks: [] };
        delete updated.passwordAttempts;
        return accountUpdate(users, user, updated, reply({ ok: true, message: confirmation ?
            "Email confirmed. You can now sign in." : "Your password was changed. Sign in with your new password." }));
    });
}

// Recovery and sign-in share Netlify's recovery email template. Publish the
// requested action only after Netlify accepts the message; a throttled resend
// must leave the previous link usable for its original purpose.
async function requestRecovery(store, account, kind, deliver) {
    const id = randomUUID();
    const revision = account.identity.revision;
    const startedAt = Date.now();
    const ready = await updateUsers(store, users => {
        const user = users.find(item => item.email === account.email);
        if (user?.identity?.subject !== account.identity.subject || user.identity.revision !== revision ||
            user.identity.changingUntil > Date.now() || user.identityMailDispatch?.expiresAt > Date.now() ||
            (kind === "confirm" && (user.emailVerified !== false || !user.identity.pendingPassword))) {
            return { response: reply({ ok: false, message: "Another request is in progress. Try again shortly." }, 429) };
        }
        return accountUpdate(users, user, { ...user, identityMailDispatch: { id, expiresAt: Date.now() + 30_000 } }, true);
    });
    if (ready !== true) return ready;
    let deliveryError;
    try {
        await deliver(account.email);
    } catch (error) {
        deliveryError = error;
    }
    const saved = await updateUsers(store, users => {
        const user = users.find(item => item.email === account.email);
        if (user?.identityMailDispatch?.id !== id) return { response: false };
        const updated = { ...user };
        delete updated.identityMailDispatch;
        if (!deliveryError) {
            const acceptedAt = Date.now();
            updated.identityMailRequest = { id, kind, revision, startedAt, acceptedAt, expiresAt: acceptedAt + signInLifetime };
        }
        else if (deliveryError.status !== 429) updated.identityMailRequest = { kind: "retry" };
        return accountUpdate(users, user, updated, true);
    });
    if (deliveryError) throw deliveryError;
    if (saved !== true) throw new IdentityError(503, "Request a fresh email link and try again.");
    return null;
}

// Outside the hosted Identity origin, Express keeps its configured mail delivery.
export async function identityAction(action, body, store, context) {
    const origin = context.identityOrigin;
    if (!origin || !context.allowedOrigins?.includes(origin) || !origin.startsWith("https://")) return null;
    const email = readEmail(body.email);
    try {
        if (!email) return action.startsWith("identity-") ? reply({ ok: false, message: "Enter the email address that received this link." }, 400) : null;
        const user = (await store.read()).users.find(account => account.email === email);
        if (action === "identity-reset" || action === "identity-magic") return await finish(store, origin, body, action.slice(9), user);
        if (action === "register") return await register(store, origin, { ...body, email }, user);
        if (action === "identity-confirm") return await finish(store, origin, body, "confirm", user);
        if (action === "login") return user?.identity ? await login(store, origin, user, body.password) : null;
        const kind = action.slice("email-request-".length);
        const recover = email => provider(origin, "/recover", { data: { email }, emailFlow: kind });
        let error;
        if (user?.identity) {
            if (kind === "confirm" && user.emailVerified === false) {
                let subject;
                try {
                    ({ id: subject } = await signup(origin, email, user.name));
                } catch (signupError) {
                    if (signupError.status !== 409 || !validSubject(user.identity.subject) || !user.identity.pendingPassword) throw signupError;
                    // The mailbox may already have consumed the signup token while the app was unavailable.
                    error = await requestRecovery(store, user, kind, recover);
                }
                if (subject && subject !== user.identity.subject) throw new IdentityError(409, "Unable to resend the confirmation for this account.");
            } else if (kind === "reset" || (kind === "magic" && user.emailVerified === true)) {
                error = await requestRecovery(store, user, kind, recover);
            }
        } else if (user && legacyEmailEligible(user, kind)) {
            error = await sendLegacyEmail(store, user, kind, {
                signup: (email, name) => signup(origin, email, name, kind), recover
            });
        }
        const receipts = { magic: magicReceipt, reset: resetReceipt, confirm: confirmReceipt };
        return error ?? reply({ ok: true, message: receipts[kind] });
    } catch (error) {
        if (error instanceof IdentityError) {
            if (error.message === invalidLink) return reply({ ok: false, checkEmailAction: true, message: invalidLink }, error.status);
            return reply({ ok: false, message: error.message }, error.status);
        }
        throw error;
    }
}
