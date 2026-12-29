import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createChatGptAuthAttempt, exchangeChatGptToken } from "./chatgpt-oauth";
import {
  acceptedGrokVerificationLink,
  createGrokAuthAttempt,
  exchangeGrokToken,
  pollGrokDeviceToken,
  requestGrokDeviceCode,
} from "./grok-oauth";

describe("ChatGPT & Grok OAuth PKCE flows", () => {
  it("builds ChatGPT PKCE S256 URL, rejects bad state, and exchanges authorization code", async () => {
    const redirectUri = "http://127.0.0.1:43123/auth/callback";
    const attempt = createChatGptAuthAttempt({
      hostId: `urn:uuid:${randomUUID()}`,
      redirectUri,
    });
    const authUrl = new URL(attempt.url);
    expect(authUrl.origin).toBe("https://auth.openai.com");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state")!;

    expect(() => attempt.consume(`${redirectUri}?state=wrong&code=abc&client_id=cid_1`)).toThrow(
      /state/,
    );

    const grant = attempt.consume(`${redirectUri}?state=${state}&code=code_99&client_id=cid_123`);
    expect(grant.code).toBe("code_99");
    expect(grant.clientId).toBe("cid_123");

    // Ephemeral local issuer fixture. This exercises verification, never a production grant.
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const signed = encode({ kid: "test", alg: "RS256" }) + "." + encode({
      iss: "https://auth.openai.com", aud: grant.clientId, sub: "fixture", nonce: authUrl.searchParams.get("nonce"),
      email: "director@aivora.test", email_verified: true, iat: now, exp: now + 3600,
    });
    const idToken = signed + "." + sign("RSA-SHA256", Buffer.from(signed), privateKey).toString("base64url");
    const session = await exchangeChatGptToken(grant, async url =>
      String(url) === "https://auth.openai.com/.well-known/jwks.json"
        ? Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test" }] }) :
      new Response(
        JSON.stringify({
          access_token: "at_gpt_1",
          id_token: idToken, scope: "openid resource.invoke offline_access chatgpt.tokens.use.direct",
          refresh_token: "rt_gpt_1",
          expires_in: 3600,
          email: "director@aivora.test",
        }),
        { status: 200 },
      ),
    );
    expect(session.accessToken).toBe("at_gpt_1");
    expect(session.email).toBe("director@aivora.test");
  });

  it("does not replace an existing ChatGPT registration with a different callback client", () => {
    const redirectUri = "http://127.0.0.1:43123/auth/callback";
    const attempt = createChatGptAuthAttempt({ hostId: "test-host", clientId: "registered", redirectUri });
    const state = new URL(attempt.url).searchParams.get("state");
    expect(() => attempt.consume(`${redirectUri}?state=${state}&code=fixture&client_id=different`)).toThrow(/client_id/);
  });

  it("builds Grok PKCE S256 URL, validates device verification links strictly, and exchanges token", async () => {
    const redirectUri = "http://127.0.0.1:56121/callback";
    const attempt = createGrokAuthAttempt({ redirectUri });
    const authUrl = new URL(attempt.url);
    expect(authUrl.origin).toBe("https://auth.x.ai");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state")!;

    const { code } = attempt.consume(`${redirectUri}?state=${state}&code=grok_code_77`);
    expect(code).toBe("grok_code_77");

    expect(
      acceptedGrokVerificationLink("https://auth.x.ai/device?user_code=ABCD-1234", "ABCD-1234"),
    ).toBe("https://auth.x.ai/device?user_code=ABCD-1234");
    expect(() =>
      acceptedGrokVerificationLink("https://evil.example/device?user_code=ABCD-1234", "ABCD-1234"),
    ).toThrow();
    expect(() =>
      acceptedGrokVerificationLink("https://auth.x.ai/device?user_code=OTHER", "ABCD-1234"),
    ).toThrow();

    const session = await exchangeGrokToken(
      { code, verifier: attempt.verifier, redirectUri },
      async () =>
        new Response(
          JSON.stringify({ access_token: "at_grok_1", refresh_token: "rt_grok_1", expires_in: 3600 }),
          { status: 200 },
        ),
    );
    expect(session.accessToken).toBe("at_grok_1");
  });

  it("requests Grok Device Code and polls authorization_pending -> slow_down -> access_token", async () => {
    const prompt = await requestGrokDeviceCode(async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_code_99",
          user_code: "WXYZ-5678",
          verification_uri_complete: "https://auth.x.ai/device?user_code=WXYZ-5678",
          interval: 1,
          expires_in: 120,
        }),
        { status: 200 },
      ),
    );
    expect(prompt.userCode).toBe("WXYZ-5678");
    expect(prompt.verificationUrl).toBe("https://auth.x.ai/device?user_code=WXYZ-5678");

    let calls = 0;
    const session = await pollGrokDeviceToken(
      { deviceCode: prompt.deviceCode, intervalSec: 1, expiresInSec: 30 },
      async () => {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
        }
        if (calls === 2) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 });
        }
        return new Response(
          JSON.stringify({ access_token: "at_grok_dev", refresh_token: "rt_grok_dev", expires_in: 3600 }),
          { status: 200 },
        );
      },
      async () => undefined,
    );
    expect(calls).toBe(3);
    expect(session.accessToken).toBe("at_grok_dev");
  });
});
