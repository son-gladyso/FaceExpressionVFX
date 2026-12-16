import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const file = process.argv[2];
if (!file) throw new Error('Usage: node scripts/evaluate-au.mjs <manifest.json>');
const manifest = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
const hasText = value => typeof value === 'string' && value.trim().length > 0;
if (manifest?.schemaVersion !== '1.0' || !Array.isArray(manifest.samples) || !manifest.samples.length ||
    !Number.isFinite(manifest.threshold) || !hasText(manifest.dataset) || !hasText(manifest.provenance?.license)) {
  throw new Error('Invalid AU evaluation manifest: expected samples, threshold, dataset and license');
}

const { threshold, samples } = manifest;
const subjects = new Map();
const ids = new Set();
const normalizeId = value => (typeof value === 'string' || Number.isFinite(value)) ? String(value).trim() : '';
const isMap = value => value && typeof value === 'object' && !Array.isArray(value);
for (const sample of samples) {
  const id = normalizeId(sample?.id);
  const subject = normalizeId(sample?.subjectId);
  if (!id || !subject) throw new Error('Expected a sample ID and a subject ID');
  if (ids.has(id)) throw new Error(`Duplicate sample ID after trimming whitespace: ${id}`);
  ids.add(id);
  if (!isMap(sample.labels) || !Object.keys(sample.labels).length || !isMap(sample.predictions)) {
    throw new Error(`Invalid labels or predictions for sample ${id}`);
  }
  for (const [au, prediction] of Object.entries(sample.predictions)) {
    if (!au || au.trim() !== au || !Number.isFinite(prediction)) {
      throw new Error(`Expected an unpadded AU name and numeric prediction in sample ${id}`);
    }
  }
  for (const [au, label] of Object.entries(sample.labels)) {
    if (!Number.isFinite(label) || !Object.hasOwn(sample.predictions, au)) {
      throw new Error(`Expected a numeric label and prediction for ${au} in sample ${id}`);
    }
  }
  if (!subjects.has(subject)) subjects.set(subject, []);
  subjects.get(subject).push(sample);
}

function counts(samples, au) {
  const result = { tp: 0, fp: 0, tn: 0, fn: 0 };
  for (const sample of samples) {
    // An unannotated AU is not a negative observation.
    if (!Object.hasOwn(sample.labels, au)) continue;
    const actual = sample.labels[au] >= threshold;
    const predicted = sample.predictions[au] >= threshold;
    if (actual && predicted) result.tp++;
    else if (!actual && predicted) result.fp++;
    else if (!actual && !predicted) result.tn++;
    else result.fn++;
  }
  return result;
}

function metrics(c) {
  const precision = c.tp / (c.tp + c.fp || 1);
  const recall = c.tp / (c.tp + c.fn || 1);
  return {
    ...c,
    precision,
    recall,
    f1: 2 * precision * recall / (precision + recall || 1),
    falsePositiveRate: c.fp / (c.fp + c.tn || 1),
  };
}

function summarize(samples) {
  const aus = [...new Set(samples.flatMap(sample => Object.keys(sample.labels)))].sort();
  const perAU = Object.fromEntries(aus.map((au) => [au, metrics(counts(samples, au))]));
  const values = Object.values(perAU);
  const mean = (key) => values.reduce((sum, value) => sum + value[key], 0) / (values.length || 1);
  return {
    sampleCount: samples.length,
    perAU,
    macro: {
      precision: mean('precision'), recall: mean('recall'), f1: mean('f1'),
      falsePositiveRate: mean('falsePositiveRate'),
    },
  };
}

const report = {
  schemaVersion: '1.0',
  dataset: manifest.dataset,
  provenance: manifest.provenance,
  threshold,
  overall: summarize(samples),
  crossSubject: Object.fromEntries([...subjects.keys()].sort().map((subjectId) => [
    subjectId,
    {
      heldOut: summarize(subjects.get(subjectId)),
      developmentCount: samples.length - subjects.get(subjectId).length,
    },
  ])),
};

const out = JSON.stringify(report, null, 2) + '\n';
if (process.env.FACEVFX_EVAL_OUTPUT) {
  const target = path.resolve(process.env.FACEVFX_EVAL_OUTPUT);
  const source = fs.statSync(file, { bigint: true });
  const existing = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  if (existing && existing.dev === source.dev && existing.ino === source.ino) {
    throw new Error('The report output must differ from the input manifest');
  }
  // Publish only after a successful write on the same filesystem.
  const temp = path.join(path.dirname(target), `.facevfx-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, out);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
process.stdout.write(out);
