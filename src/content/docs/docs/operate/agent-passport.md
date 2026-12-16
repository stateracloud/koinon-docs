---
title: "Agent passport: issuer, keys and rotation"
description: How Koinon signs agent passports, where the signing keys and the pairwise secret live, and how to rotate them on schedule and after a leak.
area: tenancy-identity
tags: [identity, encryption, gateway, audit]
audience: [operator]
---

An agent passport is a short-lived signed token that names the agent behind a tool call. koinon-gateway signs
it, and a tool server checks it against the install's public keys. Koinon's own tool servers always get a passport.
An org's own MCP server gets one only when an org admin turns on its passport setting; it is off for every server
that an org connects. This page says
how an operator runs the issuer, the signing keys and the pairwise secret. How a tool server checks a passport is
in [Check an agent passport](/docs/operate/passport-receivers/). The design is in
[ADR 0073](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.41/docs/adr/0073-agent-passport.md).

## Turn on the passport for a server

An org admin or owner turns it on, for one server at a time:

1. Open the server page and find the section **Agent passport**.
2. Turn on **Send an agent passport**.

The **Agent passport** column of the Servers page shows `On` or `Off` for each server. Each change writes the org
audit event `mcp_server.passport.set`. When the gateway gets the new state, it sends that server a passport on
each `tools/call` and `tools/list` request, in the header `Koinon-Passport`. A server outside the cluster can check
a passport only when the install has a public URL (see below).

## What is where

| What | Where | Who can read it |
| --- | --- | --- |
| The issuer | The origin (scheme and host) of the public URL (`publicUrl`, or the Ingress or HTTPRoute host), else the in-cluster URL of koinon-api. koinon-api serves `/.well-known/openid-configuration` and `/.well-known/jwks.json` under it, without sign-in. | Anyone. It is not secret. |
| The signing keys | Table `passport_signing_keys` in Postgres: one row for each key, with its `kid`, its public key and its state. The private key is an envelope sealed to the gateway key. | Only the MCP gateway opens a private key. koinon-api reads the public keys, and may set a key to `revoked` (the emergency rotation) and to nothing else. |
| The pairwise secret | Table `passport_pairwise_secret` in Postgres: one row, 32 random bytes in an envelope under the KEK, and its version. | koinon-api and koinon-reconciler, which have the KEK. The gateway has no grant on it. |
| A record of each passport | Table `passport_mints`: the `jti`, the org, the agent, the run, the audience and the times. It never holds a passport. | Anyone with the database. It is not secret. |

Without a public URL the issuer is the in-cluster URL of koinon-api, for example
`http://koinon-api.koinon.svc.cluster.local:8080`. Koinon's own tool servers check passports against the key table,
so they work in every install. A tool server outside the cluster cannot read the issuer's keys there: set
`publicUrl` before an org admin turns on the passport for such a server. The chart gives koinon-api and the gateway
the same issuer from one value, so the two never differ.

The MCP path needs the gateway key (`gateway.mcp.koinon.recipientKey.enabled`, on by default). Without it the gateway
signs no passport: it logs an error at start and refuses each call to Koinon's own tool servers, and to an org's
server with the passport on, with `passport_unavailable`.

Check that the gateway can sign: the metric `koinon_gateway_passport_signer_ready` is 1 while a gateway pod has an
issuer and a current signing key, and 0 otherwise.

## The signing keys

koinon-gateway makes each key pair (ES256, P-256) itself and seals the private key to its own gateway key. No other
process of Koinon ever holds a private passport key. You make no key and set no value: the first gateway pod makes
the first key, and that key signs at once.

Each key has one state:

| State | In the JWK set | Signs |
| --- | --- | --- |
| `next` | yes | no |
| `current` | yes | yes (one key at a time) |
| `previous` | yes | no |
| `retired` | no | no; its private key is deleted |
| `revoked` | no | no; its private key is deleted |

### Rotation on schedule

The gateway rotates the keys itself. You run nothing.

- A `current` key signs for 30 days. Then the `next` key becomes `current`, but only after it was in the JWK set
  for at least 24 hours, so receivers know it before it signs.
- The old key becomes `previous`. It stays in the JWK set for 960 s (the longest passport lifetime, 900 s, plus
  60 s of clock skew), then it is `retired`.
- Each gateway pod reads the key table every 10 seconds.
- A passport is always signed with the current key. The gateway keeps a passport for 75 % of its lifetime, and
  removes every kept passport when the signing key changes. When koinon-api does not answer, or the answer is a
  transient refusal (see the table below), the gateway uses the kept passport until it expires. A final refusal
  removes the kept passport at once.

Each step writes an install audit event: `passport.key.create`, `passport.key.rotate` (with the reason
`schedule`, `gateway_key` or `no_current`) and `passport.key.retire`. An event holds `kid` values, never key
material.

### A rotation of the gateway key

