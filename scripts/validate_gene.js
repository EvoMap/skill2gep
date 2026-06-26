#!/usr/bin/env node
'use strict';

/**
 * validate_gene.js
 *
 * Hard-gate validator for Gene candidates produced by the skill2gep skill.
 * Runs Phase 4.1 (schema) and Phase 4.2 (dry-run command parse) checks.
 * Phase 4.3 (scenario replay) is a semantic check the agent performs itself;
 * this script cannot automate it.
 *
 * Usage:
 *   node validate_gene.js <candidates.json> [--existing <genes.json>]
 *
 * Input: JSON array of Gene candidates.
 * Existing (optional): path to a genes.json (seed) used to check id collisions.
 *
 * Exit code:
 *   0 -> every candidate passed schema + dry-run (agent still owes Phase 4.3)
 *   1 -> at least one candidate failed
 *   2 -> bad usage
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const MAX_TOKENS = 500;
const REQUIRED_FIELDS = ['type', 'id', 'category', 'signals_match', 'strategy', 'constraints', 'validation'];
// Full GEP protocol category enum — matches @evomap/gep-sdk gene.schema.json
// and EvoMap/evolver src/gep/schemas/gene.js. A hard-gate validator must not
// be stricter than the protocol: rejecting a protocol-valid category would
// block legitimate genes. `explore` is rarely the right fit for a documented
// skill (see SKILL.md dimensions table) but it is a valid category.
const ALLOWED_CATEGORIES = new Set(['repair', 'optimize', 'innovate', 'explore']);
const ID_RE = /^gene_[a-z0-9_]+$/;
const SNAKE_RE = /^[a-z0-9_]+$/;
const FORBIDDEN_LITERAL_PATTERNS = [
  /\/home\/[a-z][a-z0-9_-]*/i,
  /evolver-private-dev/,
  /wrapper-private/,
  /dist-public/,
];

function estimateTokens(obj) {
  const s = JSON.stringify(obj);
  return Math.ceil(s.length * 0.5);
}

function checkSchema(gene, existingIds) {
  const errors = [];
  for (const f of REQUIRED_FIELDS) {
    if (!(f in gene)) errors.push(`missing required field: ${f}`);
  }
  if (errors.length) return errors;

  if (gene.type !== 'Gene') errors.push(`type must be "Gene", got "${gene.type}"`);
  if (typeof gene.id !== 'string' || !ID_RE.test(gene.id)) {
    errors.push(`id must match ${ID_RE} (got "${gene.id}")`);
  }
  if (existingIds.has(gene.id)) errors.push(`id "${gene.id}" collides with existing gene`);
  if (!ALLOWED_CATEGORIES.has(gene.category)) {
    errors.push(`category must be one of ${[...ALLOWED_CATEGORIES].join(',')} (got "${gene.category}")`);
  }

  if (!Array.isArray(gene.signals_match) || gene.signals_match.length === 0) {
    errors.push('signals_match must be a non-empty array');
  } else {
    for (const s of gene.signals_match) {
      if (typeof s !== 'string' || !SNAKE_RE.test(s)) {
        errors.push(`signals_match entry "${s}" must be lowercase snake_case`);
      }
    }
  }

  if (!Array.isArray(gene.strategy) || gene.strategy.length === 0) {
    errors.push('strategy must be a non-empty array');
  } else {
    const hasAvoid = gene.strategy.some((s) => typeof s === 'string' && /^AVOID:/.test(s));
    if (!hasAvoid) {
      errors.push('strategy must include at least one "AVOID: ..." entry (set gene.no_failure_experience=true to explicitly waive)');
    }
  }
  if (gene.no_failure_experience === true) {
    const idx = errors.indexOf('strategy must include at least one "AVOID: ..." entry (set gene.no_failure_experience=true to explicitly waive)');
    if (idx >= 0) errors.splice(idx, 1);
  }

  if (typeof gene.constraints !== 'object' || gene.constraints === null) {
    errors.push('constraints must be an object');
  } else {
    if (typeof gene.constraints.max_files !== 'number' || gene.constraints.max_files <= 0) {
      errors.push('constraints.max_files must be a positive number');
    }
    if (!Array.isArray(gene.constraints.forbidden_paths)) {
      errors.push('constraints.forbidden_paths must be an array');
    }
  }

  if (!Array.isArray(gene.validation) || gene.validation.length === 0) {
    errors.push('validation must be a non-empty array of executable commands');
  } else {
    for (const v of gene.validation) {
      if (typeof v !== 'string' || v.trim().length < 4) {
        errors.push(`validation entry must be a non-trivial command string (got "${v}")`);
        continue;
      }
      const looksHuman = /check|review|inspect|verify/i.test(v);
      const looksCmd = /\b(node|python|pytest|bash|sh|npm|npx|pnpm|yarn|go|cargo|mvn|gradle|make|test|lint|build)\b/i.test(v);
      if (looksHuman && !looksCmd) {
        errors.push(`validation entry "${v}" looks like a human instruction, not a runnable command`);
      }
      const noopTrimmed = v.trim();
      if (/^(echo\b|printf\b|:$|true$|false$|\/bin\/true$|\/bin\/false$|exit\s+0$|sleep\b)/.test(noopTrimmed)) {
        errors.push(`validation entry "${v}" is a no-op that does not actually verify anything`);
      }
    }
  }

  const tokens = estimateTokens(gene);
  if (tokens > MAX_TOKENS) {
    errors.push(`gene estimated at ~${tokens} tokens, exceeds ${MAX_TOKENS} (split further)`);
  }

  const blob = JSON.stringify(gene);
  for (const re of FORBIDDEN_LITERAL_PATTERNS) {
    const m = blob.match(re);
    if (m) errors.push(`contains forbidden literal "${m[0]}" (leak risk)`);
  }

  return errors;
}

