import {
    generateAuthenticationOptions, generateRegistrationOptions,
    verifyAuthenticationResponse, verifyRegistrationResponse
} from "@simplewebauthn/server";
import { accountUpdate, enrollmentGrant, readEmail, signedIn, updateUsers } from "./accounts.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const timeout = 60_000;
const algorithms = [-7, -257];
const autofillLifetime = 10 * 60_000;

function challengeSignature(key, origin, content) {
    return createHmac("sha256", Buffer.from(key, "base64url")).update(origin).update(content).digest();
}

// An unidentified visitor can request autofill without allocating an account or a database row.
async function autofill(action, body, store, origin, rpID) {
    const key = await store.challengeKey();
    if (action === "webauth-autofill-options") {
        const content = Buffer.alloc(40);
        content.writeBigUInt64BE(BigInt(Date.now() + autofillLifetime));
        randomBytes(32).copy(content, 8);
        const challenge = Buffer.concat([content, challengeSignature(key, origin, content)]);
        return Response.json(await generateAuthenticationOptions({
            rpID, challenge, timeout: autofillLifetime, userVerification: "required"
        }));
    }
    if (typeof body.challenge !== "string" || !/^[\w-]{96}$/.test(body.challenge)) return failure().response;
    const challenge = Buffer.from(body.challenge, "base64url");
    const content = challenge.subarray(0, 40);
    if (!timingSafeEqual(challenge.subarray(40), challengeSignature(key, origin, content))) return failure().response;
    const expiresAt = Number(content.readBigUInt64BE());
    if (expiresAt <= Date.now()) return failure("Passkey sign-in expired. Please try again.").response;
    const assertion = body.data;
    if (typeof assertion?.id !== "string" || !assertion.response?.userHandle) return failure().response;
    return updateUsers(store, async users => {
        const user = users.find(owner => devicesFor(owner, rpID).some(device => credentialID(device) === assertion.id));
        if (!user || expiresAt <= Date.now()) return failure();
        const used = (user.usedAutofillChallenges ?? []).filter(entry => entry.expiresAt > Date.now());
        if (used.length >= 128 || used.some(entry => entry.value === body.challenge)) return failure();
        const account = { ...user, usedAutofillChallenges: [...used, { value: body.challenge, expiresAt }] };
        try {
            return await finishLogin(users, user, account, {
                response: assertion, expectedChallenge: body.challenge, expectedOrigin: origin,
                expectedRPID: rpID, requireUserVerification: true
            });
        } catch {
            return failure();
        }
    });
}

function failure(message = "Passkey verification failed.", status = 400) {
    return { response: Response.json({ ok: false, message }, { status }) };
}

// Older JSON records contain Node's serialized Buffer form, { type, data }.
function bytes(value) {
    return typeof value === "string" ? Buffer.from(value, "base64url") : Buffer.from(value.data ?? value);
}

function credentialID(device) {
    return bytes(device.credentialID).toString("base64url");
}

function devicesFor(user, rpID) {
    return (user?.devices ?? []).filter(device => !device.rpID || device.rpID === rpID);
}

async function begin(users, user, kind, origin, rpID, grant) {
    const descriptors = devicesFor(user, rpID).map(device => ({
        id: credentialID(device), transports: device.transports
    }));
    let options;
    if (kind === "registration") {
        options = await generateRegistrationOptions({
            rpName: "Coffee Masters", rpID, timeout,
            userID: user.webAuthnUserID ? bytes(user.webAuthnUserID) : undefined,
            userName: user.email,
            userDisplayName: user.name || user.email,
            attestationType: "none", supportedAlgorithmIDs: algorithms,
            authenticatorSelection: { userVerification: "required", residentKey: "required" },
            excludeCredentials: descriptors
        });
    } else {
        options = await generateAuthenticationOptions({
            rpID, timeout, userVerification: "required", allowCredentials: descriptors
        });
    }

    const response = Response.json(options, { headers: { "Cache-Control": "no-store" } });
    if (!user || (kind === "login" && !descriptors.length)) return { response };
    const pending = { value: options.challenge, origin, expiresAt: Date.now() + timeout };
    const account = { ...user, webAuthnChallenges: { ...user.webAuthnChallenges, [kind]: pending } };
    if (kind === "registration") {
        account.webAuthnUserID = options.user.id;
        pending.grantDigest = grant.digest;
    }
    return accountUpdate(users, user, account, response);
}

