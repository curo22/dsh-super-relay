/**
 * dsh-super-relay — 路径解析（零依赖）
 *
 * 这个文件存在的唯一理由：中文用户名机器上，Electron host 会把 Windows 的
 * UTF-16 路径按 GBK 解码一次，得到 `C:\Users\缃楅洦` 这种不存在的假目录。
 * 任何直接信任 `process.env.USERPROFILE` 的代码都会把日志/凭据读到空气里。
 *
 * 所以这里的策略是「多候选 + 磁盘存在性优先」：
 *   DSH_HOME 环境变量 → 从本模块真实路径上溯找 .dsh → os.userInfo().homedir
 *   → os.homedir() → USERPROFILE/HOME → '.dsh'
 * 逐个 existsSync，取第一个真的存在的。
 *
 * @module dsh-super-relay/paths
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 从本模块自己的 URL 往上找名为 `.dsh` 的祖先目录。装进 <profile>/vendor/ 时最可靠。 */
function findDshAncestor() {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 12; depth += 1) {
      if (basename(dir) === '.dsh') return dir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* 拿不到就交给后面的候选 */
  }
  return '';
}

/**
 * DSH 家目录（`~/.dsh`）。
 *
 * 不缓存：安装脚本与宿主可能在不同 cwd 下调用，缓存反而制造不一致。
 */
export function dshHome() {
  const configured = process.env.DSH_HOME;
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured);

  const candidates = [];
  const ancestor = findDshAncestor();
  if (ancestor) candidates.push(ancestor);

  // userInfo() 在 Windows 上走 GetUserProfileDirectoryW，不读环境变量，绕开码页问题。
  try {
    candidates.push(join(userInfo().homedir, '.dsh'));
  } catch {
    /* 跳过 */
  }
  try {
    candidates.push(join(homedir(), '.dsh'));
  } catch {
    /* 跳过 */
  }
  if (process.env.USERPROFILE) candidates.push(join(process.env.USERPROFILE, '.dsh'));
  if (process.env.HOME) candidates.push(join(process.env.HOME, '.dsh'));
  candidates.push('.dsh');

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      /* 权限之类的问题，试下一个 */
    }
  }
  return candidates[0] ?? '.dsh';
}

/** 日志路径：配置优先，否则 `<dshHome>/logs/dsh-super-relay.jsonl`。 */
export function resolveLogPath(configured) {
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured);
  return join(dshHome(), 'logs', 'dsh-super-relay.jsonl');
}

/* ------------------------------------------------------- WorkBuddy 凭据位置
 *
 * 复用 connect 的探测顺序（host-heartbeat chunk:3021-3055），但这里只做
 * 存在性检查，用于给新手一句「你还没登录 WorkBuddy」的明确提示，不读取 token。
 */

const DESKTOP_AUTH_RELATIVE = [
  'CodeBuddyExtension',
  'Data',
  'Public',
  'auth',
  'workbuddy-desktop.info',
];

/** Windows 盘符路径 → WSL 的 /mnt/<drive> 形式。 */
function pathForWsl(value) {
  const path = typeof value === 'string' ? value.trim() : '';
  if (!path) return undefined;
  if (path.startsWith('/')) return path;
  const drive = /^([a-z]):[\\/](.*)$/iu.exec(path);
  if (drive === null) return undefined;
  return join('/mnt', drive[1].toLowerCase(), ...drive[2].split(/[\\/]+/u));
}

function isWsl() {
  if (process.platform !== 'linux') return false;
  try {
    return /microsoft/i.test(readFileSync('/proc/sys/kernel/osrelease', 'utf8'));
  } catch {
    return false;
  }
}

function dedupe(list) {
  return [...new Set(list)];
}

/**
 * WorkBuddy 桌面版登录态文件的所有候选路径（按探测顺序）。
 *
 * @param {'workbuddy-desktop.info'|'workbuddy-desktop-ai.info'} [filename]
 * @returns {string[]}
 */
export function workbuddyAuthCandidates(filename = 'workbuddy-desktop.info') {
  const home = (() => {
    try {
      return userInfo().homedir;
    } catch {
      return homedir();
    }
  })();

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return dedupe([
      join(local, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
      join(roaming, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
    ]);
  }
  if (process.platform === 'darwin') {
    return [
      join(
        home,
        'Library',
        'Application Support',
        ...DESKTOP_AUTH_RELATIVE.slice(0, -1),
        filename,
      ),
    ];
  }
  if (process.platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME?.startsWith('/')
      ? process.env.XDG_CONFIG_HOME
      : join(home, '.config');
    const dataHome = process.env.XDG_DATA_HOME?.startsWith('/')
      ? process.env.XDG_DATA_HOME
      : join(home, '.local', 'share');
    const native = dedupe([
      join(configHome, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
      join(dataHome, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
    ]);
    if (!isWsl()) return native;
    const profile = pathForWsl(process.env.USERPROFILE) ?? join('/mnt/c/Users', basename(home));
    const local = pathForWsl(process.env.LOCALAPPDATA) ?? join(profile, 'AppData', 'Local');
    const roaming = pathForWsl(process.env.APPDATA) ?? join(profile, 'AppData', 'Roaming');
    return dedupe([
      join(local, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
      join(roaming, ...DESKTOP_AUTH_RELATIVE.slice(0, -1), filename),
      ...native,
    ]);
  }
  return [];
}

/**
 * 找到第一个真的存在的 WorkBuddy 登录态文件。
 *
 * 环境变量覆盖优先（`WORKBUDDY_AUTH_FILE` / `WORKBUDDY_AI_AUTH_FILE`），
 * 与 connect 的语义保持一致 —— 用户手动指过路径就以他为准。
 *
 * @returns {{ found: boolean, path: string, candidates: string[] }}
 */
export function findWorkbuddyAuth(region = 'cn') {
  const filename = region === 'global' ? 'workbuddy-desktop-ai.info' : 'workbuddy-desktop.info';
  const envName = region === 'global' ? 'WORKBUDDY_AI_AUTH_FILE' : 'WORKBUDDY_AUTH_FILE';
  const override = process.env[envName];
  const candidates = workbuddyAuthCandidates(filename);
  if (typeof override === 'string' && override.trim() !== '') {
    const explicit = resolve(override.trim());
    return { found: existsSync(explicit), path: explicit, candidates: [explicit, ...candidates] };
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return { found: true, path: candidate, candidates };
    } catch {
      /* 试下一个 */
    }
  }
  return { found: false, path: candidates[0] ?? '', candidates };
}
