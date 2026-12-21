---
name: sxm-service-call
description: Make an authenticated HTTP call to any deployed SiriusXM Commerce service in dev/test/prod — resolve the hostname, the /internal or /public path prefix, and the x-sxm-api-key credential. Use whenever a task needs to hit a live service endpoint, reproduce a request against a deployed environment, verify a deployment, or debug a 401/404/500 from one of these services. Covers the URL and path-prefix rules that are not guessable from the Smithy model, where API keys live (including the test and prod route through a CI role), and the known dev-data limitations that make some endpoints fail for reasons unrelated to the code.
---

# Calling a SiriusXM Commerce service

Every service is a Smithy4s/http4s app behind an internal ALB. The four things you need
are the hostname, the path prefix, the API key, and (for some services) required Smithy headers.
None of them can be read off the Smithy model alone.

Requires the corporate VPN. Pair with the `aws-auth` skill — every `aws` call below needs
`--profile` passed explicitly.

@@AI_DEV_VALUES@@

Account and machine specific values are in `~/.config/ai-dev/values.json`, created by the ai-dev installer. Read
one by its key:

```bash
v() { jq -er ".$1 | select(. != null and . != \"\")" ~/.config/ai-dev/values.json; }
v stages.dev.domain
```

Define `v` in the same Bash command that uses it. If the file or a value is missing, or a call fails because a value
is outdated, use the fallback in this table, then tell the developer which key to update. Never write these values into a
skill or a repository.

| Placeholder | Key (`<stage>` is `dev`, `test` or `prod`) | Fallback |
|---|---|---|
| `PROFILE` | `stages.<stage>.profile` | `okta-aws-cli list-profiles` |
| `REGION` | `region` | the service's deployment configuration |
| `DOMAIN` | `stages.<stage>.domain` | the service's deployment or smoke-test configuration |
| `CLUSTER` | `ecs_cluster` | `aws ecs list-clusters --profile "$PROFILE" --region "$REGION"` |
| `SECRET_ARN` | `stages.<stage>.secret_arn_prefix` followed by the secret name | the service's deployment configuration |
| `CI_ROLE_ARN` | `stages.<stage>.ci_role_arn` (`test` and `prod` only) | the service's smoke-test workflow |
| `<caller>` | `api_key_caller` | the service's smoke-test workflow |
| `<atlas-bridge-table>` | `atlas_bridge_table` | `aws dynamodb list-tables` |

For example, before a dev call: `PROFILE=$(v stages.dev.profile); REGION=$(v region); DOMAIN=$(v stages.dev.domain)`.

Ask the developer for any value these sources do not give.

## 1. Hostname

```
https://<service>.$REGION.$DOMAIN
```

`DOMAIN` differs per stage (`dev`, `test`, `prod`).
`<service>` is the ECS service name — list them with:

```bash
aws ecs list-services --cluster "$CLUSTER" \
  --profile "$PROFILE" --region "$REGION" --output text | sed 's#.*/##' | sort
```

Dev has, among others: `atlas-bridge`, `quote-service`, `gapa-service`, `geo-service`,
`offer-service`, `eligibility-service`, `redemption-service`, `giftcard-service`,
`instant-quote-service`, `activation-service`, `entitlement-service`, `trial-orchestrator`.

**`curl` needs `-k`.** The ALB serves a cert chaining to an internal CA that is not in the OS
trust store. Without `-k` you get exit 60 / "self signed certificate in certificate chain", which
looks like a network problem but isn't.

The chain is root CA, regional sub CA, then the service cert. The official CA files are in the SDE
repository on the internal GitHub host. Compare their fingerprints with the chain the ALB presents.

- **curl without `-k`**: `curl --cacert <root>.crt` after concatenating root and sub CA into one file.
- **JVM clients** (sbt `smoke/test`, anything using blaze or the AWS SDK async client) have no `-k`
  and fail every request with `PKIX path building failed`. Fix: `sde cert copy --java`, which
  imports the CAs into `${JAVA_HOME}/lib/security/cacerts`. A JDK upgrade replaces that file and removes the CAs, so repeat the command after an upgrade.
  `sde cert doctor --java` confirms the JDK trusts the chain.
- **Without touching the JDK**: build a separate truststore as a copy of the JDK `cacerts` plus the
  root and sub CA (`keytool -importcert`), and pass
  `JAVA_TOOL_OPTIONS="-Djavax.net.ssl.trustStore=<p12> -Djavax.net.ssl.trustStorePassword=changeit -Djavax.net.ssl.trustStoreType=PKCS12"`.
  A truststore holding only the SXM CAs breaks the Secrets Manager call (AWS CA missing), so the
  copy of `cacerts` is required. Keep the truststore out of version control.

