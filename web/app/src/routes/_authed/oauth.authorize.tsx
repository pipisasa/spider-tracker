import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api";
import type {
  OAuthDecisionResponse,
  OAuthRequestDto,
} from "@repo/core/contracts";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { PlugIcon } from "lucide-react";
import { useState } from "react";

// Consent page for MCP clients signing in over OAuth (claude.ai connectors, Claude Code).
// The API's /oauth/authorize sends the browser here; the decision sends it back to the client.
export const Route = createFileRoute("/_authed/oauth/authorize")({
  validateSearch: (search: Record<string, unknown>): { request?: string } =>
    typeof search.request === "string" ? { request: search.request } : {},
  component: OAuthAuthorizePage,
});

function OAuthAuthorizePage() {
  const { request } = Route.useSearch();
  return (
    <main className="flex min-h-svh items-center justify-center px-4">
      <Card className="w-full max-w-md">
        {request ? (
          <Decide id={request} />
        ) : (
          <CardHeader>
            <CardTitle>Nothing to approve</CardTitle>
            <CardDescription>
              Start connecting from the app you want to connect.
            </CardDescription>
          </CardHeader>
        )}
      </Card>
    </main>
  );
}

function Decide({ id }: { id: string }) {
  const { me } = Route.useRouteContext();
  // The client becomes an agent member; guests can't create agents.
  const memberships = me.memberships.filter((m) => m.actor.role !== "guest");
  const [orgSlug, setOrgSlug] = useState(
    memberships[0]?.organization.slug ?? "",
  );

  const request = useQuery({
    queryKey: ["oauth-request", id],
    queryFn: () =>
      api<OAuthRequestDto>(`/v1/oauth/requests/${encodeURIComponent(id)}`),
    retry: false,
  });

  const decide = useMutation({
    mutationFn: (approve: boolean) =>
      api<OAuthDecisionResponse>(
        `/v1/oauth/requests/${encodeURIComponent(id)}/${approve ? "approve" : "deny"}`,
        {
          method: "POST",
          body: JSON.stringify(approve ? { orgSlug } : {}),
        },
      ),
    // Back to the client, with the code or the refusal.
    onSuccess: ({ redirectTo }) => window.location.assign(redirectTo),
  });

  if (decide.isSuccess) return <CardHeader>Returning to the app…</CardHeader>;
  if (request.isPending) return <CardHeader>Loading…</CardHeader>;
  if (request.isError || !request.data) {
    return (
      <CardHeader>
        <CardTitle>Request not found</CardTitle>
        <CardDescription>
          {request.error?.message ??
            "Start connecting again from the app you want to connect."}
        </CardDescription>
      </CardHeader>
    );
  }

  const client = request.data;
  const expired = new Date(client.expiresAt) <= new Date();
  if (client.status !== "pending" || expired) {
    return (
      <CardHeader>
        <CardTitle>This request can't be used</CardTitle>
        <CardDescription>
          {expired ? "It has expired." : "It has already been used."} Start
          connecting again from the app.
        </CardDescription>
      </CardHeader>
    );
  }

  return (
    <>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PlugIcon className="size-5" />
          Connect “{client.clientName}”?
        </CardTitle>
        <CardDescription>
          It will return to <strong>{client.redirectOrigin}</strong> and get its
          own agent member with an API key, acting with at most your role over
          MCP. You can revoke it under Settings → Agents.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {memberships.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Guests can't connect MCP clients. Ask an owner or admin to change
            your role.
          </p>
        )}
        {memberships.length > 1 && (
          <div className="flex flex-col gap-2">
            <Label>Organization</Label>
            <Select value={orgSlug} onValueChange={setOrgSlug}>
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {memberships.map(({ organization }) => (
                  <SelectItem key={organization.id} value={organization.slug}>
                    {organization.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        {decide.isError && (
          <p className="text-sm text-destructive">{decide.error.message}</p>
        )}
        <div className="flex gap-2">
          {memberships.length > 0 && (
            <Button
              className="flex-1"
              disabled={decide.isPending || !orgSlug}
              onClick={() => decide.mutate(true)}
            >
              Approve
            </Button>
          )}
          <Button
            variant="outline"
            disabled={decide.isPending}
            onClick={() => decide.mutate(false)}
          >
            Deny
          </Button>
        </div>
      </CardContent>
    </>
  );
}
