import { readFileSync } from "node:fs";
import process from "node:process";

type PodPhase = "Pending" | "Running" | "Succeeded" | "Failed" | "Unknown";

type PodCondition = {
  type?: string;
  status?: string;
  reason?: string;
  lastTransitionTime?: string;
};

type ContainerStateWaiting = {
  reason?: string;
};

type ContainerState = {
  waiting?: ContainerStateWaiting;
};

type ContainerStatus = {
  state?: ContainerState;
};

type Pod = {
  metadata?: {
    name?: string;
    namespace?: string;
    creationTimestamp?: string;
    deletionTimestamp?: string;
    ownerReferences?: Array<{ kind?: string }>;
  };
  status?: {
    phase?: PodPhase;
    reason?: string;
    conditions?: PodCondition[];
    containerStatuses?: ContainerStatus[];
  };
};

type PodListResponse = {
  items?: Pod[];
};

type Settings = {
  pollIntervalMs: number;
  stuckAgeMs: number;
  deleteConcurrency: number;
  dryRun: boolean;
  deleteForce: boolean;
  deletePending: boolean;
  deleteUnknown: boolean;
  deleteFailed: boolean;
  namespaceFilter: string;
};

const TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";

const SKIP_PHASES = new Set<PodPhase>(["Running", "Succeeded"]);
const SKIP_REASONS = new Set(["Complete", "Completed"]);

