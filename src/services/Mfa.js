import API from "./API.js";
import { html, render } from "lit-html";
import "./mfa.css";

function message(error) {
    return error?.message || "The request could not be completed. Try again.";
}

async function request(action, body, grant) {
    const result = await API.makePostRequest(API.endpoint + "mfa-" + action, body, grant);
    if (!result?.ok) throw new Error(result?.message || "The request could not be completed.");
    return result;
}

function manage(action, fields = {}) {
    return request(action, { email: window.Auth.account?.email, ...fields }, window.Auth.enrollmentToken);
}

async function completeLogin(response) {
    if (!response?.mfaRequired) return response;
    if (document.getElementById("mfa-challenge")) return null;

    const dialog = document.createElement("dialog");
    dialog.id = "mfa-challenge";
    dialog.className = "auth-page mfa-dialog";
    dialog.setAttribute("aria-labelledby", "mfa-title");
    render(html`
        <form>
            <h2 id="mfa-title">Verify your sign-in</h2>
            <p>Enter the six-digit code from your authenticator app or one of your saved recovery codes.</p>
            <label for="mfa-login-code">Authenticator or recovery code</label>
            <input id="mfa-login-code" name="code" autocomplete="one-time-code" maxlength="24" required autofocus
                autocapitalize="off" spellcheck="false">
            <p role="status"></p>
            <button type="submit">Verify</button>
            <button type="button">Cancel</button>
        </form>`, dialog);
    document.body.append(dialog);
    const form = dialog.querySelector("form");
    const submit = form.querySelector('[type="submit"]');
    return new Promise(resolve => {
        function finish(value) {
            if (!dialog.isConnected) return;
            document.removeEventListener("routechange", cancel);
            if (dialog.open) dialog.close();
            dialog.remove();
            resolve(value);
        }
        function cancel() { finish(null); }
        dialog.addEventListener("close", cancel);
        form.querySelector('[type="button"]').onclick = cancel;
        document.addEventListener("routechange", cancel);
        form.onsubmit = async event => {
            event.preventDefault();
            if (submit.disabled) return;
            submit.disabled = true;
            const status = form.querySelector('[role="status"]');
            status.textContent = "";
            try {
                finish(await request("verify", {
                    email: response.email, ticket: response.ticket, code: form.elements.code.value.trim()
                }));
            } catch (error) {
                status.textContent = message(error);
                form.elements.code.select();
            } finally {
                submit.disabled = false;
            }
        };
        dialog.showModal();
    });
}

function element(tag, text) {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
}

function button(text, action) {
    const node = element("button", text);
    node.type = "button";
    node.addEventListener("click", action);
    return node;
}

function showRecovery(panel, codes) {
    const items = document.createElement("ul");
    for (const code of codes) items.append(element("li", code));
    items.className = "mfa-codes";
    panel.replaceChildren(element("h2", "Save your recovery codes"),
        element("p", "Keep these codes somewhere safe. Each code can be used once if you lose access to your authenticator app."),
        items, button("I saved my codes", () => mount()));
    items.tabIndex = -1;
    items.focus();
}

async function showSetup(panel, run) {
    const { secret, uri } = await manage("totp-start");
    if (!panel.isConnected) return;
    const box = document.createElement("section");
    render(html`
        <h2>Set up an authenticator app</h2>
        <p>Scan the QR code in your app or enter the setup key manually.</p>
        <canvas aria-label="Authenticator setup QR code" role="img"></canvas>
        <p>Setup key <code>${secret}</code></p>
        <form>
            <label for="mfa-enroll-code">Six-digit code from your app</label>
            <input id="mfa-enroll-code" name="code" autocomplete="one-time-code" inputmode="numeric"
                pattern="[0-9]{6}" maxlength="6" required>
            <button type="submit">Enable authenticator app</button>
        </form>`, box);
    box.append(button("Cancel setup", () => mount()));
    panel.querySelector(".mfa-content").replaceChildren(box);
    const form = box.querySelector("form");
    form.onsubmit = event => {
        event.preventDefault();
        run(async () => {
            const result = await manage("totp-confirm", { code: form.elements.code.value });
            if (panel.isConnected) showRecovery(panel, result.recoveryCodes);
        });
    };
    const canvas = box.querySelector("canvas");
    try {
        const { default: QRCode } = await import("qrcode");
        await QRCode.toCanvas(canvas, uri, { width: 220 });
    } catch {
        canvas.remove();
    }
}

function passkeyRow(device, run) {
    const form = document.createElement("form");
    const name = element("label", "Passkey name");
    const input = document.createElement("input");
    input.required = true;
    input.maxLength = 64;
    input.value = device.name;
    name.append(input);
    const save = element("button", "Save name");
    save.type = "submit";
    const remove = button("Remove", () => {
        if (window.confirm(`Remove “${device.name}” from this account?`)) {
            run(async () => {
                await manage("remove", { id: device.id });
                await mount("Passkey removed.");
            });
        }
    });
    form.append(name, save, remove);
    if (device.rpID) form.append(element("small", device.rpID));
    form.onsubmit = event => {
        event.preventDefault();
        run(async () => {
            await manage("rename", { id: device.id, name: input.value });
            await mount("Passkey renamed.");
        });
    };
    return form;
}

async function mount(notice = "") {
    const host = document.getElementById("mfa-manager");
    if (!host) return;
    const panel = document.createElement("div");
    const status = element("p", "Loading authentication methods…");
    status.setAttribute("role", "status");
    const content = document.createElement("div");
    content.className = "mfa-content";
    panel.append(status, content);
    host.replaceChildren(panel);
    async function run(action) {
        if (panel.getAttribute("aria-busy") === "true") return;
        panel.setAttribute("aria-busy", "true");
        status.textContent = "";
        try {
            await action();
        } catch (error) {
            status.textContent = message(error);
        } finally {
            panel.removeAttribute("aria-busy");
        }
    }

    try {
        const data = await manage("list");
        if (!panel.isConnected) return;
        status.textContent = notice;
        content.append(element("h2", "Saved passkeys"));
        if (!data.devices.length) content.append(element("p", "You have no saved passkeys."));
        for (const device of data.devices) content.append(passkeyRow(device, run));
        content.append(element("h2", "Authenticator app"));
        if (data.totpEnabled) {
            content.append(element("p", `Two-factor authentication is on. Recovery codes remaining: ${data.recoveryRemaining}.`));
            content.append(button("Replace recovery codes", () => {
                if (window.confirm("Replace all your existing recovery codes?")) {
                    run(async () => {
                        const result = await manage("recovery-renew");
                        if (panel.isConnected) showRecovery(panel, result.recoveryCodes);
                    });
                }
            }), button("Turn off authenticator app", () => {
                if (window.confirm("Turn off authenticator app verification and discard your recovery codes?")) {
                    run(async () => {
                        await manage("totp-disable");
                        await mount("Authenticator app verification is off.");
                    });
                }
            }));
        } else {
            content.append(button("Set up authenticator app", () => run(() => showSetup(panel, run))));
        }
    } catch (error) {
        status.textContent = message(error);
        content.append(button("Reload authentication methods", () => mount()));
    }
}

export default { completeLogin, mount };
