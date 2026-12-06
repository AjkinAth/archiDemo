import API from "./API.js";

async function manageCredentials(action) {
    if (!window.PasswordCredential || !navigator.credentials) return;

    try {
        return await action(navigator.credentials);
    } catch {
        // The browser may decline a credential request.
    }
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
        if (response.ok) form.elements.password.value = "";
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

    async autoLogin() {
        const form = document.getElementById("formLogin");
        if (!form || Auth.isLoggedIn) return;

        const credential = await manageCredentials(credentials =>
            credentials.get?.({ password: true })
        );
        if (!credential?.id || !credential.password || Auth.isLoggedIn ||
            !form.isConnected || window.location.pathname !== "/login") return;

        const { email, password } = form.elements;
        if ((email.value && email.value !== credential.id) ||
            (password.value && password.value !== credential.password)) return;

        email.value = credential.id;
        password.value = credential.password;
        await Auth.login();
    },

    async login(event) {
        event?.preventDefault();
        const form = event?.currentTarget ?? document.getElementById("formLogin");
        if (!form) return;

        const passwordSection = form.querySelector("#login_section_password");
        if (passwordSection.hidden) {
            passwordSection.hidden = false;
            form.querySelector("#login_section_webauthn").hidden = false;
            const password = form.elements.password;
            password.required = true;
            if (!password.value) {
                password.focus();
                return;
            }
        }

        if (form.reportValidity()) await submitCredentials(form, API.login);
    },

    async register(event) {
        event.preventDefault();
        await submitCredentials(event.currentTarget, API.register);
    },

    postLogin(response, { email, name, password }) {
        if (!response.ok) {
            window.alert(response.message);
            return;
        }

        Auth.isLoggedIn = true;
        Auth.account = { email, name };
        Auth.updateStatus();

        if (password) {
            void manageCredentials(credentials =>
                credentials.store?.(new window.PasswordCredential({ name, id: email, password }))
            );
        }

        return window.app.router.go("/account");
    },

    logout() {
        Auth.isLoggedIn = false;
        Auth.account = null;
        Auth.updateStatus();
        void manageCredentials(credentials => credentials.preventSilentAccess?.());
        return window.app.router.go("/");
    },

    updateStatus() {
        const link = document.getElementById("account-link");
        link.href = Auth.isLoggedIn ? "/account" : "/login";
        link.textContent = Auth.isLoggedIn ? "Account" : "Log in";
    },

    webAuthnLogin(event) {
        const form = event.currentTarget.closest("form");
        form.querySelector('[role="status"]').textContent = "Authenticator login is unavailable.";
    }
};

export default Auth;
