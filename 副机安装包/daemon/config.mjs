/**
 * 副机接单 Daemon 配置加载模块。
 * 核心职责：
 * 1. 读取工作目录下的 .env 文件（零第三方依赖手动解析，兼容已由 dotenv 预加载的环境变量）。
 * 2. 统一导出服务监听地址、鉴权 Token、比特浏览器 API、窗口保活 TTL、飞书 Webhook、步数上限、保留天数及工作目录路径。
 * 3. 自动创建运行所需的 data / inbox / screenshots / logs 目录。
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT_DIR = resolve(__dirname, "..");

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) return {};
  const result = {};
  const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) result[key] = val;
  }
  return result;
}

export function loadDaemonConfig(overrides = {}) {
  const rootDir = resolve(overrides.rootDir || process.env.DAEMON_ROOT_DIR || DEFAULT_ROOT_DIR);
  const envFromFile = parseEnvFile(join(rootDir, ".env"));

  // 将 .env 中未在进程环境设置的键注入 process.env，方便 @midscene/computer 自动读取双模型变量
  for (const [k, v] of Object.entries(envFromFile)) {
    if (process.env[k] === undefined) {
      process.env[k] = v;
    }
  }

  const pick = (key, fallback = "") => {
    if (overrides[key] !== undefined) return overrides[key];
    if (process.env[key] !== undefined && process.env[key] !== "") return process.env[key];
    if (envFromFile[key] !== undefined && envFromFile[key] !== "") return envFromFile[key];
    return fallback;
  };

  const dataDir = resolve(overrides.dataDir || join(rootDir, "data"));
  const inboxDir = resolve(overrides.inboxDir || join(rootDir, "inbox"));
  const screenshotsDir = resolve(overrides.screenshotsDir || join(dataDir, "screenshots"));
  const logsDir = resolve(overrides.logsDir || join(rootDir, "logs"));
  const reportsDir = resolve(overrides.reportsDir || join(rootDir, "midscene_run", "report"));

  for (const dir of [dataDir, inboxDir, screenshotsDir, logsDir]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }

  const portNum = Number(overrides.port ?? pick("DAEMON_PORT", "3390"));
  const maxStepsNum = Number(overrides.maxSteps ?? pick("MIDSCENE_MAX_STEPS", "20"));
  const retentionNum = Number(overrides.retentionDays ?? pick("RETENTION_DAYS", "3"));
  const parseNonNegNum = (raw, fallback) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const windowIdleHoldSec = parseNonNegNum(
    overrides.windowIdleHoldSec ?? pick("WINDOW_IDLE_HOLD_SEC", "120"),
    120,
  );
  const windowErrorHoldSec = parseNonNegNum(
    overrides.windowErrorHoldSec ?? pick("WINDOW_ERROR_HOLD_SEC", "300"),
    300,
  );
  const windowAuthHoldSec = parseNonNegNum(
    overrides.windowAuthHoldSec ?? pick("WINDOW_AUTH_HOLD_SEC", "600"),
    600,
  );

  return {
    rootDir,
    host: String(overrides.host ?? pick("DAEMON_HOST", "0.0.0.0")).trim(),
    port: Number.isFinite(portNum) && portNum >= 0 ? portNum : 3390,
    authToken: String(overrides.authToken ?? pick("DAEMON_AUTH_TOKEN", "lan-midscene-token-2026")).trim(),
    bitApiUrl: String(overrides.bitApiUrl ?? pick("BITBROWSER_API_URL", "http://127.0.0.1:54345")).replace(/\/+$/, ""),
    feishuWebhookUrl: String(overrides.feishuWebhookUrl ?? pick("FEISHU_WEBHOOK_URL", "")).trim(),
    maxSteps: Number.isFinite(maxStepsNum) && maxStepsNum > 0 ? Math.floor(maxStepsNum) : 20,
    retentionDays: Number.isFinite(retentionNum) && retentionNum > 0 ? retentionNum : 3,
    windowIdleHoldSec,
    windowErrorHoldSec,
    windowAuthHoldSec,
    dataDir,
    inboxDir,
    screenshotsDir,
    logsDir,
    reportsDir,
    jobsFile: join(dataDir, "jobs.json"),
    accountsFile: join(dataDir, "accounts.json"),
  };
}

