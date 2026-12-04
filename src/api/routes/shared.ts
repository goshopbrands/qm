import { orgId as configOrgId, orgScope as configOrgScope } from "../../config.ts";
import { scopeId, type Principal } from "../../types.ts";
import type { CapabilityClaims } from "../../auth/capability-token.ts";
import type { AuditEvent } from "../../audit/audit-log.ts";
import { adminStatusFromGrants } from "../../admin/admin-service.ts";
import { managerRefusal } from "../../admin/manager-access.ts";
import { canonicalPerson, samePerson } from "../../directory/person.ts";
import { isTerminal, type Run } from "../../runs/run-store.ts";
import type { ServerDeps } from "../deps.ts";
import { tenantOf, type ApiCtx, type BaseCtx } from "./route.ts";
import type { Tenant } from "../../tenants/context.ts";
import { headerValue, sendJson } from "../http.ts";
import { currentModelRequestContext } from "../../model/request-context.ts";
import { constantTimeEqual } from "../../util/crypto.ts";

export const orgScope = (_deps?: unknown): string => configOrgScope();

export function exportTokenAccepted(ctx: Pick<BaseCtx, "req" | "res">, token: string | undefined): boolean {
  if (!token) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return false;
  }
  const authorization = ctx.req.headers.authorization;
  if (typeof authorization === "string" && constantTimeEqual(authorization, `Bearer ${token}`)) return true;
  sendJson(ctx.res, 401, { error: "unauthorized" });
  return false;
}

export { isObj } from "../../util/objects.ts";

export function personalCapability(ctx: Pick<ApiCtx, "capability" | "actor">): CapabilityClaims | null {
  if (ctx.capability) return ctx.capability;
  return ctx.actor ? { actorId: ctx.actor.p, scopeId: scopeId("personal", ctx.actor.p), exp: ctx.actor.exp } : null;
}

export function audit(ctx: Pick<ApiCtx, "deps" | "tenant">, e: Omit<AuditEvent, "at">): void {
  ctx.deps.auditLog?.record(tenantOf(ctx), { at: Date.now(), ...e });
}

function rawAdminActor(ctx: Pick<ApiCtx, "req" | "deps" | "capability" | "actor">): Principal | null {
  if (ctx.capability) return { id: ctx.capability.actorId, type: "internal" };
  if (ctx.actor)
    return ctx.deps.admin?.resolveActor(`${ctx.actor.p}@${configOrgId()}`) ?? { id: ctx.actor.p, type: "internal" };
  return ctx.deps.admin?.resolveActor(headerValue(ctx.req, "x-admin-actor")) ?? null;
}

const adminRoleByRequest = new WeakMap<object, string>();
export function adminActorFrom(ctx: Pick<ApiCtx, "req" | "deps" | "capability" | "actor">): Principal | null {
  const actor = rawAdminActor(ctx);
  return actor ? { ...actor, id: canonicalPerson(actor.id) } : null;
}

async function adminRole(deps: ServerDeps, tenant: Tenant, principalId: string) {
  const id = canonicalPerson(principalId);
  if (!(await activePrincipal(deps, id))) return "inactive";
  return adminStatusFromGrants((await deps.admin?.listGrants(tenant)) ?? [], id).role;
}

export async function adminStanding(
  deps: ServerDeps,
  tenant: Tenant,
  principalId: string,
): Promise<"inactive" | "admin" | "member"> {
  const role = await adminRole(deps, tenant, principalId);
  if (role === "inactive") return role;
  return role === "org_admin" ? "admin" : "member";
}

export async function authorizeAdmin(
  ctx: Pick<ApiCtx, "req" | "res" | "deps" | "capability" | "actor" | "tenant">,
  scope: string,
): Promise<Principal | null> {
  const { res, deps } = ctx;
  const admin = deps.admin;
  if (!admin) {
    sendJson(res, 404, { error: "not_found" });
    return null;
  }
  const actor = adminActorFrom(ctx);
  const role = actor ? await adminRole(deps, tenantOf(ctx), actor.id) : undefined;
  if (role === "inactive") {
    sendJson(res, 403, { error: "forbidden", message: "this principal is no longer active" });
    return null;
  }
  if (actor && role) {
    const refusal =
      role === "org_admin"
        ? null
        : await managerRefusal(ctx.req, scope, (target) => admin.canReadScope(actor.id, target).catch(() => false));
    if (refusal) {
      sendJson(res, 403, { error: "forbidden", message: refusal });
      return null;
    }
    adminRoleByRequest.set(ctx.req, role);
    Object.assign(currentModelRequestContext(), { actorId: actor.id, scopeId: scope });
    return actor;
  }
  sendJson(res, 403, { error: "forbidden", message: "admin grant required for this scope" });
  return null;
}

