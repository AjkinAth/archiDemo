import Menu from "./Menu.js";

function showConnection() {
    const online = navigator.onLine;
    const savedMenu = Menu.source === "cache";
    const menuUnavailable = Menu.source === "unavailable";
    const indicator = document.querySelector("#connection-status");
    const notice = document.querySelector("#connection-notice");
    indicator.textContent = !online ? "Offline" : savedMenu || menuUnavailable ? "Menu unavailable online" : "Online";
    indicator.dataset.state = online && !savedMenu && !menuUnavailable ? "online" : "limited";
    let message = "";
    if (!online) {
        message = savedMenu ? "You’re offline. Showing the saved menu." : "You’re offline.";
        if (menuUnavailable) message += " Open the menu online once to save it on this device.";
        message += " Sign-in requires a connection.";
    } else if (savedMenu || menuUnavailable) {
        message = savedMenu ? "Couldn’t refresh the menu. Showing the saved copy." : "Couldn’t load the menu from the server.";
    }
    notice.hidden = !message;
    notice.textContent = message;
}

function formatBytes(bytes) {
    for (const [unit, size] of [["GB", 1e9], ["MB", 1e6], ["KB", 1e3]]) {
        if (bytes >= size) return (bytes / size).toLocaleString(undefined, { maximumFractionDigits: 1 }) + " " + unit;
    }
    return bytes + " B";
}

function setupStorage() {
    const details = document.querySelector("#device-storage");
    const unavailable = new Set();
    const messages = {
        menu: ["Menu storage available.", "Menu storage unavailable. The menu may need a connection next time."],
        cart: ["Cart storage available.", "Cart changes will last for this visit only."],
        images: ["Menu images saved on this device.", "Some menu images are unavailable offline."]
    };
    async function showEstimate() {
        const [estimate, persistent] = await Promise.allSettled([
            navigator.storage?.estimate?.(), navigator.storage?.persisted?.()
        ]);
        const { usage, quota } = estimate.value ?? {};
        document.querySelector("#storage-estimate").textContent = Number.isFinite(usage) && Number.isFinite(quota)
            ? `About ${formatBytes(usage)} of ${formatBytes(quota)} used by this site.`
            : "This browser does not report a storage estimate.";
        document.querySelector("#storage-retention").textContent = typeof persistent.value === "boolean"
            ? (persistent.value ? "Persistent storage is enabled." : "Your browser may clear saved data when space is low.")
            : "";
    }
    window.addEventListener("appstoragechange", ({ detail: { area, available } }) => {
        if (!Object.hasOwn(messages, area)) return;
        if (available) unavailable.delete(area);
        else unavailable.add(area);
        document.querySelector("#" + area + "-storage").textContent = messages[area][available ? 0 : 1];
        document.querySelector("#storage-label").textContent = unavailable.size ? "Device storage · limited" : "Device storage";
        if (details.open) void showEstimate();
    });
    details.addEventListener("toggle", () => { if (details.open) void showEstimate(); });
}

function setupInstall() {
    const controls = document.querySelector("#install-controls");
    const button = document.querySelector("#install-app");
    const help = document.querySelector("#install-help");
    const standalone = matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay)");
    let installed = navigator.standalone === true;
    let pendingPrompt;
    function updateControls() {
        controls.hidden = installed || standalone.matches;
        help.hidden = true;
        button.removeAttribute("aria-expanded");
        if (!pendingPrompt) button.setAttribute("aria-expanded", "false");
    }
    window.addEventListener("beforeinstallprompt", event => {
        event.preventDefault();
        pendingPrompt = event;
        updateControls();
    });
    window.addEventListener("appinstalled", () => {
        installed = true;
        pendingPrompt = undefined;
        updateControls();
    });
    standalone.addEventListener("change", updateControls);
    button.addEventListener("click", async () => {
        if (pendingPrompt) {
            const prompt = pendingPrompt;
            pendingPrompt = undefined;
            button.disabled = true;
            try {
                const choice = (await prompt.prompt()) ?? await prompt.userChoice;
                if (choice?.outcome === "accepted") installed = true;
                updateControls();
                return;
            } catch {
                // The browser can withdraw a prompt before the user clicks.
            } finally {
                button.disabled = false;
            }
        }
        const appleMobile = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
            (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
        help.textContent = appleMobile
            ? "In Safari, open Share, then choose Add to Home Screen."
            : "Open your browser menu and look for Install app or Add to Home Screen.";
        help.hidden = !help.hidden;
        button.setAttribute("aria-expanded", String(!help.hidden));
    });
    updateControls();
}

export function initAppStatus() {
    setupStorage();
    setupInstall();
    showConnection();
    window.addEventListener("offline", showConnection);
    window.addEventListener("appmenuchange", showConnection);
    window.addEventListener("online", () => {
        showConnection();
        void Menu.refresh().catch(error => console.warn("Could not refresh the menu.", error));
        navigator.serviceWorker?.getRegistration().then(registration => registration?.update())
            .catch(error => console.warn("Could not check for an app update.", error));
    });
}
