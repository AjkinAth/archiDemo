import assert from "node:assert/strict";
import test from "node:test";
import { takeIdentityLink } from "../src/services/EmailAuth.js";

function open(url, state, restoreHistory = false) {
    const replacements = [];
    const link = takeIdentityLink(new URL(url, "https://example.test"), {
        state,
        replaceState(state, title, path) { replacements.push({ state, title, path }); }
    }, restoreHistory);
    return { link, replacements };
}

test("Netlify email links reach the login screen without keeping a token in history", () => {
    for (const [url, kind, tokenType] of [
        ["/#confirmation_token=sample-token_1", "confirm", "signup"],
        ["/login?ref=email#recovery_token=sample-token_1", "reset", "recovery"]
    ]) {
        const { link, replacements } = open(url);
        assert.deepEqual(link, { kind, tokenType, chooseAction: true, token: "sample-token_1" });
        assert.deepEqual(replacements, [{ state: { route: "/login", emailLink: kind }, title: "", path: "/login" }]);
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
    for (const url of ["/login#email-action=confirm&token=legacy", "/login?email_flow=magic#oauth=github&state=state", "/#menu", "/register"]) {
        assert.deepEqual(open(url), { link: null, replacements: [] });
    }
});

test("a missing fragment on an email action shows recovery guidance", () => {
    for (const path of ["/", "/login", "/login/"]) {
        for (const kind of ["confirm", "magic", "reset"]) {
            const result = open(path + "?email_flow=" + kind);
            assert.deepEqual(result.link, { kind, token: null });
            assert.deepEqual(result.replacements, [{ state: { route: "/login", emailLink: kind }, title: "", path: "/login" }]);
        }
    }
});

test("reload and browser history identify a scrubbed callback while an ordinary login still opens", () => {
    const { state } = open("/#recovery_token=synthetic-secret").replacements[0];
    assert.deepEqual(open("/login", state, true), { link: { kind: "reset", token: null }, replacements: [] });
    // Both popstate and hashchange can fire for one same-document navigation.
    // The second event sees the clean URL and should leave the new form alone.
    assert.deepEqual(open("/login", state), { link: null, replacements: [] });
    for (const entry of [null, { route: "/login" }, { route: "/login", emailLink: "__proto__" }]) {
        assert.deepEqual(open("/login", entry, true), { link: null, replacements: [] });
    }
});
