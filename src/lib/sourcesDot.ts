// The Sources tab's "new searches" mark: set when a search starts while another panel tab is open,
// cleared when Sources is shown. Read by the top bar's panel buttons.
import { create } from "zustand";

interface SourcesDot { unseen: boolean; set: (unseen: boolean) => void }

export const useSourcesDot = create<SourcesDot>((set) => ({
  unseen: false,
  set: (unseen) => set({ unseen }),
}));
