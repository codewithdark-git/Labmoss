// Typed bridge to the Rust core. Every Rust command is wrapped here; pages import only from this file.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---------- types (mirror Rust serde camelCase) ----------

export type AgentId = "builtin" | "mlintern" | "claude" | "codex" | "pi" | "opencode";
export type ExternalAgentId = Exclude<AgentId, "builtin" | "mlintern">;
/** Agents that run inside Labmoss on the user's LLM providers. */
export const isBuiltinAgent = (a: string) => a === "builtin" || a === "mlintern";
export type Backend = "local" | "kaggle" | "colab";
export type RunStatus =
  | "submitting" | "waiting_user" | "queued" | "running"
  /** "diverged": it ran to its end, but the loss became NaN. */
  | "succeeded" | "diverged" | "failed" | "cancelled" | "lost";

export interface Project {
  id: string; name: string; path: string; runCommand: string;
  defaultBackend: Backend; createdAt: number;
  /** Project-level settings: defaults for new chats and runs in this project. */
  settings: ProjectSettings;
}

/** Built-in agent permission modes. "ask" is labelled Manual. */
export type PermissionMode = "ask" | "auto" | "yolo" | "plan";
export const PERMISSION_INFO: Record<PermissionMode, { label: string; hint: string }> = {
  ask: { label: "Manual", hint: "You approve every file change, shell command and run." },
  auto: { label: "Auto", hint: "Reads, edits inside the project and Kaggle CPU runs go ahead, and so does a local run of the project command. Shell commands, Kaggle GPU runs and a local run after the agent changed files ask first." },
  yolo: { label: "YOLO", hint: "Everything runs without asking, including shell commands and Kaggle GPU runs." },
  plan: { label: "Plan", hint: "The agent only reads, searches and runs read-only commands, then proposes a plan you can run or revise. Nothing is changed." },
};

export const AUTORESEARCH_HINT =
  "The agent runs an autonomous research loop: it proposes an idea, edits, runs, keeps or discards by the goal metric and goes again, until the target or the experiment budget is reached. With Auto, edits and runs of a project script go ahead without asking.";

/** How hard the agent works per turn. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "ultra";
export const EFFORT_INFO: Record<Effort, { label: string; short: string; hint: string }> = {
  low: { label: "Low", short: "Low", hint: "Quick answers, up to 15 tool steps, no plan. Models that can think less do so." },
  medium: { label: "Medium", short: "Med", hint: "Balanced. Up to 40 tool steps." },
  high: { label: "High", short: "High", hint: "Plans multi-step work and verifies results, with deeper model thinking where supported. Up to 80 steps." },
  xhigh: { label: "Extra high", short: "X-High", hint: "Plans, researches with a sub-agent and reviews code before every run. Up to 150 steps." },
  ultra: { label: "Ultra", short: "Ultra", hint: "Everything: the full ML workflow, research and reviewer sub-agents, skills, research memory and self-improvement across runs, Hub publishing. Up to 300 steps." },
};

export interface ResearchGoal {
  objective: string; metric: string; direction: "max" | "min";
  baseline?: number | null; target?: number | null; maxRuns?: number | null; allowGpu: boolean;
}

export interface ProjectSettings {
  defaultProviderId?: string | null;
  defaultModel?: string | null;
  defaultPermission?: PermissionMode | null;
  defaultAutoresearch?: boolean;
  kaggleGpu: boolean;
  kaggleAccelerator?: string | null;
  instructions: string;
  defaultEffort?: Effort | null;
  hfRepo?: string | null;
  hfAutoPush?: boolean;
  goal?: ResearchGoal | null;
}

/** Kaggle accelerators a run can request (P100 is retired and falls back to T4). */
/** `limited`: Kaggle gives it only for some competitions, so a run asking for it may never start. */
export const KAGGLE_ACCELERATORS: { id: string; label: string; limited?: boolean }[] = [
  { id: "NvidiaTeslaT4", label: "2 × T4 (16 GB each)" },
  { id: "NvidiaL4X1", label: "1 × L4 (24 GB), only for some competitions", limited: true },
  // Kaggle's own id without a number of GPUs.
  { id: "NvidiaL4", label: "L4, Kaggle decides how many (24 GB each), only for some competitions", limited: true },
];

export interface Chat {
  id: string; projectId: string; title: string; agent: AgentId;
  providerId?: string | null; model?: string | null; nativeSessionId?: string | null;
  permissionMode: string; createdAt: number; updatedAt: number;
  effort: Effort;
  /** AutoResearch switch (next to the effort slider). */
  autoresearch?: boolean;
}

export type ToolStatus = "pending_approval" | "running" | "done" | "error" | "denied";
export type Part =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool"; id: string; name: string; input: string; output?: string; status: ToolStatus; startedAt?: number | null; endedAt?: number | null; waitedMs?: number | null }
  | { type: "error"; text: string }
  /** Written by the user while the agent worked, where the agent read it. */
  | { type: "said"; id: string; text: string }
  | { type: "notice"; runId?: string | null; kind: NoticeKind; title: string; detail: string };

/** `started`: a Kaggle run left the queue and began running (it may have waited a long time). */
/** `model`: another model answers, because the chosen one does not respond. */
export type NoticeKind = "terminal" | "attention" | "recovered" | "started" | "shell_done" | "model";

