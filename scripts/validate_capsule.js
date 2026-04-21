#!/usr/bin/env node
'use strict';

/**
 * validate_capsule.js
 *
 * Hard-gate validator for Capsules produced by the skill2gep skill (Path B).
 * A Capsule MUST be the record of a real execution of a Gene. This script
 * blocks forged / skeleton / hollow Capsules.
 *
 * Usage:
 *   node validate_capsule.js <capsules.json> [--genes <genes.json>] [--genes-jsonl <genes.jsonl>]
 *
 * --genes        optional seed genes.json to resolve referenced gene ids
 * --genes-jsonl  optional extra jsonl to merge into the gene pool
 *
 * Exit code:
 *   0 -> every capsule passed
 *   1 -> at least one capsule failed
 *   2 -> bad usage
 */

const fs = require('fs');
const { execSync } = require('child_process');

const REQUIRED_FIELDS = [
  'type', 'id', 'gene', 'trigger', 'summary',
  'blast_radius', 'outcome', 'env_fingerprint', 'strategy',
];
const ID_RE = /^(cap|failed)_[a-z0-9_]+$/i;
const FORBIDDEN_LITERAL_PATTERNS = [
  /\/home\/[a-z][a-z0-9_-]*/i,
  /evolver-private-dev/,
  /wrapper-private/,
  /dist-public/,
];

function loadGenesFromJson(p) {
  if (!p || !fs.existsSync(p)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(raw.genes) ? raw.genes : [];
  } catch (e) {
    console.error(`[warn] failed to parse ${p}: ${e.message}`);
    return [];
  }
}

function loadGenesFromJsonl(p) {
  if (!p || !fs.existsSync(p)) return [];
  const out = [];
  try {
    const raw = fs.readFileSync(p, 'utf8');
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && obj.type === 'Gene' && obj.id) out.push(obj);
      } catch (e) { /* skip bad line */ }
    }
  } catch (e) {
    console.error(`[warn] failed to read ${p}: ${e.message}`);
  }
  return out;
}

