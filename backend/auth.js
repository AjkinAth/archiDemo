import bcrypt from "bcryptjs";
import { OAuth2Client } from "google-auth-library";
import { accountUpdate, enrollmentGrant, readEmail, signedIn, updateUsers, validateNewPassword } from "./accounts.js";
import { webAuthn } from "./webauthn.js";
import { registerWithConfirmation, emailAuth } from "./email-auth.js";
import { manageMfa } from "./mfa.js";
import { oauth } from "./oauth.js";
import { identityAction } from "./identity.js";

const googleClientId = "223291512749-i2vrrhhn5cigghvujpv81j8m2jhgksit.apps.googleusercontent.com";
const googleClient = new OAuth2Client(googleClientId);
const passwordCost = 10;
const dummyHash = bcrypt.hash("unused password", passwordCost);
const invalidData = { ok: false, message: "Data is invalid" };

function readCredentials(body) {
    const email = readEmail(body?.email);
    const password = body?.password;
    if (!email || typeof password !== "string" || !password || Buffer.byteLength(password, "utf8") > 72) return null;
    return { email, password };
}

async function authOptions(body, store) {
    const email = readEmail(body?.email);
    if (!email) return Response.json(invalidData, { status: 400 });

    const { users } = await store.read();
    const user = users.find(account => account.email === email);
    const options = { password: true, google: user?.federated?.google };
    if (user?.webauthn != null) {
        options.webauthn = Array.isArray(user.webauthn) ? user.webauthn.length > 0 : Boolean(user.webauthn);
    }
    return Response.json(options);
}

async function googleLogin(body, store) {
    const credential = body?.credential;
    if (typeof credential !== "string" || !credential) return Response.json(invalidData, { status: 400 });

    let profile;
    try {
        const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: googleClientId });
        profile = ticket.getPayload();
    } catch {
        return Response.json(invalidData, { status: 401 });
    }
    if (!profile?.sub || !profile.email || profile.email_verified !== true) {
        return Response.json(invalidData, { status: 401 });
    }

    const email = readEmail(profile.email);
    if (!email) return Response.json(invalidData, { status: 401 });
    return updateUsers(store, users => {
        const bySubject = users.find(user => user.federated?.googleSubject === profile.sub);
        const byEmail = users.find(user => user.email === email);
        if (byEmail && byEmail !== bySubject &&
            (bySubject || byEmail.emailVerified !== true || byEmail.federated?.googleSubject || !(email.endsWith("@gmail.com") || profile.hd))) {
            return { response: Response.json({ ok: false, message: "Use the existing sign-in method for this account." }, { status: 409 }) };
        }
        const existing = bySubject ?? byEmail;
        const name = ([profile.given_name, profile.family_name].filter(Boolean).join(" ") || profile.name || email).slice(0, 100);
        const account = {
            password: false,
            ...existing,
            email: existing?.email ?? email,
            name,
            emailVerified: true,
            federated: { ...existing?.federated, google: profile.aud, googleSubject: profile.sub }
        };
        return signedIn(users, existing, account, { ok: true, name, email: account.email });
    });
}

export async function authenticate(action, body, store, context = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ ok: false, message: "Expected a JSON object." }, { status: 400 });
    }
    if (context.origin && !context.allowedOrigins?.includes(context.origin)) {
        return Response.json({ ok: false, message: "Unrecognized sign-in origin." }, { status: 403 });
    }
    if (["identity-confirm", "identity-reset", "identity-magic",
        "email-request-confirm", "email-request-reset", "email-request-magic"].includes(action)) {
        const managed = await identityAction(action, body, store, context);
        if (managed) return managed;
    }
    if (action.startsWith("email-")) return emailAuth(action, body, store, context);
    if (action.startsWith("oauth-")) return oauth(action, body, store, context);
    if (action.startsWith("mfa-")) return manageMfa(action, body, store, context);
    if (action.startsWith("webauth-")) return webAuthn(action, body, store, context);
    if (action === "auth-options") return authOptions(body, store);
    if (action === "google" || action === "login-google") return googleLogin(body, store);
    if (action === "logout") {
        return updateUsers(store, users => {
            const user = users.find(account => account.email === readEmail(body.email));
            const grant = enrollmentGrant(user, context.authorization);
            const response = Response.json({ ok: true });
            if (!grant) return { response };
            const enrollmentGrants = user.enrollmentGrants.filter(item => item !== grant);
            return accountUpdate(users, user, { ...user, enrollmentGrants }, response);
        });
    }
    if (action !== "login" && action !== "register") {
        return Response.json({ ok: false, message: "Unknown authentication action." }, { status: 404 });
    }
    if (action === "register") {
        const email = readEmail(body.email);
        const name = typeof body.name === "string" ? body.name.trim() : "";
        const message = !email ? "Enter a valid email address." :
            !name || name.length > 100 || /\p{Cc}/u.test(name) ? "Enter a name of 1 to 100 characters." :
            validateNewPassword(body.password);
        if (message) return Response.json({ ok: false, message }, { status: 400 });
        const managed = await identityAction("register", { email, name, password: body.password }, store, context);
        if (managed) return managed;
        const password = await bcrypt.hash(body.password, passwordCost);
        return registerWithConfirmation({ name, email, password }, store, context);
    }
    const credentials = readCredentials(body);
    if (!credentials) return Response.json(invalidData, { status: 400 });
    const { email, password } = credentials;
    const managed = await identityAction("login", credentials, store, context);
    if (managed) return managed;

    return updateUsers(store, async users => {
        const user = users.find(account => account.email === email);
        const recent = user?.passwordAttempts?.until > Date.now() ? user.passwordAttempts : null;
        if (recent?.count >= 10) {
            return { response: Response.json({ ok: false, message: "Too many sign-in attempts. Try again in 10 minutes or use an email link." }, { status: 429 }) };
        }
        const matches = await bcrypt.compare(password, user?.password || await dummyHash);
        if (!user?.password || !matches) {
            const response = Response.json({ ok: false, message: "The email or password is incorrect." }, { status: 401 });
            if (!user?.password) return { response };
            const passwordAttempts = { count: (recent?.count ?? 0) + 1, until: recent?.until ?? Date.now() + 600_000 };
            return accountUpdate(users, user, { ...user, passwordAttempts }, response);
        }
        if (user.emailVerified === false) {
            return { response: Response.json({ ok: false, message: "Confirm your email before signing in. You can request a new confirmation email." }, { status: 403 }) };
        }
        const account = { ...user };
        delete account.passwordAttempts;
        return signedIn(users, user, account, { ok: true, email, name: user.name });
    });
}
