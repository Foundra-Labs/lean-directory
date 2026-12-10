// Cross-file checks for the directory manifests. Schema validation runs once at build time (docs/MCP-LISTINGS.md).
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { TOOLS } from '../src/tools.mjs';
import { SERVER_INFO } from '../src/server.mjs';

const root = resolve(import.meta.dirname, '../../..');
const read = (f) => JSON.parse(readFileSync(resolve(root, f), 'utf8'));
const server = read('server.json');
const glama = read('glama.json');

it('server.json matches the MCP server it lists', () => {
  assert.equal(server.name, 'io.github.kaylum54/lean-directory');
  assert.ok(server.description.length <= 100);
  assert.equal(SERVER_INFO.name, 'lean-directory');
  assert.equal(SERVER_INFO.version, server.version, 'initialize reports the published version');
  assert.equal(TOOLS.length, 11);
  assert.deepEqual(server.remotes, [{ type: 'streamable-http', url: 'https://lean.directory/mcp' }]);
  const [pkg] = server.packages;
  assert.equal(server.packages.length, 1);
  assert.deepEqual([pkg.registryType, pkg.identifier, pkg.transport.type], ['npm', 'lean-solana', 'stdio']);
  assert.equal(pkg.version, server.version);
  assert.deepEqual(pkg.packageArguments.map((a) => [a.type, a.value]), [['positional', 'mcp']]);
  assert.match(readFileSync(resolve(root, 'packages/cli/bin/leansvm.mjs'), 'utf8'), /runStdio\(/);
  assert.deepEqual(pkg.environmentVariables.map((e) => e.name), ['SOLANA_RPC_URL']);
});

it('glama.json names the GitHub owner of the repository', () => {
  assert.deepEqual(glama.maintainers, [new URL(server.repository.url).pathname.split('/')[1]]);
});
