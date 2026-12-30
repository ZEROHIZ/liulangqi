/**
 * 局域网 Windows 副机单槽接单 HTTP Daemon 主服务。
 * 核心职责：
 * 1. 监听 DAEMON_HOST:DAEMON_PORT（默认 0.0.0.0:3390），强制校验 X-Auth-Token 鉴权。
 * 2. 提供 /health、/window、/window/close、/screenshot、/upload（SHA256 原子校验落盘）、/jobs/metrics、/jobs/draft、/jobs/publish、/jobs/step、/jobs/:id、/screenshots/:name、/accounts/:id/unfreeze。
 * 3. 内置 BitWindowManager 实现同号窗口复用与报错/NEED_AUTH 保活，减少比特浏览器每日 50 次开窗消耗。
 * 4. 启动时与每 12 小时执行一次过期文件清理，并导出 createDaemonServer 方便自动化自测。
 */

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BitWindowManager, checkBitBrowserHealth } from "./bitbrowser.mjs";
import { runCleanup } from "./cleanup.mjs";
import { loadDaemonConfig } from "./config.mjs";
import { assertSafeInstruction } from "./guardrails.mjs";
import { runSingleStep, runToutiaoContent, runToutiaoMetrics } from "./midscene-runner.mjs";
import { SerialJobQueue } from "./queue.mjs";
import { capturePrimaryScreen, getFreeDiskGb } from "./win-desktop.mjs";

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("请求体过大"), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw Object.assign(new Error(`JSON 解析失败：${err.message}`), { statusCode: 400 });
  }
}

function sanitizeId(raw, fallbackPrefix = "job") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || `${fallbackPrefix}-${randomUUID().slice(0, 8)}`;
}

function isAuthorized(req, expectedToken) {
  if (!expectedToken) return true;
  const headerToken = String(req.headers["x-auth-token"] || "").trim();
  if (headerToken && headerToken === expectedToken) return true;
  const auth = String(req.headers.authorization || "").trim();
  if (auth.startsWith("Bearer ") && auth.slice(7).trim() === expectedToken) return true;
  return false;
}

