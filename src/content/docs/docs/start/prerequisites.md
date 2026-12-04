---
title: Prerequisites
description: What the cluster needs before you install Koinon, with pinned versions.
area: install-operations
tags: [install, kubernetes]
audience: [operator]
---

Koinon installs with one Helm chart. The chart does not install its prerequisites. The install
checks for them first (the preflight, see below) and fails with a clear message when one is missing.

The versions below are the ones the preflight (`internal/preflight`) and the end-to-end test use. The script
[`test/e2e/kind/up.sh`](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.40/test/e2e/kind/up.sh)
installs the cluster parts on a kind cluster. The test then installs Agent Substrate with the
installer step of [Install Agent Substrate](/docs/start/substrate/). A check in CI keeps this page and the
release in step.

| Prerequisite | Version | Needed for |
| --- | --- | --- |
| Kubernetes | 1.37 or newer | Everything. Agent Substrate needs 1.37, and the preflight fails below it. The chart itself accepts 1.30 (`kubeVersion`), where ValidatingAdmissionPolicy v1 is GA. The end-to-end test runs `kindest/node:v1.37.0`. |
| Agent Substrate | v1.0.1 (commit `20778a6dbb01f13024642851bb592bf67c9fec05`) | Creating and running sandboxes. Install it with `koinon-api substrate install` ([Install Agent Substrate](/docs/start/substrate/)). The preflight accepts only this version. |
| CloudNativePG | 1.30.1 | The database, when `postgres.mode` is `cnpg` (the default). |
| Postgres | 18 or newer | The database, when `postgres.mode` is `external`. |
| A NetworkPolicy engine | kube-network-policies v1.1.2 on kind | Koinon's NetworkPolicies and the fences of the Substrate namespaces. |
| A StorageClass | a default class, or one you name | The volumes of the Substrate object store and database, and of CloudNativePG. |
| Helm | 4.3.1 | `helm install`. |

You also need `kubectl`, `jq` and a GitHub account that can create a GitHub App. The Substrate installer
step also needs git and Go on the host where you run it.

## Kubernetes and a NetworkPolicy engine

Use a cluster at version 1.37 or newer that enforces NetworkPolicy. Agent Substrate needs 1.37, so the
preflight fails on an older cluster. The chart's own floor is 1.30 (`kubeVersion` in `Chart.yaml`), because
the admission policy needs ValidatingAdmissionPolicy v1. The NetworkPolicy probe of the preflight warns, and
does not fail, when it cannot show enforcement. The chart uses standard NetworkPolicy only. It needs no
CNI-specific feature.

On a laptop, use kind v0.33.0. Its default node image is `kindest/node:v1.37.0`. kind's own network
plugin does not enforce NetworkPolicy, so install kube-network-policies:

```sh
kind create cluster --name koinon --image kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
curl -fsSL -o knp.yaml https://raw.githubusercontent.com/kubernetes-sigs/kube-network-policies/v1.1.2/install.yaml
echo "a8345bd40f74e812c7f2e13c40a841d4d6c7b1fc22e245750116072807a0f4ba  knp.yaml" | shasum -a 256 -c -
kubectl apply -f knp.yaml
```

## CloudNativePG

Skip this if you use `postgres.mode: external`.

```sh
curl -fsSL -o cnpg.yaml https://github.com/cloudnative-pg/cloudnative-pg/releases/download/v1.30.1/cnpg-1.30.1.yaml
echo "37237f145d8138256ea25ae830f87759255665ff08f8d552fdd8224a5ec032fb  cnpg.yaml" | shasum -a 256 -c -
kubectl apply --server-side -f cnpg.yaml
kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager --timeout=180s
```

The end-to-end test also pins the operator image to digest
`sha256:923c267ec29636db3bee20f993d0ec4973fa22998e1adad37da79e4d32b5bc07`. The chart pins its
Postgres image (18.6) by digest in `values.yaml`.

