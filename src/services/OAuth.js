import API from "./API.js";

const providers = { github: "GitHub", apple: "Apple" };
const storageKey = "coffeemasters.oauth";

export async function mountOAuth(form) {
    if (!form || form.querySelector("[data-oauth-buttons]")) return;
    const config = await API.makePostRequest(API.endpoint + "oauth-providers", {});
    if (!form.isConnected || !Array.isArray(config.providers) || !config.providers.length) return;
    const group = document.createElement("div");
    group.dataset.oauthButtons = "";
    const status = form.querySelector('[role="status"]');
    status.before(group);
    for (const [provider, label] of Object.entries(providers)) {
        if (!config.providers.includes(provider)) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "Sign in with " + label;
        group.append(button);
        button.addEventListener("click", async () => {
            if (group.querySelector("button:disabled")) return;
            group.querySelectorAll("button").forEach(control => { control.disabled = true; });
            status.textContent = "Connecting to " + label + "…";
            try {
                const result = await API.makePostRequest(API.endpoint + "oauth-start", { provider });
                if (!form.isConnected) return;
                if (!result.ok) {
                    status.textContent = result.message || label + " sign-in is unavailable.";
                    return;
                }
                sessionStorage.setItem(storageKey, JSON.stringify({ provider, state: result.state, proof: result.proof }));
                window.location.assign(result.url);
            } catch {
                if (form.isConnected) status.textContent = label + " sign-in could not start. Allow browser storage and try again.";
            } finally {
                group.querySelectorAll("button").forEach(control => { control.disabled = false; });
            }
        });
    }
}

export function finishOAuth(form, auth) {
    const params = new URLSearchParams(location.hash.slice(1));
    const provider = params.get("oauth");
    if (!form || !Object.hasOwn(providers, provider)) return false;
    history.replaceState(history.state, "", location.pathname + location.search);
    const status = form.querySelector('[role="status"]');
    const label = providers[provider];
    async function finish() {
        const saved = JSON.parse(sessionStorage.getItem(storageKey));
        if (!saved || saved.provider !== provider || saved.state !== params.get("state")) {
            status.textContent = "Start a new sign-in request in this tab.";
            return;
        }
        sessionStorage.removeItem(storageKey);
        if (params.has("error")) {
            status.textContent = params.get("error") === "cancelled"
                ? label + " sign-in was cancelled." : label + " sign-in could not be completed. Please start again.";
            return;
        }
        status.textContent = "Finishing " + label + " sign-in…";
        const response = await API.makePostRequest(API.endpoint + "oauth-finish", {
            provider, state: saved.state, code: params.get("code"), proof: saved.proof
        });
        if (!form.isConnected || auth.isLoggedIn) return;
        if (!response.ok && !response.mfaRequired) {
            status.textContent = response.message || label + " sign-in failed.";
            return;
        }
        status.textContent = "";
        await auth.postLogin(response, { email: response.email, name: response.name });
    }
    void finish().catch(() => {
        if (form.isConnected) status.textContent = label + " sign-in is temporarily unavailable. Please try again.";
    });
    return true;
}
