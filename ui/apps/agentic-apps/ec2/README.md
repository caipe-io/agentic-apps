# AWS Resource Dashboard

- Route: `/apps/ec2`; port: `3043`; dedicated agent: `agent-ec2`.
- Inventory uses the server-side AWS SDK v3 with complete service pagination.
- Ask AWS uses `mcp-ec2-dashboard` for dashboard data and `mcp-aws` for live AWS verification.
- Reuses the canonical app JWT, authorization, iframe context bridge, and authorized
  conversation creation plus `/api/v1/chat/invoke` flow. AWS credentials stay on the server.

## Appearance

The dashboard follows the host theme and shadow preference. An explicit palette
from the iframe bridge takes precedence. When the host sends only a mode,
the dashboard reads the same-origin host's theme colors after initialization
and follows palette changes without resetting the current view. Standalone
sessions use the browser's light or dark preference.

## Workspace

The dashboard opens on **My Resources**. It matches the signed-in email to the
resolved owner email, including configured tag aliases. A missing viewer email
never expands the view to the whole fleet. Use **All Resources** for instances,
volumes and unassociated Elastic IPs. These filters do not change permissions.

- Collapse the sidebar with the panel icon. The shutdown board defaults to
  the icon rail. A manual preference applies to both layouts in this browser.
  On small screens, use the menu button to open navigation.
- On the **Shutdown board**, drag a card by its body or use the dotted grip on
  touch screens. The highlighted column opens the same review as the card button.
  **Tagged → Notified** opens a Webex preview. **Notified → Ready to stop** lets
  owners and authorized editors review a reply. **Ready to stop → Stopped**
  opens the stop confirmation for users with power access. Dropping a card
  never sends a notice, saves a reply or stops an instance on its own.
  Use **Details** to edit labels, assign a team or exclude the instance.
- Click a team, owner email, priority or lifecycle to filter by that exact value. Click
  again or remove its chip to undo. Filters combine with search and state.
  **Clear filters** preserves exclusions. Shared URLs include active filters,
  including the full email address when filtering by email.
- Use the pencil beside a value to edit it. The copy icon beside an instance ID
  works in a row, on a board card and in the details and confirmation dialogs.
  Copying leaves the power confirmation field empty.
- EKS worker instances remain in **All Resources** without an individual owner.
  A nonempty `aws:eks:cluster-name`, `eks:cluster-name`, `eks:eks-cluster-name`
  or `eks:nodegroup-name` tag identifies a node. The dashboard ignores saved
  owners and mail aliases for these instances, skips owner Webex notices and
  excludes them from **My Resources** and **Missing email**. AWS tags stay intact.
- Choose **Exclude** on a row or board card, or check multiple rows and choose
  **Exclude selected**. Each exclusion follows the resource ID, account and
  region, even if another resource has the same name. Choose **Undo** or open
  **Excluded resources** to restore one or all of these resources.
- In **All Resources**, check **Exclude EKS nodes** next to **Filters** or choose
  **Exclude all EKS nodes** on a node. This hides tag-identified nodes across
  accounts, including new nodes on later scans. Uncheck it to show them again.
- For name patterns, open **Filters → Exclude instance names**, enter comma-separated
  patterns like `*-bastion, example-?`, review the match count and choose
  **Apply exclusions**. Matches use the full EC2 Name tag, ignoring case.
  `*` matches any text and `?` one character. Remove a chip to undo a pattern.
- Exclusions apply to workspace tables, boards and their Webex batches for your
  account in this browser. **Reset filters** clears all three kinds of exclusions.
  Other users, the separate shutdown plan and AWS resources are unaffected.
- Use **Critical Resources**, **Non-essential**, **Unclassified** or **Missing email**
  to review the inventory by priority or ownership. **Table** and **Board** share
  the same filters, selection and inline editors. Select a name for details.
- Choose **Running** or **Stopped** beside search to show only EC2 instances in that
  state. **All** also includes instances in transition and, in the table, matching
  volumes and IPs. Counts reflect the other filters. Share a filtered view with
  `?view=workspace&scope=missing&state=running`.
