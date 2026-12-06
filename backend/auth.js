import bcrypt from "bcryptjs";
import { OAuth2Client } from "google-auth-library";

const googleClientId = "223291512749-i2vrrhhn5cigghvujpv81j8m2jhgksit.apps.googleusercontent.com";
const googleClient = new OAuth2Client(googleClientId);
const passwordCost = 10;
const dummyHash = bcrypt.hash("unused password", passwordCost);
const invalidData = { ok: false, message: "Data is invalid" };

function readCredentials(body) {
    const { email, password } = body ?? {};
    if (typeof email !== "string" || typeof password !== "string") return null;

    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(normalizedEmail)) return null;
    if (!password || Buffer.byteLength(password, "utf8") > 72) return null;

    return { email: normalizedEmail, password };
}

// Each write is conditional on the snapshot used to decide the account change.
async function updateUsers(store, change) {
    for (let attempt = 0; attempt < 5; attempt++) {
        const { users, version } = await store.read();
        const result = change(users);
        if (!result.users || await store.save(result.users, version)) return result.response;
    }
    return Response.json({ ok: false, message: "Please try again." }, { status: 503 });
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

    const email = profile.email.trim().toLowerCase();
    return updateUsers(store, users => {
        const bySubject = users.find(user => user.federated?.googleSubject === profile.sub);
        const byEmail = users.find(user => user.email === email);
        if (byEmail && byEmail !== bySubject &&
            (bySubject || byEmail.federated?.googleSubject || !(email.endsWith("@gmail.com") || profile.hd))) {
            return { response: Response.json({ ok: false, message: "Use the existing sign-in method for this account." }, { status: 409 }) };
        }
        const existing = bySubject ?? byEmail;
        const name = [profile.given_name, profile.family_name].filter(Boolean).join(" ") || profile.name || email;
        const account = {
            password: false,
            ...existing,
            email,
            name,
            federated: { ...existing?.federated, google: profile.aud, googleSubject: profile.sub }
        };
        return {
            users: existing ? users.map(user => user === existing ? account : user) : [...users, account],
            response: Response.json({ ok: true, name, email })
        };
    });
}

export async function authenticate(action, body, store) {
    if (action === "google" || action === "login-google") return googleLogin(body, store);
    if (action !== "login" && action !== "register") return Response.json(invalidData, { status: 404 });
    const credentials = readCredentials(body);
    if (!credentials) return Response.json(invalidData);
    const { email, password } = credentials;

    if (action === "login") {
        const { users } = await store.read();
        const user = users.find(account => account.email === email);
        const matches = await bcrypt.compare(password, user?.password || await dummyHash);
        if (!user?.password || !matches) return Response.json(invalidData);
        return Response.json({ ok: true, email, name: user.name });
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return Response.json(invalidData);
    const hash = await bcrypt.hash(password, passwordCost);
    return updateUsers(store, users => {
        if (users.some(user => user.email === email)) {
            return { response: Response.json({ ok: false, message: "User already exists" }) };
        }
        return {
            users: [...users, { name, email, password: hash }],
            response: Response.json({ ok: true })
        };
    });
}
