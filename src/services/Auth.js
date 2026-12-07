import { browserSupportsWebAuthnAutofill, startAuthentication, startRegistration, WebAuthnAbortService } from "@simplewebauthn/browser";
import API from "./API.js";
import Mfa from "./Mfa.js";

let ceremonyVersion = 0;
let refreshAutofill;
function cancelCeremony() {
    ceremonyVersion++;
    clearTimeout(refreshAutofill);
    WebAuthnAbortService.cancelCeremony();
}

function showStatus(message) {
    const status = document.querySelector(".auth-page [role=status]");
    if (status) status.textContent = message;
}

function passkeyMessage(error) {
    if (error?.name === "NotAllowedError" || error?.name === "AbortError") return "The passkey request was cancelled or timed out.";
    if (error?.name === "InvalidStateError") return "This passkey is already registered.";
    return "The passkey request could not be completed. Try again or choose another sign-in method.";
}

async function manageCredentials(action) {
    if (!window.PasswordCredential || !navigator.credentials) return;

    try {
        return await action(navigator.credentials);
    } catch {
        // The browser may decline a credential request.
    }
}

function resetLoginOptions(form) {
    Auth.loginStep = 1;
    Auth.challenge = null;
    form.querySelector("#login_section_password").hidden = true;
    form.querySelector("#login_section_webauthn").hidden = true;
    form.elements.password.required = false;
}

async function submitCredentials(form, request) {
    const submitButton = form.querySelector('button[type="submit"]');
    if (submitButton.disabled) return;

    const status = form.querySelector('[role="status"]');
    const credentials = Object.fromEntries(new FormData(form));
    submitButton.disabled = true;
    status.textContent = "";
    try {
        const response = await request(credentials);
        if (!form.isConnected) return;
        if (form.id === "formLogin" && form.elements.email.value !== credentials.email) return;
        if (response.ok) form.elements.password.value = "";
        if (response.confirmationRequired) {
            status.textContent = response.message;
            return;
        }
        await Auth.postLogin(response, {
            email: response.email ?? credentials.email.trim().toLowerCase(),
            name: response.name ?? credentials.name?.trim(),
            password: credentials.password
        });
    } catch {
        status.textContent = "Authentication is temporarily unavailable.";
    } finally {
        submitButton.disabled = false;
    }
}

