# AWS Resource Dashboard

- Route: `/apps/ec2`; port: `3043`; dedicated agent: `agent-ec2`.
- Inventory uses the server-side AWS SDK v3 with complete service pagination.
- Questions and anomaly investigations use the existing `mcp-aws` / `aws_cli_execute` agent.
- Reuses the canonical app JWT, authorization, iframe context bridge, and authorized
  conversation creation plus `/api/v1/chat/invoke` flow. AWS credentials stay on the server.

## Landing page: search, waste and agent labels

The default route renders a search-first overview of every configured account and
region. `?view=classic` keeps the earlier tabbed dashboard, including All
resources.

- **Fleet scan.** A background scan reads each account and region with at most two
  scopes at a time. It reuses the cached instance inventory and adds 14 days of
  daily CloudWatch `CPUUtilization` (`GetMetricData`), EBS volumes
  (`DescribeVolumes`) and Elastic IPs (`DescribeAddresses`). It repeats on the
  inventory cache lifetime; **Rescan** starts one early. A failed scope keeps its
  last good result and shows the error. `GET /api/overview` returns the merged
  result, waste findings, label proposals and the caller's edit and power access.
- **Waste rules** (`waste.mjs`), all labeled as rules in the UI:
  idle running instance (busiest day under 5% CPU over at least 7 days; saves the
  on-demand rate × 730 h), oversized instance (8+ vCPU, average under 15%, peak
  under 30%; half the rate), instance stopped 30+ days (attached EBS still billed),
  unattached EBS volume and unassociated Elastic IP. EBS and Elastic IP prices are
  us-east-1 list estimates.
- **Labels.** Owner and Lifecycle (`DELETE`, `Recheck in 6 months`,
  `Check with owner`) are in-app labels in the `workload_labels` collection of the
  priority database, next to `workload_priorities`. They never write AWS tags.
  `Recheck in 6 months` stores a review date. Bulk saves use
  `POST /api/workload-priority` with `kind: "labels"` (up to 50 items, each with
  its own revision), so the existing `ec2.priority.write` action and
  editor check govern every label write: a signed `is_admin` claim, a subject
  in `EC2_PRIORITY_ALLOWED_SUBJECTS`, or active membership of a Grid team named
  in `EC2_EDITOR_TEAMS`. Each
  resource must appear in the latest fleet scan.
- **Agents.** Owner proposals come from owner tags and shared name prefixes;
  lifecycle proposals from waste findings; priority proposals from explicit
  priority or environment tags. Up to five instances with no priority signal are
  reviewed by the EC2 agent with the existing `ec2.priority-review.v1` schema.
  Nothing is saved until a person approves rows in the review table.
- **Stop and Start** reuse the power controls below, one instance at a time with
  the typed instance ID. The page only offers them for `EC2_POWER_PROFILES`.

