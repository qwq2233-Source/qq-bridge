#!/usr/bin/env node
// 预设提示词（persona.prefix）体积报告 + C-lite 应用/回滚。
//
// 为什么要这个脚本：
//   - 每轮对话都会带上 persona.prefix，prefix 越大固定开销越大（B1「C-lite 提示瘦身」）；
//   - 提示词是 YAML 块标量，手改容易破坏格式/丢安全不变量，所以统一走
//     src/preset-prompt.js 的 renderPresetPromptYaml（写回后重新解析逐字校验）；
//   - 改完还要同步到 DSH 实际读取的安装副本（plugins/qq-agent-presets 的 patch
//     或 .agent-presets/qq-chat-v2/agent.cordis.yml），否则重启也不生效。
//
// 用法：
//   node scripts/preset-prompt-lite.mjs --report
//   node scripts/preset-prompt-lite.mjs --report --candidate docs/guides/prompt-c-lite-v2.txt
//   node scripts/preset-prompt-lite.mjs --apply docs/guides/prompt-c-lite-v2.txt [--dry-run] [--no-sync]
//   node scripts/preset-prompt-lite.mjs --sync-only
//   node scripts/preset-prompt-lite.mjs --restore [--dry-run]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractPresetPrefix, renderPresetPromptYaml, presetPromptBlockers } from '../src/preset-prompt.js';
import { resolveInstalledPreset, synchronizePreset } from '../src/preset-sync.js';
import { renderPatch } from './build-agent-preset-patches.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRESET = 'qq-chat-v2';
const SOURCE = path.join(ROOT, 'dsh', 'agent-presets', PRESET, 'agent.cordis.yml');
const CHARS_PER_TOKEN = 1.7;

function parseArgs(argv) {
  const out = { report: false, apply: null, restore: false, dryRun: false, sync: true, syncOnly: false, candidate: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--report') out.report = true;
    else if (a === '--apply') out.apply = argv[++i];
    else if (a === '--candidate') out.candidate = argv[++i];
    else if (a === '--restore') out.restore = true;
    else if (a === '--sync-only') out.syncOnly = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-sync') out.sync = false;
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error('未知参数：' + a);
  }
  return out;
}

function stateDir() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    if (cfg?.paths?.stateDir) return cfg.paths.stateDir;
  } catch {}
  return path.join(ROOT, 'state');
}

function knownPresetName(name) {
  return name === 'qq-chat-v2' || name === 'qq-chat';
}

function dshHome() {
  // 桥接守护进程给 DSH 设的 HOME 是 ~/.dsh-qq（supervisor CFG.dshHome），先查环境与配置。
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
    if (cfg?.dsh?.home) return cfg.dsh.home;
  } catch {}
  // 桥接守护进程实际用的 HOME 是 ~/.dsh-qq；本机这个目录存在就优先它。
  const qqHome = path.join(os.homedir(), '.dsh-qq');
  if (fs.existsSync(path.join(qqHome, 'plugins')) || fs.existsSync(path.join(qqHome, '.agent-presets'))) return qqHome;
  if (process.env.DSH_HOME && !process.env.DSH_HOME.endsWith('\\.dsh')) return process.env.DSH_HOME;
  return fs.existsSync(path.join(os.homedir(), '.dsh')) ? path.join(os.homedir(), '.dsh') : qqHome;
}

function sectionsOf(prefix) {
  const lines = prefix.split('\n');
  const out = [];
  let cur = null;
  for (const line of lines) {
    const t = line.trim();
    if (/^【.+】$/.test(t)) {
      cur = { title: t.replace(/^【|】$/g, ''), chars: 0, lines: 0 };
      out.push(cur);
    }
    if (cur) { cur.chars += line.length + 1; cur.lines += 1; }
  }
  return out.sort((a, b) => b.chars - a.chars);
}

function describe(prefix) {
  const chars = prefix.length;
  const secs = sectionsOf(prefix);
  return {
    chars,
    tokens: Math.round(chars / CHARS_PER_TOKEN),
    lines: prefix.split('\n').length,
    sections: secs.length,
    top: secs.slice(0, 8).map((s) => ({ title: s.title, chars: s.chars, tokens: Math.round(s.chars / CHARS_PER_TOKEN) })),
  };
}

