// Points git at .githooks so the pre-push hook (npm run check) runs. No-op outside a git checkout.
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';

if (existsSync('.git')) {
  try {
    execSync('git config core.hooksPath .githooks', { stdio: 'ignore' });
  } catch {
    // not fatal: hooks are a convenience, `npm run check` is the gate
  }
}
