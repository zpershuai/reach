export type Theme = "light" | "dark" | "system";
export interface Hardware {
  kind: string;
  model: string;
  os: string;
  osVersion: string;
  arch: string;
}
export interface Engine {
  id: string;
  displayName: string;
  origin: "seed" | "console";
  createdAt: number;
  hardware: Hardware | null;
  deviceOverride: { kind: string; model: string } | null;
  effectiveHardware: Partial<Hardware> | null;
  lastSeenAt: number | null;
  engineVersion: string | null;
  online: boolean;
  enrollmentStatus: "awaiting_heartbeat" | "connected";
  session: {
    status: string;
    sessionId?: string;
    ownerLabel?: string;
    methods?: string[];
    workspaces?: string[];
    processWorkspaces?: string[];
  };
}
export interface Client {
  label: string;
  type: string;
  verified: false;
  lastSeenAt: number;
  activeSessions: number;
  ownedEngines: string[];
  calls24h: number;
  errors24h: number;
}
export type EventType =
  | "rpc.started"
  | "rpc.finished"
  | "rpc.denied"
  | "session.state"
  | "engine.heartbeat"
  | "client.connected"
  | "client.disconnected"
  | "auth.failed"
  | "admin.action";
export interface LiveEvent {
  id: number;
  ts: number;
  type: EventType;
  engineId?: string;
  requestId?: string;
  diagnosticId?: string;
  parentId?: string;
  operationRef?: string;
  hopRef?: string;
  diagnosticStage?: string;
  observation?: string;
  execution?: string;
  nextAction?: string;
  method?: string;
  methodClass?: string;
  caller?: { type: string; label: string; verified: boolean };
  status?: string;
  sessionId?: string;
  ownerLabel?: string;
  workspaces?: string[];
  processWorkspaces?: string[];
  outcome?: string;
  stage?: string;
  latencyMs?: number;
  responseBytes?: number;
  hardware?: Hardware | null;
  engineVersion?: string;
  intervalSeconds?: number;
  action?: string;
  reason?: string;
  workspace?: string;
  path?: string;
  script?: string;
  processId?: string;
  launchId?: string;
  code?: string;
  count?: number;
}
export interface Activity extends Omit<LiveEvent, "type"> {
  type?: EventType;
  eventType?: string;
  clientLabel?: string;
  clientType?: string;
}
export interface GatewayWarning {
  code: string;
  message: string;
  params?: { path?: string };
}

export interface Snapshot {
  ts: number;
  eventId: number;
  engines: Engine[];
  clients: Client[];
  activity: Activity[];
  gateway: {
    credentialVault?: boolean;
    version: string;
    mcpVersion: string;
    publicOrigin: string;
    heartbeatInterval: number;
    updateEnabled: boolean;
    warnings: string[];
    warningDetails?: GatewayWarning[];
  };
  settings: {
    retentionDays: number;
    theme: Theme;
    heartbeatDisplay: boolean;
  };
  kpis: {
    clients: number;
    registeredEngines: number;
    onlineEngines: number;
    activeMcpSessions: number;
    requestsPerMinute: number;
    errorRate5m: number;
    policyDenialsToday: number;
  };
}
