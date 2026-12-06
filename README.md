# Coffee Masters

Coffee Masters is the authentication demo behind **The Daily Grind**, a coffee storefront built with Vite and vanilla JavaScript. You can try it from the [login page](https://archidemo-1.netlify.app/login).

## What changed in login

| Flow | How it works |
| --- | --- |
| Email and password | Enter your email first. **Continue** reveals the password field and any registered passkey option. Supported browsers can also retrieve a saved password. New password accounts require email confirmation. |
| Account recovery | Under **Email sign-in and account recovery**, request a new confirmation email, reset a forgotten password, or sign in with a single-use magic link. A password reset revokes outstanding grants and preserves enrolled second factors. |
| Social sign-in | Google uses Google Identity Services. Apple and GitHub appear when their credentials are configured. The server verifies each provider's identity before completing sign-in. |
| Passkeys | Register a discoverable passkey from **Your account**. Compatible browsers offer it when you focus the email field. You can also enter your email and choose **Log in with your Authenticator**. |
| Two-factor authentication | Enroll an authenticator app with a QR code or setup key. After signing in, enter a six-digit code or a single-use recovery code. The account page also lets you name and remove saved passkeys. |

## Run locally

Use Node.js 24 and open a terminal in the project directory. On Windows, prepare the local configuration with PowerShell.

```powershell
npm install
if (-not (Test-Path .env.local)) { Copy-Item .env.example .env.local }
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

For a fresh checkout, put the generated value in the empty `MFA_ENCRYPTION_KEY` field in `.env.local`. Keep that key across restarts so enrolled authenticator apps continue to work. Run `npm start` and open [localhost:3000/login](http://localhost:3000/login). The default local email preview writes each message to a temporary directory and prints the directory path in the server console.

## Architectural choices

- **One authentication implementation for two runtimes.** Express serves the local build and Netlify Functions handle hosted requests. Both call `authenticate()` in `backend/auth.js`, so changing a password rule, passkey check, or MFA requirement changes both deployments.
- **Storage follows the runtime.** Locally, SQLite imports the legacy account JSON on first startup. On Netlify, Blobs persists accounts across function invocations. Both use a version check before saving and retry conflicting updates. This lets two requests compete to redeem the same one-time link while only one succeeds. Account writes also enforce unique email addresses, provider identities, and passkey IDs.
- **Every sign-in method reaches the same MFA check.** After verifying a password, passkey, email link, or provider identity, the server checks whether the account requires a second factor. A completed sign-in issues a ten-minute grant for managing authenticators. The browser holds it in memory, and logout revokes it on the server.
- **Each credential is stored according to how it is verified.** Passwords use bcrypt. The account store retains digests for email links and recovery codes, public keys for passkeys, and encrypted authenticator-app secrets so the server can verify time-based codes.

## Tests and deployment

Run `npm test` for account validation, concurrent writes, email recovery, OAuth callbacks, MFA and the Netlify function backed by a local Blobs emulator. The provider tests use simulated responses and the email tests use local or simulated delivery.

Netlify builds with `npm run build`, publishes `dist/`, and loads functions from `netlify/functions/`. Before enabling live email or social sign-in, configure the sender, provider credentials, and callback URLs for your hostname. The deployment guide also lists the required encryption key and passkey origin settings. [Authentication configuration and migration guide](AUTHENTICATION.md)
