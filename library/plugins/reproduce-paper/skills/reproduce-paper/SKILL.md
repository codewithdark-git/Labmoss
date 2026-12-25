---
name: reproduce-paper
description: Reproduce one result of a paper step by step and compare it with the published number. Use when the user wants to check, rebuild or extend a paper.
---

1. **Pick one number.** Save the paper with `get_paper`. Choose one table cell that fits the GPU at hand, and write into `NOTES.md`: the claim, the table, the metric, the dataset and split, and the published value.
2. **List the settings.** Make a table of every setting the result depends on: model, data processing, optimizer, learning rate and schedule, batch size, steps, seeds, and how the metric is computed. Mark each as *stated* (with the section), *from the authors' code*, or *assumed*. Ask the `paper-checker` agent to fill the gaps from the appendix.
3. **Look for official code** before writing your own. When it exists, start from it and note the commit.
4. **Check the evaluation first.** Score a published checkpoint, or a trivial baseline, with your evaluation. If that number is wrong, no training result can be right.
5. **Smoke test**, then one full run. Save checkpoints to `$LF_OUT` so a stopped run can go on.
6. **Compare.** Published value, your value, the difference, and the number of seeds. If they differ by more than the spread, go through the assumed settings first, one change per run.

Finish with a verdict: reproduced, partly reproduced or not reproduced, the evidence, and every assumption that is still open. A result that does not match is a finding; never adjust the evaluation to get closer to the paper.
