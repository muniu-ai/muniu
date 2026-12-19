#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Run the repository's Kind gate on an isolated Linux runner. No existing cluster or kubeconfig is used."""
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]


def tree_rss(root):
    lines = subprocess.check_output(['ps', '-e', '-o', 'pid=,ppid=,rss='], text=True).splitlines()
    rows = [tuple(map(int, line.split())) for line in lines if len(line.split()) == 3]
    owned = {root}
    while True:
        children = {pid for pid, parent, _ in rows if parent in owned}
        if children <= owned:
            break
        owned.update(children)
    return sum(rss for pid, _, rss in rows if pid in owned) // 1024


def stop_on_signal(signum, _frame):
    raise SystemExit(128 + signum)


def main():
    if sys.platform != 'linux':
        raise SystemExit('请使用独立 Linux 验收机，当前设备未启动集群。')
    if sys.argv[1:] not in ([], ['--recovery']):
        raise SystemExit('Unknown Kind verification option')
    recovery = sys.argv[1:] == ['--recovery']
    if recovery and (os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('RUNNER_OS') != 'Linux'
                     or os.environ.get('DOCKER_HOST') or os.environ.get('DOCKER_CONTEXT')):
        raise SystemExit('Recovery requires a disposable GitHub runner with a local Docker daemon')
    engine = shutil.which('docker')
    for tool in ('node', 'npm', 'docker', 'kind', 'kubectl', 'helm', 'curl', 'ps'):
        if not shutil.which(tool):
            raise SystemExit('验收工具缺失 ' + tool)

    def docker(*args):
        return subprocess.check_output([engine, *args], text=True, timeout=90).strip()

    if not subprocess.check_output(['node', '-v'], text=True).strip().startswith('v22.19.') or subprocess.check_output(
            ['npm', '-v'], text=True).strip() != '11.10.1':
        raise SystemExit('要求 Node.js 22.19.x 与 npm 11.10.1。')
    if docker('ps', '-q'):
        raise SystemExit('验收机已有运行容器，请使用空闲的独立环境。')
    tags = ('muniu-kind:ci', 'mn-minio-fixture:2025-04')
    if any(docker('image', 'ls', '-q', tag) for tag in tags):
        raise SystemExit('检测到同名镜像，拒绝覆盖。')
    if not (ROOT / 'node_modules/yaml/package.json').is_file():
        raise SystemExit('请先按锁文件运行 npm ci。')
    suffix = secrets.token_hex(6)
    cluster = 'muniu-e63-' + suffix
    builder = 'muniu-kind-build-' + suffix
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop_on_signal)
    with tempfile.TemporaryDirectory(prefix='mn-kind-') as directory:
        temp = Path(directory)
        shim = temp / 'docker'
        shutil.copyfile(ROOT / 'scripts/lib/kind-docker-limit.sh', shim)
        shim.chmod(0o700)
        config = temp / 'buildkit.toml'
        config.write_text('[worker.oci]\n  max-parallelism = 1\n')
        env = {**os.environ, 'PATH': directory + os.pathsep + os.environ['PATH'],
               'KUBECONFIG': str(temp / 'kubeconfig'), 'KIND_EXPERIMENTAL_PROVIDER': 'docker',
               'MN_KIND_CLUSTER_NAME': cluster, 'MN_KIND_ENGINE': engine, 'MN_KIND_BUILDER': builder,
               'MN_KIND_RECOVERY': '1' if recovery else '0',
               'MN_KIND_KEEP': '0', 'MN_KIND_STREAM_IMAGES': '1', 'MN_KIND_ISOLATED': '1',
               'GOMAXPROCS': '2', 'GOMEMLIMIT': '320MiB', 'NODE_OPTIONS': '--max-old-space-size=384'}
        if docker('ps', '-aq', '--filter', 'label=io.x-k8s.kind.cluster=' + cluster):
            raise SystemExit('临时集群名称冲突。')
        if builder in docker('buildx', 'ls', '--format', '{{.Name}}').splitlines():
            raise SystemExit('构建器名称冲突。')
        peak = 0
        job = None
        try:
            docker('buildx', 'create', '--name', builder, '--driver', 'docker-container',
                   '--driver-opt', 'memory=2880m,memory-swap=2880m', '--buildkitd-config', str(config))
            job = subprocess.Popen(['bash', 'scripts/verify-kind-sandbox.sh'], cwd=ROOT,
                                   start_new_session=True, env=env)
            while job.poll() is None:
                peak = max(peak, tree_rss(os.getpid()))
                if peak > 800 or shutil.disk_usage(temp).free < 1536 * 1024**2:
                    raise SystemExit('验收机触发内存或磁盘保护，结果未通过。')
                time.sleep(1)
            if job.returncode:
                raise SystemExit(job.returncode if job.returncode > 0 else 128 - job.returncode)
        finally:
            if job is not None and job.poll() is None:
                os.killpg(job.pid, signal.SIGTERM)
                try:
                    job.wait(timeout=20)
                except subprocess.TimeoutExpired:
                    os.killpg(job.pid, signal.SIGKILL)
                    job.wait()
            if docker('ps', '-aq', '--filter', 'label=io.x-k8s.kind.cluster=' + cluster):
                subprocess.run(['kind', 'delete', 'cluster', '--name', cluster], env=env, check=True)
            if builder in docker('buildx', 'ls', '--format', '{{.Name}}').splitlines():
                docker('buildx', 'rm', builder)
            for tag in tags:
                if docker('image', 'ls', '-q', tag):
                    docker('image', 'rm', tag)
            if docker('ps', '-aq', '--filter', 'label=io.x-k8s.kind.cluster=' + cluster):
                raise SystemExit('临时集群未清理。')
        print(json.dumps({'gate': 'verify:kind', 'result': 'passed', 'hostPeakMiB': peak,
                          'nodeLimitMiB': 2880, 'probeLimitMiB': 192, 'cleanedUp': True}))


if __name__ == '__main__':
    main()
