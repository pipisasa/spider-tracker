import { createHash, randomBytes } from "node:crypto";
import type { Db } from "@repo/db";
import { schema } from "@repo/db";
import { and, eq, lt } from "drizzle-orm";
import {
  connectClientAgent,
  loadClientApproval,
  resolveClientApprover,
} from "./client-agents";
import type {
  OAuthClientRegistrationResponse,
  OAuthDecisionResponse,
  OAuthRequestDto,
  OAuthTokenResponse,
} from "./contracts";
import { DomainError } from "./errors";
import { handleFrom } from "./handles";
import { isUuid } from "./ids";
import { oauthClientRegistrationInput } from "./schemas";

// OAuth 2.1 authorization code grant with PKCE for MCP clients, as the MCP authorization spec
// asks: dynamic client registration (RFC 7591), S256 only, exact redirect URIs. The person
// approves on the web consent page; the client then gets its own agent, like `spider login`,
// and the access token is that agent's API key.

const { oauthClients, oauthRequests } = schema;

export const OAUTH_REQUEST_TTL_SECONDS = 600;
const OAUTH_REQUEST_RETENTION_MS = 24 * 60 * 60 * 1000;
/** The one scope: everything the agent's role allows over MCP and the API. */
export const OAUTH_SCOPE = "mcp";

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_target"
  | "access_denied"
  | "invalid_redirect_uri"
  | "invalid_client_metadata";

/** An error in the OAuth shape (`{ error, error_description }`), as OAuth clients expect. */
export class OAuthError extends Error {
  constructor(
    readonly error: OAuthErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OAuthError";
  }

  toJSON() {
    return { error: this.error, error_description: this.message };
  }
}

const sha256 = (value: string) => createHash("sha256").update(value);
const hashCode = (code: string) => sha256(code).digest("hex");

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Redirect URIs a client may register: https anywhere (e.g. claude.ai's
 * https://claude.ai/api/mcp/auth_callback), or http on this machine only (Claude Code, MCP
 * Inspector). No fragments (RFC 6749 §3.1.2).
 */
export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || uri.includes("#")) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** Adds query parameters to a redirect URI, keeping the ones it has. */
function withParams(uri: string, params: Record<string, string | null>) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

/** The same resource whether or not it ends in a slash. */
const sameResource = (a: string, b: string) =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

