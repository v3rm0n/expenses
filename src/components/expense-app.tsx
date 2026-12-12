"use client";
import { useDialogFocus } from "../hooks/use-dialog-focus";
import { ISODateInput } from "./iso-date-input";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AlertOctagon,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Info,
  Landmark,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  ReceiptText,
  Settings2,
  SlidersHorizontal,
  Target,
  TrendingUp,
  WalletCards,
  X,
} from "lucide-react";
import { DEFAULT_TIME_ZONE, monthInTimeZone } from "../lib/dates";
import type { OperationalAlert } from "../lib/alerts";
import {
  api,
  updateQuery,
  useData,
  Loading,
  ErrorMessage,
  Empty,
  initials,
  type AppContext,
  type AppState,
} from "./ui";
import {
  TransactionsView,
  TransactionDetailView,
  ReceiptsView,
  ReceiptDetailView,
} from "./records";
import { PeriodOverview } from "./overview";
import { FinancialOverviewView } from "./financial-overview";
import { GoalsView } from "./goals";
import { ReviewView } from "./review";
import { ConnectionsView, RulesView, SettingsView } from "./settings";
import { AdvancedView } from "./bookkeeping";

const navigation = [
  { path: "/", label: "Overview", icon: LayoutDashboard },
  { path: "/transactions", label: "Transactions", icon: ArrowLeftRight },
  { path: "/receipts", label: "Receipts", icon: ReceiptText },
  { path: "/review", label: "Review", icon: ListChecks },
  { path: "/goals", label: "Goals", icon: Target },
  { path: "/analysis", label: "Spending analysis", icon: TrendingUp },
  {
    path: "/connections",
    label: "Connections",
    icon: Landmark,
    group: "Manage",
  },
  { path: "/rules", label: "Rules", icon: SlidersHorizontal },
  { path: "/settings", label: "Settings", icon: Settings2 },
  { path: "/advanced", label: "Advanced", icon: BookOpen, group: "Ledger" },
];
export default function ExpenseApp() {
  const router = useRouter(),
    pathname = usePathname(),
    search = useSearchParams();
  const requestedMonths = Number(search.get("months") || 6);
  const [periodMonths, setPeriodMonths] = useState(
    Number.isInteger(requestedMonths) &&
      requestedMonths >= 1 &&
      requestedMonths <= 24
      ? requestedMonths
      : 6,
  );
  const [authenticated, setAuthenticated] = useState(false),
    [checking, setChecking] = useState(true),
    [needsSetup, setNeedsSetup] = useState(false);
  const [revision, setRevision] = useState(0),
    [selectedMonth, setMonth] = useState(() => {
      const requested = search.get("month");
      return requested && /^\d{4}-\d{2}$/.test(requested) ? requested : null;
    }),
    [currency, setCurrency] = useState("EUR"),
    [mobile, setMobile] = useState(false),
    [toast, setToast] = useState("");
  const [showPercentages, setShowPercentages] = useState(false);
  const sidebar = useRef<HTMLElement>(null);
  useDialogFocus(sidebar, () => setMobile(false), mobile);
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 781px)");
    const closeOnDesktop = () => {
      if (desktop.matches) setMobile(false);
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);
  const state = useData<AppState>(
    authenticated ? "state" : null,
    revision,
    30000,
  );
  const timeZone = state.data?.timeZone;
  useEffect(() => {
    if (timeZone) setMonth((value) => value ?? monthInTimeZone(timeZone));
  }, [timeZone]);
  const month = selectedMonth ?? monthInTimeZone(timeZone ?? DEFAULT_TIME_ZONE);
  const refresh = () => setRevision((value) => value + 1),
    navigate = (path: string) => {
      setMobile(false);
      const target = new URL(path, window.location.origin);
      if (
        ["/", "/six-month", "/transactions", "/analysis", "/goals"].includes(
          target.pathname,
        )
      ) {
        if (!target.searchParams.has("month"))
          target.searchParams.set("month", month);
        if (!target.searchParams.has("currency"))
          target.searchParams.set("currency", currency);
      }
      if (target.pathname === "/analysis" && !target.searchParams.has("months"))
        target.searchParams.set("months", String(periodMonths));
      router.push(`${target.pathname}${target.search}`);
    };
  useEffect(() => {
    api<{ authenticated: boolean; needsSetup: boolean }>("auth/status")
      .then((status) => {
        setAuthenticated(status.authenticated);
        setNeedsSetup(status.needsSetup);
        setChecking(false);
      })
      .catch(() => setChecking(false));
    const fn = () => {
      setMobile(false);
      setAuthenticated(false);
      router.replace("/login");
    };
    window.addEventListener("expenses:unauthorized", fn);
    return () => window.removeEventListener("expenses:unauthorized", fn);
  }, [router]);
  useEffect(() => {
    setShowPercentages(
      window.localStorage.getItem("expenses_show_percentages") === "true",
    );
    const saved = window.localStorage.getItem("expenses_currency");
    if (saved && /^[A-Z]{3}$/.test(saved)) setCurrency(saved);
    const period = Number(
      window.localStorage.getItem("expenses_period_months"),
    );
    if (
      !search.has("months") &&
      Number.isInteger(period) &&
      period >= 1 &&
      period <= 24
    )
      setPeriodMonths(period);
  }, []);
  useEffect(() => {
    window.localStorage.setItem("expenses_currency", currency);
  }, [currency]);
  useEffect(() => {
    if (search.get("month") && /^\d{4}-\d{2}$/.test(search.get("month")!))
      setMonth(search.get("month")!);
    if (search.get("currency") && /^[A-Z]{3}$/.test(search.get("currency")!))
      setCurrency(search.get("currency")!);
    const period = Number(search.get("months"));
    if (
      search.has("months") &&
      Number.isInteger(period) &&
      period >= 1 &&
      period <= 24
    ) {
      setPeriodMonths(period);
      window.localStorage.setItem("expenses_period_months", String(period));
    }
  }, [search]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(""), 5000);
    return () => clearTimeout(timer);
  }, [toast]);
  useEffect(() => {
    if (authenticated && ["/login", "/setup"].includes(pathname))
      router.replace("/");
  }, [authenticated, pathname, router]);
  if (checking)
    return (
      <div className="boot">
        <Brand />
        <Loading />
      </div>
    );
  if (!authenticated)
    return (
      <AuthScreen
        setup={needsSetup}
        onDone={() => {
          setAuthenticated(true);
          setNeedsSetup(false);
          refresh();
        }}
      />
    );
  if (!state.data)
    return (
      <div className="boot">
        <Brand />
        <ErrorMessage message={state.error} />
        {state.loading && <Loading />}
      </div>
    );
  function selectMonth(value: string) {
    setMonth(value);
    updateQuery({ month: value, from: "", to: "" }, true);
  }
  function selectCurrency(value: string) {
    setCurrency(value);
    updateQuery(
      {
        currency: value,
        ...(pathname.startsWith("/advanced/ledger") && value !== currency
          ? { account: "" }
          : {}),
      },
      true,
    );
  }
  const context: AppContext = {
    state: state.data,
    showPercentages,
    currency,
    month,
    revision,
    refresh,
    navigate,
    notify: setToast,
    setMonth: selectMonth,
  };
  const path = pathname.split("/").filter(Boolean),
    active = path[0] || "overview";
  const title =
    navigation.find((item) => item.path === `/${path[0] || ""}`)?.label ||
    "Overview";
  const reviewCount = Object.values(state.data.review).reduce(
    (a, b) => a + b,
    0,
  );
  const shiftMonth = (by: number) => {
    const d = new Date(`${month}-01T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + by);
    selectMonth(d.toISOString().slice(0, 7));
  };
  return (
    <div className="app-layout">
      {mobile && (
        <button
          className="sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setMobile(false)}
        />
      )}
      <aside
        ref={sidebar}
        id="application-navigation"
        className={`sidebar ${mobile ? "open" : ""}`}
        role={mobile ? "dialog" : undefined}
        aria-modal={mobile || undefined}
        aria-label="Navigation"
        tabIndex={-1}
      >
        <Brand />
        <button
          className="sidebar-close icon-button"
          onClick={() => setMobile(false)}
          aria-label="Close menu"
        >
          <X />
        </button>
        <nav>
          {navigation.map((item) => (
            <div key={item.path}>
              {item.group && (
                <div className="nav-group-label" aria-hidden="true">
                  {item.group}
                </div>
              )}
              <button
                className={`nav-item ${(item.path === "/" ? active === "overview" : pathname.startsWith(item.path)) ? "active" : ""}`}
                aria-current={
                  (
                    item.path === "/"
                      ? active === "overview"
                      : pathname.startsWith(item.path)
                  )
                    ? "page"
                    : undefined
                }
                onClick={() => navigate(item.path)}
              >
                <item.icon size={17} strokeWidth={1.8} />
                <span>{item.label}</span>
                {item.path === "/review" && reviewCount > 0 && (
                  <span className="nav-count">{reviewCount}</span>
                )}
              </button>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <label className="sidebar-currency">
            <span>Currency</span>
            <select
              aria-label="Currency"
              value={currency}
              onChange={(event) => selectCurrency(event.target.value)}
            >
              {[...new Set([...state.data.currencies, currency])].map(
                (code) => (
                  <option key={code}>{code}</option>
                ),
              )}
            </select>
          </label>
          <div className="owner">
            <span className="owner-avatar">{initials(state.data.owner)}</span>
            <span>
              <strong>{state.data.owner}</strong>
            </span>
            <button
              className="icon-button"
              aria-label="Sign out"
              onClick={async () => {
                await api("auth/logout", {});
                setMobile(false);
                setAuthenticated(false);
                router.push("/login");
              }}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      <div className="main-wrap" inert={mobile}>
        <main>
          <OperationalAlertBanner
            alerts={state.data.alerts || []}
            navigate={navigate}
          />
          <div className="page-heading">
            <div className="page-title">
              <button
                className="mobile-menu icon-button"
                aria-label="Open navigation"
                aria-expanded={mobile}
                aria-controls="application-navigation"
                onClick={() => setMobile(true)}
              >
                <Menu size={21} />
              </button>
              <h1>
                {active === "advanced"
                  ? "Advanced bookkeeping"
                  : path.length > 1
                    ? active === "receipts"
                      ? "Receipt details"
                      : "Transaction details"
                    : title}
              </h1>
            </div>
            {path.length <= 1 &&
              ["overview", "analysis", "goals", "transactions"].includes(
                active,
              ) && (
                <div className="page-controls">
                  {["overview", "analysis"].includes(active) && (
                    <button
                      className="button subtle amount-display-switch"
                      role="switch"
                      aria-checked={showPercentages}
                      onClick={() => {
                        const next = !showPercentages;
                        setShowPercentages(next);
                        window.localStorage.setItem(
                          "expenses_show_percentages",
                          String(next),
                        );
                      }}
                    >
                      <span
                        className="amount-display-track"
                        aria-hidden="true"
                      />
                      Show percentages
                    </button>
                  )}
                  {active === "analysis" && (
                    <select
                      aria-label="Period length"
                      value={periodMonths}
                      onChange={(e) => {
                        setPeriodMonths(Number(e.target.value));
                        window.localStorage.setItem(
                          "expenses_period_months",
                          e.target.value,
                        );
                        updateQuery({ months: e.target.value });
                      }}
                    >
                      {[
                        ...new Set([
                          1,
                          2,
                          3,
                          4,
                          5,
                          6,
                          7,
                          8,
                          9,
                          10,
                          11,
                          12,
                          18,
                          24,
                          periodMonths,
                        ]),
                      ]
                        .sort((a, b) => a - b)
                        .map((count) => (
                          <option key={count} value={count}>
                            {count === 1
                              ? "1 month"
                              : count === 12
                                ? "1 year"
                                : count === 24
                                  ? "2 years"
                                  : `${count} months`}
                          </option>
                        ))}
                    </select>
                  )}

                  {search.get("history") !== "true" && (
                    <div className="month-picker">
                      <button
                        aria-label="Previous month"
                        onClick={() => shiftMonth(-1)}
                      >
                        <ChevronLeft size={16} />
                      </button>
                      <ISODateInput
                        precision="month"
                        aria-label={
                          active === "analysis" ? "Period ending" : "Month"
                        }
                        value={month}
                        onChange={(e) =>
                          e.target.value && selectMonth(e.target.value)
                        }
                      />
                      <button
                        aria-label="Next month"
                        onClick={() => shiftMonth(1)}
                      >
                        <ChevronRight size={16} />
                      </button>
                    </div>
                  )}
                </div>
              )}
          </div>
          <ErrorMessage message={state.error} />
          {active === "overview" && (
            <FinancialOverviewView
              key={`${month}-${currency}`}
              context={context}
            />
          )}
          {active === "analysis" && (
            <PeriodOverview
              key={`${month}-${currency}-${periodMonths}`}
              context={context}
              months={periodMonths}
            />
          )}
          {active === "goals" && (
            <GoalsView key={`${month}-${currency}`} context={context} />
          )}
          {active === "transactions" &&
            (path[1] ? (
              <TransactionDetailView context={context} id={path[1]} />
            ) : (
              <TransactionsView context={context} />
            ))}
          {active === "receipts" &&
            (path[1] ? (
              <ReceiptDetailView key={path[1]} context={context} id={path[1]} />
            ) : (
              <ReceiptsView context={context} />
            ))}
          {active === "review" && <ReviewView context={context} />}
          {active === "connections" && <ConnectionsView context={context} />}
          {active === "rules" && <RulesView context={context} />}
          {active === "settings" && <SettingsView context={context} />}
          {active === "advanced" && (
            <AdvancedView
              key={`${currency}-${path[1] || "journal"}`}
              context={context}
              view={path[1] || "journal"}
            />
          )}
        </main>
      </div>
      <nav
        className={`mobile-nav ${mobile ? "drawer-open" : ""}`}
        aria-label="Mobile navigation"
        aria-hidden={mobile || undefined}
      >
        {navigation.slice(0, 4).map((item) => {
          const selected =
            item.path === "/"
              ? active === "overview"
              : pathname.startsWith(item.path);
          return (
            <button
              key={item.path}
              className={selected ? "active" : ""}
              aria-current={selected ? "page" : undefined}
              onClick={() => navigate(item.path)}
            >
              <span className="mobile-nav-icon">
                <item.icon size={21} />
                {item.path === "/review" && reviewCount > 0 && (
                  <span className="mobile-nav-badge" aria-hidden="true">
                    {reviewCount > 99 ? "99+" : reviewCount}
                  </span>
                )}
              </span>
              <span>{item.label}</span>
            </button>
          );
        })}
        <button
          className={
            [
              "connections",
              "rules",
              "settings",
              "goals",
              "analysis",
              "advanced",
            ].includes(active)
              ? "active"
              : ""
          }
          aria-expanded={mobile}
          aria-controls="application-navigation"
          onClick={() => setMobile(true)}
        >
          <Menu size={21} />
          <span>More</span>
        </button>
      </nav>
      {toast && (
        <div className="toast" role="status">
          <CheckCheck size={18} />
          {toast}
        </div>
      )}
    </div>
  );
}
function OperationalAlertBanner({
  alerts,
  navigate,
}: {
  alerts: OperationalAlert[];
  navigate: (path: string) => void;
}) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(false);

  const visible = alerts.filter(
    (alert) => alert.severity === "critical" || !dismissed.includes(alert.id),
  );
  if (visible.length === 0) return null;

  const top = visible[0];
  const restCount = visible.length - 1;
  const severityClass =
    top.severity === "critical"
      ? "critical"
      : top.severity === "warning"
        ? "warning"
        : "info";

  const dismiss = (id: string) => {
    setDismissed((prev) => (prev.includes(id) ? prev : [...prev, id]));
  };

  const renderIcon = (severity: OperationalAlert["severity"], size = 16) =>
    severity === "critical" ? (
      <AlertOctagon size={size} />
    ) : severity === "warning" ? (
      <AlertTriangle size={size} />
    ) : (
      <Info size={size} />
    );

  return (
    <section
      className={`alert-banner ${severityClass}${expanded ? " expanded" : ""}`}
      role={top.severity === "critical" ? "alert" : "status"}
      aria-label="Operational alerts"
    >
      <div className="alert-banner-main">
        <span className="alert-banner-icon" aria-hidden="true">
          {renderIcon(top.severity, 16)}
        </span>
        <div className="alert-banner-copy">
          <strong>{top.title}</strong>
          <span>{top.detail}</span>
        </div>
        <div className="alert-banner-actions">
          <button
            type="button"
            className="alert-banner-link"
            onClick={() => navigate(top.href)}
          >
            Open
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            className={`alert-banner-toggle${restCount ? "" : " alert-banner-toggle-detail"}`}
            aria-label={restCount ? undefined : "Alert details"}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {restCount > 0 && `+${restCount} more`}
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          {top.severity !== "critical" && (
            <button
              type="button"
              className="alert-banner-dismiss"
              aria-label={`Dismiss ${top.title}`}
              onClick={() => dismiss(top.id)}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      {expanded && restCount > 0 && (
        <ul className="alert-banner-list">
          {visible.slice(1).map((alert) => (
            <li
              key={alert.id}
              className={`alert-banner-item ${alert.severity}`}
            >
              <span className="alert-banner-icon" aria-hidden="true">
                {renderIcon(alert.severity, 14)}
              </span>
              <div className="alert-banner-copy">
                <strong>{alert.title}</strong>
                <span>{alert.detail}</span>
              </div>
              <div className="alert-banner-actions">
                <button
                  type="button"
                  className="alert-banner-link"
                  onClick={() => navigate(alert.href)}
                >
                  Open
                  <ArrowRight size={13} />
                </button>
                {alert.severity !== "critical" && (
                  <button
                    type="button"
                    className="alert-banner-dismiss"
                    aria-label={`Dismiss ${alert.title}`}
                    onClick={() => dismiss(alert.id)}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Brand() {
  return (
    <div className="brand">
      <span>
        <WalletCards size={16} strokeWidth={2} />
      </span>
      <strong>Expenses</strong>
    </div>
  );
}
function AuthScreen({ setup, onDone }: { setup: boolean; onDone: () => void }) {
  const search = useSearchParams();
  const [token, setToken] = useState(""),
    [password, setPassword] = useState(""),
    [confirm, setConfirm] = useState(""),
    [name, setName] = useState(""),
    [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const value = search.get("token");
    if (value) {
      setToken(value);
      window.history.replaceState(null, "", "/setup");
    }
  }, [search]);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (setup && password !== confirm) {
      setError("The passwords do not match.");
      return;
    }
    setBusy(true);
    try {
      await api(
        setup ? "auth/setup" : "auth/login",
        setup ? { name, password, token } : { password },
      );
      onDone();
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="auth-page">
      <div className="auth-form-wrap">
        <div className="auth-brand">
          <Brand />
        </div>
        <form onSubmit={submit} className="auth-form">
          <h1>{setup ? "Create account" : "Sign in"}</h1>
          <ErrorMessage message={error} />
          {setup && !token && (
            <div className="notice">
              <CircleHelp size={18} />
              <span>
                Run <code>npm run setup</code> in the project folder and open
                the setup link it prints.
              </span>
            </div>
          )}
          {setup && (
            <label>
              Your name
              <input
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={80}
                placeholder="Your name"
              />
            </label>
          )}
          <label>
            Password
            <input
              type="password"
              autoComplete={setup ? "new-password" : "current-password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={setup ? 12 : undefined}
              maxLength={256}
              placeholder={
                setup ? "At least 12 characters" : "Enter your password"
              }
            />
          </label>
          {setup && (
            <label>
              Confirm password
              <input
                type="password"
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                required
                minLength={12}
              />
            </label>
          )}
          <button
            className="button primary wide"
            disabled={busy || (setup && !token)}
          >
            {busy ? "Submitting…" : setup ? "Create account" : "Sign in"}
            <ArrowUpRight size={17} />
          </button>
        </form>
      </div>
    </div>
  );
}
