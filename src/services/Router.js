import Auth from "./Auth.js";

let transitionId = 0;
let activeAnimation = null;
let currentRoute = location.pathname;

const routes = [
    {
        match: route => route === "/" ? {} : null,
        createPage: () => document.createElement("menu-page")
    },
    {
        match: route => route === "/order" ? {} : null,
        createPage: () => document.createElement("order-page")
    },
    {
        match: route => route === "/login" || route === "/register" ? { route } : null,
        createPage: ({ route }) => document
            .getElementById(`${route.slice(1)}-page-template`)
            .content.firstElementChild.cloneNode(true)
    },
    {
        match: route => route === "/account" ? {} : null,
        createPage: () => {
            const page = document.getElementById("account-page-template")
                .content.firstElementChild.cloneNode(true);
            page.querySelector("#account_name").textContent = Auth.account.name;
            page.querySelector("#account_email").textContent = Auth.account.email;
            return page;
        }
    },
    {
        match: route => {
            const productMatch = route.match(/^\/product-(.+)$/);
            return productMatch ? { productId: productMatch[1] } : null;
        },
        createPage: ({ productId }) => {
            const page = document.createElement("details-page");
            page.dataset.productId = productId;
            return page;
        }
    }
];

const Router = {
    init: (readLocation) => {
        document.addEventListener("click", event => {
            const link = event.composedPath().find(
                element => element instanceof HTMLAnchorElement && element.matches("a.navlink")
            );
            if (!link || event.defaultPrevented) return;

            event.preventDefault();
            Router.go(link.getAttribute("href"));
        });
        window.addEventListener("popstate", readLocation);
        window.addEventListener("hashchange", readLocation);
        readLocation();
    },
    go: async (route, addToHistory = true) => {
        const canonical = route.replace(/^\/(login|register|account)\/+$/, "/$1");
        if (canonical !== route) {
            route = canonical;
            if (!addToHistory) history.replaceState({ ...history.state, route }, "", route + location.search + location.hash);
        }
        if (route === "/account" && !Auth.isLoggedIn) {
            route = "/login";
            if (!addToHistory) history.replaceState({ route }, "", route);
        }

        const matchedRoute = routes
            .map(routeDefinition => ({
                routeDefinition,
                params: routeDefinition.match(route)
            }))
            .find(match => match.params !== null);
        if (!matchedRoute) return;

        if (addToHistory) {
            history.pushState({ route }, "", route);
        }
        const pageElement = matchedRoute.routeDefinition.createPage(matchedRoute.params);
        const main = document.querySelector("main");
        const currentTransitionId = ++transitionId;
        const previousRoute = currentRoute;
        const routeChangeDetail = { from: previousRoute, to: route };
        main.dispatchEvent(new CustomEvent("routechange", {
            bubbles: true,
            detail: routeChangeDetail
        }));
        activeAnimation?.cancel();
        activeAnimation = null;
        const animationsEnabled =
            !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
            typeof Element.prototype.animate === "function";

        if (main.firstElementChild && animationsEnabled) {
            const exitAnimation = main.firstElementChild.animate(
                [
                    { opacity: 1, transform: "translateY(0)" },
                    { opacity: 0, transform: "translateY(-8px)" }
                ],
                { duration: 140, easing: "ease-in", fill: "both" }
            );
            activeAnimation = exitAnimation;
            await Promise.race([
                exitAnimation.finished.catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 180))
            ]);
            if (currentTransitionId !== transitionId) return;
            exitAnimation.cancel();
            activeAnimation = null;
        }

        if (currentTransitionId !== transitionId) return;
        main.replaceChildren(pageElement);
        currentRoute = route;
        window.scrollTo(0, 0);
        if (pageElement.matches(".auth-page")) {
            pageElement.querySelector("h1").focus({ preventScroll: true });
        }
        main.dispatchEvent(new CustomEvent("routechanged", {
            bubbles: true,
            detail: { ...routeChangeDetail, page: pageElement }
        }));

        if (animationsEnabled) {
            const enterAnimation = pageElement.animate(
                [
                    { opacity: 0, transform: "translateY(12px)" },
                    { opacity: 1, transform: "translateY(0)" }
                ],
                { duration: 220, easing: "ease-out" }
            );
            activeAnimation = enterAnimation;
            enterAnimation.finished
                .then(() => {
                    if (currentTransitionId === transitionId) {
                        activeAnimation = null;
                    }
                })
                .catch(() => {});
        }
    }
};

export default Router;
