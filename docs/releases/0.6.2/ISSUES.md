# Labmoss 0.6.2: open issues to fix

> Issues found in 0.6.1 (released 2026-12-28, `main` at `cc076dc`) to fix in 0.6.2.
> Local document; not committed. The main 0.6.2 focus is the redesign in [UI-UX-REDESIGN.md](UI-UX-REDESIGN.md); these fixes ship alongside it.

Severity: **High** = can cost money, lose work or expose data · **Medium** = wrong or confusing behaviour · **Low** = polish or rare risk.

## A. Known issues from the 0.6.1 release

| # | Issue | Area | Severity | What happens | Fix for 0.6.2 |
| --- | --- | --- | --- | --- | --- |
| A1 | **An unfinished YOLO turn resumed by itself at startup** | Chat / agent | High | Starting a build of the app continued an old chat's unfinished turn in YOLO mode without the user sending anything, and it made paid model calls for about a minute before it was stopped. The cause was not found before the release (listed under "Known" in PR #13). | Find the path that restarts a turn (startup resume, follow-up queue). Never resume a turn without the user's click; show "This turn was interrupted — Continue?" instead. Add a test. |
| A2 | **`&` in an argument could run as a shell command on Windows** | Kaggle / security | Low | When the Kaggle CLI is installed as a `.bat` or `.cmd`, `src-tauri/src/proc.rs` runs it through `cmd.exe`, which reads `&` as a command separator. Labmoss's own arguments never contain one today. | Escape arguments for `cmd.exe` (or call the Python module directly instead of the `.bat`), and add a test with `&`, `|` and `^` in an argument. |
| A3 | **Link hardening isn't in the installer yet** | Security | Medium | PR #14 (only http(s) links from tools and models are clickable) is on `main` but shipped after the v0.6.1 installer. 0.6.1 is protected by the CSP and navigation guard, but the fix itself is only in the next release. | Ship it in 0.6.2. |
| A4 | **GPU resume never tested on a real Kaggle GPU** | Kaggle | Medium | Resume from a checkpoint passed on a Kaggle CPU; every GPU test stayed in Kaggle's queue and was stopped. | Test resume on a T4/P100 when a GPU is free; add the result to the release notes. |
| A5 | **AutoResearch has no Cancel while it waits for a run** | AutoResearch | Medium | While AutoResearch waits for a queued or running run, the user can't cancel the wait from its view. | Add Cancel (and "Move to CPU / this PC") to the waiting state. |
| A6 | **Charts have no target line** | Chat / AutoResearch | Low | Metric charts don't show the goal (e.g. accuracy 0.93), so progress toward it is hard to read. | Draw the target as a labelled line. |
| A7 | **No queued messages in the composer** | Chat | Low | A message typed while the agent works can't be queued to send after the turn. | Add a queue (shadcn Queue pattern), with edit and remove. |
| A8 | **Unused chatcn blocks** | Build | Low | `src/components/chatcn/chatbot` and `coding-agent` are installed but not used; they add code to maintain. | Use them in the redesign or delete them. |
| A9 | **Not yet checked under the new CSP** | Security / UI | Medium | Mermaid diagrams and KaTeX maths (they use inline styles; if Tauri adds nonces to `style-src`, `'unsafe-inline'` stops working), PDFs in the Files panel, the Compare page, and the run progress line in the activity rail were not seen in the running app with the CSP on. | Open each in a release build, check the console for CSP errors, fix what breaks. |
| A10 | **Last dropdown fixes not seen in the app** | UI | Low | Five fixes to the new dropdown (focus after change, saved value that is no longer listed, two providers with the same name, press animation, Skills scope) passed the type-check and tests but were not viewed in the running app. | Check them in the 0.6.2 test build. |
| A11 | **Test notebooks left on Kaggle** | Kaggle | Low | Finished notebooks from 0.6.1 testing are still on the Kaggle account. | The user deletes them (or Labmoss offers "Clean up finished Labmoss notebooks"). |
| A12 | **Old local backup branches** | Repo | Low | `backup/pre-public` and `backup/v0.5.0-before-split` exist only on the developer's PC. | Decide: push as tags, or delete. |

## B. Still to audit at the start of 0.6.2

A full code audit was started on 2026-12-28 but stopped before it reported, to meet the deadline for this document. Run it first in 0.6.2 and add its confirmed findings here:

- **Screens:** every page in `src/pages` and `src/components` for inconsistent styling, missing empty/loading/error states, keyboard access and motion rules.
- **Backend:** `src-tauri/src` for crashes on bad input (`unwrap`/`expect`), timeouts, TODOs, and the cause of A1.
- **Security and speed:** capabilities and IPC commands that take paths, remaining links that open without `safeUrl`, heavy code loaded at startup (Mermaid, Shiki, KaTeX).
- **Release gaps:** README and `docs/PLAN.md` promises not built yet; CI has no frontend lint or end-to-end tests.

## C. Design debt that the redesign removes

These are not bugs; they are the reasons for the 0.6.2 redesign. Each is covered by a rule in [UI-UX-REDESIGN.md](UI-UX-REDESIGN.md).

| # | Issue | Rule |
| --- | --- | --- |
| C1 | Two primitive libraries (Base UI and Radix) for the same job; the new Select uses Radix | R15 |
| C2 | Two markdown renderers (`react-markdown` and Streamdown) and two highlighters (`highlight.js` and Shiki) | R15 |
| C3 | No single list of agent/run states shared by chat, runs, sidebar and notifications | R1–R4 |
| C4 | No Inbox: results that finish while the user is away are easy to miss | R12 |
| C5 | No command palette; many actions need the mouse | R13–R14 |
| C6 | Long chats and logs are not virtualized | R10 |
| C7 | Fonts depend on the OS (Segoe / Cascadia on Windows), so the app looks different per platform | R17 |
| C8 | Hand-rolled SVG charts can't stream long live curves smoothly | Section 4 (uPlot) |
