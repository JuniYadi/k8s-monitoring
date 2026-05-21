# k8s-monitoring

Bun-based Kubernetes pod monitor that scans **all namespaces by default** and deletes pods that are evicted or stuck in non-running states.

## What it does

- Lists pods across all namespaces (`/api/v1/pods`)
- Deletes pod immediately when `status.reason == Evicted`
- Deletes stale pods in non-running states after threshold (`STUCK_AGE_MINUTES`):
  - `Pending`
  - `Unknown`
  - `Failed`
  - Waiting reasons like `ImagePullBackOff`, `ErrImagePull`, `ContainerStatusUnknown`, etc.
- Force-delete behavior is enabled by default (`DELETE_FORCE=true`, uses `gracePeriodSeconds: 0`)
- Executes deletions concurrently for speed (`DELETE_CONCURRENCY`)
- Skips pods already terminating and Job-owned pods

## Environment variables

- `POLL_INTERVAL_SECONDS` (default `30`)
- `STUCK_AGE_MINUTES` (default `10`)
- `DELETE_CONCURRENCY` (default `20`)
- `NAMESPACE_FILTER` (default `*`, comma list supported)
- `DRY_RUN` (default `false`)
- `DELETE_FORCE` (default `true`)
- `DELETE_PENDING` (default `true`)
- `DELETE_UNKNOWN` (default `true`)
- `DELETE_FAILED` (default `true`)

## Local run

```bash
bun install
bun run start
```

Run in `DRY_RUN=true` first when testing.

## Build Docker image

```bash
docker build -t juniyadi/k8s-monitoring:local .
```

## Multi-arch release to GHCR

Workflow: `.github/workflows/release-ghcr.yml`

- Trigger: push tag matching `v*.*.*`
- Build strategy: native `amd64` and native `arm64` images, then manifest merge
- Registry: `ghcr.io/juniyadi/k8s-monitoring`
- Tags: `vX.Y.Z`, `vX.Y`, `vX`, `latest`

## Kubernetes deploy

1. Apply RBAC:

```bash
kubectl apply -f k8s/rbac.yaml
```

2. Confirm image in `k8s/deployment.yaml`:

```yaml
image: ghcr.io/juniyadi/k8s-monitoring:latest
```

3. Deploy:

```bash
kubectl apply -f k8s/deployment.yaml
```
