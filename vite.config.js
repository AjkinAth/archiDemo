import { defineConfig } from "vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function offlineShell() {
    return {
        name: "coffee-masters-offline-shell",
        apply: "build",
        generateBundle: {
            order: "post",
            handler(_options, bundle) {
                const worker = bundle["sw.js"];
                const manifest = JSON.parse(readFileSync("public/manifest.webmanifest", "utf8"));
                const publicFiles = new Set([
                    "/manifest.webmanifest", "/favicon.svg", "/icons.svg", ...manifest.icons.map(icon => icon.src)
                ]);
                const files = ["/"];
                const version = createHash("sha256").update(worker.code).update(bundle["index.html"].source);
                for (const [name, asset] of Object.entries(bundle).sort(([a], [b]) => a.localeCompare(b))) {
                    if (name === "sw.js" || !/\.(?:js|css)$/.test(name)) continue;
                    files.push("/" + name);
                    version.update(name).update(asset.type === "chunk" ? asset.code : asset.source);
                }
                for (const path of publicFiles) {
                    files.push(path);
                    version.update(path).update(readFileSync(resolve("public", "." + path)));
                }
                const name = "cm-shell-" + version.digest("hex").slice(0, 16);
                worker.code = `self.COFFEE_MASTERS_SHELL=${JSON.stringify({ name, files })};\n${worker.code}`;
            }
        }
    };
}

export default defineConfig({
    plugins: [offlineShell()],
    build: {
        rolldownOptions: {
            input: ["index.html", "sw.js"],
            output: {
                entryFileNames: chunk => chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js"
            }
        }
    },
    server: {
        fs: {
            deny: [
                ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der,p8}", ".npmrc", ".yarnrc.yml",
                "**/.git/**", "auth-users.json*", "*.sqlite", "*.sqlite-*"
            ]
        },
        proxy: {
            "/auth": `http://127.0.0.1:${process.env.PORT ?? 3000}`
        }
    }
});
