// First run: a short, skippable setup in one centered column. Each step embeds the same setup
// component Settings uses, so nothing configured here is special.
import { useCallback, useEffect, useRef, useState } from "react";
import { TriangleAlert, ArrowLeft, Lock } from "lucide-react";
import {
  api, errText,
  type AgentInfo, type GoogleStatus, type KaggleStatus, type Provider, type SystemReport,
} from "../lib/api";
import { agentLabel } from "../lib/labels";
import { Button, ErrorNote, Kbd, MissingProviderNotice, Notice, Tooltip, cn, FOCUS_RING } from "../components/ui";
import SystemCheck from "../components/setup/SystemCheck";
import GoogleSetup from "../components/setup/GoogleSetup";
import ComputeSetup from "../components/setup/ComputeSetup";
import ProvidersSetup from "../components/setup/ProvidersSetup";
import AgentsSetup from "../components/setup/AgentsSetup";
import {
  StatusIcon, agentUsable, agentsCache, gpuSummary, providerUsable, systemReportCache, type CheckState,
} from "../components/setup/common";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

type StepId = "welcome" | "system" | "google" | "compute" | "providers" | "agents" | "finish";

// Subtitles only where they prevent a mistake; titles carry the rest.
const ALL_STEPS: { id: StepId; label: string; title: string; subtitle?: string; optional?: boolean }[] = [
  { id: "welcome", label: "Welcome", title: "Set up Labmoss", subtitle: "A few minutes. Every step can be skipped and finished later in Settings." },
  { id: "system", label: "This PC", title: "Check this PC" },
  { id: "google", label: "Google", title: "Google sign-in", subtitle: "Only Colab runs need it.", optional: true },
  { id: "compute", label: "Compute", title: "Choose where runs go" },
  { id: "providers", label: "Model providers", title: "Add a model provider", subtitle: "The agent needs one to answer. NVIDIA NIM has a free tier." },
  { id: "agents", label: "Local agents", title: "Local agents", subtitle: "Claude Code, Codex, Pi or OpenCode, when installed on this PC." },
  { id: "finish", label: "Ready", title: "Ready to start" },
];
const STEPS = ALL_STEPS.filter((s) => (LOCAL_AGENTS_ENABLED || s.id !== "agents") && (GOOGLE_ENABLED || s.id !== "google"));

interface Snapshot {
  report: SystemReport | null;
  google: GoogleStatus | null;
  kaggle: KaggleStatus | null;
  providers: Provider[] | null;
  agents: AgentInfo[] | null;
}

