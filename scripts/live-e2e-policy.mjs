import { stat } from 'node:fs/promises';

import { sec13ToolPolicy } from '../extension/sec13-policy.mjs';
import { assertLiveSec13Confirmation } from './live-e2e-helpers.mjs';

async function liveSec13Policy(name, args, statImpl) {
  if (name !== 'browser_visual_diff') return sec13ToolPolicy(name, args);
  let baselineExists;
  if (args.update_baseline !== true && args.annotations !== true) {
    try {
      baselineExists = (await statImpl(args.baseline_path)).isFile();
    } catch {
      // Missing or unverifiable baselines are writes; fail closed.
      baselineExists = false;
    }
  }
  return sec13ToolPolicy(name, args, { baselineExists });
}

// Keep this entry point at module scope. The live harness has outer helpers
// which call it before and outside its top-level try block; a function declared
// inside that block would be block-scoped and produce a ReferenceError.
export async function assertLiveCallConfirmed(name, args, { statImpl = stat } = {}) {
  const policy = await liveSec13Policy(name, args, statImpl);
  return assertLiveSec13Confirmation(policy, args);
}
