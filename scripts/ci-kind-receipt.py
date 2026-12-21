# SPDX-License-Identifier: Apache-2.0
"""Report fixed milestones only. Never forward raw cluster or application logs."""
import json
import re
import subprocess
import sys

checks = {
    'idle-transaction': '空闲事务在 20 秒后回滚并释放租户锁',
    'sandbox': '"kindSandboxProbe":"passed"',
    'no-token': '"tokenMounted":false',
    'no-api': '"kubernetesApiReachable":false',
    'authoritative-gate': '"kindAuthoritativeGate":"passed"',
    'two-hosts': '"hosts":2',
    'two-workers': '"workers":2',
    'orphan-lease': 'Kind orphan lease confirmed',
    'takeover-completion': 'Kind fenced takeover confirmed',
    'stale-lease-rejected': '"fencing":"stale-rejected"',
    'rpo-zero': '"rpo":0',
    'enterprise-failover': '"kindEnterpriseV2":"passed"',
    'coding-approval': '"approved":true',
    'coding-authoritative': '"authoritativeGate":true',
    'production-coding': '"kindProductionCoding":"passed"',
    'kind': 'Kind v2 验证通过',
}
progress = {
    'app-build': 'node:22.19.0-bookworm-slim',
    'fixture-build': 'golang:1.24.2-bookworm',
    'cluster': 'Creating cluster',
    'stream-import': '已核对镜像',
    'network': 'calico-node" successfully rolled out',
    'postgres': 'muniu-kind-postgres" successfully rolled out',
    'minio': 'muniu-kind-minio" successfully rolled out',
    'fixture': 'muniu-kind-fixture" successfully rolled out',
    'minio-initialized': 'muniu-kind-minio-init condition met',
    'vault-initialized': 'muniu-kind-vault-init condition met',
    'host-failover': 'Kind Host owner',
    'postgres-recovery': 'Kind PostgreSQL 重启后',
    'vault': 'muniu-kind-vault" successfully rolled out',
    'host': 'muniu-host" successfully rolled out',
    'worker': 'muniu-worker" successfully rolled out',
}
errors = ('out of memory', 'oomkilled', 'killed', 'evicted', 'disk pressure', 'no space left',
          'imagepullbackoff', 'errimagepull', 'crashloopbackoff', 'timed out', 'timeout',
          'connection refused', 'not found', 'assertionerror', 'too many requests', 'forbidden',
          'MCP_CREDENTIAL_UNAVAILABLE'.lower(), 'rpc error', 'http 403', 'http 401', 'error: 404',
          'policy', 'readiness probe failed', 'insufficient memory', 'insufficient cpu',
          'backofflimitexceeded', 'failedscheduling', 'unhealthy', 'deadlineexceeded', 'context deadline exceeded',
          'identity mismatch', 'node mismatch', 'invalid argument', 'unknown flag', 'stale', 'forbidden', 'backoff', 'unauthorized', 'econnreset', 'econnrefused', 'error from server', 'storage', 'policy', '失败', 'checksum mismatch', 'failed to solve', 'failed to resolve', 'permission denied',
          'unauthorized', 'bad gateway', 'unable to connect', 'missing', 'digest', '429 too many',
          '内存或磁盘保护', '拒绝启动', '内存上限未生效', '节点归属不匹配', '不可用', '超时')
if sys.argv[1:] not in ([], ['--recovery']):
    sys.exit(2)
recovery = sys.argv[1:] == ['--recovery']
if recovery:
    checks.update({'whole-fleet-offline': 'E71_FLEET_OFFLINE', 'whole-fleet-restarted': 'E71_FLEET_RECOVERED'})
command = ['npm', 'run', 'verify:kind:isolated'] + (['--', '--recovery'] if recovery else [])
job = subprocess.Popen(command, stdout=subprocess.PIPE,
                       stderr=subprocess.STDOUT, encoding='utf-8', errors='replace')