export interface Message {
  id: string; chatId: string; role: "user" | "assistant"; parts: Part[]; createdAt: number;
  /** Notice deliveries: shown as a compact card, not a user bubble. */
  hidden?: boolean;
}

export type ChatState = "idle" | "thinking" | "running_tools" | "waiting_approval" | "waiting_run" | "paused" | "error";
export interface ChatStatus { chatId: string; state: ChatState; message: string; updatedAt: number }

export interface Notice {
  id: string; chatId: string; runId?: string | null; kind: NoticeKind;
  payload: Record<string, unknown>; createdAt: number; deliveredTurnId?: string | null;
}

export interface KaggleQuota {
  source: "cli" | "estimate" | "unavailable";
  usedS?: number | null; totalS?: number | null; refreshAt?: string | null; fetchedAt: number; detail?: string | null;
}
export interface GpuSample {
  name: string; utilPct?: number | null; memUsedMb?: number | null; memTotalMb?: number | null;
  powerW?: number | null; powerLimitW?: number | null; tempC?: number | null;
}
export interface ComputeStatus {
  cpuPct: number; ramUsedMb: number; ramTotalMb: number; gpus: GpuSample[];
  gpuSource: "nvidia-smi" | "none"; activeRuns: Run[]; sampledAt: number;
}

export interface Run {
  id: string; projectId: string; chatId?: string | null; backend: Backend; command: string;
  status: RunStatus; exitCode?: number | null; externalUrl?: string | null;
  handle: Record<string, unknown>; metrics: Record<string, number>; note?: string | null;
  gpu: boolean; createdAt: number; startedAt?: number | null; endedAt?: number | null;
  /** What the run's own numbers say, computed by Labmoss (never by a model). */
  facts?: RunFacts | null;
}
/** The step count went back. "restart": training began again. "phase": a new epoch or stage counts from its own start. "unclear": either one, the log does not say. */
export interface StepReset { from: number; to: number; t: number; kind: "restart" | "phase" | "unclear" }
/** NaN or infinite values of one metric in a row. */
export interface InvalidValues { key: string; step?: number | null; count: number; recoveredAt?: number | null }
export interface RunFacts {
  firstStep?: number | null; lastStep?: number | null; maxStep?: number | null; points: number;
  resets: StepReset[]; invalid: InvalidValues[];
  /** The step this run was meant to go on from (Continue, Resume, or what its note claims). */
  expectedStep?: number | null;
  /** It was meant to continue, but its first step is far below expectedStep. */
  startedOver: boolean;
  /** One line that answers "is it working?". */
  health: { level: "good" | "warn" | "bad" | "neutral"; text: string };
}
/** How a stopped run can go on. "checkpoint": Labmoss passes the file and step. "repeat": the same command again, for scripts that find their own checkpoint. */
export interface ContinueInfo { how: "checkpoint" | "repeat"; step?: number | null; checkpoint?: RunCheckpoint | null; note?: string | null }
/** In the order the script logged them. value is null for NaN or infinity; step is null when the line had none. */
export interface MetricPoint { step: number; key: string; value: number | null; t: number }
export interface LogChunk { text: string; offset: number; size: number }

export interface Gpu { name: string; memoryMb?: number | null; driver?: string | null; cuda: boolean }
export interface CheckItem { found: boolean; version?: string | null; path?: string | null; detail?: string | null }
export interface SystemReport {
  os: string;
  gpus: Gpu[];
  python: CheckItem & { torch?: string | null; torchCuda?: boolean | null };
  git: CheckItem;
  node: CheckItem;
  kaggleCli: CheckItem;
}

export interface AgentInfo {
  id: ExternalAgentId; name: string; installed: boolean; path?: string | null; version?: string | null;
  enabled: boolean; model?: string | null; extraArgs?: string | null;
  env: Record<string, string>; providerId?: string | null; permissionMode: string;
  installHint: string; docsUrl: string;
}
export interface AgentConfigInput {
  enabled: boolean; model?: string | null; extraArgs?: string | null;
  env?: Record<string, string>; providerId?: string | null; permissionMode?: string;
}

export type ProviderPreset = "nim" | "openrouter" | "groq" | "together" | "ollama" | "lmstudio" | "openai" | "custom";
export interface Provider {
  id: string; name: string; preset: ProviderPreset; baseUrl: string;
  defaultModel?: string | null; models: string[]; hasKey: boolean; enabled: boolean;
}
export interface ModelStatus {
  ok: boolean; reason?: string | null; checkedAt: number;
  /** Down at the provider for now; asked again soon. */
  temporary?: boolean;
  /** False when it refuses requests with tools, which the agent works through. */
  tools?: boolean | null;
}
/** Which of a provider's models answered a one-token test, and the check that is running. */
export interface ModelCheck {
  providerId: string; running: boolean; done: number; total: number; error?: string | null;
  /** What a chat without its own model uses: the default, or a working one while the default does not work. */
  defaultModel?: string | null;
  results: Record<string, ModelStatus>;
}
export interface ProviderInput {
  id?: string; name: string; preset: ProviderPreset; baseUrl: string;
  apiKey?: string; defaultModel?: string | null; enabled?: boolean;
}
export interface ProviderTest { ok: boolean; models: string[]; error?: string | null }

export interface GoogleStatus {
  signedIn: boolean; email?: string | null; name?: string | null; picture?: string | null;
  clientConfigured: boolean; clientId?: string | null;
  /** Sign-in uses the OAuth client built into this Labmoss build; no user setup needed. */
  builtIn: boolean;
}
export interface KaggleStatus { configured: boolean; username?: string | null; cliInstalled: boolean; cliVersion?: string | null }

