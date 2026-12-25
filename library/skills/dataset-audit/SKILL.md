---
name: dataset-audit
description: Check a dataset before training on it, for leaks between splits, duplicates, wrong labels, imbalance and broken rows. Use before the first run on new data.
---

Write one script, `audit_data.py`, that prints a short report. Sample when the data is large and say how much you read.

1. **Size and columns.** Rows per split, column types, share of empty values, five real rows.
2. **Leaks.** Hash the normalized input (lowercase, single spaces) and count hashes that are in both train and test. Do the same for the group column if there is one (user, patient, document, source). Look for a column that gives the label away.
3. **Duplicates** inside each split, and duplicates whose labels disagree.
4. **Labels.** Counts per class and split. Work out the accuracy of always choosing the largest class: every result is compared with it.
5. **Lengths.** Median, 95th and 99th percentile of the input length in tokens, using the model's own tokenizer. Say which share a maximum length would cut.
6. **Time.** If rows have dates, check that the test split is later than the train split.

Then list the problems, worst first, each with its count, two examples and a fix. Do not delete or change data yourself: propose the change and wait for a yes. A test split with leaks makes every score on it meaningless, so say that first when you find one.
