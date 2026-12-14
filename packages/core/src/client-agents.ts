import type { Db, Tx } from "@repo/db";
import { schema } from "@repo/db";
import { and, eq, isNull, like } from "drizzle-orm";
import {
  assertRole,
  resolveMembership,
  type ActivitySource,
  type ActorContext,
} from "./access";
import { issueApiKey } from "./agents";
import { recordActivity } from "./activity";
import { DomainError } from "./errors";

// A client a person connects from the browser (`spider login`, an MCP client over OAuth)
// becomes its own agent member owned by that person, with an API key.

const { actors, agents, organizations } = schema;

/**
 * The signed-in person connecting a client to one of their organizations. Only people may,
 * and not guests: the client becomes an agent, and guests can't create agents.
 */
export async function resolveClientApprover(
  db: Db,
  userId: string,
  orgSlug: string,
  what: string,
) {
  const { organization, actor } = await resolveMembership(db, userId, orgSlug);
  if (actor.type !== "human")
    throw new DomainError("forbidden", `Only people can ${what}`);
  assertRole(
    {
      orgId: organization.id,
      actorId: actor.id,
      role: actor.role,
      source: "api",
    },
    ["owner", "admin", "member"],
    what,
  );
  return { organization, actor };
}

export type ClientApproval =
  | { status: "denied" | "invalid" }
  | {
      status: "ok";
      approver: typeof actors.$inferSelect;
      organization: typeof organizations.$inferSelect;
    };

/**
 * Loads who approved a client and for which organization, when the key is minted. The approver
 * may have been deactivated or demoted to guest since approving: then it is `denied`.
 */
export async function loadClientApproval(
  tx: Tx,
  orgId: string,
  approverId: string,
): Promise<ClientApproval> {
  const [approver] = await tx
    .select()
    .from(actors)
    .where(eq(actors.id, approverId))
    .limit(1);
  const [organization] = await tx
    .select()
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  if (!approver || !organization) return { status: "invalid" };
  if (approver.deactivatedAt || approver.role === "guest")
    return { status: "denied" };
  return { status: "ok", approver, organization };
}

/**
 * Reuses the approver's agent of this name (a client connected again) or creates one with a free
 * handle from `baseHandle`, then issues it a new API key. The client acts with at most the
 * approver's role.
 */
export async function connectClientAgent(
  tx: Tx,
  {
    approver,
    organization,
    source,
    name,
    baseHandle,
    description,
    keyName,
  }: {
    approver: typeof actors.$inferSelect;
    organization: typeof organizations.$inferSelect;
    source: ActivitySource;
    /** The agent's name, e.g. "spider CLI · MacBook". */
    name: string;
    /** At most 28 characters, so a numeric suffix still fits a handle. */
    baseHandle: string;
    description: string;
    keyName: string;
  },
) {
  const ctx: ActorContext = {
    orgId: organization.id,
    actorId: approver.id,
    role: approver.role,
    source,
  };

  const [existing] = await tx
    .select({ actor: actors })
    .from(agents)
    .innerJoin(actors, eq(agents.actorId, actors.id))
    .where(
      and(
        eq(actors.orgId, organization.id),
        eq(agents.ownerId, approver.id),
        eq(actors.name, name),
        isNull(actors.deactivatedAt),
      ),
    )
    .limit(1);

  let agent = existing?.actor;
  if (!agent) {
    const taken = new Set(
      (
        await tx
          .select({ handle: actors.handle })
          .from(actors)
          .where(
            and(
              eq(actors.orgId, organization.id),
              like(actors.handle, `${baseHandle}%`),
            ),
          )
      ).map((r) => r.handle),
    );
    let handle = baseHandle;
    for (let n = 2; taken.has(handle); n++) handle = `${baseHandle}-${n}`;
    [agent] = await tx
      .insert(actors)
      .values({
        orgId: organization.id,
        type: "agent",
        name,
        handle,
        role: "member",
      })
      .returning();
    if (!agent) throw new Error("Failed to create the client's agent");
    await tx
      .insert(agents)
      .values({ actorId: agent.id, ownerId: approver.id, description });
    await recordActivity(tx, ctx, {
      entityType: "actor",
      entityId: agent.id,
      action: "agent.created",
      changes: { name, handle },
    });
  }

  const { secret } = await issueApiKey(tx, ctx, agent.id, keyName);
  return { agent, secret };
}
