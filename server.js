import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { authenticate } from "./backend/auth.js";

const app = express();
const databasePath = process.env.AUTH_DB_PATH
    ? resolve(process.env.AUTH_DB_PATH)
    : fileURLToPath(new URL("./auth-users.json", import.meta.url));
const distPath = fileURLToPath(new URL("./dist/", import.meta.url));
const invalidData = { ok: false, message: "Data is invalid" };

let users = [];
try {
    ({ users } = JSON.parse(readFileSync(databasePath, "utf8")));
} catch (error) {
    if (error.code !== "ENOENT") throw error;
}

const fileStore = {
    read() { return { users, version: users }; },
    save(nextUsers, version) {
        if (users !== version) return false;
        const temporaryPath = `${databasePath}.tmp`;
        writeFileSync(temporaryPath, JSON.stringify({ users: nextUsers }), { mode: 0o600 });
        renameSync(temporaryPath, databasePath);
        users = nextUsers;
        return true;
    }
};

app.use("/auth", express.json({ limit: "16kb" }));
app.post("/auth/:action", async (req, res) => {
    const response = await authenticate(req.params.action, req.body, fileStore);
    res.status(response.status).json(await response.json());
});

app.use("/auth", (error, req, res, next) => {
    if (error.status === 400 || error.status === 413) {
        return res.status(error.status).json(invalidData);
    }

    console.error(error);
    res.status(500).json({ ok: false, message: "Authentication is temporarily unavailable." });
});

app.use(express.static(distPath));
app.get(["/", "/login", "/register", "/account", "/order", /^\/product-.+$/], (req, res) => {
    res.sendFile("index.html", { root: distPath });
});

const port = Number(process.env.PORT ?? 3000);
app.listen(port, "127.0.0.1", () => {
    console.log(`Listening on http://127.0.0.1:${port}`);
});
