# Holiday shutdown playbook

How the shutdown team stops non-essential EC2 instances over a break, with each
owner confirming first. It all happens on the dashboard's **Shutdown plan** tab.

| Who | Can do |
|---|---|
| **Admin**: a member of `EC2_EDITOR_TEAMS`, a subject in `EC2_PRIORITY_ALLOWED_SUBJECTS`, or a signed Grid admin | Label instances, send Webex notices, answer for any owner, stop instances |
| **Owner**: anyone whose Grid sign-in email matches the instance's owner email | Answer **OK to stop** or **Keep online** for their own instances |

Run steps 1–4 in the environment where labels are writable (`EC2_LABEL_WRITES_ENABLED=true`).
`EC2_DASHBOARD_URL` must point at that same environment, because the links in the notices are built from it.

With labels kept as AWS tags (`EC2_LABEL_STORE=tags`), every deployment shows the same labels.
So labels, notices and owner answers can happen in one environment while instances are
stopped (step 5) in another where power controls are on. Labels saved in one appear in the
other within `EC2_LABEL_TAG_REFRESH_SECONDS` (five minutes by default).

## 1. Identify the resources

1. On **Overview**, search for candidates, for example `running non-prod`, `idle`, or an account name.
2. Select them and set **Priority → Non-essential**. They appear on **Shutdown plan**.
3. Make sure each one has an owner email. The dashboard looks for one in this order:
   1. a saved **Owner email** label;
   2. an owner label that is an email address;
   3. a mail-alias tag, when the deployment names its keys in `EC2_OWNER_ALIAS_TAG_KEYS` (`jdoe` becomes `jdoe@<first EC2_OWNER_EMAIL_DOMAINS entry>`);
   4. an owner tag (`EC2_OWNER_TAG_KEYS`) that is an email address.

   To find gaps, search Overview for `no owner email`, then set **Owner email** in bulk or one at a time.

## 2. Send the Webex notice

1. Choose **Notify owners on Webex** on the shutdown plan or **Notify via Webex** from the workspace.
2. Check the recipients and resource list. All priorities use the same ownership review, with up to 25 resources per message.
3. Choose **Send**. The server verifies ownership again before sending. A notice on a scheduled VM records outreach only.

## 3. Review responses

Follow the response instructions in the configured message. Replies in a Webex space do not update dashboard labels or record permission to stop an instance.
Dashboard answers from earlier notices remain valid. Review the responses separately before taking action.

## 4. Track dashboard answers

- **Tiles**: **Owner said OK to stop** shows the confirmed count, plus how many are awaiting and how many were not notified.
- **Show** filter: *Owner said OK to stop*, *Awaiting owner reply*, *Owner not notified*.
- **Owner reply** column: hover for who answered and why.
- **Download CSV** includes an *Owner reply* column for sharing.
- **Reminders**: opt in to include previously notified instances without dashboard answers. Check Webex responses first.

## 5. Stop the confirmed instances

1. Choose **Select owner-confirmed**, then **Stop selected**.
2. The confirmation says whether every owner said OK to stop. Type the count to confirm.
3. Each stop goes through the same audited prepare-and-confirm requests as a single Stop. Live states are checked after about 8 seconds.

Instances in accounts without dashboard stop (`EC2_POWER_PROFILES`) show **Owner stops**.
Ask those owners to stop the instances themselves, or use the account's own runbook.

## 6. Unanswered instances on the stop date

Filter **Awaiting owner reply** and decide as a team:

- send one more reminder;
- stop them anyway with **Select all stoppable**. The confirmation warns how many have no OK from their owner;
- or leave them running.

## 7. After the break

Owners start their own instances. Disks were kept. Clear the Non-essential label, or leave it for the next break.
An instance labeled Non-essential again starts over at *not notified*.

## Where answers are kept

Answers live with the dashboard's shared labels (MongoDB `workload_labels`), next to owner, lifecycle and priority.
AWS tags are never written. The server logs every answer (`[ec2-owner-reply]`) and every stop, with the caller's subject.