function envInt(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (!value) return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

function envBool(name: string, defaultValue: boolean): boolean {
  const value = process.env[name];
  if (!value) return defaultValue;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function getSettings(): Settings {
  return {
    pollIntervalMs: envInt("POLL_INTERVAL_SECONDS", 30) * 1000,
    stuckAgeMs: envInt("STUCK_AGE_MINUTES", 10) * 60 * 1000,
    deleteConcurrency: envInt("DELETE_CONCURRENCY", 20),
    dryRun: envBool("DRY_RUN", false),
    deleteForce: envBool("DELETE_FORCE", true),
    deletePending: envBool("DELETE_PENDING", true),
    deleteUnknown: envBool("DELETE_UNKNOWN", true),
    deleteFailed: envBool("DELETE_FAILED", true),
    namespaceFilter: process.env.NAMESPACE_FILTER?.trim() || "*",
  };
}

function getApiServerUrl(): string {
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT || "443";
  if (!host) {
    throw new Error("KUBERNETES_SERVICE_HOST is not set. Run this inside a Kubernetes pod.");
  }
  return `https://${host}:${port}`;
}

function getToken(): string {
  return readFileSync(TOKEN_PATH, "utf8").trim();
}

function buildNamespaceSelector(filter: string): Set<string> | null {
  if (filter === "*" || filter.toLowerCase() === "all") return null;
  const values = filter
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return values.length > 0 ? new Set(values) : null;
}

function getPodAgeMs(pod: Pod): number {
  const creation = pod.metadata?.creationTimestamp;
  if (!creation) return 0;
  const createdAt = Date.parse(creation);
  if (Number.isNaN(createdAt)) return 0;
  return Date.now() - createdAt;
}

function isJobOwnedPod(pod: Pod): boolean {
  const refs = pod.metadata?.ownerReferences;
  if (!refs || refs.length === 0) return false;
  return refs.some((ref) => ref.kind === "Job");
}

function shouldDeletePod(pod: Pod, settings: Settings): { delete: boolean; reason?: string } {
  const namespace = pod.metadata?.namespace;
  const name = pod.metadata?.name;
  if (!namespace || !name) return { delete: false };

  if (pod.metadata?.deletionTimestamp) {
    return { delete: false };
  }

  if (isJobOwnedPod(pod)) {
    return { delete: false };
  }

  const phase = pod.status?.phase;
  const podReason = pod.status?.reason;
  const ageMs = getPodAgeMs(pod);

  if (podReason === "Evicted") {
    return { delete: true, reason: "reason=Evicted" };
  }

  if ((phase && SKIP_PHASES.has(phase)) || (podReason && SKIP_REASONS.has(podReason))) {
    return { delete: false };
  }

  if (ageMs < settings.stuckAgeMs) {
    return { delete: false };
  }

  if (phase === "Failed" && !settings.deleteFailed) {
    return { delete: false };
  }

  if (phase === "Unknown" && !settings.deleteUnknown) {
    return { delete: false };
  }

  if (phase === "Pending" && !settings.deletePending) {
    return { delete: false };
  }

  return {
    delete: true,
    reason: `phase=${phase ?? "unset"} podReason=${podReason ?? "none"} ageMs=${ageMs}`,
  };
}

class KubernetesClient {
  #apiServer: string;
  #token: string;

  constructor() {
    this.#apiServer = getApiServerUrl();
    this.#token = getToken();
    // Bun supports custom CA via this env var for TLS validation in fetch.
    process.env.NODE_EXTRA_CA_CERTS = CA_PATH;
  }

  async listPodsAllNamespaces(): Promise<Pod[]> {
    const response = await fetch(`${this.#apiServer}/api/v1/pods`, {
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to list pods: HTTP ${response.status} ${response.statusText}`);
    }

    const payload = (await response.json()) as PodListResponse;
    return payload.items ?? [];
  }

  async deletePod(namespace: string, name: string, force: boolean): Promise<void> {
    const requestInit: RequestInit = {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${this.#token}`,
        Accept: "application/json",
      },
    };

    if (force) {
      requestInit.headers = {
        ...requestInit.headers,
        "Content-Type": "application/json",
      };
      requestInit.body = JSON.stringify({
        gracePeriodSeconds: 0,
      });
    }

    const response = await fetch(
      `${this.#apiServer}/api/v1/namespaces/${namespace}/pods/${name}`,
      requestInit,
    );

    if (!response.ok && response.status !== 404) {
      const body = await response.text();
      throw new Error(
        `Failed to delete ${namespace}/${name}: HTTP ${response.status} ${response.statusText} ${body}`,
      );
    }
  }
}

async function processInBatches<T>(
  items: T[],
  batchSize: number,
  handler: (item: T) => Promise<void>,
): Promise<void> {
  for (let index = 0; index < items.length; index += batchSize) {
    const batch = items.slice(index, index + batchSize);
    await Promise.all(batch.map((item) => handler(item)));
  }
}

async function monitorLoop(): Promise<void> {
  const settings = getSettings();
  const namespaceSelector = buildNamespaceSelector(settings.namespaceFilter);
  const client = new KubernetesClient();

  console.log(
    JSON.stringify({
      level: "info",
      msg: "k8s-monitor started",
      pollIntervalMs: settings.pollIntervalMs,
      stuckAgeMs: settings.stuckAgeMs,
      deleteConcurrency: settings.deleteConcurrency,
      dryRun: settings.dryRun,
      deleteForce: settings.deleteForce,
      namespaceFilter: settings.namespaceFilter,
    }),
  );

  while (true) {
    const startedAt = Date.now();

    try {
      const pods = await client.listPodsAllNamespaces();
      const candidates: Array<{ namespace: string; name: string; reason: string }> = [];

      for (const pod of pods) {
        const namespace = pod.metadata?.namespace;
        const name = pod.metadata?.name;
        if (!namespace || !name) continue;
        if (namespaceSelector && !namespaceSelector.has(namespace)) continue;

        const decision = shouldDeletePod(pod, settings);
        if (decision.delete && decision.reason) {
          candidates.push({ namespace, name, reason: decision.reason });
        }
      }

      if (candidates.length > 0) {
        await processInBatches(candidates, settings.deleteConcurrency, async (pod) => {
          if (settings.dryRun) {
            console.log(
              JSON.stringify({
                level: "info",
                action: "dry-run-delete",
                namespace: pod.namespace,
                pod: pod.name,
                reason: pod.reason,
              }),
            );
            return;
          }

          try {
            await client.deletePod(pod.namespace, pod.name, settings.deleteForce);
            console.log(
              JSON.stringify({
                level: "info",
                action: "deleted",
                namespace: pod.namespace,
                pod: pod.name,
                reason: pod.reason,
                force: settings.deleteForce,
              }),
            );
          } catch (error) {
            console.error(
              JSON.stringify({
                level: "error",
                action: "delete-failed",
                namespace: pod.namespace,
                pod: pod.name,
                reason: pod.reason,
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        });
      }

      const elapsedMs = Date.now() - startedAt;
      console.log(
        JSON.stringify({
          level: "info",
          action: "scan-complete",
          scannedPods: pods.length,
          deletionCandidates: candidates.length,
          dryRun: settings.dryRun,
          elapsedMs,
        }),
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          action: "scan-failed",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }

    await Bun.sleep(settings.pollIntervalMs);
  }
}

void monitorLoop();