Add these read permissions to the inventory role in every scanned account:
`cloudwatch:GetMetricData`, `ec2:DescribeVolumes` and `ec2:DescribeAddresses`.
Without them the page still loads and lists the missing data per account.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `EC2_APP_PORT` | `3043` | Runtime port |
| `EC2_APP_BASE_PATH` | `/apps/ec2` | Hosted mount |
| `AWS_RESOURCE_EXPLORER_PROFILE` | Unset | One account from the configured EC2 profile allowlist for All resources |
| `AWS_RESOURCE_EXPLORER_REGION` | Unset | Region with the account's existing Resource Explorer default view |
| `EC2_AGENT_ID` | `agent-ec2` | Must match the host app's agent binding |
| `EC2_AWS_ACCOUNT_LIST` | `AWS_ACCOUNT_LIST` | Canonical `profile:account_id` pairs matching AWS MCP |
| `EC2_AWS_REGIONS` | `AWS_REGION`, `AWS_DEFAULT_REGION`, then `us-east-1` | Comma-separated permitted regions |
| `EC2_CROSS_ACCOUNT_ROLE_NAME` | `CROSS_ACCOUNT_ROLE_NAME`, then `read-only` | Role assumed in each configured account |
| `EC2_OWNER_TAG_KEYS` | `Owner,ResourceOwner,User,Username,CreatedBy,Email` | Tag keys used for owner/user filtering and display; up to 16 keys |
| `EC2_AWS_PARTITION` | `aws` | AWS ARN partition |
| `EC2_CACHE_TTL_SECONDS` | `28800` | Fresh snapshot lifetime and background refresh interval; 60–86400 seconds |
| `EC2_BACKGROUND_REFRESH_ENABLED` | `true` | Warm all configured scopes at startup and refresh on schedule; disable only for isolated previews |
| `AWS_ROLE_ARN`, `AWS_WEB_IDENTITY_TOKEN_FILE` | AWS provider chain | Configure both for IRSA |
| `AGENTIC_APP_TOKEN_SECRET` | Required by shared verifier | Host-issued app JWT verification |
| `EC2_PRIORITY_MONGODB_URI` | Unset | Secret connection URI for shared workload priority labels |
| `EC2_PRIORITY_MONGODB_DATABASE` | `ec2_dashboard` | Database for the `workload_priorities` collection |
| `EC2_PRIORITY_ALLOWED_SUBJECTS` | Unset | Comma-separated, signed app JWT subjects allowed to edit priority and labels. Callers with a signed `is_admin` claim may edit without being listed |
| `EC2_EDITOR_TEAMS` | Unset | Comma-separated Grid team slugs. Active members may edit labels and, where enabled, use power controls. Membership is read from Grid's `team_membership_sources` (by subject or email) and the team's `members` list, cached for 60 seconds. Requires `EC2_PRIORITY_MONGODB_URI`; the host must still sign the write or power scope |
| `EC2_GRID_MONGODB_DATABASE` | `caipe` | Grid database that holds `teams` and `team_membership_sources`, on the same connection as `EC2_PRIORITY_MONGODB_URI` |

- The landing page automatically loads all configured accounts and regions. Account
  and region filters immediately apply cached views within these allowlists. Each configured account is reached through its read-only
  role using server credentials. Profile names are labels, never local AWS profile selectors.
- Without an account list, the server uses its default AWS credential provider chain
  and verifies the resulting identity through STS. Local development can use `AWS_PROFILE`.
- Production should use IRSA: an exact service-account trust, projected STS audience
  token, and a base role permitted to assume only the configured read-only roles.
  Both IRSA variables must be present; partial IRSA configuration fails at startup.
- The signed app JWT requires `ec2:read` for inventory and `ec2:agent:invoke` for
  investigations. All authorized app readers see the deployment-configured AWS scope.
  The cache is shared under this workload identity; it does not accept user credentials
  or arbitrary browser-supplied role ARNs. IAM remains the AWS access boundary.
- Deploy the runtime, import `deploy/caipe/agentic-app.json`, and configure the agent
  using `agent.yaml`. Reuse the organization-owned AWS MCP endpoint for investigations.
- Deployment-specific identities and branding belong in deployment configuration.

## All resources

- Configure both Resource Explorer settings to enable All resources. The app queries
  the existing default view through the configured account's read-only role. The
  role needs Resource Explorer search access and permission to read the view.
  The app restricts both the query and returned resources to that account.
- Browse indexed resources across services with server-side paging. Filter by service,
  region, or AWS Priority tag. Text search uses Resource Explorer search and labels
  truncated results. The displayed timestamp is when AWS last indexed the resource.
- Expand a row for its ARN. EC2 instances within the app's configured Regions link
  to the existing detail view. The AWS Priority column reflects indexed tag values.
  Rows whose tags were not reported display Unavailable. Inventory is read-only.
