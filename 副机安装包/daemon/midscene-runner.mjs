/**
 * 副机 Midscene（@midscene/computer）0 元双模型执行引擎（支持头条号微头条 / 图文长文 / 视频三种体裁）。
 * 核心职责：
 * 1. 通过 BitWindowManager 管理比特浏览器纯容器开关（不连 CDP）、同号复用、报错/NEED_AUTH 保活等救场 + 地址栏纯 OS 级跳转 + 剪贴板 Ctrl+V 输入（防中文乱码）。
 * 2. 首帧登录/滑块/右上角昵称强校验：命中登录或滑块立即抛 NEED_AUTH 并留档截图，绝不瞎点二维码。
 * 3. 提供 runToutiaoMetrics（只读抓数）、runToutiaoContent（draft|publish × weitoutiao|article|video，发布前强制落盘 UNCERTAIN 防重发）及 runSingleStep（单步救场）。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { closeBitWindow, openBitWindow } from "./bitbrowser.mjs";
import {
  NeedAuthError,
  StepCircuitBreaker,
  assertSafeInstruction,
  notifyFeishuWebhook,
} from "./guardrails.mjs";
import {
  capturePrimaryScreen,
  getPrimaryScreenBounds,
  pasteText,
  sendKeys,
  sleep,
} from "./win-desktop.mjs";

const TOUTIAO_URLS = {
  home: "https://mp.toutiao.com/profile_v4/index",
  worksAnalysis: "https://mp.toutiao.com/profile_v4/analysis/works",
  publishWeitoutiao: "https://mp.toutiao.com/profile_v4/weitoutiao/publish",
  publishArticle: "https://mp.toutiao.com/profile_v4/graphic/publish",
  publishVideo: "https://mp.toutiao.com/profile_v4/xigua/upload-video",
};

async function createComputerAgent(cacheId) {
  const { agentForComputer } = await import("@midscene/computer");
  try {
    return await agentForComputer({
      cache: { id: cacheId, strategy: "read-write" },
    });
  } catch {
    return await agentForComputer();
  }
}

async function saveScreenshot(config, prefix) {
  const fileName = `${prefix}-${Date.now()}.jpg`;
  const fullPath = join(config.screenshotsDir, fileName);
  await capturePrimaryScreen(fullPath);
  return { fileName, fullPath };
}

async function navigateViaAddressBar(url) {
  await sendKeys("^l");
  await sleep(250);
  await pasteText(url, { pressEnter: true });
  await sleep(4000);
}

async function safeTap(agent, breaker, instruction, { allowPublish = false, opts = {} } = {}) {
  assertSafeInstruction(instruction, { allowPublish });
  breaker.recordStep(instruction);
  const res = await agent.aiTap(instruction, opts);
  await sleep(600);
  return res;
}

async function verifyToutiaoSession(agent, breaker, config, { jobId, accountId, expectedNickname }) {
  breaker.recordStep("首帧校验登录态与账号昵称");
  const check = await agent.aiQuery(
    '请查看当前屏幕画面，返回 JSON 对象：{"needsAuth": boolean（是否出现登录页、扫码登录、手机号登录或滑块/图形验证码）, "authReason": string（若 needsAuth 为 true 简述原因，否则为空字符串）, "loggedInNickname": string（页面可见的头条号当前登录昵称，看不到返回空字符串）, "pageHint": string（当前页面简要描述）}',
  );

  const info = check && typeof check === "object" ? check : {};
  if (info.needsAuth === true) {
    const shot = await saveScreenshot(config, `need-auth-${jobId}`);
    await notifyFeishuWebhook(
      config.feishuWebhookUrl,
      `⚠️ 头条号需要人工扫码/过滑块（账号：${accountId || "未命名"}）`,
      [
        `原因：${info.authReason || "检测到登录失效或验证码"}`,
        `任务：${jobId}`,
        "请用 RustDesk 连进副机原固定 IP 比特窗口扫码，完成后调用解冻接口恢复。",
      ],
    );
    throw new NeedAuthError(info.authReason || "检测到登录页或验证码", {
      screenshot: shot.fileName,
      screenshotPath: shot.fullPath,
    });
  }

  if (expectedNickname && info.loggedInNickname) {
    const got = String(info.loggedInNickname).trim();
    const exp = String(expectedNickname).trim();
    if (got && !got.includes(exp) && !exp.includes(got)) {
      throw new Error(`账号昵称校验不匹配，疑似串号：期望「${exp}」，当前识别到「${got}」`);
    }
  }
  return info;
}

function resolveRunnerCtx(ctx) {
  if (!ctx) return { queue: null, windowManager: null };
  if (typeof ctx.markJobUncertain === "function" && !ctx.queue && !ctx.windowManager) {
    return { queue: ctx, windowManager: null };
  }
  return { queue: ctx.queue || null, windowManager: ctx.windowManager || null };
}

/**
 * 头条号只读数据抓取（metrics）。
 */
