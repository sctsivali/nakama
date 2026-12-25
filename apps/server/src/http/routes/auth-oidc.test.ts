import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryDatabaseAdapter } from "@nakama/db";
import { AgentService } from "../../services/agent-service";
import { createMinimalHonoApp } from "../test-app-helpers";
import { setupFreshInstallSession } from "../test-session-helpers";

const ISSUER = "https://sso.example.test/application/o/nakama";

const ORIGIN = "https://nakama.example.test";

const realFetch = globalThis.fetch;

const OIDC_ENV = [
  "NAKAMA_OIDC_ISSUER",
  "NAKAMA_OIDC_CLIENT_ID",
  "NAKAMA_OIDC_CLIENT_SECRET",
  "NAKAMA_OIDC_ALLOWED_DOMAINS",
  "NAKAMA_WEB_PUBLIC_URL",
];

interface TestClaims {
  aud: string;
  email: string;
  iss: string;
  nonce: string;
  sub: string;
}

function idToken(claims: TestClaims): string {
  const part = (value: TestClaims | { alg: string }) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");

  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

function mockProvider(email: string, override: Partial<TestClaims> = {}) {
  let nonce = "";
  // SAFETY: test double; it only implements the fetch call shape the OIDC routes use.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);

    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({
        authorization_endpoint: `${ISSUER}/authorize`,
        issuer: `${ISSUER}/`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
      });
    }

    if (url === `${ISSUER}/token`) {
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("code_verifier")).toBeTruthy();

      return Response.json({
        access_token: "at",
        id_token: idToken({
          aud: "nakama",
          email,
          iss: `${ISSUER}/`,
          nonce,
          sub: "u1",
          ...override,
        }),
      });
    }

    if (url === `${ISSUER}/userinfo`) {
      return Response.json({ email, name: "Staff", sub: "u1" });
    }

    return realFetch(input, init);
  }) as typeof fetch;

  return {
    setNonce(value: string) {
      nonce = value;
    },
  };
}

async function createApp() {
  process.env.NAKAMA_CONFIG_DIR = await mkdtemp(
    join(tmpdir(), "nakama-auth-oidc-")
  );
  const databaseAdapter = createInMemoryDatabaseAdapter();

  const { app } = await createMinimalHonoApp({
    agent: new AgentService(null, null, databaseAdapter),
    databaseAdapter,
  });

  return { app, databaseAdapter };
}

async function startAndCallback(
  app: { fetch: (request: Request) => Response | Promise<Response> },
  provider: ReturnType<typeof mockProvider>
) {
  const start = await app.fetch(new Request(`${ORIGIN}/v1/auth/oidc/start`));
  expect(start.status).toBe(302);
  const authorize = new URL(start.headers.get("Location") ?? "");
  expect(authorize.searchParams.get("redirect_uri")).toBe(
    `${ORIGIN}/v1/auth/oidc/callback`
  );
  provider.setNonce(authorize.searchParams.get("nonce") ?? "");
  const cookie = (start.headers.get("Set-Cookie") ?? "").split(";")[0];

  return app.fetch(
    new Request(
      `${ORIGIN}/v1/auth/oidc/callback?code=abc&state=${authorize.searchParams.get("state")}`,
      { headers: { Cookie: cookie } }
    )
  );
}

describe("OIDC sign-in", () => {
  beforeEach(() => {
    process.env.NAKAMA_OIDC_ISSUER = ISSUER;
    process.env.NAKAMA_OIDC_CLIENT_ID = "nakama";
    process.env.NAKAMA_OIDC_CLIENT_SECRET = "secret";
    process.env.NAKAMA_OIDC_ALLOWED_DOMAINS = "example.test";
    process.env.NAKAMA_WEB_PUBLIC_URL = ORIGIN;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;

    for (const name of OIDC_ENV) {
      delete process.env[name];
    }
  });

  test("config reports SSO as enabled", async () => {
    const { app } = await createApp();

    const response = await app.fetch(
      new Request(`${ORIGIN}/v1/auth/oidc/config`)
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ enabled: true });
  });

  test("new staff user is created, joins the org and gets a session", async () => {
    const { app, databaseAdapter } = await createApp();
    await setupFreshInstallSession(app, databaseAdapter);
    const provider = mockProvider("staff@example.test");
    const response = await startAndCallback(app, provider);

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/");
    expect(response.headers.get("Set-Cookie")).toContain("HttpOnly");

    const user = await databaseAdapter.getUserByEmail("staff@example.test");
    expect(user).not.toBeNull();
    const [org] = await databaseAdapter.listOrganizations();

    const member = await databaseAdapter.getOrgMember(
      org?.id ?? "",
      user?.id ?? ""
    );

    expect(member?.role).toBe("member");
  });

  test("email outside the allowed domains is refused", async () => {
    const { app, databaseAdapter } = await createApp();
    await setupFreshInstallSession(app, databaseAdapter);
    const provider = mockProvider("someone@other.test");
    const response = await startAndCallback(app, provider);

    expect(response.headers.get("Location")).toStartWith("/login?sso_error=");
    expect(await databaseAdapter.getUserByEmail("someone@other.test")).toBe(
      null
    );
  });

  test("a wrong nonce is refused", async () => {
    const { app, databaseAdapter } = await createApp();
    await setupFreshInstallSession(app, databaseAdapter);
    const provider = mockProvider("staff@example.test", { nonce: "forged" });
    const response = await startAndCallback(app, provider);

    expect(response.headers.get("Location")).toStartWith("/login?sso_error=");
    expect(await databaseAdapter.getUserByEmail("staff@example.test")).toBe(
      null
    );
  });

  test("callback without the state cookie is refused", async () => {
    const { app } = await createApp();

    const response = await app.fetch(
      new Request(`${ORIGIN}/v1/auth/oidc/callback?code=abc&state=x`)
    );

    expect(response.headers.get("Location")).toStartWith("/login?sso_error=");
  });
});
