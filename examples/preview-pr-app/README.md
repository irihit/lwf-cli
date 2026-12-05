# Preview & Dynamic Tenant Deployment with CloudFront Subdomain Routing

This example demonstrates deploying on-demand preview or tenant environments to AWS Lambda Web Functions and automatically routing traffic via subdomains like `https://42.preview.example.com` or `https://feat-login.preview.example.com`.

## How it works

1. You have a wildcard CloudFront distribution (e.g. `*.preview.example.com`).
2. When deploying a feature branch or PR preview, run:
   ```bash
   npx lwf apply --subdomain 42
   # or with string subdomain / short flag:
   npx lwf apply -s feat-login
   ```
3. `lwf`:
   - Deploys the Lambda Web Function named `my-web-app-42`.
   - Protects the Function URL with `AWS_IAM` and grants `lambda:InvokeFunctionUrl` scoped to your CloudFront Distribution ARN.
   - Provisions a CloudFront KeyValueStore (KVS) and static CloudFront Functions 2.0 router (`cf.updateRequestOrigin()`) once—**never mutating `DistributionConfig.Origins`**.
   - Writes `42 -> { domain, oac, timeout }` into KVS so traffic to `42.preview.example.com` routes instantly to this environment alongside any number of concurrent PR previews.
4. When deleting the preview environment:
   ```bash
   npx lwf destroy --subdomain 42 --yes
   ```
   This deletes the Lambda function and removes key `42` from KVS without modifying your CloudFront distribution.

---

## Using with Terraform-Managed CloudFront

Because `lwf` never modifies `Origins`, it coexists cleanly with Terraform:

### Option A: Auto-managed mode (default, minimal Terraform config)
Let `lwf` automatically create the KVS and router function, and add one `ignore_changes` line to your `aws_cloudfront_distribution`:

```hcl
resource "aws_cloudfront_distribution" "preview" {
  # ... your standard CloudFront configuration ...

  lifecycle {
    ignore_changes = [default_cache_behavior[0].function_association]
  }
}
```

### Option B: Strict IaC mode (zero `ignore_changes`)
Provision the `aws_cloudfront_key_value_store` and `aws_cloudfront_function` in Terraform, and pass `KeyValueStoreArn` in `lwf.config.ts`. In this mode, `lwf` only updates KVS keys (`PutKey` / `DeleteKey`) and never touches the distribution or function.

Each KVS entry written by `lwf` uses:
- **Key**: `<subdomain>` (e.g. `42`, `feat-login`)
- **Value** (JSON): `{"domain":"<function-url-host>","oac":true|false,"timeout":<1..60>}`

---

## Testing locally with dry-run

```bash
lwf plan --subdomain 42
lwf apply --subdomain 42 --dry-run
```

---

## GitHub Actions Workflow Example

```yaml
name: Preview Deployment

on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  preview:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: read
      pull-requests: write

    steps:
      - uses: actions/checkout@v4

      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: arn:aws:iam::123456789012:role/github-actions-deploy-role
          aws-region: ap-northeast-1

      - uses: actions/setup-node@v4
        with:
          node-version: 24

      - name: Deploy Preview
        if: github.event.action != 'closed'
        run: |
          npm install
          npx lwf apply --subdomain ${{ github.event.pull_request.number }}

      - name: Destroy Preview
        if: github.event.action == 'closed'
        run: |
          npx lwf destroy --subdomain ${{ github.event.pull_request.number }} --yes
```
