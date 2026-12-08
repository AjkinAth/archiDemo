const API = {
    url: new URL("../data/menu.json?no-inline", import.meta.url).href,
    endpoint: "/auth/",
    async makePostRequest(url, user, bearerToken) {
        const headers = { "Content-Type": "application/json" };
        if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
        try {
            const response = await fetch(url, {
                method: "POST", headers, credentials: "same-origin", cache: "no-store",
                body: JSON.stringify(user), signal: AbortSignal.timeout(25_000)
            });
            if (response.headers.get("content-type")?.includes("application/json")) {
                const result = await response.json();
                if (result && typeof result === "object" && !Array.isArray(result)) return result;
            }
            return { ok: false, message: "The sign-in service returned an unexpected response. Please try again." };
        } catch (error) {
            return { ok: false, message: error.name === "TimeoutError"
                ? "The request timed out. Please try again."
                : "Could not reach the sign-in service. Check your connection and try again." };
        }
    },
    checkAuthOptions: user => API.makePostRequest(API.endpoint + "auth-options", user),
    login: user => API.makePostRequest(API.endpoint + "login", user),
    loginFromGoogle: data =>
        API.makePostRequest(API.endpoint + "login-google", data),
    register: user => API.makePostRequest(API.endpoint + "register", user),
    webAuthn: {
        loginOptions: email =>
            API.makePostRequest(API.endpoint + "webauth-login-options", { email }),
        loginVerification: (email, data) =>
            API.makePostRequest(API.endpoint + "webauth-login-verification", { email, data }),
        registrationOptions: () =>
            API.makePostRequest(API.endpoint + "webauth-registration-options",
                window.Auth.account, window.Auth.enrollmentToken),
        registrationVerification: data =>
            API.makePostRequest(API.endpoint + "webauth-registration-verification",
                { user: window.Auth.account, data }, window.Auth.enrollmentToken)
    },
    fetchMenu: async () => {
        const result = await fetch(API.url, { cache: "no-store", signal: AbortSignal.timeout(8000) });
        if (!result.ok) {
            throw new Error(`Unable to load the menu (${result.status}).`);
        }
        const data = await result.json();
        return data.categories.map(category => ({
            ...category,
            products: category.items.map(product => ({ ...product }))
        }));
    }
}

export default API;