async function finishRegistration(users, user, account, checks) {
    const result = await verifyRegistrationResponse({ ...checks, supportedAlgorithmIDs: algorithms });
    if (!result.verified || !result.registrationInfo) return failure();

    const { credential } = result.registrationInfo;
    const duplicate = users.some(owner =>
        (owner.devices ?? []).some(device => credentialID(device) === credential.id)
    );
    if (duplicate) return failure("This passkey is already registered.", 409);

    const device = {
        credentialID: credential.id,
        credentialPublicKey: Buffer.from(credential.publicKey).toString("base64url"),
        counter: credential.counter,
        transports: credential.transports,
        rpID: checks.expectedRPID,
        userID: user.webAuthnUserID
    };
    return accountUpdate(users, user, {
        ...account, webauthn: true, devices: [...(user.devices ?? []), device]
    }, Response.json({ ok: true }));
}

async function finishLogin(users, user, account, checks) {
    const assertion = checks.response;
    const device = devicesFor(user, checks.expectedRPID).find(item => credentialID(item) === assertion.id);
    if (!device) return failure();
    const handle = assertion.response?.userHandle;
    const expectedHandle = device.userID ?? Buffer.from(user.email).toString("base64url");
    if (handle != null && handle !== expectedHandle) return failure();

    const result = await verifyAuthenticationResponse({
        ...checks,
        credential: {
            id: credentialID(device), publicKey: bytes(device.credentialPublicKey),
            counter: device.counter, transports: device.transports
        }
    });
    if (!result.verified) return failure();
    account.devices = user.devices.map(item => item === device
        ? { ...item, counter: result.authenticationInfo.newCounter }
        : item);
    return signedIn(users, user, account, { ok: true, user: { name: user.name, email: user.email } });
}

export async function webAuthn(action, body, store, context) {
    const origins = context.allowedOrigins;
    const origin = context.origin ?? origins?.[0];
    if (!origins?.includes(origin)) return failure("Unrecognized passkey origin.", 403).response;
    const rpID = new URL(origin).hostname;
    if (action === "webauth-autofill-options" || action === "webauth-autofill-verification") {
        return autofill(action, body, store, origin, rpID);
    }
    const route = /^webauth-(registration|login)-(options|verification)$/.exec(action);
    if (!route) return failure("Unknown authentication action.", 404).response;
    const [, kind, operation] = route;
    const registration = kind === "registration";
    const email = readEmail(registration && operation === "verification" ? body?.user?.email : body?.email);
    if (!email) return failure("A valid email is required.").response;

    return updateUsers(store, async users => {
        const user = users.find(account => account.email === email);
        const grant = registration && enrollmentGrant(user, context.authorization);
        if (registration && !grant) return failure("Sign in again before registering a passkey.", 401);
        if (operation === "options") return begin(users, user, kind, origin, rpID, grant);

        const pending = user?.webAuthnChallenges?.[kind];
        if (!pending || pending.expiresAt <= Date.now() || pending.origin !== origin ||
            (registration && pending.grantDigest !== grant.digest)) return failure();

        const challenges = { ...user.webAuthnChallenges };
        delete challenges[kind];
        const account = { ...user, webAuthnChallenges: challenges };
        const checks = {
            response: body.data, expectedChallenge: pending.value, expectedOrigin: origin,
            expectedRPID: rpID, requireUserVerification: true
        };
        try {
            // The one-time challenge and the device change are committed in the same write.
            return registration
                ? await finishRegistration(users, user, account, checks)
                : await finishLogin(users, user, account, checks);
        } catch {
            return failure();
        }
    });
}
