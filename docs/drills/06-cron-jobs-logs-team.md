# 06 Cron jobs, logs and Team

**Proves** that cron jobs never overlap, runs keep their output, log following loses and repeats nothing, and Team permissions match what the UI says. It covers these audit fixes:
- OPS-01 to OPS-04;
- the Organization deletion refusal;
- admin group invitations.

**Needs** the drill Compute, the lab api service, and the second test account.

## Steps

1. **Run now and the schedule.**
   1. Give api a cron job `*/2 * * * *` running `sh -c 'echo start; sleep 150; echo end'`.
   2. Click **Run now** one minute before the next scheduled time.

   Pass:
   - the scheduled time is skipped while the manual run goes on;
   - **Recent runs** never shows two runs of it at once ([flow 10](10-cron-jobs-on-the-agent.md) checks the Servers themselves);
   - the next schedule after it ends runs.
2. **Two Run now at once.** Click **Run now** in two tabs at the same moment. Pass: one run starts, and the other is refused with "This cron job is running".
3. **Deleting a cron job.**
   1. Start **Run now**.
   2. Start an independent `fastploy run api -- sleep 600`, and leave it open.
   3. Delete the cron job.

   Pass: the manual run's container is gone from its Server within a minute, and the independent command keeps running.
4. **Run output kept.**
   1. Run `fastploy run api -- sh -c 'echo diagnostics; exit 23'` at 05:58 UTC.
   2. After the 06:00 maintenance, open the run in Settings, Cron jobs.

   Pass: its output and exit code 23 are still there.
5. **A command ends with its client.**
   1. Start `fastploy run api -- sleep 3000` and press Ctrl+C.
   2. Start it again and kill the CLI with `kill -9`.
   3. Start it again and take the computer offline for two minutes, then online.

   Pass:
   - after Ctrl+C, the CLI exits 130 and the run's container is gone from its Server once the grace period is over;
   - after `kill -9`, the container is gone within seven minutes, and the run says it was cancelled;
   - after two minutes offline, the CLI still follows the run, which goes on.
6. **Log following.**
   1. Run `fastploy logs api --follow --json > follow.log`.
   2. In another shell, make api print 1,000 numbered lines in one second: an endpoint, or `fastploy run` is not enough here, so use a test route.
   3. Stop following after a minute.

   Pass:
   - every numbered line appears exactly once (`sort | uniq -d` is empty, and the count is 1,000);
   - restarting api during following keeps lines from the new Replica.
7. **Admin group invitations.**
   1. Invite the second account as a member.
   2. Put it in the admin User Group.
   3. Signed in as it, invite a third address.

   Pass: the invitation is created. Moved back to an ordinary group, the same action is refused.
8. **Stock Organization routes.** Signed in as the Organization owner:

   ```sh
   curl -X POST https://app.fastploy.com/api/auth/organization/delete -H "cookie: …" -d '{"organizationId":"…"}'
   curl -X POST https://app.fastploy.com/api/auth/organization/remove-member -H "cookie: …" -d '{…}'
   ```

   Run both with the browser's session cookie. Pass: both answer 404, and the Organization and its members are unchanged.

## Evidence
- **Recent runs** screenshots.
- Screenshots of the Cron jobs settings.
- `follow.log` with the uniqueness check.
- The curl responses.

## Cleanup
- Delete the cron job and the test route.
- Remove the second account from the Organization.
