import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { OrgRole } from "@nakama/core";
import type { StoredUserRecord } from "@nakama/db";
import { z } from "zod";
import type { ServerOptions } from "../context";
import { createBrowserSessionResponse, isSecureRequest, json } from "../shared";
import type { HonoApp } from "../types";

/**
 * OpenID Connect single sign-on (authorization code flow with PKCE).
 *
 * Enabled when NAKAMA_OIDC_ISSUER, NAKAMA_OIDC_CLIENT_ID and
 * NAKAMA_OIDC_CLIENT_SECRET are set. The login page then shows an SSO button.
 *
 * Optional:
 * - NAKAMA_OIDC_LABEL: button text (default "Sign in with SSO")
 * - NAKAMA_OIDC_SCOPES: default "openid email profile"
 * - NAKAMA_OIDC_ALLOWED_DOMAINS: comma list of email domains allowed to sign in
 * - NAKAMA_OIDC_AUTO_PROVISION: "false" to sign in existing users only
 * - NAKAMA_OIDC_ORG_ID: org that new SSO users join (default: the first org)
 * - NAKAMA_OIDC_DEFAULT_ROLE: "member" (default) or "admin"
 * - NAKAMA_OIDC_REQUIRE_EMAIL_VERIFIED: "true" to refuse email_verified=false
 * - NAKAMA_OIDC_DISABLE_PASSWORD_LOGIN: "true" to hide the password form
 *   (the API still accepts passwords, so a local admin can recover access)
 */

const STATE_COOKIE = "nakama_oidc_state";

const STATE_TTL_SECONDS = 600;

const CALLBACK_PATH = "/v1/auth/oidc/callback";

interface OidcConfig {
  allowedDomains: string[];
  autoProvision: boolean;
  clientId: string;
  clientSecret: string;
  defaultRole: OrgRole;
  disablePasswordLogin: boolean;
  issuer: string;
  label: string;
  orgId: string | null;
  publicUrl: string | null;
  requireEmailVerified: boolean;
  scopes: string;
}

const discoverySchema = z.object({
  authorization_endpoint: z.string().url(),
  issuer: z.string().min(1),
  token_endpoint: z.string().url(),
  userinfo_endpoint: z.string().url().optional(),
});

type DiscoveryDocument = z.infer<typeof discoverySchema>;

const statePayloadSchema = z.object({
  exp: z.number(),
  nonce: z.string(),
  state: z.string(),
  verifier: z.string(),
});

type StatePayload = z.infer<typeof statePayloadSchema>;

const tokenResponseSchema = z.object({
  access_token: z.string().optional(),
  id_token: z.string().optional(),
});

