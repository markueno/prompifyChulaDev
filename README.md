# Prompify

**AI-powered B2B enterprise app suite builder.** Generate, deploy, and manage a suite of internal
web applications per company — with shared identity, shared data, governance, and full code
ownership.

---

## What is Prompify

Prompify lets enterprise teams build and manage internal web applications using AI — without
writing code from scratch. Unlike other AI builders that work at the individual app level, Prompify
works at the **company level**: one workspace, multiple apps, shared infrastructure.

A non-technical operator describes an internal app in plain English and receives a running web app
in the browser — code editor, terminal, and live preview included.

**What makes it different from Replit, Lovable, Base44, v0.dev:**

| | Other builders | Prompify |
|---|---|---|
| Unit of value | Individual app | Company app suite |
| Data isolation | Per-app | Per-company (shared schema) |
| Identity | Per-app auth | Company SSO propagated to all apps |
| Code ownership | Platform-dependent | Your GitHub org, standard code |
| Governance | None or bolt-on | RBAC + audit log built in |
| Multi-app dashboard | No | Yes — status, sleep/wake, deploy |

---

## How it works

```
Describe the app you want
        │
        ▼
AI streams generated code into an in-browser sandbox
        │
        ▼
Live preview renders instantly — iterate in plain English
        │
        ▼
Deploy, and the app joins your company dashboard
```

Generated code is standard, portable, and yours. It can be pushed to your own GitHub account or
organization at any point, or downloaded as a ZIP.

---

## Phase 1 — AI App Builder

The core generation and deployment loop for a single user.

1. **Structured prompt wizard** — answer a short set of questions about what you want to build (app
   type, users, auth, payments). This produces a structured brief for the AI.
2. **AI generation** — code is streamed into a virtual filesystem that runs Node.js directly in the
   browser. No remote server is needed while you build.
3. **Live preview** — the app runs instantly inside the IDE.
4. **Deploy** — one click publishes the app and returns a live URL.

Building requires a desktop browser: the in-browser runtime depends on platform features that
mobile browsers do not support. Chatting, signup, pricing, and billing all work fine on a phone.

---

## Phase 2 — Multi-Tenant Enterprise

Company-scoped workspaces. Each company gets isolated data, a GitHub org for code storage, a shared
app suite dashboard, role-based access control, and an audit log.

**Company workspaces** — a company has a name and a slug used in its URL (`/c/{slug}`). Whoever
creates it becomes its admin.

**App suite dashboard** — `/c/{slug}` shows every app grouped by status (Active, Building,
Sleeping, Draft, Failed), with last-active time, deploy URL, GitHub repo link, and wake/sleep
actions.

**Roles**

| Role | Can do |
|---|---|
| `admin` | All actions, plus member management and settings |
| `developer` | Build, deploy, wake, and sleep apps |
| `viewer` | Read-only — can see the dashboard, cannot act |

**Code push** — publish an app's generated files to a private repo in your GitHub organization. Each
app gets its own repo.

**Sleep / wake** — container-backed apps sleep automatically after a period of inactivity and wake
on demand. Statically hosted apps track status only, since they are always served.

**Audit log** — every meaningful action (company created, deployed, code pushed, member added, app
woken or slept) is recorded per company and visible under company settings.

---

## Roadmap

### Phase 3 (planned)

- **Subdomain routing** — `{app}.{company}.prompify.app` via wildcard DNS
- **Container runtime** — real container start/stop backing sleep/wake
- **Schema-per-tenant** — full database isolation per company
- **SSO / SAML** — Okta, Azure AD, Google Workspace
- **Approval workflow** — an app owner approves before production deploy
- **Bring your own database** — point generated apps at a company's existing Postgres
- **VPC deployment** — deploy into a customer's own AWS or GCP VPC
- **Template marketplace** — pre-built CRM, HR, analytics, and inventory starters

---

## License

See [LICENSE](LICENSE).

---

*Working on the codebase? Setup, deployment, architecture, and operational detail live in
`docs/INTERNAL.md`.*