export function createDaemonServer(options = {}) {
  const config = loadDaemonConfig(options);
  const queue = new SerialJobQueue({
    jobsFile: config.jobsFile,
    accountsFile: config.accountsFile,
  });
  const windowManager = options.windowManager || new BitWindowManager({ apiUrl: config.bitApiUrl });

  const runners = {
    metrics: options.runMetrics || ((job, q) => runToutiaoMetrics(job, config, { queue: q, windowManager })),
    draft:
      options.runDraft ||
      ((job, q) =>
        runToutiaoContent({ ...job, payload: { ...(job.payload || {}), mode: "draft" } }, config, {
          queue: q,
          windowManager,
        })),
    publish:
      options.runPublish ||
      ((job, q) =>
        runToutiaoContent({ ...job, payload: { ...(job.payload || {}), mode: "publish" } }, config, {
          queue: q,
          windowManager,
        })),
    step: options.runStep || ((job, q) => runSingleStep(job, config, { queue: q, windowManager })),
  };

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${config.port || 3390}`);
    const { pathname } = reqUrl;
    const method = req.method || "GET";

    try {
      if (!isAuthorized(req, config.authToken)) {
        return sendJson(res, 401, { ok: false, error: "Unauthorized: invalid or missing X-Auth-Token" });
      }

      // 1) 健康探测
      if (method === "GET" && pathname === "/health") {
        const [bitHealth, freeDiskGb] = await Promise.all([
          options.skipBitHealth ? Promise.resolve({ online: false, skipped: true }) : checkBitBrowserHealth(config.bitApiUrl),
          getFreeDiskGb(config.rootDir),
        ]);
        return sendJson(res, 200, {
          ok: true,
          service: "midscene-lan-daemon",
          port: config.port,
          queue: queue.getSummary(),
          window: windowManager.getState(),
          bitbrowser: bitHealth,
          freeDiskGb,
          time: new Date().toISOString(),
        });
      }

      // 1b) 查询当前保活窗口状态与当日开窗次数
      if (method === "GET" && pathname === "/window") {
        return sendJson(res, 200, { ok: true, window: windowManager.getState() });
      }

      // 1c) 手动关闭当前或指定比特窗口
      if (method === "POST" && pathname === "/window/close") {
        const body = await readJsonBody(req);
        const browserId = String(body.browserId || "").trim();
        const reason = String(body.reason || "manual-api").trim();
        const closeRes = await windowManager.closeById(browserId, reason);
        return sendJson(res, 200, { ok: true, ...closeRes, window: windowManager.getState() });
      }

      // 2) 实时桌面截图（供主力机 ACP 肉眼查看）
      if (method === "GET" && pathname === "/screenshot") {
        const fileName = `live-${Date.now()}.jpg`;
        const fullPath = join(config.screenshotsDir, fileName);
        const cap = await capturePrimaryScreen(fullPath);
        if (reqUrl.searchParams.get("format") === "json") {
          return sendJson(res, 200, { ok: true, fileName, width: cap.width, height: cap.height });
        }
        const buf = readFileSync(fullPath);
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "no-store" });
        res.end(buf);
        return;
      }

      // 3) 读取任务留档截图
      const shotMatch = /^\/screenshots\/([^/]+)$/.exec(pathname);
      if (method === "GET" && shotMatch) {
        const safeName = basename(decodeURIComponent(shotMatch[1]));
        const fullPath = join(config.screenshotsDir, safeName);
        if (!existsSync(fullPath)) {
          return sendJson(res, 404, { ok: false, error: `截图不存在：${safeName}` });
        }
        const buf = readFileSync(fullPath);
        const ext = extname(safeName).toLowerCase();
        const type = ext === ".png" ? "image/png" : "image/jpeg";
        res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
        res.end(buf);
        return;
      }

      // 4) 流式接收视频/封面并校验 SHA256 后原子落盘
      if (method === "POST" && pathname === "/upload") {
        const jobId = sanitizeId(req.headers["x-job-id"], "upload");
        const origName = basename(String(req.headers["x-file-name"] || "media.mp4"));
        const expectedSha = String(req.headers["x-file-sha256"] || "").trim().toLowerCase();
        const ext = extname(origName).toLowerCase() || ".mp4";
        if (!/^\.[a-z0-9]{1,8}$/.test(ext)) {
          return sendJson(res, 400, { ok: false, error: `不支持的文件扩展名：${ext}` });
        }

        const finalName = `job_${jobId}${ext}`;
        const finalPath = join(config.inboxDir, finalName);
        const partPath = `${finalPath}.${Date.now()}.part`;
        const hash = createHash("sha256");
        const writer = createWriteStream(partPath);
        let bytes = 0;

        try {
          for await (const chunk of req) {
            bytes += chunk.length;
            hash.update(chunk);
            if (!writer.write(chunk)) {
              await new Promise((r) => writer.once("drain", r));
            }
          }
          await new Promise((resolveDone, rejectDone) => {
            writer.end((err) => (err ? rejectDone(err) : resolveDone()));
          });
        } catch (err) {
          writer.destroy();
          if (existsSync(partPath)) unlinkSync(partPath);
          throw err;
        }

        const actualSha = hash.digest("hex");
        if (expectedSha && actualSha !== expectedSha) {
          if (existsSync(partPath)) unlinkSync(partPath);
          return sendJson(res, 400, {
            ok: false,
            error: "SHA256 校验失败，已丢弃损坏文件",
            expectedSha256: expectedSha,
            actualSha256: actualSha,
          });
        }

        if (existsSync(finalPath)) unlinkSync(finalPath);
        renameSync(partPath, finalPath);
        return sendJson(res, 200, {
          ok: true,
          fileName: finalName,
          bytes,
          sha256: actualSha,
        });
      }

      // 5) 提交只读数据抓取任务
      if (method === "POST" && pathname === "/jobs/metrics") {
        const body = await readJsonBody(req);
        const jobId = sanitizeId(body.jobId, "metrics");
        const job = queue.enqueue(
          {
            id: jobId,
            type: "metrics",
            platform: body.platform || "toutiao",
            accountId: String(body.accountId || "").trim(),
            browserId: String(body.browserId || "").trim(),
            payload: {
              expectedNickname: String(body.expectedNickname || "").trim(),
              keepWindowOnError: body.keepWindowOnError !== false,
              closeAfter: Boolean(body.closeAfter),
            },
          },
          runners.metrics,
        );
        return sendJson(res, 202, { ok: true, job });
      }

      // 6) 提交精确标题存草稿箱任务（支持 weitoutiao | article | video；硬禁止发布）
      if (method === "POST" && pathname === "/jobs/draft") {
        const body = await readJsonBody(req);
        if (body.instruction) assertSafeInstruction(body.instruction, { allowPublish: false });

        const rawType = String(body.contentType || "article").toLowerCase();
        const contentType = rawType === "video" ? "video" : rawType === "weitoutiao" ? "weitoutiao" : "article";
        const mediaFiles = Array.isArray(body.mediaFiles)
          ? body.mediaFiles.map((f) => basename(String(f || "").trim())).filter(Boolean)
          : [];
        if (body.mediaFile) {
          const single = basename(String(body.mediaFile).trim());
          if (single && !mediaFiles.includes(single)) mediaFiles.unshift(single);
        }

        const jobId = sanitizeId(body.jobId, "draft");
        const job = queue.enqueue(
          {
            id: jobId,
            type: "draft",
            platform: body.platform || "toutiao",
            accountId: String(body.accountId || "").trim(),
            browserId: String(body.browserId || "").trim(),
            payload: {
              mode: "draft",
              contentType,
              title: String(body.title || "").trim(),
              body: String(body.body || "").trim(),
              mediaFile: mediaFiles[0] || "",
              mediaFiles,
              expectedNickname: String(body.expectedNickname || "").trim(),
              aiDeclared: Boolean(body.aiDeclared),
              keepWindowOnError: body.keepWindowOnError !== false,
              closeAfter: Boolean(body.closeAfter),
            },
          },
          runners.draft,
        );
        return sendJson(res, 202, { ok: true, job });
      }

      // 6b) 提交授权直接发布任务（支持 weitoutiao | article | video；仍永久拦截删除/退出/设置，点击前强制 UNCERTAIN）
      if (method === "POST" && pathname === "/jobs/publish") {
        const body = await readJsonBody(req);
        if (body.instruction) assertSafeInstruction(body.instruction, { allowPublish: true });

        const rawType = String(body.contentType || "weitoutiao").toLowerCase();
        const contentType = rawType === "video" ? "video" : rawType === "article" ? "article" : "weitoutiao";
        const mediaFiles = Array.isArray(body.mediaFiles)
          ? body.mediaFiles.map((f) => basename(String(f || "").trim())).filter(Boolean)
          : [];
        if (body.mediaFile) {
          const single = basename(String(body.mediaFile).trim());
          if (single && !mediaFiles.includes(single)) mediaFiles.unshift(single);
        }

        const jobId = sanitizeId(body.jobId, "publish");
        const job = queue.enqueue(
          {
            id: jobId,
            type: "publish",
            platform: body.platform || "toutiao",
            accountId: String(body.accountId || "").trim(),
            browserId: String(body.browserId || "").trim(),
            payload: {
              mode: "publish",
              contentType,
              title: String(body.title || "").trim(),
              body: String(body.body || "").trim(),
              mediaFile: mediaFiles[0] || "",
              mediaFiles,
              expectedNickname: String(body.expectedNickname || "").trim(),
              aiDeclared: Boolean(body.aiDeclared),
              keepWindowOnError: body.keepWindowOnError !== false,
              closeAfter: Boolean(body.closeAfter),
            },
          },
          runners.publish,
        );
        return sendJson(res, 202, { ok: true, job });
      }

      // 7) 提交单步救场任务
      if (method === "POST" && pathname === "/jobs/step") {
        const body = await readJsonBody(req);
        if (body.instruction) assertSafeInstruction(body.instruction, { allowPublish: false });

        const jobId = sanitizeId(body.jobId, "step");
        const job = queue.enqueue(
          {
            id: jobId,
            type: "step",
            platform: body.platform || "toutiao",
            accountId: String(body.accountId || "").trim(),
            browserId: String(body.browserId || "").trim(),
            payload: {
              action: String(body.action || "query").trim(),
              instruction: String(body.instruction || "").trim(),
              text: String(body.text || ""),
              keys: String(body.keys || ""),
            },
          },
          runners.step,
        );
        return sendJson(res, 202, { ok: true, job });
      }

      // 8) 查询任务状态
      const jobMatch = /^\/jobs\/([^/]+)$/.exec(pathname);
      if (method === "GET" && jobMatch) {
        const job = queue.getJob(decodeURIComponent(jobMatch[1]));
        if (!job) return sendJson(res, 404, { ok: false, error: "任务不存在" });
        return sendJson(res, 200, {
          ok: true,
          job: {
            ...job,
            screenshotUrl: job.screenshot ? `/screenshots/${encodeURIComponent(job.screenshot)}` : null,
          },
        });
      }

      // 9) 解冻 NEED_AUTH 账号
      const unfreezeMatch = /^\/accounts\/([^/]+)\/unfreeze$/.exec(pathname);
      if (method === "POST" && unfreezeMatch) {
        const accountId = decodeURIComponent(unfreezeMatch[1]);
        const result = queue.unfreezeAccount(accountId);
        return sendJson(res, result.ok ? 200 : 400, result);
      }

      return sendJson(res, 404, { ok: false, error: `Not Found: ${method} ${pathname}` });
    } catch (err) {
      const status = err?.statusCode || (err?.code === "GUARDRAIL_BLOCKED" ? 403 : 500);
      return sendJson(res, status, {
        ok: false,
        code: err?.code || "ERROR",
        error: err?.message || String(err),
      });
    }
  });

  server.on("close", () => windowManager.dispose());

  return { server, config, queue, windowManager };
}

const isDirectRun =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectRun) {
  const { server, config } = createDaemonServer();
  const cleanInfo = runCleanup(config);
  console.log(`[cleanup] 启动清理完成：删除 ${cleanInfo.removedFiles} 个旧文件，释放 ${cleanInfo.freedMb} MB`);

  const cleanTimer = setInterval(() => {
    const info = runCleanup(config);
    if (info.removedFiles > 0) {
      console.log(`[cleanup] 定时清理完成：删除 ${info.removedFiles} 个旧文件，释放 ${info.freedMb} MB`);
    }
  }, 12 * 60 * 60 * 1000);
  cleanTimer.unref();

  server.listen(config.port, config.host, () => {
    console.log(`[daemon] Midscene 副机单槽接单服务已启动：http://${config.host}:${config.port}`);
    console.log(`[daemon] 比特浏览器 API：${config.bitApiUrl}（纯容器模式，不连 CDP）`);
    console.log(`[daemon] Planning 模型：${process.env.MIDSCENE_MODEL_NAME || "(未配置)"} (${process.env.MIDSCENE_MODEL_FAMILY || "-"})`);
    console.log(`[daemon] Locate   模型：${process.env.MIDSCENE_LOCATE_MODEL_NAME || "(未配置，将复用默认模型)"} (${process.env.MIDSCENE_LOCATE_MODEL_FAMILY || "-"})`);
  });
}
