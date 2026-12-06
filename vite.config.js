import { defineConfig } from "vite";

export default defineConfig({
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
