---
title: Check an agent passport
description: How the owner of a tool server checks an agent passport from Koinon - the discovery document, the JWK set, the one audience, ES256 and the claims.
area: tenancy-identity
tags: [identity, mcp]
audience: [operator]
---

An agent passport is a JWS (a signed JWT) that koinon-gateway sends to a tool server. It says which agent of
which org makes the call, in which run, and for which server. This page is for the owner of a tool server that
checks passports. How the install makes and rotates its keys is in
[Agent passport: issuer, keys and rotation](/docs/operate/agent-passport/).

A passport is valid for one server only, for at most 15 minutes. Check every passport you get. Never pass it on
to another server: it is not valid there.

## The issuer and its keys

The issuer is the origin of the install, for example `https://koinon.example.com`. Ask the Koinon operator for it.
Two documents under it answer without sign-in:

- `GET <issuer>/.well-known/openid-configuration`: `issuer`, `jwks_uri` (`<issuer>/.well-known/jwks.json`),
  `subject_types_supported` (`public`, `pairwise`) and `id_token_signing_alg_values_supported` (`ES256`).
- `GET <issuer>/.well-known/jwks.json`: the public keys that may sign, with `kty`, `crv`, `x`, `y`, `kid`,
  `alg` and `use: sig`, and `Cache-Control: public, max-age=300`.

A key is in the JWK set for at least 24 hours before it signs, and stays there for 960 s after it stops signing.
After an emergency rotation, a new key signs at once.

- Keep the keys for at most 300 s (the `max-age`), then read the JWK set again.
- When a passport names a `kid` that you do not have, read the JWK set again, but at most once a minute.
- Take keys only from the JWK set of the issuer. Ignore the `jku`, `x5u` and `jwk` header parameters.

## Accept a passport only when

1. The header has `alg: ES256`, `typ: koinon-passport+jwt` and a `kid`. Refuse every other `alg`, `none`
   included, and every other `typ`.
2. The `kid` is in the JWK set, and that key has `kty: EC`, `crv: P-256` and `alg: ES256`. The signature verifies
   with it.
3. `iss` is exactly the issuer.
4. `aud` is one string, exactly the URL of your server as the org registered it. Refuse an array, also of one
   value.
5. `exp` is not more than 60 s in the past, `iat` is not more than 60 s in the future, and `exp - iat` is at most
   900 s.

A passport is at most 8 KiB. Most JWT libraries do these checks when you give them the issuer, the one audience,
the JWK set URL and the list of algorithms `["ES256"]`. Check that your library also checks `typ`.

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
| `scope` | What the passport is for, at most 1 KiB. |

A claim with no value is left out. It is never `null` or an empty string.

**On an org's own server**, `sub` and the IDs of `org`, `run`, `task` and `requested_by` are pairwise values:
opaque strings that only your server gets. They stay the same from one passport to the next, so you can use `sub`
as the stable ID of the agent. They change when the operator makes a new pairwise secret after a leak; the
operator tells you, and you map the new values again. Two servers never get the same value for one agent.

**On Koinon's own tool servers**, the claims hold the internal IDs, and `sub` is `koinon:<org>:<agent>`.

## Log the jti

Log the `jti` of each passport you accept. Koinon records the `jti` of each passport it makes, so the two logs
join on it. Never log the passport itself: it is a credential for your server until it expires.
