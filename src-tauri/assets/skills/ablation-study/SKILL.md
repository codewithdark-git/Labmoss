---
name: ablation-study
description: Plan and run an ablation study that isolates which components of a model or training recipe matter. Use when a result improved and the user wants to know why, or before writing up results.
---

# Ablation study

1. List the components that changed between the baseline and the best experiment
   (`research_state` shows the archive and the change of each experiment).
2. For each component, plan one run that removes only that component from the best configuration.
   Keep everything else fixed, including the seed. If the budget allows, repeat the best config and the
   most important ablations with 2 more seeds to estimate noise.
3. Launch the first ablation alone and check it ran correctly before launching the rest.
4. Record every run with `record_experiment` (they will mostly be "discard", which is expected).
5. Report a table: component removed | metric | delta vs best | noise (seed std if measured).
   A delta smaller than the seed noise is not evidence that the component matters.
6. Add one lesson per clearly important (or clearly useless) component with `remember` (kind lesson).
