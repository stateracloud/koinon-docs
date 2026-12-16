---
title: Check an agent passport
description: How the owner of a tool server checks an agent passport from Koinon - the discovery document, the JWK set, the one audience, ES256 and the claims.
area: tenancy-identity
tags: [identity, mcp]
audience: [user, operator]
---

An agent passport is a JWS (a signed JWT) that koinon-gateway sends to a tool server. It says which agent of
which org makes the call, in which run, and for which server. An org's MCP server gets a passport only when an org
admin turns on its passport setting. This page is for the owner of a tool server that
checks passports. How the install makes and rotates its keys is in
[Agent passport: issuer, keys and rotation](/docs/operate/agent-passport/).

A passport is valid for one server only, for 5 minutes by default and 15 minutes at most. Check every passport you get. Never pass it on
to another server: it is not valid there.

## Where the passport is

The passport is in the request header `Koinon-Passport`, never in `Authorization`. `Authorization` stays for the
sign-in of your server, so a server with its own token or credential gets both. The header holds exactly one passport.

Only `tools/call` and `tools/list` requests carry a passport. The other messages of an MCP session (`initialize`,
notifications, `ping`, a JSON-RPC response, the `GET` of the stream and the `DELETE` at the end of the session)
carry none: the gateway shares one session among the calls of an agent. Do not refuse them for that. Refuse a
`tools/call` or a `tools/list` that has no passport.

One passport can serve more than one request with the same run, scope and tool, until it expires. A passport of an
approved call serves that call only.

## The issuer and its keys

The issuer is the origin of the install, for example `https://koinon.example.com`. Ask the Koinon operator for it.
An install that has no public URL uses the in-cluster URL of koinon-api as its issuer. Then only a server in the same
cluster can read the documents below; a server outside it needs the operator to set a public URL first.
Two documents under it answer without sign-in:

- `GET <issuer>/.well-known/openid-configuration`: `issuer`, `jwks_uri` (`<issuer>/.well-known/jwks.json`),
  `response_types_supported` (`id_token`), `subject_types_supported` (`public`, `pairwise`) and
  `id_token_signing_alg_values_supported` (`ES256`).
- `GET <issuer>/.well-known/jwks.json` (`application/jwk-set+json`): the public keys that may sign, with `kty`,
  `crv`, `x`, `y`, `kid`, `alg` and `use: sig`.

Both answers have `Cache-Control: public, max-age=300`. A key is in the JWK set for at least 24 hours before it
signs, and stays there for 960 s after it stops signing. In three cases a new key signs at once: the first key of
an install, the key after an emergency rotation, and a key that the install makes when it has no signing key.

- Keep the keys for at most 300 s (the `max-age`), then read the JWK set again.
- When a passport names a `kid` that you do not have, read the JWK set again, but at most once a minute.
- Take keys only from the JWK set of the issuer. Ignore the `jku`, `x5u`, `x5c` and `jwk` header parameters.

## Accept a passport only when

1. The header has `alg: ES256`, `typ: koinon-passport+jwt` and a `kid`, and no `crit`. Refuse every other `alg`,
   `none` included, and every other `typ`.
2. The `kid` is in the JWK set, and that key has `kty: EC`, `crv: P-256` and `alg: ES256`. The `kid` is the
   RFC 7638 thumbprint of the key. The signature verifies with it.
3. `iss` is exactly the issuer.
4. `aud` is one string, exactly the URL of your server as the org registered it. Refuse an array, also of one
   value.
5. `exp` is after `iat`, `exp - iat` is at most 900 s, `exp` is not more than 60 s in the past, and `iat` is not
   more than 60 s in the future. A passport has no `nbf`; if one is there, it is not more than 60 s in the future.

A passport is at most 8 KiB. Give your JWT library the issuer, the one audience, the JWK set URL and the list of
algorithms `["ES256"]`. Then check that it refuses an `aud` array and checks `typ`: many libraries do neither.

## The claims

The registered claims are at the top level: `iss`, `sub`, `aud`, `iat`, `exp` and `jti` (128 random bits). There
is no `nbf`. All Koinon claims are in one JSON object named `koinon.dev`:

| Claim | Meaning |
| --- | --- |
| `org` | The org of the agent. |
| `agent` | The agent. Only on Koinon's own tool servers; on an org's server, `sub` stands for it. |
| `agent_version` | The version number of the agent's configuration. |
| `run` | The run that makes the call, when there is one. |
| `task` | The task of the run, when there is one. |
| `requested_by` | Who asked for the work: `kind` (`user`, `trigger` or `agent`) and `id`. |
| `scope` | The MCP method: `tools/call` or `tools/list`. Refuse a passport whose `scope` is not the method of the request. |
| `tool` | The exact name of the called tool, on a `tools/call` passport only. Refuse a call to another tool. |
| `approval` | On an approved call only: `decision` (`ask` or `allow`), `approvers` (the people who approved, not for `allow`), `scope` (`id`, `kind`, `exp` of the approval scope, when there is one) and `args_sha256`, the SHA-256 in hex of the approved arguments. |

Koinon leaves out a claim that has no value. It never sends `null` or an empty string.

An approved call that Koinon makes for an agent has `act` at the top level: `{"sub": "mcp-exec"}`, Koinon's executor
(RFC 8693). `sub` is still the agent that asked. To bind the passport to the call, compare `args_sha256` with the
SHA-256 of the arguments in Koinon's canonical JSON form: the object keys sorted, no white space, numbers as sent,
and `<`, `>`, `&`, U+2028 and U+2029 in strings written as `\u003c`, `\u003e`, `\u0026`, `\u2028` and `\u2029` (the form of
Go's `encoding/json`).

A passport with no `run` is a discovery passport: Koinon lists the tools of your server. Its subject is fixed for the
org (`koinon:<org>:mcp-probe`, a pairwise value on an org's server), its `scope` is `tools/list`, and it names no
agent or task. Koinon lists your tools with it when it probes your server, and before an approved call when its
last check of the list is older than 30 s, to check that the tool did not change after the approval.

**On an org's own server**, `sub` and the IDs of `org`, `run`, `task`, `requested_by` and `approval` are pairwise values:
opaque strings that only your server gets. They stay the same from one passport to the next, so you can use `sub`
as the stable ID of the agent. Two servers never get the same value for one agent. The values change in three
cases, and then you map them again:

- the operator makes a new pairwise secret after a leak, and tells you;
- the org changes the URL of your server, because the URL is the audience;
- the install loses the key that protects the pairwise secret, and makes a new secret.

**On Koinon's own tool servers**, the claims hold the internal IDs, and `sub` is `koinon:<org>:<agent>`.

## Log the jti

Log the `jti` of each passport you accept. Koinon records the `jti` of each passport it makes, so the two logs
join on it. One `jti` can be in more than one of your log lines (see "Where the passport is"). Never log the passport itself: it is a credential for your server until it expires.
