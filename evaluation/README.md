# AU evaluation protocol

`scripts/evaluate-au.mjs` computes per-AU precision, recall, F1 and false-positive rate, plus held-out-subject summaries. The included fixture is synthetic and tests the metric contract only.

## Manifest v1.0

Use the [synthetic example](fixtures/synthetic-au-eval.json) as a template.

- Supply a nonblank string for both `dataset` and `provenance.license`, a finite numeric `threshold` and at least one sample.
- Each sample needs a unique `id` and a `subjectId`. IDs may be strings or finite numbers. The evaluator converts them to text and trims surrounding whitespace before checking uniqueness and grouping subjects. Case and internal spaces remain significant.
- Use nonempty AU names without surrounding whitespace in `labels` and `predictions`. Supply finite numbers on the same scale as the threshold. Each sample needs at least one label and a prediction for each labeled AU. Omit missing labels. Extra numeric predictions do not enter the counts.

A value at or above the threshold counts as positive. Each summary averages only the AUs labeled in that group. A metric with a zero denominator contributes zero under the v1.0 convention. Use the confusion counts to check whether the group actually contains positive or negative examples.

Set `FACEVFX_EVAL_OUTPUT` to a separate report path to save the JSON printed to standard output. An invalid manifest leaves an existing report untouched.

## Evidence limits

For a real fixed-video benchmark, create a versioned manifest with stable sample IDs, subject-disjoint splits, frame/AU labels, prediction values, annotator protocol, consent/provenance, and a license permitting this use. Keep videos outside Git unless redistribution is explicitly allowed. Record dataset and model versions with every report.

No lawful human-video annotations were present during v3.11 development, so this repository does not claim measured real-world AU accuracy or cross-person generalization.
