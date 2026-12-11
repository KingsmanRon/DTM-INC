# Grafana Cloud alerts for DTM communications

The practice has no Prometheus/Alertmanager. Grafana Cloud (free tier) scrapes
the metrics route and evaluates `alerts.yml`. The route returns aggregate
numbers only: no patient names, numbers, message text or credentials.

Prerequisites: `COMMUNICATIONS_MONITOR_SECRET` saved in Vercel Production
(sensitive) and redeployed; a Vercel Firewall rule that lets
`/api/v1/internal/communications/` through the Security Checkpoint (see below).

## 1. Scrape job

1. Grafana Cloud stack → **Connections → Add new connection → Metrics Endpoint → Install**.
2. Scrape job name: `dtm-communications` (every series is labelled `job="dtm-communications"`).
3. Scrape job URL: `https://dtmhealth.co.za/api/v1/internal/communications/metrics`
4. Type of authentication: **Bearer**. Paste the monitor secret into the token field only.
5. Scrape interval: **Every minute**. **Test connection**, then **Save scrape job**.
6. **Explore** → the `grafanacloud-…-prom` data source → run
   `{job="dtm-communications"}`. Expect the eight `dtm_communications_*`
   series (seven when the balance cannot be read) and `up{job="dtm-communications"} 1`.
   If `up` is not listed, tell the release owner before step 2: the
   MonitorUnavailable rule depends on it.

## 2. Alert rules

1. **Alerting → Alert rules → More → Import to Grafana-managed rules**.
2. Source: **YAML file**, upload `docs/release/worker/alerts.yml`.
   Target folder: `DTM communications`. Data source: the `grafanacloud-…-prom` one.
3. Open the imported group and set the evaluation interval to **1m**.
   Pending period stays **0s** (the rules have no `for:`).

## 3. Contact point and notification policy

1. **Alerting → Contact points → Add**: name `dtm-operations`, integration
   **Email**, address = practice operations mailbox. **Test**, then save.
2. **Alerting → Notification policies → Default policy → New child policy**:
   - Matcher: `service` `=` `dtm-communications`
   - Contact point: `dtm-operations`
   - Override grouping: `alertname`, `service`
   - Override timings: group wait **10s**, group interval **5m**, repeat interval **4h**
   - Save.

## 4. Drill (production is not changed)

1. In folder `DTM drill`, create a Grafana-managed rule `DtmDrillThreshold`:
   query `dtm_communications_consecutive_failures >= 0` (true for any current
   value), evaluate every 1m, pending 0s, label `service=dtm-communications`.
2. Add a second Metrics Endpoint scrape job `dtm-communications-drill` with the
   same URL and the token `drill-wrong-token`. Create rule
   `DtmDrillMonitorUnavailable`: `up{job="dtm-communications-drill"} == 0`,
   same label and timings.
3. Record: exactly one email per drill alert within ~1 minute; no repeat email
   during the next 10 minutes (repeat interval is 4h); then delete both drill
   rules and the drill scrape job and record one **Resolved** email per alert.
4. Check every email: alert name, `service`, `job`/`instance` only. No
   recipient, message text, provider response or token.

## Vercel Security Checkpoint

On 11 December requests from a cloud IP to `dtmhealth.co.za` (including the
two internal routes) were intermittently answered `403 x-vercel-mitigated:
challenge`. Supabase pg_cron and the Grafana scraper are non-browser clients
on cloud IPs and would be challenged the same way. In Vercel → Project →
**Firewall → Configure → New rule**: name `internal-communications`, If
**Request Path** **Starts with** `/api/v1/internal/communications/`, Then
**Bypass**. Both routes still require their own bearer secret. If **Attack
Challenge Mode** is on (Firewall page, top right), it challenges every
non-browser client except Vercel's own cron; switch it off once the incident
it was enabled for is over, or the five-minute scheduler and the scraper
cannot reach DTM.
