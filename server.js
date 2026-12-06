import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { authenticate } from "./backend/auth.js";
import { oauthCallback } from "./backend/oauth-callback.js";
import { openLocalStore } from "./backend/local-store.js";

const app = express();
const databasePath = process.env.AUTH_DB_PATH
    ? resolve(process.env.AUTH_DB_PATH)
    : fileURLToPath(new URL("./auth-users.json", import.meta.url));
const distPath = fileURLToPath(new URL("./dist/", import.meta.url));
const fileStore = openLocalStore(process.env.AUTH_SQLITE_PATH ?? databasePath + ".sqlite", databasePath);

app.use("/auth", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
app.all("/auth/callback/:provider", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) => {
    const result = oauthCallback(req.params.provider, req.method, req.method === "POST" ? req.body : req.query);
    res.set(Object.fromEntries(result.headers)).status(result.status).end();
});
app.use("/auth", express.json({ limit: "16kb" }));
app.post("/auth/:action", async (req, res) => {
    if (!req.is("application/json")) return res.status(415).json({ ok: false, message: "Expected JSON." });
    const localPort = req.socket.localPort;
    const response = await authenticate(req.params.action, req.body, fileStore, {
        origin: req.get("origin"), authorization: req.get("authorization"),
        allowedOrigins: process.env.WEBAUTHN_ORIGIN ? [process.env.WEBAUTHN_ORIGIN] : [
            `http://localhost:${localPort}`, `http://127.0.0.1:${localPort}`,
            "http://localhost:5173", "http://127.0.0.1:5173"
        ]
    });
    res.set(Object.fromEntries(response.headers));
    res.status(response.status).json(await response.json());
});

app.use("/auth", (error, req, res, next) => {
    if ([400, 413, 415].includes(error.status)) {
        const messages = {400: "Invalid request body.", 413: "Request is too large.", 415: "Unsupported content type."};
        return res.status(error.status).json({ ok: false, message: messages[error.status] });
    }

    console.error("Authentication service error", error.name);
    res.status(503).json({ ok: false, message: "Authentication is temporarily unavailable. Please try again." });
});
app.all("/auth/:action", (_req, res) => res.set("Allow", "POST").status(405).json({ ok: false, message: "Use POST." }));

app.use(express.static(distPath));
app.get(["/", "/login", "/register", "/account", "/order", /^\/product-.+$/], (req, res) => {
    res.sendFile("index.html", { root: distPath });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, "127.0.0.1", () => {
    console.log(`Listening on http://127.0.0.1:${port}`);
});
