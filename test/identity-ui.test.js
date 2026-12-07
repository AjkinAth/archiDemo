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
    for (const [url, kind, tokenType] of [
        ["/#confirmation_token=sample-token_1", "confirm", "signup"],
        ["/login?ref=email#recovery_token=sample-token_1", "reset", "recovery"]
    ]) {
        const { link, replacements } = open(url);
        assert.deepEqual(link, { kind, tokenType, chooseAction: true, token: "sample-token_1" });
        assert.deepEqual(replacements, [{ state: { route: "/login" }, title: "", path: "/login" }]);
    }
});

test("a hosted email action hint selects the requested action and is scrubbed with the token", () => {
    for (const [fragment, type, kinds] of [
        ["confirmation_token", "signup", ["magic", "reset", "confirm"]],
        ["recovery_token", "recovery", ["magic", "reset", "confirm"]]
    ]) {
        for (const kind of kinds) {
            const { link, replacements } = open("/login?email_flow=" + kind + "#" + fragment + "=fixture-token");
            assert.deepEqual(link, { kind, tokenType: type, chooseAction: false, token: "fixture-token" });
            assert.equal(replacements[0].path, "/login");
        }
    }
});

test("unknown or duplicate hints leave the recovery actions available", () => {
    for (const query of ["email_flow=unexpected", "email_flow=", "email_flow=magic&email_flow=reset"]) {
        const { link } = open("/login?" + query + "#recovery_token=fixture-token");
        assert.deepEqual(link, { kind: "reset", tokenType: "recovery", chooseAction: true, token: "fixture-token" });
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
