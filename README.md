# Coffee Masters

Coffee Masters is the authentication demo behind **The Daily Grind**, a coffee storefront built with Vite and vanilla JavaScript. You can try it from the [login page](https://archidemo-1.netlify.app/login).

## What changed in login

| Flow | How it works |
| --- | --- |
| Email and password | Register on the hosted site and follow the confirmation email from Netlify Identity. On the login page, enter your email first. **Continue** reveals the password field and any registered passkey option. Supported browsers can also retrieve a saved password. |
| Email sign-in and account recovery | Enter your email on the login page and expand **Email sign-in and account recovery** to request a sign-in link, reset your password, or resend a registration confirmation. |
| Social sign-in | Google uses Google Identity Services. Apple and GitHub appear when their credentials are configured. The server verifies each provider's identity before completing sign-in. |
| Passkeys | Register a discoverable passkey from **Your account**. Compatible browsers offer it when you focus the email field. You can also enter your email and choose **Log in with your Authenticator**. |
| Two-factor authentication | Enroll an authenticator app with a QR code or setup key. After signing in, enter a six-digit code or a single-use recovery code. The account page also lets you name and remove saved passkeys. |

### Opening an email link

Open the newest message and enter the address that received it. Netlify can use the same email template for several actions. If the page asks which action you requested, use the choice that matches the button you clicked in Coffee Masters.

| What you requested | What to choose on the link page |
| --- | --- |
| **Email me a sign-in link** | Choose **Sign in with this link**. If you have enabled two-factor authentication, enter your second factor to finish signing in. |
| **Forgot your password?** | Choose **Reset your password**, enter the new password twice, then sign in with it. |
| Registration or **Resend confirmation email** | Choose **Confirm your email** and enter the password you chose at registration. If confirmation was interrupted, the replacement email may say “Password recovery.” |

If you refresh the form before submitting, reopen the link in your email. If you already used the link or it expired, request a fresh one.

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
- **Check the requested action before redeeming an email token.** The browser reads the Netlify token from the URL fragment, removes it from the address bar and keeps it in memory until submission. The server checks whether the submitted email and action fit the account before calling Netlify’s `/verify`, which consumes the token. This lets a user correct a mistaken action on the same link. After verification, the server matches the provider’s user ID and confirmed email to the account before completing the action.
- **The password verifier follows the account.** Netlify Identity verifies passwords for new hosted accounts. A stable Identity user ID links each one to the app's account record. Existing app-managed passwords and local registrations use bcrypt. Passkey public keys, recovery-code digests and encrypted authenticator-app secrets remain in the app's account store.

## Tests and deployment

Run `npm test` for account validation, concurrent writes, email recovery, OAuth callbacks, MFA and the Netlify function backed by a local Blobs emulator. Email regression tests cover correcting an action and retrying the same link, rejecting reuse after success, and resuming an interrupted registration confirmation. The provider tests use simulated responses and the email tests use local or simulated delivery. [Email-link tests](test/netlify-identity.test.js) · [Interrupted confirmation tests](test/pending-identity.test.js)

Netlify builds with `npm run build`, publishes `dist/`, and loads functions from `netlify/functions/`. Enable public registration and required email confirmation in Netlify Identity. The deployment guide covers the MFA encryption key, passkey origins, optional email sender and social sign-in credentials. [Authentication configuration and migration guide](AUTHENTICATION.md)
