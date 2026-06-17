# CHEEEZ Stock and Merch Inventory Prototype

This is a dependency-free local prototype for the CHEEEZ inventory system. It uses browser `localStorage` as a demo database so the first version can be tested before connecting to GitHub-based sync.

## Open the app

Open `index.html` in a browser, or run any simple static web server from this folder.

Demo logins:

- Office admin: `admin` / `admin123`
- Tottenham Court Road Studio: `tcr` / `tcr123`
- Camden Studio: `cam` / `cam123`

## What is included

- Store password login
- Office admin login
- Store-only portal access
- Supplies and merch in one stock system
- Stock movements instead of editable formula totals
- Required notes for damaged/lost stock, gifts/free issue, stock corrections, admin adjustments, and influencer seeding
- Full stock history logs with before/after quantities
- Office admin branch creation/deletion
- Office admin store password reset
- Office admin item add/remove
- Office admin online sale and influencer seeding reasons
- Office admin stock transfer
- Director merch sales overview by month, product, and store
- Per-store, per-item low stock thresholds
- Admin password change
- CSV export for history logs

## Data model for GitHub sync later

The prototype is structured around JSON data that can later be stored in a private GitHub repository:

- `stores`
- `users`
- `items`
- `movements`
- `thresholds`

Current stock is calculated from `movements`. For GitHub sync, movements should be split into monthly files such as `movements-2026-06.json` so the app does not keep rewriting one large file forever.

Recommended GitHub sync rules:

- Host the app with GitHub Pages.
- Store shared JSON data in a private GitHub repository.
- Use the GitHub API with file SHA conflict checks before saving.
- If a file changed since the page loaded, reload and ask the user to retry instead of overwriting.
- Keep historic movement records append-only.
- Split movement logs by month.
- Keep regular exports/backups of the data JSON files.