export interface Paper {
  id: string; title: string; authors: string[]; summary: string; published: string;
  url: string; pdfUrl?: string | null; source: string;
  doi?: string | null; venue?: string | null; citations?: number | null;
}

/** The project map the agent gets at the start of each turn. */
export interface ContextMap {
  text: string; files: number; dirs: number; readme?: string | null; configs: string[]; pdfs: string[]; truncated: boolean;
  /** Python files whose classes and functions it lists. */
  outlined: number;
}

/** How full the model's window is after the agent's last step (tokens). */
export interface ContextUse {
  chatId: string; model: string; used: number; window: number; reserved: number;
  /** Counted by the server; otherwise an estimate. */
  exact: boolean;
  parts: {
    rules: number; tools: number; instructions: number; memory: number; map: number; skills: number; sources: number;
    summary: number; chat: number; results: number;
  };
  /** Project files whose text it has, newest first; `dropped` ones were taken out again to save room. */
  files: { path: string; dropped: boolean }[];
  at: number;
}

/** The summary that stands for a long chat's older messages. */
export interface Checkpoint {
  /** The last message it covers. */
  upto: string; text: string; byModel: boolean; messages: number; before: number; after: number; createdAt: number;
}

export type MemoryKind = "preference" | "decision" | "fact" | "lesson";
/** One thing the agents remember about a project. */
export interface Memory {
  id: string; kind: MemoryKind; text: string; chatId?: string | null; experimentId?: string | null; createdAt: number; updatedAt: number;
}

export interface GitChange { path: string; status: "added" | "modified" | "deleted" | "renamed" | "conflict"; added?: number | null; removed?: number | null }
export interface GitInfo {
  installed: boolean; repo: boolean; branch?: string | null; remote?: string | null; remoteUrl?: string | null;
  ahead: number; behind: number; changes: GitChange[]; added: number; removed: number;
  /** Changed files beyond the listed ones. */
  more: number;
  /** The project is a folder of a larger repository. */
  inside: boolean;
}

/** A paper saved to a project's literature list (by the user or an agent's save_paper). */
export interface SavedPaper {
  id: string; projectId: string; title: string; authors: string[]; year?: string | null;
  source?: string | null; url?: string | null; note?: string | null; chatId?: string | null;
  /** The PDF inside the project, when one was saved. */
  pdfPath?: string | null;
  createdAt: number; updatedAt: number;
}
export interface PaperInput {
  title: string; authors: string[]; year?: string | null; source?: string | null; url?: string | null; note?: string | null;
}

/** A dataset a project used: found or downloaded by the agent, or attached to a run. */
export interface SavedDataset {
  projectId: string; key: string; source: "hf" | "kaggle" | "competition" | "web";
  path?: string | null; bytes: number; files: number; license?: string | null; url: string;
  chatId?: string | null; createdAt: number;
  /** The download is complete and still on this PC. */
  present: boolean;
  runs: string[];
}

/** Why a run failed, read from its log by Labmoss. */
export interface RunFailure {
  kind: string; title: string; evidence?: string | null; cause: string; next: string; user: string;
  /** Failures of this kind in a row in the chat, this one included. */
  attempt: number;
}

/** `undone`: put back already, so it can be done again. */
export interface UndoFile { path: string; created: boolean; changedSince: boolean; undone: boolean }
/** Lines an answer added and removed in a file, its first state against its last. `path`: relative to the project. */
export interface AnswerChange { path: string; added: number; removed: number; created: boolean }

/** What an open approval would do, worked out by Labmoss and not by the model. */
export interface ApprovalInfo {
  /** The shell a command would use, in words. */
  shell?: string | null; backend?: Backend | null; gpu?: boolean | null;
  /** The run a continue_run goes on from: the agent may have named it by its label. */
  run?: string | null;
  /** What "Always allow" would save, in words; null when this call cannot be allowed for good. */
  rule?: string | null;
  /** Unified diff when a whole file is replaced. */
  diff?: string | null;
}
/** Something the user allowed for good in one project. */
export interface PermissionRule { id: string; tool: string; pattern: string; label: string; createdAt: number }

/** A problem read from a run's numbers. "stop": going on wastes the time. */
export interface Finding { level: "stop" | "warn" | "info"; kind: string; title: string; detail: string; hint: string }

/** A download or upload Labmoss is doing. Sizes in bytes. */
export interface Transfer {
  id: number; kind: "download" | "upload"; what: string; place: string; runId?: string | null;
  done: number; total?: number | null; speed?: number | null; leftS?: number | null; note?: string | null;
  state: "active" | "done" | "stopped"; startedAt: number;
}

/** Where a run is right now (the same for Kaggle and this PC). */
export interface RunProgress {
  stage: "preparing" | "queued" | "running" | "finishing" | "done";
  reason?: string | null; step?: number | null; total?: number | null; unit: "step" | "epoch";
  /** Where a resumed run started. */
  from?: number | null;
  elapsedMs?: number | null; leftMs?: number | null; tail: string[];
}

