import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  evaluateAlerts,
  backupHealth,
  formatWebhookRequest,
  isBackupDue,
  maskWebhookUrl,
  selectAlertsToDispatch,
  selectBackupsToPrune,
  validateWebhookUrl,
  type AlertEvaluationInput,
  type OperationalAlert,
} from "../../src/lib/alerts";
import { pruneBackupDirectory } from "../../src/server/backup";

const NOW = new Date("2026-05-15T12:00:00.000Z");

function healthyInput(): AlertEvaluationInput {
  return {
    bankConnections: [
      {
        id: "conn-1",
        bank_name: "Demo Bank",
        status: "active",
        valid_until: "2026-07-15T12:00:00.000Z",
        last_error: null,
      },
    ],
    lidlEnabled: true,
    lidlError: null,
    workerAt: "2026-05-15T11:58:00.000Z",
    backup: {
      frequency: "off",
      enabledAt: null,
      lastBackupAt: null,
      lastStatus: null,
    },
    failedEmailsCount: 0,
    budgets: [
      {
        month: "2026-05",
        currency: "EUR",
        categoryId: "groceries",
        categoryName: "Groceries",
        budgetAmount: 50000,
        spentAmount: 25000,
      },
    ],
  };
}

describe("alert evaluation", () => {
  it("returns no alerts when everything is healthy", () => {
    expect(evaluateAlerts(healthyInput(), { now: NOW })).toEqual([]);
  });

  it("flags expiring and expired bank consents and ignores disconnected banks", () => {
    const input = healthyInput();
    input.bankConnections = [
      {
        id: "conn-expiring",
        bank_name: "Alpha Bank",
        status: "active",
        valid_until: "2026-05-20T12:00:00.000Z",
        last_error: null,
      },
      {
        id: "conn-expired",
        bank_name: "Beta Bank",
        status: "expired",
        valid_until: "2026-05-14T12:00:00.000Z",
        last_error: null,
      },
      {
        id: "conn-disconnected",
        bank_name: "Old Bank",
        status: "disconnected",
        valid_until: "2025-01-01T00:00:00.000Z",
        last_error: "Should be ignored",
      },
    ];

    const alerts = evaluateAlerts(input, { now: NOW });
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({
      severity: "critical",
      category: "consent",
      fingerprint: "consent:conn-expired",
      href: "/connections",
    });
    expect(alerts[1]).toMatchObject({
      severity: "warning",
      category: "consent",
      fingerprint: "consent:conn-expiring",
      href: "/connections",
    });
    expect(alerts[1].title).toContain("5 days");
  });

  it("flags bank sync errors, Lidl errors, stale worker, and failed emails", () => {
    const input = healthyInput();
    input.bankConnections[0].last_error = "Temporary bank API timeout";
    input.lidlError = "Session expired";
    input.workerAt = "2026-05-15T11:40:00.000Z"; // 20 minutes ago
    input.failedEmailsCount = 2;

    const alerts = evaluateAlerts(input, { now: NOW });
    expect(alerts.map((a) => a.fingerprint)).toEqual([
      "worker:stale",
      "sync:emails:error",
      "sync:bank:conn-1",
      "sync:lidl",
    ]);
    expect(alerts[0].severity).toBe("critical");
    expect(alerts[0].href).toBe("/settings");
    expect(alerts[1].href).toBe("/review?tab=imports");
    expect(alerts[2].href).toBe("/connections");
    expect(alerts[3].href).toBe("/settings");
  });

  it("evaluates monthly category budget thresholds and escalates over 100%", () => {
    const input = healthyInput();
    input.budgets = [
      {
        month: "2026-05",
        currency: "EUR",
        categoryId: "groceries",
        categoryName: "Groceries",
        budgetAmount: 40000,
        spentAmount: 35000, // 88%
      },
      {
        month: "2026-05",
        currency: "EUR",
        categoryId: "restaurants",
        categoryName: "Restaurants",
        budgetAmount: 20000,
        spentAmount: 24000, // 120%
      },
      {
        month: "2026-05",
        currency: "EUR",
        categoryId: "transport",
        categoryName: "Transport",
        budgetAmount: 10000,
        spentAmount: 5000, // 50%
      },
    ];

    const alerts = evaluateAlerts(input, {
      now: NOW,
      budgetThresholdPercent: 85,
    });
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({
      severity: "critical",
      category: "budget",
      fingerprint: "budget:2026-05:EUR:restaurants",
      href: "/goals?month=2026-05&currency=EUR&category=restaurants",
    });
    expect(alerts[1]).toMatchObject({
      severity: "warning",
      category: "budget",
      fingerprint: "budget:2026-05:EUR:groceries",
      href: "/goals?month=2026-05&currency=EUR&category=groceries",
    });
    const url = "https://expenses.example.com" + alerts[0].href;
    expect(
      JSON.parse(
        formatWebhookRequest("generic", alerts, "https://expenses.example.com")
          .body,
      ).url,
    ).toBe(url);
    expect(
      formatWebhookRequest("ntfy", alerts, "https://expenses.example.com")
        .headers.Click,
    ).toBe(url);
  });

  it("reports failed and overdue backups, and resolves the incident after a successful retry", () => {
    const input = healthyInput();
    input.backup = {
      ...input.backup,
      frequency: "daily",
      enabledAt: "2026-05-15T11:50:00Z",
    };
    expect(backupHealth(input.backup, NOW)).toBe("ok");

    input.backup.lastBackupAt = "2026-05-14T11:00:00Z";
    const overdue = evaluateAlerts(input, { now: NOW });
    expect(overdue).toEqual([
      expect.objectContaining({
        title: "Scheduled backup is overdue",
        severity: "warning",
        href: "/settings?section=backups",
      }),
    ]);
    const first = selectAlertsToDispatch(overdue, {}, { now: NOW });
    expect(
      selectAlertsToDispatch(overdue, first.nextSent, { now: NOW }).toSend,
    ).toEqual([]);

    input.backup.lastStatus = "error";
    const failed = evaluateAlerts(input, { now: NOW });
    expect(failed[0]).toMatchObject({
      title: "Scheduled backup failed",
      fingerprint: overdue[0].fingerprint,
      severity: "critical",
    });
    const escalated = selectAlertsToDispatch(failed, first.nextSent, {
      now: NOW,
    });
    expect(escalated.toSend).toEqual(failed);
    expect(
      selectAlertsToDispatch(failed, escalated.nextSent, { now: NOW }).toSend,
    ).toEqual([]);

    input.backup.frequency = "off";
    expect(evaluateAlerts(input, { now: NOW })).toEqual([]);
    input.backup = {
      ...input.backup,
      frequency: "daily",
      lastStatus: "ok",
      lastBackupAt: NOW.toISOString(),
    };
    expect(evaluateAlerts(input, { now: NOW })).toEqual([]);
    input.backup.lastStatus = "error";
    const nextFailure = evaluateAlerts(input, { now: NOW });
    expect(
      selectAlertsToDispatch(nextFailure, escalated.nextSent, { now: NOW })
        .toSend,
    ).toEqual(nextFailure);
  });
});

