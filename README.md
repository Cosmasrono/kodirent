# KodiRent web app (Next.js)

KodiRent as a website. People open a link in their phone's browser, with nothing to install, and can tap **Add to Home screen** to get an app icon. The screens and the API are in this one Next.js project, so there is only one thing to host.

It includes these roles and workflows:

- **Accounts:** people sign in with their email address and a password of at least 8 characters. The administrator adds their email first; a 6-digit code sent to that email proves it's theirs, and lets them create their account or replace a forgotten password. Five wrong passwords lock an email for 15 minutes, and common passwords are refused. Live administrators also enter their administrator password.
- **Administrator:** properties and rooms, tenancies, monthly rent, other bills, PayBill CSV import, payment review, repair assignment, staff invitations and password resets.
- **Tenant:** balance, bills, M-Pesa payments, receipts, and repair or billing requests with photos.
- **Caretaker:** assigned jobs, progress updates and completion photos.
- **Owner:** occupancy, billed and collected totals for their properties.

## Run it on this PC

```powershell
cd web
pnpm install
pnpm dev
```

Open http://localhost:3000. Demo mode is set in `.env`: it seeds Green Court with three rooms, simulates M-Pesa and records SMS without sending them. Data is kept in the MongoDB database configured by `DATABASE_URL`.

To sign in as the administrator, choose **Create account**, enter the `ADMIN_EMAIL` address, then the code sent to it and a password of your choice. If that account already has a password, just sign in.

### Email

