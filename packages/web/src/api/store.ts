import { useMemo, useSyncExternalStore } from "react";
import type {
  ActivityItem,
  Agent,
  Approval,
  Connector,
  ConnectorKindInfo,
  LoginFlowState,
  Me,
  Overview,
  ProviderInfo,
  ServerEvent,
  SoloStream,
  Thread,
} from "@soloagent/client";
import { client } from "./client.ts";
import { toast } from "../lib/toast.ts";

export type ConnectionStatus = "connecting" | "live" | "reconnecting";

export type AppState = {
  status: ConnectionStatus;
  version: string;
  agents: Agent[] | null;
  threads: Thread[] | null;
  connectors: Connector[] | null;
  kinds: ConnectorKindInfo[] | null;
  providers: ProviderInfo[] | null;
  overview: Overview | null;
  activity: ActivityItem[];
  flows: Record<string, LoginFlowState>;
  /** Approvals: tool calls waiting for a decision, oldest first. */
  approvals: Approval[] | null;
  /** Approvals: bumps on every approval.updated, so lists of decided ones can refresh. */
  approvalsVersion: number;
  /** Who is signed in (Teams). */
  me: Me | null;
};

const initial = (): AppState => ({
  status: "connecting",
  version: "",
  agents: null,
  threads: null,
  connectors: null,
  kinds: null,
  providers: null,
  overview: null,
  activity: [],
  flows: {},
  approvals: null,
  approvalsVersion: 0,
  me: null,
});

let state: AppState = initial();
const listeners = new Set<() => void>();

function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  for (const listener of listeners) listener();
}

export function getState(): AppState {
  return state;
}

export function useApp<T>(selector: (s: AppState) => T): T {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => selector(state),
  );
}

// ---------------------------------------------------------------------------
// Ordering helpers

const sortAgents = (agents: Agent[]) => [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.createdAt - b.createdAt);
const sortThreads = (threads: Thread[]) => [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
/** O(N) insertion into a descending-by-updatedAt thread list without re-sorting the whole array. */
function upsertThreadSorted(list: Thread[], thread: Thread): Thread[] {
  const without: Thread[] = [];
  let inserted = false;
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    if (item.id === thread.id) continue;
    if (!inserted && thread.updatedAt >= item.updatedAt) {
      without.push(thread);
      inserted = true;
    }
    without.push(item);
  }
  if (!inserted) without.push(thread);
  return without;
}
const upsert = <T extends { id: string }>(list: T[] | null, item: T): T[] | null => {
  if (!list) return list;
  const i = list.findIndex((x) => x.id === item.id);
  if (i === -1) return [...list, item];
  const copy = [...list];
  copy[i] = item;
  return copy;
};

// ---------------------------------------------------------------------------
// Session lifecycle

let stream: SoloStream | null = null;
let offStream: (() => void)[] = [];
let overviewTimer: ReturnType<typeof setTimeout> | undefined;

export function getStream(): SoloStream {
  if (!stream) throw new Error("Not connected");
  return stream;
}

export function useStream(): SoloStream | null {
  // The stream is created once per session; re-render consumers when the session starts.
  useApp((s) => s.version);
  return stream;
}

async function safe<T>(promise: Promise<T>, fallback: T, quiet = false): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (!quiet) toast.error(error, "Could not load data");
    return fallback;
  }
}

export async function refreshAll() {
  const [agents, threads, connectors, overview, approvals] = await Promise.all([
    safe(client.agents(), state.agents ?? []),
    safe(client.threads({ limit: 300 }), state.threads ?? []),
    safe(client.connectors(), state.connectors ?? []),
    safe(client.overview(), state.overview, true),
    safe(client.approvals({ status: "pending" }), state.approvals ?? [], true),
  ]);
  set({
    approvals,
    agents: sortAgents(agents),
    threads: sortThreads(threads),
    connectors,
    overview,
    activity: overview ? mergeActivity(overview.activity, state.activity) : state.activity,
  });
}