- When Grid configures the `aws-resources` public app alias, `/apps/aws-resources`
  opens All resources and keeps its filters in the URL. Existing `/apps/ec2` links
  still open EC2 and preserve the account, region, instance, and filter parameters.
  The authenticated runtime and authorization ID remain `ec2`.

## Search and links

- Search names, instance IDs, profile/account/region, size, OS, and every tag key/value.
  Case, spaces, hyphens, and underscores match consistently. Filtering loaded records
  does not call AWS. Choose All fields, Name or instance ID, or Tags. Tag expressions
  such as `Owner=example-team` match the complete normalized key and a partial value;
  `Owner=` finds instances with that key. “Search all accounts & regions” searches
  every configured scope. Search mode is preserved with `searchIn=name` or `searchIn=tags`.
- `?profile=primary&region=us-east-1&search=simulation` loads that search automatically.
- `?profile=primary&region=us-east-1&instanceId=i-0123456789abcdef0` directly describes
  the instance and opens its details without loading earlier service pages.
- Search or instance links without a scope use all configured accounts/regions.
  Invalid IDs or unconfigured scopes show an error. Recipients need their own app access.
- Instance labels prefer the AWS `Name` tag, then `ApplicationName`; absent names
  display as “Unnamed instance”. Names lead the inventory, GPU list, details, and
  review/investigation headings. IDs remain secondary for disambiguation. Named
  investigation links use the verified account/region/ID to open the correct instance;
  shared links keep stable IDs because names can repeat or change.
- The address bar follows tabs, search, filters, sort order, page/row count, and selected
  instance. Search edits are grouped into one history entry per editing session.
  Browser Back/Forward restores the previous view; details provide “Back to results”.
  A direct instance link returns to its scoped inventory when no earlier results exist.
- Embedded query navigation uses the canonical `caipe.agenticApp` bridge with the host's
  `queryNavigation` capability. The host owns history and keeps the iframe mounted;
  runtime URLs stay inside the iframe. Older hosts retain local iframe navigation and
  “Copy link”; address-bar synchronization requires a host with this capability.
- “Copy link” shares the same public view URL. Stop approvals and actions are never
  encoded in URLs or restored by navigation.

## Filters and sorting

- Combine hardware/state, exact instance type, AWS size suffix, owner/user, tag presence,
  independent tag key/value expressions, and minimum/maximum modeled monthly USD cost.
- Owner/user values come from configurable tags, not verified AWS creator identities.
  Key aliases ignore case/separators; owner values preserve punctuation and ignore case.
  “No owner tag” requires a complete tag list. Ownership is shown in inventory/details.
- Cost ranges exclude unknown estimates. Invalid or inverted ranges show no results
  and an error. Type/size/owner choices come from the full cached population, remain
  selected during partial loads, and do not silently broaden unavailable URL selections.
- Sort by type, vCPU/RAM size (largest/smallest), memory, estimated cost (high/low),
  owner/user, tag count (fewest/most), tag keys/values, name, or launch date. Unknown
  hardware/cost/owner values sort after known values. Filters apply across all tabs.
- Copy link preserves `type`, `size`, `owner`, `tags`, `tagStatus`, `minCost`, `maxCost`,
  `sort`, and anomaly `signal`/`highCost` settings. “Clear filters” keeps the account/region
  scope and anomaly thresholds while clearing inventory filters and the signal category.

## Views

- **Search** is the first/default tab: one search box for names, instance IDs, owners,
  and tags across all configured accounts and regions. Cached inventory loads in the
  background; no instance is selected automatically. Search shows up to 12 named
  results, with a link to view all matches in inventory. Selecting a result opens its
  details. Search ignores inventory filters; returning to Search restores the fleet
  scope. Share a search with `tab=search&search=example`.
- Clicking a tab, or navigating with arrow keys, reloads its account/region snapshot
  from the shared cache and shows loading status. It does not force a fresh AWS scan
  or automatically start an agent investigation. The URL reflects the active tab.
  The selected panel scrolls into view after loading, with the tab bar kept visible.
  Instance-ID searches stay in the requested view when its cached data reloads.
