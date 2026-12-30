/**
 * 副机视觉操控安全护栏模块。
 * 核心职责：
 * 1. assertSafeInstruction：代码层指令黑名单；删除/注销/退出/账号设置/修改密码/解绑/提现/充值永久绝对禁止（即使 allowPublish=true 也不放行）；仅 allowPublish=true（授权直发路由）时放行「发布/发表」。
 * 2. StepCircuitBreaker：步数与坐标熔断器，强校验坐标在合法屏幕范围内，防止单任务超步或死循环连点同一坐标。
 * 3. notifyFeishuWebhook：可选飞书群机器人 Webhook 直推告警（用于 NEED_AUTH 扫码救场，绕开 3360 askFirst）。
 */

const PERMANENT_FORBIDDEN_PATTERNS = [
  /删除/,
  /彻底删除/,
  /注销/,
  /退出登录/,
  /账号设置/,
  /修改密码/,
  /解绑/,
  /提现/,
  /充值/,
];

const PUBLISH_PATTERNS = [
  /立即发布/,
  /确认发布/,
  /点击.{0,6}发布/,
  /定时发布/,
  /点击.{0,6}发表/,
  /发表文章/,
  /发表视频/,
  /发布作品/,
];

const SAFE_DRAFT_ALLOW_RE = /保存草稿|存草稿|存为草稿|进入草稿箱|查看草稿|草稿箱/;

export class GuardrailError extends Error {
  constructor(message, code = "GUARDRAIL_BLOCKED") {
    super(message);
    this.name = "GuardrailError";
    this.code = code;
  }
}

export class NeedAuthError extends Error {
  constructor(message, { screenshot = null, screenshotPath = "" } = {}) {
    super(message);
    this.name = "NeedAuthError";
    this.code = "NEED_AUTH";
    this.screenshot = screenshot;
    this.screenshotPath = screenshotPath;
  }
}

export class CircuitBreakerError extends Error {
  constructor(message) {
    super(message);
    this.name = "CircuitBreakerError";
    this.code = "CIRCUIT_BREAKER";
  }
}

/**
 * 校验自然语言操控指令是否触碰高危黑名单。
 * - 删除/退出/设置/改密/解绑/提现/充值：永久拦截（无论 allowPublish 取何值）。
 * - 发布/发表：默认 allowPublish=false 拦截，仅授权 /jobs/publish 流程可传 allowPublish=true 放行。
 */
export function assertSafeInstruction(instruction, { allowPublish = false } = {}) {
  const text = String(instruction ?? "").trim();
  if (!text) return true;

  for (const re of PERMANENT_FORBIDDEN_PATTERNS) {
    if (re.test(text)) {
      throw new GuardrailError(`指令命中永久安全黑名单（${re.source}），已拦截执行：${text}`);
    }
  }

  if (!allowPublish) {
    const stripped = SAFE_DRAFT_ALLOW_RE.test(text)
      ? text.replace(/保存草稿|存草稿|存为草稿|进入草稿箱|查看草稿|草稿箱/g, "")
      : text;

    for (const re of PUBLISH_PATTERNS) {
      if (re.test(stripped)) {
        throw new GuardrailError(`指令命中安全黑名单（${re.source}），已拦截执行：${text}`);
      }
    }
  }
  return true;
}

export class StepCircuitBreaker {
  constructor({ maxSteps = 20, bounds = { width: 1920, height: 1080 }, repeatTolerancePx = 8 } = {}) {
    this.maxSteps = maxSteps;
    this.bounds = bounds;
    this.repeatTolerancePx = repeatTolerancePx;
    this.steps = 0;
    this.lastPoint = null;
    this.repeatCount = 0;
  }

  recordStep(label, point = null) {
    this.steps += 1;
    if (this.steps > this.maxSteps) {
      throw new CircuitBreakerError(`单任务已超过最大步数上限（${this.maxSteps} 步），触发熔断（卡在：${label}）`);
    }

    if (point && typeof point === "object") {
      const x = Number(point.x);
      const y = Number(point.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new CircuitBreakerError(`视觉模型返回了非法坐标（${JSON.stringify(point)}），触发熔断`);
      }
      if (x < 0 || y < 0 || x > this.bounds.width || y > this.bounds.height) {
        throw new CircuitBreakerError(
          `坐标 (${x}, ${y}) 超出屏幕范围 (${this.bounds.width}x${this.bounds.height})，触发熔断`,
        );
      }

      if (
        this.lastPoint &&
        Math.abs(x - this.lastPoint.x) <= this.repeatTolerancePx &&
        Math.abs(y - this.lastPoint.y) <= this.repeatTolerancePx
      ) {
        this.repeatCount += 1;
        if (this.repeatCount >= 2) {
          throw new CircuitBreakerError(
            `连续 ${this.repeatCount} 次点击同一位置 (${x}, ${y})，疑似死循环或按钮无响应，触发熔断`,
          );
        }
      } else {
        this.lastPoint = { x, y };
        this.repeatCount = 1;
      }
    } else {
      this.lastPoint = null;
      this.repeatCount = 0;
    }
  }
}

export async function notifyFeishuWebhook(webhookUrl, title, lines = []) {
  if (!webhookUrl) return { ok: false, skipped: true };
  try {
    const contentText = [title, ...lines.filter(Boolean)].join("\n");
    const resp = await fetch(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        msg_type: "text",
        content: { text: contentText },
      }),
    });
    return { ok: resp.ok, status: resp.status };
  } catch (err) {
    console.warn("[feishu-webhook] 推送失败：", err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}
