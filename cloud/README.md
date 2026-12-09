# Client contact export infrastructure

This Terraform project creates a daily Node.js Lambda that:

1. Calls `GET /api/client-contact-list` using `API_AUTH_SECRET`.
2. Stores the JSON response in a private, encrypted S3 bucket.
3. Retains only the newest seven files and removes files older than seven days.
4. Alerts `RC_SSO_OPS_WEBHOOK` when the API cannot return a valid response.
5. Runs every day at 03:00 UTC through EventBridge.

The bucket is named `bcgov-sso-client-contacts-<UTC deployment timestamp>`. The timestamp is stored by Terraform after
the first apply so later plans do not rename the bucket.

## Apply

Deploy through the **Deploy Client Contact Export** GitHub Actions workflow. Choose the target environment and either
`plan` or `apply`. The workflow assumes `DEV_TERRAFORM_DEPLOY_ROLE_ARN` for sandbox and
`PROD_TERRAFORM_DEPLOY_ROLE_ARN` for production using GitHub OIDC. Run it from a branch permitted by each role's
OIDC trust policy, as configured in [the deployment guide](../docs/github-oidc-for-tf-deploy.md).

The remote state backends are:

| Environment | S3 bucket                        | DynamoDB lock table                            |
| ----------- | -------------------------------- | ---------------------------------------------- |
| Sandbox     | `b46814-dev-sso-requests-cloud`  | `b46814-dev-sso-requests-cloud-state-locking`  |
| Production  | `b46814-prod-sso-requests-cloud` | `b46814-prod-sso-requests-cloud-state-locking` |

For local operation, pass the two sensitive values through a secret-backed variable source:

```sh
terraform -chdir=cloud init \
  -backend-config="bucket=<state-bucket>" \
  -backend-config="key=cloud/client-contact-export.tfstate" \
  -backend-config="region=ca-central-1" \
  -backend-config="dynamodb_table=<lock-table>" \
  -backend-config="encrypt=true"
terraform -chdir=cloud plan \
  -var='api_auth_secret=...' \
  -var='rc_sso_ops_webhook=https://...'
terraform -chdir=cloud apply
```

Avoid saving these values in a committed `.tfvars` file. Sensitive variables are still stored in Terraform state.

## Lambda tests

```sh
node --test cloud/lambda/index.test.mjs
```
