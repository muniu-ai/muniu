// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mn-stream-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const trace = join(dir, 'trace');
  await writeFile(trace, '');
  await writeFile(join(dir, 'docker'), `#!/bin/bash
set -eu
if [[ "$1" == inspect ]]; then
  echo "$OWNER"
elif [[ "$1 $2" == "image save" ]]; then
  printf '%s\\n' "$3" >> "$TRACE"
  printf 'payload:%s' "$3"
  if [[ "$FAIL" == save ]]; then exit 17; fi
elif [[ "$1" == exec && "$*" == *"images import"* ]]; then
  body=$(cat)
  [[ "$body" == payload:* && "$*" == *"muniu-synthetic-control-plane"* && "$*" == *"--namespace=k8s.io"* ]] || exit 24
  echo "stored:$body" >> "$TRACE"
  if [[ "$FAIL" == import ]]; then exit 19; fi
elif [[ "$1" == exec && "$*" == *"images list"* ]]; then
  if [[ "$FAIL" != list ]]; then printf 'docker.io/library/host:fixture\\nquay.io/example/agent:fixture\\n'; fi
else
  exit 41
fi
`, { mode: 0o700 });
  return async (failure = '', owner = 'muniu-synthetic') => {
    await writeFile(trace, '');
    const job = spawnSync('/bin/bash', ['scripts/lib/kind-stream-images.sh', 'muniu-synthetic', 'host:fixture', 'quay.io/example/agent:fixture'],
      { env: { PATH: dir + ':/usr/bin:/bin', TRACE: trace, OWNER: owner, FAIL: failure }, encoding: 'utf8', timeout: 5000 });
    return { status: job.status, trace: (await readFile(trace, 'utf8')).trim().split('\n').filter(Boolean) };
  };
}
test('Kind 按镜像串行传输，完成一个镜像的导入和名称核对后才开始下一项', async t => {
  const run = await fixture(t);
  const result = await run();
  assert.equal(result.status, 0);
  assert.deepEqual(result.trace, ['host:fixture','stored:payload:host:fixture','quay.io/example/agent:fixture','stored:payload:quay.io/example/agent:fixture']);
});
test('错误集群、传输任一端失败、目标镜像缺失时中止，不继续其他镜像', async t => {
  const run = await fixture(t);
  const foreign = await run('', 'another');
  assert.notEqual(foreign.status, 0); assert.deepEqual(foreign.trace, []);
  for (const code of ['save', 'import', 'list']) {
    const result = await run(code);
    assert.notEqual(result.status, 0); assert.ok(result.trace.includes('host:fixture'));
    assert.equal(result.trace.includes('quay.io/example/agent:fixture'), false);
  }
});

test('隔离验收先完成两次构建，节点和探针各有内存上限；拒绝非本轮节点', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mn-kind-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const docker = join(dir, 'docker');
  await writeFile(docker, '#!/bin/bash\nprintf "%s\\n" "$*"\n', { mode: 0o700 });
  const run = args => spawnSync('/bin/bash', ['scripts/lib/kind-docker-limit.sh', ...args],
    { env: { PATH: '/usr/bin:/bin', MN_KIND_ENGINE: docker, MN_KIND_CLUSTER_NAME: 'muniu-e63-test',
      MN_KIND_BUILDER: 'builder-test' }, encoding: 'utf8' });
  const node = run(['run','--name','muniu-e63-test-control-plane','kindest/node']);
  assert.equal(node.status, 0); assert.match(node.stdout, /--memory=2880m --memory-swap=2880m/);
  const probe = run(['run','--rm','--read-only','--network','none','muniu-kind:ci','scripts/kind-authoritative-gate.mjs']);
  assert.equal(probe.status, 0); assert.match(probe.stdout, /--memory=192m --memory-swap=192m/);
  assert.notEqual(run(['run','--name','muniu-industry-verification-control-plane','kindest/node']).status, 0);
  const build = run(['build','--tag','muniu-kind:ci','.']);
  assert.match(build.stdout, /buildx build --builder builder-test --load/);
  const script = await readFile('scripts/verify-kind-sandbox.sh','utf8');
  assert.ok(script.indexOf('docker build --file deploy/fixtures/minio.Dockerfile') < script.indexOf('kind create cluster'));
});
