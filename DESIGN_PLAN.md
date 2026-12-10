# Unified Dashboard Design Plan

## Subject Matter
A **dual-pipeline content automation system** deployed on Vercel serverless:
- **Input Pipeline**: RSS sourcing → AI summarization + TTS → Canvas video rendering (540p, 60s limit) → Google Drive staging
- **Output Pipeline**: Google Drive folder scanning → Multi-channel publishing to Facebook Reels, YouTube Shorts, TikTok, Telegram, Facebook Groups
- **External scheduling**: cron-job.org folder-wise webhooks (no internal cron)
- **Data layer**: MongoDB Atlas with 12+ collections
- **Operations**: Real-time logs, audit trails, credential rotation without redeploy

**Audience**: Solo operator / small team managing automated social video pipelines. They need operational visibility, quick manual triggers, credential management, and debugging — not marketing analytics.

**Primary Job**: "Is the factory running? If not, where exactly did it stop, and can I fix it without touching code?"

---

## Color: Core Palette (5 Named Values)

| Token | Hex | Role | Rationale |
|-------|-----|------|-----------|
| `void` | `#05090f` | Base background | Near-black with blue undertone — "server room darkness" |
| `panel` | `#0c1422` | Card/surface elevation | One step up, still deep. Distinguishes cards from page. |
| `edge` | `#1a2538` | Borders, dividers, inactive states | Cool slate-blue. Not grey — avoids "dashboard grey" sameness. |
| `signal` | `#00d4aa` | **Primary accent** — success, active, "go" | Teal-cyan, not blue. Evokes "data flowing", "pipeline green", terminal success. Distinct from Facebook blue, YouTube red, TikTok cyan. |
| `warn` | `#f5a623` | Warning, pending, "attention" | Amber-gold. Warmth against the cool void. For queue backlogs, expiring tokens, partial failures. |