## 2. Path prefix — the part nobody guesses

The Smithy `@http` URI in api-registry is **not** the deployed path. Two prefixes are prepended:

| Smithy trait on the service | prefix |
|---|---|
| `@apiInternal` | `/internal` |
| `@apiPublic`   | `/public` |

…followed by the service's `version:` field as a path segment (`/v1`). So:

```
service AccountAttributesApi { version: "v1" }   @apiPublic
@http(uri: "/subscription/accounts/account/{accountNumber}/profile/attributes/predictive")
→ GET /public/v1/subscription/accounts/account/{accountNumber}/profile/attributes/predictive
```

`@unversioned` operations skip the version segment but keep the prefix — hence the meta endpoints,
which every service exposes and which need **no API key**:

```
/internal/meta/up        liveness
/internal/meta/health    per-dependency health checks
/internal/meta/version   deployed git sha, build time, implemented api-registry version
```

Start every investigation with `/internal/meta/version` — it proves reachability, TLS, and tells
you exactly which commit is running.

**If you don't know the prefix**, read it off the ALB health check, which always points at
`/internal/meta/up`:

```bash
TG=$(aws ecs describe-services --cluster "$CLUSTER" \
  --services <service> --profile "$PROFILE" --region "$REGION" \
  --query 'services[0].loadBalancers[0].targetGroupArn' --output text)
aws elbv2 describe-target-groups --target-group-arns "$TG" \
  --profile "$PROFILE" --region "$REGION" --query 'TargetGroups[0].HealthCheckPath'
```

A wrong prefix returns **404 with the body `Not found`** (http4s `orNotFound`) — indistinguishable
from a wrong path. A correct path with no key returns **401 with an empty body** and
`www-authenticate: SXM-API-Key`. Use 401-vs-404 to confirm you found the right path before
worrying about credentials.

## 3. API key

The header is **`x-sxm-api-key`**, optionally with `x-sxm-service-name: <your-caller-name>` for
log attribution. It is *not* `x-api-key`, and not an `Authorization` scheme — the
`www-authenticate: SXM-API-Key` response header misleads on this point. Source of truth:
`com.siriusxm.smithy:http4s-api-key-middleware`, `ApiKeyStore.apiKeyHeader`.

Each service has its own `<service>-api-keys-v3` secret, held in a separate account from the services.
The dev secret is readable with the dev profile:

```bash
aws secretsmanager get-secret-value --secret-id "$SECRET_ARN" \
  --profile "$PROFILE" --region "$REGION" --query SecretString --output text > /tmp/keys.json
```

Two maps inside:

- **`serverKeys`** — `key → caller name`. **This is the one you want**: present any key here and the
  service authenticates you as that caller. Find a plausible caller with
  `python3 -c "import json;d=json.load(open('/tmp/keys.json'));print({k:v for k,v in d['serverKeys'].items() if 'gapa' in str(v).lower()})"`.
- **`clientKeys`** — `target service → key`, used by *this* service for its own outbound calls. Not
  useful for calling in.

A caller's own secret works the other way round: in the `<caller>-api-keys-v3` secret,
`clientKeys["geo-service"]` is the key that caller presents to geo-service, and it
authenticates against `/public` and `/internal` (including `/internal/v1/admin/...`) on dev. Read it into a variable without printing:
`KEY=$(aws secretsmanager get-secret-value ... --query SecretString --output text | python3 -I -c 'import sys,json;print(json.loads(sys.stdin.read())["clientKeys"]["geo-service"])')`.

Callers often have two entries, `<name>` and `<name>~P`. Use the **unsuffixed** one; the `~P`
variant does not authenticate in dev.

### Test and prod keys: read the secret through a CI role

The engineer role can read the **dev** secret but can be denied on other stages
(`no resource-based policy allows the secretsmanager:GetSecretValue action`). If the secret allows a CI
role whose trust policy lists the engineer role, assume that role (verified for test, not tried for prod).
Needs an explicit developer ask for that task, since `sts assume-role` is outside the read-only boundary in
the `aws-auth` skill. Refresh the login first (`aws-auth` skill). Run the assume, the read and the request in
**one** Bash command, because shell variables do not persist between calls:

