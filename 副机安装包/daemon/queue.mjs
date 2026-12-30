/**
 * 副机单槽互斥队列与账号冻结状态持久化模块。
 * 核心职责：
 * 1. 强制单槽串行执行（concurrency = 1），避免多任务同时抢占桌面与比特浏览器窗口。
 * 2. 将任务状态（含窗口保活标记 windowKeptOpen/windowHoldUntil）原子落盘到 data/jobs.json；进程重启恢复时自动将遗留 RUNNING 任务标为 UNCERTAIN，严禁自动重试。
 * 3. 维护 data/accounts.json 中的 NEED_AUTH 冻结状态：某账号需扫码/滑块时新任务快速返回 NEED_AUTH，不阻塞其他账号。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

export class SerialJobQueue {
  constructor({ jobsFile, accountsFile, maxHistory = 200 }) {
    this.jobsFile = jobsFile;
    this.accountsFile = accountsFile;
    this.maxHistory = maxHistory;

    this.jobs = new Map();
    this.pending = [];
    this.runningJobId = null;
    this.processing = false;

    const loadedJobs = readJsonSafe(this.jobsFile, []);
    let recovered = 0;
    if (Array.isArray(loadedJobs)) {
      for (const job of loadedJobs) {
        if (!job || !job.id) continue;
        // 进程重启时遗留的 RUNNING / QUEUED 任务一律标记为 UNCERTAIN，绝不盲目重跑
        if (job.status === "RUNNING" || job.status === "QUEUED") {
          job.status = "UNCERTAIN";
          job.error = job.error || "副机服务重启，上次任务执行状态不确定，请人工核对后再决定是否重试";
          job.finishedAt = new Date().toISOString();
          recovered += 1;
        }
        this.jobs.set(job.id, job);
      }
    }
    if (recovered > 0) this.persistJobs();

    const loadedAccounts = readJsonSafe(this.accountsFile, {});
    this.accounts = loadedAccounts && typeof loadedAccounts === "object" ? loadedAccounts : {};
  }

  persistJobs() {
    const all = [...this.jobs.values()].sort((a, b) =>
      String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
    );
    const trimmed = all.slice(0, this.maxHistory);
    if (all.length > this.maxHistory) {
      const keepIds = new Set(trimmed.map((j) => j.id));
      for (const id of [...this.jobs.keys()]) {
        if (!keepIds.has(id) && id !== this.runningJobId) {
          this.jobs.delete(id);
        }
      }
    }
    writeJsonAtomic(this.jobsFile, trimmed);
  }

  persistAccounts() {
    writeJsonAtomic(this.accountsFile, this.accounts);
  }

  getAccountState(accountId) {
    if (!accountId) return null;
    return this.accounts[accountId] || null;
  }

  isNeedAuth(accountId) {
    const st = this.getAccountState(accountId);
    return Boolean(st && st.status === "NEED_AUTH");
  }

  markNeedAuth(accountId, { reason = "", screenshotPath = "", jobId = "" } = {}) {
    if (!accountId) return null;
    const entry = {
      accountId,
      status: "NEED_AUTH",
      reason: String(reason || "检测到登录失效或滑块验证码"),
      screenshotPath: String(screenshotPath || ""),
      jobId: String(jobId || ""),
      updatedAt: new Date().toISOString(),
    };
    this.accounts[accountId] = entry;
    this.persistAccounts();
    return entry;
  }

  unfreezeAccount(accountId) {
    if (!accountId) return { ok: false, error: "accountId 不能为空" };
    const prev = this.accounts[accountId] || null;
    this.accounts[accountId] = {
      accountId,
      status: "ACTIVE",
      reason: "",
      screenshotPath: "",
      previousStatus: prev?.status || "",
      updatedAt: new Date().toISOString(),
    };
    this.persistAccounts();
    return { ok: true, account: this.accounts[accountId] };
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  /**
   * 在点击最终「发布」按钮前的瞬间同步落盘 UNCERTAIN，防止断电/超时导致重复发布。
   */
  markJobUncertain(jobId, reason = "已进入发布提交临界点，状态待确认") {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    job.status = "UNCERTAIN";
    job.error = String(reason || "已进入发布提交临界点，状态待确认");
    job.updatedAt = new Date().toISOString();
    this.persistJobs();
    return job;
  }

  getSummary() {
    return {
      runningJobId: this.runningJobId,
      queuedCount: this.pending.length,
      totalStored: this.jobs.size,
      frozenAccounts: Object.values(this.accounts).filter((a) => a && a.status === "NEED_AUTH"),
    };
  }

  /**
   * 将任务加入单槽队列；handler 接收 (job, queue) 并返回 { status, result, screenshotPath, error }。
   */
  enqueue(jobMeta, handler) {
    const now = new Date().toISOString();
    const job = {
      id: jobMeta.id,
      type: jobMeta.type,
      platform: jobMeta.platform || "toutiao",
      accountId: jobMeta.accountId || "",
      browserId: jobMeta.browserId || "",
      status: "QUEUED",
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      payload: jobMeta.payload || {},
      result: null,
      screenshot: null,
      reusedWindow: false,
      windowKeptOpen: false,
      windowHoldUntil: null,
      error: null,
    };

    // 若账号已被冻结为 NEED_AUTH，直接短路返回，不阻塞队列
    if (job.accountId && this.isNeedAuth(job.accountId)) {
      const st = this.getAccountState(job.accountId);
      job.status = "NEED_AUTH";
      job.finishedAt = now;
      job.error = st?.reason || "该账号当前处于 NEED_AUTH 冻结状态，请扫码后调用解冻接口";
      job.screenshot = st?.screenshotPath ? st.screenshotPath.split(/[\\/]/).pop() : null;
      this.jobs.set(job.id, job);
      this.persistJobs();
      return job;
    }

    this.jobs.set(job.id, job);
    this.persistJobs();
    this.pending.push({ job, handler });
    this._drain();
    return job;
  }

  async _drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.pending.length > 0) {
        const { job, handler } = this.pending.shift();
        this.runningJobId = job.id;
        job.status = "RUNNING";
        job.startedAt = new Date().toISOString();
        this.persistJobs();

        try {
          const outcome = await handler(job, this);
          job.status = outcome?.status || "DONE";
          job.result = outcome?.result ?? null;
          job.screenshot = outcome?.screenshot || null;
          job.reusedWindow = Boolean(outcome?.reusedWindow);
          job.windowKeptOpen = Boolean(outcome?.windowKeptOpen);
          job.windowHoldUntil = outcome?.windowHoldUntil || null;
          job.error = outcome?.error || null;
        } catch (err) {
          if (err && err.code === "NEED_AUTH") {
            job.status = "NEED_AUTH";
            job.error = err.message || "检测到需要登录或验证码";
            job.screenshot = err.screenshot || null;
            job.windowKeptOpen = Boolean(err.windowKeptOpen);
            job.windowHoldUntil = err.windowHoldUntil || null;
            if (job.accountId) {
              this.markNeedAuth(job.accountId, {
                reason: job.error,
                screenshotPath: err.screenshotPath || "",
                jobId: job.id,
              });
            }
          } else if (err && err.code === "UNCERTAIN") {
            job.status = "UNCERTAIN";
            job.error = err.message || "执行状态不确定";
            job.screenshot = err.screenshot || null;
            job.windowKeptOpen = Boolean(err.windowKeptOpen);
            job.windowHoldUntil = err.windowHoldUntil || null;
          } else {
            job.status = "FAILED";
            job.error = err?.message || String(err);
            job.screenshot = err?.screenshot || null;
            job.windowKeptOpen = Boolean(err?.windowKeptOpen);
            job.windowHoldUntil = err?.windowHoldUntil || null;
          }
        } finally {
          job.finishedAt = new Date().toISOString();
          this.runningJobId = null;
          this.persistJobs();
        }
      }
    } finally {
      this.processing = false;
    }
  }
}

