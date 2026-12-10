---
title: Gateway
description: How koinon-gateway serves the model path and the MCP path, and how to upgrade from agentgateway.
area: install-operations
tags: [models, mcp, egress, helm-chart, upgrade]
audience: [operator]
---

koinon-gateway sits between the sandboxes and the outside. It holds the provider keys and the MCP
credentials, and it forwards the model calls and the MCP calls of the agents. On the model path it
meters each call, stops a key at its budget and charges after each call. The sandbox never holds a
provider key or an MCP credential. There is one gateway and there are no modes: agentgateway, and
with it `gateway.mode`, is removed
([ADR 0097](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md),
[release notes](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-previous-gateway-driver-is-removed-1334)).

## What runs

The chart runs koinon-gateway as two Deployments, each with its own Service:

- the **MCP gateway** (`gateway.mcp.koinon`): the approved MCP calls of koinon-api, the MCP calls of
  the agents, and the live check of the MCP tools of an agent. The MCP leak guard runs in this
  process.
- the **model gateway** (`gateway.model.koinon`): the model calls of the agents.

Each Deployment has two replicas and a PodDisruptionBudget (`maxUnavailable: 1`). The pods keep no
state, so a rollout or a node drain loses nothing. The image is the Koinon `gateway` image, at the
version of the chart.

On SIGTERM a pod turns not ready at once and keeps serving for `shutdownDelaySeconds`. Then it
refuses new calls and lets the calls in flight finish for up to `drainTimeoutSeconds`. A tool call can
wait up to 120 seconds for an approval and then run for up to 120 seconds, so the chart refuses an
MCP drain timeout below 240 seconds (the default is 270).

Each copy gets its configuration from koinon-api: the models, the keys of each agent with their
limits, and the MCP routes. A copy is ready only while it can show that it applied the newest
revision. If koinon-api or its database is not available for more than 10 seconds, every copy
turns not ready, and model and MCP calls stop until koinon-api is back.

The guest of a sandbox holds no gateway key. atenet-egress, the egress of Agent Substrate, adds an
actor token to each call from the guest, and only koinon-gateway checks that token. The gateway
listeners admit only the atenet-egress pods from the Substrate namespace
(`execution.substrate.workerNetworkPolicy.atenetEgressSelector` selects them).

## Values

The defaults work for most installs. This block shows the values that you are most likely to set:
the replicas, and one internal model upstream (an Ollama server in `10.7.0.0/24`).

```yaml chart-values
gateway:
  mcp:
    koinon:
      replicas: 2
  model:
    koinon:
      replicas: 2

egress:
  allowedInternalHosts: ["ollama.lab.example.com:11434"]

networkPolicy:
  gatewayEgressTo:
    - to: [{ipBlock: {cidr: 10.7.0.0/24}}]
      ports: [{port: 11434}]
```

## Internal upstreams

With `networkPolicy.enabled` (the default) the gateways can reach DNS, koinon-api and the public
internet only. In `cnpg` mode the MCP gateway can also reach Postgres on port 5432. The private, shared, link-local and loopback ranges are carved out. A model provider
or an MCP server inside your network needs two values:

- `egress.allowedInternalHosts`: the host, as written in the provider or server URL, with an optional
  port. Without it, Koinon refuses the URL
  ([Provider URLs](/docs/operate/secret-keys/#provider-urls)).
- `networkPolicy.gatewayEgressTo`: a NetworkPolicy egress rule for the address and the port. Without
  it, the gateway cannot connect.

Keep the two lists in agreement: the policy matches addresses, not names. The rules apply to the two
gateways.

Two other cases need a `networkPolicy.gatewayEgressTo` rule:

- With `postgres.mode=external`, the MCP gateway gets to its database through this list. The list
  also applies to the model gateway, so keep the rule to the address and the port of the database.
- A KMS inside the private ranges (for example an OpenBao in the cluster) that wraps the gateway key
  ([below](#the-gateway-key)). AWS KMS is public and needs no rule.

See [Models](/docs/operate/models/) and [MCP servers](/docs/operate/mcp-servers/#upstream-hosts).

## A gateway that your platform runs

Koinon does not configure a gateway of a different product. If your platform already runs a gateway
(for example kgateway, agentgateway or an API management product), put it behind koinon-gateway:

- as a provider base URL, with the key of the platform as the provider key
  ([Models](/docs/operate/models/)). The Koinon prices and budgets still apply.
- as an MCP server URL, with its own credential ([MCP servers](/docs/operate/mcp-servers/)).

koinon-gateway is always in front, because the budget stop and the leak guard must see every call
([ADR 0097, decision 10](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md#10-gateways-a-platform-already-runs)).

## The gateway key

koinon-api seals each stored MCP credential to the public half of the gateway recipient key. Only
the MCP gateway holds the private half. The key is on by default
(`gateway.mcp.koinon.recipientKey.enabled`).

- A KMS key wraps the private key. Use a KMS key that is different from the KEK
  (`recipientKey.kms.openbao.key`, default `koinon-gateway`, or `recipientKey.kms.awskms.keyId`).
  With AWS KMS the render fails until you set `keyId`.
- With the local KMS backend the Secret holds the private key as it is, and koinon-api can read it.
  Then nothing keeps the key from koinon-api, and the install reports "custody local". Use a KMS for
  the custody boundary.
- The MCP gateway has its own database login: `postgres.cnpg.existingSecrets.mcpgateway`, or the key
  `postgres.external.keys.mcpgateway` (default `mcpgateway-uri`) with `postgres.mode=external`. The
  key lifecycle has two more logins (`gwkeyadmin`, `reseal`).

The KMS policies, the rotation and the database logins are in
[The gateway recipient key](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/dev/gateway-recipient-key.md).
The backup of the key is in [Backup and restore](/docs/operate/backup-restore/).

## Upgrade from agentgateway

Before you upgrade an install that ran agentgateway, do these steps. They follow the release notes, and no
test runs them. The source is the release notes
([the previous gateway driver is removed](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-previous-gateway-driver-is-removed-1334),
[the shared gateway token is removed](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#the-shared-gateway-token-is-removed-1623),
[Substrate needs koinon-gateway](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/releases/v0.1.md#substrate-needs-koinon-gateway-on-the-model-and-mcp-paths-1489)).

1. Remove `gateway.mode`, `gateway.standalone.*`, `gateway.model.driver` and `gateway.mcp.driver` from
   your values. The values schema refuses them.
2. Remove `api.otlpToken` (for example `api.otlpToken.existingSecret`). The values schema refuses it.
   Each gateway pod now authenticates to koinon-api with the projected ServiceAccount token of its
   own pod.
3. Give koinon-gateway its own Postgres login, a member of the group role `koinon_gateway` and of no
   other role. With `postgres.mode=external`, put its URI in the Secret under the key
   `postgres.external.keys.mcpgateway` (default `mcpgateway-uri`). The render fails when the key is not set.
4. Make a wrapping key for the gateway recipient key, different from the KEK
   ([The gateway key](#the-gateway-key)).
   - OpenBao: a transit key (default `koinon-gateway`) and two roles, `gateway` and `keyAdmin`
     (defaults `koinon-gateway` and `koinon-gateway-key-admin`). The gateway role can only decrypt.
     The key-admin role can encrypt and decrypt. Do not grant `create`.
   - AWS KMS: a symmetric key in `recipientKey.kms.awskms.keyId`, with `kms:Decrypt` for the gateway
     role and `kms:Encrypt` and `kms:Decrypt` for the key-admin role.
5. Make sure that `execution.substrate.workerNetworkPolicy.atenetEgressSelector` selects the
   atenet-egress pods.
6. If your install process must approve cluster-scoped objects, approve the new ClusterRole and
   ClusterRoleBinding (`<api name>-tokenreview-<namespace>`). They give koinon-api `create` on
   `tokenreviews` and nothing more.

After the upgrade the chart no longer uses the Secret `koinon-otlp-token`. You can delete it.

## Decisions

- [ADR 0097](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0097-koinon-owned-gateway.md):
  a Koinon-owned gateway (accepted).
- [ADR 0132](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.42/docs/adr/0132-remove-previous-gateway-driver.md):
  the removal of agentgateway in v0.1, the configuration from koinon-api and the readiness of a copy
  (accepted). It holds the detail.
