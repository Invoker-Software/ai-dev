---
name: aws-auth
description: Refresh and verify AWS credentials issued through Okta SAML federation. Use whenever an aws command fails with ExpiredToken or AccessDenied, before any sweep of an AWS account, when deciding which profile a call should target, or when a service API key in a non-dev account cannot be read. Covers the okta-aws-cli refresh flow, restoring a missing okta.yaml profile, why aws sso login does not apply, the AWS_PROFILE trap that silently redirects calls to another account, and reading API-key secrets through a CI role.
---

# AWS auth

@@AI_DEV_VALUES@@

Account and machine specific values are in `~/.config/ai-dev/values.json`, created by the ai-dev installer. Read
one by its key:

```bash
v() { jq -er ".$1 | select(. != null and . != \"\")" ~/.config/ai-dev/values.json; }
v stages.dev.profile
```

Define `v` in the same Bash command that uses it. If the file or a value is missing, or a call fails because a value
is outdated, use the fallback in this table, then tell the developer which key to update. Never write these values into a
skill or a repository.

| Placeholder | Key (`<stage>` is `dev`, `test` or `prod`) | Fallback |
|---|---|---|
| `<profile>` | `stages.<stage>.profile` | `okta-aws-cli list-profiles` |
| account id | `stages.<stage>.account_id` | the profile's block in `~/.okta/okta.yaml` |
| `<role-arn>`, `<idp-arn>` | `stages.<stage>.role_arn`, `stages.<stage>.idp_arn` | the same block |
| `<org-domain>`, `<client-id>`, `<fed-app-id>` | `org_domain`, `oidc_client_id`, `fed_app_id` | the same block |
| `<region>`, `REGION` | `region` | the service's deployment configuration |
| `CI_ROLE_ARN` | `stages.<stage>.ci_role_arn` (`test` and `prod` only) | the service's smoke-test workflow |
| `SECRET_ARN` | `stages.<stage>.secret_arn_prefix` followed by the secret name | the service's deployment configuration |

Ask the developer for any value that is not available from these sources.

## How credentials work

- Profiles are SAML-issued temporary credentials in `~/.aws/credentials`. `~/.aws/config` may not exist; the
  region then comes from `AWS_REGION`.
- These are not SSO profiles. `aws sso login` fails with
  `Missing the following required SSO configuration values: sso_start_url, sso_region`. Do not suggest it, and do
  not read "expired token" as "needs sso login".
- The refresh tool is `okta-aws-cli`, configured in `~/.okta/okta.yaml`.
- A profile appears in `~/.aws/credentials` only after its first refresh on that machine.
  `The config profile (<profile>) could not be found` can therefore mean "never refreshed here".
- Do not trust `x_security_token_expires` in `~/.aws/credentials`. STS can return `ExpiredToken` before that time.
  `aws sts get-caller-identity` is the only check.

## Verify before doing anything

```bash
aws sts get-caller-identity --profile <profile>
```

Compare the `Account` field with `stages.<stage>.account_id`. A successful call
can still be against the wrong account.

## Refresh an expired profile

The login can open a browser, so **the developer runs it, not you.** Hand them the command; do not automate the
browser step.

Back up the credentials file first. `--write-aws-credentials` can remove comments and formatting, and all profiles
share one file:

```bash
cp -p ~/.aws/credentials ~/.aws/credentials.bak-$(date +%Y%m%d-%H%M%S)
```

For the dev profile, on macOS and Linux:

```
! sde login -ad
```

This also fetches an Artifactory token (`-a`) and logs in to Docker (`-d`). For the test and prod profiles, or when
`sde` is not installed:

```
! okta-aws-cli --profile <profile>
```

The profile's `~/.okta/okta.yaml` block supplies every other argument. Refreshing one profile does not refresh the
others.

If `okta-aws-cli` fails with `Error: missing flags: --org-domain --oidc-client-id`, the profile has no block in
`~/.okta/okta.yaml`. Back the file up with `cp -p`, then restore the block from a backup or from the values above. Confirm the values with the developer. They can also be passed as flags:

```
! okta-aws-cli web --profile <profile> --org-domain <org-domain> --oidc-client-id <client-id> --aws-acct-fed-app-id <fed-app-id> --aws-iam-idp <idp-arn> --aws-iam-role <role-arn> --aws-region <region> --cache-access-token --open-browser --write-aws-credentials
```

After the developer reports back, confirm the refresh landed:

```bash
ls -l ~/.aws/credentials                                 # mtime must be newer than the login
aws sts get-caller-identity --profile <profile>          # expect the profile's account id
aws sts get-caller-identity --profile <other-profile>    # confirm the other entries survived
```

An unchanged mtime means the login wrote nothing: the flow targeted a different profile, or the browser step never
completed. Say so; do not retry silently or assume success.

## The AWS_PROFILE trap

`AWS_PROFILE` is often set in the shell. Any `aws` call without an explicit `--profile` then silently uses that
account, and the output looks like a success.

Pass `--profile <name>` on **every** call. Never rely on the ambient value.

## Read-only boundary

Access to a test or prod account is never assumed. The developer authorises it per task, and that authorisation
does not carry to the next one.

- Permitted: `describe`, `get`, `list`, `sts get-caller-identity`.
- Not permitted without an explicit ask: anything that mutates, `sts assume-role`, and any call against test or
  prod infrastructure not authorised for the task at hand.
- Environment flags do not select an account. A tool that uses the default credential chain writes to the account
  chosen by `AWS_PROFILE`, whatever its `--env` flag says. Set `AWS_PROFILE` explicitly on every such command.
- Never write a credential, token, or bearer value into any file in any repository. Never write account ids, ARNs,
  client ids, org domains, or host names into a skill.

## Reading service API-key secrets in test and prod

Service API keys can live in a different account from the services. The engineer role can read the dev secret
directly. For other stages it can be denied with `AccessDeniedException ... because no resource-based policy allows
the secretsmanager:GetSecretValue action`. If the secret's policy allows a CI role whose trust policy lists the
engineer role, assume that CI role:

```bash
CREDS=$(aws sts assume-role --role-arn "$CI_ROLE_ARN" --role-session-name <name> \
  --duration-seconds 900 --profile "$PROFILE" --region "$REGION" --query Credentials --output json)
KEY=$(AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$CREDS") \
  AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$CREDS") \
  AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$CREDS") \
  aws secretsmanager get-secret-value --secret-id "$SECRET_ARN" --region "$REGION" \
  --query SecretString --output text \
  | python3 -I -c 'import sys,json;print(json.loads(sys.stdin.read())["clientKeys"]["<service>"])')
```

Shell variables do not persist between separate Bash calls, so run the assume, the read and the request in one
command. Print only `${#KEY}`, never the value. `sts assume-role` needs the developer's explicit ask for that task.

## Diagnosing a failure, in order

1. `aws sts get-caller-identity --profile <p>`: expired, or wrong account?
2. `ls -l ~/.aws/credentials`: when was it last written?
3. `env | grep -o '^AWS_[A-Z_]*'`: is `AWS_PROFILE` or `AWS_SHARED_CREDENTIALS_FILE` redirecting the call?
4. `okta-aws-cli list-profiles`: is the profile defined?
5. Only then ask the developer to refresh, naming the exact command.
