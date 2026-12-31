// Global settings: apply to every project. Project-specific settings live in ProjectSettings.
import { useApp, type SettingsTab } from "../lib/store";
import { PageHeader, cn, FOCUS_RING } from "../components/ui";
import GeneralSettings from "../components/setup/GeneralSettings";
import GoogleSetup from "../components/setup/GoogleSetup";
import { KaggleAccount } from "../components/setup/ComputeSetup";
import ProvidersSetup from "../components/setup/ProvidersSetup";
import AgentsSetup from "../components/setup/AgentsSetup";
import HuggingFaceSetup from "../components/setup/HuggingFaceSetup";
import { GOOGLE_ENABLED, LOCAL_AGENTS_ENABLED } from "../lib/features";

// Section ids are fixed by the store ("compute" is the Kaggle account, "providers" the model providers).
const ALL_SECTIONS: { id: SettingsTab; label: string }[] = [
  { id: "general", label: "General" },
  { id: "providers", label: "Model providers" },
  { id: "compute", label: "Kaggle" },
  { id: "huggingface", label: "Hugging Face" },
  { id: "agents", label: "Agents" },
  { id: "google", label: "Google" },
];
const SECTIONS = ALL_SECTIONS.filter((t) => (LOCAL_AGENTS_ENABLED || t.id !== "agents") && (GOOGLE_ENABLED || t.id !== "google"));

export default function Settings() {
  const tab = useApp((s) => s.settingsTab);
  const openSettings = useApp((s) => s.openSettings);
  const current = SECTIONS.find((t) => t.id === tab) ?? SECTIONS[0];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader title="Settings" width={960} />
      <div className="lf-page-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[960px] gap-6 px-6 pb-10 pt-2">
          <nav aria-label="Settings sections" className="sticky top-2 w-44 shrink-0 self-start">
            <ul className="space-y-0.5">
              {SECTIONS.map((s) => {
                const on = s.id === current.id;
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      aria-current={on ? "page" : undefined}
                      onClick={() => openSettings(s.id)}
                      className={cn(
                        `lf-row flex h-8 w-full items-center rounded-lg px-2.5 text-left text-ui transition-colors duration-150 ${FOCUS_RING}`,
                        on ? "bg-surface-2 text-fg" : "text-fg-muted hover:bg-surface-2 hover:text-fg",
                      )}
                    >
                      <span className="truncate">{s.label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </nav>

          <div key={current.id} className="min-w-0 max-w-[680px] flex-1 animate-lf-fade">
            <h2 className="mb-4 text-title font-semibold leading-8 text-fg">{current.label}</h2>
            {current.id === "general" && <GeneralSettings />}
            {current.id === "providers" && <ProvidersSetup />}
            {current.id === "compute" && <KaggleAccount />}
            {current.id === "huggingface" && <HuggingFaceSetup />}
            {GOOGLE_ENABLED && current.id === "google" && <GoogleSetup />}
            {LOCAL_AGENTS_ENABLED && current.id === "agents" && <AgentsSetup />}
          </div>
        </div>
      </div>
    </div>
  );
}
