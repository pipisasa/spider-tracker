import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Db } from "@repo/db";
import { schema } from "@repo/db";
import { and, eq, lt } from "drizzle-orm";
import {
  connectClientAgent,
  loadClientApproval,
  resolveClientApprover,
} from "./client-agents";
import type { DeviceRequestDto } from "./contracts";
import { DomainError } from "./errors";
import { handleFrom } from "./handles";
import { deviceCodeInput } from "./schemas";
import { parseInput } from "./validate";

// OAuth 2.0 device authorization grant (RFC 8628) behind `spider login`.

const { deviceCodes } = schema;

export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
const DEVICE_CODE_RETENTION_MS = 24 * 60 * 60 * 1000;

// No vowels, so codes never spell words; no easily confused letters (RFC 8628 §6.1).
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";

const hash = (deviceCode: string) =>
  createHash("sha256").update(deviceCode).digest("hex");

function newUserCode() {
  const chars = Array.from(
    { length: 8 },
    () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)],
  );
  return `${chars.slice(0, 4).join("")}-${chars.slice(4).join("")}`;
}

/** Accepts "wdjb mjht", "WDJBMJHT" or "WDJB-MJHT". */
export function normalizeUserCode(input: string) {
  const letters = input.toUpperCase().replace(/[^A-Z]/g, "");
  return letters.length === 8
    ? `${letters.slice(0, 4)}-${letters.slice(4)}`
    : null;
}

export async function startDeviceAuthorization(db: Db, input: unknown) {
  const { client_name: clientName } = parseInput(deviceCodeInput, input ?? {});
  await db
    .delete(deviceCodes)
    .where(
      lt(
        deviceCodes.expiresAt,
        new Date(Date.now() - DEVICE_CODE_RETENTION_MS),
      ),
    );
  const deviceCode = randomBytes(32).toString("base64url");
  const userCode = newUserCode();
  await db.insert(deviceCodes).values({
    deviceCodeHash: hash(deviceCode),
    userCode,
    clientName,
    expiresAt: new Date(Date.now() + DEVICE_CODE_TTL_SECONDS * 1000),
  });
  return { deviceCode, userCode };
}

async function findByUserCode(db: Db, userCode: string) {
  const code = normalizeUserCode(userCode);
  const [row] = code
    ? await db
        .select()
        .from(deviceCodes)
        .where(eq(deviceCodes.userCode, code))
        .limit(1)
    : [];
  if (!row)
    throw new DomainError(
      "not_found",
      "That code isn't valid. Check it in your terminal and try again",
    );
  return row;
}

export async function getDeviceRequest(
  db: Db,
  userCode: string,
): Promise<DeviceRequestDto> {
  const row = await findByUserCode(db, userCode);
  return {
    userCode: row.userCode,
    clientName: row.clientName,
    status: row.status,
    expiresAt: row.expiresAt.toISOString(),
  };
}

/** The signed-in person approves (for one of their organizations) or denies a pending login. */
export async function decideDevice(
  db: Db,
  userId: string,
  userCode: string,
  decision: { approve: true; orgSlug: string } | { approve: false },
) {
  const row = await findByUserCode(db, userCode);
  if (row.status !== "pending")
    throw new DomainError("conflict", "This code has already been used");
  if (row.expiresAt <= new Date())
    throw new DomainError(
      "validation",
      "This code has expired. Run spider login again",
    );

  const pending = and(
    eq(deviceCodes.id, row.id),
    eq(deviceCodes.status, "pending"),
  );
  let updated: { id: string }[];
  if (!decision.approve) {
    updated = await db
      .update(deviceCodes)
      .set({ status: "denied" })
      .where(pending)
      .returning({ id: deviceCodes.id });
  } else {
    // The device becomes an agent; guests can't create agents.
    const { organization, actor } = await resolveClientApprover(
      db,
      userId,
      decision.orgSlug,
      "connect devices",
    );
    updated = await db
      .update(deviceCodes)
      .set({ status: "approved", orgId: organization.id, decidedBy: actor.id })
      .where(pending)
      .returning({ id: deviceCodes.id });
  }
  if (updated.length === 0)
    throw new DomainError("conflict", "This code has already been used");
}

export type DevicePollResult =
  | {
      status:
        | "authorization_pending"
        | "slow_down"
        | "expired_token"
        | "access_denied"
        | "invalid_grant";
    }
  | {
      status: "approved";
      secret: string;
      actor: typeof schema.actors.$inferSelect;
      /** The approver, who owns the device's agent. */
      ownerId: string;
      organization: typeof schema.organizations.$inferSelect;
    };

/**
 * Exchanges a device code for an API key once approved. The device gets its own agent
 * member owned by the approver ("spider CLI · MacBook"), reused on later logins.
 */
export async function pollDeviceToken(
  db: Db,
  deviceCode: string,
): Promise<DevicePollResult> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(deviceCodes)
      .where(eq(deviceCodes.deviceCodeHash, hash(deviceCode)))
      .for("update")
      .limit(1);
    if (!row || row.status === "consumed") return { status: "invalid_grant" };

    const now = new Date();
    const tooSoon =
      row.lastPolledAt &&
      now.getTime() - row.lastPolledAt.getTime() <
        (DEVICE_POLL_INTERVAL_SECONDS - 1) * 1000;
    await tx
      .update(deviceCodes)
      .set({ lastPolledAt: now })
      .where(eq(deviceCodes.id, row.id));

    if (row.status === "denied") return { status: "access_denied" };
    if (row.expiresAt <= now) return { status: "expired_token" };
    if (tooSoon) return { status: "slow_down" };
    if (row.status === "pending") return { status: "authorization_pending" };
    if (!row.orgId || !row.decidedBy) return { status: "invalid_grant" };

    const approval = await loadClientApproval(tx, row.orgId, row.decidedBy);
    if (approval.status !== "ok")
      return {
        status:
          approval.status === "denied" ? "access_denied" : "invalid_grant",
      };
    const { approver, organization } = approval;

    // The device acts for the approver; the same device name reuses its agent.
    const { agent, secret } = await connectClientAgent(tx, {
      approver,
      organization,
      source: "cli",
      name: `spider CLI · ${row.clientName}`,
      baseHandle: `cli-${handleFrom(row.clientName)}`.slice(0, 28),
      description: "Signed in with spider login",
      keyName: `spider login · ${now.toISOString().slice(0, 10)}`,
    });
    await tx
      .update(deviceCodes)
      .set({ status: "consumed" })
      .where(eq(deviceCodes.id, row.id));
    return {
      status: "approved",
      secret,
      actor: agent,
      ownerId: approver.id,
      organization,
    };
  });
}