**No**: generic blue (#3b82f6), generic red (#ef4444), warm cream, terracotta, acid green.

**Platform colors** (Facebook blue, YouTube red, TikTok cyan, Telegram sky, Groups purple) appear **only** as inline badges on their respective entities — never as system UI chrome.

---

## Type: Two-Face System

| Role | Face | Weights | Settings |
|------|------|---------|----------|
| **UI / Data / Code** | `JetBrains Mono` | 400, 500, 600 | Letter-spacing: `0.01em` for labels, `0` for code. Line-height: `1.5` for UI, `1.7` for log blocks. |
| **Headings / Narrative** | `Plus Jakarta Sans` | 500, 600, 700 | Letter-spacing: `-0.02em` for display, `0` for body. Line-height: `1.15` display, `1.5` body. |

**No Hind Siliguri**. It adds a third personality without purpose.

**Scale** (rem, fluid via `clamp`):
- Display: `clamp(1.75rem, 3vw, 2.5rem)` — page title only
- H1: `clamp(1.25rem, 2.5vw, 1.5rem)` — section titles
- H2: `1rem` — card titles
- Body: `0.875rem` — default
- Small: `0.75rem` — metadata, timestamps
- Micro: `0.625rem` — badges, pill labels
- Code/Log: `0.7rem` — monospace blocks

---

## Layout: Unified SPA with Dual-Mode Navigation

### Information Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│  HEADER (sticky)                                                    │
│  [Brand]  [Pipeline Switcher: INPUT ◄──► OUTPUT]  [DB Status] [Run] │
├─────────────────────────────────────────────────────────────────────┤
│  KPI STRIP (always visible, 2-row responsive grid)                 │
│  Row 1: Throughput metrics (pipeline-specific)                     │
│  Row 2: System health (shared: DB, Drive, Queue depth, Audit vol)  │
├─────────────────────────────────────────────────────────────────────┤
│  CONTENT AREA (tabbed per pipeline)                                │
│                                                                     │
│  INPUT TABS                    │  OUTPUT TABS                      │
│  ────────────────              │  ──────────────                   │
│  📡 RSS Sources                │  📂 Drive Pipelines               │
│  📰 Articles & Staging         │  📱 Connected Accounts            │
│  🎬 Studio Reel Creator        │  🔍 Queue Inspector               │
│  ☁️ Drive Staging Config       │  📜 Publication Audit Logs        │
│  ⚙️ Diagnostics                │  ⚙️ Diagnostics & Storage         │
│                                                                     │
│  Each tab = self-contained panel with:                             │
│  - Header (title + primary action)                                 │
│  - Toolbar (filters, search, bulk actions)                         │
│  - Data surface (table, grid, or log console)                      │
│  - Inline modals for create/edit                                   │
└─────────────────────────────────────────────────────────────────────┘
```

### ASCII Wireframes

**Desktop (≥1024px):**
```
┌────────────────────────────────────────────────────────────────────┐
│ ⚡ Automation    INPUT ▼  ● DB Connected    [Run Pipeline]        │
├────────┬────────┬────────┬────────┬────────┬────────┬────────┬────┤
│ Total  │  RSS   │Articles│ Rendered│ Staged │ Drive  │ Queue  │Audit│
│ Runs   │ Feeds  │ Ready  │ Reels   │ to GD  │ Configs│ Depth  │Events│
├────────┼────────┼────────┼────────┼────────┼────────┼────────┼────┤
│  247   │   12   │  343   │   89    │   87   │   6    │   12   │19.2k│
└────────┴────────┴────────┴────────┴────────┴────────┴────────┴────┘
│ 📡 RSS Sources                              [+ Add Source]        │
│ ┌──────────────────────────────────────────────────────────────┐  │
│ │ Name              │ Status    │ Last Fetch   │ Articles │ Act │  │
│ │ TechCrunch AI     │ ✅ Active │ 2m ago       │    23    │ ⋮   │  │
│ │ The Verge         │ ⚠️ Slow   │ 45m ago      │    12    │ ⋮   │  │
│ │ Ars Technica      │ ✅ Active │ 5m ago       │    31    │ ⋮   │  │
│ └──────────────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────────────┘
```

**Mobile (≤640px):**
```
┌────────────────────────────────────┐
│ ⚡ Auto  INPUT ▼  ●DB  [Run]       │
├──────────────┬─────────────────────┤
│ Total Runs   │  247                │
│ RSS Feeds    │  12    ✅ 10 ⚠️ 2   │
│ Articles     │  343   Ready        │
│ Rendered     │  89    Today: 12    │
│ Staged       │  87    Pending: 2   │
├──────────────┴─────────────────────┤
│ 📡 RSS Sources        [+ Add]      │
│ ┌────────────────────────────────┐ │
│ │ TechCrunch AI      ✅ 2m  23 ⋮ │ │
│ │ The Verge          ⚠️ 45m 12 ⋮ │ │
│ │ Ars Technica       ✅ 5m  31 ⋮ │ │
│ └────────────────────────────────┘ │
│ ◀ Swipe for more tabs ▶           │
└────────────────────────────────────┘
```

### Alignment Guidance
- **Left-aligned** for all data tables, lists, log consoles — scannable, technical
- **Center-aligned** only for: empty states, KPI numbers in cards, modal confirmations
- **Right-aligned**: action buttons in toolbars, status badges in table rows
- **No justified text** anywhere

---

## Principles: Distinctive Identity

1. **Pipeline-as-factory metaphor** — The UI is a control room, not a SaaS dashboard. Exposed mechanics (raw logs, token prefixes, folder IDs, cron URLs) are features, not implementation details to hide.

2. **Signal teal is the only "brand" color** — Everything else is void/panel/edge. Platform colors live only on their entities. This makes the teal *mean* "automation working" — a learned signal.

3. **Monospace by default for operational data** — IDs, timestamps, token prefixes, cron URLs, folder paths, JSON keys — all JetBrains Mono. Plus Jakarta only for headings and explanatory copy. This creates a clear visual grammar: *monospace = machine-facing, sans = human-facing*.

4. **No decoration without function** — No gradients on cards, no decorative icons, no "illustrations". The only motion: spinny on live fetch, pulse on live status badge, slide-in on modal open. Each answers "what just changed?"

5. **Keyboard-first density** — Compact row height (36px), hover-to-reveal actions, single-click inline edit where safe. Designed for someone who lives in this tab daily.

6. **Dual-mode, not merged** — Input and Output stay separate tab sets under a shared chrome. They share KPI strip layout, header, type, color — but their mental models differ (ingestion vs. distribution). Forcing one tab bar would create cognitive collision.

7. **Credentials editable in-place** — OAuth tokens, API keys, folder IDs can be rotated from the UI without redeploy. This is a core operational requirement, not a settings afterthought.

---

## Review Against Brief

| Brief Requirement | Plan Coverage |
|-------------------|---------------|
| Unified dashboard for both pipelines | ✅ Shared header, KPI strip, chrome; separate tab sets |
| Input: RSS → AI/TTS → Render → Drive | ✅ 4 input tabs + diagnostics |
| Output: Drive → FB/YT/TT/TG/Groups | ✅ 5 output tabs + diagnostics |
| Vercel serverless constraints (540p, 60s) | ✅ Diagnostics tab surfaces render limits |
| cron-job.org external scheduling | ✅ Output Drive Pipelines tab shows folder-wise URLs |
| MongoDB collections (12+) | ✅ Each tab maps to its collection(s) |
| Google Drive API staging | ✅ Input Drive Config + Output Drive Pipelines |
| Multi-platform publishing | ✅ Connected Accounts tab manages all 5 |
| Real-time logs, audit trails | ✅ Log consoles in Studio + Queue Inspector + Audit Logs |
| Credential rotation without redeploy | ✅ Inline credential forms in Drive Config + Accounts |

**Revisions from generic defaults avoided:**
- ❌ Warm cream background → ✅ `void` (#05090f) — server-room authenticity
- ❌ Generic blue accent → ✅ `signal` teal (#00d4aa) — pipeline-flow semantics
- ❌ SaaS card kit (identical rounded cards, soft shadows) → ✅ Border-only panels, `edge` dividers, no shadows
- ❌ ALL-CAPS eyebrow labels → ✅ Sentence case, no eyebrows
- ❌ Three typefaces → ✅ Two faces, strict role separation
- ❌ Gradient washes as decoration → ✅ Only header brand mark uses gradient

---

## Next Step: Build

Create `public/dashboard.html` as the unified SPA. It will:
1. Load the design tokens as CSS custom properties
2. Implement the header with pipeline switcher
3. Render the 2-row KPI strip (dynamic per pipeline)
4. Implement tab navigation for both modes
5. Port and adapt components from `index.html` (input) and `output.html` (output)
6. Wire all existing API endpoints from `app.ts`
7. Add the missing pages referenced in `app.ts` (settings, logs, channels, assets, status) as inline modals or tab panels rather than separate HTML files