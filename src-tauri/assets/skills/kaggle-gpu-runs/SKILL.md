---
name: kaggle-gpu-runs
description: Run training on Kaggle notebooks efficiently: accelerator choice, dependencies, data, time limits and the weekly GPU quota. Use for any project whose environment is Kaggle or when a run needs a free GPU.
---

# Kaggle GPU runs

- Accelerators: `NvidiaTeslaT4` = 2x T4 (16 GB each), the GPU every account gets. `NvidiaL4` (L4 24 GB)
  is given only to some competitions: a run asking for it may never start. GPU time comes out of the
  user's weekly quota (about 30 h), so request a GPU only for real training; data checks and smoke tests
  run on CPU.
- Kaggle's free GPUs are oversubscribed (Kaggle staff, Dec 2026: demand doubled): a GPU run often waits an
  hour or more in Kaggle's queue, with no place shown, while a CPU run starts within seconds. Quota is not
  used while it waits. Kaggle runs at most two GPU runs (queued or running) of an account at once; Labmoss
  holds a third until one ends. Run small jobs on a Kaggle CPU or this PC instead of waiting for a GPU.
- A single-process PyTorch script uses only one of the two T4s. Use `accelerate launch` or
  `torch.nn.DataParallel` only when the run is long enough to benefit; otherwise expect ~50% GPU use
  on the 2x T4 machine.
- The project folder is packed into the notebook (20 MB compressed max). Do not put datasets or
  checkpoints in the project: download data inside the run (`datasets.load_dataset`, `kaggle datasets
  download`, `wget`) into `/kaggle/tmp` or the working directory.
- Install extra packages in the command: `pip install -q -r requirements.txt && python train.py`.
  Kaggle images already have torch, transformers, datasets, sklearn and pandas.
- Write checkpoints and results to `$LF_OUT` (it is downloaded when the run ends and pushed to the
  Hugging Face repo when auto-push is on). Keep it under a few GB.
- Sessions stop at 12 hours. Save a checkpoint at least every 30 minutes and support resuming.
- Internet is on. Gated Hub models need the user's token: prefer open models.
