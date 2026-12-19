#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The npm bin and the direct launch script share a single configuration path.
const entry = new URL("../../../scripts/enterprise-platform-host.mjs", import.meta.url);
try {
  const { startConfiguredEnterpriseHost } = await import(entry.href);
  await startConfiguredEnterpriseHost();
} catch {
  process.stderr.write("企业入口启动失败，请核对独立状态目录、Keychain 和 OIDC 配置。\n");
  process.exitCode = 1;
}