describe("alert deduplication and escalation", () => {
  const warningAlert: OperationalAlert = {
    id: "consent:c1:expiring",
    fingerprint: "consent:c1",
    severity: "warning",
    category: "consent",
    title: "Demo Bank consent expires in 3 days",
    detail: "Renew soon.",
    href: "/connections",
  };

  const criticalAlert: OperationalAlert = {
    ...warningAlert,
    id: "consent:c1:expired",
    severity: "critical",
    title: "Demo Bank consent expired",
  };

  it("suppresses duplicate alerts within the 24h cooldown", () => {
    const first = selectAlertsToDispatch([warningAlert], {}, { now: NOW });
    expect(first.toSend).toHaveLength(1);

    const twoHoursLater = new Date(NOW.valueOf() + 2 * 60 * 60 * 1000);
    const second = selectAlertsToDispatch([warningAlert], first.nextSent, {
      now: twoHoursLater,
    });
    expect(second.toSend).toHaveLength(0);

    const twentyFiveHoursLater = new Date(NOW.valueOf() + 25 * 60 * 60 * 1000);
    const third = selectAlertsToDispatch([warningAlert], first.nextSent, {
      now: twentyFiveHoursLater,
    });
    expect(third.toSend).toHaveLength(1);
  });

  it("immediately re-dispatches when severity escalates within cooldown", () => {
    const first = selectAlertsToDispatch([warningAlert], {}, { now: NOW });
    const oneHourLater = new Date(NOW.valueOf() + 60 * 60 * 1000);
    const escalated = selectAlertsToDispatch([criticalAlert], first.nextSent, {
      now: oneHourLater,
    });
    expect(escalated.toSend).toHaveLength(1);
    expect(escalated.toSend[0].severity).toBe("critical");
    expect(escalated.nextSent["consent:c1"].severity).toBe("critical");
  });

  it("respects disabled categories and prunes stale sent entries", () => {
    const staleSent = {
      "old:alert": {
        sentAt: "2026-05-01T00:00:00.000Z",
        severity: "warning" as const,
      },
    };
    const result = selectAlertsToDispatch([warningAlert], staleSent, {
      now: NOW,
      enabledCategories: {
        consent: false,
        sync: true,
        worker: true,
        backup: true,
        budget: true,
      },
    });
    expect(result.toSend).toHaveLength(0);
    expect(result.nextSent["old:alert"]).toBeUndefined();
  });
});