- **Instances** is the second tab and uses all configured account/region
  snapshots. Account/region changes apply immediately; search/filter the cached fleet
  and inspect its instances without a manual initial load.
- **GPU instances** is the third tab, using the same cached inventory, search, state,
  sort, pagination, details, and account/region scope. Only verified GPU hosts appear;
  unknown GPU metadata is excluded with a visible count. The general hardware filter
  is preserved when returning to other tabs. Share the GPU view with `tab=gpu`.
- **Analytics** is the fourth tab (`tab=analytics`; existing `tab=overview` links
  remain supported). Instance-type, CPU-platform, and GPU-presence pie
  charts share the selected account/region scope and visible search/state/hardware filters.
- CPU groups distinguish x86, verified Graviton, other Arm, unverified Arm, and
  other/unknown architecture. Arm alone does not prove Graviton (for example, Arm Mac).
- GPU presence is a separate dimension: GPU instances can use x86 or Graviton CPUs.
  Unknown GPU metadata remains a separate pie slice. No GPU is established only by
  a successful DescribeInstanceTypes result without GPU metadata. Any reported GPU
  entry or positive GPU memory counts as GPU enabled, including fractional/vGPU devices.
- Hardware filters let the instance list show x86, Graviton, other Arm, GPU-enabled,
  no-GPU, or unknown-hardware records. Shared links preserve the active tab and filters.
- Type pies show the six largest types plus Other types; all records remain in the table.

- **Cost overview** is the fifth tab, showing state-aware reference cost estimates,
  pricing coverage, account/type breakdowns, and the highest-cost named instances.

## Workload priority

- Use **Instances → Priority → Suggested non-essential** to find candidates in
  the loaded inventory. The hint requires a consistent non-production environment
  tag and a complete tag list. Explicit priority tags with other values suppress the
  hint. Cost, stop state, and missing tags do not create a candidate.
- Open an instance and select **Review with EC2 Agent** for a read-only recommendation,
  AWS observations, and an owner or dependency check. The agent verifies the account,
  region, and instance. It returns insufficient evidence if it cannot establish priority.
- Authorized editors can save **Critical**, **Essential**, or **Non-essential**.
  Select **Unclassified** to clear the shared label. The inventory uses the confirmed
  label for priority filtering as soon as it is saved.
- Labels are dashboard metadata keyed by AWS partition, account, region, and instance.
  They persist across restarts and are shared by readers with access to that inventory.
  Saving verifies the target in AWS, and concurrent edits require a reload. Both
  reviewing and saving leave AWS tags and instance state untouched.
- Set `EC2_PRIORITY_MONGODB_URI` from a runtime secret with access restricted to the
  labels database. Set `EC2_PRIORITY_ALLOWED_SUBJECTS` to the signed JWT subjects of
  the editors; hosts that sign `is_admin` also let admins edit. Declare `ec2:priority:write` in the hosted app manifest and allow
  `ec2.priority.write` on `POST /api/workload-priority` with both `ec2:read` and
  `ec2:priority:write`. The runtime checks the editor list on every save.

## Anomalies

- The sixth tab shows configurable snapshot review signals: high monthly on-demand
  reference cost, stopped instances with older launch dates, and missing required tags.
- Untagged instances have an explicit signal even when no required tag keys are set.
  The complete tag list must be empty; truncated/unknown tags do not prove absence.
  Nonempty lists missing required keys are a separate category. Select High estimated
  cost, Without tags, Missing required tags, Older stopped, or All signals; the agent
  investigates the visible category. Cost remains a configurable reference threshold.
- Signals use the same loaded account/region population and filters as the other views.
  Incomplete pricing, dates, tags, and AWS pages remain visible coverage gaps. Missing
  tags are flagged only from a complete reported tag list; tag key matching is exact.
