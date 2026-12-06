import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, customFetch, importPKCS8, jwtVerify, SignJWT } from "jose";
import { readEmail, signedIn, updateUsers } from "./accounts.js";
import { providerConfig } from "./oauth-config.js";

const appleIssuer = "https://appleid.apple.com";
const appleKeys = createRemoteJWKSet(new URL("/auth/keys", appleIssuer), {
    [customFetch]: (...args) => fetch(...args)
});
const transactionLifetime = 10 * 60_000;
const randomToken = () => randomBytes(32).toString("base64url");
const invalidTransaction = "This sign-in request has expired or belongs to another tab. Please start again.";

class OAuthError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function reply(payload, status = 200) {
    return Response.json(payload, { status, headers: { "Cache-Control": "no-store" } });
}

// The browser proof stays in the initiating tab. Only state and a PKCE challenge
// or OIDC nonce travel to the provider. Each has a separate HMAC purpose.
function transaction(config, redirect, proof, timestamp) {
    const derive = purpose => createHmac("sha256", config.secret)
        .update(JSON.stringify([purpose, config.id, redirect, proof, timestamp])).digest("base64url");
    return {
        state: timestamp + "." + derive("state"),
        verifier: derive("pkce"),
        nonce: derive("nonce")
    };
}

function start(provider, config, redirect) {
    const proof = randomToken();
    const flow = transaction(config, redirect, proof, String(Date.now()));
    const url = new URL(provider === "github" ? "https://github.com/login/oauth/authorize" : appleIssuer + "/auth/authorize");
    url.search = new URLSearchParams({
        client_id: config.id, redirect_uri: redirect, state: flow.state, response_type: "code"
    });
    if (provider === "github") {
        url.searchParams.set("scope", "user:email");
        url.searchParams.set("code_challenge_method", "S256");
        url.searchParams.set("code_challenge", createHash("sha256").update(flow.verifier).digest("base64url"));
    } else {
        url.searchParams.set("scope", "email");
        url.searchParams.set("response_mode", "form_post");
        url.searchParams.set("nonce", flow.nonce);
    }
    return reply({ ok: true, url: url.href, state: flow.state, proof });
}

function verifyTransaction(body, config, redirect) {
    if (typeof body.proof !== "string" || !/^[\w-]{43}$/.test(body.proof) ||
        typeof body.state !== "string" || !/^\d{13}\.[\w-]{43}$/.test(body.state) ||
        typeof body.code !== "string" || !/^[A-Za-z0-9._~-]{1,2048}$/.test(body.code)) {
        throw new OAuthError(400, invalidTransaction);
    }
    const timestamp = body.state.split(".")[0];
    const age = Date.now() - Number(timestamp);
    const flow = transaction(config, redirect, body.proof, timestamp);
    if (age < 0 || age > transactionLifetime || !timingSafeEqual(Buffer.from(body.state), Buffer.from(flow.state))) {
        throw new OAuthError(400, invalidTransaction);
    }
    return flow;
}

async function providerRequest(url, options = {}) {
    const response = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(8000) });
    if (response.status === 429 || response.status >= 500) throw new Error("Provider unavailable");
    if (!response.ok) throw new OAuthError(401, "The provider could not complete sign-in. Please start again.");
    return response.json();
}

async function githubIdentity(config, redirect, code, flow) {
    const tokens = await providerRequest("https://github.com/login/oauth/access_token", {
        method: "POST", headers: { Accept: "application/json" },
        body: new URLSearchParams({
            client_id: config.id, client_secret: config.secret, redirect_uri: redirect,
            code, code_verifier: flow.verifier
        })
    });
    if (typeof tokens.access_token !== "string" || !tokens.access_token) {
        throw new OAuthError(401, "GitHub could not authorize this sign-in. Please start again.");
    }
    const headers = { Authorization: "Bearer " + tokens.access_token, Accept: "application/vnd.github+json", "User-Agent": "CoffeeMasters" };
    const [profile, addresses] = await Promise.all([
        providerRequest("https://api.github.com/user", { headers }),
        providerRequest("https://api.github.com/user/emails", { headers })
    ]);
    const email = readEmail(Array.isArray(addresses) && addresses.find(item => item?.primary === true && item.verified === true)?.email);
    if (!Number.isSafeInteger(profile?.id) || profile.id < 1 || !email) {
        throw new OAuthError(401, "Verify your primary email address on GitHub and try again.");
    }
    return { subject: String(profile.id), email, name: profile.name || profile.login };
}

