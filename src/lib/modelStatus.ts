// Which models really answer (model_check.rs), shared by the chat's model menu and Settings.
import { create } from "zustand";
import { api, events, type ModelCheck } from "./api";

const useChecks = create<Record<string, ModelCheck>>(() => ({}));
let listening = false;

/** Load a provider's results; starts a check when models are due. `again` re-checks the ones that failed. */
export async function checkModels(providerId: string, again = false): Promise<void> {
  if (!listening) {
    listening = true;
    void events.onModelCheck((c) => useChecks.setState({ [c.providerId]: c })).catch(() => { listening = false; });
  }
  const c = await api.checkModels(providerId, again);
  useChecks.setState({ [providerId]: c });
}

export const useModelChecks = () => useChecks();

/** False only for a model that was asked and did not work; unchecked models stay available. */
export const modelWorks = (c: ModelCheck | undefined, model: string) => c?.results[model]?.ok !== false;
