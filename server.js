import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import express from "express";

const app = express();
const passwordCost = 10;
const dummyHash = await bcrypt.hash("unused password", passwordCost);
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

function findUser(email) {
    return users.find(user => user.email === email);
}

function readCredentials(body) {
    const { email, password } = body ?? {};
    if (typeof email !== "string" || typeof password !== "string") return null;

    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(normalizedEmail)) return null;
    if (!password || Buffer.byteLength(password, "utf8") > 72) return null;

    return { email: normalizedEmail, password };
}

app.use("/auth", express.json({ limit: "16kb" }));

app.post("/auth/login", async (req, res) => {
    const credentials = readCredentials(req.body);
    if (!credentials) return res.json(invalidData);

    const user = findUser(credentials.email);
    const matches = await bcrypt.compare(credentials.password, user?.password ?? dummyHash);
    if (!user || !matches) return res.json(invalidData);

    res.json({ ok: true, email: user.email, name: user.name });
});

app.post("/auth/register", async (req, res) => {
    const credentials = readCredentials(req.body);
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!credentials || !name) return res.json(invalidData);

    const { email, password } = credentials;
    const duplicate = { ok: false, message: "User already exists" };
    if (findUser(email)) return res.json(duplicate);

    const hash = await bcrypt.hash(password, passwordCost);
    if (findUser(email)) return res.json(duplicate);

    const nextUsers = [...users, { name, email, password: hash }];
    const temporaryPath = `${databasePath}.tmp`;
    writeFileSync(temporaryPath, JSON.stringify({ users: nextUsers }), { mode: 0o600 });
    renameSync(temporaryPath, databasePath);
    users = nextUsers;
    res.json({ ok: true });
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