export async function registerOAuthClient(
  db: Db,
  input: unknown,
): Promise<OAuthClientRegistrationResponse> {
  const parsed = oauthClientRegistrationInput.safeParse(input ?? {});
  if (!parsed.success)
    throw new OAuthError(
      "invalid_client_metadata",
      "Send redirect_uris (1 to 10) and an optional client_name of at most 60 characters",
    );
  const { redirect_uris: redirectUris, client_name: clientName } = parsed.data;
  const refused = redirectUris.find((uri) => !isAllowedRedirectUri(uri));
  if (refused !== undefined)
    throw new OAuthError(
      "invalid_redirect_uri",
      `Redirect URIs must be https, or http on localhost, without a fragment: ${refused}`,
    );

  const clientId = randomBytes(24).toString("base64url");
  const [row] = await db
    .insert(oauthClients)
    .values({ clientId, clientName, redirectUris })
    .returning();
  if (!row) throw new Error("Failed to register the OAuth client");
  return {
    client_id: row.clientId,
    client_id_issued_at: Math.floor(row.createdAt.getTime() / 1000),
    client_name: row.clientName,
    redirect_uris: row.redirectUris,
    grant_types: ["authorization_code"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export type OAuthAuthorizeResult =
  /** Client or redirect URI can't be trusted: show the error, never redirect (RFC 6749 §4.1.2.1). */
  | { kind: "error"; error: OAuthError }
  /** Any other error goes back to the client. */
  | { kind: "redirect"; url: string }
  /** Valid: ask the signed-in person on the consent page. */
  | { kind: "consent"; requestId: string };

/** GET /oauth/authorize. `mcpResource` is this server's MCP URL, the only resource it serves. */
export async function startOAuthAuthorization(
  db: Db,
  params: Record<string, string | undefined>,
  mcpResource: string,
): Promise<OAuthAuthorizeResult> {
  const [client] = params.client_id
    ? await db
        .select()
        .from(oauthClients)
        .where(eq(oauthClients.clientId, params.client_id))
        .limit(1)
    : [];
  if (!client)
    return {
      kind: "error",
      error: new OAuthError(
        "invalid_client",
        "Unknown client_id. Register the client again",
      ),
    };

  // Without redirect_uri, a client with a single registered URI means that one.
  const redirectUri =
    params.redirect_uri ??
    (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined);
  if (!redirectUri || !client.redirectUris.includes(redirectUri))
    return {
      kind: "error",
      error: new OAuthError(
        "invalid_request",
        "redirect_uri isn't one the client registered",
      ),
    };

  const state = params.state ?? null;
  const fail = (error: OAuthErrorCode, description: string) => ({
    kind: "redirect" as const,
    url: withParams(redirectUri, {
      error,
      error_description: description,
      state,
    }),
  });
  if (params.response_type !== "code")
    return fail("unsupported_response_type", "Only response_type=code");
  if (!params.code_challenge || params.code_challenge_method !== "S256")
    return fail(
      "invalid_request",
      "PKCE is required: code_challenge with code_challenge_method=S256",
    );
  if (params.resource && !sameResource(params.resource, mcpResource))
    return fail("invalid_target", `This server serves ${mcpResource} only`);

  await db
    .delete(oauthRequests)
    .where(
      lt(
        oauthRequests.expiresAt,
        new Date(Date.now() - OAUTH_REQUEST_RETENTION_MS),
      ),
    );
  const [row] = await db
    .insert(oauthRequests)
    .values({
      clientId: client.id,
      redirectUri,
      state,
      codeChallenge: params.code_challenge,
      resource: params.resource ?? null,
      expiresAt: new Date(Date.now() + OAUTH_REQUEST_TTL_SECONDS * 1000),
    })
    .returning({ id: oauthRequests.id });
  if (!row) throw new Error("Failed to create the OAuth request");
  return { kind: "consent", requestId: row.id };
}

async function findRequest(db: Db, id: string) {
  const [row] = isUuid(id)
    ? await db
        .select({ request: oauthRequests, client: oauthClients })
        .from(oauthRequests)
        .innerJoin(oauthClients, eq(oauthRequests.clientId, oauthClients.id))
        .where(eq(oauthRequests.id, id))
        .limit(1)
    : [];
  if (!row)
    throw new DomainError(
      "not_found",
      "This request isn't valid. Start connecting again from the app",
    );
  return row;
}

export async function getOAuthRequest(
  db: Db,
  id: string,
): Promise<OAuthRequestDto> {
  const { request, client } = await findRequest(db, id);
  return {
    id: request.id,
    clientName: client.clientName,
    redirectOrigin: new URL(request.redirectUri).origin,
    status: request.status,
    expiresAt: request.expiresAt.toISOString(),
  };
}

/**
 * The signed-in person approves (for one of their organizations) or denies a client. Either way
 * the browser goes back to the client: with a one-time code, or with `error=access_denied`.
 */
export async function decideOAuthRequest(
  db: Db,
  userId: string,
  id: string,
  decision: { approve: true; orgSlug: string } | { approve: false },
): Promise<OAuthDecisionResponse> {
  const { request } = await findRequest(db, id);
  if (request.status !== "pending")
    throw new DomainError("conflict", "This request has already been used");
  if (request.expiresAt <= new Date())
    throw new DomainError(
      "validation",
      "This request has expired. Start connecting again from the app",
    );

  const pending = and(
    eq(oauthRequests.id, request.id),
    eq(oauthRequests.status, "pending"),
  );
  let updated: { id: string }[];
  let redirectTo: string;
  if (!decision.approve) {
    updated = await db
      .update(oauthRequests)
      .set({ status: "denied" })
      .where(pending)
      .returning({ id: oauthRequests.id });
    redirectTo = withParams(request.redirectUri, {
      error: "access_denied",
      error_description: "The request was denied",
      state: request.state,
    });
  } else {
    const { organization, actor } = await resolveClientApprover(
      db,
      userId,
      decision.orgSlug,
      "connect MCP clients",
    );
    const code = randomBytes(32).toString("base64url");
    updated = await db
      .update(oauthRequests)
      .set({
        status: "approved",
        codeHash: hashCode(code),
        orgId: organization.id,
        decidedBy: actor.id,
      })
      .where(pending)
      .returning({ id: oauthRequests.id });
    redirectTo = withParams(request.redirectUri, {
      code,
      state: request.state,
    });
  }
  if (updated.length === 0)
    throw new DomainError("conflict", "This request has already been used");
  return { redirectTo };
}

/** RFC 7636 §4.1: 43–128 unreserved characters. */
const CODE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

const text = (value: unknown) =>
  typeof value === "string" && value !== "" ? value : undefined;

/**
 * POST /oauth/token (authorization_code). Checks the code once, its client, redirect URI and
 * PKCE verifier, then creates or reuses the approver's agent for this client and issues its key.
 */
export async function exchangeOAuthCode(
  db: Db,
  input: Record<string, unknown>,
): Promise<OAuthTokenResponse> {
  if (input.grant_type !== "authorization_code")
    throw new OAuthError(
      "unsupported_grant_type",
      "Only grant_type=authorization_code",
    );
  const code = text(input.code);
  const clientId = text(input.client_id);
  const verifier = text(input.code_verifier);
  if (!code || !clientId || !verifier)
    throw new OAuthError(
      "invalid_request",
      "Send code, client_id and code_verifier",
    );
  const invalidGrant = (why: string) => new OAuthError("invalid_grant", why);

  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({ request: oauthRequests, client: oauthClients })
      .from(oauthRequests)
      .innerJoin(oauthClients, eq(oauthRequests.clientId, oauthClients.id))
      .where(eq(oauthRequests.codeHash, hashCode(code)))
      .for("update", { of: oauthRequests })
      .limit(1);
    if (!row || row.request.status !== "approved")
      throw invalidGrant("The code isn't valid or was already used");
    const { request, client } = row;
    if (request.expiresAt <= new Date())
      throw invalidGrant("The code has expired");
    if (client.clientId !== clientId)
      throw invalidGrant("The code was issued to another client");
    const redirectUri = text(input.redirect_uri);
    if (redirectUri !== undefined && redirectUri !== request.redirectUri)
      throw invalidGrant(
        "redirect_uri doesn't match the authorization request",
      );
    if (
      !CODE_VERIFIER.test(verifier) ||
      sha256(verifier).digest("base64url") !== request.codeChallenge
    )
      throw invalidGrant("code_verifier doesn't match the code_challenge");
    const resource = text(input.resource);
    if (
      resource !== undefined &&
      request.resource !== null &&
      !sameResource(resource, request.resource)
    )
      throw new OAuthError(
        "invalid_target",
        "resource doesn't match the authorization request",
      );
    if (!request.orgId || !request.decidedBy)
      throw invalidGrant("The request wasn't approved");

    const approval = await loadClientApproval(
      tx,
      request.orgId,
      request.decidedBy,
    );
    if (approval.status !== "ok")
      throw invalidGrant("The person who approved can no longer connect it");

    const { secret } = await connectClientAgent(tx, {
      approver: approval.approver,
      organization: approval.organization,
      source: "mcp",
      name: `MCP · ${client.clientName}`,
      baseHandle: `mcp-${handleFrom(client.clientName)}`.slice(0, 28),
      description: `Connected over OAuth from ${client.clientName}`,
      keyName: `OAuth · ${new Date().toISOString().slice(0, 10)}`,
    });
    await tx
      .update(oauthRequests)
      .set({ status: "consumed" })
      .where(eq(oauthRequests.id, request.id));
    return { access_token: secret, token_type: "Bearer", scope: OAUTH_SCOPE };
  });
}
