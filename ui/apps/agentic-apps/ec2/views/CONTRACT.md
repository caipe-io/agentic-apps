# Dashboard view modules

Each tab of the AWS Resource Dashboard other than Overview is a module in this folder:
`views/<id>.mjs`, with tests in `views/<id>.test.mjs`.

```js
export const exampleView = {
  id: "example",                 // lowercase; becomes ?view=example in the URL
  label: "Example",              // tab text
  styles: `#view-example .x{}`,  // CSS; every selector starts with #view-<id>
  markup: `<div id="example-list"></div>`, // static panel HTML; every id starts with <id>-
  lib: { pureHelper },           // optional; self-contained pure functions, unit-tested
  init: function initExampleView(ctx) { /* runs in the browser */ },
};
```

`init` and every `lib` function are sent to the browser with `Function.prototype.toString()`,
so they must not reference anything outside their own bodies (no imports, no module
constants). Put shared logic in `lib` and reach it as `ctx.lib.pureHelper`.

## ctx (browser)

| Member | What it is |
|---|---|
| `saveTeamSettings({revision, teamOwners, suggestInventory})` | Save the directory as an administrator or authorized settings team member. Refreshes owner email suggestions and rejects stale revisions. |
| `root` | The panel element, `<section id="view-<id>" role="tabpanel">` |
| `boot` | `{ basePath, appPath, compact, configuration }`; configuration has `accounts` [{profile, accountId, label}], `regions`, `agentId`, `powerProfiles`, `labelsEnabled`, `resourceExplorer` (bool), `shutdown` ({title, stopDate, resumeDate}) |
| `lib` | This view's `lib` functions |
| `route(path)` | App URL for an API path such as `/api/resources` |
| `getJson(path)` / `postJson(path, body)` | Same-origin fetch; resolve to parsed JSON, reject with Error(message) on non-2xx |
| `h(tag, attrs, ...children)` / `svg(...)` | DOM builders; `attrs.text` sets textContent, `on<event>` attrs add listeners |
| `money(n)` | `$1,234` or `—` |
| `data()` | Latest raw `/api/overview` payload or null |
| `resources()` | Normalized resources (EC2 instances, EBS volumes, unassociated Elastic IPs): key, type, resourceId, name, accountId, profile, region, tags, owner, lifecycle, priority, state, instanceType, gpu, usage, monthly, findings, savings |
| `onData(fn)` | `fn(raw, resources)` after every load or refresh |
| `onLabels(fn)` | Refresh the view from normalized resources after an edit without refetching inventory |
| `canEditResource(row)` / `labelReadOnlyReason(row)` | Check editor and account permissions or explain a read-only row |
| `ownerEmailEditor(row)` / `priorityBadge(row)` / `lifecycleBadge(row, filterButton?)` / `lifecycleLabels` / `priorityName(value)` | Shared owner email and lifecycle controls with read-only fallbacks, and the priority display name |
| `ownerEmails(rows, presets)` | Ranked, valid owner addresses from the supplied resources and configured mailboxes. Use `list="owner-email-options"` on email inputs for suggestions from the full inventory. |
| `savePriorities(changes)` | Save a list of `{ row, priority }` edits with optimistic revisions. Returns one result per input in order and refreshes label subscribers |
| `onShow(fn)` | `fn()` each time this tab becomes visible; load lazily here |
| `openResource(key)` | Open the shared detail sheet for `accountId:region:resourceId` |
| `search(query)` | Switch to Overview and run a search |
| `toast(message)` / `activity(agent, message)` | Notifications and the agent activity feed |
| `refresh()` | Reload `/api/overview` (fires `onData` when done) |
| `canEditLabels()` / `canManagePower()` / `canNotifyOwners()` / `canKeepOnline()` | Caller permissions from the latest payload |
| `link()` / `onLink(fn)` | Deep-link parameters from the URL hash (`URLSearchParams`), read before views start; `fn(params)` on each later hash change |
| `bindQuery(fields, apply)` | Put this tab's filters in the address bar. `fields` maps a URL key to an element id in this panel (`{ q: "example-filter", idle: "example-idle" }`); keys `view`, `tab`, `instanceId` and `search` are reserved. Text inputs, checkboxes and selects work; values equal to the element's default stay out of the URL, and a select takes only values it offers unless it has `data-url-open`. On a shared link or Back/Forward the page writes the values into the elements, then calls `apply()` to re-render |
| `notify(keys, { scope })` | Open the page's Webex owner notice dialog for these resource keys (`accountId:region:resourceId`) |
| `notifyTargets(fn)` | `fn()` returns the resource keys this tab shows right now; the header's **Notify on Webex** uses it while this tab is open |
| `accountBadge(profile, { region })` / `ownerBadge(email)` | The page's account badge (colored dot and name) and owner email pill; use them wherever a row shows an account or an owner email |
| `canReviewNotices()` | Whether the caller can open the Webex review, including preview-only deployments. Sending still requires `canNotifyOwners()`. |
| `queryChanged()` | Call after your filters take effect (input, change, submit, a button that sets a filter), so the address bar follows. The page debounces it and replaces the current history entry |

Use the page's CSS variables (`--bg`, `--surface`, `--raised`, `--line`, `--line-2`, `--text`,
`--muted`, `--faint`, `--accent`, `--accent-wash`, `--track`, `--radius`, categorical
`--c0` `--c1` `--c2`, status `--good` `--warn` `--crit`) and its classes `card`, `badge`,
`small`, `muted`, and plain `<button>` (add `primary` or `ghost`) so the tab matches the page.
Status colors mean status only. Support light and dark (the variables already switch).