export interface LaunchInput {
  projectId: string; backend?: Backend; command?: string; chatId?: string; gpu?: boolean;
  /** Kaggle accelerator id; defaults to the project's, then NvidiaTeslaT4. */
  accelerator?: string; note?: string;
  /** Id of a stopped run to continue from its last checkpoint and step. */
  resumeFrom?: string;
  /** Path of the checkpoint the user confirmed, when it is outside the run's own output folder. */
  resumeOk?: string;
  /** Id of an ended run to go on with: its own command again, whatever `command` says. */
  continueFrom?: string;
}
export interface RunCheckpoint { runId: string; path: string; step?: number | null; /** Saved in a run's own output folder. */ own: boolean }

// ---------- resources (only the compute a run actually used) ----------

export interface ResourceSample {
  t: number; source: "local" | "kaggle";
  cpuPct?: number | null; ramMb?: number | null;
  gpuIndex?: number | null; gpuName?: string | null; gpuUtil?: number | null;
  gpuMemMb?: number | null; gpuMemTotalMb?: number | null; powerW?: number | null; tempC?: number | null;
}
export interface ResourceSummary {
  kind: "gpu" | "cpu" | "none"; samples: number;
  avgCpuPct?: number | null; peakCpuPct?: number | null; peakRamMb?: number | null;
  gpuName?: string | null; gpuCount: number; avgGpuUtil?: number | null; peakGpuUtil?: number | null;
  peakGpuMemMb?: number | null; gpuMemTotalMb?: number | null;
  avgPowerW?: number | null; peakPowerW?: number | null; peakTempC?: number | null; energyWh?: number | null;
}
export interface RunResources { samples: ResourceSample[]; summary: ResourceSummary }
export interface RunUsage {
  runId: string; projectId: string; backend: Backend; gpu: boolean; accelerator?: string | null;
  status: RunStatus; durationS?: number | null; endedAt?: number | null; summary: ResourceSummary;
}
export interface ProjectUsage {
  projectId: string; name: string; defaultBackend: Backend;
  localSecondsWeek: number; kaggleCpuSecondsWeek: number; kaggleGpuSecondsWeek: number;
  runsWeek: number; activeRuns: number; lastRunAt?: number | null;
}
/** A section is present only when that compute is actually used. */
export interface ComputeOverview {
  local?: { activeRuns: number; secondsWeek: number; recent: RunUsage[] } | null;
  kaggle?: {
    configured: boolean; quota?: KaggleQuota | null; activeRuns: number;
    gpuSecondsWeek: number; cpuSecondsWeek: number; recent: RunUsage[];
  } | null;
  byProject: ProjectUsage[];
}

// ---------- commands ----------

export interface HfStatus { configured: boolean; user?: string | null; libInstalled: boolean; libVersion?: string | null }

export interface Experiment {
  id: string; projectId: string; runId?: string | null; parentId?: string | null; chatId?: string | null;
  hypothesis: string; change: string; metric?: number | null;
  status: "keep" | "discard" | "crash" | "baseline"; lesson: string; createdAt: number;
  /** What kind of change it was, and the metric expected before the run. */
  area: string; expected?: number | null;
  /** The best value on the way and the last one; the last is the result. */
  best?: number | null; last?: number | null;
  /** Why the result cannot be relied on; empty when it was checked. */
  doubt?: string | null;
  /** Set when Labmoss recorded the run by itself ("max acc"); empty once an agent described it. */
  scoredBy?: string | null;
}
export interface Lesson { id: string; text: string; experimentId?: string | null; createdAt: number }
/** What the experiments so far say about the next one. */
export interface Strategy {
  phase: "baseline" | "fix" | "exploit" | "widen" | "jump" | "done"; sinceBest: number;
  areas: { area: string; tried: number; kept: number }[];
  /** Against the first result; positive is better. */
  gain?: number | null; predicted: number; hopeful: number; advice: string;
}
export interface ResearchOverview {
  goal?: ResearchGoal | null; experiments: Experiment[]; lessons: Lesson[];
  bestId?: string | null; suggestedParentId?: string | null; targetReached: boolean;
  /** The target in the unit the runs report. */
  target?: number | null; strategy?: Strategy | null;
  /** Runs of its AutoResearch budget that each chat has used, also those that are in no experiment. */
  chatRuns: Record<string, number>;
}

export interface Skill { name: string; description: string; scope: "global" | "project"; path: string; enabled: boolean; bundled: boolean }
export type ShelfSource = { kind: "library" } | { kind: "github"; owner: string; repo: string; commit: string };
export interface ShelfItem { kind: "skill" | "agent"; main: string; label: string; files: string[] }
export interface Shelf { source: ShelfSource; title: string; items: ShelfItem[] }
export interface LibraryPreview { kind: "skill" | "agent"; name: string; description: string; tools: string[]; text: string; installed: boolean }
export interface AgentDef { name: string; description: string; tools: string[]; prompt: string; path: string; builtin: boolean;
  /** Installed agent CLI it runs on; null = Labmoss. */
  runsOn?: ExternalAgentId | null; providerId?: string | null; model?: string | null }
/** The user's choices for one sub-agent; null = as defined. */
export interface RoleConfig { runsOn: ExternalAgentId | null; providerId: string | null; model: string | null; tools: string[] | null }
/** Tools a custom sub-agent may use. */
export const SUB_AGENT_TOOLS = ["list_files", "read_file", "search_papers", "get_paper", "web_search", "fetch_url", "hf_search", "find_dataset", "inspect_dataset", "use_skill", "run_status", "research_state", "write_file", "edit_file", "run_shell"];

