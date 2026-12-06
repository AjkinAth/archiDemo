export function providerConfig(provider, origin) {
    if (provider === "github" && process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
        return { id: process.env.GITHUB_CLIENT_ID, secret: process.env.GITHUB_CLIENT_SECRET };
    }
    if (provider === "apple" && origin.startsWith("https://") && process.env.APPLE_CLIENT_ID &&
        process.env.APPLE_TEAM_ID && process.env.APPLE_KEY_ID && process.env.APPLE_PRIVATE_KEY) {
        return {
            id: process.env.APPLE_CLIENT_ID, team: process.env.APPLE_TEAM_ID,
            keyId: process.env.APPLE_KEY_ID, secret: process.env.APPLE_PRIVATE_KEY.replace(/\\n/g, "\n")
        };
    }
    return null;
}

export function canOAuthSignIn(user, context) {
    const origin = context.origin;
    return Boolean(origin && context.allowedOrigins?.includes(origin) &&
        ["apple", "github"].some(provider => user.federated?.[provider + "Subject"] && providerConfig(provider, origin)));
}