function checkCapsule(cap, genePool) {
  const knownGeneIds = genePool.ids;
  const geneById = genePool.byId;
  const errors = [];
  if (!cap || typeof cap !== 'object') {
    return ['capsule is not an object'];
  }

  for (const f of REQUIRED_FIELDS) {
    if (!(f in cap)) errors.push(`missing required field: ${f}`);
  }
  if (errors.length) return errors;

  if (cap.type !== 'Capsule') errors.push(`type must be "Capsule", got "${cap.type}"`);
  if (typeof cap.id !== 'string' || !ID_RE.test(cap.id)) {
    errors.push(`id must match ${ID_RE} (got "${cap.id}")`);
  }

  if (typeof cap.gene !== 'string' || cap.gene.length === 0) {
    errors.push('gene must be a non-empty string (the Gene id this capsule was produced from)');
  } else if (knownGeneIds.size > 0 && !knownGeneIds.has(cap.gene)) {
    errors.push(`gene "${cap.gene}" not found in provided gene pool (dangling reference)`);
  }

  if (!Array.isArray(cap.trigger) || cap.trigger.length === 0) {
    errors.push('trigger must be a non-empty array of signals actually fired during execution');
  }

  if (typeof cap.summary !== 'string' || cap.summary.trim().length < 10) {
    errors.push('summary must be a concrete sentence describing what happened (>=10 chars)');
  }

  const br = cap.blast_radius;
  if (!br || typeof br !== 'object') {
    errors.push('blast_radius must be an object { files, lines }');
  } else {
    if (!Number.isInteger(br.files) || br.files < 0) errors.push('blast_radius.files must be a non-negative integer');
    if (!Number.isInteger(br.lines) || br.lines < 0) errors.push('blast_radius.lines must be a non-negative integer');
  }

  const oc = cap.outcome;
  if (!oc || typeof oc !== 'object') {
    errors.push('outcome must be an object { status, score }');
  } else {
    if (oc.status !== 'success' && oc.status !== 'failed') {
      errors.push(`outcome.status must be "success" or "failed" (got "${oc.status}")`);
    }
    if (typeof oc.score !== 'number' || oc.score < 0 || oc.score > 1) {
      errors.push('outcome.score must be a number in [0, 1]');
    }
    if (oc.status === 'success') {
      if (typeof cap.success_reason !== 'string' || cap.success_reason.trim().length < 10) {
        errors.push('success_reason must be a concrete sentence when outcome.status == "success"');
      }
    }
  }

  const ef = cap.env_fingerprint;
  if (!ef || typeof ef !== 'object' || Object.keys(ef).length === 0) {
    errors.push('env_fingerprint must be a non-empty object (e.g. { os, node/python, key_deps })');
  }

  if (!Array.isArray(cap.strategy) || cap.strategy.length === 0) {
    errors.push('strategy must be a non-empty array (copy from the Gene at execution time)');
  }

  const hasContent = typeof cap.content === 'string' && cap.content.trim().length > 0;
  const hasTrace = Array.isArray(cap.execution_trace) && cap.execution_trace.length > 0;
  if (!hasContent && !hasTrace) {
    errors.push('capsule is hollow: provide content (summary text) or execution_trace (step-by-step record)');
  }

  if (hasTrace) {
    cap.execution_trace.forEach((t, i) => {
      if (!t || typeof t !== 'object') {
        errors.push(`execution_trace[${i}] must be an object`);
        return;
      }
      if (typeof t.cmd !== 'string' || t.cmd.length === 0) {
        errors.push(`execution_trace[${i}].cmd must be a non-empty string`);
      }
      if (!Number.isInteger(t.exit)) {
        errors.push(`execution_trace[${i}].exit must be an integer exit code`);
      }
    });
  }

  // Cross-reference: if the referenced Gene is in the pool, execution_trace MUST cover every validation entry of that Gene.
  if (typeof cap.gene === 'string' && geneById && geneById.has(cap.gene)) {
    const referencedGene = geneById.get(cap.gene);
    const geneValidations = Array.isArray(referencedGene.validation) ? referencedGene.validation : [];
    if (geneValidations.length > 0) {
      if (!hasTrace) {
        errors.push(`execution_trace is empty but referenced Gene "${cap.gene}" declares ${geneValidations.length} validation command(s) that must be executed`);
      } else {
        const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
        const traceCmds = new Set(cap.execution_trace.map((t) => norm(t && t.cmd)));
        const missing = [];
        for (const v of geneValidations) {
          if (!traceCmds.has(norm(v))) missing.push(v);
        }
        if (missing.length > 0) {
          errors.push(`execution_trace does not cover all Gene.validation entries; missing: ${missing.map((m) => JSON.stringify(m)).join(', ')}`);
        }
        // Also check that covered entries actually ran and reported an exit code
        for (const v of geneValidations) {
          const match = cap.execution_trace.find((t) => t && norm(t.cmd) === norm(v));
          if (match && !Number.isInteger(match.exit)) {
            errors.push(`execution_trace entry for "${v}" is missing a numeric exit code (cannot prove it ran)`);
          }
        }
      }
    }
  }

  // Forgery guard: success + blast_radius.files==0 + no execution_trace -> almost certainly fabricated.
  if (oc && oc.status === 'success' && br && Number.isInteger(br.files) && br.files === 0 && !hasTrace) {
    errors.push('forgery guard: outcome=success with blast_radius.files=0 and no execution_trace. A Capsule must come from a real execution.');
  }

  const blob = JSON.stringify(cap);
  for (const re of FORBIDDEN_LITERAL_PATTERNS) {
    const m = blob.match(re);
    if (m) errors.push(`contains forbidden literal "${m[0]}" (leak risk)`);
  }

  return errors;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('usage: node validate_capsule.js <capsules.json> [--genes <genes.json>] [--genes-jsonl <genes.jsonl>]');
    process.exit(2);
  }
  const capsulesPath = args[0];
  let genesJsonPath = null;
  let genesJsonlPath = null;
  const gIdx = args.indexOf('--genes');
  if (gIdx !== -1 && args[gIdx + 1]) genesJsonPath = args[gIdx + 1];
  const glIdx = args.indexOf('--genes-jsonl');
  if (glIdx !== -1 && args[glIdx + 1]) genesJsonlPath = args[glIdx + 1];

  if (!fs.existsSync(capsulesPath)) {
    console.error(`capsules file not found: ${capsulesPath}`);
    process.exit(2);
  }

  let capsules;
  try {
    const raw = fs.readFileSync(capsulesPath, 'utf8');
    capsules = JSON.parse(raw);
    if (!Array.isArray(capsules)) throw new Error('top-level JSON must be an array');
  } catch (e) {
    console.error(`failed to parse capsules: ${e.message}`);
    process.exit(2);
  }

  const knownGeneIds = new Set();
  const geneById = new Map();
  const mergeGene = (g) => {
    if (!g || !g.id) return;
    const key = String(g.id);
    knownGeneIds.add(key);
    geneById.set(key, g);
  };
  loadGenesFromJson(genesJsonPath).forEach(mergeGene);
  loadGenesFromJsonl(genesJsonlPath).forEach(mergeGene);
  if (knownGeneIds.size === 0) {
    console.error('[warn] no gene pool provided via --genes/--genes-jsonl; dangling-reference and validation-coverage checks are skipped.');
  }
  const genePool = { ids: knownGeneIds, byId: geneById };

  let allPass = true;
  const rows = [];
  for (const cap of capsules) {
    const id = cap && cap.id ? cap.id : '<no-id>';
    const errs = checkCapsule(cap, genePool);
    const pass = errs.length === 0;
    if (!pass) allPass = false;
    rows.push({ id, status: pass ? 'pass' : 'FAIL', errors: errs });
  }

  const colId = Math.max(8, ...rows.map((r) => r.id.length));
  console.log(`${'capsule_id'.padEnd(colId)} | status`);
  console.log('-'.repeat(colId + 10));
  for (const r of rows) {
    console.log(`${r.id.padEnd(colId)} | ${r.status}`);
  }
  console.log('');
  for (const r of rows) {
    if (r.errors.length) {
      console.error(`[${r.id}]`);
      r.errors.forEach((e) => console.error(`  - ${e}`));
    }
  }

  if (!allPass) {
    console.error('\nOne or more capsules failed. Hollow or forged capsules must be fixed (re-run the real execution and re-capture).');
    process.exit(1);
  }
  console.log('\nAll capsules passed schema + forgery-guard checks. Proceed to install.');
  process.exit(0);
}

main();