- **Filters → Launch Wizard** matches the `LaunchWizardResourceGroupID` tag,
  a `launch-wizard-N` security group on the instance or a network interface,
  or either signal. Click a row badge to filter and open the instance for the
  actual values. Security groups can be reused. Neither signal proves ownership.
  Share the view with `?view=workspace&scope=all&launchWizard=any` or use
  `tag` or `security-group`. No additional AWS calls are required.
- In the table, open **Filters → Priority** or click the filter icon in the
  **Priority** column. Counts reflect the other filters, including instance state.
  **Unclassified** shows instances without a priority. **Volumes & IPs** shows
  resources where priority does not apply.
- Click the **Priority** column heading or choose **Sort → Priority** for Critical,
  Essential, then Non-essential. Click again to reverse the order. Unclassified
  instances, volumes and IPs stay last. The shutdown board only shows Non-essential
  instances, so priority sorting is available in the table.
- In the table and shutdown board, choose **Filters → Lifecycle** to show
  **DELETE**, **Check with owner**, **Recheck in 6 months** or **No lifecycle**.
  Counts reflect the current scope, state, priority and other filters.
  Click the **Lifecycle** heading or choose **Sort → Lifecycle** to order labels
  alphabetically. Unlabeled resources stay last in either direction.
- Both layouts support sorting by **Running / Stopped**, **Team**, **Email**, **Name** or **Last active**.
  Choose the same field again to reverse the order. **Clear sort** restores the
  inventory order. Sorting keeps your selection and orders cards within each column.
  **Last active** shows when the inventory last saw an instance running or when it
  stopped. It does not track logins or CPU use. Missing values always sort last.
  For example, `?view=workspace&scope=missing&sort=last-active&dir=desc` shows
  the most recent observations first.
- Choose **Assign team** or **Edit team** on a row or board card. Search by team
  name or configured mailbox. Suggestions come from inventory tags and mailbox
  shortcuts. Matching owners, configured shortcuts and teams in the same account
  appear first. Use the arrow keys and Enter to choose a suggestion.
- **Use team** fills the name. **Use both** also fills a configured shared mailbox.
  **Save assignment** writes the `Team` tag and any entered `OwnerEmail` together.
  A blank email keeps the current address. Saving sends no notices.
- In **Owner email**, start typing to find an address from the current inventory
  or configured mailboxes, or type a new address. **Assign team** also offers up
  to three suggestions for the selected team. Choosing one fills the field.
  You can edit it before saving. Unsaved drafts stay out of suggestions.
- To create a team, type a new name and choose **Create and assign**. The first
  saved tag makes it available in **Teams**, filters and future suggestions.
  This creates no Grid group or permissions. Reusable shared mailbox shortcuts
  are managed under **Settings → Team management**. An administrator or authorized editor can add,
  edit or remove a default and turn off inventory email suggestions. This does
  not update resource tags, change access or send notices. Removing a default
  leaves any address found in inventory eligible for autocomplete.
- Open a resource, choose **Reset email** or (where enabled) **Remove Team tag**,
  then **Save labels**. Removing the email override restores normal owner and
  alias lookup. The two controls are independent.
- Changing a picker saves immediately. Press Enter or **Save email** for email edits.
  **Select all** includes all filtered matches, including rows beyond **Show more**.
  Changing a filter clears selection. Bulk priority changes skip read-only accounts
  and non-instances. Bulk Non-essential also skips Critical and Keep online instances.
- Choose **Notify via Webex** to review all matches or **Notify selected** for a subset.
  Editors without a configured bot can use **Preview Webex** without sending.
  No classification or notification action stops instances.

## Overview search, waste and agent labels

