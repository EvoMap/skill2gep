'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const REPO = path.resolve(__dirname, '..');
const GENE_VALIDATOR = path.join(REPO, 'scripts', 'validate_gene.js');
const CAPSULE_VALIDATOR = path.join(REPO, 'scripts', 'validate_capsule.js');

function writeTemp(name, data) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill2gep-test-'));
  const p = path.join(dir, name);
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return p;
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('validate_gene accepts the bundled example gene', () => {
  const genePath = path.join(REPO, 'examples', 'gene.example.json');
  const res = run(GENE_VALIDATOR, [genePath]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /Schema \+ dry-run checks passed/);
});

test('validate_gene accepts category "explore" (full GEP protocol enum)', () => {
  // explore is a valid GEP category (gep-sdk gene.schema.json / evolver). The
  // hard-gate must not be stricter than the protocol and reject it.
  const genes = [
    {
      type: 'Gene',
      id: 'gene_explore_uncharted_space',
      category: 'explore',
      signals_match: ['novel_task', 'no_prior_capsule'],
      preconditions: ['no matching gene exists'],
      strategy: ['Probe a new approach', 'AVOID: assuming a known recipe applies'],
      constraints: { max_files: 1, forbidden_paths: ['.git'] },
      validation: ['node --check scripts/validate_gene.js'],
    },
  ];
  const p = writeTemp('explore_gene.json', genes);
  const res = run(GENE_VALIDATOR, [p]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /Schema \+ dry-run checks passed/);
});

test('validate_gene rejects an unknown category', () => {
  const bad = [
    {
      type: 'Gene',
      id: 'gene_bad_category',
      category: 'knowledge_reference',
      signals_match: ['log_error'],
      preconditions: ['x'],
      strategy: ['Do a thing', 'AVOID: bad stuff'],
      constraints: { max_files: 1, forbidden_paths: ['.git'] },
      validation: ['node --check scripts/validate_gene.js'],
    },
  ];
  const p = writeTemp('bad_category_gene.json', bad);
  const res = run(GENE_VALIDATOR, [p]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /category must be one of/);
});

test('validate_gene rejects a gene with a no-op validation command', () => {
  const bad = [
    {
      type: 'Gene',
      id: 'gene_bad_noop_validation',
      category: 'repair',
      signals_match: ['log_error'],
      preconditions: ['irrelevant'],
      strategy: ['Do a thing', 'AVOID: bypassing the validator'],
      constraints: { max_files: 1, forbidden_paths: ['.git'] },
      validation: ['echo ok'],
    },
  ];
  const p = writeTemp('bad_gene.json', bad);
  const res = run(GENE_VALIDATOR, [p]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /no-op/);
});

test('validate_gene rejects a leaked private path literal', () => {
  const bad = [
    {
      type: 'Gene',
      id: 'gene_bad_leak_path',
      category: 'repair',
      signals_match: ['log_error'],
      preconditions: ['leaks path'],
      strategy: ['Step: run /home/someuser/secret.sh', 'AVOID: committing secrets'],
      constraints: { max_files: 1, forbidden_paths: ['.git'] },
      validation: ['node --check scripts/validate_gene.js'],
    },
  ];
  const p = writeTemp('leak_gene.json', bad);
  const res = run(GENE_VALIDATOR, [p]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /forbidden literal/);
});

test('validate_capsule accepts the bundled example capsule when the gene pool is provided', () => {
  const capPath = path.join(REPO, 'examples', 'capsule.example.json');
  const pool = { genes: JSON.parse(fs.readFileSync(path.join(REPO, 'examples', 'gene.example.json'), 'utf8')) };
  const poolPath = writeTemp('genes.json', pool);
  const res = run(CAPSULE_VALIDATOR, [capPath, '--genes', poolPath]);
  assert.strictEqual(res.status, 0, res.stderr);
  assert.match(res.stdout, /All capsules passed/);
});

test('validate_capsule blocks a forged success capsule (no trace, zero blast radius)', () => {
  const forged = [
    {
      type: 'Capsule',
      id: 'cap_forged_empty',
      gene: 'gene_example_retry_api_timeout',
      trigger: ['log_error'],
      summary: 'Claims success with no evidence whatsoever',
      blast_radius: { files: 0, lines: 0 },
      outcome: { status: 'success', score: 0.9 },
      success_reason: 'It worked, trust me',
      env_fingerprint: { os: 'linux', node: '20' },
      strategy: ['step 1'],
    },
  ];
  const p = writeTemp('forged.json', forged);
  const res = run(CAPSULE_VALIDATOR, [p]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /forgery guard/);
});

test('validate_capsule enforces validation-coverage against the referenced gene', () => {
  const pool = {
    genes: [
      {
        type: 'Gene',
        id: 'gene_coverage_target',
        category: 'repair',
        signals_match: ['log_error'],
        preconditions: ['x'],
        strategy: ['s', 'AVOID: y'],
        constraints: { max_files: 1, forbidden_paths: ['.git'] },
        validation: ['node --test test/a.test.js', 'node --test test/b.test.js'],
      },
    ],
  };
  const partial = [
    {
      type: 'Capsule',
      id: 'cap_partial_coverage',
      gene: 'gene_coverage_target',
      trigger: ['log_error'],
      summary: 'Only ran one of two required validations',
      blast_radius: { files: 1, lines: 5 },
      outcome: { status: 'success', score: 0.7 },
      success_reason: 'Claims success but skipped a required validation',
      env_fingerprint: { os: 'linux', node: '20' },
      strategy: ['s'],
      execution_trace: [
        { step: 1, cmd: 'node --test test/a.test.js', exit: 0, stdout_tail: 'ok' },
      ],
    },
  ];
  const poolPath = writeTemp('genes.json', pool);
  const capPath = writeTemp('partial.json', partial);
  const res = run(CAPSULE_VALIDATOR, [capPath, '--genes', poolPath]);
  assert.strictEqual(res.status, 1);
  assert.match(res.stderr, /does not cover all Gene.validation entries/);
});