export default function Onboarding({ onDone }: { onDone: () => void | Promise<void> }) {
  const [step, setStep] = useState(0);
  const [visited, setVisited] = useState<Set<StepId>>(() => new Set(["welcome"]));
  const [snap, setSnap] = useState<Snapshot>({ report: null, google: null, kaggle: null, providers: null, agents: null });
  const [finishing, setFinishing] = useState(false);
  const [finishError, setFinishError] = useState<string | null>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const patch = useCallback((p: Partial<Snapshot>) => setSnap((s) => ({ ...s, ...p })), []);

  // Light status calls on every step change; process-spawning checks come from shared caches.
  const refreshLight = useCallback(() => {
    if (GOOGLE_ENABLED) api.googleStatus().then((google) => patch({ google })).catch(() => {});
    api.kaggleStatus().then((kaggle) => patch({ kaggle })).catch(() => {});
    api.listProviders().then((providers) => patch({ providers })).catch(() => {});
  }, [patch]);

  useEffect(() => {
    systemReportCache.get().then((report) => patch({ report })).catch(() => {});
    if (LOCAL_AGENTS_ENABLED) agentsCache.get().then((agents) => patch({ agents })).catch(() => {});
  }, [patch]);
  useEffect(() => { refreshLight(); }, [step, refreshLight]);

  const current = STEPS[step];
  const go = useCallback((i: number) => {
    const n = Math.max(0, Math.min(STEPS.length - 1, i));
    setStep(n);
    setVisited((v) => new Set(v).add(STEPS[n].id));
    mainRef.current?.scrollTo({ top: 0 });
  }, []);

  // Keyboard: Alt+← / Alt+→ move between steps.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.key === "ArrowRight") { e.preventDefault(); go(step + 1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(step - 1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step, go]);

  const status = stepStatus(snap, visited);
  const anyAgent = !!(snap.providers?.some(providerUsable) || (LOCAL_AGENTS_ENABLED && snap.agents?.some(agentUsable)));
  const isFinish = current.id === "finish";
  const isWelcome = current.id === "welcome";

  const finish = async () => {
    setFinishing(true);
    setFinishError(null);
    try {
      await onDone();
    } catch (e) {
      setFinishError(`Could not finish setup: ${errText(e)}`);
      setFinishing(false);
    }
  };

  return (
    <div className="flex h-full bg-chrome px-2 pb-2 pt-px text-fg">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-bg shadow-sheet">
        <div ref={mainRef} className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[680px] px-8 pb-10 pt-[7vh]">
            <StepDots current={step} status={status} onGo={go} />

            <div key={current.id} className="animate-lf-rise">
              <h1 className="mt-6 font-display text-page font-semibold leading-tight text-fg">{current.title}</h1>
              {current.subtitle && <p className="mt-1 text-ui leading-snug text-fg-muted">{current.subtitle}</p>}

              <div className="mt-8">
                {current.id === "welcome" && <Welcome />}
                {current.id === "system" && <SystemCheck onReport={(report) => patch({ report })} />}
                {current.id === "google" && <GoogleSetup onChange={(google) => patch({ google })} />}
                {current.id === "compute" && (
                  <ComputeSetup onGoToGoogle={() => go(STEPS.findIndex((s) => s.id === "google"))} onChange={refreshLight} />
                )}
                {current.id === "providers" && <ProvidersSetup onChange={(providers) => patch({ providers })} />}
                {current.id === "agents" && <AgentsSetup onChange={(agents) => patch({ agents })} />}
                {isFinish && <Finish snap={snap} anyAgent={anyAgent} onJump={(id) => go(STEPS.findIndex((s) => s.id === id))} />}
              </div>
            </div>

            {/* Actions sit right under the step, so short steps keep them close. */}
            <footer className="mt-10">
              {finishError && <div className="mb-3"><ErrorNote error={finishError} /></div>}
              <div className="flex items-center gap-2">
                {step > 0 ? (
                  <Button variant="ghost" onClick={() => go(step - 1)} className="-ml-3">
                    <ArrowLeft className="size-3.5" aria-hidden /> Back
                  </Button>
                ) : (
                  <span className="flex items-center gap-1.5 text-xs text-fg-subtle">
                    <Kbd>Alt</Kbd><Kbd>←</Kbd><Kbd>→</Kbd> move between steps
                  </span>
                )}
                <div className="flex-1" />
                {isFinish ? (
                  <Button variant="primary" onClick={() => void finish()} loading={finishing} autoFocus>Open Labmoss</Button>
                ) : (
                  <>
                    {!isWelcome && (
                      <Tooltip content="Set it up later in Settings">
                        <Button variant="ghost" onClick={() => go(step + 1)}>Skip</Button>
                      </Tooltip>
                    )}
                    <Button variant="primary" onClick={() => go(step + 1)} autoFocus={isWelcome}>
                      {isWelcome ? "Start setup" : "Continue"}
                    </Button>
                  </>
                )}
              </div>
            </footer>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- step status ----------

type RailState = CheckState | "todo";

function stepStatus(s: Snapshot, visited: Set<StepId>): Record<StepId, RailState> {
  const seen = (id: StepId, st: RailState): RailState => (visited.has(id) ? st : "todo");
  const sys: RailState = !s.report ? "todo" : !s.report.python.found || !s.report.git.found ? "warn" : "ok";
  const compute: RailState =
    s.report?.gpus.some((g) => g.cuda) || s.kaggle?.configured || s.google?.signedIn ? "ok" : "warn";
  return {
    welcome: visited.size > 1 ? "ok" : "todo",
    system: seen("system", sys),
    google: s.google?.signedIn ? "ok" : seen("google", "todo"),
    compute: seen("compute", compute),
    providers: s.providers?.some(providerUsable) ? "ok" : seen("providers", "warn"),
    agents: s.agents?.some(agentUsable) ? "ok" : seen("agents", "warn"),
    finish: "todo",
  };
}

const STATE_WORD: Record<RailState, string> = { ok: "done", warn: "needs attention", bad: "missing", loading: "checking", todo: "not visited" };

/** Step indicator: one dot per step, the current one stretched; warn-coloured when a visited step needs attention. */
function StepDots({ current, status, onGo }: { current: number; status: Record<StepId, RailState>; onGo: (i: number) => void }) {
  return (
    <nav aria-label="Setup steps" className="flex items-center gap-3">
      <ol className="-ml-1.5 flex items-center">
        {STEPS.map((s, i) => {
          const st = status[s.id];
          const active = i === current;
          return (
            <li key={s.id}>
              <Tooltip content={s.label} side="bottom">
                <button
                  type="button"
                  onClick={() => onGo(i)}
                  aria-current={active ? "step" : undefined}
                  aria-label={`Step ${i + 1}: ${s.label}${s.optional ? " (optional)" : ""}, ${STATE_WORD[st]}`}
                  className={`group flex h-6 items-center rounded-full px-1.5 ${FOCUS_RING}`}
                >
                  <span
                    className={cn(
                      "block h-1.5 rounded-full transition-[width,background-color] duration-200 ease-[var(--ease-out)]",
                      active ? "w-5 bg-fg" : "w-1.5",
                      !active && (st === "warn" || st === "bad" ? "bg-warn group-hover:opacity-70" : st === "ok" ? "bg-fg-muted group-hover:bg-fg" : "bg-surface-3 group-hover:bg-fg-subtle"),
                    )}
                  />
                </button>
              </Tooltip>
            </li>
          );
        })}
      </ol>
      <span className="tabular text-xs text-fg-subtle">
        Step {current + 1} of {STEPS.length}
        <span> · {STEPS[current].label}{STEPS[current].optional ? " (optional)" : ""}</span>
      </span>
    </nav>
  );
}

// ---------- welcome ----------

function Welcome() {
  const items = STEPS.filter((s) => s.id !== "welcome" && s.id !== "finish");
  const what: Partial<Record<StepId, string>> = {
    system: "Python, Git and GPU on this PC",
    google: "Google Drive for Colab runs",
    compute: "Where experiments run",
    providers: "A model provider for the agent",
    agents: "Claude Code, Codex and other CLIs",
  };
  return (
    <div className="space-y-8">
      <ol className="space-y-0.5">
        {items.map((s, i) => (
          <li key={s.id} className="flex h-9 items-center gap-3 text-ui">
            <span className="tabular w-4 text-right text-xs text-fg-subtle">{i + 1}</span>
            <span className="w-32 shrink-0 truncate font-medium text-fg">{s.label}</span>
            <span className="min-w-0 flex-1 truncate text-fg-muted">{what[s.id]}</span>
            {s.optional && <span className="shrink-0 text-xs text-fg-subtle">Optional</span>}
          </li>
        ))}
      </ol>
      <p className="flex gap-2.5 text-xs leading-relaxed text-fg-muted">
        <Lock className="mt-0.5 size-3.5 shrink-0 text-fg-subtle" aria-hidden />
        <span>
          There is no Labmoss account, server or telemetry. Projects, chats and runs stay in a local database, and keys go to Windows
          Credential Manager. Data leaves this PC only for services you set up, such as your model provider or Kaggle.
        </span>
      </p>
    </div>
  );
}

// ---------- finish ----------

function Finish({ snap, anyAgent, onJump }: { snap: Snapshot; anyAgent: boolean; onJump: (id: StepId) => void }) {
  const r = snap.report;
  const gpu = r ? gpuSummary(r) : null;
  const usableProviders = snap.providers?.filter(providerUsable) ?? [];
  const usableAgents = snap.agents?.filter(agentUsable) ?? [];
  const installedOff = snap.agents?.filter((a) => a.installed && !a.enabled) ?? [];

  const allRows: { label: string; state: CheckState; text: string; step: StepId }[] = [
    {
      label: "This PC", step: "system",
      state: !r ? "loading" : !r.python.found ? "bad" : gpu!.state,
      text: !r ? "Checking" : !r.python.found ? "Python not found. Local runs need Python 3.10 or later." : gpu!.text,
    },
    {
      label: "Kaggle", step: "compute",
      state: !snap.kaggle ? "loading" : snap.kaggle.configured ? (snap.kaggle.cliInstalled ? "ok" : "warn") : "warn",
      text: !snap.kaggle ? "Checking" : snap.kaggle.configured
        ? `Connected as ${snap.kaggle.username}${snap.kaggle.cliInstalled ? "" : " · Kaggle CLI not installed"}`
        : "Not connected (optional)",
    },
    {
      label: "Google", step: "google",
      state: !snap.google ? "loading" : snap.google.signedIn ? "ok" : "warn",
      text: !snap.google ? "Checking" : snap.google.signedIn ? `Signed in as ${snap.google.email}` : "Not signed in (optional, for Colab)",
    },
    {
      label: "Model providers", step: "providers",
      state: !snap.providers ? "loading" : usableProviders.length ? "ok" : "warn",
      text: !snap.providers ? "Checking" : usableProviders.length
        ? usableProviders.map((p) => p.name).join(", ")
        : "None yet. The agent needs one to answer.",
    },
    {
      label: "Local agents", step: "agents",
      state: !snap.agents ? "loading" : usableAgents.length ? "ok" : "warn",
      text: !snap.agents ? "Detecting" : usableAgents.length
        ? `${usableAgents.map((a) => agentLabel(a.id)).join(", ")} enabled`
        : installedOff.length
          ? `${installedOff.map((a) => agentLabel(a.id)).join(", ")} installed but not enabled`
          : "None installed or enabled",
    },
  ];
  const rows = allRows.filter((row) => (LOCAL_AGENTS_ENABLED || row.step !== "agents") && (GOOGLE_ENABLED || row.step !== "google"));

  return (
    <div className="space-y-6">
      {/* The same missing-provider note as on Home. */}
      {!anyAgent && (snap.providers || snap.agents) && !LOCAL_AGENTS_ENABLED && (
        <MissingProviderNotice onAdd={() => onJump("providers")} />
      )}
      {!anyAgent && (snap.providers || snap.agents) && LOCAL_AGENTS_ENABLED && (
        <Notice tone="warn" role="status" icon={<TriangleAlert />}>
          <div className="font-medium">No agent can chat yet</div>
          <p className="mt-0.5 text-fg-muted">
            You can open Labmoss now, but chats need a model provider for the agent, or an installed and enabled local agent.
          </p>
          <div className="mt-2 flex gap-2">
            <Button size="sm" onClick={() => onJump("providers")}>Add provider</Button>
            <Button size="sm" variant="ghost" onClick={() => onJump("agents")}>Enable a local agent</Button>
          </div>
        </Notice>
      )}
      <ul className="-mx-3">
        {rows.map((row) => (
          <li key={row.label}>
            <button
              type="button"
              onClick={() => onJump(row.step)}
              title={`Go to ${row.label}`}
              className="lf-row flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left hover:bg-surface-2 focus:outline-none focus-visible:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <StatusIcon state={row.state} className="size-3.5" />
              <span className="w-32 shrink-0 truncate text-ui font-medium text-fg">{row.label}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-fg-muted" title={row.text}>{row.text}</span>
            </button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-fg-subtle">Next, add a project folder and start a chat.</p>
    </div>
  );
}