When the active gateway key changes, the gateway makes a new `next` passport key sealed to the new gateway key.
That key signs after its 24 hours in the JWK set, before the 30 days end. The old gateway key cannot retire while a
published passport key is still sealed to it. The steps of a gateway key rotation are in
[The gateway recipient key](https://github.com/stateracloud/koinon/blob/v0.1.0-rc.41/docs/dev/gateway-recipient-key.md).

## Approved calls

When a person approves a call, Koinon's executor (`mcp-exec`) makes the call for the agent. The gateway gets one
approval passport for each such call, and never keeps it for a second call: the token service checks the approval
each time, so a call that already ran gets no passport. Before the call, when the last check of the tool list of
the server is older than 30 s, the gateway reads the list again with a discovery passport, which names no agent and
no run. A tool whose text changed after the
approval is refused, and nothing goes to the server.

## When a call gets no passport

A call to a server that wants a passport, and gets none, is refused before the gateway sends anything to the
server. The agent gets a tool error `refused: <reason>`. The call log holds the call as `refused_guard`, with the
reason as verdict. The reason is fixed, and each reason has a class:

- **Transient:** a later try can pass. For an approved call, koinon-api tries the call again.
- **Final:** a later try gives the same answer. For an approved call, the approval ends.

| Reason | Class | What it means |
| --- | --- | --- |
| `passport_unavailable` | transient | The gateway has no signer (no gateway key), the state has no org for the caller, koinon-api did not answer, or the gateway could not read the key table. |
| `passport_no_signing_key` | transient | The gateway pod holds no key that may sign now. |
| `passport_key_expiring` | transient | The current key stops signing before the passport would expire. |
| `passport_unknown_key` | transient | The key table of the gateway does not hold the signing key yet. |
| `passport_no_run` | final | The caller has no run: only an agent in a run, the executor with an approval and the prober get a passport. |
| `passport_run_ended` | final | The run ended. |
| `passport_agent_archived`, `passport_agent_paused` | final | The agent is archived, or it does not run now. |
| `passport_over_budget` | final | A spend limit is reached. |
| `passport_scope_revoked` | final | The approval scope is revoked, expired or unknown. |
| `passport_audience_refused` | final | The URL of the server is not a server of the org. |
| `passport_approval_refused` | final | The approval of an executor's call is not approved now, already ran, or is for another server, tool or arguments. |
| `passport_invalid_request` | final | koinon-api does not know the org, the agent, the run or the approval of the request. |
| `passport_unknown` | final | koinon-api refused with a code that this version of the gateway does not know. |
| Any other `passport_` reason | final | The passport failed a check of the gateway, for example `passport_issuer` or `passport_signature`. Check that koinon-api and the gateway have the same issuer. |

The gateway sends a passport only on a request whose JSON-RPC method it can read, only to the host of the server, and
to an org's server only over https (or to a loopback address). A request that breaks one of these rules gets no
passport and is not sent.

## Custody

The custody of the passport keys is the custody of the gateway key ([The gateway key](/docs/operate/gateway/#the-gateway-key)):

- **OpenBao or AWS KMS:** only the MCP gateway can open a stored passport key.
- **Local:** the Secret holds the gateway key as it is. Then koinon-api can read the gateway key, and so it could
  open a passport key too. The install reports "custody local". Use a KMS for the custody boundary.

A database role that owns the tables, or a superuser, can add a key. With one shared database role (an external
database that does not follow the install guide), the grants that keep koinon-api from writing keys do not hold.

## Emergency rotation

Run it after a leak of a passport signing key, and after a leak of the gateway key:

```sh
kubectl -n koinon exec -it deploy/koinon-api -- koinon-api keys passport-rotate --emergency
```

It sets every published key (`next`, `current` and `previous`) to `revoked` and writes one install audit event
(`passport.key.rotate_emergency`). On a terminal it asks first; add `--yes` to skip the question.

- Each gateway pod finds the change within 30 s while it can read the key table. One pod makes a new key that signs
  at once, and the other pods load it.
- New passports use the new key within 30 s. A receiver accepts an old passport until it reads the JWK set again:
  about 300 s, the `max-age` of the JWK set.
- **After a leak of the gateway key,** rotate the gateway key first. Run the emergency passport rotation once the
  new gateway key is active: a passport key made before that is sealed to the old gateway key. The scheduled rotation alone is not enough: the old passport key would sign for up to 24 hours more.

## The pairwise secret

For an org's own MCP server, the passport holds no internal ID of Koinon. The subject and the IDs of the org, the
run, the task and the requester are pairwise values: an HMAC of the ID under the install's pairwise secret, for
that one server. Two servers get different values for the same agent, and the values stay the same from one
passport to the next. Koinon's own tool servers get the internal IDs.

- koinon-api makes the secret at the first passport for an org's server. You set nothing.
- It goes with the database in a backup and a restore, so the values stay the same after a restore.
- `keys rewrap` and `keys reencrypt` seal it again and keep the value.
- If `keys forget` drops the KEK that sealed it, the next passport uses a new secret, and every pairwise value
  changes. `keys forget` says so in its output.

### After a leak of the pairwise secret

The secret does not let anyone sign a passport. With it, and with a list of the IDs of an org, a person can link
the pairwise values that they hold to agents and runs. After a leak, make a new secret:

```sh
kubectl -n koinon exec -it deploy/koinon-api -- koinon-api keys passport-pairwise-rotate
```

It makes the next version of the secret (v2 after the first) and writes one install audit event
(`passport.pairwise.rotate`). From the next passport, every pairwise value at every org server changes. Tell the
owners of those servers: they see new subjects and must map them again. The secret does not rotate on a schedule.

## Limits and notes

- An edit of a server's URL changes all the pairwise values of that server, because the URL is the audience.
- koinon-api builds the claims and serves the JWK set. A compromised koinon-api can make outside receivers accept a
  passport that it chose, but it never holds a private passport key, so you need not rotate a key when the
  compromise ends.