export async function runToutiaoMetrics(job, config, ctx = null) {
  const { windowManager } = resolveRunnerCtx(ctx);
  const { browserId, accountId, payload } = job;
  const expectedNickname = payload?.expectedNickname || "";
  const bounds = await getPrimaryScreenBounds();
  const breaker = new StepCircuitBreaker({ maxSteps: config.maxSteps, bounds });

  let opened = false;
  let reusedWindow = false;
  try {
    if (browserId) {
      const openRes = windowManager
        ? await windowManager.ensureOpen({ browserId, accountId, maximize: true })
        : await openBitWindow(config.bitApiUrl, browserId, { maximize: true });
      reusedWindow = Boolean(openRes?.reused);
      opened = true;
    }

    const agent = await createComputerAgent(`toutiao-metrics-${accountId || "default"}`);
    await navigateViaAddressBar(TOUTIAO_URLS.home);
    const session = await verifyToutiaoSession(agent, breaker, config, {
      jobId: job.id,
      accountId,
      expectedNickname,
    });

    await navigateViaAddressBar(TOUTIAO_URLS.worksAnalysis);
    breaker.recordStep("读取头条号作品数据");
    const metrics = await agent.aiQuery(
      '提取当前头条号后台可见的账号概览和近期作品数据，返回 JSON 对象：{"accountName": string, "summary": {"totalViews": number, "yesterdayViews": number, "fans": number}, "works": [{"workId": string, "title": string, "publishTime": string, "views": number, "likes": number, "comments": number, "shares": number, "completionRate": number}]}；找不到的数字填 0，数组没有就返回 []。',
    );

    const shot = await saveScreenshot(config, `metrics-${job.id}`);
    let windowKeptOpen = false;
    let windowHoldUntil = null;
    if (opened && browserId) {
      if (payload?.closeAfter === true) {
        if (windowManager) {
          await windowManager.closeActive("job-close-after");
        } else {
          await closeBitWindow(config.bitApiUrl, browserId);
        }
      } else if (windowManager) {
        windowHoldUntil = windowManager.scheduleAutoClose(config.windowIdleHoldSec, "idle-reuse");
        windowKeptOpen = Boolean(windowHoldUntil);
      }
    }

    return {
      status: "DONE",
      screenshot: shot.fileName,
      reusedWindow,
      windowKeptOpen,
      windowHoldUntil,
      result: {
        session,
        reusedWindow,
        windowKeptOpen,
        windowHoldUntil,
        metrics: metrics && typeof metrics === "object" ? metrics : { raw: metrics },
      },
    };
  } catch (err) {
    if (err?.code === "NEED_AUTH") {
      if (opened && browserId && windowManager) {
        const holdUntil = windowManager.scheduleAutoClose(config.windowAuthHoldSec, "need-auth-hold");
        err.windowKeptOpen = Boolean(holdUntil);
        err.windowHoldUntil = holdUntil;
      }
      throw err;
    }
    const shot = await saveScreenshot(config, `metrics-err-${job.id}`).catch(() => null);
    if (shot) err.screenshot = shot.fileName;
    if (opened && browserId) {
      if (payload?.keepWindowOnError !== false && windowManager) {
        const holdUntil = windowManager.scheduleAutoClose(config.windowErrorHoldSec, "error-rescue-hold");
        err.windowKeptOpen = Boolean(holdUntil);
        err.windowHoldUntil = holdUntil;
      } else if (windowManager) {
        await windowManager.closeActive("error-close");
        err.windowKeptOpen = false;
        err.windowHoldUntil = null;
      } else {
        await closeBitWindow(config.bitApiUrl, browserId);
      }
    }
    throw err;
  }
}

