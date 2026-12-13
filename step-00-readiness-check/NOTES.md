# Step 00: Readiness Check Notes

## Tool versions

- `node --version`: `v24.19.0` (older than `24.22.1` — needs upgrade to Node 24.22.1+ LTS)
- `npm --version`: `11.17.0` (verified in Command Prompt; blocked in PowerShell by script execution policy on `npm.ps1`)
- `git --version`: `git version 2.55.0.windows.4`
- `npx wrangler --version`: not run yet (`wrangler` not installed locally; `npx.ps1` blocked in PowerShell)
- `npx cf --version` (ran earlier instead of `wrangler`): `cf` not installed locally (`cf@0.15.0` missing)

## Readiness checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending (commit, tag `step-00-done`, and push after completing `NOTES.md`) | |
| 2. The terminal | Partial (`npm` and `git` verified; Node `v24.19.0` < `24.22.1`, `npx wrangler --version` not run yet; `STOCKROOM_ENV=dev` echoed in same PowerShell window, new-window check & explanation pending) | |
| 3. Reading TypeScript | Pending (answer the 3 `checkStock` questions) | |
| 4. HTTP, JSON and APIs | Partial (`curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` returned `HTTP/1.1 200 OK` and `application/json; charset=utf-8`; `"default_branch"` value and missing-repo status code pending) | |
| 5. SQL basics | Pending (predict the `SELECT ... JOIN ... GROUP BY` result) | |
| 6. Keeping secrets safe | Pending (check `.gitignore` for `.dev.vars`, production secret command, and first action on a leaked key) | |
| 7. Working with Claude in a Claude project | Partial (ran readiness check prompt with no-commit/no-edit rules and checked the 3 skills; fork/project setup & permissions confirmation pending) | |

## Reflection

- **What I learned:** _TODO — write one line in your own words_
- **What was hard and how I got past it:** _TODO — write one line in your own words_
- **What I will learn next on my own:** _TODO — write one line in your own words_
