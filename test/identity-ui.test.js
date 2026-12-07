import assert from "node:assert/strict";
import test from "node:test";
import { takeIdentityLink } from "../src/services/EmailAuth.js";

function open(url) {
    const replacements = [];
    const link = takeIdentityLink(new URL(url, "https://example.test"), {
        replaceState(state, title, path) { replacements.push({ state, title, path }); }
    });
    return { link, replacements };
}

test("Netlify email links reach the login screen without keeping a token in history", () => {
    for (const [url, kind] of [
        ["/#confirmation_token=sample-token_1", "confirm"],
        ["/login?ref=email#recovery_token=sample-token_1", "reset"]
    ]) {
        const { link, replacements } = open(url);
        assert.deepEqual(link, { kind, token: "sample-token_1" });
        assert.deepEqual(replacements, [{ state: { route: "/login" }, title: "", path: "/login" }]);
    }
});

test("a malformed or ambiguous Identity link is stripped and cannot be submitted", () => {
    for (const hash of ["confirmation_token=", "recovery_token=bad%20value",
        "confirmation_token=first&confirmation_token=second", "recovery_token=one&confirmation_token=two"]) {
        const { link, replacements } = open("/#" + hash);
        assert.equal(link.token, null);
        assert.equal(replacements.length, 1);
    }
});

test("legacy mail, OAuth returns, and storefront anchors keep their own routing", () => {
    for (const url of ["/login#email-action=confirm&token=legacy", "/login#oauth=github&state=state", "/#menu", "/register"]) {
        assert.deepEqual(open(url), { link: null, replacements: [] });
    }
});
