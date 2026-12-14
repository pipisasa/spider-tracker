import {
  DomainError,
  OAUTH_SCOPE,
  OAuthError,
  decideOAuthRequest,
  exchangeOAuthCode,
  getOAuthRequest,
  registerOAuthClient,
  startOAuthAuthorization,
} from "@repo/core";
import type { Db } from "@repo/db";
import { Hono, type Context } from "hono";
import type { Env } from "../env";
import type { AppEnv } from "../types";
import { readFormOrJson } from "./form-body";

/** Where MCP clients find this server's OAuth metadata (MCP authorization spec, RFC 9728/8414). */
export function oauthUrls(apiOrigin: string) {
  return {
    issuer: apiOrigin,
    mcpResource: `${apiOrigin}/mcp`,
    resourceMetadata: `${apiOrigin}/.well-known/oauth-protected-resource/mcp`,
  };
}

function oauthErrorResponse(c: Context, err: OAuthError) {
  // RFC 6749 §5.2: a bad client is 401, everything else 400.
  return c.json(err.toJSON(), err.error === "invalid_client" ? 401 : 400);
}

/**
 * Public OAuth endpoints for MCP clients: discovery metadata, dynamic client registration,
 * authorization (hands over to the web consent page) and token. Mounted at the root.
 */
export function oauthRoutes(db: Db, env: Env) {
  const app = new Hono<AppEnv>();
  const urls = oauthUrls(env.API_ORIGIN);

  const protectedResource = {
    resource: urls.mcpResource,
    authorization_servers: [urls.issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Spider Tracker",
  };
  // RFC 9728 §3.1: the resource's path is appended; the bare one serves clients that skip it.
  app.get("/.well-known/oauth-protected-resource", (c) =>
    c.json(protectedResource),
  );
  app.get("/.well-known/oauth-protected-resource/mcp", (c) =>
    c.json(protectedResource),
  );

  app.get("/.well-known/oauth-authorization-server", (c) =>
    c.json({
      issuer: urls.issuer,
      authorization_endpoint: `${urls.issuer}/oauth/authorize`,
      token_endpoint: `${urls.issuer}/oauth/token`,
      registration_endpoint: `${urls.issuer}/oauth/register`,
      scopes_supported: [OAUTH_SCOPE],
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      service_documentation: `${urls.issuer}/scalar`,
    }),
  );

  app.post("/oauth/register", async (c) => {
    try {
      return c.json(
        await registerOAuthClient(db, await readFormOrJson(c)),
        201,
      );
    } catch (err) {
      if (err instanceof OAuthError) return oauthErrorResponse(c, err);
      throw err;
    }
  });

  app.get("/oauth/authorize", async (c) => {
    const result = await startOAuthAuthorization(
      db,
      c.req.query(),
      urls.mcpResource,
    );
    if (result.kind === "error") return oauthErrorResponse(c, result.error);
    if (result.kind === "redirect") return c.redirect(result.url, 302);
    const consent = new URL("/oauth/authorize", env.WEB_ORIGIN);
    consent.searchParams.set("request", result.requestId);
    return c.redirect(consent.toString(), 302);
  });

  app.post("/oauth/token", async (c) => {
    // RFC 6749 §5.1: tokens are never cached.
    c.header("Cache-Control", "no-store");
    try {
      return c.json(await exchangeOAuthCode(db, await readFormOrJson(c)));
    } catch (err) {
      if (err instanceof OAuthError) return oauthErrorResponse(c, err);
      throw err;
    }
  });

  return app;
}

/** Signed-in routes for the consent page (mounted at /v1/oauth/requests). */
export function oauthApprovalRoutes(db: Db) {
  const app = new Hono<AppEnv>();

  const userId = (c: Context<AppEnv>) => {
    const user = c.get("user");
    if (!user)
      throw new DomainError("forbidden", "Only people can connect MCP clients");
    return user.id;
  };

  app.get("/:id", async (c) => {
    userId(c);
    return c.json(await getOAuthRequest(db, c.req.param("id")));
  });

  app.post("/:id/approve", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      orgSlug?: unknown;
    } | null;
    if (typeof body?.orgSlug !== "string")
      throw new DomainError("validation", "orgSlug is required");
    return c.json(
      await decideOAuthRequest(db, userId(c), c.req.param("id"), {
        approve: true,
        orgSlug: body.orgSlug,
      }),
    );
  });

  app.post("/:id/deny", async (c) =>
    c.json(
      await decideOAuthRequest(db, userId(c), c.req.param("id"), {
        approve: false,
      }),
    ),
  );

  return app;
}