```bash
# set PROFILE, REGION, DOMAIN, SECRET_ARN and CI_ROLE_ARN first
SERVICE=<service>; BASE="https://$SERVICE.$REGION.$DOMAIN"
CREDS=$(aws sts assume-role --role-arn "$CI_ROLE_ARN" \
  --role-session-name svc-call --duration-seconds 900 --profile "$PROFILE" --region "$REGION" \
  --query Credentials --output json)
KEY=$(AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$CREDS") AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$CREDS") \
  AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$CREDS") aws secretsmanager get-secret-value \
  --secret-id "$SECRET_ARN" --region "$REGION" --query SecretString --output text \
  | python3 -I -c 'import sys,json;print(json.loads(sys.stdin.read())["clientKeys"]["'$SERVICE'"])')
echo "key length: ${#KEY}"        # never print the value
curl -sk -D - "$BASE/..." -H "x-sxm-api-key: $KEY" ...   # request from §5
```

`clientKeys["<service>"]` in the caller's secret is the key for that service. The
same role and secret are what the geo-service smoke suite uses (§6b).

Never write a key value into a repository file, a skill, or a memory. Fetch it at call time and
keep it in a shell variable.

## 4. Required headers beyond the key

Read the operation's input in api-registry (its `smithy/` directory) and supply every
`@httpHeader` marked `@required`. A missing required header yields a 4xx that does not name the
header.

Notable: `commerce.gapa` operations mix in `SmsHeaders`, which requires **`sourceName`**,
**`transactionId`**, and **`country`** (`timeStamp`, `language`, `vaid`, `clientId`,
`assertedIdentity`, `canary` are optional).

## 5. Verified examples

Fetch the key first (§3), then:

**quote-service — ComputeQuote** (anonymous mode; plan names and addresses that work live in
`quote-service/integration/src/test/scala/.../parity/ParityFixtures.scala`):

```bash
curl -sk -X POST \
  "https://quote-service.$REGION.$DOMAIN/internal/v1/quotes" \
  -H 'content-type: application/json' -H "x-sxm-api-key: $KEY" \
  -d '{"quotes":[{"planName":"All Access - 12mo - wActv"}],
       "address":{"street":"123 Main St","city":"Austin","state":"TX","postalCode":"78701","country":"US"}}'
```

**atlas-bridge — GetAccount** (the fastest way to check whether an account exists in an env):

```bash
curl -sk "https://atlas-bridge.$REGION.$DOMAIN/internal/v1/accounts/<acct>" \
  -H "x-sxm-api-key: $KEY"
```

**gapa-service — GetPredictiveAttributes**:

```bash
curl -sk "https://gapa-service.$REGION.$DOMAIN/public/v1/subscription/accounts/account/<acct>/profile/attributes/predictive" \
  -H "x-sxm-api-key: $KEY" \
  -H 'sourceName: SIERRA' -H 'transactionId: dev-probe-1' -H 'country: US'
```

**geo-service — new-account offers** (`@apiPublic`, version `v2`; required headers `sourceName`,
`transactionId`, `sessionId`, `country` = `US` or `CANADA`; add `x-sxm-geo-strategy-version: N` to
serve a Canada request from stored strategy version N, echoed in the response header only when N
served it; a missing version returns 400 with invalid field `strategyVersion`):

```bash
curl -sk -D - -X POST "https://geo-service.$REGION.$DOMAIN/public/v2/offers/agent/new-account" \
  -H "x-sxm-api-key: $KEY" -H 'content-type: application/json' \
  -H 'sourceName: GEOTEST' -H 'transactionId: GEOTEST-probe' -H 'sessionId: GEOTEST-probe' -H 'country: CANADA' \
  -d '{"serviceType":"SATELLITE","channel":"VOICE"}'
```

Deployed version: `curl -sk "https://geo-service.$REGION.$DOMAIN/internal/meta/version"`
(`version` is the git sha of the running build).

Which strategy set the running tasks hold: tasks load the active stored version only at startup. If a
channel returns 400 `No offer strategy found for intent ..., channel ...` right after a strategy
`enable`, resend with `x-sxm-geo-strategy-version: <stored version>`. A 200 with the header echoed
means that version contains the strategy and the tasks have not been restarted since the `enable`;
the same 400 means the stored version lacks it. `list --env <stage>` of the strategy publisher
(`StrategyPublisherApp`, run with `AWS_PROFILE=<stage profile>`) shows the stored versions.

## 6. Finding test data in dev

There is no fixture account list. Scan the owning service's DynamoDB table:

```bash
aws dynamodb scan --table-name <atlas-bridge-table> --profile "$PROFILE" \
  --region "$REGION" --max-items 40 --filter-expression 'sk = :s' \
  --expression-attribute-values '{":s":{"S":"acc"}}' --query 'Items[].pk.S' --output text
```

`pk` is `acc#<accountNumber>` / `sub#US#<subscriptionId>`; `ownedBy` on a `sub` item gives the
owning account. **Existing in the table is not enough** — verify with the atlas-bridge call above
before using an account in a higher-level service.

## 6b. geo-service smoke suite against test