With an external Postgres, create one libpq URI per role in a Secret and name it in
`postgres.external.secretName`. The roles are `migrate`, `api`, `reconciler`, `agentd` and `mcpgateway`
(the login of koinon-gateway), and, while the gateway recipient key is on (the default), `gwkeyadmin` and
`reseal`. The last three need group roles; see [the gateway key](/docs/operate/gateway/#the-gateway-key).
The migrate role owns the schema. The other roles need only DML, except that the `api` login role must
also be a member of a `koinon_install_audit_writer` group role, which is the only role that may write
the install audit chain (ADR 0100). An administrator creates it once, before the first migration (the
migrate role usually has no `CREATEROLE`; without the role the migrate Job fails before it migrates
anything). `koinon-api` checks its own membership when it starts: when it is missing it logs the
`GRANT` to run for the login it connects as, and serves anyway:

```sql
CREATE ROLE koinon_install_audit_writer NOLOGIN;
GRANT koinon_install_audit_writer TO <api login role>;
```

If the migrate role is not the one that owns the tables, or the role `koinon_app` does not exist, also
run this after the first migration, so that the reconciler and agentd can read the install audit
chain and not write it:

```sql
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON install_audit_events, install_audit_chain_head, install_audit_anchor_heads FROM <reconciler login role>, <agentd login role>;
GRANT SELECT ON install_audit_events, install_audit_chain_head, install_audit_anchor_heads TO <reconciler login role>, <agentd login role>;
```

Give `api`, `reconciler` and `agentd` separate logins: if they share one, the reconciler can write
the install audit chain too and the separation the chain relies on is gone. See "The install audit
chain" in the [Secret keys](/docs/operate/secret-keys/) page.

If you set `api.durable.enabled` (the DBOS runtime for schedules and durable timers), the migration
Job also creates a `dbos` schema, so the migrate role needs `CREATE` on the database. The other
roles need `USAGE` on that schema, `SELECT, INSERT, UPDATE, DELETE` on its tables and `USAGE,
SELECT` on its sequences. The Job grants these to a role named `koinon_app` when one exists; with
external roles, grant them yourself after the first migration. Without `api.durable.enabled` the
Job does not touch the `dbos` schema and needs no database-level privilege.

## Agent Substrate

Koinon runs every sandbox on Agent Substrate. Substrate is a prerequisite and not part of the chart.
Install it after the cluster parts above and before `helm install`: see
[Install Agent Substrate](/docs/start/substrate/). That page also has the points that the install does not
check and that you must do before the first sandbox: encryption of the snapshot bucket, who holds its
credential, the size of the snapshot store, and a disk and a backup of its own for the Substrate database.

Substrate needs these on the nodes. The installer checks them with probe pods:

- `user.max_user_namespaces` above 0 on each node that runs gVisor sandboxes;
- a service-account issuer that pods can reach;
- for a microVM pool only: `/dev/kvm`, `/dev/net/tun`, `/dev/vhost-vsock` and `/dev/vhost-net` on the node;
- a filesystem of its own at `/var/lib/ate` on each worker node (only a warning when it is missing).

The isolation tier of a sandbox comes from its runtime class. The reconciler puts
`execution.runtimeClassName` on every sandbox, and `execution.substrate.runtimeClassTiers` maps a class to a
tier. A class without an entry gets `execution.substrate.defaultTier` (default `hardened`, gVisor). The chart
refuses the `vm` tier on a worker pool that is not `microvm`. On kind, the quickstart sets the `dev` tier.

## The preflight

`helm install` runs a pre-install Job, `koinon-api preflight` with `--substrate-probes=false`. It fails the
release when it finds any of these:

- The cluster runs Kubernetes below 1.37.
- The Substrate CRDs are missing.
- `ate-api-server` in `execution.substrate.namespace` (default `ate-system`) is missing, not ready, or not the
  pinned release.
- The atenet router does not allow the atenet client, or does not allow Koinon's agentd.
- No live ClusterTrustBundle of Substrate's signer holds a certificate, when `execution.substrate.caSecret`
  is empty (the default).
- The CloudNativePG operator is missing (when `postgres.mode` is `cnpg`).

It does not run the probe pods of the installer (issuer, node devices, user namespaces, the `/var/lib/ate`
filesystem), because a hook must not create a namespace. It shows those checks as warnings. It also warns,
and does not fail, when your cluster does not enforce NetworkPolicy.

The chart also refuses to render without `execution.substrate.allowUnhardened: true`. The Substrate overlay
of the harness image has not yet run in a real Substrate actor with recorded probe results. The
[quickstart](/docs/start/quickstart/) sets the value.

## Koinon's images and chart

Each release tag publishes the images and the chart to `ghcr.io/stateracloud/koinon`
(`api`, `reconciler`, `agentd`, `gateway`, `sandbox` (the OpenCode harness image), `sandbox-substrate` (the harness
image with the Substrate guest parts, which sandboxes run), and the chart at
`oci://ghcr.io/stateracloud/koinon/charts/koinon`). The published chart carries the digest of the
`sandbox-substrate` image of its release. The packages are public and signed, so you pull them
without credentials. The
[quickstart](/docs/start/quickstart/#get-koinon) shows how to install from a release, and how to build the images
yourself instead.
