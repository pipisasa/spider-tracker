import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthDecisionResponse, OAuthRequestDto } from "@repo/core";
import { createDb, schema } from "@repo/db";
import { eq } from "drizzle-orm";
import { createHash } from "node:crypto";
import { createApp } from "./app";
import { createAuth } from "./auth";
import { loadEnv } from "./env";
import type { Mailer } from "./mailer";

const databaseUrl = process.env.TEST_DATABASE_URL;

const env = loadEnv({
  NODE_ENV: "test",
  DATABASE_URL: databaseUrl ?? "postgres://localhost:5432/unused",
  API_ORIGIN: "http://localhost:4000",
  WEB_ORIGIN: "http://localhost:5173",
  BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-123",
});

const sentLinks = new Map<string, string>();
const mailer: Mailer = {
  async sendMagicLink(email, url) {
    sentLinks.set(email, url);
  },
};

const db = createDb(env.DATABASE_URL);
const app = createApp({ db, auth: createAuth(db, env, mailer), env });

afterAll(() => db.$client.end());

const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const fetchApp = async (url: string | URL, init?: RequestInit) =>
  app.request(url.toString(), init);

const json = (body: unknown) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

describe("OAuth discovery (MCP authorization spec)", () => {
  test("a 401 from /mcp names the protected resource metadata", async () => {
    const res = await app.request("/mcp", {
      ...json({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer realm="spider-tracker", resource_metadata="http://localhost:4000/.well-known/oauth-protected-resource/mcp"',
    );
  });

  test("protected resource metadata points at this server (RFC 9728)", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        resource: "http://localhost:4000/mcp",
        authorization_servers: ["http://localhost:4000"],
      });
    }
  });

  test("authorization server metadata (RFC 8414)", async () => {
    const res = await app.request("/.well-known/oauth-authorization-server");
    expect(await res.json()).toMatchObject({
      issuer: "http://localhost:4000",
      authorization_endpoint: "http://localhost:4000/oauth/authorize",
      token_endpoint: "http://localhost:4000/oauth/token",
      registration_endpoint: "http://localhost:4000/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  test("registration refuses redirect URIs other than https or localhost", async () => {
    for (const uri of [
      "http://evil.example/cb",
      "https://claude.ai/cb#frag",
      "javascript:alert(1)",
    ]) {
      const res = await app.request(
        "/oauth/register",
        json({ client_name: "Bad", redirect_uris: [uri] }),
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
    const empty = await app.request("/oauth/register", json({}));
    expect(await empty.json()).toMatchObject({
      error: "invalid_client_metadata",
    });
  });

  test("the token endpoint only does authorization_code", async () => {
    const res = await app.request(
      "/oauth/token",
      json({ grant_type: "client_credentials" }),
    );
    expect(res.status).toBe(400);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ error: "unsupported_grant_type" });
  });
});

async function signIn(email: string): Promise<string> {
  await app.request("/api/auth/sign-in/magic-link", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: env.WEB_ORIGIN },
    body: JSON.stringify({ email, callbackURL: `${env.WEB_ORIGIN}/` }),
  });
  const link = new URL(sentLinks.get(email) ?? "");
  const verify = await app.request(link.pathname + link.search, {
    redirect: "manual",
  });
  return verify.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/** What claude.ai keeps for a connector: an in-memory OAuth client provider. */
class ConnectorProvider implements OAuthClientProvider {
  info: OAuthClientInformationMixed | undefined;
  saved: OAuthTokens | undefined;
  verifier = "";
  authorizationUrl: URL | undefined;

  get redirectUrl() {
    return CLAUDE_CALLBACK;
  }
  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "Claude",
      redirect_uris: [CLAUDE_CALLBACK],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return "state-123";
  }
  clientInformation() {
    return this.info;
  }
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.info = info;
  }
  tokens() {
    return this.saved;
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier;
  }
  codeVerifier() {
    return this.verifier;
  }
}

