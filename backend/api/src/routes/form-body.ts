import type { Context } from "hono";

/** OAuth clients (RFC 6749, RFC 8628) may send JSON or form-encoded bodies. */
export async function readFormOrJson(
  c: Context,
): Promise<Record<string, unknown>> {
  const type = c.req.header("Content-Type") ?? "";
  if (type.includes("application/x-www-form-urlencoded"))
    return Object.fromEntries(new URLSearchParams(await c.req.text()));
  return (
    ((await c.req.json().catch(() => null)) as Record<
      string,
      unknown
    > | null) ?? {}
  );
}
