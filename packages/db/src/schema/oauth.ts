import { sql } from "drizzle-orm";
import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { actors, organizations } from "./tenancy";

// OAuth 2.1 authorization code flow with PKCE for MCP clients (claude.ai connectors, Claude Code),
// per the MCP authorization spec. A connected client becomes an agent, and its access token is
// that agent's API key, so /mcp needs nothing new.

/** Clients registered with dynamic client registration (RFC 7591). Public: no secret. */
export const oauthClients = pgTable("oauth_clients", {
  id: uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`),
  /** The `client_id` given to the client: random, not the row id. */
  clientId: text("client_id").notNull().unique(),
  /** What the client calls itself, e.g. "Claude". */
  clientName: text("client_name").notNull(),
  /** Exact redirect URIs the client may use. */
  redirectUris: text("redirect_uris").array().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * One authorization request: created at /oauth/authorize, approved or denied by a signed-in
 * person on the consent page, then exchanged once for a token. Only a hash of the code is stored.
 */
export const oauthRequests = pgTable("oauth_requests", {
  id: uuid("id")
    .primaryKey()
    .default(sql`uuidv7()`),
  clientId: uuid("client_id")
    .notNull()
    .references(() => oauthClients.id, { onDelete: "cascade" }),
  redirectUri: text("redirect_uri").notNull(),
  /** The client's `state`, returned with the code or the error. */
  state: text("state"),
  /** PKCE S256 challenge. */
  codeChallenge: text("code_challenge").notNull(),
  /** RFC 8707 resource the token is for, when the client named one. */
  resource: text("resource"),
  status: text("status", {
    enum: ["pending", "approved", "denied", "consumed"],
  })
    .notNull()
    .default("pending"),
  codeHash: text("code_hash").unique(),
  orgId: uuid("org_id").references(() => organizations.id, {
    onDelete: "cascade",
  }),
  /** The person (actor) who approved or denied it. */
  decidedBy: uuid("decided_by").references(() => actors.id, {
    onDelete: "set null",
  }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});
