# Personal expenses guide

Setup, integrations, receipt handling, reporting, and maintenance for Personal expenses. See the [project overview](README.md) for a summary of the application.

## Contents

- [Getting started](#getting-started)
- [Running with Docker](#running-with-docker)
- [MCP access](#mcp-access)
- [Tailscale access](#tailscale-access)
- [Reverse proxy and bank connection](#reverse-proxy-and-bank-connection)
- [Investment and pension contributions](#investment-and-pension-contributions)
- [Import receipts](#import-receipts)
- [Import Amazon.de invoices](#import-amazonde-invoices)
- [Automatically import Lidl Plus receipts](#automatically-import-lidl-plus-receipts)
- [Receive forwarded receipts at a free address](#receive-forwarded-receipts-at-a-free-address)
- [Classification and reporting](#classification-and-reporting)
- [Back up and restore](#back-up-and-restore)
- [Checks](#checks)
- [Structure](#structure)

## Getting started

The application defaults to **127.0.0.1:4317**. Set `HOST=0.0.0.0` in `.env.local` to listen on all IPv4 interfaces for LAN or remote proxy access. PostgreSQL listens on **127.0.0.1:54329**. The worker runs alongside the web application.

Prerequisites: Node 22.13 or newer, npm, and Docker (or Colima on macOS). The runner can use Docker inside Colima if its host socket is unavailable.

From the repository root, install dependencies and create your private configuration:

```sh
npm ci
cp .env.example .env.local
```

Set `POSTGRES_PASSWORD` and the matching password in `DATABASE_URL`. Set `ENCRYPTION_KEY` to 64 hexadecimal characters and both `OWNER_SETUP_TOKEN` and `INBOUND_EMAIL_TOKEN` to independent random tokens of at least 24 characters. The app refuses to start with the `.env.example` placeholders or with the same value for both tokens. Generate each secret separately with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Keep `ENCRYPTION_KEY` stable: existing encrypted data and backups depend on it. Banking variables can remain empty until you configure the connection. Then build and start the app:

```sh
npm run build
npm start
```

`npm start` checks the database, starts its Compose container if needed, applies migrations, and starts both the web app and worker. Keep it running; Ctrl+C stops the app and worker. PostgreSQL retains data in the `expenses-db` Docker volume. `npm run dev` runs the same services with development reloads for the web app; restart it after worker changes.

To keep the app running after closing your terminal, use `npm run start:background`. Its private log is `.data/app.log`. Stop this managed background instance with `npm run stop`. This starts it on demand; no login/startup service is installed.

On first use, run the following in a second terminal:

```sh
npm run setup
```

Open the **setup link** it prints and choose your name and a password of at least 12 characters. The setup token is consumed logically by the creation of the single owner account; it cannot create a second owner. The app removes the token from the address bar. Sign in separately on your phone once the HTTPS proxy or Tailscale access is ready. There is no default password or demo data in your database.

Configuration lives in the ignored `.env.local`. Store the Enable Banking signing key outside the repository, for example at `~/.config/expenses/enable-banking.pem`, with owner-only permissions. Secrets are never sent to the browser, except the inbound email token when you explicitly reveal it in Settings. `.env.example` documents the variables for another installation; generate independent random secrets and keep the encryption key stable.

## Running with Docker

Copy `.env.example` to `.env.local` and generate the secrets described above. Use a random hexadecimal `POSTGRES_PASSWORD` so it is safe to embed in the database URL. Configure `APP_URL`, `ACCESS_URL`, and optional integration credentials for your installation.

The container runs the web app and worker together, applies migrations, and connects to the separate PostgreSQL service.

For an existing local installation, stop the local app first, retain its encryption key and database credentials, and copy its `.data` contents into the `expenses-data` volume before starting the container. Reusing the database alone does not copy the original receipt and email files.

Start both services with:

```sh
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml pull
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml up -d
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml exec app npm run setup
```

Open the printed setup link to create the owner account. The app listens on `127.0.0.1:4317` on the host; use an HTTPS reverse proxy for remote access. The Compose override supplies the internal database URL and stores original documents, OCR cache, and browser state in the `expenses-data` volume. PostgreSQL keeps the existing `expenses-db` volume. Keep both volumes when updating; `docker compose down -v` removes their data.

To update, repeat the `pull` and `up -d` commands. Set `EXPENSES_IMAGE=ghcr.io/v3rm0n/expenses:sha-<full-commit-sha>` in `.env.local` to select a particular published commit instead of `latest`.

Bank signing keys must be mounted separately, read-only, and `ENABLE_BANKING_PRIVATE_KEY_PATH` must point to their path inside the container. If the GHCR package is private, authenticate with `docker login ghcr.io` before pulling. The image includes the backup and restore commands. See [Back up and restore](#back-up-and-restore) for the recovery procedure.

Build and run a local image with:

```sh
docker build -t expenses:local .
EXPENSES_IMAGE=expenses:local docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml up -d
```

The publishing workflow runs the regression checks on pull requests, pushes to `main`, and manual runs. Both platform builds wait for every check to pass before uploading any image layers. Pull requests run the checks only. The publishing jobs use the repository's `GITHUB_TOKEN` with package write permission. Build inputs exclude local environment files, signing keys, documents, backups, and Git history. [GitHub Actions workflow](.github/workflows/container.yml)

## MCP access

Set `EXPENSES_MCP_TOKEN` in `.env.local` for read-only access or `EXPENSES_MCP_WRITE_TOKEN` for owner access. Generate a separate secret for each with `openssl rand -hex 32`. Restart the app after changing its environment. With Docker, recreate the app container. Leaving both values empty disables the endpoint.

Configure your MCP client to use [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http) at `http://127.0.0.1:4317/api/mcp` with `Authorization: Bearer <token>`. Use your client's secret store or environment-variable support. For a remote installation, connect through a private SSH tunnel or an HTTPS proxy that forwards the authorization header. A proxy that requires interactive sign-in needs a separate way to authenticate the MCP client.

| Tool                    | What it returns                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `list_transactions`     | Paginated transactions with date, search, currency, category, kind, and booking-status filters.                        |
| `get_spending_overview` | Booked spending, income, net cash flow, category totals, top merchants, and trends for 1 to 24 months in one currency. |
| `list_receipts`         | Paginated receipt summaries searchable by date, retailer, merchant, and receipt item.                                  |
| `get_receipt`           | Purchase details and itemized amounts for a receipt ID from `list_receipts`.                                           |

An owner token enables the full tool catalog. This covers cash transactions, classification and rules, receipt uploads and corrections, payment linking, journals, budgets, recurring charges, bank and Lidl imports, CSV and document downloads, backups, and owner settings. MCP uses the same server-side validation as the UI. Tools expose their input schemas through `tools/list`. For example, create a cash payment with `create_cash_transaction` and arguments like these:

```json
{
  "body": {
    "merchant": "Example shop",
    "date": "2026-10-10",
    "amount": "12.50",
    "currency": "EUR",
    "category": "groceries",
    "idempotencyKey": "b1d597a2-7f2c-4c33-9dad-4ee7a476fabc"
  }
}
```

Report amounts use integer minor units. For example, `1250` in EUR is €12.50. Most writes take major currency units as decimal strings. The spending plan takes integer minor units. Use a fresh idempotency key for each new cash transaction or manual journal, and reuse it if retrying the same creation. `upload_receipts` takes base64-encoded files with their original filenames. Download tools return embedded resources.

Bank consent starts with `connect_bank`. Open the returned address in a browser signed into Expenses to finish consent with the bank. Amazon invoice files can be collected through Amazon’s browser flow and sent to `upload_receipts`. The MCP bearer token is the client's sign-in credential. Browser account setup, sign-in, and sign-out are separate from that token. To revoke either MCP credential, clear or replace it and reload the app's environment.

## Tailscale access

Set `HOST=0.0.0.0` and configure `ACCESS_URL=http://your-machine.your-tailnet.ts.net:4317` in `.env.local` so setup links and browser origin validation support your machine’s Tailscale address. `APP_URL` and the bank callback remain the public HTTPS address.

Connect the other device to your tailnet, then open the setup link from `npm run setup`. The application requires its owner login and also accepts connections on the LAN. Cash-entry identifiers support browsers using this HTTP address. Keep Tailscale Serve forwarding disabled on port 4317: it reserves the port and prevents the app from binding to all interfaces. Existing Tailscale services on other ports are independent.

## Reverse proxy and bank connection

Set `APP_URL` to your public HTTPS origin, such as **https://expenses.example.com**, and proxy it to the app on port 4317. If the proxy runs on another machine, set `HOST=0.0.0.0` and use the app machine’s LAN address; a DHCP reservation keeps it stable. Set `ENABLE_BANKING_REDIRECT_URL` to **https://expenses.example.com/callback** and register the same callback with Enable Banking. Proxy the entire application, including `/api/*` and `/callback`.

Preserve the host and overwrite forwarded headers with the real client information. An nginx example inside your HTTPS server block:

```nginx
location / {
    proxy_pass http://127.0.0.1:4317;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;
    client_max_body_size 100m;
    proxy_read_timeout 120s;
}
```

`TRUST_PROXY=true` lets the app use the client information supplied by your HTTPS reverse proxy. HTTPS forwarded requests receive Secure, HttpOnly, SameSite=Lax session cookies. Mutations check the browser origin. LHV and SEB require the real client IP for an online manual bank refresh. Scheduled imports do not invent online-user headers.

Open the public HTTPS address, sign in, and select a bank in **Connections**. LHV Pank, SEB, and Revolut are available in the Estonia catalogue. Revolut is also listed in Lithuania; choose the country appropriate to your account. Complete consent in the bank’s own interface. Configure `ENABLE_BANKING_APP_ID` and `ENABLE_BANKING_PRIVATE_KEY_PATH` in `.env.local` using your production application with AIS access. The API integration follows the [Enable Banking reference](https://enablebanking.com/docs/api/reference/).

Your Enable Banking personal application must have every intended account linked, including Revolut wallets. Reconnect after adding linked accounts or renewing consent. Account identities include the stable bank identification hash and currency; a shared IBAN does not collapse currency wallets. Existing history survives reconnection. Accounts omitted from renewed consent retain their history but stop synchronizing. Check **Connections** for each wallet's last successful import and the **Missing from consent** label. Reconnect with the missing wallets selected to resume imports.

The first synchronization requests the longest available history. Later imports fetch an overlapping 14-day window, follow every continuation page, and commit an account checkpoint only after its complete result is imported. If a bank revision would invalidate a receipt link or manual correction, the previous payment stays in effect. Open the flagged payment in **Review** to compare the bank's new amount with the saved payment. Daily scheduling and durable retries run in the worker. Actual historical availability and consent duration depend on the bank. The UI shows expiry, last successful import, errors, and manual refresh. Disconnect requests deletion of the Enable Banking session; the provider closes the bank consent where supported.

## Double-entry accounting

Every booked transaction creates a journal with equal debits and credits in its currency. Pending and superseded transactions have no postings. The migration converts existing booked history automatically, retaining transaction identities, receipt links, and category splits. Database triggers keep journals synchronized when imports, classifications, receipt splits, or cash entries change. Spending reports read the balanced journal; receipts remain supporting documents and do not create an extra expense.

A purchase debits its expense categories and credits the paying bank or cash account; a refund reverses these postings. Income debits the receiving account and credits Income. ATM withdrawals debit the shared cash account and credit the bank account. Each side of an imported own-account transfer posts against Transfer clearing, so importing both sides clears the movement without counting either bank balance twice. An unmatched transfer stays in clearing. Currencies remain separate, including currency exchanges; the app does not translate currencies or calculate exchange gains and losses.

**Advanced → Accounts** shows account balances and total posted debits and credits for the selected currency across all recorded history. **Journal postings** in a transaction shows its debits and credits. Historical balances start at zero: bank-supplied balance snapshots are not used to invent historical opening balances. Use **Edit opening balance** to enter the balance at the beginning of a date on or before the first recorded movement in that account; it posts against Opening balances equity. Saving a replacement adjusts the opening journal, and entering zero removes it. If you change the import period or import earlier history, review opening balances to avoid omitting or counting those movements twice.

Investment and pension transfers debit asset accounts rather than expenses. Their balances equal opening balances plus contributions minus withdrawals, assuming no change in value. When the destination IBAN belongs to an account already tracked in the app, the movement uses Transfer clearing so its imported receiving side supplies the asset balance without duplicating it. No market valuation, interest, dividends, or trading gains are inferred. Existing contribution reports keep their current cash-flow meaning.

The original transaction and allocation tables retain imported data and classification inputs. The accounting tables are `ledger_accounts`, `journal_entries`, and `journal_postings`; positive posting amounts are debits and negative amounts are credits, with explicit generated debit and credit columns. Foreign keys prohibit mixed-currency journals, and deferred database constraints reject missing or unbalanced journals at commit. Corrections replace postings atomically while retaining the source transaction; this is an editable personal ledger rather than a locked accounting-period system.

Authenticated endpoints: `GET /api/accounting/trial-balance?currency=EUR&through=2026-01-31` (the date is optional), `GET /api/accounting/transactions/:id`, and `POST /api/accounting/opening-balance` with `{ "accountId": "ledger-account-uuid", "amount": "1000.00", "date": "2026-01-01" }`. Run `npm run test:accounting` for migration, balancing, corrections, opening balances, transfers, cash, and currency regression checks in an isolated database.

## Advanced bookkeeping

The **Advanced** menu provides a separate workspace for the full ledger. Select the currency in the page header; every journal and account uses a single currency.

- **Journal** lists imported, opening, and manual entries. Filter by dates, source, description, reference, or notes, and open an entry to inspect its postings. **New journal entry** accepts a date, description, reference, notes, and 2–100 account lines. Each line has a positive debit or credit and an optional memo. Debits and credits must match exactly before posting. Manual journals can be edited or deleted; version checks prevent overwriting another edit, and retrying a submitted form does not create a duplicate. Imported journals are inspected here and corrected through their source transaction; opening entries are managed in Accounts.
- **General ledger** shows one account's dated postings, period debits and credits, opening balance from earlier history, running balances, and closing balance. Running balances and totals cover the entire period even when the result spans multiple pages. Click an account in another view to open its ledger, or click a posting to inspect its journal.
- **Trial balance** shows each account's net debit or credit balance through a chosen date, with equal column totals. These are net balances, distinct from the total posted debits and credits shown in Accounts.
- **Accounts** lets you add assets, liabilities, equity, income, and expense accounts. User-entered account codes are unique within each currency. Existing bank, cash, category, and system accounts remain available for manual postings. Asset opening balances can be entered here.
- **Financial statements** shows income, expenses, and net income for a period, plus assets, liabilities, equity, and accumulated earnings through its end date. The balance sheet includes earlier history; accumulated earnings include the net balance of income and expense accounts that has not been closed into equity.

Advanced reports include manual journals alongside imported transactions and opening entries. Manual journals do not create bank transactions or receipt payments, so the regular expense Overview and Transactions screens retain their bank-and-receipt reporting scope. Manual expense or income accounts can be used without attaching a spending category.

Additional authenticated endpoints: `GET/POST /api/accounting/journals`, `GET/POST/DELETE /api/accounting/journals/:id`, `POST /api/accounting/accounts`, `GET /api/accounting/general-ledger?account=:id&from=2026-01-01&to=2026-01-31`, and `GET /api/accounting/statements?currency=EUR&from=2026-01-01&to=2026-01-31`. Manual journal creation takes `currency`, `date`, `description`, optional `reference` and `notes`, an `idempotencyKey` UUID, and `postings` with `accountId`, `debit`, `credit`, and optional `memo`. Amounts are decimal currency values. Updates take the entry's current `version` instead of an idempotency key; deletion takes `{ "version": 1 }`.

## Investment and pension contributions

Outgoing transfers to investment accounts and pension providers are recorded separately from spending. **Goals** shows monthly and annual contribution progress, money returned, year-to-date contribution history, totals from imported history through the selected month, and a monthly table. Overview keeps a compact progress summary, including goals with no contributions yet. Each currency stays separate. These totals describe bank transfers, not investment values or pension balances. Net cash flow includes contributions and money returned; spending charts and receipt coverage exclude them.

Outgoing Lightyear, Interactive Brokers, and Tuleva payments are recognized as investment transfers. Pensionikeskus payments and explicitly labeled pension contributions are recognized as pension contributions. Investment-account labels can also identify a contribution. Incoming payments with both a recognized investment or pension indicator and withdrawal evidence such as `withdrawal`, `väljamakse`, or `redemption` count as money returned. Salary and payroll wording blocks automatic withdrawal recognition. Merchant spending rules leave recognized withdrawals and salaries in their original payment types.

Open the transaction and use **Payment type** to correct it. An incoming payment marked **Investment transfer** or **Pension contribution** reduces net contributions of that type. Choose **Income** or **Transfer between my accounts** for payments that belong in those groups. Manual corrections survive reimports. To handle recurring cases, create a merchant or description rule for **Investment transfers** or **Pension contributions** and preview the matches before applying it to history.

## Import receipts

Export or share receipts from Rimi, Partnerkaart/Selver, Coop, Lidl, Wolt, or Amazon.de, then upload them in **Receipts**. Supported originals: PDF, PNG, JPEG, CSV, TXT, and forwarded `.eml` email files. CSV attachments also import through the email bridge. There is a 15 MB limit per receipt, 20 MB per email, 20 files per batch, and 100 MB per batch. PDFs allow at most 20 pages. Digital PDFs use their text layer; images and scanned PDFs use local English/Estonian OCR. On first image import the OCR engine downloads language models, then caches them locally. Receipt documents themselves stay on this machine.

Source profiles detect retailer, purchase date, receipt number, product lines, quantities, discounts, deposits, totals, and card/cash tender lines where the export exposes them. Item amounts must reconcile exactly with the total before automatic matching. Unknown layouts, unreadable originals, missing dates, and discrepancies enter **Review**. The editor lets you correct metadata and lines, choose product categories, and remember product mappings.

Rimi's image-only digital receipt layout is supported: wrapped product names, quantity/unit-price rows, `Allah.` discounts with the printed `Uus hind`, and `ARVE NR` receipt numbers. Product amounts include their discounts. Redeemed Rimi loyalty money reduces product amounts proportionally while preserving container deposits; repeated discount summaries and loyalty balances are excluded. The parser handles spaced decimals and common OCR label errors. A single misread price digit can be recovered from an integer quantity and unit price only when the full basket reconciles. A damaged total can be recovered only when both printed card-payment copies and the basket agree. Unresolved discrepancies remain in Review. Scanned-PDF and MIME-attachment regression tests use synthetic receipts.

Selver/Partnerkaart digital PDF receipts are supported: product quantities, unit-price and discounted line-total columns, repeated products, campaign savings summaries, card/PartnerÄpp and cash payments, and redeemed bonus money. Printed totals, the basket, and tenders must reconcile before bank matching. Bonus money reduces the amount to match while preserving bottle deposits. PDF and CSV exports of the same receipt share duplicate detection.

Selver/Partnerkaart semicolon CSV exports are supported, including UTF-8 BOMs, quoted fields, comma decimal amounts, fractional quantities, and repeated product rows. The basket total is kept separate from the VAT summary, `PARTNERAPP` is recognized as a card payment, and receipt identity comes from the `TŠEKK;KUUPÄEV;AEG;KASSA` footer. Redeemed `BOONUSRAHA` reduces the receipt total and is distributed proportionally across product amounts using exact cents, preserving bottle deposits. The original basket must reconcile with card, cash, and bonus payments before this reduction; bank matching uses the amount paid after bonus redemption. The original file retains the printed amounts. Quantities retain the exported value; the file does not specify their units. The supplied Selver export reconciles 17 product lines to €54.07. Basket and payment discrepancies enter Review.

Automatically match only a unique booked payment with the same currency, merchant, exact amount, and booking date from one day before to seven days after the purchase. Receipts paid wholly or partly in cash are not matched to card payments automatically. Pending bank payments appear in the manual link dropdown with a Pending label. An explicit link reserves the receipt amount without adding pending payments to spending totals; the receipt shows that it is waiting for booking. When a unique pending-to-booked match exists in both directions, receipt links and manual categories move to the booked payment. Ambiguous matches keep the pending association for review. Competing identical payments stay for review. Manual links support split payments while enforcing both receipt and transaction limits. A receipt adds a cash purchase or refund to the ledger when you explicitly record it. Recording cash again after a receipt changes tops up its cash payment, and unlinking that cash payment removes it; deleting the receipt keeps it as a recorded payment. Uploading a receipt does not add another expense to an existing bank payment.

SEB repeats its pending list on every history page; this is handled without multiplying payments. Per-page counts preserve genuinely identical purchases returned together. For every bank, after the complete history fetch succeeds, the current pending snapshot retires pending payments it no longer lists within the sync window, and those more than 30 days before it, including payments that have since booked under another identity, changed amount, or been released. Pending payments with receipt links, manual corrections, receipt choices, or the one-off flag are protected until they settle. Only a newly booked payment settles a pending one, so an overlapping sync cannot move a newer identical pending payment's receipt or category to an older booking. Held card authorizations count as pending; cancelled, rejected, and scheduled entries are not imported. Each account of a connection imports independently, so one failing account does not stop the others.

Original-file hashes prevent repeat uploads. Receipt number/date/merchant/currency identities also detect the same receipt in different exports. A conflicting total goes to review. Originals remain available behind owner authentication.

Lidl PNG receipts use local OCR and a dedicated product-code/quantity/price parser. Explicit discounts are separate lines; repeated `Lõpphind`, VAT, and card-terminal details are excluded. Product amounts, discount summaries, and card/cash totals must reconcile. The supplied image reconciles 13 products and four discounts to €21.00.

Wolt email receipts are supported, including separate food and delivery PDFs, wrapped product names, promotional discounts, courier tips, and service fees. The order ID and full total from the email associate the originals; automatic matching waits until the documents reconcile to that full amount and a unique Wolt bank payment. Restaurant items and fees use the Restaurants category. Standalone Wolt PDFs can be reviewed and linked manually; without the full email order total they do not automatically match a partial invoice to a bank payment.

Maxima digital PDFs are supported, including unit prices multiplied by quantities, wrapped names, repeated bottle deposits, product discounts, and card/cash payments. VAT, earned loyalty money, and repeated footer discount details are excluded from the basket. Product amounts, discount summaries, and payments must reconcile; damaged receipts enter Review. The supplied PDF reconciles eight products and one discount to €11.95. Maxima is available in upload, filter, and manual review selectors, and unique Maxima bank payments use the standard receipt matching rules.

Coop digital PDFs with the `Toode Kogus Kokku` table are supported, including fractional quantities, repeated deposit rows, wrapped names, and separate card/cash payments. The header `Summa`, basket `Kokku`, product sum, and payments must reconcile; VAT and loyalty-card details are excluded. Coop, Konsum, and Maksimarket bank merchant names are recognised for unique payment matching. The supplied Coop PDF reconciles five lines to €5.67 (€5.47 groceries and €0.20 deposits). The automated fixtures are synthetic. Lidl also supports authenticated automatic imports through its Estonia website; other retailers use app/web exports and email ingestion. Link-only retailer emails stay in Review and require an exported receipt. Some receipt layouts will initially need correction.

## Import Amazon.de invoices

For a personal Amazon.de account, open **Settings → Amazon.de invoices**, choose an order period, and drag **Download Amazon invoices** to your bookmarks bar. Open the linked English Amazon order history, sign in, then click the saved shortcut. It follows every order-history page and downloads all available invoice PDFs as one `.amazon.json` pack. Replace the saved shortcut after changing the period. Import the pack in Settings or Receipts; individual Amazon PDFs can also be uploaded. Each pack allows 300 invoices, 15 MB per PDF, 50 MB of PDFs, and 70 MB of JSON.

The shortcut runs in your signed-in Amazon browser session. Credentials and cookies are never sent to Expenses. German and English invoice layouts parse product amounts, delivery charges, discounts, invoice dates, order IDs, and credit notes. Delivery charges keep their own Shipping category; a discount that covers delivery cancels it first, and other discounts are distributed across product categories. Separate charges match individual invoices; complete order packs can match a combined charge only when every invoice reconciles and the payment is unique within all invoice date windows. Repeated imports deduplicate originals and retain manual categories. Unavailable invoices, unsupported seller layouts, and ambiguous payments remain available for review.

## Automatically import Lidl Plus receipts

Install the Chromium browser once with `npx playwright install chromium`, then open **Settings → Lidl Plus receipts**. Enter your Lidl Estonia email and password and enable **Import receipts daily**. Saving queues the first import; **Import now** queues another check. Restart the worker after installing this update.

The worker signs in through `www.lidl.ee` and its `accounts.lidl.com` login, then reads the website's digital-receipt history, following every page. Credentials and reusable browser sessions are encrypted with your existing `ENCRYPTION_KEY`; they are never returned to the browser or placed in queue jobs. The printed receipt HTML is converted to plain text and stored as an owner-only original, without loading retailer scripts or images. Receipts use the existing parser, reconciliation, review, categorization, duplicate detection, and payment matching. Imports do not create additional bank expenses.

Imported retailer receipt IDs prevent repeated downloads. Receipts deleted by Lidl or dated before the import start date are remembered and skipped; moving the start date earlier fetches the skipped ones again. A receipt whose printed total differs from Lidl's purchase history is imported and waits in Review rather than stopping the import. Partial failures retain completed receipts and retry the remaining history. Import activity and the connection show errors and last success. Pausing daily imports retains credentials; **Disconnect** removes credentials and session while retaining receipts. The connection uses Lidl's website endpoints, which may change, and sign-in may require interactive verification; failures are reported instead of being treated as an empty history. Only Estonia's printed HTML receipts are currently supported.

For local setup, optionally put `LIDL_USERNAME` and `LIDL_PASSWORD` in your ignored `.env.local`, then run `npm run lidl:connect`. This encrypts the connection in the database and runs an initial import. Remove those two variables afterward. If Lidl requires verification, run `npm run lidl:connect -- --interactive` and complete sign-in in the Chromium window; this can reuse the credentials saved in Settings. If using an existing Chromium installation, set `LIDL_BROWSER_EXECUTABLE_PATH` to its executable path. Do not place account credentials in `.env.example` or source code.

## Receive forwarded receipts at a free address

The included [Cloudflare email bridge](integrations/cloudflare/README.md) receives forwarded receipts for a domain using Cloudflare nameservers. Use a dedicated subdomain, such as `receipts.example.com`, and an address such as **receipts@receipts.example.com**. This preserves the root domain’s existing mail delivery.

Cloudflare Email Routing is a managed inbound service, not a mailbox you must maintain. Its Email Worker stores original MIME messages in KV and posts them to `/api/inbound/email` using an independent bearer token. It retries every 15 minutes and retains undelivered messages for seven days while the local machine is offline. Email Routing is free; Worker/KV usage must stay within the [current free plan limits](https://developers.cloudflare.com/email-service/platform/pricing/). Deploy the Worker and configure the routing rule using the bridge instructions. Set `ALLOWED_SENDERS` in the Worker to the addresses you forward from, so strangers who learn the address cannot add receipts.

Settings always shows the Received email section. A delivered email appears even if its content cannot be parsed. If no email appears there, check the Cloudflare routing rule, Worker logs, and pending `email:` keys in KV; a buffered message will be retried every 15 minutes.

To set up Gmail forwarding, add your receipt address in Gmail’s forwarding settings. Google sends a confirmation email to that address. Open **Settings → Received email → Open message** to read it, copy the confirmation code, or open the Gmail confirmation link. Then return to Gmail to enable forwarding or create a receipt filter. Forwarding confirmations have a separate `verification` status and do not create receipts. Previously received messages in Review can also be opened. Message bodies are displayed as plain text without loading remote images.

Email ingestion preserves the raw message, extracts supported attachments or a readable receipt body, and queues receipt processing separately. Message viewing, raw email downloads, and retries are available in Settings.

## Classification and reporting

Amounts are integer currency minor units, including zero- and three-decimal currencies. Each currency has its own view. Choose the currency and month in the app. `APP_TIMEZONE` defaults to `Europe/Tallinn` and controls timestamps, date defaults, Review shortcuts and pending-payment windows. Calendar dates such as a receipt's purchase date stay the same when you travel. Enter dates as `YYYY-MM-DD` and months as `YYYY-MM`.

Expense totals include booked bank and recorded cash purchases, with refunds subtracted. Pending transactions, own-account transfers, and ATM withdrawals do not count as spending. A withdrawal remains unallocated cash until actual cash purchases are recorded. Own-account transfer detection uses known account IBANs; inspect older payments after connecting additional banks and correct ambiguous types. Incoming payments without a recognized transfer, withdrawal, or refund indicator generally start as income. Use the payment editor to correct unmarked refunds.

New bank imports learn a merchant's category from consistent, single-category manual corrections for the same merchant, payment type, and currency. Conflicting or split corrections disable this inference; explicit rules and receipt breakdowns take precedence. Only owner corrections teach the app, so inferred results do not reinforce themselves. New imports also inherit a receipt exemption when explicit receipt decisions for that merchant consistently say no receipt is needed. Conflicting receipt decisions leave new payments requiring a receipt. Reimports preserve each payment's existing receipt choice.

Manual transaction categories take precedence. Cash payments recorded from a receipt use its validated product split. Other automatic entries use your merchant/description rules or categories remembered with **Apply category to similar transactions**, whichever was saved most recently, then validated receipt product splits, then merchant/MCC fallback. Receipt splits apportion category cents across all linked payments. Use **Rules → Apply to history** to repair earlier automatic entries, including cash refunds previously classified as income. This recalculates all automatic entries and preserves manual corrections. Review flags payment types that conflict with their amount or linked receipt. **Rules** lists remembered categories and can delete them. Product rule changes restore each receipt item's parser category when no rule matches it. Product mappings and product rules improve receipt categories. Create prioritized rules, preview matches, and choose whether to apply them to existing automatic entries. Corrections are audited and are retained across reimports. Merchant/MCC/product inference is transparent and deliberately leaves unknown cases uncategorized.

Overview focuses on one calendar month: remaining spending allowance, actual surplus before and after contributions, estimated month-end spending, goal progress, categories needing attention, unpaid commitments, a cash check before payday, and a compact six-month surplus trend. Its data alerts cover uncategorized spending, pending payments, unallocated cash, and stale bank syncs. Receipt coverage is on Receipts; the complete transaction list is on Transactions.

**Goals** contains the spending plan for the selected month and currency. Enter expected take-home income, an optional living-expense cap, a cash buffer, monthly and annual investment and pension targets, category limits, bills, and optionally a booked cash balance and next payday. An unsaved month automatically uses the latest earlier saved plan in the same currency. Overview applies the inherited plan immediately and identifies its source month. Bills inherit their schedule and matching rules. Each new month resets their status to Unpaid and clears payment links and rejections. Manual cash balance and payday start blank. Annual targets are shared by all months in the selected year and currency. Review the inherited amounts and save to set the plan for this month. **Copy previous month** replaces the draft using the immediately preceding month's saved plan and keeps the selected year's annual targets. Save the draft to apply that copy. Plans are stored in the database and included in backups.

For the current or a future month, the remaining allowance starts with the greater of expected income and income received, or uses received income alone if there is no expectation. Subtract the buffer, the contribution reserve, booked living expenses, outgoing pending expenses, and unpaid bills. The contribution reserve covers net booked and pending contributions plus any amount still needed to meet the targets. An explicit spending cap can further lower the amount available for living expenses. With no income basis, a configured cap provides budget headroom. The annual catch-up calculation divides the amount needed at the start of the selected month across the remaining months of the year.

**Bills and recurring commitments** support monthly, quarterly and yearly schedules. Set the first due month for a quarterly or yearly bill. The bill keeps that schedule when you copy the plan and only reserves money in months when it is due. Bills can match existing payments automatically while their saved status is **Unpaid**. Enter **Match merchant**, **Match pattern**, or both. Merchant matching uses the original or grouped merchant name. The pattern is literal text searched in the merchant and description. If both fields are set the payment must satisfy both. Matching looks at outgoing expenses in the selected currency and month, prefers booked payments over pending ones, and uses each payment at most once for automatic matching. Pending matching is available for the current month. An auto-booked bill uses the actual payment amount in the forecast.

Use **View payment** to verify the result. Select **Reject match** to exclude an incorrect suggestion or choose the correct transaction under **Linked payment**, then save. Uncertain matches leave the bill reserved until you confirm a payment. A link to a pending payment follows it when it settles. If you manually mark a bill **Booked in app**, also link its payment so the forecast can identify the amount to exclude from daily spending pace.

Overview shows the month-end forecast from the third day of the current month. The forecast adds booked spending, outgoing pending expenses, unpaid bills, and projected everyday spending for the remaining days. By default, daily pace includes groceries, sweets, restaurants, transport, household supplies, personal care, alcohol, bottle deposits, and uncategorized spending. Other categories are counted at their recorded amounts. Use **Project daily spending pace** on a category limit to change that category's treatment. Mark an unusual transaction **One-off purchase** to keep its allocations out of the pace calculation. Clear the checkbox to include those allocations again. The flag saves immediately, preserves actual spending and ledger postings, and survives bank reimports and pending settlement.

For confirmed or automatically matched booked bills, the forecast excludes the payment's actual category allocations from daily pace. A payment marked one-off and matched to a bill is excluded only once. Completed months use actual income and spending. Future months show the plan without an extrapolated pace. The current-month comparison uses the same elapsed days in up to three prior months with spending activity.

The current month's cash check starts with the manual booked balance in Goals, if entered. Otherwise it adds balances refreshed within 48 hours for linked wallets in the selected currency with active consent and reporting enabled. Overview shows when coverage is partial and lists reasons for missing wallets. Refresh **Connections** after upgrading if balances have no refresh time yet.

If the total looks wrong, refresh the bank connection, review which accounts are included, or enter your own booked balance before pending payments. Clear the manual field and save to use synced balances again. The check deducts external outgoing pending payments from booked balances. When a wallet supplies only an available balance, the check assumes the bank has already deducted its holds. It also subtracts unpaid bills due before the next payday and the buffer. With no payday or an elapsed payday, it deducts all unpaid bills in the selected month. Update the payday in Goals when it changes. The cash check measures current liquidity separately from the month's spending allowance.

**Spending analysis** shows income, spending, cumulative net cash flow, categories, merchants, and category trends for a period ending in the selected month. Choose a preset up to 24 months. The period is remembered in the browser and included in analysis URLs. Old six-month links redirect here with six months selected. The cumulative graph starts at the beginning of the selected period and includes spending, refunds, and net investment and pension contributions.

Each merchant's payment count includes a split payment only once. Open a merchant to see the same group of booked expenses and refunds for the selected period, currency and category. Year-over-year comparisons show the dates and coverage of both periods. A day counts as covered when it is before today and falls within the imported history of at least one included account, or its observed booking dates when import bounds are unavailable. A covered month can have zero spending. Deltas appear only when both periods have complete coverage.

Product price comparisons use validated receipts and comparable units. Refunds and discounts affect net spending without adding price observations.

In **Review**, choose a date range and currency or review all currencies. By default, booked expenses and refunds can appear because they are uncategorized or have incomplete receipt coverage, and unverified incoming payments can also appear. **Settings → Review queue → Require receipts for expenses in Review** controls whether receipt issues alone flag transactions. Turning it off keeps categorization and unverified-income checks active. Use **Review → Receipt & email imports** for documents that need correction.

Receipt coverage counts booked purchases and refunds that require receipts. Missing, partially linked and invalid receipts stay outstanding. Pending and exempt payments stay outside the coverage calculation. Changing a payment note alone leaves the payment type and category assignment unchanged.

Use **Confirm income** for incoming bank payments you recognize. Confirmation covers current and future income from the same bank-supplied IBAN. If there is no usable IBAN, Expenses matches the debtor name within the receiving account. With neither identifier, confirmation applies only to that payment. Correct refunds or transfers using **Payment type** before confirming any income.

The app banner shows operational alerts for bank consent and sync failures, worker health, scheduled backups, receipt import failures, and budget usage. Open a budget alert to go directly to the affected month, currency and category. For external worker and backup checks, see [Monitoring Expenses](docs/monitoring.md). In **Settings → Proactive alerts & notifications**, enable optional delivery to a generic webhook or ntfy topic. Select which categories to send and adjust the budget threshold (85% by default). Use **Send test alert** to check delivery. Repeated notifications are deduplicated.

In **Review → Receipt & email imports**, choose **Retry** to process a message again or **Resolve** if you already handled it. Resolving removes the message from the count and alerts while keeping the original available. Use **Resolved → Reopen** to return it to the queue.

If a monthly plan or shared annual goal changed while you were editing, Goals keeps your draft visible and blocks the stale save. Copy any edits you want to keep before choosing **Reload latest plan**, then reapply them to the new values.

For API access, read the outlook with `GET /api/financial-overview?month=YYYY-MM&currency=EUR`. To edit, start with `GET /api/spending-plan?month=YYYY-MM&currency=EUR` or MCP `get_spending_plan`. Send `{month, currency, plan, revisions}` to `POST /api/spending-plan` or MCP `save_spending_plan`, including the unchanged monthly and annual revisions from the read. On HTTP 409, fetch the latest plan and reconcile your edits before retrying. Plan amounts use integer minor units of the selected currency. Validation rejects negative targets, duplicate category limits, nonexistent categories, invalid dates and contribution categories used as living-expense limits.

Transactions support search and filters for account, category, type, receipt presence, amount, and status. The list shows the booked total for the filters, or the category's share of split payments when filtered by category; category links from Overview show booked payments only. Select individual expenses or refunds, or all payments on the current page, to bulk mark receipts required or not required. In a transaction’s Receipts panel, preview and update similar payments across all history by merchant, payment type, currency, and an optional description pattern. Similar updates skip receipt-linked payments and preserve categories, amounts, and notes. Settings exports expenses, category allocations, and receipt products as CSV, with spreadsheet formula escaping. For HTTP and MCP exports, use the transaction filters for expenses and allocations, or the receipt item filters for products. Allocation exports cover booked payments only. The Review filter follows your receipt setting. Unsupported filters produce an error.

## Back up and restore

```sh
npm run backup
# Or choose an output file:
npm run backup -- /path/to/expenses.enc
```

Backups contain a PostgreSQL snapshot and the original receipt and email files it references. Each referenced path and SHA-256 hash must match before the encrypted archive is published. Backups can run during uploads because the snapshot establishes which files are required. The archive uses AES-256-GCM with `ENCRYPTION_KEY`.

In **Settings → Scheduled backups**, choose daily or weekly backups and how many scheduled archives to keep. Retention runs only after a successful automatic backup. **Run backup now** saves an archive outside scheduled retention and resets the interval until the next automatic backup. CLI backups and older `expenses-<timestamp>.enc` archives are kept until you remove them yourself. The worker retries automatic failures after at least an hour.

Copy encrypted archives off the machine and keep **the original encryption key and signing key separately**. Store `.env.local` separately as well. You need the original encryption key to restore.

### Restore from source

Stop the app and worker before recovery. Check that `DATABASE_URL` points to the intended dedicated Expenses database and `DATA_DIR` points to its document store. Keep an encrypted backup of the current deployment if possible. Install PostgreSQL client tools (`pg_dump`, `pg_restore` and `psql`) at least as recent as the source server. On a source checkout using the local Compose database, the commands can also use its client tools after verifying that the service reaches the configured database.

```sh
npm run restore -- /path/to/backup.enc --confirm-replace
npm start
```

Restore authenticates the archive and verifies the dump's referenced document hashes, including in older archives. It stages the documents on the destination volume and adds them at their content-addressed paths before the database transaction starts. An existing file at one of those paths must have the expected hash. If a collision fails verification, retain a copy of the existing document store and move the reported conflicting file aside before retrying. The database transaction replaces the app's public schema, drops its worker queue, and clears web sessions, bank authorization states, authentication attempts, and the worker heartbeat. Restart the app and sign in again after a successful restore.

A database error rolls back the transaction. Verified originals already added to the volume are safe to leave in place and the restore can be retried. If the connection drops at commit, inspect the target before restarting. Either database state has access to its originals. To reverse a completed restoration, follow the same procedure with the previous encrypted backup.

### Restore the container deployment

Run from the deployment directory with its existing Compose files and `.env.local`. Put the encrypted archive in that directory with read permissions for the app container user. Keep the database service running and use the app image's tools in a one-off container with the app's usual database settings and document volume.

```sh
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml stop app
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml run --rm --no-deps \
  --volume "$PWD/recovery.enc:/tmp/recovery.enc:ro" app \
  npm run restore -- /tmp/recovery.enc --confirm-replace
docker compose --env-file .env.local -f compose.yaml -f compose.container.yaml up -d app
```

The same `run --rm --no-deps app` invocation with `npm run backup` saves a manual archive in the mounted backup directory. Use the same Compose project and overrides as the running deployment so the one-off container mounts the intended volume.

## Checks

```sh
npm run format:check
npx next typegen
npm run typecheck
npm test
npm run build
npm run test:accounting
npm run test:ledger
BACKUP_TEST_DATABASE_URL="$DATABASE_URL" npm run test:backup
npm run test:integration
npm run test:e2e
```

For accounting, integration, and browser checks, start a disposable PostgreSQL 17 instance and set `DATABASE_URL` to it using a role that can create databases. Configure a throwaway encryption key and separate synthetic owner and inbound tokens as in [Getting started](#getting-started). The suites create temporary databases, and integration and browser checks use temporary document directories. The encrypted backup round-trip uses PostgreSQL 17 client tools (`pg_dump`, `pg_restore` and `psql`), available in the Compose database service. The browser suite uses port 4318 and a separate Next.js output directory. Install its browser and Linux system dependencies with `npx playwright install --with-deps chromium`. On macOS, use `npx playwright install chromium`, reuse a cached Chromium, or specify `PLAYWRIGHT_EXECUTABLE_PATH`.

CI runs these checks with disposable PostgreSQL 17 and synthetic settings. Bank requests, inbound mail and retailer workflows use test inputs and mocks. A failed browser run retains its Playwright report, traces and screenshots for seven days.

## Structure

- `src/app`, `src/components`: Next.js web app and responsive interface.
- `src/server`: authentication, bank integration, ledger, receipts, email, reporting, and API.
- `src/lib`: currency math, deterministic classification, and receipt source profiles.
- `migrations`: PostgreSQL schema.
- `scripts`: local runner, worker, setup, database tools, and backup/restore.
- `integrations/cloudflare`: deployable inbound Email Worker and configuration.
- `tests`: synthetic fixtures, unit checks, and browser workflows.

The web app and worker can run as local Node processes or in the published container; Compose manages PostgreSQL. This adapts the original [implementation plan](PLAN.md) to local hosting. PWA offline caching, additional retailer account synchronization, currency conversion and model-based suggestions are later extensions.
