import API from "./API.js";

const labels = {
    magic: { request: "Email me a sign-in link", heading: "Sign in by email", submit: "Sign in" },
    reset: { request: "Forgot your password?", heading: "Reset your password", submit: "Save new password" },
    confirm: { request: "Resend confirmation email", heading: "Confirm your email", submit: "Confirm email" }
};

// Netlify's default templates link to the site root. Keep the token only in
// memory while the user fills out the form, including when the link opens on /login.
export function takeIdentityLink(location, history) {
    const params = new URLSearchParams(location.hash.slice(1));
    const confirmations = params.getAll("confirmation_token");
    const recoveries = params.getAll("recovery_token");
    if (!confirmations.length && !recoveries.length) return null;

    history.replaceState({ route: "/login" }, "", "/login");
    const tokens = [...confirmations, ...recoveries];
    return {
        kind: confirmations.length ? "confirm" : "reset",
        token: tokens.length === 1 && /^[\w.~-]{1,2048}$/.test(tokens[0]) ? tokens[0] : null
    };
}

function requestControls(form) {
    const status = form.querySelector('[role="status"]');
    const controls = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Email sign-in and account recovery";
    controls.append(summary);
    for (const [kind, { request }] of Object.entries(labels)) {
        const row = document.createElement("p");
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = request;
        button.addEventListener("click", async () => {
            const input = form.elements.email;
            if (!input.reportValidity()) return;
            const email = input.value;
            const buttons = controls.querySelectorAll("button");
            buttons.forEach(element => { element.disabled = true; });
            status.textContent = "Requesting email…";
            try {
                const result = await API.makePostRequest(API.endpoint + "email-request-" + kind, { email });
                if (form.isConnected && input.value === email) status.textContent = result.message;
            } catch {
                if (form.isConnected) status.textContent = "Unable to request an email. Please try again.";
            } finally {
                buttons.forEach(element => { element.disabled = false; });
            }
        });
        row.append(button);
        controls.append(row);
    }
    status.before(controls);
}

function addInput(form, labelText, name, type, autocomplete) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.id = "email_link_" + name;
    input.name = name;
    input.type = type;
    input.required = true;
    input.autocomplete = autocomplete;
    label.htmlFor = input.id;
    label.textContent = labelText;
    form.append(label, input);
    return input;
}

function showLink(page, login, auth, kind, token, identity = false) {
    const heading = page.querySelector("h1");
    const form = document.createElement("form");
    const status = document.createElement("p");
    const back = document.createElement("a");
    status.setAttribute("role", "status");
    back.href = "/login";
    back.className = "navlink";
    back.textContent = "Back to login";
    login.hidden = true;
    page.append(form, status, back);
    heading.textContent = labels[kind]?.heading ?? "Email link";
    const validToken = identity ? Boolean(token) : /^[\w-]{43}$/.test(token ?? "");
    if (!Object.hasOwn(labels, kind) || !validToken) {
        status.textContent = "This link is incomplete. Go back to login to request a new email.";
        return;
    }

    if (kind === "reset") {
        const password = addInput(form, "New password (at least 12 characters)", "password", "password", "new-password");
        password.minLength = 12;
        addInput(form, "Confirm new password", "confirmation", "password", "new-password");
    }
    if (kind === "confirm") {
        if (identity) {
            addInput(form, "Email used at registration", "email", "email", "username").maxLength = 254;
        }
        addInput(form, "Password chosen at registration", "password", "password", "current-password");
    }
    const button = document.createElement("button");
    button.type = "submit";
    button.textContent = labels[kind].submit;
    form.append(button);
    form.addEventListener("submit", async event => {
        event.preventDefault();
        if (button.disabled) return;
        const password = form.elements.password?.value;
        if (kind === "reset" && password !== form.elements.confirmation.value) {
            status.textContent = "The passwords must match.";
            form.elements.confirmation.focus();
            return;
        }
        button.disabled = true;
        status.textContent = "";
        try {
            const action = identity ? "identity-" + kind : "email-use-" + kind;
            const body = { token, password };
            if (form.elements.email) body.email = form.elements.email.value.trim();
            const result = await API.makePostRequest(API.endpoint + action, body);
            if (!form.isConnected) return;
            if (kind === "magic" && (result.ok || result.mfaRequired)) {
                form.hidden = true;
                await auth.postLogin(result, { email: result.email, name: result.name });
            } else {
                status.textContent = result.message || "Unable to use this email link.";
                if (result.ok) {
                    form.reset();
                    form.hidden = true;
                    back.focus();
                }
            }
        } catch {
            if (form.isConnected) status.textContent = "Unable to finish this request. Please try again.";
        } finally {
            button.disabled = false;
        }
    });
}

export default {
    mountLogin(page, auth, identityLink) {
        const login = page.querySelector("#formLogin");
        if (identityLink) {
            showLink(page, login, auth, identityLink.kind, identityLink.token, true);
            return true;
        }
        const params = new URLSearchParams(location.hash.slice(1));
        if (params.has("email-action")) {
            history.replaceState(history.state, "", location.pathname + location.search);
            showLink(page, login, auth, params.get("email-action"), params.get("token"));
            return true;
        }
        requestControls(login);
        return false;
    }
};
