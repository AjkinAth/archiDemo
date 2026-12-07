import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import { accountUpdate, readEmail, signedIn, updateUsers, validateNewPassword } from "./accounts.js";

const invalidLink = "This email link expired or was already used. Request a new email.";
const conflict = "This email identity is already linked to another account. Use your existing sign-in method.";
const waitForMail = "An email was requested recently. Check your inbox or try again in 15 minutes.";
const minute = 60_000;
const timestampTolerance = 1000;
const lifetime = { magic: 15 * minute, reset: 30 * minute, confirm: 60 * minute };

export function legacyEmailEligible(user, kind) {
    if (!user || user.identity) return false;
    if (kind === "magic") return user.emailVerified !== false;
    if (kind === "confirm") return user.emailVerified === false && Boolean(user.password);
    return kind === "reset" && Boolean(user.password);
}

function failure(message, status = 400) {
    return { response: Response.json({ ok: false, message }, { status }) };
}

function subjectUsed(users, user, id) {
    return users.some(other => other !== user &&
        (other.identity?.subject === id || other.identityMailbox?.subject === id));
}

// Keep the app's original credential. A separate Identity account delivers mailbox proofs only.
export async function sendLegacyEmail(store, account, kind, { signup, recover }) {
    if (!legacyEmailEligible(account, kind)) return null;
    const requestId = randomUUID();
    const startedAt = Date.now();
    const reserved = await updateUsers(store, users => {
        const user = users.find(item => item.email === account.email);
        if (!legacyEmailEligible(user, kind)) return { response: null };
        if (user.identityMailbox?.dispatch?.until > Date.now()) return failure(waitForMail, 429);
        const mailbox = user.identityMailbox ?? {};
        const dispatch = { id: requestId, until: Date.now() + minute };
        return accountUpdate(users, user, { ...user, identityMailbox: { ...mailbox, dispatch } }, { user, mailbox });
    });
    if (!reserved || reserved instanceof Response) return reserved;
    const { user, mailbox } = reserved;
    let subject = mailbox.subject;
    let tokenType = mailbox.confirmed ? "recovery" : "signup";
    let deliveryError, sentAt, createdAt;
    try {
        if (tokenType === "signup") {
            try {
                const profile = await signup(user.email, user.name);
                subject = profile.id;
                sentAt = Date.parse(profile.confirmation_sent_at);
                createdAt = Date.parse(profile.created_at);
            } catch (error) {
                // A verified provider token can have been spent before the app finished
                // (for example during an outage). Recover only a previously pinned subject.
                if (!mailbox.subject || error.status !== 409) throw error;
                tokenType = "recovery";
            }
        }
        if (tokenType === "recovery") await recover(user.email);
    } catch (error) {
        deliveryError = error;
    }
    const result = await updateUsers(store, users => {
        const latest = users.find(item => item.email === user.email);
        if (latest?.identityMailbox?.dispatch?.id !== requestId) return { response: null };
        const box = { ...latest.identityMailbox };
        delete box.dispatch;
        const updated = { ...latest, identityMailbox: box };
        if (deliveryError || !legacyEmailEligible(latest, kind)) {
            // A timeout can follow successful delivery. Refuse an ambiguous token.
            if (deliveryError && deliveryError.status !== 429) delete box.pending;
            return accountUpdate(users, latest, updated, null);
        }
        if (typeof subject !== "string" || !subject || subject.length > 255 ||
            (box.subject && box.subject !== subject) || subjectUsed(users, latest, subject)) {
            return accountUpdate(users, latest, updated, failure(conflict, 409).response);
        }
        box.subject = subject;
        // GoTrue can return a successful signup response during its cooldown without
        // issuing a new confirmation email. Keep the existing link's purpose and expiry.
        if (tokenType === "signup") {
            if (!Number.isFinite(sentAt)) {
                delete box.pending;
                return accountUpdate(users, latest, updated, failure("Unable to verify that the email was sent. Try again later.", 503).response);
            }
            const previous = box.lastSignupAt;
            const sameAction = box.pending?.kind === kind && box.pending.tokenType === tokenType;
            // The signup response and the stored profile may have different fractional-second
            // precision. Only rotate when the two possible timestamp ranges are disjoint.
            if (Number.isFinite(previous) && sentAt <= previous + 2 * timestampTolerance) {
                const repeat = sameAction && box.pending.expiresAt > Date.now() &&
                    Math.abs(previous - sentAt) <= timestampTolerance;
                return accountUpdate(users, latest, updated, repeat ? null : failure(waitForMail, 429).response);
            }
            const createdDuringRequest = !mailbox.subject && createdAt >= startedAt &&
                createdAt <= Date.now() + timestampTolerance && Math.abs(createdAt - sentAt) <= timestampTolerance;
            const earliest = sameAction || createdDuringRequest ? startedAt - timestampTolerance : startedAt;
            if (sentAt < earliest || sentAt > Date.now() + timestampTolerance) {
                box.lastSignupAt = sentAt;
                delete box.pending;
                return accountUpdate(users, latest, updated, failure(waitForMail, 429).response);
            }
            box.lastSignupAt = sentAt;
        }
        const acceptedAt = Date.now();
        box.pending = { kind, tokenType, startedAt, acceptedAt, expiresAt: (sentAt ?? acceptedAt) + lifetime[kind] };
        return accountUpdate(users, latest, updated, null);
    });
    if (deliveryError) throw deliveryError;
    return result;
}