function mergeActivity(fresh: ActivityItem[], current: ActivityItem[]): ActivityItem[] {
  if (fresh.length === 0) return current;
  if (fresh.length === 1 && (current.length === 0 || fresh[0]!.id > current[0]!.id)) {
    const next = [fresh[0]!, ...current];
    return next.length > 300 ? next.slice(0, 300) : next;
  }
  const seen = new Set<number>();
  return [...fresh, ...current]
    .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
    .sort((a, b) => b.id - a.id)
    .slice(0, 300);
}

export function refreshOverviewSoon() {
  clearTimeout(overviewTimer);
  overviewTimer = setTimeout(async () => {
    const overview = await safe(client.overview(), state.overview, true);
    if (overview) set((s) => ({ overview, activity: mergeActivity(overview.activity, s.activity) }));
  }, 600);
}

export async function loadProviders(force = false) {
  if (state.providers && !force) return state.providers;
  const providers = await safe(client.providers(), state.providers ?? []);
  set({ providers });
  return providers;
}

export async function loadKinds() {
  if (state.kinds) return state.kinds;
  const kinds = await safe(client.connectorKinds(), []);
  set({ kinds });
  return kinds;
}

function onEvent(event: ServerEvent) {
  switch (event.type) {
    case "hello":
      set({ version: event.version });
      break;
    case "thread.updated":
      set((s) => ({ threads: s.threads ? upsertThreadSorted(s.threads, event.thread) : s.threads }));
      break;
    case "thread.deleted":
      set((s) => ({ threads: s.threads?.filter((t) => t.id !== event.threadId) ?? null }));
      refreshOverviewSoon();
      break;
    case "agent.updated":
      set((s) => {
        let agents = upsert(s.agents, event.agent);
        // Only one default agent: mirror the server's demotion locally until the next refresh.
        if (agents && event.agent.isDefault) agents = agents.map((a) => (a.id !== event.agent.id && a.isDefault ? { ...a, isDefault: false } : a));
        return { agents: agents && sortAgents(agents) };
      });
      refreshOverviewSoon();
      break;
    case "agent.deleted":
      set((s) => ({ agents: s.agents?.filter((a) => a.id !== event.agentId) ?? null }));
      refreshOverviewSoon();
      break;
    case "connector.updated":
      set((s) => ({ connectors: upsert(s.connectors, event.connector) }));
      refreshOverviewSoon();
      break;
    case "connector.deleted":
      set((s) => ({ connectors: s.connectors?.filter((c) => c.id !== event.connectorId) ?? null }));
      refreshOverviewSoon();
      break;
    case "providers.changed":
      if (state.providers) void loadProviders(true);
      refreshOverviewSoon();
      break;
    case "login.updated":
      set((s) => ({ flows: { ...s.flows, [event.flow.id]: event.flow } }));
      break;
    case "activity":
      set((s) => ({ activity: mergeActivity([event.item], s.activity) }));
      refreshOverviewSoon();
      break;
    case "approval.updated": {
      const approval = event.approval;
      set((s) => {
        const rest = (s.approvals ?? []).filter((a) => a.id !== approval.id);
        return { approvals: approval.status === "pending" ? [...rest, approval].sort((a, b) => a.createdAt - b.createdAt) : rest, approvalsVersion: s.approvalsVersion + 1 };
      });
      break;
    }
    default:
      break;
  }
}

export function startSession(me: Me) {
  endSession();
  state = { ...initial(), version: me.version, me };
  stream = client.connect();
  let wasLive = false;
  offStream = [
    stream.on(onEvent),
    // The server ended this session (user removed, signed out elsewhere, token rotated): the 401 sends us to login.
    stream.onSessionEnded(() => void client.me().catch(() => {})),
    stream.onStatus((connected) => {
      if (connected) {
        set({ status: "live" });
        // Catch up on anything missed while disconnected, including a changed role.
        if (wasLive) {
          void refreshAll();
          void client
            .me()
            .then((me) => set({ me }))
            .catch(() => {});
        }
        wasLive = true;
      } else {
        set({ status: wasLive ? "reconnecting" : "connecting" });
      }
    }),
  ];
  set({});
  void refreshAll();
}

