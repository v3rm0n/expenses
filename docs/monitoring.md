# Monitoring Expenses

Configure your uptime monitor to poll both endpoints with GET. Use a listener the monitor can reach. If your reverse proxy requires sign-in, poll over the private network or allow these exact GET paths through the proxy.

| Endpoint                 | Successful response                                                                        | What it checks                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `/api/health`            | HTTP 200 with `{"ok":true}`                                                                | The web process can query PostgreSQL. Use this for application liveness.                         |
| `/api/health/operations` | HTTP 200 with `{"ok":true,"worker":"ok","backup":"ok"}` when scheduled backups are healthy | The worker heartbeat and scheduled backup status. Use this for independent operational alerting. |

The operations endpoint returns HTTP 503 with `ok: false` when the worker heartbeat is missing or stale, or an enabled backup schedule has failed or become overdue. A worker heartbeat is stale once it is more than 10 minutes old. The backup field is `off`, `ok`, `failed`, or `overdue`. An off schedule is healthy for monitoring purposes. A newly enabled schedule has 30 minutes to make its first backup, and each subsequent daily or weekly backup has 30 minutes of grace after it is due. A failed attempt is reported immediately and a successful retry clears the failure. The response exposes only status fields. Both endpoints require a working database and are served without an Expenses session.

Poll about once per minute and send alerts from the external monitor when a check fails or the app is unreachable. The worker sends configured Expenses webhooks, so a stopped worker cannot report its own outage. In installations where the app runner stops the web process when the worker exits, the monitor will see connection failure instead of HTTP 503.

Backup failures and overdue backups also appear in the app banner. Its **Open** button leads to **Settings → Scheduled backups**, where you can review the latest result and run a retry. Enable **Scheduled backup health** in the notification settings to send these alerts through the worker's webhook. With scheduling off, backup alerts clear.
