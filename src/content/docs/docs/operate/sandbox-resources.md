---
title: Sandbox size and defaults
description: How much CPU and memory an agent sandbox gets, the bounds that clamp it, and how the Substrate worker pool must be sized for it.
area: runtime-sandbox
tags: [sandbox, kubernetes, isolation]
audience: [operator]
---

Every agent sandbox gets CPU and memory requests and limits on the agent container, so the scheduler can place
sandboxes by what they need and one node cannot fill with pods that claim nothing
([ADR 0083](https://github.com/stateracloud/koinon/blob/main/docs/adr/0083-sandbox-resources.md)).

## How the size is chosen

For each of the four values (CPU request, CPU limit, memory request, memory limit), Koinon takes the first
that is set of: the agent's own override (an org admin sets it on the agent's page, "Sandbox size"), the
template's `spec.resources`, and the platform default. Then it clamps the value to the platform bounds. With
`memoryRequestEqualsLimit` the memory request becomes the limit, and a request above its limit is lowered to it.
The API refuses an override outside the bounds. The reconciler clamps again on every pass, because the bounds can
change after the write, and logs a clamp once.

The defaults and bounds are chart values:

```yaml chart-values
sandbox:
  resources:
    default:
      cpu: {request: 250m, limit: "2"}
      memory: {request: 1Gi, limit: 2Gi}
    bounds:
      cpu:
        request: {min: 100m, max: "2"}
        limit: {min: 100m, max: "4"}
      memory:
        request: {min: 512Mi, max: 8Gi}
        limit: {min: 512Mi, max: 8Gi}
    memoryRequestEqualsLimit: true
```

The values above are the defaults. The reconciler refuses to start on a bad quantity, a minimum above a maximum or
a default request above its limit. **Changing a value recreates the sandboxes it applies to once**, and each home
is restored from its checkpoint, so change them in a quiet hour. Recreates are rate-limited:
`reconciler.maxRecreatesPerPass` (default 4) sandboxes at once, and the allowance comes back at that rate
for each resync interval.

`memoryRequestEqualsLimit` raises the memory request of each sandbox to its limit. On Agent Substrate a
sandbox books its limits from a worker (next section), so the request does not change how many sandboxes
fit on a worker. The chart comments on `execution.runtimeClassName` and `memoryRequestEqualsLimit` still
speak of Kata and `overhead.podFixed`. They are out of date: a runtime class on Substrate only selects the
worker and the tier ([koinon#1664](https://github.com/stateracloud/koinon/issues/1664)).

## Worker capacity

Sandboxes run in Substrate worker pods. The chart creates the default WorkerPool,
`execution.substrate.workerPool` (name `koinon-gvisor`), in the worker namespace `ate-workers`. Read this
before you change the sandbox sizes or the pool:

- One worker pod runs many sandboxes. Its pod **limits** are one capacity that all its sandboxes share. The
  worker keeps 64Mi of the memory limit for itself. The pod requests add no capacity: they only tell the
  node scheduler what to reserve.
- Each sandbox books its own CPU and memory limits from that capacity. A micro-VM sandbox also books 4Mi
  plus 8Mi for each GiB of its memory limit. A sandbox starts only on a worker with free capacity in every
  dimension.
- There is no queue in Substrate and no autoscaling. `workerPool.replicas` is a fixed count (default 1).
  The default worker requests 500m CPU and 1Gi memory and has limits of 4 CPU and 8704Mi.
- When no worker has room, the agent shows "Waiting for a free worker" (the API field `sandbox_wait_cause`
  is `no_nodes`). Koinon keeps the run in the queue and tries again on each pass. A run that waits longer
  than the sandbox wait cap of the org (1 hour by default) fails with the class `sandbox_unavailable`.
  `koinon_reconciler_sandbox_worker_room_held_total` counts the passes that found no room
  ([Metrics](/docs/operate/metrics/)).
- One worker must fit the largest sandbox that the bounds permit: a CPU limit of at least
  `sandbox.resources.bounds.cpu.limit.max`, and a memory limit of at least
  `sandbox.resources.bounds.memory.limit.max` plus 64Mi (plus the micro-VM overhead for a micro-VM pool).
  The chart refuses to render when it does not. It also refuses a pool with no limit.
- To size for N agents that run at the same time, add up their limits. With the default agent (2 CPU, 2Gi),
  N agents need 2N CPU and 2N Gi in total over all replicas, plus 64Mi for each replica. For example, 8
  default agents fit on 4 replicas with the default limits (2 agents on each).

Set the size with `workerPool.replicas` and `workerPool.resources` (both requests and limits).

## Limits of the worker namespace

The chart also sets limits in the worker namespace (`execution.substrate.workerLimits`, on by default):

- A LimitRange gives a container with no requests or limits the defaults: 500m CPU and 1Gi memory as
  requests, 8 CPU and 16Gi as limits.
- A ResourceQuota caps the namespace at 20 pods, 64 CPU and 128Gi of requests, and 128 CPU and 256Gi of
  limits. A pod over the quota is refused. The quota also counts the old pod during a rollout, so keep room
  for the replicas plus the surge.

These defaults suit a small pool. For a real pool, set `workerPool.resources` and raise
`workerLimits.quota.hard`. To remove a key, set it to `null`: an empty map keeps the defaults. The
ValidatingAdmissionPolicy `<namespace>-<fullname>-worker-limits` lets only the installer identities
(`execution.substrate.workerPolicy.installerIdentities` or `installerGroups`) write a LimitRange or a
ResourceQuota in the worker namespace. If a GitOps tool applies the chart, add its identity there.

## How fast sandboxes start

An org may create or start at most 10 sandboxes a minute by default, so a burst of schedules queues instead of
overloading the node. Change it with `koinon-api org-limits set --sandbox-creations-per-minute`
([Back up and restore](/docs/operate/backup-restore/#check-the-result-held) shows the command). A held agent
shows the phase `WaitingForCreationRate`; its runs wait and the next pass retries.
