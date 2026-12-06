const API = {
    url: new URL("../data/menu.json", import.meta.url).href,
    endpoint: "/auth/",
    async makePostRequest(url, user) {
        const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(user)
        });
        return response.json();
    },
    login: user => API.makePostRequest(API.endpoint + "login", user),
    loginFromGoogle: data =>
        API.makePostRequest(API.endpoint + "login-google", data),
    register: user => API.makePostRequest(API.endpoint + "register", user),
    fetchMenu: async () => {
        const result = await fetch(API.url);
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
