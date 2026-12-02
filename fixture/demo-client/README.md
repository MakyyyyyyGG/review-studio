# Harborline Spatial — Synthetic Seed Example (`fixture/demo-client`)

This folder is a **clearly labeled synthetic static marketing site** included with Review Studio for independent end-to-end acceptance testing. It is not fake dashboard data; you initialize it as your own local git repository and run Review Studio against it through the real production pipeline.

## Pages Included

- `index.html` — Homepage
- `services.html` — Acoustic Engineering Services
- `work.html` — Selected Case Studies
- `contact.html` — Studio Locations & Inquiry

## Deliberately Seeded Review Findings

1. **Shared Weak CTA (all 4 pages)**: `.shared-cta-band` / `.weak-cta-btn` uses low-contrast `#b6b2aa` text on `#ece9e2`, tiny `11px` type, and vague `"Click here"` copy.
2. **Motion Issue (all 4 pages)**: Continuous rapid `jitter-banner` oscillation, fast ticker scrolling, and JS-driven opacity flicker in `site.js` without any `prefers-reduced-motion` safeguards.
3. **Mobile Layout Issue (all 4 pages)**: Fixed-width `740px` navigation bar and non-wrapping multi-column `.spec-grid` / `.project-strip` containers that cause horizontal overflow and cramped touch targets on ~375px mobile viewports.

## Initialize Externally for Acceptance Testing

```powershell
Copy-Item -Recurse -Force .\fixture\demo-client C:\temp\harborline-demo-client
cd C:\temp\harborline-demo-client
git init -b main
git add .
git commit -m "Initial synthetic seed site"
node .\server.mjs
```

The static server binds to `http://127.0.0.1:4173` (override with `PORT`).
