<img src="public/logo.svg" width="72" alt="Labmoss logo">

# Labmoss

**A research lab on your desktop.** Labmoss is an open-source Windows app where you chat with an AI research agent that reads your code, runs experiments on your PC or on a free Kaggle GPU, and reports the results back in plain language when each run finishes.

![Labmoss: an AutoResearch loop reports what it kept and what it dropped, with the Overview panel beside it](docs/screenshots/chat-dark.png)

**[Download Labmoss →](https://github.com/codewithdark-git/Labmoss/releases/latest)** for Windows 10 and 11.

Or install it from PowerShell. The script checks the download against the SHA-256 that GitHub lists:

```powershell
irm https://raw.githubusercontent.com/codewithdark-git/Labmoss/main/install.ps1 | iex
```

*The installer is not signed yet, so Windows SmartScreen may warn about one downloaded with a browser. The code and the [build](.github/workflows/release.yml) are public.*

*Labmoss was called LabForge until version 0.5.0. Installing it replaces LabForge and keeps your projects, chats and keys.*

## Why Labmoss

- **Your projects stay folders on your disk.** Runs on this PC work in that folder, like in a terminal, so what your script writes ends up there. Kaggle runs get a copy of it. AutoResearch works in that folder too, without copying it: it keeps a checkpoint of each file it edits and can put it back.
- **Free compute.** Run on this PC, or on Kaggle's free GPUs (about 30 GPU hours a week) with your own Kaggle account.
- **Runs report back.** Launch a long experiment and leave the chat. When it ends, the agent writes up what happened, with the numbers. When it fails, it explains why in plain words and what it will try next.
- **Nothing runs behind your back.** Closing the app ends its work on this PC (it asks first), and opening it again never starts anything by itself.
- **It finds its own data.** The agent searches Kaggle, Hugging Face and the web for datasets, checks size and licence, and downloads them once for all projects.
- **You choose how much the agent may do.** Plan only reads and proposes a plan, Manual asks before every change, Auto asks only for shell commands, GPU runs and runs after it edited files, and YOLO never asks. The **AutoResearch** switch lets it run a whole experiment loop on its own within a run budget.
- **Kaggle projects stay on Kaggle.** When a project's environment is Kaggle, the agent has no local shell at all: every command runs in a Kaggle notebook.
- **Research that compounds.** Every experiment is archived with its metric; Labmoss (not the model) decides keep or discard, and the agent learns from past wins and failures.
- **Open models.** The built-in agent works with NVIDIA NIM, OpenRouter, Groq, Ollama, LM Studio or any OpenAI-compatible endpoint.

## Screenshots

| | |
|---|---|
| ![Home: the week at a glance, projects and the Kaggle GPU quota](docs/screenshots/home-dark.png) | ![Runs: timeline, metric chart, log and what the run used](docs/screenshots/runs-dark.png) |
| ![Research: goal, progress chart, the next step and every experiment](docs/screenshots/research-dark.png) | ![The skill library: read a skill, then install it](docs/screenshots/library-light.png) |

![The chat in the light Ocean theme](docs/screenshots/chat-light.png)

Six colour themes, each light and dark:

![Moss, Ocean, Orchid, Ember, Midnight and Graphite](docs/screenshots/themes.png)

## Features

### One project at a time
- The home screen lists your projects and asks what to work on. Opening a project turns the sidebar into that project: Runs, Research, Literature, Skills, Settings and its chats, with search.
- **Overview, Files and Terminal** open in one resizable right panel.
  - **Overview** shows where runs go, the git branch, your instructions, the project's memory, what the agent has in view, the changed files (read them line by line and commit) and everything that is running. Click a sub-agent to see its steps, or a run to open its page.
  - **Files** is a tree and viewer (code, Markdown, CSV, notebooks with their outputs, images, PDFs) that follows the agent's edits live.
  - **Terminal** is PowerShell in the project folder.
- Six colour themes (Moss, Ocean, Orchid, Ember, Midnight, Graphite), each light and dark, keyboard shortcuts throughout, and short, quiet motion.

### Dashboard
- Every project at a glance: its latest run, key metric and compute used this week.
- **Compute shows only what you use:** CPU time for runs on this PC, Kaggle GPU hours for Kaggle projects.
- Kaggle's live GPU quota, GPU time per project, and recent GPU runs with utilization, memory, power and energy.

### Chat with the agent
- The agent reads and edits files in the project, runs commands and launches experiments.
- Approve or deny each request in a bar just above the message box (Enter approves, Esc denies).
- Pick the model, the effort and the permission mode (**Plan / Manual / Auto / YOLO**) right next to the input.
- **Plan mode** reads files, papers, the web and read-only commands, then proposes a plan card with **Run this plan** and **Revise**.
- **Attach files** with **+**, by dropping or pasting them. They are copied into the project's `inputs/` folder.
- The agent reads PDFs page by page, sees a compact map of the project at the start of every turn (**Context** shows it), and can stop a run on request, on Kaggle too.
- **Write to the agent while it works.** It reads your message before its next step.
- **Undo file changes** under an answer puts the files the agent edited back as they were.
- **Memory:** the agent keeps preferences, decisions, facts and lessons about the project, and every new chat starts with them. You can edit them.
- **Context you can read:** how full the model's window is, what fills it, which files are in view, and an outline of the code it starts every turn with. The oldest part of a long chat becomes a summary instead of being cut off.
- Request limits and lost connections do not end the work: Labmoss waits, tries again and goes on.
- Agent output stays compact: the answer first, and the steps folded into one line ("Worked for 2m · 9 steps") that expands.
- Long runs park the chat; the result arrives as a short report, once, without polling.
- **Effort** (Low, Medium, High, XHigh, Ultra) sets how many steps the agent may take; Ultra adds AutoResearch and the research memory.
- **One agent** for the whole job: it looks up papers, models and datasets, smoke-tests first, then launches the real run.
- Each step shows in plain language with its duration, plus the agent's live plan and any sub-agent's progress.

### Literature
- Search arXiv and OpenAlex from any page. The agent can fetch a paper's open PDF into the project and read it.
- Inside a project, **Save to project** keeps a paper, and agents can save papers too with `save_paper`. Every chat of the project sees the saved list.

### Research and AutoResearch
- Set a goal (metric, direction, target); AutoResearch establishes a baseline, then proposes, runs and records one change at a time until it reaches the target or uses its run budget.
- Settings that differ only in a value run as a batch: the agent launches them together, gets one turn when the last one ends (at once if one fails), and compares them.
- When ideas run out it asks a team at the same time: papers, the best run's curves, and the code. A critic tries to refute a surprising gain before it is kept.
- Labmoss works out from the results which kind of change pays off, and tells the agent when to keep going, try another part or change direction.
- The Research page charts every experiment, marks the best one, and keeps short lessons that every later chat sees.
- The agent can restore the code of the best run after a failed idea.

### Skills and sub-agents
- Skills are `SKILL.md` playbooks (Agent Skills format). Five come bundled; create your own, or browse the Labmoss library and any public GitHub repository, read a skill and install it, for every project or one.
- Type **/** in the message box to pick a skill or an agent.
- The [library](library/README.md) has skills, agents and plugins for ML work.
- The agent can hand a self-contained task to a sub-agent (researcher, explorer, reviewer, or your own) and gets back only the answer. Each one can have its own model, or run on an agent you have installed (Claude Code, Codex, OpenCode, Pi), held to the tools you gave it.
- Sub-agents that only read work at the same time, up to four at once, so a big question is split into parts instead of answered one step after another.

### Hugging Face
- Connect a token to search Hub models, datasets and papers, and push each run (run card, metrics, log, checkpoints; never your code) to a repo, by hand or automatically when a run succeeds.

### Runs
- Live log, metric charts (print `::lf:: {"step": 1, "loss": 0.9}` from your script) and a status timeline.
- **Resources in the side panel:** CPU and memory of the run's own process on this PC, or per-GPU utilization, memory, power and temperature on Kaggle (sampled with `nvidia-smi` every 5 s).
- Kaggle runs pick the accelerator (2 × T4, L4), stream their log while they run, and record how long they waited in Kaggle's queue. Up to two GPU runs queue at once, and after 10 minutes in the queue Labmoss offers another accelerator or a CPU.
- **Sweeps:** write values in braces (`python train.py --lr {1e-3,3e-4}`) to start one run per combination.
- **Compare runs:** what each command changed, results with the best marked, and every metric as one chart with a line per run. The agent has the same comparison as a tool.
- **Run again with changes** from a run's menu.
- **Ask about a run while it trains** (Ctrl+Shift+A). The side chat reads the run's log, numbers and script; it cannot start or change anything.
- **Problems are named early:** a loss that is NaN, climbs or no longer improves, overfitting, an idle GPU, with what to do about each.
- **A stopped local run continues at its last checkpoint,** and a script that would start over is refused before it runs.
- Downloads and uploads show how much is done, the speed and the time left.
- Failed runs show what went wrong, the line of the log that says so, and what to do.

### Settings
- **Global settings** for appearance, notifications, model providers, your Kaggle account and Hugging Face.
- **Project settings** for the folder, run command, environment (this PC or Kaggle), default model, permission and effort, the Hub repo, and extra instructions for the agent.

## Build from source

Requirements: [Node.js](https://nodejs.org) 20+, [Rust](https://rustup.rs) stable and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for Windows.

```bash
npm ci
npm run tauri dev      # run in development
npm run tauri build    # build the installer
```

To use Kaggle, install the CLI (`pip install kaggle`) and paste your API token in **Settings → Kaggle account**.

### End-to-end tests

`npm run e2e` drives a running dev app through its own commands, so Kaggle and Hugging Face calls use the tokens saved in the app. It covers:

- credentials and the Kaggle quota;
- a local run, and continuing a stopped one;
- watching, asking about and steering work while it runs, and undoing an answer's edits;
- small and large Kaggle runs, including the code-dataset path for projects over Kaggle's 1 MB notebook limit, plus queue timing;
- stopping a Kaggle run;
- file uploads, the viewer and the project map;
- project memory, chat summaries, git changes and the skill library;
- papers from several sources, datasets and failure recovery;
- sub-agents, and runs waiting for their turn on Kaggle;
- real agent turns: Plan mode, reading a PDF and `save_paper`;
- with `--hf-repo <you/repo>`, a Hub push.

Start the app with `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` first; see the header of [e2e/run.mjs](e2e/run.mjs) for options.

## Support

Labmoss is free and has no ads. If it helps your research, use **Support us** in the app, or star the repository.

## License

[MIT](LICENSE). Labmoss is a clean-room rebuild inspired by [alphaXiv/OpenResearch](https://github.com/alphaXiv/OpenResearch) (MIT).