function dryRunValidation(cmd) {
  const trimmed = String(cmd).trim();

  const nodeMatch = trimmed.match(/^node\s+(?:--[^\s]+\s+)*([^\s]+\.(?:js|mjs|cjs))(\s|$)/);
  if (nodeMatch) {
    const file = nodeMatch[1];
    if (!fs.existsSync(file)) return `target file not found: ${file}`;
    try {
      execSync(`node --check ${JSON.stringify(file)}`, { stdio: 'pipe' });
      return null;
    } catch (e) {
      return `node --check failed: ${e.stderr ? e.stderr.toString().trim() : e.message}`;
    }
  }

  const vitestMatch = trimmed.match(/^npx\s+vitest\s+run\s+([^\s-][^\s]*)/);
  if (vitestMatch) {
    const target = vitestMatch[1];
    if (!fs.existsSync(target)) return `vitest target not found: ${target}`;
    return null;
  }

  const pytestMatch = trimmed.match(/^python(?:3)?\s+-m\s+pytest\s+([^\s-][^\s]*)/);
  if (pytestMatch) {
    const target = pytestMatch[1];
    if (target && !target.startsWith('-') && !fs.existsSync(target)) {
      return `pytest target not found: ${target}`;
    }
  }

  try {
    execSync(`bash -n -c ${JSON.stringify(trimmed)}`, { stdio: 'pipe' });
    return null;
  } catch (e) {
    return `bash syntax check failed: ${e.stderr ? e.stderr.toString().trim() : e.message}`;
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error('usage: node validate_gene.js <candidates.json> [--existing <genes.json>]');
    process.exit(2);
  }
  const candidatesPath = args[0];
  let existingPath = null;
  const exIdx = args.indexOf('--existing');
  if (exIdx !== -1 && args[exIdx + 1]) existingPath = args[exIdx + 1];

  if (!fs.existsSync(candidatesPath)) {
    console.error(`candidates file not found: ${candidatesPath}`);
    process.exit(2);
  }

  let candidates;
  try {
    const raw = fs.readFileSync(candidatesPath, 'utf8');
    candidates = JSON.parse(raw);
    if (!Array.isArray(candidates)) throw new Error('top-level JSON must be an array');
  } catch (e) {
    console.error(`failed to parse candidates: ${e.message}`);
    process.exit(2);
  }

  const existingIds = new Set();
  if (existingPath) {
    try {
      if (fs.existsSync(existingPath)) {
        const ex = JSON.parse(fs.readFileSync(existingPath, 'utf8'));
        (ex.genes || []).forEach((g) => g && g.id && existingIds.add(String(g.id)));
      }
    } catch (e) {
      console.error(`[warn] could not read existing genes (${existingPath}): ${e.message}`);
    }
  }

  let allPass = true;
  const rows = [];
  for (const gene of candidates) {
    const id = gene && gene.id ? gene.id : '<no-id>';
    const schemaErrors = checkSchema(gene || {}, existingIds);
    const schemaOk = schemaErrors.length === 0;

    let dryRunOk = true;
    const dryRunErrors = [];
    if (schemaOk && Array.isArray(gene.validation)) {
      for (const v of gene.validation) {
        const err = dryRunValidation(v);
        if (err) {
          dryRunOk = false;
          dryRunErrors.push(`${v} -> ${err}`);
        }
      }
    } else if (!schemaOk) {
      dryRunOk = false;
    }

    const pass = schemaOk && dryRunOk;
    if (!pass) allPass = false;
    rows.push({
      id,
      schema: schemaOk ? 'pass' : 'FAIL',
      dry_run: dryRunOk ? 'pass' : 'FAIL',
      replay: 'pending(agent)',
      errors: [...schemaErrors, ...dryRunErrors],
    });
  }

  const colId = Math.max(8, ...rows.map((r) => r.id.length));
  console.log(
    `${'gene_id'.padEnd(colId)} | ${'schema'.padEnd(6)} | ${'dry-run'.padEnd(7)} | replay`
  );
  console.log('-'.repeat(colId + 34));
  for (const r of rows) {
    console.log(
      `${r.id.padEnd(colId)} | ${r.schema.padEnd(6)} | ${r.dry_run.padEnd(7)} | ${r.replay}`
    );
  }
  console.log('');
  for (const r of rows) {
    if (r.errors.length) {
      console.error(`[${r.id}]`);
      r.errors.forEach((e) => console.error(`  - ${e}`));
    }
  }

  if (!allPass) {
    console.error('\nOne or more candidates failed. Fix and re-run. Phase 4.3 (scenario replay) is still required before install.');
    process.exit(1);
  }
  console.log('\nSchema + dry-run checks passed. Now perform Phase 4.3 (scenario replay) against the source skill Examples, then install only accepted genes.');
  process.exit(0);
}

main();
