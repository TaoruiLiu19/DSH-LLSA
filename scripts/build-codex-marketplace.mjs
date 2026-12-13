/** Assemble the local Codex marketplace. */
import { cp, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const pluginName = 'leanlink-codex';
const marketplaceName = 'dsh-llsa-codex';
const components = ['.codex-plugin', '.mcp.json', 'package.json', 'README.md', 'README.en.md',
  'skills', 'leanlink', 'continuation', 'ui', 'hooks'];

export async function buildCodexMarketplace(output = join(root, 'artifacts', 'codex-marketplace'), {
  dataHome = process.env.CODEX_LEANLINK_HOME, workspace = process.env.CODEX_LEANLINK_WORKSPACE, artifactRoot, pluginVersion,
} = {}) {
  if (dataHome && !isAbsolute(dataHome)) throw new Error('CODEX_LEANLINK_HOME must be an absolute path');
  if (pluginVersion !== undefined && (typeof pluginVersion !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/u.test(pluginVersion))) {
    throw new Error('Expected a plugin version in major.minor.patch format with optional prerelease or build identifiers');
  }
  if (artifactRoot && (!isAbsolute(artifactRoot) || !workspace)) {
    throw new Error('An artifact root requires an absolute path and CODEX_LEANLINK_WORKSPACE');
  }
  const plugin = join(output, 'plugins', pluginName);
  for (const component of components) {
    await cp(join(root, 'packages', 'codex', component), join(plugin, component), {
      recursive: true,
      filter: path => !['test', 'tests', 'node_modules', '__pycache__'].includes(basename(path)) &&
        !/\.test\.[cm]?js$|\.py[co]$/u.test(path),
    });
  }
  await copyFile(join(root, 'LICENSE'), join(plugin, 'LICENSE'));
  if (pluginVersion !== undefined) {
    const path = join(plugin, '.codex-plugin', 'plugin.json');
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    manifest.version = pluginVersion;
    await writeFile(path, JSON.stringify(manifest, null, 2) + '\n');
  }
  if (dataHome || workspace || artifactRoot) {
    const path = join(plugin, '.mcp.json');
    const mcp = JSON.parse(await readFile(path, 'utf8'));
    mcp.mcpServers.leanlink.env = {
      ...(dataHome ? { CODEX_LEANLINK_HOME: dataHome } : {}),
      ...(workspace ? { CODEX_LEANLINK_WORKSPACE: workspace } : {}),
      ...(artifactRoot ? { CODEX_LEANLINK_ARTIFACT_ROOT: artifactRoot } : {}),
    };
    await writeFile(path, JSON.stringify(mcp, null, 2) + '\n');
  }
  const catalog = join(output, '.agents', 'plugins', 'marketplace.json');
  await mkdir(dirname(catalog), { recursive: true });
  await writeFile(catalog, JSON.stringify({
    name: marketplaceName,
    interface: { displayName: 'DSH-LLSA Codex' },
    plugins: [{
      name: pluginName,
      source: { source: 'local', path: './plugins/' + pluginName },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      category: 'Developer Tools',
    }],
  }, null, 2) + '\n');
  return { marketplace: output, plugin };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { marketplace, plugin } = await buildCodexMarketplace(undefined, { artifactRoot: process.env.CODEX_LEANLINK_ARTIFACT_ROOT });
  console.log(`codex plugin marketplace add "${marketplace}"`);
  console.log(`codex plugin add ${pluginName}@${marketplaceName}`);
}