const claimsSchema = z.object({
  aud: z.union([z.string(), z.array(z.string())]).optional(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  iss: z.string().optional(),
  name: z.string().optional(),
  nonce: z.string().optional(),
  preferred_username: z.string().optional(),
  sub: z.string().optional(),
});

type OidcClaims = z.infer<typeof claimsSchema>;

function readFlag(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();

  if (!value) {
    return fallback;
  }

  return value === "1" || value === "true" || value === "yes";
}

export function readOidcConfig(): OidcConfig | null {
  const issuer = process.env.NAKAMA_OIDC_ISSUER?.trim();
  const clientId = process.env.NAKAMA_OIDC_CLIENT_ID?.trim();
  const clientSecret = process.env.NAKAMA_OIDC_CLIENT_SECRET?.trim();

  if (!(issuer && clientId && clientSecret)) {
    return null;
  }

  const role = process.env.NAKAMA_OIDC_DEFAULT_ROLE?.trim();

  return {
    allowedDomains: (process.env.NAKAMA_OIDC_ALLOWED_DOMAINS ?? "")
      .split(",")
      .map((domain) => domain.trim().toLowerCase().replace(/^@/, ""))
      .filter(Boolean),
    autoProvision: readFlag("NAKAMA_OIDC_AUTO_PROVISION", true),
    clientId,
    clientSecret,
    defaultRole: role === "admin" ? "admin" : "member",
    disablePasswordLogin: readFlag("NAKAMA_OIDC_DISABLE_PASSWORD_LOGIN", false),
    issuer: issuer.replace(/\/+$/, ""),
    label: process.env.NAKAMA_OIDC_LABEL?.trim() || "Sign in with SSO",
    orgId: process.env.NAKAMA_OIDC_ORG_ID?.trim() || null,
    publicUrl:
      process.env.NAKAMA_WEB_PUBLIC_URL?.trim().replace(/\/+$/, "") || null,
    requireEmailVerified: readFlag("NAKAMA_OIDC_REQUIRE_EMAIL_VERIFIED", false),
    scopes: process.env.NAKAMA_OIDC_SCOPES?.trim() || "openid email profile",
  };
}

let discoveryCache: {
  at: number;
  doc: DiscoveryDocument;
  issuer: string;
} | null = null;

async function discover(config: OidcConfig): Promise<DiscoveryDocument> {
  if (
    discoveryCache &&
    discoveryCache.issuer === config.issuer &&
    Date.now() - discoveryCache.at < 3_600_000
  ) {
    return discoveryCache.doc;
  }

  const response = await fetch(
    `${config.issuer}/.well-known/openid-configuration`,
    { headers: { Accept: "application/json" } }
  );

  if (!response.ok) {
    throw new Error(`OIDC discovery failed (${response.status})`);
  }

  const parsed = discoverySchema.safeParse(await response.json());

  if (!parsed.success) {
    throw new Error("OIDC discovery document is incomplete");
  }

  const doc = parsed.data;

  discoveryCache = { at: Date.now(), doc, issuer: config.issuer };

  return doc;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function sign(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

function encodeState(payload: StatePayload, secret: string): string {
  const body = base64url(JSON.stringify(payload));

  return `${body}.${sign(body, secret)}`;
}

function decodeState(value: string, secret: string): StatePayload | null {
  const [body, signature] = value.split(".");

  if (!(body && signature)) {
    return null;
  }

  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(signature);

  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  try {
    const parsed = statePayloadSchema.safeParse(
      JSON.parse(Buffer.from(body, "base64url").toString("utf8"))
    );

    if (!parsed.success) {
      return null;
    }

    return parsed.data.exp > Date.now() / 1000 ? parsed.data : null;
  } catch {
    return null;
  }
}

function readCookie(request: Request, name: string): string | null {
  for (const part of request.headers.get("Cookie")?.split(";") ?? []) {
    const [key, ...rest] = part.trim().split("=");

    if (key === name && rest.length > 0) {
      return rest.join("=");
    }
  }

  return null;
}

function stateCookie(value: string, maxAge: number, secure: boolean): string {
  return [
    `${STATE_COOKIE}=${value}`,
    `Path=${CALLBACK_PATH}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function originFor(config: OidcConfig, request: Request): string {
  if (config.publicUrl) {
    return config.publicUrl;
  }

  const url = new URL(request.url);
  const proto = isSecureRequest(request) ? "https" : url.protocol.slice(0, -1);
  const host = request.headers.get("x-forwarded-host") ?? url.host;

  return `${proto}://${host}`;
}

function redirect(location: string, headers = new Headers()): Response {
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");

  return new Response(null, { headers, status: 302 });
}

function loginError(message: string, secure: boolean): Response {
  const headers = new Headers();
  headers.append("Set-Cookie", stateCookie("", 0, secure));

  return redirect(`/login?sso_error=${encodeURIComponent(message)}`, headers);
}

function decodeJwtPayload(token: string): OidcClaims | null {
  const part = token.split(".")[1];

  if (!part) {
    return null;
  }

  try {
    const parsed = claimsSchema.safeParse(
      JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    );

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function registerOidcAuthRoutes(
  app: HonoApp,
  options: ServerOptions
): void {
  const { authService, databaseAdapter, orgService } = options;

  app.get("/v1/auth/oidc/config", () => {
    const config = readOidcConfig();

    return json({
      disablePasswordLogin: config?.disablePasswordLogin ?? false,
      enabled: Boolean(config),
      label: config?.label ?? null,
      startUrl: config ? "/v1/auth/oidc/start" : null,
    });
  });

  app.get("/v1/auth/oidc/start", async (c) => {
    const config = readOidcConfig();
    const secure = isSecureRequest(c.req.raw);

    if (!config) {
      return loginError("SSO is not configured.", secure);
    }

    let doc: DiscoveryDocument;

    try {
      doc = await discover(config);
    } catch {
      return loginError("SSO provider is unreachable. Try again.", secure);
    }

    const verifier = base64url(randomBytes(32));

    const payload: StatePayload = {
      exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
      nonce: base64url(randomBytes(16)),
      state: base64url(randomBytes(16)),
      verifier,
    };

    const url = new URL(doc.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set(
      "redirect_uri",
      `${originFor(config, c.req.raw)}${CALLBACK_PATH}`
    );
    url.searchParams.set("scope", config.scopes);
    url.searchParams.set("state", payload.state);
    url.searchParams.set("nonce", payload.nonce);
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url")
    );
    url.searchParams.set("code_challenge_method", "S256");

    const headers = new Headers();
    headers.append(
      "Set-Cookie",
      stateCookie(
        encodeState(payload, config.clientSecret),
        STATE_TTL_SECONDS,
        secure
      )
    );

    return redirect(url.toString(), headers);
  });

  app.get(CALLBACK_PATH, async (c) => {
    const config = readOidcConfig();
    const request = c.req.raw;
    const secure = isSecureRequest(request);

    if (!(config && authService && databaseAdapter && orgService)) {
      return loginError("SSO is not configured.", secure);
    }

    const query = new URL(request.url).searchParams;

    if (query.get("error")) {
      return loginError(
        query.get("error_description") || "SSO sign-in was refused.",
        secure
      );
    }

    const cookie = readCookie(request, STATE_COOKIE);
    const saved = cookie ? decodeState(cookie, config.clientSecret) : null;
    const code = query.get("code");

    if (!(saved && code && query.get("state") === saved.state)) {
      return loginError("SSO session expired. Please try again.", secure);
    }

    let claims: OidcClaims;

    try {
      const doc = await discover(config);

      const tokenResponse = await fetch(doc.token_endpoint, {
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          code_verifier: saved.verifier,
          grant_type: "authorization_code",
          redirect_uri: `${originFor(config, request)}${CALLBACK_PATH}`,
        }),
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        method: "POST",
      });

      if (!tokenResponse.ok) {
        return loginError("SSO token exchange failed.", secure);
      }

      const parsedTokens = tokenResponseSchema.safeParse(
        await tokenResponse.json()
      );

      if (!parsedTokens.success) {
        return loginError("SSO token exchange failed.", secure);
      }

      const tokens = parsedTokens.data;

      // The ID token comes straight from the token endpoint over TLS, so its
      // issuer is authenticated by the connection (OIDC Core 3.1.3.7).
      const idClaims = tokens.id_token
        ? decodeJwtPayload(tokens.id_token)
        : null;

      if (!idClaims) {
        return loginError("SSO did not return an ID token.", secure);
      }

      const audience = idClaims.aud;

      const audienceOk = Array.isArray(audience)
        ? audience.includes(config.clientId)
        : audience === config.clientId;

      if (
        !audienceOk ||
        idClaims.nonce !== saved.nonce ||
        (idClaims.iss ?? "").replace(/\/+$/, "") !==
          doc.issuer.replace(/\/+$/, "")
      ) {
        return loginError("SSO ID token is not valid for this app.", secure);
      }

      claims = { ...idClaims };

      if (doc.userinfo_endpoint && tokens.access_token) {
        const info = await fetch(doc.userinfo_endpoint, {
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${tokens.access_token}`,
          },
        });

        if (info.ok) {
          const userinfo = claimsSchema.safeParse(await info.json());

          if (userinfo.success && userinfo.data.sub === idClaims.sub) {
            claims = { ...claims, ...userinfo.data };
          }
        }
      }
    } catch {
      return loginError("SSO provider is unreachable. Try again.", secure);
    }

    const email = (claims.email ?? "").trim().toLowerCase();

    if (!email.includes("@")) {
      return loginError("Your SSO account has no email address.", secure);
    }

    if (config.requireEmailVerified && claims.email_verified === false) {
      return loginError("Verify your email address in SSO first.", secure);
    }

    const domain = email.split("@").pop() ?? "";

    if (
      config.allowedDomains.length > 0 &&
      !config.allowedDomains.includes(domain)
    ) {
      return loginError("This account is not allowed to use Nakama.", secure);
    }

    const organizations = await orgService.listOrganizations();

    const targetOrg = config.orgId
      ? organizations.find((org) => org.id === config.orgId)
      : organizations[0];

    let user: StoredUserRecord | null =
      await databaseAdapter.getUserByEmail(email);

    const now = new Date().toISOString();

    if (user?.disabledAt) {
      return loginError("Your Nakama account is disabled.", secure);
    }

    if (!user) {
      if (!(config.autoProvision && targetOrg)) {
        return loginError(
          "No Nakama account for this email. Ask an admin for an invite.",
          secure
        );
      }

      const name =
        (claims.name ?? claims.preferred_username ?? "").trim() || null;

      user = {
        createdAt: now,
        email,
        id: `user_${crypto.randomUUID().replace(/-/g, "")}`,
        name,
        // Unusable random password: SSO users sign in through the provider.
        passwordHash: await authService.hashPassword(
          base64url(randomBytes(32))
        ),
        updatedAt: now,
      };
      await databaseAdapter.createUser(user);
    }

    let activeOrgId: string | null = null;

    if (targetOrg) {
      const member = await databaseAdapter.getOrgMember(targetOrg.id, user.id);

      if (member) {
        activeOrgId = targetOrg.id;
      } else if (config.autoProvision) {
        await databaseAdapter.upsertOrgMember({
          createdAt: now,
          orgId: targetOrg.id,
          role: config.defaultRole,
          userId: user.id,
        });
        activeOrgId = targetOrg.id;
      }
    }

    const session = await createBrowserSessionResponse(
      authService,
      databaseAdapter,
      user,
      { activeOrgId, request }
    );

    session.headers.append("Set-Cookie", stateCookie("", 0, secure));

    return redirect("/", session.headers);
  });
}
