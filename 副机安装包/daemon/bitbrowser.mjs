/**
 * 比特浏览器（BitBrowser）本地 HTTP API 纯容器控制模块。
 * 核心职责：
 * 1. 仅通过本地 API（默认 http://127.0.0.1:54345）打开/关闭指定指纹窗口，绝不连接返回的 ws / CDP / Playwright。
 * 2. 提供 getAliveBitWindows 探测存活窗口（/browser/pids/alive），优先复用存活窗口、避免无谓关窗/重开消耗每日 50 次开窗配额。
 * 3. 提供 BitWindowManager 单窗口租约管理器：同号复用、异号先关再开、报错/NEED_AUTH 定时保活等本机 Agent 救场、按日统计开窗次数。
 * 4. 提供健康探测接口，便于 /health 实时检查比特客户端是否在线。
 */

import { focusWindowByPid, maximizeActiveWindow, sleep } from "./win-desktop.mjs";

async function postJson(url, body, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    return { ok: resp.ok, status: resp.status, data };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkBitBrowserHealth(apiUrl) {
  try {
    const res = await postJson(`${apiUrl}/browser/list`, { page: 0, pageSize: 1 }, 4000);
    return {
      online: Boolean(res.ok && res.data && res.data.success !== false),
      status: res.status,
      apiUrl,
    };
  } catch (err) {
    return {
      online: false,
      error: err?.message || String(err),
      apiUrl,
    };
  }
}

export async function closeBitWindow(apiUrl, browserId) {
  if (!browserId) return { ok: true, skipped: true };
  try {
    const res = await postJson(`${apiUrl}/browser/close`, { id: browserId }, 10000);
    return { ok: res.ok && res.data?.success !== false, data: res.data };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function getLocalDateKey(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export async function getAliveBitWindows(apiUrl, browserIds) {
  const ids = Array.isArray(browserIds)
    ? browserIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  if (ids.length === 0) return { supported: true, aliveMap: {} };

  try {
    const res = await postJson(`${apiUrl}/browser/pids/alive`, { ids }, 5000);
    if (!res.ok || !res.data || res.data.success === false) {
      return { supported: false, aliveMap: {} };
    }
    const raw = res.data.data;
    const aliveMap = {};
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" || typeof item === "number") {
          const id = String(item).trim();
          if (id) aliveMap[id] = true;
        } else if (item && typeof item === "object") {
          const id = String(item.id || item.browserId || "").trim();
          const pid = Number(item.pid);
          if (id && (Number.isFinite(pid) ? pid > 0 : true)) {
            aliveMap[id] = Number.isFinite(pid) && pid > 0 ? pid : true;
          }
        }
      }
      return { supported: true, aliveMap };
    }
    if (raw && typeof raw === "object") {
      for (const [key, val] of Object.entries(raw)) {
        const id = String(key || "").trim();
        if (!id || !val) continue;
        const pid = Number(val);
        aliveMap[id] = Number.isFinite(pid) && pid > 0 ? pid : true;
      }
      return { supported: true, aliveMap };
    }
    return { supported: false, aliveMap: {} };
  } catch {
    return { supported: false, aliveMap: {} };
  }
}

export async function openBitWindow(
  apiUrl,
  browserId,
  { maximize = true, forceRestart = false } = {},
) {
  if (!browserId) throw new Error("缺少比特浏览器窗口 ID（browserId）");

  if (!forceRestart) {
    const alive = await getAliveBitWindows(apiUrl, [browserId]);
    const aliveVal = alive.supported ? alive.aliveMap[browserId] : null;
    if (aliveVal) {
      const pid = typeof aliveVal === "number" ? aliveVal : null;
      await focusWindowByPid(pid, { maximize });
      await sleep(300);
      return { ok: true, browserId, reused: true, pid };
    }
  } else {
    await closeBitWindow(apiUrl, browserId);
    await sleep(800);
  }

  // 调用 /browser/open 拉起窗口（显式忽略返回的 ws / http 调试地址，不连 CDP）
  const res = await postJson(`${apiUrl}/browser/open`, { id: browserId }, 25000);
  if (!res.ok || res.data?.success === false) {
    const msg = res.data?.msg || res.data?.message || `HTTP ${res.status}`;
    throw new Error(`比特浏览器开窗失败（${browserId}）：${msg}`);
  }

  const pidRaw = Number(res.data?.data?.pid);
  const pid = Number.isFinite(pidRaw) && pidRaw > 0 ? pidRaw : null;

  // 等待窗口渲染并最大化置顶，确保画面干净无遮挡
  await sleep(2500);
  if (maximize) {
    try {
      await maximizeActiveWindow();
      await sleep(400);
    } catch {
      // 最大化失败不阻断后续流程
    }
  }

  return { ok: true, browserId, reused: false, pid };
}

export class BitWindowManager {
  constructor({
    apiUrl,
    openFn = openBitWindow,
    closeFn = closeBitWindow,
    aliveFn = getAliveBitWindows,
    focusFn = focusWindowByPid,
    switchDelayMs = 800,
  } = {}) {
    this.apiUrl = String(apiUrl || "").replace(/\/+$/, "");
    this.openFn = openFn;
    this.closeFn = closeFn;
    this.aliveFn = aliveFn;
    this.focusFn = focusFn;
    this.switchDelayMs = Number.isFinite(switchDelayMs) && switchDelayMs >= 0 ? switchDelayMs : 800;

    this.active = null;
    this.timer = null;
    this.dateKey = getLocalDateKey();
    this.dailyOpenCount = 0;
  }

  _rollDate() {
    const today = getLocalDateKey();
    if (today !== this.dateKey) {
      this.dateKey = today;
      this.dailyOpenCount = 0;
    }
  }

  clearHoldTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.active) {
      this.active.holdUntil = null;
    }
  }

  async ensureOpen({ browserId, accountId = "", maximize = true }) {
    if (!browserId) throw new Error("缺少比特浏览器窗口 ID（browserId）");
    this.clearHoldTimer();

    if (this.active && this.active.browserId !== browserId) {
      const oldId = this.active.browserId;
      this.active = null;
      await this.closeFn(this.apiUrl, oldId);
      if (this.switchDelayMs > 0) await sleep(this.switchDelayMs);
    }

    const now = new Date().toISOString();
    const alive = await this.aliveFn(this.apiUrl, [browserId]);
    if (alive?.supported && alive.aliveMap?.[browserId]) {
      const rawPid = alive.aliveMap[browserId];
      const pid = typeof rawPid === "number" ? rawPid : this.active?.pid || null;
      await this.focusFn(pid, { maximize });
      this.active = {
        browserId,
        accountId: accountId || this.active?.accountId || "",
        pid,
        openedAt: this.active?.browserId === browserId ? this.active.openedAt : now,
        lastUsedAt: now,
        reason: "running",
        holdUntil: null,
      };
      return { ok: true, browserId, reused: true, pid };
    }

    if (!alive?.supported && this.active && this.active.browserId === browserId) {
      await this.focusFn(this.active.pid, { maximize });
      this.active.lastUsedAt = now;
      this.active.reason = "running";
      this.active.holdUntil = null;
      if (accountId) this.active.accountId = accountId;
      return { ok: true, browserId, reused: true, pid: this.active.pid };
    }

    const res = await this.openFn(this.apiUrl, browserId, { maximize, forceRestart: false });
    if (!res?.reused) {
      this._rollDate();
      this.dailyOpenCount += 1;
    }
    const pid = res?.pid || null;
    this.active = {
      browserId,
      accountId,
      pid,
      openedAt: now,
      lastUsedAt: now,
      reason: "running",
      holdUntil: null,
    };
    return { ok: true, browserId, reused: Boolean(res?.reused), pid };
  }

  scheduleAutoClose(ttlSec, reason = "idle") {
    if (!this.active) return null;
    this.clearHoldTimer();
    const ttl = Number(ttlSec);
    if (!Number.isFinite(ttl) || ttl <= 0) {
      this.closeActive(reason).catch(() => {});
      return null;
    }
    const holdUntil = new Date(Date.now() + ttl * 1000).toISOString();
    this.active.reason = reason;
    this.active.holdUntil = holdUntil;
    this.timer = setTimeout(() => {
      this.closeActive(`auto-timeout:${reason}`).catch(() => {});
    }, ttl * 1000);
    if (typeof this.timer.unref === "function") this.timer.unref();
    return holdUntil;
  }

  touchHold(ttlSec, reason = "step-rescue") {
    if (!this.active) return null;
    this.active.lastUsedAt = new Date().toISOString();
    return this.scheduleAutoClose(ttlSec, reason);
  }

  async closeActive(reason = "manual") {
    this.clearHoldTimer();
    if (!this.active) return { ok: true, closedBrowserId: null, reason };
    const id = this.active.browserId;
    this.active = null;
    await this.closeFn(this.apiUrl, id);
    return { ok: true, closedBrowserId: id, reason };
  }

  async closeById(browserId, reason = "manual") {
    if (!browserId) return this.closeActive(reason);
    if (this.active && this.active.browserId === browserId) {
      return this.closeActive(reason);
    }
    await this.closeFn(this.apiUrl, browserId);
    return { ok: true, closedBrowserId: browserId, reason };
  }

  getState() {
    this._rollDate();
    return {
      active: this.active ? { ...this.active } : null,
      dailyOpenCount: this.dailyOpenCount,
      dateKey: this.dateKey,
    };
  }

  dispose() {
    this.clearHoldTimer();
  }
}