export async function legacyConfirmationProof(store, email, password) {
    return updateUsers(store, async users => {
        const user = users.find(item => item.email === readEmail(email));
        if (!legacyEmailEligible(user, "confirm") || user.identityMailbox?.pending?.kind !== "confirm" ||
            user.identityMailbox.pending.expiresAt <= Date.now()) return failure(invalidLink);
        const attempts = user.passwordAttempts?.until > Date.now() ? user.passwordAttempts : null;
        if (attempts?.count >= 10) return failure("Too many attempts. Try again in ten minutes.", 429);
        if (typeof password === "string" && password && Buffer.byteLength(password) <= 72 &&
            await bcrypt.compare(password, user.password)) return { response: null };
        const passwordAttempts = { count: (attempts?.count ?? 0) + 1, until: attempts?.until ?? Date.now() + 10 * minute };
        return accountUpdate(users, user, { ...user, passwordAttempts },
            failure("Enter the password chosen at registration, or request a password reset.").response);
    });
}

// The caller obtains this profile from the provider after redeeming the email token.
// The matching intent is consumed in the same commit as the sign-in or password change.
export async function completeLegacyEmail(store, kind, profile, body, tokenType) {
    const email = readEmail(profile?.email);
    if (!email || typeof profile?.id !== "string" || !profile.id ||
        !Number.isFinite(Date.parse(profile.confirmed_at))) return failure(invalidLink).response;
    let newHash;
    return updateUsers(store, async users => {
        const user = users.find(item => item.email === email);
        const mailbox = user?.identityMailbox;
        const pending = mailbox?.pending;
        if (!legacyEmailEligible(user, kind) || mailbox?.subject !== profile.id ||
            subjectUsed(users, user, profile.id) || mailbox.dispatch?.until > Date.now() ||
            pending?.kind !== kind || pending.tokenType !== tokenType || pending.expiresAt <= Date.now()) return failure(invalidLink);
        const issuedAt = Date.parse(tokenType === "signup" ? profile.confirmation_sent_at : profile.recovery_sent_at);
        if (!Number.isFinite(issuedAt)) return failure(invalidLink);
        if (tokenType === "signup") {
            if (!Number.isFinite(mailbox.lastSignupAt) || Math.abs(issuedAt - mailbox.lastSignupAt) > timestampTolerance) {
                return failure(invalidLink);
            }
        } else if (issuedAt < pending.startedAt - 5000 || issuedAt > pending.acceptedAt + 5000) {
            return failure(invalidLink);
        }
        const updated = { ...user, emailVerified: true, identityMailbox: { subject: profile.id, confirmed: true } };
        if (kind === "magic") {
            return signedIn(users, user, updated, { ok: true, email: user.email, name: user.name });
        }
        if (kind === "confirm") {
            if (readEmail(body.email) !== email || typeof body.password !== "string" || !body.password ||
                Buffer.byteLength(body.password) > 72 || !await bcrypt.compare(body.password, user.password)) return failure(invalidLink);
            delete updated.passwordAttempts;
            return accountUpdate(users, user, updated, Response.json({ ok: true, message: "Email confirmed. You can now sign in." }));
        }
        const message = validateNewPassword(body.password);
        if (message) return failure(message);
        newHash ??= await bcrypt.hash(body.password, 10);
        updated.password = newHash;
        delete updated.passwordAttempts;
        updated.enrollmentGrants = [];
        updated.webAuthnChallenges = {};
        updated.mfaTickets = [];
        updated.pendingTotp = null;
        updated.emailLinks = [];
        return accountUpdate(users, user, updated, Response.json({ ok: true, message: "Your password was changed. Sign in with your new password." }));
    });
}