describe("webhook URL validation (SSRF protection)", () => {
  it("allows valid HTTPS URLs and localhost HTTP for local dev", () => {
    expect(validateWebhookUrl("https://ntfy.sh/test-topic").hostname).toBe(
      "ntfy.sh",
    );
    expect(
      validateWebhookUrl("https://hooks.example.com/expenses/alerts").protocol,
    ).toBe("https:");
    expect(validateWebhookUrl("http://localhost:8080/hook").hostname).toBe(
      "localhost",
    );
    expect(validateWebhookUrl("http://127.0.0.1:9000/hook").hostname).toBe(
      "127.0.0.1",
    );
  });

  it("blocks insecure HTTP for remote hosts, non-HTTP schemes, and embedded credentials", () => {
    expect(() => validateWebhookUrl("http://hooks.example.com/alerts")).toThrow(
      /HTTPS/,
    );
    expect(() => validateWebhookUrl("file:///etc/passwd")).toThrow(/HTTPS/);
    expect(() => validateWebhookUrl("ftp://example.com/file")).toThrow(/HTTPS/);
    expect(() =>
      validateWebhookUrl("https://user:secret@hooks.example.com/alerts"),
    ).toThrow(/credentials/i);
  });

  it("blocks cloud metadata, link-local, private IPs, and internal hosts", () => {
    const blocked = [
      "http://169.254.169.254/latest/meta-data/",
      "https://169.254.169.254/latest/meta-data/",
      "https://169.254.10.20/hook",
      "https://2852039166/latest/meta-data/", // decimal encoding of 169.254.169.254
      "https://10.0.0.5/hook",
      "https://172.16.0.10/hook",
      "https://192.168.1.1/hook",
      "https://100.64.0.1/hook",
      "https://0.0.0.0/hook",
      "https://127.0.0.2/hook",
      "https://[fe80::1]/hook",
      "https://[fd00::1]/hook",
      "https://[::ffff:169.254.169.254]/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://router.local/hook",
    ];
    for (const url of blocked) {
      expect(
        () => validateWebhookUrl(url),
        `expected ${url} to fail`,
      ).toThrow();
    }
  });

  it("masks webhook paths while keeping the host visible", () => {
    expect(maskWebhookUrl("https://ntfy.sh/my-secret-topic")).toEqual({
      host: "ntfy.sh",
      masked: "https://ntfy.sh/••••",
    });
    expect(maskWebhookUrl("https://hooks.example.com")).toEqual({
      host: "hooks.example.com",
      masked: "https://hooks.example.com",
    });
  });
});