/** A configured service that can write speech down (dictation.rs). */
export interface DictationEngine { id: string; name: string; host: string; model: string; /** Hands the audio on to another company. */ passesOn: boolean; allowed: boolean }

/** A language this PC can write down by itself (speech.rs). */
export interface SpeechLanguage {
  id: string;
  /** Its files are on this PC. */
  here: boolean;
  /** Left to download: its own files, and those that all languages share. */
  bytes: number; shared: number;
  /** Languages in the same files. */
  with: string[];
}

export const api = {
  // settings
  getSettings: () => invoke<Record<string, unknown>>("get_settings"),
  setSetting: (key: string, value: unknown) => invoke<void>("set_setting", { key, value }),

  // system
  systemCheck: () => invoke<SystemReport>("system_check"),
  /** pip install --user <pkg>; returns combined output */
  installPythonPackage: (pkg: string) => invoke<string>("install_python_package", { pkg }),

  // google
  googleStatus: () => invoke<GoogleStatus>("google_status"),
  googleSetClient: (clientId: string, clientSecret?: string) =>
    invoke<GoogleStatus>("google_set_client", { clientId, clientSecret }),
  /** Import the client_secret_*.json downloaded from Google Cloud Console (Desktop app client). */
  googleImportClient: (path: string) => invoke<GoogleStatus>("google_import_client", { path }),
  /** Opens the system browser and resolves after the loopback redirect (5 min timeout). */
  googleSignIn: () => invoke<GoogleStatus>("google_sign_in"),
  googleSignOut: () => invoke<GoogleStatus>("google_sign_out"),

  // kaggle
  kaggleStatus: () => invoke<KaggleStatus>("kaggle_status"),
  /** Verifies against the Kaggle API before saving. */
  kaggleSave: (username: string, key: string) => invoke<KaggleStatus>("kaggle_save", { username, key }),
  kaggleClear: () => invoke<KaggleStatus>("kaggle_clear"),

  // providers
  listProviders: () => invoke<Provider[]>("list_providers"),
  saveProvider: (input: ProviderInput) => invoke<Provider>("save_provider", { input }),
  deleteProvider: (id: string) => invoke<void>("delete_provider", { id }),
  testProvider: (id: string) => invoke<ProviderTest>("test_provider", { id }),
  checkModels: (providerId: string, again: boolean) => invoke<ModelCheck>("check_models", { providerId, again }),

  // dictation
  /** Services the user has a key for that can write speech down, best first. */
  dictationEngines: () => invoke<DictationEngine[]>("dictation_engines"),
  dictationAllow: (engine: string, allow: boolean) => invoke<void>("dictation_allow", { engine, allow }),
  /** `audio` is base64. Rejects with { kind, message }. */
  dictate: (engine: string, audio: string, mime: string, language: string, terms: string[]) => invoke<string>("dictate", { engine, audio, mime, language, terms }),
  speechLanguages: () => invoke<SpeechLanguage[]>("speech_languages"),
  /** Rejects with "stopped" after speechDownloadStop. */
  speechDownload: (language: string, onProgress: (p: { done: number; total: number }) => void) => {
    const channel = new Channel<{ done: number; total: number }>();
    channel.onmessage = onProgress;
    return invoke<void>("speech_download", { language, onProgress: channel });
  },
  speechDownloadStop: () => invoke<void>("speech_download_stop"),
  speechRemove: (language: string) => invoke<void>("speech_remove", { language }),
  /** Begins to write down on this PC; the pieces go to speechPush in order. All reject with { kind, message }. */
  speechStart: (language: string, terms: string[]) => invoke<number>("speech_start", { language, terms }),
  /** `pcm`: base64 of 16 kHz 16-bit samples. Resolves with the text so far. */
  speechPush: (id: number, pcm: string) => invoke<string>("speech_push", { id, pcm }),
  speechFinish: (id: number) => invoke<string>("speech_finish", { id }),
  speechCancel: (id: number) => invoke<void>("speech_cancel", { id }),
  /** Opens Windows voice typing (Win+H) for the box that has the focus. */
  windowsVoiceTyping: () => invoke<void>("windows_voice_typing"),
  openMicrophoneSettings: () => invoke<void>("open_microphone_settings"),

  // local agents
  detectAgents: () => invoke<AgentInfo[]>("detect_agents"),
  saveAgentConfig: (id: ExternalAgentId, config: AgentConfigInput) =>
    invoke<AgentInfo>("save_agent_config", { id, config }),
  /** Ask the installed agent one short question, read-only, in an empty folder. */
  testAgent: (id: ExternalAgentId) => invoke<{ ok: boolean; message: string; ms: number }>("test_agent", { id }),
  webSearchStatus: () => invoke<{ provider: "brave" | "tavily"; configured: boolean }>("web_search_status"),
  /** key: null keeps the saved one, "" removes it. A new key is tried before it is saved. */
  saveWebSearch: (provider: "brave" | "tavily", key: string | null) => invoke<{ provider: "brave" | "tavily"; configured: boolean }>("save_web_search", { provider, key }),
  openAgentTerminal: (id: ExternalAgentId, projectId: string) =>
    invoke<void>("open_agent_terminal", { id, projectId }),

  // projects
  listProjects: () => invoke<Project[]>("list_projects"),
  /** Omit `settings` to keep the project's current settings. */
  saveProject: (input: { id?: string; name: string; path: string; runCommand?: string; defaultBackend?: Backend; settings?: ProjectSettings; createFolder?: boolean }) =>
    invoke<Project>("save_project", { input }),
  deleteProject: (id: string) => invoke<void>("delete_project", { id }),

  // chats
  listChats: (projectId: string) => invoke<Chat[]>("list_chats", { projectId }),
  saveChat: (input: {
    id?: string; projectId: string; agent: AgentId; providerId?: string | null;
    model?: string | null; title?: string; permissionMode?: string; effort?: Effort; autoresearch?: boolean;
  }) => invoke<Chat>("save_chat", { input }),
  deleteChat: (id: string) => invoke<void>("delete_chat", { id }),
  getMessages: (chatId: string) => invoke<Message[]>("get_messages", { chatId }),
  /** Tell the working agent something; null when it is not working any more. */
  say: (chatId: string, text: string) => invoke<string | null>("say", { chatId, text }),
  undoFiles: (messageId: string) => invoke<UndoFile[]>("undo_files", { messageId }),
  /** `path`: only this file. */
  undoAnswer: (chatId: string, messageId: string, path?: string) => invoke<UndoFile[]>("undo_answer", { chatId, messageId, path: path ?? null }),
  redoAnswer: (chatId: string, messageId: string, path?: string) => invoke<UndoFile[]>("redo_answer", { chatId, messageId, path: path ?? null }),
  answerChanges: (messageId: string) => invoke<AnswerChange[]>("answer_changes", { messageId }),
  sendMessage: (chatId: string, text: string) => invoke<string>("send_message", { chatId, text }),
  stopTurn: (chatId: string) => invoke<void>("stop_turn", { chatId }),
  /** `always`: also save the rule that approvalInfo describes, for this project. */
  approveTool: (chatId: string, callId: string, approved: boolean, always = false) =>
    invoke<boolean>("approve_tool", { chatId, callId, approved, always }),
  approvalInfo: (chatId: string, callId: string) => invoke<ApprovalInfo | null>("approval_info", { chatId, callId }),
  listPermissionRules: (projectId: string) => invoke<PermissionRule[]>("list_permission_rules", { projectId }),
  deletePermissionRule: (projectId: string, id: string) => invoke<void>("delete_permission_rule", { projectId, id }),
  runningTurns: () => invoke<string[]>("running_turns"),
  listNotices: (chatId?: string) => invoke<Notice[]>("list_notices", { chatId }),
  chatStatuses: () => invoke<ChatStatus[]>("chat_statuses"),

  // compute profile
  getComputeStatus: () => invoke<ComputeStatus>("get_compute_status"),
  getKaggleQuota: () => invoke<KaggleQuota>("get_kaggle_quota"),
  refreshKaggleQuota: () => invoke<KaggleQuota>("refresh_kaggle_quota"),
  /** Whole-app compute picture for the dashboard (only sections in use). */
  computeOverview: () => invoke<ComputeOverview>("compute_overview"),
  getRunResources: (id: string) => invoke<RunResources>("get_run_resources", { id }),

  // runs
  /** Ask Kaggle about a run now; false when nothing is following it. */
  checkRun: (id: string) => invoke<boolean>("check_run", { id }),
  launchRun: (input: LaunchInput) => invoke<Run>("launch_run", { input }),
  listRuns: (projectId?: string) => invoke<Run[]>("list_runs", { projectId }),
  isAdmin: () => invoke<boolean>("app_is_admin"),
  restartAsAdmin: () => invoke<void>("restart_as_admin"),
  getRun: (id: string) => invoke<Run>("get_run", { id }),
  getRunLog: (id: string, offset: number) => invoke<LogChunk>("get_run_log", { id, offset }),
  /** `from`: how many points are here already; only later ones come back. */
  getRunMetrics: (id: string, from = 0) => invoke<MetricPoint[]>("get_run_metrics", { id, from }),
  runProgress: (id: string) => invoke<RunProgress>("run_progress", { id }),
  /** How an ended run can go on; null when it cannot. */
  continueInfo: (id: string) => invoke<ContinueInfo | null>("continue_info", { id }),
  runCheckpoint: (id: string) => invoke<RunCheckpoint | null>("run_checkpoint", { id }),
  /** Exactly what a launch resuming this run would load. */
  resumeSource: (id: string) => invoke<RunCheckpoint | null>("resume_source", { id }),
  runHealth: (id: string) => invoke<Finding[]>("run_health", { id }),
  /** Ask about a run; the answer also streams through `events.onRunChat`. */
  askRun: (runId: string, askId: string, question: string, history: { role: string; text: string }[], analyze: boolean) =>
    invoke<string>("ask_run", { runId, askId, question, history, analyze }),
  stopAsk: (askId: string) => invoke<void>("stop_ask", { askId }),
  listTransfers: () => invoke<Transfer[]>("list_transfers"),
  runFailure: (id: string) => invoke<RunFailure | null>("run_failure", { id }),
  /** Stop a Kaggle run and launch it again on another accelerator; null = CPU. */
  /** Stop a Kaggle run and start it again: on another Kaggle machine, or `to: "local"` on this PC. */
  moveRun: (id: string, accelerator: string | null, to?: "kaggle" | "local") => invoke<Run>("move_run", { id, accelerator, to: to ?? null }),
  /** Asks the run to end and lets it save. Called again while it is stopping (handle.stoppingAt), it ends at once. */
  cancelRun: (id: string) => invoke<Run>("cancel_run", { id }),
  abandonRun: (id: string) => invoke<Run>("abandon_run", { id }),
  deleteRun: (id: string) => invoke<void>("delete_run", { id }),
  runDirPath: (id: string) => invoke<string>("run_dir_path", { id }),

  // literature
  searchPapers: (query: string, max = 15) => invoke<{ papers: Paper[]; notes: string[] }>("search_papers", { query, max }),
  /** Find one paper (DOI, arXiv id, link or title), save its open PDF into the project and list it. */
  getPaper: (projectId: string, reference: string) => invoke<{ paper: SavedPaper; noPdf?: string | null }>("get_paper", { projectId, reference }),
  chatContext: (chatId: string) => invoke<ContextUse | null>("chat_context", { chatId }),
  chatCheckpoint: (chatId: string) => invoke<Checkpoint | null>("chat_checkpoint", { chatId }),
  compactChat: (chatId: string) => invoke<Checkpoint>("compact_chat", { chatId }),
  listMemory: (projectId: string) => invoke<Memory[]>("list_memory", { projectId }),
  saveMemory: (projectId: string, kind: MemoryKind, text: string, id?: string) => invoke<Memory>("save_memory", { projectId, id: id ?? null, kind, text }),
  deleteMemory: (projectId: string, id: string) => invoke<void>("delete_memory", { projectId, id }),
  gitInfo: (projectId: string) => invoke<GitInfo>("git_info", { projectId }),
  gitDiff: (projectId: string, path: string) => invoke<string>("git_diff", { projectId, path }),
  gitCommit: (projectId: string, message: string, paths: string[]) => invoke<string>("git_commit", { projectId, message, paths }),
  projectContext: (projectId: string) => invoke<ContextMap>("project_context", { projectId }),
  listProjectPapers: (projectId: string) => invoke<SavedPaper[]>("list_project_papers", { projectId }),
  saveProjectPaper: (projectId: string, paper: PaperInput) => invoke<SavedPaper>("save_project_paper", { projectId, paper }),
  deleteProjectPaper: (id: string) => invoke<void>("delete_project_paper", { id }),

  // datasets
  listDatasets: (projectId: string) => invoke<SavedDataset[]>("list_datasets", { projectId }),
  deleteDataset: (projectId: string, key: string, files: boolean) => invoke<void>("delete_dataset", { projectId, key, files }),
  datasetsDir: () => invoke<{ path: string; free: number | null }>("datasets_dir"),

  // hugging face
  hfStatus: () => invoke<HfStatus>("hf_status"),
  hfSave: (token: string) => invoke<HfStatus>("hf_save", { token }),
  hfClear: () => invoke<HfStatus>("hf_clear"),
  hfPushRun: (runId: string, withOutputs = true) => invoke<string>("hf_push_run", { runId, withOutputs }),

  // research memory
  researchOverview: (projectId: string) => invoke<ResearchOverview>("research_overview", { projectId }),
  deleteExperiment: (id: string) => invoke<void>("delete_experiment", { id }),
  saveLesson: (projectId: string, text: string) => invoke<Lesson>("save_lesson", { projectId, text }),
  deleteLesson: (id: string) => invoke<void>("delete_lesson", { id }),

  // skills + sub-agents
  listSkills: (projectId?: string | null) => invoke<Skill[]>("list_skills", { projectId: projectId ?? null }),
  readSkill: (path: string) => invoke<string>("read_skill", { path }),
  saveSkill: (scope: "global" | "project", content: string, projectId?: string | null) =>
    invoke<Skill>("save_skill", { scope, content, projectId: projectId ?? null }),
  /** What can be installed: the library for "", else owner/repo or a GitHub link. */
  browseLibrary: (place: string) => invoke<Shelf>("browse_library", { place }),
  previewLibraryItem: (source: ShelfSource, item: ShelfItem) => invoke<LibraryPreview>("preview_library_item", { source, main: item.main, label: item.label }),
  installLibraryItem: (source: ShelfSource, item: ShelfItem, scope: "global" | "project", projectId?: string | null) =>
    invoke<string>("install_library_item", { source, main: item.main, label: item.label, scope, projectId: projectId ?? null }),
  deleteSkill: (path: string) => invoke<void>("delete_skill", { path }),
  setSkillEnabled: (name: string, enabled: boolean) => invoke<void>("set_skill_enabled", { name, enabled }),
  listAgentDefs: () => invoke<AgentDef[]>("list_agent_defs"),
  saveAgentDef: (d: { name: string; description: string; tools: string[]; prompt: string }) => invoke<AgentDef>("save_agent_def", d),
  saveAgentRole: (name: string, config: RoleConfig) => invoke<AgentDef>("save_agent_role", { name, config }),
  deleteAgentDef: (name: string) => invoke<void>("delete_agent_def", { name }),

  // project files (right panel) and attachments
  listDir: (projectId: string, path = "") => invoke<FileEntry[]>("list_dir", { projectId, path }),
  findFiles: (projectId: string, query: string) => invoke<FileEntry[]>("find_files", { projectId, query }),
  readProjectFile: (projectId: string, path: string) => invoke<FilePreview>("read_project_file", { projectId, path }),
  importFiles: (projectId: string, paths: string[], dest?: string) => invoke<string[]>("import_files", { projectId, paths, dest: dest ?? null }),
  saveAttachment: (projectId: string, name: string, data: string, dest?: string) =>
    invoke<string>("save_attachment", { projectId, name, data, dest: dest ?? null }),

  // terminal
  termOpen: (projectId: string, cols: number, rows: number) => invoke<string>("term_open", { projectId, cols, rows }),
  termWrite: (id: string, data: string) => invoke<void>("term_write", { id, data }),
  termResize: (id: string, cols: number, rows: number) => invoke<void>("term_resize", { id, cols, rows }),
  termClose: (id: string) => invoke<void>("term_close", { id }),
};