seen = set()
diagnostics = set()
rounds = 0
cells = {}
recovery_ids = set()
for line in job.stdout:
    cell = re.fullmatch(r'E71_CELL (S18|S19) (builtin|sales) ([123]) ([a-f0-9]{64})', line.strip())
    if recovery and cell:
        case, mode, index, digest = cell.groups()
        if (case, mode, index) in cells:
            cells[case, mode, index] = None
        else:
            cells[case, mode, index] = digest
        print(line.strip(), flush=True)
    if recovery and re.fullmatch(r'E71_(?:SOURCE_PG|SOURCE_CAS|SOURCE_KMS|SEED|CONNECTORS|CONNECTOR_FAILOVER|CONNECTOR_RESTORED|CHECKPOINT|WINDOW|RESTORE_PG|RESTORE_STORES|CAS_BLOCKED|KMS_BLOCKED|REBUILD|RECONCILE|VERIFY_WRITES|FAILURE [A-Z_]+ [0-9]+ [A-Z0-9_]+)', line.strip()):
        print(line.strip(), flush=True)
    if recovery and line.startswith('{"jointRecovery":'):
        proof = json.loads(line)
        if (proof.get('jointRecovery') == 'builtin' and proof.get('cleaned') is True
                and re.fullmatch('[a-f0-9]{64}', proof.get('recoveryId', '')) and proof['recoveryId'] not in recovery_ids
                and all(type(proof.get(k)) is int for k in ('rpoMs', 'rtoMs', 'objectCount', 'restoredFacts'))
                and 0 <= proof['rpoMs'] <= 900000 and 0 < proof['rtoMs'] <= 14400000
                and proof.get('channel') == {'connections': 2, 'heartbeats': 2, 'accepted': 1, 'quarantined': 1, 'syntheticChannel': True}
                and proof['objectCount'] > 0 and proof['restoredFacts'] == 5):
            rounds += 1
            recovery_ids.add(proof['recoveryId'])
            for case in ('S20', 'S21'):
                print('E71_CELL', case, 'builtin', rounds, proof['recoveryId'], flush=True)
            print('Builtin restore', rounds, 'RPO(ms)', proof['rpoMs'], 'RTO(ms)', proof['rtoMs'],
                  'objects', proof['objectCount'], 'facts', proof['restoredFacts'], flush=True)
    for reason in ('执行发起人的当前授权已撤销', '批准人的当前审核授权已撤销', '批准不属于当前工具调用',
                   '候选实际镜像摘要不一致', '候选运行证明无效', '候选运行配置已变化', '无法创建 Kubernetes 候选 Pod',
                   '候选 Pod 身份已变化', 'Kubernetes 候选命令失败', '无法读取候选运行证明', '预算不足',
                   'JOB_EXECUTION_FAILED', 'STALE_FENCING_TOKEN', 'EXECUTION_AUTHORIZATION_REVOKED',
                   'STALE_APPROVAL', 'JOB_HANDLER_NOT_FOUND', '候选命令超时', '模型连接', '授权范围', '超出预算'):
        if reason in line:
            diagnostics.add(reason)
    for name, indicator in {**progress, **checks}.items():
        if name not in seen and indicator in line:
            seen.add(name)
            print(name, flush=True)
    if line.startswith('{"gate":'):
        result = json.loads(line)
        peak = result.get('hostPeakMiB')
        if (result.get('gate') == 'verify:kind' and result.get('result') == 'passed'
                and result.get('cleanedUp') is True and isinstance(peak, int) and 0 < peak <= 800
                and result.get('nodeLimitMiB') == 2880 and result.get('probeLimitMiB') == 192):
            seen.add('cleanup')
            print('Cleanup OK. Peak host process tree MiB', peak, flush=True)
    if re.search(r'fail|error|killed|timed out|denied|rejected|失败|超时|保护|拒绝|未生效|不匹配|^ +at |deadline|unhealthy|backoff|evict|insufficient|timeout|unavailable|not found|cannot|unable|connection refused|exit code', line, re.I):
        diagnostics.update(x for x in errors if x in line.lower())
        diagnostics.update(re.findall(r'(?:scripts/[\w/-]{1,65}\.mjs:\d+|error TS\d+|exit code: \d+|[A-Z_]{2,24}Error|HTTP [45]\d\d)', line, re.ASCII))
status = job.wait()
missing = (set(checks) | {'cleanup'}) - seen
if recovery:
    if len(cells) != 12 or None in cells.values() or len(set(cells.values())) != 6 or any(
            cells.get(('S18', mode, index)) != cells.get(('S19', mode, index))
            for mode in ('builtin','sales') for index in '123'):
        missing.add('three-dual-workspace-restarts-and-rebuilds')
if recovery and rounds != 3:
    missing.add('three-builtin-restores')
if status or missing:
    print('exit', status, 'missing', sorted(missing), 'diagnostics', sorted(diagnostics)[:30])
    sys.exit(status or 1)
print('All isolated Kind proofs passed')