describe("webhook payload formatting", () => {
  const sampleAlerts: OperationalAlert[] = [
    {
      id: "worker:stale",
      fingerprint: "worker:stale",
      severity: "critical",
      category: "worker",
      title: "Background worker heartbeat is stale",
      detail: "Last worker heartbeat was 25 minutes ago.",
      href: "/settings",
    },
    {
      id: "sync:lidl",
      fingerprint: "sync:lidl",
      severity: "warning",
      category: "sync",
      title: "Lidl Plus receipt sync failed",
      detail: "Session expired.",
      href: "/settings",
    },
  ];

  it("formats generic JSON webhook payloads with optional bearer token", () => {
    const req = formatWebhookRequest(
      "generic",
      sampleAlerts,
      "https://expenses.example.com/",
      "synthetic-token-123",
    );
    expect(req.headers["Content-Type"]).toBe("application/json");
    expect(req.headers.Authorization).toBe("Bearer synthetic-token-123");
    const parsed = JSON.parse(req.body);
    expect(parsed).toMatchObject({
      app: "expenses",
      severity: "critical",
      title: "Background worker heartbeat is stale (+1 more)",
      url: "https://expenses.example.com/settings",
    });
    expect(parsed.alerts).toHaveLength(2);
  });

  it("formats ntfy payloads with Title, Priority, Click, and plain-text body", () => {
    const req = formatWebhookRequest(
      "ntfy",
      [sampleAlerts[1]],
      "https://expenses.example.com",
      null,
    );
    expect(req.headers["Content-Type"]).toBe("text/plain; charset=utf-8");
    expect(req.headers.Title).toBe("Expenses: Lidl Plus receipt sync failed");
    expect(req.headers.Priority).toBe("default");
    expect(req.headers.Click).toBe("https://expenses.example.com/settings");
    expect(req.headers.Authorization).toBeUndefined();
    expect(req.body).toBe("Session expired.");
  });

  it.each(["Üür", "Rent – May", "Rent 🏡"])(
    "constructs an ntfy request with %s",
    async (title) => {
      for (const alerts of [
        [{ ...sampleAlerts[0], title }],
        [{ ...sampleAlerts[0], title }, sampleAlerts[1]],
      ]) {
        const { headers, body } = formatWebhookRequest(
          "ntfy",
          alerts,
          "https://expenses.example.com",
        );
        const request = new Request("https://ntfy.example.com/topic", {
          method: "POST",
          headers,
          body,
        });
        expect(request.headers.get("Title")).toBe("Expenses notification");
        expect(await request.text()).toContain(title);
      }
    },
  );
});

describe("backup retention pruning and schedule timing", () => {
  it("selects only older automated backup archives beyond retentionCount", () => {
    const files = [
      "expenses-scheduled-2026-05-10T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "expenses-scheduled-2026-05-12T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "expenses-scheduled-2026-05-11T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "expenses-scheduled-2026-05-14T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "expenses-scheduled-2026-05-13T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "manual-archive.enc",
      "README.txt",
    ];
    expect(selectBackupsToPrune(files, 3)).toEqual([
      "expenses-scheduled-2026-05-11T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      "expenses-scheduled-2026-05-10T02-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
    ]);
  });

  it("prunes excess backup files on disk while keeping manual files intact", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "expenses-prune-test-"));
    try {
      const files = [
        "expenses-scheduled-2026-05-01T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
        "expenses-scheduled-2026-05-02T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
        "expenses-scheduled-2026-05-03T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
        "custom-keep.enc",
        "expenses-2026-05-01T00-00-00-000Z.enc",
      ];
      for (const name of files) {
        await writeFile(path.join(dir, name), "synthetic-backup");
      }
      const removed = await pruneBackupDirectory(dir, 2);
      expect(removed).toEqual([
        "expenses-scheduled-2026-05-01T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      ]);
      const remaining = (await readdir(dir)).sort();
      expect(remaining).toEqual([
        "custom-keep.enc",
        "expenses-2026-05-01T00-00-00-000Z.enc",
        "expenses-scheduled-2026-05-02T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
        "expenses-scheduled-2026-05-03T00-00-00-000Z-12345678-1234-1234-1234-123456789abc.enc",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("determines whether a scheduled backup is due", () => {
    expect(isBackupDue({ frequency: "off", lastBackupAt: null }, NOW)).toBe(
      false,
    );
    expect(isBackupDue({ frequency: "daily", lastBackupAt: null }, NOW)).toBe(
      true,
    );
    expect(
      isBackupDue(
        { frequency: "daily", lastBackupAt: "2026-05-15T00:00:00.000Z" },
        NOW,
      ),
    ).toBe(false);
    expect(
      isBackupDue(
        { frequency: "daily", lastBackupAt: "2026-05-14T11:59:00.000Z" },
        NOW,
      ),
    ).toBe(true);
    expect(
      isBackupDue(
        { frequency: "weekly", lastBackupAt: "2026-05-10T12:00:00.000Z" },
        NOW,
      ),
    ).toBe(false);
    expect(
      isBackupDue(
        { frequency: "weekly", lastBackupAt: "2026-05-08T11:59:00.000Z" },
        NOW,
      ),
    ).toBe(true);
  });
});
