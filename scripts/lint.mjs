import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const ROOT = process.cwd();
const TARGET_DIRS = ['src', 'tests', 'scripts'];

function collectMjsFiles(dirPath) {
  if (!fs.existsSync(dirPath)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      results.push(full);
    }
  }
  return results;
}

const files = TARGET_DIRS.flatMap((dir) => collectMjsFiles(path.join(ROOT, dir)));
const errors = [];

for (const file of files) {
  const rel = path.relative(ROOT, file);

  // 1. Node ESM syntax check
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`${rel}: syntax error -> ${err.stderr?.toString('utf8') || err.message}`);
  }

  // 2. Basic static hygiene checks
  const content = fs.readFileSync(file, 'utf8');
  if (content.includes('\t')) {
    errors.push(`${rel}: contains tab characters (use 2-space indentation)`);
  }
  if (/console\.log\([^)]*(licenseKey|apiToken|webhookSecret)/i.test(content)) {
    errors.push(`${rel}: potential secret logging detected`);
  }
}

// 3. Verify package.json has zero runtime dependencies
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  errors.push('package.json: runtime dependencies must be empty (zero-dependency requirement)');
}

if (errors.length > 0) {
  console.error('Lint failed:');
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`Lint passed (${files.length} files checked, 0 errors).`);