/**
 * 泛化的头条号内容发布 / 存草稿引擎（支持 weitoutiao | article | video）。
 * - mode="draft"：严禁点击发布，仅点击存草稿，返回 DRAFT_SAVED。
 * - mode="publish"：点击最终发布按钮前强制调用 queue.markJobUncertain() 落盘，防断电/超时重发，完成后返回 PUBLISHED。
 */
export async function runToutiaoContent(job, config, ctx = null) {
  const { queue, windowManager } = resolveRunnerCtx(ctx);
  const { browserId, accountId, payload } = job;
  const mode = payload?.mode === "publish" ? "publish" : "draft";
  const allowPublish = mode === "publish";
  const rawType = String(payload?.contentType || "article").toLowerCase();
  const contentType = rawType === "video" ? "video" : rawType === "weitoutiao" ? "weitoutiao" : "article";
  const title = String(payload?.title || "").trim();
  const body = String(payload?.body || "").trim();
  const expectedNickname = payload?.expectedNickname || "";
  const aiDeclared = Boolean(payload?.aiDeclared);

  const mediaFiles = Array.isArray(payload?.mediaFiles)
    ? payload.mediaFiles.map((f) => String(f || "").trim()).filter(Boolean)
    : [];
  if (payload?.mediaFile && !mediaFiles.includes(String(payload.mediaFile).trim())) {
    mediaFiles.unshift(String(payload.mediaFile).trim());
  }

  if (contentType === "weitoutiao" && !body) {
    throw new Error("微头条任务缺少 body 正文内容");
  }
  if (contentType !== "weitoutiao" && !title) {
    throw new Error("图文/视频任务缺少 title");
  }

  const localMediaPaths = mediaFiles.map((f) => join(config.inboxDir, f));
  for (const p of localMediaPaths) {
    if (!existsSync(p)) {
      throw new Error(`找不到已上传素材文件：${p}`);
    }
  }
  if (contentType === "video" && localMediaPaths.length === 0) {
    throw new Error("视频任务缺少已上传的本地视频文件");
  }

  const bounds = await getPrimaryScreenBounds();
  const breaker = new StepCircuitBreaker({ maxSteps: Math.max(config.maxSteps, 28), bounds });

  let opened = false;
  let reusedWindow = false;
  let crossedPublishPoint = false;
  try {
    if (browserId) {
      const openRes = windowManager
        ? await windowManager.ensureOpen({ browserId, accountId, maximize: true })
        : await openBitWindow(config.bitApiUrl, browserId, { maximize: true });
      reusedWindow = Boolean(openRes?.reused);
      opened = true;
    }

    const agent = await createComputerAgent(`toutiao-${mode}-${contentType}-${accountId || "default"}`);
    const targetUrl =
      contentType === "video"
        ? TOUTIAO_URLS.publishVideo
        : contentType === "weitoutiao"
          ? TOUTIAO_URLS.publishWeitoutiao
          : TOUTIAO_URLS.publishArticle;

    await navigateViaAddressBar(targetUrl);
    const session = await verifyToutiaoSession(agent, breaker, config, {
      jobId: job.id,
      accountId,
      expectedNickname,
    });

    if (contentType === "weitoutiao") {
      // 微头条：粘贴正文 -> 可选上传 1~3 张配图
      await safeTap(agent, breaker, "点击微头条正文编辑输入区域");
      await pasteText(body, { selectAllFirst: false });
      await sleep(500);

      for (let i = 0; i < Math.min(localMediaPaths.length, 3); i += 1) {
        const imgPath = localMediaPaths[i];
        await safeTap(agent, breaker, "点击工具栏中的图片按钮上传配图");
        await sleep(1200);
        await pasteText(imgPath, { pressEnter: true });
        await sleep(2500);
      }
    } else if (contentType === "video") {
      // 视频：上传 -> 20s 低频等待转码 -> 填标题/简介/AI声明
      await safeTap(agent, breaker, "点击页面中央的上传视频或选择视频文件按钮");
      await sleep(1500);
      await pasteText(localMediaPaths[0], { pressEnter: true });
      await sleep(3000);

      let ready = false;
      for (let round = 1; round <= 18; round += 1) {
        const st = await agent.aiQuery(
          '查看当前视频上传页面状态，返回 JSON：{"uploaded": boolean（是否已完成上传或可编辑标题）, "transcoding": boolean（是否正在上传/转码中）, "failed": boolean（是否报错/上传失败）, "detail": string}',
        );
        if (st && st.failed) {
          throw new Error(`视频上传失败：${st.detail || "页面报错"}`);
        }
        if (st && st.uploaded && !st.transcoding) {
          ready = true;
          break;
        }
        await sleep(20000);
      }
      if (!ready) {
        throw new Error("等待视频上传/转码超时（约 6 分钟）");
      }

      await safeTap(agent, breaker, "点击视频标题输入框");
      await pasteText(title, { selectAllFirst: true });

      if (body) {
        await safeTap(agent, breaker, "点击视频简介或描述输入框");
        await pasteText(body, { selectAllFirst: true });
      }

      if (aiDeclared) {
        try {
          await safeTap(agent, breaker, "如果页面上有AI生成内容或AI辅助创作声明选项，点击勾选");
        } catch {
          // 可选项找不到时不阻断
        }
      }
    } else {
      // 图文长文：填标题 -> 粘贴正文
      await safeTap(agent, breaker, "点击文章标题输入框");
      await pasteText(title, { selectAllFirst: true });

      if (body) {
        await safeTap(agent, breaker, "点击文章正文编辑区域");
        await pasteText(body, { selectAllFirst: false });
      }
    }

    // 最终提交：草稿模式 vs 授权发布模式
    if (allowPublish) {
      // 关键防重发：在点击发布按钮前瞬间落盘 UNCERTAIN
      crossedPublishPoint = true;
      queue?.markJobUncertain?.(job.id, "即将点击发布按钮，若断电或超时请人工核对切勿自动重试");
      const btnText =
        contentType === "weitoutiao"
          ? "点击页面上的发布按钮提交微头条"
          : contentType === "video"
            ? "点击页面右下角的发布按钮提交视频"
            : "点击页面上的预览并发布或发布按钮提交文章";
      await safeTap(agent, breaker, btnText, { allowPublish: true });
      await sleep(3000);

      // 若图文页弹出二次确认发布弹窗，尝试再点一次确认发布
      if (contentType === "article") {
        try {
          const confirmCheck = await agent.aiQuery(
            '当前是否出现了“确认发布”二次弹窗按钮？返回 JSON：{"needConfirm": boolean}',
          );
          if (confirmCheck && confirmCheck.needConfirm) {
            await safeTap(agent, breaker, "点击弹窗中的确认发布按钮", { allowPublish: true });
            await sleep(3000);
          }
        } catch {
          // 忽略二次检查异常
        }
      }

      const shot = await saveScreenshot(config, `publish-ok-${job.id}`);
      let windowKeptOpen = false;
      let windowHoldUntil = null;
      if (opened && browserId) {
        if (payload?.closeAfter === true) {
          if (windowManager) {
            await windowManager.closeActive("job-close-after");
          } else {
            await closeBitWindow(config.bitApiUrl, browserId);
          }
        } else if (windowManager) {
          windowHoldUntil = windowManager.scheduleAutoClose(config.windowIdleHoldSec, "idle-reuse");
          windowKeptOpen = Boolean(windowHoldUntil);
        }
      }

      return {
        status: "PUBLISHED",
        screenshot: shot.fileName,
        reusedWindow,
        windowKeptOpen,
        windowHoldUntil,
        result: {
          session,
          mode,
          contentType,
          title,
          mediaFiles,
          reusedWindow,
          windowKeptOpen,
          windowHoldUntil,
        },
      };
    }

    await safeTap(agent, breaker, "点击页面上的存草稿或保存草稿按钮（绝对不要点发布或发表）", {
      allowPublish: false,
    });
    await sleep(2500);

    const shot = await saveScreenshot(config, `draft-ok-${job.id}`);
    let windowKeptOpen = false;
    let windowHoldUntil = null;
    if (opened && browserId) {
      if (payload?.closeAfter === true) {
        if (windowManager) {
          await windowManager.closeActive("job-close-after");
        } else {
          await closeBitWindow(config.bitApiUrl, browserId);
        }
      } else if (windowManager) {
        windowHoldUntil = windowManager.scheduleAutoClose(config.windowIdleHoldSec, "idle-reuse");
        windowKeptOpen = Boolean(windowHoldUntil);
      }
    }

    return {
      status: "DRAFT_SAVED",
      screenshot: shot.fileName,
      reusedWindow,
      windowKeptOpen,
      windowHoldUntil,
      result: {
        session,
        mode,
        contentType,
        title,
        mediaFiles,
        reusedWindow,
        windowKeptOpen,
        windowHoldUntil,
      },
    };
  } catch (err) {
    if (err?.code === "NEED_AUTH") {
      if (opened && browserId && windowManager) {
        const holdUntil = windowManager.scheduleAutoClose(config.windowAuthHoldSec, "need-auth-hold");
        err.windowKeptOpen = Boolean(holdUntil);
        err.windowHoldUntil = holdUntil;
      }
      throw err;
    }
    const shot = await saveScreenshot(config, `${mode}-err-${job.id}`).catch(() => null);
    if (shot) err.screenshot = shot.fileName;
    if (crossedPublishPoint && err && !err.code) {
      err.code = "UNCERTAIN";
    }
    if (opened && browserId) {
      if (payload?.keepWindowOnError !== false && windowManager) {
        const holdReason = crossedPublishPoint ? "uncertain-hold" : "error-rescue-hold";
        const holdUntil = windowManager.scheduleAutoClose(config.windowErrorHoldSec, holdReason);
        err.windowKeptOpen = Boolean(holdUntil);
        err.windowHoldUntil = holdUntil;
      } else if (windowManager) {
        await windowManager.closeActive("error-close");
        err.windowKeptOpen = false;
        err.windowHoldUntil = null;
      } else {
        await closeBitWindow(config.bitApiUrl, browserId);
      }
    }
    throw err;
  }
}

