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

1. On **Shutdown plan**, choose **Notify owners on Webex**. (From any other screen, **Notify on Webex** in the
   header messages the owners of what is on screen; resources outside the plan get a request to review them.)
2. Review each message. There is one per owner email (at most 25 resources each), listing their running Non-essential instances.
   Every instance line has an **OK to stop** link and a **Keep online** link, and the message ends with **Review and answer all** and your email for questions.
3. Choose **Send**. The dashboard's Webex bot sends each message as a direct message and reports a result per owner. The server builds each message from its own data, and leaves out any instance the recipient no longer owns or that is no longer running and Non-essential.
   Each instance that was sent a notice shows **Awaiting** under **Owner reply**.

## 3. The owner confirms

The owner opens a link and signs in to Grid if asked; the link survives sign-in.
The dashboard opens **Can we stop these over the break?** with their instances:

- **OK to stop**: the instance stays in the plan and is marked **OK to stop**, with who answered and when.
- **Keep online**: the instance is relabeled **Essential** and leaves the plan. It is listed under
  **Show → Owner overrides (kept online)** (or **View overrides**), with who answered (owner or editor), when, and the optional reason.

A link only preselects an answer. Nothing is saved until the owner chooses **Save answers**, so link previews cannot answer for anyone.
The server checks the signed-in email against each instance's owner email. Someone else's instance shows who owns it and cannot be answered.

## 4. Track the answers

- **Tiles**: **Owner said OK to stop** shows the confirmed count, plus how many are awaiting and how many were not notified.
- **Show** filter: *Owner said OK to stop*, *Awaiting owner reply*, *Owner not notified*.
- **Owner reply** column: hover for who answered and why.
- **Download CSV** includes an *Owner reply* column for sharing.
- **Reminders**: choose **Notify owners on Webex** again. *Leave out instances whose owner already said OK to stop* is on by default, so only owners with open questions are messaged.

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