async function appleIdentity(config, redirect, code, flow) {
    const key = await importPKCS8(config.secret, "ES256");
    const secret = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: config.keyId })
        .setIssuer(config.team).setSubject(config.id).setAudience(appleIssuer)
        .setIssuedAt().setExpirationTime("5m").sign(key);
    const tokens = await providerRequest(appleIssuer + "/auth/token", {
        method: "POST",
        body: new URLSearchParams({
            grant_type: "authorization_code", client_id: config.id, client_secret: secret, redirect_uri: redirect, code
        })
    });
    let profile;
    try {
        ({ payload: profile } = await jwtVerify(tokens.id_token, appleKeys, {
            issuer: appleIssuer, audience: config.id, algorithms: ["RS256"],
            requiredClaims: ["sub", "exp", "iat", "nonce"], maxTokenAge: "10m", clockTolerance: 5
        }));
    } catch (error) {
        if (error.code === "ERR_JWKS_TIMEOUT" || error instanceof TypeError && typeof tokens.id_token === "string" && error.message === "fetch failed") throw error;
        throw new OAuthError(401, "Apple could not verify this sign-in. Please start again.");
    }
    const email = readEmail(profile.email);
    if (typeof profile.sub !== "string" || !profile.sub || profile.sub.length > 255 || profile.nonce !== flow.nonce ||
        !email || ![true, "true"].includes(profile.email_verified)) {
        throw new OAuthError(401, "Apple could not verify the identity and email for this request.");
    }
    return { subject: profile.sub, email, name: email };
}

function finishAccount(users, provider, identity) {
    const subjectField = provider + "Subject";
    const existing = users.find(user => user.federated?.[subjectField] === identity.subject);
    if (!existing && users.some(user => user.email === identity.email)) {
        return { response: reply({ ok: false, message: "Use the existing sign-in method for this account." }, 409) };
    }
    const name = typeof identity.name === "string" && identity.name.trim().slice(0, 100) || identity.email;
    const account = existing || {
        name, email: identity.email, emailVerified: true, password: false,
        federated: { [subjectField]: identity.subject }
    };
    return signedIn(users, existing, account, { ok: true, email: account.email, name: account.name });
}

export async function oauth(action, body, store, context = {}) {
    const origin = context.origin;
    if (!origin || !context.allowedOrigins?.includes(origin)) {
        return reply({ ok: false, message: "Open sign-in on this site and try again." }, 403);
    }
    if (action === "oauth-providers") {
        return reply({ ok: true, providers: ["apple", "github"].filter(provider => providerConfig(provider, origin)) });
    }
    if (!["oauth-start", "oauth-finish"].includes(action)) return reply({ ok: false, message: "Unknown sign-in action." }, 404);
    const provider = body?.provider;
    if (!["apple", "github"].includes(provider)) return reply({ ok: false, message: "Unknown sign-in provider." }, 400);
    const config = providerConfig(provider, origin);
    if (!config) return reply({ ok: false, message: "This provider is unavailable on this site. Please use another sign-in method." }, 503);
    const redirect = origin + "/auth/callback/" + provider;
    if (action === "oauth-start") return start(provider, config, redirect);
    let identity;
    try {
        const flow = verifyTransaction(body, config, redirect);
        identity = provider === "github"
            ? await githubIdentity(config, redirect, body.code, flow)
            : await appleIdentity(config, redirect, body.code, flow);
    } catch (error) {
        if (error instanceof OAuthError) return reply({ ok: false, message: error.message }, error.status);
        return reply({ ok: false, message: "This sign-in provider is temporarily unavailable. Please try again." }, 503);
    }
    return updateUsers(store, users => finishAccount(users, provider, identity));
}
