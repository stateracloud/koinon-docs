---
title: "Sandbox break-glass: getting into a Substrate pod"
description: How a cluster admin gets exec access into the Substrate namespaces in a rare, audited break-glass case, and why exec into a worker pod is dangerous.
area: security-audit
tags: [sandbox, kubernetes]
audience: [operator]
---

:::danger[Exec into a worker pod reaches many sandboxes]
A worker pod is not one sandbox. One worker pod runs many sandboxes, of different agents and orgs. It runs
as root with `SYS_ADMIN` and `NET_ADMIN`, and it hosts the gVisor sandboxes or the micro-VM monitors of all
of them. A shell in a worker pod is outside the guest launcher and outside the gateway. From there you can
read or change the memory and the homes of every sandbox on that worker. Do not use this procedure to
look at one agent. Use it only for a security incident or a broken worker, and treat every sandbox on that
worker as untrusted afterwards.
:::

Koinon denies `kubectl exec`, `attach`, `port-forward` and the API server's `pods/proxy` and
`services/proxy` in the Substrate namespaces. The chart enforces this with the ValidatingAdmissionPolicy
`<namespace>-<fullname>-worker-connect` and its binding of the same name. For a release `koinon` in the
namespace `koinon`, the name is `koinon-koinon-worker-connect`.

- **Worker namespace** (`execution.substrate.workerNamespace`, default `ate-workers`): all five calls are
  denied to every identity, cluster admins included. There is no exemption.
- **Control-plane namespace** (`execution.substrate.namespace`, default `ate-system`): exec, attach and
  port-forward are allowed only to the installer identities (`execution.substrate.workerPolicy.installerIdentities`
  and `installerGroups`). The pod and service proxies are denied to every identity.

Every request that reaches the policy gets the audit annotation `connect` (user, resource, subresource,
namespace and pod), also an allowed request. The binding always has the action `Audit` next to the actions
of `execution.substrate.workerPolicy.validationActions` (default `[Deny]`), so a refused request is in the
audit log too.

This runbook is for the rare case where that is not enough. Break-glass is not an exemption: a cluster
admin suspends the binding, and that shows in the audit log and as drift in GitOps.

## When it is justified

Only when both are true:

- the tools below cannot answer the question, and
- a security incident needs live inspection of a worker, or a worker is broken and its logs do not show
  why.

## Try these first

1. The run's timeline and the audit trail in Koinon (the run page).
2. The logs: `kubectl -n ate-workers logs <worker pod>` and the logs of atelet and the other Substrate pods
   in `ate-system`. Logs are a GET on `pods/log`, which the policy does not touch.
3. The worker observer of the reconciler: it reads the worker pods, their events and the WorkerPools, and
   names the cause of a sandbox that does not start
   ([Agent health](/docs/operate/agent-health/#how-koinon-finds-the-cause)).
4. Revert or recreate the sandbox. Koinon reverts a crashed sandbox to its last snapshot by itself, and a
   recreated sandbox restores its home from its checkpoint.

## Forensics without exec

To look at the files of an agent, copy its home out of the checkpoint bucket. A platform admin runs this
in the agentd pod (do not pass `-t`):

```sh
kubectl exec -n koinon deploy/koinon-agentd -- koinon-agentd home export --org <org-uuid> --agent <agent-uuid> -o - > home.tar
```

The command reads only the bucket and never calls Substrate. It writes the home as of the newest complete
checkpoint (`--checkpoint <id>` for an older one), and only after the content digest matches. Each export
writes the audit events `home.export_started` and `home.exported`. It needs home checkpoints
([Home checkpoints](/docs/use/home-checkpoints/)) and a complete checkpoint of the agent. Inspect the
archive outside the cluster with any tools.

Node access (`crictl`, `ctr`, the node's shell) is outside admission control. It is a node-admin action:
treat it as break-glass too and record it.

## The procedure

Only a cluster admin does this. Suspend **only** the CONNECT binding. The pod and object policies stay on.

1. Tell the incident channel who does it and why. Note the time.
2. Check that the cluster has an audit policy at Metadata level or higher for `pods/exec`, `pods/attach`
   and `pods/portforward`. Without it, the audit annotation is not recorded.
3. Switch the binding to audit only. The connections are then allowed, and each one is recorded with its
   `connect` annotation:

   ```sh
   kubectl patch validatingadmissionpolicybinding koinon-koinon-worker-connect \
     --type merge -p '{"spec":{"validationActions":["Audit"]}}'
   ```

   Use the names of your release: `<namespace>-<fullname>-worker-connect`. Policy changes take a few
   seconds to apply. Do not delete the binding: then the requests are allowed with no audit annotation.
4. Do the minimum, for example `kubectl -n ate-workers exec -it <worker pod> -c worker -- sh`. Read the
   danger note at the top of this page again first. Do not copy secrets out, do not change a sandbox, and
   do not leave anything running.
5. Restore the binding at once. Apply the chart again (`helm upgrade` with the same values; an Argo CD or
   Flux sync does the same), or by hand:

   ```sh
   kubectl patch validatingadmissionpolicybinding koinon-koinon-worker-connect \
     --type merge -p '{"spec":{"validationActions":["Deny","Audit"]}}'
   ```

   Use the actions of your values (`execution.substrate.workerPolicy.validationActions` plus `Audit`). To
   see them, render the binding with
   `helm template <release> oci://ghcr.io/stateracloud/koinon/charts/koinon --version <version> -n <namespace> -f <your values> --show-only templates/substrate-policy.yaml`.
6. Check that it is back: `kubectl -n ate-workers exec <worker pod> -c worker -- true` must be denied with
   the message `pods/exec is not allowed in the Substrate namespaces for <user> (the installer identities may exec, attach and port-forward in the control-plane namespace only)`.
7. Record the incident: who, when, why, which pod, what was run, and what changed. The worker you opened
   is no longer trustworthy, and neither is any sandbox on it. Delete the worker pod (its pool Deployment
   makes a new one), and check the agents that had a sandbox on it.

## What leaves a trace

- The Kubernetes audit log records the `patch` of the binding and every exec, attach and port-forward
  while it was open, each with the `connect` annotation.
- Under Argo CD the changed binding shows as drift until the next sync. Flux shows it only with
  helm-controller `driftDetection.mode: enabled`. A self-heal policy puts it back by itself. That is the
  intended safety net. Turn self-heal off for the binding only if the window must last longer, and turn it
  on again.

## Keep the boundary intact

- The binding selects the two Substrate namespaces by name (`kubernetes.io/metadata.name`). Do not put
  other workloads in them.
- Do not grant RBAC on `nodes/proxy`. It reaches the kubelet's exec API directly and bypasses admission,
  as node access does. Thus it is a way around this policy.