function readSource() {
  if (!fs.existsSync(SOURCE)) throw new Error('找不到预设源文件 ' + path.relative(ROOT, SOURCE));
  const text = fs.readFileSync(SOURCE, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
  return { text, prefix };
}

function backupDir() {
  const dir = path.join(stateDir(), 'preset-backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function backupSource(text) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupDir(), PRESET + '.agent.cordis.yml.' + stamp);
  fs.writeFileSync(dest, text);
  return dest;
}

function latestBackup() {
  const dir = backupDir();
  const files = fs.readdirSync(dir).filter((f) => f.startsWith(PRESET + '.')).sort();
  return files.length ? path.join(dir, files[files.length - 1]) : null;
}

function syncInstalled() {
  try {
    const target = resolveInstalledPreset(PRESET, { home: dshHome(), knownPresetName });
    if (!fs.existsSync(target)) return { synced: false, reason: '安装副本不存在（DSH 未 setup？）' };
    const r = synchronizePreset(PRESET, target, {
      knownPresetName,
      sourceFor: () => SOURCE,
      renderPatch,
      writeText: (file, content) => fs.writeFileSync(file, content),
    });
    return { synced: true, changed: r.changed, target: path.basename(path.dirname(target)) + '/' + path.basename(target) };
  } catch (error) {
    return { synced: false, reason: error.message };
  }
}

function pct(before, after) {
  if (!before) return '0%';
  return ((after - before) / before * 100).toFixed(1) + '%';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('node scripts/preset-prompt-lite.mjs --report [--candidate FILE] | --apply FILE [--dry-run] [--no-sync] | --sync-only | --restore [--dry-run]');
    return 0;
  }
  const { text, prefix } = readSource();
  const before = describe(prefix);

  if (args.syncOnly) {
    const sync = syncInstalled();
    console.log('[prompt] 只同步安装副本：' + JSON.stringify(sync) + '（DSH_HOME=' + dshHome() + '）');
    return sync.synced ? 0 : 2;
  }

  if (args.restore) {
    const file = latestBackup();
    if (!file) { console.error('[prompt] 没有备份可还原'); return 2; }
    const backupText = fs.readFileSync(file, 'utf8');
    const backupPrefix = extractPresetPrefix(backupText);
    if (backupPrefix === null) { console.error('[prompt] 备份文件解析失败：' + file); return 2; }
    console.log('[prompt] 从备份还原：' + path.basename(file) + '（' + backupPrefix.length + ' 字符）');
    if (!args.dryRun) {
      fs.writeFileSync(SOURCE, backupText);
      const sync = args.sync ? syncInstalled() : { synced: false, reason: '--no-sync' };
      console.log('[prompt] 已还原到源文件；安装副本：' + JSON.stringify(sync));
    }
    return 0;
  }

  if (args.apply) {
    const file = path.resolve(ROOT, args.apply);
    if (!fs.existsSync(file)) { console.error('[prompt] 候选文件不存在：' + file); return 2; }
    const candidate = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '') + '\n';
    const blockers = presetPromptBlockers(candidate, 'v2');
    if (blockers.length) { console.error('[prompt] 候选不满足安全不变量：\n  - ' + blockers.join('\n  - ')); return 2; }
    const after = describe(candidate);
    const nextText = renderPresetPromptYaml(text, candidate, 'v2');
    console.log('[prompt] 应用候选：' + path.basename(file));
    console.log('[prompt] 体积：' + before.chars + ' → ' + after.chars + ' 字符（' + pct(before.chars, after.chars) + '），约 ' + before.tokens + ' → ' + after.tokens + ' tokens/轮');
    if (args.dryRun) { console.log('[prompt] --dry-run：未写入任何文件（YAML 渲染与不变量校验已通过）'); return 0; }
    const backup = backupSource(text);
    fs.writeFileSync(SOURCE, nextText);
    const check = extractPresetPrefix(fs.readFileSync(SOURCE, 'utf8'));
    if (check !== candidate.replace(/\n+$/, '')) { console.error('[prompt] 写入校验失败，回滚'); fs.writeFileSync(SOURCE, text); return 3; }
    console.log('[prompt] 源文件已更新（备份 ' + path.basename(backup) + '）');
    const sync = args.sync ? syncInstalled() : { synced: false, reason: '--no-sync' };
    console.log('[prompt] 安装副本：' + JSON.stringify(sync));
    console.log('[prompt] 生效方式：重启 DSH（persona 在会话创建时装配）；不满意可 --restore 回滚。');
    return 0;
  }

  // 默认/--report
  const report = { preset: PRESET, source: path.relative(ROOT, SOURCE), now: before };
  if (args.candidate) {
    const file = path.resolve(ROOT, args.candidate);
    const candidate = fs.readFileSync(file, 'utf8');
    const after = describe(candidate);
    report.candidate = { file: path.relative(ROOT, file), ...after, delta: pct(before.chars, after.chars) };
  }
  if (args.json) { console.log(JSON.stringify(report, null, 2)); return 0; }
  console.log('[prompt] 预设 ' + PRESET + ' persona.prefix：' + before.chars + ' 字符 / 约 ' + before.tokens + ' tokens（' + before.lines + ' 行，' + before.sections + ' 个【】区块）');
  console.log('[prompt] 最大的区块：');
  for (const s of before.top) console.log('  - ' + s.chars.toString().padStart(5) + ' 字符  ' + s.title);
  if (report.candidate) {
    const c = report.candidate;
    console.log('[prompt] 候选 ' + c.file + '：' + c.chars + ' 字符 / 约 ' + c.tokens + ' tokens（相对现状 ' + c.delta + '）');
    console.log('[prompt] 候选最大的区块：');
    for (const s of c.top) console.log('  - ' + s.chars.toString().padStart(5) + ' 字符  ' + s.title);
  }
  return 0;
}

process.exitCode = main();