const transportFor = (provider: ConnectorProvider) =>
  new StreamableHTTPClientTransport(new URL(`${env.API_ORIGIN}/mcp`), {
    fetch: fetchApp,
    authProvider: provider,
  });

const withDb = databaseUrl ? describe : describe.skip;

withDb("OAuth sign-in for MCP clients", () => {
  const stamp = Date.now();
  const email = `oauth-${stamp}@example.com`;
  const slug = `oauth-${stamp}`;
  let cookie = "";

  afterAll(async () => {
    await db
      .delete(schema.organizations)
      .where(eq(schema.organizations.slug, slug));
    await db.delete(schema.user).where(eq(schema.user.email, email));
  });

  const asPerson = (method: string, path: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  /** /oauth/authorize as the browser sees it: the consent page's request id. */
  async function openConsent(authorizationUrl: URL) {
    const res = await app.request(
      authorizationUrl.pathname + authorizationUrl.search,
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    const consent = new URL(res.headers.get("Location") ?? "");
    expect(consent.origin + consent.pathname).toBe(
      `${env.WEB_ORIGIN}/oauth/authorize`,
    );
    return consent.searchParams.get("request") ?? "";
  }

  test("a claude.ai-like connector: 401 → discovery → registration → consent → token → tools", async () => {
    cookie = await signIn(email);
    await asPerson("POST", "/v1/organizations", { name: "OAuth Org", slug });

    const provider = new ConnectorProvider();
    const client = new Client({ name: "claude-ai", version: "0.0.0" });
    await expect(client.connect(transportFor(provider))).rejects.toThrow(
      /Unauthorized/,
    );

    expect(provider.info?.client_id).toBeString();
    const authorizationUrl = provider.authorizationUrl;
    if (!authorizationUrl) throw new Error("No authorization redirect");
    expect(authorizationUrl.origin + authorizationUrl.pathname).toBe(
      "http://localhost:4000/oauth/authorize",
    );
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe(
      "S256",
    );
    expect(authorizationUrl.searchParams.get("resource")).toBe(
      "http://localhost:4000/mcp",
    );

    const requestId = await openConsent(authorizationUrl);
    const request = (await (
      await asPerson("GET", `/v1/oauth/requests/${requestId}`)
    ).json()) as OAuthRequestDto;
    expect(request).toMatchObject({
      clientName: "Claude",
      redirectOrigin: "https://claude.ai",
      status: "pending",
    });

    const approve = await asPerson(
      "POST",
      `/v1/oauth/requests/${requestId}/approve`,
      { orgSlug: slug },
    );
    expect(approve.status).toBe(200);
    const back = new URL(
      ((await approve.json()) as OAuthDecisionResponse).redirectTo,
    );
    expect(back.origin + back.pathname).toBe(CLAUDE_CALLBACK);
    expect(back.searchParams.get("state")).toBe("state-123");
    const code = back.searchParams.get("code") ?? "";

    const transport = transportFor(provider);
    await transport.finishAuth(code);
    expect(provider.saved).toMatchObject({ token_type: "Bearer" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    await client.close();

    const whoami = await app.request("/v1/whoami", {
      headers: { Authorization: `Bearer ${provider.saved?.access_token}` },
    });
    expect(await whoami.json()).toMatchObject({
      actor: { name: "MCP · Claude", handle: "mcp-claude", type: "agent" },
      organization: { slug },
    });

    // A code works once.
    const again = await app.request(
      "/oauth/token",
      json({
        grant_type: "authorization_code",
        code,
        client_id: provider.info?.client_id,
        code_verifier: provider.verifier,
        redirect_uri: CLAUDE_CALLBACK,
      }),
    );
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });
    expect(
      (await asPerson("POST", `/v1/oauth/requests/${requestId}/deny`)).status,
    ).toBe(409);
  });

  test("connecting the same client again reuses its agent", async () => {
    const provider = new ConnectorProvider();
    const client = new Client({ name: "claude-ai", version: "0.0.0" });
    await expect(client.connect(transportFor(provider))).rejects.toThrow();
    const requestId = await openConsent(
      provider.authorizationUrl ?? new URL("x:"),
    );
    const { redirectTo } = (await (
      await asPerson("POST", `/v1/oauth/requests/${requestId}/approve`, {
        orgSlug: slug,
      })
    ).json()) as OAuthDecisionResponse;
    await transportFor(provider).finishAuth(
      new URL(redirectTo).searchParams.get("code") ?? "",
    );
    const whoami = await app.request("/v1/whoami", {
      headers: { Authorization: `Bearer ${provider.saved?.access_token}` },
    });
    expect(await whoami.json()).toMatchObject({
      actor: { handle: "mcp-claude" },
    });
  });

  /** Registers a client and returns a valid authorization query for it. */
  async function registered(verifier: string) {
    const reg = (await (
      await app.request(
        "/oauth/register",
        json({ client_name: "Probe", redirect_uris: [CLAUDE_CALLBACK] }),
      )
    ).json()) as { client_id: string };
    const params = new URLSearchParams({
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: CLAUDE_CALLBACK,
      state: "s1",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    return { clientId: reg.client_id, params };
  }

  test("a wrong code_verifier gets no token", async () => {
    const verifier = "v".repeat(50);
    const { clientId, params } = await registered(verifier);
    const requestId = await openConsent(
      new URL(`http://localhost:4000/oauth/authorize?${params}`),
    );
    const { redirectTo } = (await (
      await asPerson("POST", `/v1/oauth/requests/${requestId}/approve`, {
        orgSlug: slug,
      })
    ).json()) as OAuthDecisionResponse;
    const code = new URL(redirectTo).searchParams.get("code");
    const res = await app.request(
      "/oauth/token",
      json({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        code_verifier: "w".repeat(50),
      }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("denying sends access_denied back to the client with its state", async () => {
    const { params } = await registered("d".repeat(50));
    const requestId = await openConsent(
      new URL(`http://localhost:4000/oauth/authorize?${params}`),
    );
    const res = await asPerson("POST", `/v1/oauth/requests/${requestId}/deny`);
    const back = new URL(
      ((await res.json()) as OAuthDecisionResponse).redirectTo,
    );
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s1");
  });

  test("authorize: bad client or redirect URI is shown, other errors go back to the client", async () => {
    const { params } = await registered("p".repeat(50));

    const unknown = new URLSearchParams(params);
    unknown.set("client_id", "nope");
    const res1 = await app.request(`/oauth/authorize?${unknown}`, {
      redirect: "manual",
    });
    expect(res1.status).toBe(401);
    expect(await res1.json()).toMatchObject({ error: "invalid_client" });

    const otherRedirect = new URLSearchParams(params);
    otherRedirect.set("redirect_uri", "https://evil.example/cb");
    const res2 = await app.request(`/oauth/authorize?${otherRedirect}`, {
      redirect: "manual",
    });
    expect(res2.status).toBe(400);
    expect(res2.headers.get("Location")).toBeNull();

    const noPkce = new URLSearchParams(params);
    noPkce.delete("code_challenge");
    const res3 = await app.request(`/oauth/authorize?${noPkce}`, {
      redirect: "manual",
    });
    expect(res3.status).toBe(302);
    const back = new URL(res3.headers.get("Location") ?? "");
    expect(back.origin + back.pathname).toBe(CLAUDE_CALLBACK);
    expect(back.searchParams.get("error")).toBe("invalid_request");
    expect(back.searchParams.get("state")).toBe("s1");

    const otherResource = new URLSearchParams(params);
    otherResource.set("resource", "https://other.example/mcp");
    const res4 = await app.request(`/oauth/authorize?${otherResource}`, {
      redirect: "manual",
    });
    expect(
      new URL(res4.headers.get("Location") ?? "").searchParams.get("error"),
    ).toBe("invalid_target");
  });

  test("an agent key can't open the consent page", async () => {
    const res = await app.request(
      "/v1/oauth/requests/00000000-0000-0000-0000-000000000000",
      { headers: { Authorization: "Bearer spt_nope" } },
    );
    expect(res.status).toBe(401);
  });
});
