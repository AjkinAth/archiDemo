import API from "./API.js";

const labels = {
    magic: { request: "Email me a sign-in link", heading: "Sign in by email", submit: "Sign in with this link" },
    reset: { request: "Forgot your password?", heading: "Reset your password", submit: "Save new password" },
    confirm: { request: "Resend confirmation email", heading: "Confirm your email", submit: "Confirm email" }
};

const linkActions = { signup: ["confirm", "magic", "reset"], recovery: ["reset", "magic", "confirm"] };

// Netlify's default templates link to the site root. Keep the token only in
// memory while the user fills out the form, including when the link opens on /login.
export function takeIdentityLink(location, history, restoreHistory = false) {
    const params = new URLSearchParams(location.hash.slice(1));
    const confirmations = params.getAll("confirmation_token");
    const recoveries = params.getAll("recovery_token");
    const hints = new URLSearchParams(location.search).getAll("email_flow");
    const hint = hints.length === 1 && Object.hasOwn(labels, hints[0]) ? hints[0] : null;
    if (!confirmations.length && !recoveries.length) {
        if (location.hash || !/^\/(?:login\/*)?$/.test(location.pathname)) return null;
        if (hint) {
            history.replaceState({ route: "/login", emailLink: hint }, "", "/login");
            return { kind: hint, token: null };
        }
        const previous = history.state?.emailLink;
        if (restoreHistory && location.pathname === "/login" && Object.hasOwn(labels, previous)) {
            return { kind: previous, token: null };
        }
        return null;
    }

    const tokens = [...confirmations, ...recoveries];
    const tokenType = confirmations.length ? "signup" : "recovery";
    const choices = linkActions[tokenType];
    const kind = hint ?? choices[0];
    history.replaceState({ route: "/login", emailLink: kind }, "", "/login");
    return {
        tokenType, kind, chooseAction: !hint,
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

function addInput(container, labelText, name, type, autocomplete) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.id = "email_link_" + name;
    input.name = name;
    input.type = type;
    input.required = true;
    input.autocomplete = autocomplete;
    label.htmlFor = input.id;
    label.textContent = labelText;
    container.append(label, input);
    return input;
}

function showLink(page, login, auth, link) {
    let { kind } = link;
    const { token, tokenType } = link;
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
    const validToken = tokenType ? Boolean(token) : /^[\w-]{43}$/.test(token ?? "");
    if (!Object.hasOwn(labels, kind) || !validToken) {
        status.textContent = "This link is incomplete. Reopen the link in your email. If it still doesn’t open, go back to login and request a new email.";
        return;
    }

    const fields = document.createElement("div");
    const button = document.createElement("button");
    button.type = "submit";
    let actionPicker;
    if (tokenType) {
        addInput(form, "Email address that received this link", "email", "email", "username").maxLength = 254;
    }
    function renderAction() {
        fields.replaceChildren();
        status.textContent = "";
        button.hidden = !kind;
        if (!kind) {
            heading.textContent = "Open your email link";
            return;
        }
        heading.textContent = labels[kind].heading;
        button.textContent = labels[kind].submit;
        if (kind === "reset") {
            addInput(fields, "New password (at least 12 characters)", "password", "password", "new-password").minLength = 12;
            addInput(fields, "Confirm new password", "confirmation", "password", "new-password");
        } else if (kind === "confirm") {
            addInput(fields, "Password chosen at registration", "password", "password", "current-password");
        } else if (tokenType) {
            fields.textContent = "Continue with your email link. Your current password stays the same.";
        }
    }
    if (tokenType) {
        actionPicker = document.createElement("div");
        const label = document.createElement("label");
        const select = document.createElement("select");
        label.textContent = "Which email action did you request?";
        select.id = "email_link_action";
        label.htmlFor = select.id;
        select.name = "actionChoice";
        const prompt = document.createElement("option");
        prompt.value = "";
        prompt.textContent = "Choose an action";
        select.append(prompt);
        select.required = true;
        if (link.chooseAction) kind = "";
        for (const action of linkActions[tokenType]) {
            const option = document.createElement("option");
            option.value = action;
            option.textContent = action === "magic" ? labels.magic.submit : labels[action].heading;
            select.append(option);
        }
        select.value = kind;
        select.addEventListener("change", () => {
            kind = select.value;
            renderAction();
        });
        actionPicker.append(label, select);
        actionPicker.hidden = !link.chooseAction;
        form.append(actionPicker);
    }
    form.append(fields, button);
    renderAction();
    form.addEventListener("submit", async event => {
        event.preventDefault();
        if (!kind || button.disabled) return;
        const password = form.elements.password?.value;
        if (kind === "reset" && password !== form.elements.confirmation.value) {
            status.textContent = "The passwords must match.";
            form.elements.confirmation.focus();
            return;
        }
        button.disabled = true;
        if (form.elements.actionChoice) form.elements.actionChoice.disabled = true;
        status.textContent = "";
        try {
            const action = tokenType ? "identity-" + kind : "email-use-" + kind;
            const body = { token };
            if (tokenType) body.tokenType = tokenType;
            if (password !== undefined) body.password = password;
            if (form.elements.email) body.email = form.elements.email.value.trim();
            const result = await API.makePostRequest(API.endpoint + action, body);
            if (!form.isConnected) return;
            if (kind === "magic" && (result.ok || result.mfaRequired)) {
                form.hidden = true;
                await auth.postLogin(result, { email: result.email, name: result.name });
                if (form.isConnected && !auth.isLoggedIn) {
                    status.textContent = "This link has been used. Request another sign-in link to try again.";
                    back.focus();
                }
            } else {
                status.textContent = result.message || "Unable to use this email link.";
                if (result.checkEmailAction && actionPicker) {
                    actionPicker.hidden = false;
                    form.elements.email.focus();
                }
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
            if (form.elements.actionChoice) form.elements.actionChoice.disabled = false;
        }
    });
}

export default {
    mountLogin(page, auth, identityLink) {
        const login = page.querySelector("#formLogin");
        if (identityLink) {
            showLink(page, login, auth, identityLink);
            return true;
        }
        const params = new URLSearchParams(location.hash.slice(1));
        if (params.has("email-action")) {
            history.replaceState(history.state, "", location.pathname + location.search);
            showLink(page, login, auth, { kind: params.get("email-action"), token: params.get("token") });
            return true;
        }
        requestControls(login);
        return false;
    }
};
