#!/usr/bin/env node
// 安装仓库本地的 git hooks。
//
// 为什么用脚本而不是直接提交 .git/hooks/pre-commit：.git 目录不入库，换机器/重新 clone
// 就丢了。这里把 hook 内容当作代码维护（可 review、可测试），安装动作一条命令。
//
// 用法：npm run hooks:install

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const HOOKS_DIR = path.join(ROOT, '.git', 'hooks');

// 折行用模板字符串但必须写成 LF：Git for Windows 用 sh 执行 hook，
// CRLF 的 shebang 会变成 "#!/bin/sh\r" → exec format error（踩过）。
const PRE_COMMIT = [
  '#!/bin/sh',
  '# pre-commit：提交前跑隐私扫描（D3 闸门）。命中真实 QQ 号/本机路径/令牌就阻止提交。',
  '# 安装：npm run hooks:install    应急跳过：git commit --no-verify（确认误报再用）',
  'repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || exit 0',
  'cd "$repo_root" || exit 0',
  '[ -f scripts/privacy-scan.mjs ] || exit 0',
  'command -v node >/dev/null 2>&1 || { echo "pre-commit: 找不到 node，跳过隐私扫描" >&2; exit 0; }',
  'log="$repo_root/.git/privacy-scan.last.log"',
  'node scripts/privacy-scan.mjs >"$log" 2>&1',
  'status=$?',
  'if [ $status -ne 0 ]; then',
  '  echo "pre-commit: 隐私扫描未通过，已阻止提交。命中的脱敏片段：" >&2',
  '  tail -30 "$log" >&2',
  '  echo "pre-commit: 确认是误报可用 git commit --no-verify 跳过。" >&2',
  '  exit 1',
  'fi',
  'exit 0',
  '',
].join('\n');

if (!fs.existsSync(HOOKS_DIR)) {
  console.error(`[hooks] 找不到 ${HOOKS_DIR}：这不是 git 仓库的根目录？`);
  process.exit(1);
}

const target = path.join(HOOKS_DIR, 'pre-commit');
const previous = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
fs.writeFileSync(target, PRE_COMMIT, { mode: 0o755 });
try { fs.chmodSync(target, 0o755); } catch {}
console.log(`[hooks] 已安装 ${path.relative(ROOT, target)}${previous && previous !== PRE_COMMIT ? '（覆盖了旧版本）' : ''}`);