export function endSession() {
  for (const off of offStream) off();
  offStream = [];
  stream?.close();
  stream = null;
  clearTimeout(overviewTimer);
  state = initial();
  for (const listener of listeners) listener();
}

export function setFlow(flow: LoginFlowState) {
  set((s) => ({ flows: { ...s.flows, [flow.id]: flow } }));
}

/** Optimistic local updates after a successful REST mutation (the WS event will confirm). */
export const local = {
  agent(agent: Agent) {
    onEvent({ type: "agent.updated", agent });
  },
  agentDeleted(agentId: string) {
    onEvent({ type: "agent.deleted", agentId });
  },
  connector(connector: Connector) {
    // Status is owned by the live stream: a REST response can be older than the status events that
    // followed it (an update restarts the connector in the background), so keep the streamed status.
    const known = state.connectors?.find((c) => c.id === connector.id);
    const merged = known ? { ...connector, status: known.status, statusDetail: known.statusDetail, identity: known.identity } : connector;
    onEvent({ type: "connector.updated", connector: merged });
  },
  connectorDeleted(connectorId: string) {
    onEvent({ type: "connector.deleted", connectorId });
  },
  thread(thread: Thread) {
    onEvent({ type: "thread.updated", thread });
  },
  threadDeleted(threadId: string) {
    onEvent({ type: "thread.deleted", threadId });
  },
};

/** Approvals: optimistic local update after a decision. */
export function localApproval(approval: Approval) {
  onEvent({ type: "approval.updated", approval });
}

/** Admins (the admin token, or a user with the admin role) manage agents, providers, connectors, and the team. */
export function useIsAdmin(): boolean {
  return useApp((s) => s.me?.actor.role === "admin");
}

export function agentById(id: string | null | undefined): Agent | undefined {
  return id ? agentMapCache(state.agents).get(id) : undefined;
}

export function useAgentMap(): Map<string, Agent> {
  const agents = useApp((s) => s.agents);
  return agentMapCache(agents);
}

let lastAgents: Agent[] | null = null;
let lastMap = new Map<string, Agent>();
function agentMapCache(agents: Agent[] | null) {
  if (agents !== lastAgents) {
    lastAgents = agents;
    lastMap = new Map((agents ?? []).map((a) => [a.id, a]));
  }
  return lastMap;
}

// ---------------------------------------------------------------------------
// Agent presence: what each agent is doing right now, derived from the live thread list.

export type AgentActivity = {
  /** "working": a run is in progress; "approval": a tool call waits for a human; otherwise idle. */
  presence: "idle" | "working" | "approval";
  /** Threads with a run in progress. */
  working: number;
  /** Threads paused on an approval. */
  waiting: number;
  /** The most recently updated thread that is working or waiting, for "working in #eng-deploys". */
  thread?: Thread;
};

const IDLE: AgentActivity = { presence: "idle", working: 0, waiting: 0 };

/** Presence for every agent, keyed by agent id. Agents with nothing going on are absent: use `?? idle`. */
export function useAgentActivity(): Map<string, AgentActivity> {
  const threads = useApp((s) => s.threads);
  return useMemo(() => {
    const map = new Map<string, AgentActivity>();
    for (const thread of threads ?? []) {
      if (!thread.busy && !thread.waitingApproval) continue;
      const current = map.get(thread.agentId) ?? { ...IDLE };
      if (thread.waitingApproval) current.waiting++;
      else current.working++;
      if (!current.thread || thread.updatedAt > current.thread.updatedAt) current.thread = thread;
      current.presence = current.waiting > 0 ? "approval" : "working";
      map.set(thread.agentId, current);
    }
    return map;
  }, [threads]);
}

export function idleActivity(): AgentActivity {
  return IDLE;
}