`sbt smoke/test` in the geo-service repo (`dev/`). It reads the key itself from Secrets Manager with
the default AWS credential chain, so run it with the CI role's credentials (§3) exported **only for
that sbt process**, plus:

```bash
AWS_REGION="$REGION" SXM_ENVIRONMENT=test API_KEY_SECRET=<caller> \
JAVA_TOOL_OPTIONS="-Djavax.net.ssl.trustStore=<truststore.p12> -Djavax.net.ssl.trustStorePassword=changeit -Djavax.net.ssl.trustStoreType=PKCS12" \
sbt -batch -no-colors smoke/test
```

- **Stop any running sbt server first** (`sbt --client shutdown`). A running server ignores the
  environment variables of the new command: the run then used the engineer role and the **dev** secret (`AccessDenied`)
  instead of the test one. Shut it down again afterwards.
- The truststore is the JDK `cacerts` copy plus the root and regional sub CA (§1).
- CI (`.github/workflows/smoke-test.yml`) assumes the same CI role and also runs the other regions.

## 7. Dev-data failures that are not code bugs

Verified 2026-08-25. Re-check rather than trusting these — they may have been fixed.

- **atlas-bridge dev has partial records.** Most accounts return
  `500 {"description":"Unable to build response, missing fields: subscription[...].status", "code":"commerceTeam.atlasBridge.INTERNAL_SERVER_ERROR"}`.
  Roughly 1 in 20 sampled accounts resolves. Always confirm an account against atlas-bridge first.
- **The NBA BIaaS dev simulator has no data.** `BIAAS_SERVICE_URL` defaults to an internal simulator,
  and it returns `resultCode FAILURE`, `errorCode 1228017` for **every** account tried, including
  ones atlas-bridge resolves. Any gapa-service call therefore 500s, because `GapaService` requires
  BIaaS and atlas-bridge to both succeed (`parTupled`), and `AccountAttributesApi` has no modeled
  errors — it `rethrowT`s every `ServiceError` into an empty-bodied 500. **An empty 500 from
  gapa-service in dev is the expected outcome, not evidence of a defect.** It also means quote
  enrichment cannot be exercised through gapa in dev: device IDs are read out of the BIaaS response.
- **Vertex tax is down in dev.** quote-service returns `taxDegraded: true`, `taxAmount: 0`, and
  `warnings: ["tax calculation unavailable: vertex error"]`. Priced components and MRF misc fees are
  still correct; the soft-failure path is working as designed.

## 8. Logs

Container logs go to **Datadog only** (`awsfirelens` driver, `dd_service:<service>`,
`env:dev`) — there is no CloudWatch log group for the ECS task, so `aws logs` will not find them.
An empty-bodied 500 gives you nothing locally; isolate instead by calling each downstream service
directly (§5) and comparing.

## 10. geo-service Canada strategy rollout to a stage (dev, test)

Publish a stored version, enable it, clear the task cache, verify with the version header. The publisher is
`StrategyPublisherApp` in the geo-service repo (`dev/`); `script/README.md` has the full behaviour.

- **Author email:** the publisher refuses to run without `git config user.email` and records it as the author.
  If unset on this host, set it for the command only (nothing is written to git config):
  `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.email GIT_CONFIG_VALUE_0=<your email>`.
- **Account:** `--env` only labels the run and picks the table name. `AWS_PROFILE` decides the account written,
  so set `AWS_PROFILE=<stage profile>` and run `sbt shutdown` first; a running sbt server keeps the old
  credentials. Verify with `aws sts get-caller-identity --profile <stage profile>`.
- **Commands** (from `dev/`; `P=com.siriusxm.commerce.geo.script.strategies.StrategyPublisherApp`):
  `sbt "script/runMain $P list --env <stage>"`, then `publish --env <stage>` (new version, inactive; prints the
  checksum, which equals other stages for the same files), then `enable <version> --env <stage>`.
  `publish` and `enable` write to the stage table and `enable` changes the active version, so each needs the
  developer's explicit ask for that task. Rollback is `enable <previous version>`.
- **Load into running tasks:** `enable` does not clear any cache. Call
  `DELETE /internal/v1/admin/cache/canada-strategies` with the key (204), or restart the tasks.
- **Verify:** request the operation with and without `x-sxm-geo-strategy-version: <version>` (§5). A 200 with the
  header echoed means that stored version has the strategy; a 400 `No offer strategy found` means it does not.
- **zsh:** write `${CORE}:secret:...` in ARNs. `$CORE:secret` is read as a `:s` modifier and the call fails with
  `Invalid name`.
- **Log:** append each command to that day's `yymmdd-hhmm-commands.md` in the ticket directory, with account ids, emails and hosts as variables.