- An explicit investigation sends at most five highest-ranked instances through the
  dedicated AWS agent, with at most two account/region requests in flight. The agent
  verifies STS and current EC2 inventory, then reads CloudWatch CPU Average/Maximum
  for the last seven completed UTC days. Request phases, elapsed time, and cancel remain visible.
- Results separate observations, unconfirmed hypotheses, and next checks. CPU sample
  coverage and agent-cited commands are inspectable. Fewer than five reported days
  are insufficient for a utilization conclusion; missing metrics are never zero.
- These are review signals, not statistical billing anomalies. Launch age is not time
  spent stopped. Low CPU alone does not prove idleness or that stopping is safe.
  Actual billing spikes and savings require separate billing and workload evidence.
- Changing inventory, filters, or thresholds clears the previous investigation.

## Data and cost definitions

- Inventory grain: verified AWS account + region + instance ID.
- The SDK follows every DescribeInstances token, deduplicating instance IDs and
  verifying reservation ownership against STS. Two scope reads run concurrently.
  A bounded batch stops at 200 pages or 10,000 rows; remaining tokens and failures
  stay visible with a continuation action. Local table pagination never limits inventory.
- Counts, size/OS charts, filters, and cost totals use the same loaded population.
  Unavailable scopes, pending pages, and price coverage are visible. No full-fleet
  count or empty-account conclusion is inferred from incomplete data.
- Size comes from EC2 instance type. vCPU/RAM, CPU manufacturer, and GPU presence
  come from DescribeInstanceTypes.
- Platform is EC2 PlatformDetails. Exact OS name/version requires SSM evidence;
  missing SSM access never creates an inferred Linux distribution.
- DescribeInstances returns the complete tag list, including tags beyond the table
  preview. Tags/names are escaped as text and never interpreted as agent instructions.
- Hourly rates require a unique AWS Price List match for region, type, OS, shared
  tenancy, and hourly unit. Up to 100 distinct type/OS combinations are enriched per
  batch. Missing, denied, truncated, or ambiguous prices remain unknown.
- Estimated monthly on-demand equivalent = hourly USD rate × 730 hours for each
  running instance. Missing running-instance prices are excluded with visible coverage.
  Stopped/terminated instances have zero modeled compute runtime; their storage and
  other charges continue to be excluded. Other transitional states remain unknown.
- The Cost overview tab includes known compute subtotals per hour, 24-hour day, and 730-hour
  modeled month, priced-running coverage, account/type cost breakdowns, and the ten
  highest modeled running-instance costs with named links. Unknown rates are excluded
  and counted; partially priced groups are never presented as complete spend.
- Instance details show the reference hourly rate and state-aware daily/monthly compute
  estimates. Stopped/terminated compute is modeled as zero; storage remains excluded.
- These are reference prices, **not actual billed costs**. Spot, RI/Savings Plans,
  EBS, networking, tax, and additional license charges are not modeled. Ask AWS can
  investigate billing separately when billing data and permissions are available.
- Server snapshots are refreshed every eight hours by default, including complete tags and
  metadata. Cache keys include scope, continuation token, and direct instance ID.
  Concurrent identical reads share one job; canceling a browser does not cancel it
  for other readers. Snapshot storage is bounded to 64 MiB with oldest-use eviction;
  metadata has a separate 2,048-entry bound. A startup job warms every configured
  account/region scope with at most two concurrent reads and follows continuation
  batches automatically. Process restarts clear the in-memory cache and start a new warm-up.
- Background refreshes do not overlap. Failed cycles retry after five minutes (or the
  configured interval if shorter). Existing snapshots remain readable during refresh
  until a maximum source age of three refresh intervals (24 hours by default), explicitly marked
  stale. Failures preserve prior snapshots; unavailable/partial scopes remain visible.
  `/api/cache-status` exposes progress and scheduling behind normal app read authorization.
- Direct instance lookups reuse a matching cached fleet snapshot when available,
  including verified absence from complete cached coverage. Forced refresh bypasses it.
