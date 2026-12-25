# LabForge: plan and setup flows

LabForge is an open-source (MIT) Windows desktop workspace for research agents. It is a clean-room rebuild inspired by [alphaXiv/OpenResearch](https://github.com/alphaXiv/OpenResearch) (MIT). It keeps the research loop: project, chat with an agent, experiment, immutable run, metrics, and results back to the agent. It adds:

- **Google sign-in**, used for the Colab backend through Google Drive.
- **Google Colab and Kaggle** as compute backends, using the user's own accounts.
- **Configurable LLM providers** for the built-in agent: NVIDIA NIM, OpenRouter, Groq, Ollama, LM Studio, or any OpenAI-compatible endpoint.
- **Plug-in local agent CLIs**: Claude Code, Codex, Pi and OpenCode.

It runs locally. A local NVIDIA GPU is used when present; without one, remote compute (Kaggle, Colab) still works.

---

## 1. Architecture (v0.1)

```
┌──────────────────────────── LabForge.exe (Tauri 2) ────────────────────────────┐
│  WebView2 UI (React + Tailwind)                                                │
│   Onboarding · Projects · Chat · Runs · Literature · Settings                   │
│            │ invoke() / events                                                 │
│  Rust core ▼                                                                   │
│   db (SQLite, WAL) ─ secrets (Windows Credential Manager)                      │
│   auth::google (OAuth loopback + PKCE) ─ compute::{local, kaggle, colab}       │
│   llm (OpenAI-compatible streaming + tools) ─ agents::{builtin, claude, codex, │
│   pi, opencode} ─ system (GPU / Python / Git / CLI detection) ─ lit (arXiv)    │
└────────────────────────────────────────────────────────────────────────────────┘
        │ child processes (no console window)          │ HTTPS
   claude / codex / pi / opencode / python / kaggle    NIM · OpenRouter · Drive · Kaggle · arXiv
```

**Rules carried over from upstream:**

- Secrets never live in the database or in plain files. They are stored in Credential Manager and injected through environment variables at spawn time.
- Each run has an id. Remote runs start from a snapshot of the folder; local runs work in the folder itself. The runner protocol is: write a `started` file, write the log, then write `exit.json` atomically.
- Metrics are parsed from log lines of the form `::lf:: {"step":10,"loss":1.23}`. The upstream form `::orx::` is also accepted.
- The user's own agent configuration is never edited. Agents run in the project folder with a LabForge system prompt appended.

---

## 2. Setup flows

### 2.0 First-run wizard

```mermaid
flowchart LR
  A[Welcome] --> B[System check<br/>GPU · Python · Git · agent CLIs]
  B --> C[Google sign-in<br/>optional]
  C --> D[Compute<br/>Local GPU · Kaggle · Colab]
  D --> E[LLM providers<br/>NIM · OpenRouter · Groq · Ollama · custom]
  E --> F[Local agents<br/>Claude Code · Codex · Pi · OpenCode]
  F --> G[Create first project]
```

You can skip any step and return to it later from Settings. The wizard is complete when at least one agent works: either a built-in agent with a provider, or a detected local agent CLI.

### 2.1 System check

1. **GPU.** Run `nvidia-smi --query-gpu=name,memory.total,driver_version,utilization.gpu --format=csv`. If that fails, list adapters from `Win32_VideoController`.
2. **Python.** Use `py -3 --version` or `python --version`. Check `torch.cuda.is_available()` when Python is found.
3. **Git.** Run `git --version`.
4. **Agent CLIs.** Resolve `claude`, `codex`, `pi` and `opencode` on `PATH`, plus their `--version` output.
5. Each check shows ✓, ⚠ or ✗, with a fix hint and an install link.

### 2.2 Google sign-in (Colab via Drive)

```mermaid
sequenceDiagram
  participant U as User
  participant A as LabForge
  participant B as Browser
  participant G as Google
  U->>A: Sign in with Google
  A->>A: PKCE verifier + state, bind 127.0.0.1:random
  A->>B: open accounts.google.com/o/oauth2/v2/auth?...redirect_uri=http://127.0.0.1:port
  B->>G: user consents (openid email profile drive.file)
  G->>A: redirect ?code&state to loopback
  A->>G: POST oauth2.googleapis.com/token (code + verifier)
  G->>A: access + refresh token
  A->>A: refresh token → Credential Manager; profile → DB
```

- **OAuth client.** The user brings their own client ID from Google Cloud Console (type "Desktop app"). A built-in client ID can be compiled in with `LABFORGE_GOOGLE_CLIENT_ID`. The wizard links to step-by-step instructions.
- **Scope.** The only data scope is `drive.file`, a non-sensitive scope that reaches only files LabForge creates.

### 2.3 Kaggle

1. Paste your username and key, or import `kaggle.json`.
2. The key is stored in Credential Manager.
3. Verify the credentials with an authenticated request to the Kaggle API.
4. If the `kaggle` CLI is missing, offer **Install kaggle CLI**, which runs `python -m pip install --user kaggle`.
5. Choose defaults: GPU (T4 ×2 or P100), internet on or off.

### 2.4 Google Colab (Drive-sync runner)

```mermaid
sequenceDiagram
  participant A as LabForge
  participant D as Google Drive
  participant C as Colab (browser)
  A->>D: create LabForge/runs/<run>/ ; upload snapshot.zip, lf_runner.py, run.ipynb
  A->>C: open colab.research.google.com/drive/<notebookId>
  Note over C: user picks GPU runtime → Run all
  C->>D: started, run.log (flushed), heartbeat, exit.json
  A->>D: poll every 15s → logs, metrics, status
  A->>D: cancel.request (cooperative cancel)
```

Consumer Colab has no job API, so one click from you is required to start each run. Colab Enterprise, which has a real API, is planned for v0.3.

### 2.5 LLM providers

1. Pick a preset or Custom, then enter the base URL and API key.
2. **Test** calls `GET {base}/models` and lists the models, then you pick a default.
3. Keys go to Credential Manager.

| Preset | Base URL |
|---|---|
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |
| Groq | `https://api.groq.com/openai/v1` |
| Together | `https://api.together.xyz/v1` |
| Ollama (local) | `http://127.0.0.1:11434/v1` |
| LM Studio (local) | `http://127.0.0.1:1234/v1` |
| Custom | any URL; must be HTTPS or loopback |

### 2.6 Local agents

| Agent | Headless launch used by LabForge | Resume |
|---|---|---|
| Claude Code | `claude -p <prompt> --output-format stream-json --verbose --append-system-prompt <playbook> --permission-mode <mode>` | `--resume <session>` |
| Codex | `codex exec --json --skip-git-repo-check -C <dir> -s workspace-write <prompt>` | `codex exec resume <id>` |
| Pi | `pi -p --mode json --append-system-prompt <playbook> [--provider --model] <prompt>` | `--session-id <id>` |
| OpenCode | `opencode run --format json --dir <dir> [-m provider/model] <prompt>` | `-s <session>` |

- The app detects each agent's path and version and lets you enable or disable it.
- You can set a per-agent model override, permission mode and extra environment variables.
- **Route a LabForge provider into the agent.** For example, Pi gets `--provider` and `--api-key` from a configured NIM provider, and OpenCode gets a custom OpenAI-compatible provider through `OPENCODE_CONFIG_CONTENT`.
- The output stream is normalized into message parts (text, reasoning, tool call, tool result) and shown live.
- **Open in terminal** launches the interactive CLI in Windows Terminal, in the project folder.

---

## 3. Versioned roadmap

### v0.1 "Foundation" (this build)

- [x] Tauri 2 shell, SQLite store, Credential Manager secrets
- [x] First-run wizard and Settings for every setup above
- [x] System check (GPU, Python, Git, agent CLIs)
- [x] Google OAuth (PKCE, loopback) with profile and Drive token refresh
- [x] LLM providers: CRUD, test, model list
- [x] Built-in research agent: streaming, tool calling, file tools, shell (with approval), arXiv search, launch and inspect runs
- [x] Local agent adapters (Claude Code, Codex, Pi, OpenCode): detect, stream a turn, resume a session, open in terminal
- [x] Projects (folder plus run command) and chats per project
- [x] Runs: local (GPU env, logs, `::lf::` metrics, cancel), Kaggle (push, status, output), Colab (Drive-sync)
- [x] Runs view with live log and metric charts
- [x] Literature search (arXiv)

### v0.2 "Research loop"

- Local HTTP API plus `labforge mcp` stdio server, so external agents can launch and inspect runs themselves (`lf_run`, `lf_status`, `lf_logs`)
- LabForge skills installed into each agent's native skills folder (`lf-compute`, `lf-results`, …)
- Experiment tree: baseline, children that change one thing, git branch per experiment
- Run notices delivered back into the chat when a run finishes
- Git worktree per chat
- Permission bridge for Claude Code (`--permission-prompt-tool`) and Codex approvals
- Conversation forks and edit/resample

### v0.3 "Scale and polish"

- Colab Enterprise (Vertex AI notebook executions): fully automated Colab runs
- SSH and WSL2 backends; Kaggle dataset snapshots for large repos
- Watcher rules (divergence and NaN tripwires that stop a run)
- Figures and report generation; PubMed and bioRxiv search
- Signed NSIS installer, auto-update, single instance, deep links

### v1.0 "Stable"

- Additive-only schema migrations with a reader-version fence, crash-safe turn leases
- Multi-agent delegation (`delegate`, `wait`, `send`)
- Plugin API for new compute backends and agents
- Accessibility pass, localization

---

## 4. Tracking

Each version is a GitHub milestone, and each bullet is an issue labelled `area:{auth,compute,agents,llm,ui,store}`. Done means the feature works end to end in a release build on Windows 11 and has a short note in `docs/`.