export interface FileEntry { name: string; path: string; dir: boolean; size: number; modified: number; ignored: boolean }
export interface FilePreview {
  path: string; size: number; kind: "text" | "image" | "pdf" | "binary" | "too_large";
  text?: string | null; data?: string | null; mime?: string | null;
}

// ---------- events ----------

export const events = {
  /** Whole-message replacement; fires for user and assistant messages. */
  onChatUpdate: (cb: (m: Message) => void): Promise<UnlistenFn> =>
    listen<Message>("chat://update", (e) => cb(e.payload)),
  onChatDone: (cb: (d: { chatId: string; turnId: string; error?: string | null }) => void) =>
    listen<{ chatId: string; turnId: string; error?: string | null }>("chat://done", (e) => cb(e.payload)),
  /** Written to a turn that ended before reading it. */
  onUnsent: (cb: (e: { chatId: string; text: string }) => void) => listen<{ chatId: string; text: string }>("chat://unsent", (e) => cb(e.payload)),
  onRunChat: (cb: (e: { askId: string; text: string; status?: string | null }) => void) =>
    listen<{ askId: string; text: string; status?: string | null }>("runchat://delta", (e) => cb(e.payload)),
  onTransfer: (cb: (t: Transfer) => void) => listen<Transfer>("transfer://update", (e) => cb(e.payload)),
  onChatContext: (cb: (u: ContextUse) => void) => listen<ContextUse>("chat://context", (e) => cb(e.payload)),
  onCheckpoint: (cb: (chatId: string) => void) => listen<string>("chat://checkpoint", (e) => cb(e.payload)),
  onMemory: (cb: (projectId: string) => void) => listen<string>("memory://changed", (e) => cb(e.payload)),
  onModelCheck: (cb: (c: ModelCheck) => void) => listen<ModelCheck>("models://check", (e) => cb(e.payload)),
  onRunUpdate: (cb: (r: Run) => void) => listen<Run>("run://update", (e) => cb(e.payload)),
  onChatStatus: (cb: (s: ChatStatus) => void) => listen<ChatStatus>("chat://status", (e) => cb(e.payload)),
  onNotice: (cb: (n: { id: string; chatId: string; runId?: string | null; kind: NoticeKind }) => void) =>
    listen<{ id: string; chatId: string; runId?: string | null; kind: NoticeKind }>("notice://new", (e) => cb(e.payload)),
  onComputeStatus: (cb: (s: ComputeStatus) => void) => listen<ComputeStatus>("compute://status", (e) => cb(e.payload)),
  /** New resource samples for a run (local process sampling or Kaggle live log). */
  onRunResources: (cb: (d: { runId: string; samples: ResourceSample[] }) => void) =>
    listen<{ runId: string; samples: ResourceSample[] }>("run://resources", (e) => cb(e.payload)),
  /** New log bytes are available for runId. */
  onRunLog: (cb: (d: { runId: string; replaced?: boolean }) => void) => listen<{ runId: string; replaced?: boolean }>("run://log", (e) => cb(e.payload)),
  onTermData: (cb: (d: { id: string; data: string }) => void) => listen<{ id: string; data: string }>("term:data", (e) => cb(e.payload)),
  onTermExit: (cb: (d: { id: string }) => void) => listen<{ id: string }>("term:exit", (e) => cb(e.payload)),
};

