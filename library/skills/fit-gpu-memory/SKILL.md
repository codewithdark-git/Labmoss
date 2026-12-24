---
name: fit-gpu-memory
description: Make a training or inference job fit the GPU it has, and stop out-of-memory errors without wasting runs. Use on CUDA out of memory, or before moving to a smaller GPU.
---

1. Find out what is there: the GPU's memory, and the peak the job needs (`torch.cuda.max_memory_allocated()` after a few steps, with `reset_peak_memory_stats()` before). Estimate first: weights take 4 bytes per parameter in fp32, 2 in fp16 or bf16; Adam adds 8 more for each trained parameter.
2. Test with 3 steps at the longest sequence length, not with a full run. Memory peaks on the longest batch and at the first evaluation.
3. Apply one change at a time, in this order, and stop when the peak is under 90% of the GPU:
   1. Mixed precision: `bf16` where the GPU supports it, else `fp16` with a gradient scaler. T4 and P100 have no fast `bf16`.
   2. Half the batch size and twice the gradient accumulation: the same effective batch.
   3. Gradient checkpointing: far less memory for roughly a third more time.
   4. A shorter maximum length, chosen from the 95th percentile of the data.
   5. `torch.nn.functional.scaled_dot_product_attention` instead of hand-written attention.
   6. LoRA, then 4-bit weights with LoRA, when full training is not needed.
4. If memory grows from step to step, it is a leak: look for `losses.append(loss)` without `.item()`, or an evaluation without `torch.no_grad()`.

Report the peak before and after, the change that did it, and what it costs in speed. Keep the learning rate unless the effective batch size changed.
