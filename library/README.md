# Labmoss library

Skills, agents and plugins you can install from inside Labmoss.

| Name | | What it does |
|---|---|---|
| `debug-training` | skill | Finds out why a model does not learn or its loss is NaN |
| `dataset-audit` | skill | Checks data for leaks, duplicates and wrong labels before training |
| `fit-gpu-memory` | skill | Makes a job fit the GPU it has |
| `statistician` | agent | Judges whether a difference between runs is real |
| `reproduce-paper` | plugin | Reproduces one result of a paper: a skill and an agent that reads the paper closely |

To add one, put a folder with a `SKILL.md` in `skills/`, a Markdown file in `agents/`, or a folder with both in `plugins/`.
