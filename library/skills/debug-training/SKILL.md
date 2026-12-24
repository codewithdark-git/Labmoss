---
name: debug-training
description: Find out why a model does not learn, or why its loss is NaN, climbs or stays flat. Use when a run's numbers look wrong.
---

Work from the cheapest check to the most expensive one. Stop as soon as one explains the numbers.

1. Read the run: `run_status` with its id and `detail: true`. Write down the metric, the value and the step where it goes wrong.
2. Read the training loop once, top to bottom. Check in this order:
   - `optimizer.zero_grad()`, `loss.backward()` and `optimizer.step()` all run, in that order, once per update.
   - The optimizer was made from the parameters of the model that is trained, after it was moved or wrapped.
   - `model.train()` before training and `model.eval()` with `torch.no_grad()` before evaluation.
   - The loss gets what it expects: logits, not probabilities, for `CrossEntropyLoss`; padding tokens are ignored.
   - With mixed precision, gradients are unscaled before they are clipped.
3. Print one batch: shapes, types, smallest and largest value, any NaN, and three decoded examples with their labels.
4. Compare the first loss with the expected one. For `C` balanced classes it is `ln(C)`: 0.69 for 2, 2.30 for 10. A different start means the labels, the head or the loss is wrong.
5. Overfit one batch of 8 to 32 examples for 200 steps without dropout or augmentation. The loss has to go near zero. If it does not, the bug is in the model or the loop, not in the data or the settings.
6. Only now change settings, one per run:
   - NaN or climbing: a third of the learning rate, a warmup of 5% of the steps, gradient norm clipped at 1.0, `bf16` instead of `fp16`.
   - Flat: ten times the learning rate on a few hundred examples, then narrow it down.

Report the cause with its file and line, the evidence, the fix, and the numbers before and after. If no check explains it, say so and name what you ruled out.
