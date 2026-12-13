import { resolveWorkspaceKey } from "@zcode/shared";
import type { ZCodeAgentWorkspaceTarget } from "./zcodeAgent.js";

export type ZCodeAgentV4ClientMode = "desktop-continuous" | "web-remote-replayable";

export interface ZCodeAgentV4ConnectionContext {
  connectionId: string;
  clientMode: ZCodeAgentV4ClientMode;
  role?: "terminal-client" | "trusted-host-relay";
}

export interface TrustedZCodeAgentV4UnsubscribeRoute {
  topic: string;
  connectionId: string;
}

const TRUSTED_CONNECTION_FIELD = "__zcodeTrustedV4Connection";
const TRUSTED_UNSUBSCRIBE_ROUTE_FIELD = "__zcodeTrustedV4UnsubscribeRoute";
const MAX_DOWNSTREAM_CONNECTION_ID_LENGTH = 256;

export function readTrustedZCodeAgentV4UnsubscribeRoute(
  value: unknown,
): TrustedZCodeAgentV4UnsubscribeRoute | null {
  if (typeof value !== "object" || value === null) return null;
  const route = (value as Record<string, TrustedZCodeAgentV4UnsubscribeRoute>)[
    TRUSTED_UNSUBSCRIBE_ROUTE_FIELD
  ];
  if (!route || typeof route.topic !== "string" || typeof route.connectionId !== "string") {
    return null;
  }
  return route;
}

export function readTrustedZCodeAgentV4Connection(
  value: unknown,
): ZCodeAgentV4ConnectionContext | null {
  if (typeof value !== "object" || value === null) return null;
  const context = (value as Record<string, ZCodeAgentV4ConnectionContext>)[
    TRUSTED_CONNECTION_FIELD
  ];
  if (!context || typeof context.connectionId !== "string") return null;
  if (
    context.clientMode !== "desktop-continuous" &&
    context.clientMode !== "web-remote-replayable"
  ) {
    return null;
  }
  return { connectionId: context.connectionId, clientMode: context.clientMode };
}

// 可信字段随 RPC 参数传到下一级 Host。终端入参不能决定连接身份或交付方式。
export function withTrustedConnection<T extends object>(
  value: T,
  context: ZCodeAgentV4ConnectionContext,
): T {
  const forwarded: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete forwarded[TRUSTED_CONNECTION_FIELD];
  delete forwarded.connectionId;
  delete forwarded.clientMode;
  delete forwarded.deliveryProfile;
  delete forwarded.subscriberScope;
  forwarded[TRUSTED_CONNECTION_FIELD] = context;
  return forwarded as T;
}

export function withTrustedUnsubscribeRoute<T extends object>(
  value: T,
  route: TrustedZCodeAgentV4UnsubscribeRoute,
): T {
  const forwarded = { ...(value as Record<string, unknown>) };
  delete forwarded[TRUSTED_UNSUBSCRIBE_ROUTE_FIELD];
  forwarded[TRUSTED_UNSUBSCRIBE_ROUTE_FIELD] = route;
  return forwarded as T;
}

function assertConnectionId(connectionId: string): void {
  if (
    connectionId.trim().length === 0 ||
    connectionId.length > MAX_DOWNSTREAM_CONNECTION_ID_LENGTH
  ) {
    throw new Error("fault.connection.invalidConnectionId");
  }
}

export function createConnectionRoutes(context: ZCodeAgentV4ConnectionContext) {
  assertConnectionId(context.connectionId);
  const role = context.role ?? "terminal-client";

  function relayId(downstream: string): string {
    assertConnectionId(downstream);
    // 长度前缀区分 a/b + c 和 a + b/c；业务层不解析此键。
    const upstream = context.connectionId;
    return `relay:${upstream.length}:${upstream}${downstream.length}:${downstream}`;
  }

  function connection(params: unknown): ZCodeAgentV4ConnectionContext {
    const downstream = readTrustedZCodeAgentV4Connection(params);
    if (role === "trusted-host-relay" && downstream) {
      return { connectionId: relayId(downstream.connectionId), clientMode: downstream.clientMode };
    }
    return { connectionId: context.connectionId, clientMode: context.clientMode };
  }

  function unsubscribe(params: unknown): TrustedZCodeAgentV4UnsubscribeRoute | null {
    if (role !== "trusted-host-relay") return null;
    const downstream = readTrustedZCodeAgentV4UnsubscribeRoute(params);
    if (!downstream) return null;
    return { topic: downstream.topic, connectionId: relayId(downstream.connectionId) };
  }

  return { role, connection, unsubscribe };
}

export function workspaceTarget(target: ZCodeAgentWorkspaceTarget): ZCodeAgentWorkspaceTarget {
  return {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };
}

export interface ConnectionRoute {
  key: string;
  target: ZCodeAgentWorkspaceTarget;
  connection: ZCodeAgentV4ConnectionContext;
}

export function flowRouteKey(target: ZCodeAgentWorkspaceTarget, connectionId: string): string {
  return `${resolveWorkspaceKey(target)}\0${connectionId}`;
}

export function connectionRoute(
  target: ZCodeAgentWorkspaceTarget,
  connection: ZCodeAgentV4ConnectionContext,
): ConnectionRoute {
  return {
    key: flowRouteKey(target, connection.connectionId),
    target: workspaceTarget(target),
    connection,
  };
}