export const PROVIDER_PRESETS: Record<ProviderPreset, { label: string; baseUrl: string; keyUrl?: string; needsKey: boolean; hint?: string }> = {
  nim: { label: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", keyUrl: "https://build.nvidia.com/", needsKey: true, hint: "e.g. meta/llama-3.3-70b-instruct, deepseek-ai/deepseek-r1, qwen/qwen3-coder-480b-a35b-instruct" },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai/keys", needsKey: true },
  groq: { label: "Groq", baseUrl: "https://api.groq.com/openai/v1", keyUrl: "https://console.groq.com/keys", needsKey: true },
  together: { label: "Together AI", baseUrl: "https://api.together.xyz/v1", keyUrl: "https://api.together.ai/settings/api-keys", needsKey: true },
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", keyUrl: "https://platform.openai.com/api-keys", needsKey: true },
  ollama: { label: "Ollama (local)", baseUrl: "http://127.0.0.1:11434/v1", needsKey: false },
  lmstudio: { label: "LM Studio (local)", baseUrl: "http://127.0.0.1:1234/v1", needsKey: false },
  custom: { label: "Custom (OpenAI-compatible)", baseUrl: "", needsKey: false },
};

export const AGENT_LABELS: Record<AgentId, string> = {
  builtin: "Agent", mlintern: "ML Intern", claude: "Claude Code", codex: "Codex", pi: "Pi", opencode: "OpenCode",
};

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return JSON.stringify(e);
}
