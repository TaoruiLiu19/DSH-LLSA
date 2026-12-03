/** Refuse untested Harness versions before opening state or registering tools. */
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'

/** The release this package is developed and tested against. */
export const TESTED_HARNESS_VERSION = '0.2.2-rc.1'

/**
 * The Harness line this package supports. Prerelease suffixes of the same base
 * version (0.2.2-rc.2, 0.2.2-rc.5, 0.2.2) load without a version failure; a
 * different base is refused, because the host services this plugin injects are
 * tied to that base.
 */
export const SUPPORTED_HARNESS_BASE = '0.2.2'

export interface HarnessCompatibility {
  version: string
  /** False when the host is a supported, but not the tested, prerelease. */
  tested: boolean
}

/** Read the host's official boot package; Cordis Context.version is not a Harness version. */
export function assertHarnessCompatibility(
  version: string = getDshRuntimeVersion(),
): HarnessCompatibility {
  const base = version.split(/[-+]/u)[0]
  if (base !== SUPPORTED_HARNESS_BASE) {
    throw new Error(
      `dsh-superagent supports DeepSeek Harness ${SUPPORTED_HARNESS_BASE} (tested with ${TESTED_HARNESS_VERSION}); found ${version}. ` +
        'Install a supported Harness version before enabling this plugin.',
    )
  }
  return { version, tested: version === TESTED_HARNESS_VERSION }
}