- Upgrade deployments that explicitly set the old four-hour value to
  `EC2_CACHE_TTL_SECONDS=28800` to use the requested eight-hour schedule.
- Cache age uses the oldest source lookup. “Refresh live data” bypasses both snapshot
  and metadata caches. Snapshot times, cache hits, expiry, and partial coverage are visible.
  Shared links contain scope/filters, never inventory or credentials.
- The runtime does not synthesize production fixture rows or fall back to mock data.

## Source references

- [EC2 DescribeInstances](https://docs.aws.amazon.com/cli/latest/reference/ec2/describe-instances.html)
- [CloudWatch GetMetricStatistics](https://docs.aws.amazon.com/AmazonCloudWatch/latest/APIReference/API_GetMetricStatistics.html)
- [AWS Price List API](https://docs.aws.amazon.com/cli/latest/reference/pricing/)
- [SSM instance OS information](https://docs.aws.amazon.com/systems-manager/latest/userguide/example_ssm_DescribeInstanceInformation_section.html)

## Operational behavior

- Loading shows a spinner, elapsed time, completed scopes, and cache status. AWS SDK
  inventory reads do not invoke an agent. Metadata failures preserve verified instance
  records and show warnings instead of inventing hardware, OS, or rates.
- Investigations show actual request phases; the invoke endpoint does not stream
  tool-level progress. Cancel stops waiting in the browser; server work may continue.
- Investigation prompts include the complete response schema and structured-response
  metadata for deployed runtimes that return final JSON. Client validation rejects
  mismatched scope, identity, evidence, metric windows, and malformed findings.
- Agent-reported evidence is not a signed attestation. The dedicated agent and MCP
  policies must be installed. Missing agent/MCP access produces an unavailable state.


## Grid administrator power controls

| Variable | Default | Purpose |
| --- | --- | --- |
| `EC2_POWER_ENABLED` | `false` | Enable confirmed Stop and Resume |
| `EC2_POWER_PROFILES` | Empty | Explicit subset of configured profiles with known AWS account IDs |
| `EC2_POWER_ROLE_NAME` | Empty | Dedicated target-account role, separate from inventory and reboot roles |
| `EC2_PRIORITY_AWS_TAG_ENABLED` | `false` | Also let administrators explicitly set the AWS `Priority` tag |
| `EC2_POWER_ALLOWED_SUBJECTS` | Empty | Signed JWT subjects allowed to use power controls without the admin claim. Members of `EC2_EDITOR_TEAMS` are also allowed |

- The deployed CAIPE proxy must sign `is_admin: true` from the authenticated
  platform role. Add `ec2:power` to the hosted app manifest and enable the
  exact `POST /api/power-request` action with both `ec2:read` and `ec2:power`.
  The runtime checks the signed admin claim, or a subject listed in
  `EC2_POWER_ALLOWED_SUBJECTS`, and both scopes on every request.
- Stop and Resume apply to one EBS-backed instance. Stop uses a normal AWS
  shutdown, and Resume starts a stopped instance. Both check live identity and
  eligible state before preparation and again before a single SDK submission.
- The confirmation binds the acting admin, operation, and instance. Type the
  instance ID within two minutes. A request can be consumed once and is never
  retried automatically. Use **Check live status** to verify the AWS result.
- Scope the base identity's `sts:AssumeRole` to the dedicated role in the
  configured accounts. Scope the role to `DescribeInstances`, `StartInstances`,
  and `StopInstances` on approved resources and regions, plus the STS identity
  check. A separate session policy narrows the write to the confirmed instance
  and exact operation. Keep the inventory role read-only.
- For optional AWS tagging, separately allow `ec2:CreateTags` with tag-key
  condition `aws:TagKeys = ["Priority"]` and values `Critical`, `Essential`,
  and `Non-essential`. Tag application has its own confirmation and rechecks
  the previous live value before writing. The in-app label and the AWS tag
  remain separately editable. The displayed priority prefers the in-app label.
- All AI investigations are read-only. To roll back power controls, disable the
  exact host action and `EC2_POWER_ENABLED`. Restore the previous pinned runtime
  image if needed. Verify preview with an approved disposable test instance before
  promoting the same image digest to production.

## Optional owner-scoped reboot

Reboot is disabled by default. It uses a dedicated server-side SDK operation;
no agent or generic AWS command can choose the caller, role, tags or operation.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EC2_REBOOT_ENABLED` | `false` | Enable the owner-scoped reboot action |
| `EC2_REBOOT_PROFILES` | Empty | Explicit subset of configured account profiles |
| `EC2_REBOOT_ROLE_NAME` | Empty | Dedicated target-account role; must differ from the inventory role |
| `EC2_REBOOT_OWNER_EMAIL_TAG_KEYS` | `OwnerEmail` | Comma-separated exact tag keys containing the canonical lowercase sign-in email |
| `EC2_REBOOT_OWNER_USER_ID_TAG_KEYS` | Empty | Comma-separated exact tag keys containing the trusted user ID |
| `EC2_REBOOT_USER_ID_CLAIM` | Empty | Explicit top-level user-ID claim in the host-signed app JWT |
| `EC2_REBOOT_USER_ID_EMAIL_DOMAIN` | Empty | Explicit domain whose canonical email local part is the trusted user ID; alternative to the claim |

### Ownership rules

- The trusted host must mint the app JWT email from its authenticated identity.
  Request bodies, forwarded identity headers, display names, instance names, and
  the UUID subject are never user-ID/email ownership evidence.
- Use the email-key list for tags such as `OwnerEmail` or `Email`, and the user-ID
  list for tags such as `username` or `UserId`. Configure only provisioning-owned
  tags that identify an individual. Team/project labels are not auto-discovered.
- Tag names are deployment configuration; the app has no organization-specific
  aliases. For a custom tag that contains either email or user ID, put its exact
  key in both lists and configure a trusted user-ID mapping. Keep your actual tag
  names and identity mappings in environment-owned deployment configuration.
- A user-ID claim must be present in the **verified app JWT**, not just the login
  token or a forwarded header. Current hosts that mint only email can use the
  domain mapping only if their IdP guarantees `user-id@configured-domain` is the
  canonical email. This mapping is disabled by default and checks the entire
  domain exactly, excluding other domains and subdomains. Configure exactly one
  mapping; a missing/invalid selected claim never falls back to email inference.
- Values match exactly. No substring, whitespace trimming, comma-separated lists,
  group mailboxes or name-prefix matches are accepted. Canonical email is lowercase;
  user IDs must be lowercase letters/digits plus dot, underscore or hyphen.
- At least one configured ownership tag must match. Every other configured tag
  present on the instance must agree with that caller. Conflicts, duplicates and
  unavailable user-ID mappings fail closed. Unconfigured tags grant no rights.
  There is no admin or group-ownership bypass.
- Up to eight unique keys are allowed; a key may accept both email and user ID.
  Oversized STS session policies fail before role assumption; shorten the key list.

For example, a deployment with canonical emails in the reserved example domain
can explicitly configure mixed email/user-ID labels as follows. Replace the
email domain with your IdP's guaranteed canonical domain in deployment config:

```yaml
EC2_REBOOT_ENABLED: "true"
EC2_REBOOT_PROFILES: "primary"
EC2_REBOOT_ROLE_NAME: "example-ec2-owned-reboot"
EC2_REBOOT_OWNER_EMAIL_TAG_KEYS: "OwnerIdentity,OwnerEmail"
EC2_REBOOT_OWNER_USER_ID_TAG_KEYS: "OwnerIdentity,username"
EC2_REBOOT_USER_ID_EMAIL_DOMAIN: "example.com"
```

Alternatively set `EC2_REBOOT_USER_ID_CLAIM=preferred_username`, leave the domain
mapping unset, and configure the trusted host to mint that verified claim.

### Execution and audit

- The button appears only on running instances that match the caller's configured
  ownership rules. Both prepare and confirm check STS identity and live EC2 tags.
- Confirmation names the account, region, instance and type, requires its exact ID,
  expires after two minutes, and is bound to the signed subject, email and user ID.
  Concurrent confirmations consume the same approval once. Approvals are in memory;
  a restart clears them. Multiple replicas require session affinity for preparation
  and confirmation; a request reaching a different replica is denied safely.
- Reboot uses fresh caller-tagged credentials, isolated from the shared inventory
  credential/cache. A per-operation STS policy restricts reboot to the exact ARN,
  denies missing ownership, and checks every configured ownership tag at dispatch.
  This also rejects conflicts introduced after the live lookup. The target role
  must independently enforce resource-tag versus principal-tag ownership.
- SDK retries are disabled. A lost response remains unverified and consumes the
  approval. The browser never resubmits automatically. AWS acceptance does not
  prove that the OS rebooted or the application recovered; check before retrying.
- The affected inventory cache is invalidated after confirmation. Audit records
  include the app request ID, caller subject/email/user ID, account, region,
  instance, outcome and AWS request ID when available. Collect runtime logs through
  the normal deployment logging pipeline. CloudTrail records the tagged role session.
- The existing stop feature and generic AWS MCP permissions are independent.

### Deployment

1. Give the EC2 dashboard its **own workload role** with an exact IRSA service-account
   trust. Keep its existing inventory assumptions read-only. Do not reuse a broad
   role shared by MCP servers or other apps for the new reboot trust.
2. In each enabled target account, create a dedicated reboot role using the
   [trust example](deploy/iam/reboot-role-trust.json) and
   [permission example](deploy/iam/reboot-role-policy.json). Replace the example
   accounts, role and region; do not attach broader policies. The example permits
   `OwnerEmail` against the `OwnerEmail` principal tag, or `username` against
   `OwnerUserId`. Replace the example resource-tag keys with the exact configured
   keys used by your deployment.
   Add a statement per configured key/value type; mixed keys need both types.
3. Add the [source permission](deploy/iam/reboot-source-policy.json) to the dedicated
   dashboard workload role. Both sides must permit `sts:TagSession`. The app sends
   `OwnerEmail` and, only when verified, `OwnerUserId`; both tag keys are allowlisted.
4. Protect ownership tags through provisioning/IAM controls. Reboot users must not
   be able to claim another instance by editing a configured tag. Do not grant tag
   writes or stop/start/terminate rights to either new policy.
5. Configure the runtime using the explicit ownership-key lists and identity
   mapping described above. The same keys must be recognized by both runtime and IAM.
6. Publish the updated image and app manifest. In the host's existing app policy
   adapter, allow exact `ec2.reboot` / `POST /api/reboot-request` for intended users,
   requiring signed `ec2:reboot` scope. Its shipped default is deny. Preserve the
   declared inventory, investigation and stop routes.
7. Check positive/negative ownership and IAM behavior in a test deployment. A real
   reboot requires a specifically authorized target; automated tests mock AWS.
   Verify two users cannot confirm each other's requests, and conflicting/untagged
   instances are denied. Disable with `EC2_REBOOT_ENABLED=false` and a denied route.

References: [EC2 reboot authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html),
[STS session tags and trust](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_session-tags.html),
[RebootInstances acceptance semantics](https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_RebootInstances.html).

## Terraform / GitOps source links

Configure repository URLs and source tag names with `INFRA_SOURCE_CONFIG` or
`INFRA_SOURCE_CONFIG_FILE`. See the [shared source-correlation guide](../../_lib/infrastructure-sources.md)
for configuration, tagging examples, cache behavior, permissions, and coverage limits.
Associations are tag-provided; they are not Terraform state verification.