Codes are sent from your own mailbox, for example Gmail with an [app password](https://support.google.com/accounts/answer/185833). Set these in `web/.env`, then restart the app:

```dotenv
ADMIN_EMAIL=your-email@example.com
MAIL_HOST=smtp.gmail.com
MAIL_PORT=587
MAIL_USERNAME=your-gmail@gmail.com
MAIL_PASSWORD=your-gmail-app-password
MAIL_FROM_ADDRESS=your-gmail@gmail.com
```

Codes expire after ten minutes, work once, and allow five attempts. A new code replaces the old one. Each email can request one code a minute and six an hour. Codes are stored hashed and never written to the logs.

A tenant without an email still gets bills by SMS. Add their email later from the room menu. Changing someone's email signs them out until they confirm the new one.

## Database and hosting setup

Use a dedicated MongoDB database named `kodirent` and configure your Next.js host with `web` as the project root. The database name is the path in `DATABASE_URL`, for example `mongodb+srv://USER:PASSWORD@CLUSTER/kodirent?retryWrites=true&w=majority`.

Run `pnpm exec prisma db push` after configuring the connection. If the unique phone index fails, `pnpm db:check-phones` reports duplicate accounts, ID types and known KodiRent links without changing records or displaying email addresses or PIN hashes. An existing database with unrelated users or string IDs should be kept separate from KodiRent, whose user IDs are numeric. The report's link counts cover only KodiRent's known fields and cannot establish whether another app uses those accounts.

Set these environment variables in the hosting dashboard (see `.env.example`):

| Variable | Value |
|---|---|
| `DEMO_MODE` | `1` to pilot with demo data, `0` for real tenants |
| `SIMULATE_PAYMENTS` | Leave unset. `1` lets tenants "pay" in demo mode with no money moving, so only use it with throwaway data |
| `DATABASE_URL` | Your MongoDB connection string with `/kodirent` as the database name |
| `SESSION_SECRET` | 32+ random characters. Generate with `node -e "console.log(require('crypto').randomBytes(36).toString('base64url'))"` |
| `ADMIN_PHONE` | The administrator's mobile number |
| `ADMIN_EMAIL` | The email the administrator signs in with |
| `MAIL_*` | The mailbox that sends codes, see **Email** above |
| `ADMIN_PASSWORD_HASH` | From `pnpm hash-admin-password`. In live mode the administrator needs this password as well as their own |
| `PAYBILL` | Your M-Pesa PayBill number |
| `APP_LINK` | Your site address, included in welcome SMS |

Set the same dedicated MongoDB database name in your hosting environment. Changing `.env` only updates this computer's configuration; restart the development server after changing the database connection.

**Optional, paid per use:**
- **In-app M-Pesa** (PayHero): set `PAYHERO_TOKEN` (the Basic Auth token from PayHero), or `PAYHERO_API_USERNAME` and `PAYHERO_API_PASSWORD`, plus `PAYHERO_CHANNEL_ID`, without `DEMO_MODE=1`. The app checks each payment's status itself. Set an HTTPS `PUBLIC_URL` on a hosted site so PayHero can also call `POST /api/webhooks/payhero`. `PAYBILL` and `ADMIN_PASSWORD_HASH` are optional. Tenants can pay any amount up to KSh 250,000 towards their account; while their deposit is unpaid, the minimum is the unpaid deposit.
- **SMS** (Africa's Talking): set `AT_USERNAME`, `AT_API_KEY` and `AT_SENDER`.

Without these, tenants pay to your PayBill as usual and you import the statement CSV from **Payments**. SMS messages are recorded as "Not sent".

## Monthly billing, notices and knowing who paid

- **Automatic rent:** on the billing day (the 5th by default, changeable under **Home → Automatic rent billing**), every active tenant gets that month's rent bill and an SMS with a pay link. It starts the month after you first install or turn it on, and a tenant is never billed twice for a month.
- **Notices:** a tenant who gave notice, and leaves before a month's due date, isn't billed for that month. Tenants give notice from their Home screen and must give at least one month. The administrator can record a notice for any date from the room menu.
- **Reminders:** an unpaid rent bill gets one reminder SMS three days after it was due, never within three days of the bill itself.
- **Pay link:** messages contain `APP_LINK/?pay=<bill>`, which opens the M-Pesa payment for that bill. Tenants also see their messages, each with a **Pay** button, on their Home screen.
- **Who paid:** **Payments → Rent status** lists each room for a month as Paid, Part paid, Unpaid or Overdue, with the total collected.
- **Scheduling:** the daily job runs at most once a day, when anyone opens the app. On Vercel, `vercel.json` also runs it every morning at 07:00 Kenya time. Set `CRON_SECRET` for that.

### Matching M-Pesa payments to rooms

Every tenancy has its own PayBill **account number** (for example `KR3B179DB9`), shown on the room and in every bill SMS. The tenant pays your PayBill with that account number, so the payment can be matched to the room:

1. **In the app (Pay now):** the payment is linked to the tenant automatically (needs PayHero).
2. **Straight from Safaricom (recommended):** register your PayBill's C2B confirmation address with Safaricom Daraja: `https://YOUR-SITE/api/webhooks/mpesa/c2b/<MPESA_C2B_SECRET>`. Each payment then arrives within seconds and is matched by account number. Safaricom retries aren't counted twice. A payment with an unknown account number waits under **Payments** for you to match it.
3. **Statement CSV:** without Daraja, download the statement and use **Payments → Import PayBill CSV**.

Setting up Daraja C2B for a live PayBill needs a Safaricom Daraja account and a production app approved for your PayBill. Registering the URL is a one-time API call (`/mpesa/c2b/v2/registerurl`) with your consumer key and secret. Only expose the confirmation address over HTTPS.

## Notes

- Sessions are kept in a secure, HttpOnly cookie for 12 hours. Refreshing the page keeps you signed in.
- Photos are shrunk on the phone before upload, then re-encoded on the server without their original metadata. Only people with access to the request can view them.
- Cross-site form posts are refused, so API requests must be JSON from this same site.
- `pnpm build` checks types and produces the production build. Hosting services run it automatically.
- `pnpm test:auth` checks email sign-up, sign-in and password resets in demo and live modes, using a temporary MongoDB database and no real email. Its first run downloads a MongoDB test binary.