const Auth = {
    isLoggedIn: false,
    account: null,
    enrollmentToken: null,
    loginStep: 1,
    challenge: null,
    cancelCeremony,

    init() {
        const form = document.getElementById("formLogin");
        if (!form) return;

        resetLoginOptions(form);
        form.elements.email.oninput = () => {
            if (Auth.loginStep === 2) {
                form.elements.password.value = "";
                resetLoginOptions(form);
            }
        };
    },

    renderGoogleButton() {
        const button = document.querySelector("#formLogin .g_id_signin");
        if (!button || button.closest("[hidden]") || button.childElementCount) return;
        const identity = window.google?.accounts?.id;
        if (!identity) {
            if (document.getElementById("google-identity-client")) return;
            const script = document.createElement("script");
            script.id = "google-identity-client";
            script.src = "https://accounts.google.com/gsi/client";
            script.async = true;
            script.onload = Auth.renderGoogleButton;
            script.onerror = () => script.remove();
            document.head.append(script);
            return;
        }

        const config = document.getElementById("g_id_onload").dataset;
        identity.initialize({
            client_id: config.client_id,
            callback: window.loginFromGoogle,
            ux_mode: config.ux_mode,
            context: config.context,
            auto_select: false,
            itp_support: false
        });
        identity.renderButton(button, { ...button.dataset });
    },

    async loginFromGoogle(data) {
        const form = document.getElementById("formLogin");
        if (!form || !data?.credential) return;

        try {
            const response = await API.loginFromGoogle(data);
            if (!form.isConnected || Auth.isLoggedIn) return;
            await Auth.postLogin(response, { name: response.name, email: response.email });
        } catch {
            form.querySelector('[role="status"]').textContent = "Google sign-in is temporarily unavailable.";
        }
    },

    async autoLogin() {
        const form = document.getElementById("formLogin");
        if (!form || Auth.isLoggedIn) return;

        const credential = await manageCredentials(credentials =>
            credentials.get?.({ password: true, mediation: "silent" })
        );
        if (!credential?.id || !credential.password || Auth.isLoggedIn ||
            !form.isConnected || window.location.pathname !== "/login") return;

        const { email, password } = form.elements;
        if ((email.value && email.value !== credential.id) ||
            (password.value && password.value !== credential.password)) return;

        email.value = credential.id;
        if (Auth.loginStep === 1 && !(await Auth.checkAuthOptions())) return;
        if (!form.isConnected || email.value !== credential.id || !password.required ||
            (password.value && password.value !== credential.password)) return;

        password.value = credential.password;
        await Auth.login();
    },

    async startAutofill(form) {
        const version = ceremonyVersion;
        const active = () => version === ceremonyVersion && form?.isConnected && !Auth.isLoggedIn;
        try {
            if (!active() || !await browserSupportsWebAuthnAutofill()) return;
            const options = await API.makePostRequest(API.endpoint + "webauth-autofill-options", {});
            if (!active() || !options?.challenge) return;
            // Browsers may keep a conditional request pending while the page is idle.
            refreshAutofill = setTimeout(() => {
                if (active()) { cancelCeremony(); void Auth.startAutofill(form); }
            }, options.timeout - 5000);
            const data = await startAuthentication({ optionsJSON: options, useBrowserAutofill: true });
            if (!active()) return;
            clearTimeout(refreshAutofill);
            const result = await API.makePostRequest(API.endpoint + "webauth-autofill-verification", {
                data, challenge: options.challenge
            });
            if (active()) await Auth.postLogin(result, result.user);
        } catch {
            // Autofill is optional. The identifier and explicit passkey flows stay available.
        }
    },

    async login(event) {
        event?.preventDefault();
        const form = event?.currentTarget ?? document.getElementById("formLogin");
        if (!form) return;

        if (Auth.loginStep === 1) {
            await Auth.checkAuthOptions();
            return;
        }

        if (form.elements.password.required && form.reportValidity()) {
            cancelCeremony();
            await submitCredentials(form, API.login);
        }
    },

    async checkAuthOptions() {
        const form = document.getElementById("formLogin");
        if (!form || !form.elements.email.reportValidity()) return false;
        const button = form.querySelector('button[type="submit"]');
        if (button.disabled) return false;

        const email = form.elements.email.value;
        const status = form.querySelector('[role="status"]');
        button.disabled = true;
        status.textContent = "";
        try {
            const options = await API.checkAuthOptions({ email });
            if (!form.isConnected || form.elements.email.value !== email ||
                window.location.pathname !== "/login") return false;

            if (typeof options?.password !== "boolean") {
                status.textContent = options?.message || "Unable to check sign-in options. Please try again.";
                return false;
            }

            form.querySelector("#login_section_password").hidden = !options.password;
            form.querySelector("#login_section_webauthn").hidden = !options.webauthn;
            form.elements.password.required = options.password;
            Auth.challenge = options.challenge;
            Auth.loginStep = 2;
            if (options.password) form.elements.password.focus();
            return true;
        } catch {
            if (form.isConnected && form.elements.email.value === email) {
                status.textContent = "Unable to check sign-in options. Please try again.";
            }
            return false;
        } finally {
            button.disabled = false;
        }
    },

    async webAuthnLogin() {
        const form = document.getElementById("formLogin");
        const section = form?.querySelector("#login_section_webauthn");
        if (!section || section.hidden || Auth.loginStep !== 2) return;

        const link = section.querySelector("a");
        if (link.getAttribute("aria-disabled") === "true") return;
        const email = form.elements.email.value;
        const stillOnLogin = () => form.isConnected && !section.hidden && !Auth.isLoggedIn &&
            window.location.pathname === "/login" && form.elements.email.value === email;

        link.setAttribute("aria-disabled", "true");
        cancelCeremony();
        try {
            const options = await API.webAuthn.loginOptions(email);
            if (!stillOnLogin()) return;
            if (!options?.challenge) {
                showStatus(options?.message || "Unable to start passkey sign-in.");
                return;
            }

            const assertion = await startAuthentication({ optionsJSON: options });
            if (!stillOnLogin()) return;
            const result = await API.webAuthn.loginVerification(email, assertion);
            if (!stillOnLogin()) return;
            await Auth.postLogin(result, result.user);
        } catch (error) {
            if (stillOnLogin()) {
                showStatus(passkeyMessage(error));
            }
        } finally {
            link.removeAttribute("aria-disabled");
        }
    },

    async addWebAuthn() {
        const button = document.querySelector("#webauthn button");
        if (!button || button.disabled) return;

        const account = Auth.account;
        const stillOnAccount = () => button.isConnected && Auth.account === account;
        button.disabled = true;
        try {
            const options = await API.webAuthn.registrationOptions();
            if (!stillOnAccount()) return;
            if (!options?.challenge) {
                showStatus(options?.message || "Unable to start passkey registration.");
                return;
            }

            options.authenticatorSelection = {
                ...options.authenticatorSelection,
                residentKey: "required",
                requireResidentKey: true
            };
            options.extensions = { ...options.extensions, credProps: true };
            const credential = await startRegistration({ optionsJSON: options });
            if (!stillOnAccount()) return;

            const result = await API.webAuthn.registrationVerification(credential);
            if (stillOnAccount()) {
                showStatus(result.ok
                    ? "Passkey added. You can now use it to sign in."
                    : result.message || "Passkey registration failed.");
                if (result.ok) await Mfa.mount();
            }
        } catch (error) {
            if (stillOnAccount()) {
                showStatus(passkeyMessage(error));
            }
        } finally {
            button.disabled = false;
        }
    },

    async register(event) {
        event.preventDefault();
        await submitCredentials(event.currentTarget, API.register);
    },

    async postLogin(response, user = {}) {
        cancelCeremony();
        response = await Mfa.completeLogin(response);
        if (!response) return;
        const email = response.email ?? response.user?.email ?? user?.email;
        const name = response.name ?? response.user?.name ?? user?.name;
        if (!response.ok || !response.enrollmentToken || !email) {
            showStatus(response.message || "Sign-in could not be completed. Please try again.");
            return;
        }

        Auth.isLoggedIn = true;
        Auth.account = { email, name };
        Auth.enrollmentToken = response.enrollmentToken ?? null;
        Auth.updateStatus();

        if (user?.password) {
            void manageCredentials(credentials =>
                credentials.store?.(new window.PasswordCredential({ name, id: email, password: user.password }))
            );
        }

        return window.app.router.go("/account");
    },

    logout() {
        if (Auth.enrollmentToken) void API.makePostRequest(API.endpoint + "logout", {email: Auth.account.email}, Auth.enrollmentToken);
        Auth.isLoggedIn = false;
        Auth.account = null;
        Auth.enrollmentToken = null;
        Auth.updateStatus();
        void manageCredentials(credentials => credentials.preventSilentAccess?.());
        return window.app.router.go("/");
    },

    updateStatus() {
        const link = document.getElementById("account-link");
        link.href = Auth.isLoggedIn ? "/account" : "/login";
        link.textContent = Auth.isLoggedIn ? "Account" : "Log in";
    }
};

export default Auth;