/** 兼容旧调用名称 */
export async function runToutiaoDraft(job, config, ctx = null) {
  return runToutiaoContent({ ...job, payload: { ...(job.payload || {}), mode: "draft" } }, config, ctx);
}

/**
 * 受黑名单保护的单步操控（供主力机 ACP 看截图后临机救场，自动顺延窗口保活时长）。
 */
export async function runSingleStep(job, config, ctx = null) {
  const { windowManager } = resolveRunnerCtx(ctx);
  const { action, instruction = "", text = "", keys = "" } = job.payload || {};
  assertSafeInstruction(instruction, { allowPublish: false });

  windowManager?.clearHoldTimer?.();
  try {
    if (action === "paste") {
      await pasteText(text || instruction);
    } else if (action === "hotkey") {
      await sendKeys(keys || instruction);
      await sleep(400);
    } else {
      const agent = await createComputerAgent(`single-step-${job.accountId || "default"}`);
      if (action === "tap") {
        await agent.aiTap(instruction);
      } else if (action === "act") {
        await agent.aiAct(instruction);
      } else if (action === "query") {
        const answer = await agent.aiQuery(instruction);
        const shot = await saveScreenshot(config, `step-${job.id}`);
        const windowHoldUntil = windowManager?.touchHold?.(config.windowErrorHoldSec, "step-rescue") || null;
        return {
          status: "DONE",
          screenshot: shot.fileName,
          windowKeptOpen: Boolean(windowManager?.getState()?.active),
          windowHoldUntil,
          result: { answer },
        };
      } else {
        throw new Error(`不支持的单步 action：${action}`);
      }
    }

    await sleep(600);
    const shot = await saveScreenshot(config, `step-${job.id}`);
    const windowHoldUntil = windowManager?.touchHold?.(config.windowErrorHoldSec, "step-rescue") || null;
    return {
      status: "DONE",
      screenshot: shot.fileName,
      windowKeptOpen: Boolean(windowManager?.getState()?.active),
      windowHoldUntil,
      result: { action, instruction },
    };
  } catch (err) {
    const windowHoldUntil = windowManager?.touchHold?.(config.windowErrorHoldSec, "step-rescue") || null;
    if (err && typeof err === "object") {
      err.windowKeptOpen = Boolean(windowManager?.getState()?.active);
      err.windowHoldUntil = windowHoldUntil;
    }
    throw err;
  }
}