**Fleet overview** summarizes costs, coverage and savings across the fleet.
Select a state or priority to open **All Resources** with that filter. Your
workspace exclusions still apply, so you may see fewer rows than the fleet total.
Use **Advanced search** for fleet queries and bulk edits. The results table
appears when you enter a query. See [Tabs](#tabs) for other views.

- **Savings opportunities** lists the four largest estimated monthly savings first.
  Expand a row for evidence, confidence and available actions. **Show more**
  reveals additional findings. **Label all with agents** reviews all resources
  in the current search, including resources without findings.
- **Fleet details** shows spend by owner, lifecycle labels, account coverage and
  agent activity. Account scan errors remain flagged when this section is closed.

- **Fleet scan.** A background scan reads each account and region with at most two
  scopes at a time. It reuses the cached instance inventory and adds 14 days of
  daily CloudWatch `CPUUtilization` (`GetMetricData`), EBS volumes
  (`DescribeVolumes`) and Elastic IPs (`DescribeAddresses`). It repeats on the
  inventory cache lifetime (every eight hours by default). Each scheduled run
  reads inventory from AWS before updating the dashboard. The scan controls
  apply across all configured accounts and regions, regardless of current filters.
  **Rescan** recalculates findings using cached inventory. **Force refresh from AWS**
  bypasses the inventory cache first. Both are read-only. Concurrent refreshes
  share one run. A failed scope keeps its last good result and shows the error.
  `GET /api/overview?refresh=aws` requests a fresh read, while `?refresh=1`
  requests a cached rescan. Poll `GET /api/overview` until `scanning` is false.
  `GET /api/overview` returns the merged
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
| `EC2_LABEL_WRITES_ENABLED` | `false` | Set `true` where the host grants `ec2:priority:write` (preview). The host signs that scope only on the save request, so the page cannot detect it on load; with this unset, labels show read-only and saves are refused |
| `EC2_OWNER_EMAIL_DOMAINS` | Unset (any domain) | Comma-separated domains owner emails must use, for example `example.com`. Applies to saved owner emails and to owner labels or tags that are addresses |
| `EC2_TEAM_TAG_ACCOUNTS` | Unset (off) | Comma-separated writable profiles whose AWS label role permits the exact `Team` key. Requires `EC2_LABEL_STORE=tags`. Existing lowercase or uppercase variants remain readable and must be reconciled before editing. |
| `EC2_TEAM_CLEAR_ACCOUNTS` | Unset (off) | Subset of team tag profiles with permission to delete the exact `Team` key. |
| `EC2_TEAM_SETTINGS_TEAMS` | Unset (admins only) | Comma-separated subset of `EC2_EDITOR_TEAMS` whose verified members can manage mailbox defaults. Resource team tags and mailbox names never grant access. |
| `EC2_TEAM_SETTINGS_ID` | Unset (read only) | Unique directory ID per environment in the priority MongoDB database, collection `team_settings`. Requires label writes and a signed administrator claim or verified settings team membership for edits. The first save replaces the bootstrap list, even when saving an empty directory. Concurrent changes require a reload. |
| `EC2_TEAM_OWNERS` | Unset | JSON shortcuts such as `{"Example Team":"group@example.org"}` for the team editor. Addresses must meet the owner domain policy. Shortcuts grant no permissions. |
| `EC2_EDITOR_TEAMS` | Unset | Comma-separated Grid team slugs. Active members may edit labels and, where enabled, use power controls. Membership is read from Grid's `team_membership_sources` (by subject or email) and the team's `members` list, cached for 60 seconds. Requires `EC2_PRIORITY_MONGODB_URI`; the host must still sign the write or power scope |
| `EC2_LABEL_STORE` | Unset (database) | `tags` keeps every label as an AWS tag on the resource itself (see [Labels as AWS tags](#labels-as-aws-tags)). Every deployment that scans the same accounts then shows the same labels, with no label database to keep in step |
| `EC2_LABEL_TAG_ROLE_NAME` | Unset (read-only) | With `EC2_LABEL_STORE=tags`: a dedicated role in each account that may only create and delete the label tags. Unset leaves labels read-only, even with `EC2_LABEL_WRITES_ENABLED=true` |
| `EC2_LABEL_TAG_BASE_ROLE_ARN` | Unset (pod identity) | Optional web-identity role that only this dashboard's service account can assume; tag writes start from it instead of the shared pod identity, so other workloads using that identity cannot reach the tag role |
| `EC2_LABEL_TAG_KEYS` | See below | Override tag keys, for example `ownerEmail=owner-email,priority=Priority` |
| `EC2_LABEL_TAG_ACCOUNTS` | Every account | Comma list of profiles or account IDs that have the tag-only role. Others show labels read-only, and saves there say the account has no label role instead of failing on AWS |
| `EC2_LABEL_TAG_REFRESH_SECONDS` | `300` | How often label tags are re-read in every scanned scope (one read-only `DescribeTags` call per scope), so labels another deployment saved appear without a full rescan; 60–86400 |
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

## Read-only dashboard MCP

1. Register `deploy/caipe/dashboard-mcp-server.yaml` using the Grid origin for this
   environment. Bind its nine tools to `agent-ec2` alongside `mcp-aws` as shown
   in [agent.yaml](deploy/caipe/agent.yaml).
2. Include the `ec2.dashboard.read` policy from [manifest.mjs](manifest.mjs)
   in the installed app's access policies. Allow only `POST /mcp` with `ec2:read`.
   Route the user's bearer token through `/api/agentic-apps/runtime/ec2/mcp`.
   The host checks app access and mints a signed app token. Leave the external
   MCP passthrough route unset. Direct OIDC tokens cannot authenticate to the runtime.
3. Verify `tools/list` and call `get_inventory_status` through the proxy with
   a signed-in account. Check for incomplete scans before interpreting empty results.

The tools reuse the overview snapshot without starting AWS calls. Resource lists
default to 10 rows and return up to 25 per page. Follow `nextOffset` until null.
Use exact resource keys for selections. Mark large selections incomplete when
they exceed the host's 2,048-character selection limit.

With MongoDB configured, accepted Webex sends append one record per message
to `owner_notice_receipts` in the label database. Each includes the recipient,
operator, acceptance time, message ID if supplied and resource keys. Message
bodies and chat history stay out of storage. The lookup returns up to 50 recent
receipts for resources in the requested page. Older notices may have only a
shutdown marker. A receipt establishes API acceptance. Delivery, reads and
conversation replies remain unknown. Dashboard decisions are tracked separately.
A receipt write failure does not retry the message.

Run `node --test mcp.test.mjs` from this directory after installing the locked
dependencies at the repository root and in this directory.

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

## Tabs

Each tab after Overview is a module in `views/` that follows `views/CONTRACT.md`.
All tabs share one fleet scan, the detail sheet and the agent activity feed. The
address bar records the tab and its filters (`?view=gpu&q=a100`); inside Grid they show in
Grid's own address bar. See [Links](#links).

| Tab | What it shows |
|---|---|
| **Workspace** | My Resources by default, with priority views, inline edits, bulk classification and Webex review. |
| **Overview** | Fleet totals, state and priority filters, savings opportunities, advanced search, bulk agent labeling, lifecycle and coverage. |
| **Shutdown plan** | Running instances labeled **Non-essential**, slated to stop by `EC2_SHUTDOWN_STOP_DATE`. Copy the list grouped by owner, download CSV, and, where the caller may use power controls, stop a selection with one confirmation (type the count). Each stop uses the same audited prepare and confirm requests as a single Stop. Instances in accounts without dashboard stop are marked "Owner stops". **Notify owners on Webex** opens the page's Webex dialog (see [Webex owner notices](#webex-owner-notices)) with the plan's running instances. With `EC2_DASHBOARD_URL` set, each message asks the owner to answer **OK to stop** or **Keep online** per instance, with links (`#view=shutdown&respond=i-…[&choice=stop|keep]`; older `#keep=` links still work). Sent notices are recorded, so each row shows its **Owner reply**: Not notified, Awaiting, or OK to stop. Tiles, filters and the CSV track the replies, reminders leave out confirmed instances, and **Select owner-confirmed** picks the instances to stop. The owner's signed Grid email must match the instance's owner email; editors may answer for anyone. **Keep online** relabels the instance Essential, so it leaves the plan. **Show → Owner overrides (kept online)**, or **View overrides** in the summary above the table, lists those instances with who answered (owner or editor), when, and their reason. Answers are label writes (`EC2_LABEL_WRITES_ENABLED=true`) on the existing `/api/workload-priority` route (`kind: "owner-reply"` and `"owner-notice"`), so no new host policy action is needed. See [PLAYBOOK.md](PLAYBOOK.md) for the admin procedure. The tab shows the count still running. |
| **Costs & analytics** | Estimated monthly cost and counts by account, region, owner, family, type, state, priority, lifecycle, resource type, CPU architecture, GPU and OS; waste savings by rule; top spenders. Click a bar to search Overview. |
| **GPU** | GPU instances by model with running and idle cost (average CPU under 5% or an idle finding). |
| **Resource Explorer** | Resource Explorer inventory of every resource type in the index account, when configured. Only the owner tag is exposed. |
| **Investigations** | Agent investigations of review-signal candidates using AWS MCP and CloudWatch evidence (see [Anomalies](#anomalies)). |

In an instance drawer, **Ask about source** opens an editable Ask AWS draft.
It includes the instance identity and source evidence from configured repository
tags. Missing, conflicting or unapproved repositories remain unknown. Review
the question before sending. Standalone mode shows a question to copy.
See [infrastructure source configuration](../../_lib/infrastructure-sources.md).

**Ask AWS** sends the active view, workspace filters, checked resources, scan time
and open resource to the host assistant. Hosts advertising both
`assistant` and `frameLauncher` let the dashboard provide the button in its
header. Older hosts keep their floating button. Standalone mode has no host
assistant.

### Add instances to a shutdown plan

1. In **Shutdown plan**, search the fleet by name, ID, owner or account. **My instances** matches the signed-in email. **Unclassified** shows running instances without priority.
2. Choose **Mark non-essential** or select several matches and use the batch action. The plan and running count update after each save. **Undo** restores the previous priorities for successful writes.
3. Change lifecycle directly in a row. Enter an owner email and press Enter or **Save email**. Escape cancels an email draft. Open the resource name for owner, email, priority and lifecycle together.

Quick tagging skips critical instances, keep-online replies, read-only accounts and instances that are not running. It never stops instances or sends messages. **Filter plan** searches the existing plan separately.

## Webex owner notices

With `EC2_WEBEX_BOT_TOKEN` set and labels writable, label editors can message owners from any screen:

- **Notify on Webex** in the header covers what is on screen: the open resource, the rows
  selected on Overview (or Overview's current results), or the open tab's list (Shutdown
  plan rows, GPU instances, All resources rows that match a scanned resource, Investigations
  candidates).
- **Notify owner on Webex** in a resource's detail sheet, and **Notify owners on Webex** in
  Overview's selection bar and on the Shutdown plan.
- Review the grouped messages before sending. Clear a recipient checkbox to exclude
  that owner and all their messages (up to 25 resources per message). The review
  lists missing emails, read-only accounts, owner replies and prior notices separately.
  Opt in to reminders to include previously notified resources without replies.
- Every priority uses the same ownership review. Each resource has an **Open** link
  when a dashboard URL is configured. Webex posts do not change priority or authorize shutdown.
- The server writes each message from its own scan and labels and leaves out anything the
  recipient does not own, so the bot cannot be used to send other text. Notices for plan
  instances are recorded.

Owner email and AWS account show as badges across the page: the email as a pill (a dashed
"No owner email" when missing) and the account as a colored dot with its name, one hue per
configured account in configuration order, with the account ID in the tooltip.

## Links

- **Open** links from existing Webex notices use a bare instance ID such as
  `?q=i-0123456789abcdef0`. A unique match opens its details over **My Resources**
  for its owner or **All Resources** for other viewers. Missing IDs show an
  availability message. Multiple matches require an account choice.
- **View in shutdown plan** includes stopped instances. Back returns to the
  original details. Opening a link never submits a reply or changes a VM.

- The query holds the open tab and its filters, so any view can be shared or bookmarked:
  `?view=workspace&scope=non-essential&layout=board`, `?q=no+owner` (Overview search), `?view=shutdown&show=kept&q=jane`,
  `?view=gpu&q=a100&idle=1`, `?view=explorer&q=orders&type=rds`,
  `?view=investigations&rule=aged_stopped`. Default filter values stay out of the URL.
- Inside Grid the page uses the host history bridge (`caipe.agenticApp.navigate.v1`), so
  Grid's address bar follows along. Switching tabs adds a history entry; typing or
  changing a filter replaces it. Back and Forward restore the tab and its filters.
- Older links keep working: `#view=` and `#q=` move into the query on load (owner reply
  fragments such as `#respond=` stay), `?search=` and `?instanceId=` become a search, and
  classic `?tab=` values open the matching tab (`resources`, `analytics`, `costs`, `anomalies`, `gpu`).
- Instance labels prefer the AWS `Name` tag; IDs stay visible for disambiguation.
- Stop approvals and actions are never encoded in URLs.

### Shutdown plan settings

| Variable | Default | Purpose |
|---|---|---|
| `EC2_SHUTDOWN_TITLE` | `Shutdown plan` | Tab heading, also used in the copied list |
| `EC2_SHUTDOWN_REVIEW_TEXT` | Unset | Multiline review message for all VM priorities. Use `{heading}` for the title and count before `{resources}` for the list. Without placeholders, instructions follow the list. Up to 600 characters. Supports Webex space links in the form `[Join the space](https://eurl.io/#…)`. Replies in the space do not update labels. |
| `EC2_SHUTDOWN_STOP_DATE` | Unset | `YYYY-MM-DD` the plan stops by; shows a countdown |
| `EC2_OWNER_EXCLUDE_GLOBS` | Unset (off) | Comma-separated EC2 name globs, e.g. `*-bastion`. Applies the same owner and notification exclusions as EKS nodes for everyone. Instances remain in inventory. Both workspace and deployment lists allow 20 patterns of up to 256 characters each. |
| `EC2_OWNER_ALIAS_TAG_KEYS` | Unset (off) | Comma-separated tag keys holding the owner's mail alias, for example `MailAlias`; a bare alias such as `jdoe` becomes `jdoe@<first EC2_OWNER_EMAIL_DOMAINS entry>`. Up to eight keys |
| `EC2_WEBEX_BOT_TOKEN` | Unset (preview only) | Webex bot access token used to send owner notices as direct messages. A secret: load it from a Kubernetes Secret, never a values file |
| `EC2_DASHBOARD_URL` | Unset | `https://` link to this dashboard; owner notices build their Open links from it, so point it at the environment where labels are writable |
| `EC2_SHUTDOWN_RESUME_DATE` | Unset | `YYYY-MM-DD` after which resources may resume; must be after the stop date |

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

## Labels as AWS tags

With `EC2_LABEL_STORE=tags`, labels live on the resources as AWS tags, so a resource labeled
Non-essential in one deployment shows up in every other deployment's shutdown plan:

| Label | Tag key (default) | Value |
|---|---|---|
| Priority | `Priority` | `Critical`, `Essential` or `Non-essential` |
| Owner | first `EC2_OWNER_TAG_KEYS` key | Team or person |
| Team | `Team` (opt-in) | Team name used by workspace filters |
| Owner email | `OwnerEmail` | Lowercase address |
| Lifecycle | `Lifecycle` | `delete`, `recheck-6m` or `check-owner` |
| Review date | `ReviewAt` | `YYYY-MM-DD` (set with `recheck-6m`) |
| Owner reply | `ShutdownReply`, `ShutdownReplyReason` | `stop|keep <email> <time>`, and the reason |
| Notice sent | `ShutdownNotice` | `<time> <sender email>` |

- Reads come from the scan; label tags are re-read every `EC2_LABEL_TAG_REFRESH_SECONDS`.
- Each save re-reads the resource's live tags, rejects the save if another person or
  deployment changed them (the page asks for a reload), writes, and updates the page at once.
- Writes use `EC2_LABEL_TAG_ROLE_NAME` in the resource's account. Each session is
  narrowed to that one resource and to `ec2:CreateTags` / `ec2:DeleteTags` on the label
  tag keys only, plus `ec2:DescribeTags`. Every write is logged as `[ec2-label-tags]`.
- Tag values keep letters, numbers, spaces and `+ - = . _ : / @`; other characters in a
  reason become spaces.
- A typical split: one deployment writes labels (`EC2_LABEL_WRITES_ENABLED=true` with the
  tag role) and sends owner notices; another only stops instances (power controls on,
  label writes off). Both read the same labels.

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

Reboot is disabled by default and has no button on the current page (the classic
page that offered it was retired); the API remains. It uses a dedicated server-side SDK operation;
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