export async function actsAsManager(
  ctx: Pick<ApiCtx, "deps" | "req" | "tenant">,
  actor: Pick<Principal, "id">,
): Promise<boolean> {
  return (await adminScopeReader(ctx, actor)) !== null;
}

export async function adminScopeReader(
  ctx: Pick<ApiCtx, "deps" | "req" | "tenant">,
  actor: Pick<Principal, "id">,
): Promise<((scope: string) => Promise<boolean>) | null> {
  const admin = ctx.deps.admin;
  if (!admin) return null;
  const role =
    adminRoleByRequest.get(ctx.req) ?? adminStatusFromGrants(await admin.listGrants(tenantOf(ctx)), actor.id).role;
  if (role === "org_admin") return null;
  const verdicts = new Map<string, Promise<boolean>>();
  return (scope) => {
    let verdict = verdicts.get(scope);
    if (!verdict) {
      verdict = admin.canReadScope(actor.id, scope).catch(() => false);
      verdicts.set(scope, verdict);
    }
    return verdict;
  };
}

export async function readableByAdmin<T>(
  ctx: Pick<ApiCtx, "deps" | "req" | "tenant">,
  actor: Principal,
  items: readonly T[],
  scopeOf: (item: T) => string,
): Promise<T[]> {
  const canRead = await adminScopeReader(ctx, actor);
  if (!canRead) return [...items];
  const keep = await Promise.all(items.map((item) => canRead(scopeOf(item))));
  return items.filter((_, i) => keep[i]);
}

export async function activePrincipal(deps: ServerDeps, principalId: string): Promise<boolean> {
  if (!deps.identity) return true;
  await deps.identity.refresh();
  return deps.identity.classify(principalId).type === "internal";
}

export async function requireScopedAdmin(
  ctx: Pick<ApiCtx, "req" | "res" | "deps" | "capability" | "actor" | "url">,
): Promise<{ actor: Principal; scope: string } | null> {
  const scope = ctx.url.searchParams.get("scope") ?? "";
  if (!scope) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "scope required" });
    return null;
  }
  const actor = await authorizeAdmin(ctx, scope);
  return actor ? { actor, scope } : null;
}

export { resolveCapabilityDestination } from "../capability-destination.ts";

export async function verifiedConversationSpeaker(
  ctx: Pick<ApiCtx, "deps" | "capability">,
  onBehalfOf: string,
): Promise<{ principalId: string } | { error: string }> {
  const threadRef = ctx.capability?.threadRef;
  const { runs, signals, identity } = ctx.deps;
  if (!threadRef || !runs || !signals || !identity) {
    return { error: "this turn has no conversation to verify the speaker against" };
  }
  let turnRuns: Run[];
  if (ctx.capability?.runId) {
    const own = await runs.get(ctx.capability.runId);
    if (!own || own.sessionId !== threadRef || isTerminal(own.status)) {
      return { error: "no live turn to verify the speaker against" };
    }
    turnRuns = [own];
  } else {
    turnRuns = await runs.inFlightForThread(threadRef);
    if (!turnRuns.length) return { error: "no live turn to verify the speaker against" };
  }
  const spoke = turnRuns.map((run) => run.request.actor.id);
  for (const run of turnRuns) {
    for (const id of await signals.steerAuthors(run.id)) spoke.push(identity.classify(id).id);
  }
  const match = spoke.find((p) => samePerson(p, onBehalfOf));
  if (!match) return { error: `${onBehalfOf} hasn't spoken in this turn` };
  if (!identity.isInternal(identity.classify(match))) {
    return { error: `${onBehalfOf} isn't an internal teammate` };
  }
  return { principalId: match };
}
