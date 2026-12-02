# Review Studio

Review Studio is a loopback-only Next.js workbench for auditing a live public marketing site (or an optional local fixture URL) against a separate editable git checkout (from a local repository path or a trusted HTTPS Git URL), inspecting desktop/mobile screenshots and captured motion, approving or iterating on proposed fixes, and reviewing the resulting git branch and unified diff.

Only the Review Studio dashboard server and its artifact routes bind to loopback (`127.0.0.1`). Worker orchestration runs locally on this machine via Codex CLI while model inference uses your signed-in ChatGPT subscription (not local model inference); no API keys or hardcoded secrets are required or stored in the UI.

## Prerequisites

- Windows (or macOS/Linux) with Node.js 20+ (tested on Node v26.13.1, npm 11.20)
- `git` installed and available on `PATH`
- Codex CLI installed and authenticated via your local ChatGPT login:

```powershell
codex login
codex login status
```

If Codex CLI is not signed in, jobs will report a preflight/worker error in the dashboard until local CLI authentication is completed.

## Install & Build

On Windows PowerShell/CMD, use `npm.cmd` if execution policies restrict `npm.ps1`:

```powershell
npm.cmd install
npx.cmd playwright install chromium
npm.cmd run build
```

## Run Locally (Loopback Only)

Development server (`http://127.0.0.1:3000`):

```powershell
npm.cmd run dev
```

Production server (`http://127.0.0.1:3000`):

```powershell
npm.cmd run build
npm.cmd run start
```

Both `dev` and `start` bind explicitly to `127.0.0.1`. Set `PORT` if you need a different local port (for example `PORT=3100`).

## Tests

Run the `node:test` suite:

```powershell
npm.cmd test
```

## Synthetic Seed Fixture (`fixture/demo-client/`)

`fixture/demo-client/` is a clearly labeled synthetic static marketing site (**Harborline Spatial**) with a homepage plus 3 inner pages (`/`, `/services.html`, `/work.html`, `/contact.html`). It is provided as a real-path seed example for independent acceptance testing—Review Studio never injects demo results into real jobs.

Seeded issues built into the fixture:

1. **Shared weak CTA**: A low-contrast, undersized `"Click here"` call-to-action shared across all four pages.
2. **Motion issue**: Continuous high-frequency banner jitter, fast ticker motion, and JS flicker with no `prefers-reduced-motion` handling.
3. **Mobile layout issue**: Rigid unwrapping navigation and fixed-width multi-column grids that overflow narrow mobile viewports (~375px).

### Initialize the Fixture as an External Git Repo

To test Review Studio end-to-end without modifying this repository, copy `fixture/demo-client` to a separate local directory, initialize it as a clean git repo, and serve it on loopback:

```powershell
# 1. Copy the static fixture outside this repo
Copy-Item -Recurse -Force .\fixture\demo-client C:\temp\harborline-demo-client

# 2. Initialize a clean git repository
cd C:\temp\harborline-demo-client
git init -b main
git add .
git commit -m "Initial synthetic seed site"

# 3. Serve the static site on loopback (http://127.0.0.1:4173)
node .\server.mjs
```

Then open Review Studio at `http://127.0.0.1:3000`, submit:

- **Repository path**: `C:\temp\harborline-demo-client`
- **Local URL**: `http://127.0.0.1:4173`

You can also run the built-in fixture server directly from this repo for quick static preview (`npm.cmd run fixture`), though acceptance tests that create branches/diffs should point at an external git copy as shown above.

## Worker Configuration

- `REVIEW_STUDIO_CODEX_MODEL` (optional): overrides the model passed to Codex CLI; when unset, Review Studio uses the default model configured in your local Codex CLI.
- `REVIEW_STUDIO_CODEX_EFFORT` (optional): configures the Codex CLI reasoning effort level (for example `low`, `medium`, or `high`).
- Authentication uses local Codex CLI ChatGPT login only (`codex login`); API keys are not used or stored.

## Persistence, Isolated Checkout & Smoke-Check Limits

- **Where jobs persist**: Job state, screenshots/videos, diffs, and isolated git checkouts are stored under `.review-studio/` so runs survive server restarts.
- **Keeping only approved changes**: Review Studio accepts a local git repository path (with at least one commit) or a trusted HTTPS Git URL, and keeps approved edits uncommitted in the isolated checkout inside `.review-studio/` without modifying your source working tree. Export the unified patch (including any new untracked source files) using **Copy Full Diff** in the **Diff & Checkout** tab, or via PowerShell from `job.diff`, then verify with `git apply --check` before applying from your target checkout:

```powershell
$patchPath = "C:\path\to\approved.patch"
$diff = (Invoke-RestMethod "http://127.0.0.1:<port>/api/jobs/<job-id>").job.diff
[System.IO.File]::WriteAllText($patchPath, $diff.TrimEnd("`r", "`n") + "`n", [System.Text.UTF8Encoding]::new($false))
git -C "<target-repo-path>" apply --check $patchPath
git -C "<target-repo-path>" apply $patchPath
```

- **Browser smoke-check limits**: Automated Playwright verification checks rendered desktop/mobile layouts, visual diffs, and basic runtime errors across captured routes. Real third-party form submissions, payment flows, authenticated portals, and external webhooks are not submitted automatically and remain manual checks before merging.

## Dashboard Workbench Notes

- **Live activity & overlapping stages**: Active and queued worker tasks (`job.tasks`) appear above the workspace tabs with friendly role names, target pages/sections, status, and configured model/effort or timing when reported by the backend. Historical jobs without `job.tasks` fall back cleanly to recorded `runs` and `routes`.
- **Per-finding decisions while running**: As soon as an actionable `pending` finding receives proposed options (and has no active task targeting it), you can compare screenshots/motion, inspect any supplied `option.references`, and submit **Approve**, **Keep Current**, or **Request Another** while unrelated workers keep running. Use **Review next ready** to jump directly to the next actionable finding.
- **Optional inspiration links**: When starting a review, you may optionally attach up to 3 public HTTPS inspiration URLs from Figma design/community files (`/design/`, `/file/`, `/community/file/`), the official Framer gallery (`www.framer.com/community/gallery/...`), or Awwwards (`www.awwwards.com/sites/...`). `referenceUrls` is omitted when left blank.
- **UI components**: Core dashboard primitives live under `components/ui/` (configured via `components.json` with Radix UI primitives and `class-variance-authority`) and inherit the warm editorial token system in `app/globals.css` and `components/workbench.css`.

## Frontend / API Contract

The dashboard communicates with the local Next.js API routes:

- `GET /api/jobs` -> `{ jobs: [job] }`
- `POST /api/jobs` with `{ repo, url, referenceUrls? }` -> `{ job }`
- `GET /api/jobs/[id]` -> `{ job }`
- `POST /api/jobs/[id]` with `{ action: "resume" | "approve" | "keep" | "another", findingId?, optionId?, feedback? }` -> `{ job }`
- `GET /api/jobs/[id]/artifacts/<relative-path>` -> per-job screenshot/video artifact bytes
- Error responses return `{ error: string }` with a non-2xx HTTP status.
