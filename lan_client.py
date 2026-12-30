#!/usr/bin/env python3
"""
D:/DSH1/浏览器控制/lan_client.py
核心职责：主力机 3360 browser-worker 操控局域网 Windows 副机（192.168.110.30:3390）的零依赖极薄代理 CLI。
主要功能：
1. health：探测副机接单服务、比特浏览器 54345 连通性、队列与磁盘余量。
2. screenshot：拉取副机实时桌面截图落盘，供本机 ACP 看图排错与验收。
3. metrics：下发只读数据抓取单（支持 --save-db 写入 studio.db.platform_metrics），遇 NEED_AUTH 自动发飞书提醒。
4. draft / publish：先查 studio.db.publish_jobs 幂等防重 → 支持多图/视频 SHA256 上传 → 下发头条号（weitoutiao|article|video）存草稿或授权直接发布 → 下载验收截图 → 回写 publish_jobs → 可选 --push-feishu 同步飞书表 1 供复盘。
5. step：发送受副机永久黑名单保护的单步操控指令（tap / act / query / paste / hotkey）。
6. unfreeze：人工扫码后解除指定账号的 NEED_AUTH 冻结状态。
7. close-window：救场完毕或切号前主动关闭副机当前保活的比特窗口。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

BASE_DIR = Path(__file__).resolve().parent
CONFIG_PATH = BASE_DIR / "config.json"
CONFIG_EXAMPLE_PATH = BASE_DIR / "config.example.json"
SHOTS_DIR = BASE_DIR / "screenshots"
STUDIO_DB_SCRIPT = Path(r"D:\DSH1\tools\studio_db.py")
FEISHU_SCRIPT = Path(r"D:\DSH1\tools\feishu_bitable.py")


def load_config() -> Dict[str, Any]:
    path = CONFIG_PATH if CONFIG_PATH.exists() else CONFIG_EXAMPLE_PATH
    if not path.exists():
        raise FileNotFoundError(f"未找到配置文件：{CONFIG_PATH}")
    return json.loads(path.read_text(encoding="utf-8"))


def resolve_account(cfg: Dict[str, Any], account_name: str, platform: str = "") -> Dict[str, str]:
    accounts = cfg.get("accounts") or {}
    name = account_name or cfg.get("default_account") or ""
    entry = accounts.get(name) or {}
    # 也支持按 expected_nickname 或目录名反查
    if not entry and name:
        for k, v in accounts.items():
            if isinstance(v, dict) and (v.get("expected_nickname") == name or v.get("dir") == name):
                name = k
                entry = v
                break
    return {
        "account_id": name,
        "dir": str(entry.get("dir") or name).strip(),
        "platform": platform or entry.get("platform") or cfg.get("default_platform") or "toutiao",
        "browser_id": str(entry.get("bit_browser_id") or "").strip(),
        "expected_nickname": str(entry.get("expected_nickname") or "").strip(),
    }


def make_headers(cfg: Dict[str, Any], extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    headers = {"X-Auth-Token": str(cfg.get("auth_token") or "")}
    if extra:
        headers.update(extra)
    return headers


def http_json(
    cfg: Dict[str, Any],
    method: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    timeout: int = 30,
) -> Dict[str, Any]:
    url = str(cfg["daemon_url"]).rstrip("/") + path
    body = None
    extra: Dict[str, str] = {}
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        extra["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=body, headers=make_headers(cfg, extra), method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace")
        try:
            data = json.loads(raw)
        except Exception:
            data = {"ok": False, "error": raw}
        raise RuntimeError(f"HTTP {e.code} {path}: {json.dumps(data, ensure_ascii=False)}")


def http_download(cfg: Dict[str, Any], path: str, out_path: Path, timeout: int = 30) -> Path:
    url = str(cfg["daemon_url"]).rstrip("/") + path
    req = urllib.request.Request(url, headers=make_headers(cfg), method="GET")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        out_path.write_bytes(resp.read())
    return out_path


def sha256_file(file_path: Path) -> str:
    h = hashlib.sha256()
    with file_path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def upload_media(cfg: Dict[str, Any], upload_id: str, file_path: Path, timeout: int = 180) -> Dict[str, Any]:
    if not file_path.exists():
        raise FileNotFoundError(f"素材文件不存在：{file_path}")
    digest = sha256_file(file_path)
    data = file_path.read_bytes()
    url = str(cfg["daemon_url"]).rstrip("/") + "/upload"
    headers = make_headers(
        cfg,
        {
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(data)),
            "X-Job-Id": upload_id,
            "X-File-Name": urllib.parse.quote(file_path.name),
            "X-File-SHA256": digest,
        },
    )
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def poll_job(cfg: Dict[str, Any], job_id: str, timeout_sec: int = 240, interval_sec: int = 4) -> Dict[str, Any]:
    deadline = time.time() + timeout_sec
    last_job: Dict[str, Any] = {}
    while time.time() < deadline:
        res = http_json(cfg, "GET", f"/jobs/{urllib.parse.quote(job_id)}", timeout=20)
        job = res.get("job") or {}
        last_job = job
        status = job.get("status")
        if status not in ("QUEUED", "RUNNING"):
            return job
        time.sleep(interval_sec)
    raise TimeoutError(f"轮询任务超时（{timeout_sec}s）：job_id={job_id}, last_status={last_job.get('status')}")


def run_local_py(script: Path, args: List[str]) -> Optional[str]:
    if not script.exists():
        return None
    proc = subprocess.run(
        [sys.executable, "-X", "utf8", str(script), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        print(f"[warn] 调用 {script.name} 失败：{proc.stderr or proc.stdout}", file=sys.stderr)
        return None
    return proc.stdout.strip()


def notify_feishu_need_auth(account_id: str, platform: str, reason: str, job_id: str) -> None:
    msg = (
        f"⚠️ 副机自动化需人工扫码/验证\n"
        f"平台：{platform} | 账号：{account_id}\n"
        f"原因：{reason}\n"
        f"任务：{job_id}\n"
        f"请用 RustDesk 连进 192.168.110.30 原比特窗口完成验证后执行 unfreeze。"
    )
    run_local_py(FEISHU_SCRIPT, ["notify", "--text", msg])


def maybe_download_job_screenshot(cfg: Dict[str, Any], job: Dict[str, Any]) -> str:
    shot_url = job.get("screenshotUrl")
    shot_name = job.get("screenshot")
    if not shot_url and shot_name:
        shot_url = f"/screenshots/{urllib.parse.quote(shot_name)}"
    if not shot_url or not shot_name:
        return ""
    local_shot = SHOTS_DIR / shot_name
    try:
        http_download(cfg, shot_url, local_shot)
        return str(local_shot)
    except Exception as e:
        print(f"[warn] 下载任务截图失败：{e}", file=sys.stderr)
        return ""


def _submit_content_job(args: argparse.Namespace, mode: str) -> int:
    cfg = load_config()
    acc = resolve_account(cfg, args.account, args.platform)
    expected_ok_status = "PUBLISHED" if mode == "publish" else "DRAFT_SAVED"
    endpoint = "/jobs/publish" if mode == "publish" else "/jobs/draft"

    # 幂等检查：避免重复发稿或对 UNCERTAIN 状态盲目重试
    if not args.force:
        raw_existing = run_local_py(
            STUDIO_DB_SCRIPT,
            [
                "publish-get",
                "--post-id", args.post_id,
                "--platform", acc["platform"],
                "--account", acc["account_id"],
            ],
        )
        if raw_existing:
            try:
                existing = json.loads(raw_existing)
                if existing and existing.get("status") in ("DRAFT_SAVED", "PUBLISHED", "UNCERTAIN"):
                    print(
                        json.dumps(
                            {
                                "ok": False,
                                "blocked": "IDEMPOTENT_SKIP",
                                "message": f"该稿件已存在状态为 {existing.get('status')} 的记录，默认禁止重复提交（如需强制重跑请加 --force）。",
                                "existing": existing,
                            },
                            ensure_ascii=False,
                            indent=2,
                        )
                    )
                    return 2
            except Exception:
                pass

    body_text = args.body or ""
    if args.body_file:
        body_text = Path(args.body_file).read_text(encoding="utf-8")

    title_text = (args.title or "").strip()
    if not title_text and args.content_type == "weitoutiao" and body_text:
        title_text = body_text.replace("\n", " ").strip()[:24]

    job_id = args.job_id or f"{mode}-{args.post_id}-{int(time.time())}"
    media_files: List[str] = []
    raw_medias = list(args.media or [])
    for idx, mp in enumerate(raw_medias):
        if not mp:
            continue
        upload_id = job_id if len(raw_medias) == 1 else f"{job_id}-{idx + 1}"
        up = upload_media(cfg, upload_id, Path(mp))
        fname = str(up.get("fileName") or "")
        if fname:
            media_files.append(fname)

    submit = http_json(
        cfg,
        "POST",
        endpoint,
        {
            "jobId": job_id,
            "platform": acc["platform"],
            "accountId": acc["account_id"],
            "browserId": args.browser_id or acc["browser_id"],
            "expectedNickname": acc["expected_nickname"],
            "contentType": args.content_type,
            "title": title_text,
            "body": body_text,
            "mediaFile": media_files[0] if media_files else "",
            "mediaFiles": media_files,
            "aiDeclared": bool(args.ai_declared),
            "keepWindowOnError": not bool(args.no_keep_on_error),
            "closeAfter": bool(args.close_after),
        },
    )
    job = submit.get("job") or {}
    if job.get("status") in ("QUEUED", "RUNNING"):
        job = poll_job(cfg, job_id, timeout_sec=args.timeout)

    local_shot = maybe_download_job_screenshot(cfg, job)
    final_status = str(job.get("status") or "FAILED")
    if final_status == "NEED_AUTH":
        notify_feishu_need_auth(acc["account_id"], acc["platform"], job.get("error", ""), job_id)

    run_local_py(
        STUDIO_DB_SCRIPT,
        [
            "publish-upsert",
            "--post-id", args.post_id,
            "--platform", acc["platform"],
            "--account", acc["account_id"],
            "--mode", mode,
            "--title", title_text,
            "--remote-job-id", job_id,
            "--status", final_status,
            "--screenshot-path", local_shot,
            "--error-msg", str(job.get("error") or ""),
        ],
    )

    feishu_pushed = False
    if args.push_feishu and final_status == expected_ok_status:
        role_label = acc["expected_nickname"] or acc["account_id"]
        fs_args = [
            "push-draft",
            "--task-id", args.post_id,
            "--workflow", "其他",
            "--role", role_label,
            "--source", f"头条号-{args.content_type}",
            "--title", title_text,
            "--summary", f"[{acc['account_id']}] {args.content_type} 已{'发布' if mode == 'publish' else '存草稿'}",
            "--body-text", body_text[:4000],
            "--local-path", str(Path(args.body_file).resolve()) if args.body_file else local_shot,
            "--status", "已完成",
            "--no-upload",
        ]
        if getattr(args, "no_notify", False):
            fs_args.append("--no-notify")
        out = run_local_py(FEISHU_SCRIPT, fs_args)
        feishu_pushed = out is not None

    print(
        json.dumps(
            {
                "ok": final_status == expected_ok_status,
                "mode": mode,
                "job": job,
                "local_screenshot": local_shot,
                "feishu_pushed": feishu_pushed,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0 if final_status == expected_ok_status else 1


def cmd_health(args: argparse.Namespace) -> int:
    cfg = load_config()
    res = http_json(cfg, "GET", "/health", timeout=10)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def cmd_screenshot(args: argparse.Namespace) -> int:
    cfg = load_config()
    out = Path(args.out) if args.out else SHOTS_DIR / f"live-{int(time.time())}.jpg"
    http_download(cfg, "/screenshot", out, timeout=25)
    print(json.dumps({"ok": True, "path": str(out)}, ensure_ascii=False))
    return 0


def cmd_metrics(args: argparse.Namespace) -> int:
    cfg = load_config()
    acc = resolve_account(cfg, args.account, args.platform)
    job_id = args.job_id or f"metrics-{acc['account_id']}-{int(time.time())}"
    submit = http_json(
        cfg,
        "POST",
        "/jobs/metrics",
        {
            "jobId": job_id,
            "platform": acc["platform"],
            "accountId": acc["account_id"],
            "browserId": args.browser_id or acc["browser_id"],
            "expectedNickname": acc["expected_nickname"],
            "keepWindowOnError": not bool(args.no_keep_on_error),
            "closeAfter": bool(args.close_after),
        },
    )
    job = submit.get("job") or {}
    if job.get("status") in ("QUEUED", "RUNNING"):
        job = poll_job(cfg, job_id, timeout_sec=args.timeout)

    local_shot = maybe_download_job_screenshot(cfg, job)
    if job.get("status") == "NEED_AUTH":
        notify_feishu_need_auth(acc["account_id"], acc["platform"], job.get("error", ""), job_id)

    if args.save_db and job.get("status") == "DONE":
        metrics = (job.get("result") or {}).get("metrics") or {}
        works = metrics.get("works") or []
        for idx, w in enumerate(works):
            if not isinstance(w, dict):
                continue
            work_id = str(w.get("workId") or w.get("title") or f"{job_id}-{idx}").strip()
            run_local_py(
                STUDIO_DB_SCRIPT,
                [
                    "platform-metrics-upsert",
                    "--platform", acc["platform"],
                    "--account", acc["account_id"],
                    "--work-id", work_id,
                    "--title", str(w.get("title") or ""),
                    "--published-at", str(w.get("publishTime") or ""),
                    "--views", str(int(w.get("views") or 0)),
                    "--likes", str(int(w.get("likes") or 0)),
                    "--comments", str(int(w.get("comments") or 0)),
                    "--shares", str(int(w.get("shares") or 0)),
                    "--completion-rate", str(float(w.get("completionRate") or 0)),
                    "--extra-json", json.dumps(w, ensure_ascii=False),
                ],
            )

    print(json.dumps({"ok": job.get("status") == "DONE", "job": job, "local_screenshot": local_shot}, ensure_ascii=False, indent=2))
    return 0 if job.get("status") == "DONE" else 1


def cmd_draft(args: argparse.Namespace) -> int:
    return _submit_content_job(args, mode="draft")


def cmd_publish(args: argparse.Namespace) -> int:
    return _submit_content_job(args, mode="publish")


def cmd_step(args: argparse.Namespace) -> int:
    cfg = load_config()
    job_id = args.job_id or f"step-{int(time.time())}"
    submit = http_json(
        cfg,
        "POST",
        "/jobs/step",
        {
            "jobId": job_id,
            "action": args.action,
            "instruction": args.instruction or "",
            "text": args.text or "",
            "keys": args.keys or "",
        },
    )
    job = submit.get("job") or {}
    if job.get("status") in ("QUEUED", "RUNNING"):
        job = poll_job(cfg, job_id, timeout_sec=args.timeout)
    local_shot = maybe_download_job_screenshot(cfg, job)
    if args.out and local_shot:
        target = Path(args.out)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(Path(local_shot).read_bytes())
        local_shot = str(target)
    print(json.dumps({"ok": job.get("status") == "DONE", "job": job, "local_screenshot": local_shot}, ensure_ascii=False, indent=2))
    return 0 if job.get("status") == "DONE" else 1


def cmd_unfreeze(args: argparse.Namespace) -> int:
    cfg = load_config()
    acc = resolve_account(cfg, args.account)
    res = http_json(cfg, "POST", f"/accounts/{urllib.parse.quote(acc['account_id'])}/unfreeze")
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def cmd_close_window(args: argparse.Namespace) -> int:
    cfg = load_config()
    browser_id = str(args.browser_id or "").strip()
    if not browser_id and args.account:
        acc = resolve_account(cfg, args.account)
        browser_id = acc["browser_id"]
    payload: Dict[str, Any] = {"reason": "cli-close-window"}
    if browser_id:
        payload["browserId"] = browser_id
    res = http_json(cfg, "POST", "/window/close", payload)
    print(json.dumps(res, ensure_ascii=False, indent=2))
    return 0


def _add_content_args(sp: argparse.ArgumentParser, default_type: str) -> None:
    sp.add_argument("--post-id", required=True, help="studio.db posts.id / 唯一稿件ID")
    sp.add_argument("--account", default="", help="账号 ID 或昵称（如 tt-01）")
    sp.add_argument("--platform", default="", help="平台（默认 toutiao）")
    sp.add_argument("--browser-id", default="", help="临时覆盖比特窗口 ID")
    sp.add_argument("--content-type", choices=["weitoutiao", "article", "video"], default=default_type, help="内容类型")
    sp.add_argument("--title", default="", help="定稿标题（微头条留空时取正文前24字）")
    sp.add_argument("--body", default="", help="正文或简介文本")
    sp.add_argument("--body-file", default="", help="从 UTF-8 文件读取正文或简介")
    sp.add_argument("--media", action="append", default=[], help="本地图片或视频路径（微头条可传多次，最多 3 张）")
    sp.add_argument("--ai-declared", action="store_true", help="尝试勾选 AI 生成/辅助创作声明")
    sp.add_argument("--push-feishu", action="store_true", help="成功后同步写入飞书表 1 供复盘")
    sp.add_argument("--no-notify", action="store_true", help="配合 --push-feishu 时静默写入")
    sp.add_argument("--job-id", default="", help="指定任务 ID")
    sp.add_argument("--force", action="store_true", help="忽略 publish_jobs 幂等检查强行重跑")
    sp.add_argument("--no-keep-on-error", action="store_true", help="报错时不保活窗口，立刻关闭")
    sp.add_argument("--close-after", action="store_true", help="任务完成后立即关闭窗口（默认保活复用）")
    sp.add_argument("--timeout", type=int, default=480, help="轮询超时秒数")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="主力机调用局域网副机 Midscene Daemon 极薄代理 CLI")
    sub = p.add_subparsers(dest="command", required=True)

    sp_health = sub.add_parser("health", help="检查副机服务、比特浏览器与磁盘余量")
    sp_health.set_defaults(func=cmd_health)

    sp_shot = sub.add_parser("screenshot", help="拉取副机实时桌面截图")
    sp_shot.add_argument("--out", default="", help="输出截图路径")
    sp_shot.set_defaults(func=cmd_screenshot)

    sp_metrics = sub.add_parser("metrics", help="下发只读数据抓取单")
    sp_metrics.add_argument("--account", default="", help="账号 ID 或昵称（如 tt-01）")
    sp_metrics.add_argument("--platform", default="", help="平台（默认 toutiao）")
    sp_metrics.add_argument("--browser-id", default="", help="临时覆盖比特窗口 ID")
    sp_metrics.add_argument("--job-id", default="", help="指定任务 ID")
    sp_metrics.add_argument("--save-db", action="store_true", help="结果写入 studio.db.platform_metrics")
    sp_metrics.add_argument("--no-keep-on-error", action="store_true", help="报错时不保活窗口，立刻关闭")
    sp_metrics.add_argument("--close-after", action="store_true", help="任务完成后立即关闭窗口（默认保活复用）")
    sp_metrics.add_argument("--timeout", type=int, default=180, help="轮询超时秒数")
    sp_metrics.set_defaults(func=cmd_metrics)

    sp_draft = sub.add_parser("draft", help="下发仅存草稿箱任务（硬禁止发布）")
    _add_content_args(sp_draft, default_type="article")
    sp_draft.set_defaults(func=cmd_draft)

    sp_pub = sub.add_parser("publish", help="下发授权直接发布任务（微头条/图文/视频，点击前强制 UNCERTAIN）")
    _add_content_args(sp_pub, default_type="weitoutiao")
    sp_pub.set_defaults(func=cmd_publish)

    sp_step = sub.add_parser("step", help="发送受永久黑名单保护的单步操控指令")
    sp_step.add_argument("--action", choices=["tap", "act", "query", "paste", "hotkey"], required=True)
    sp_step.add_argument("--instruction", default="", help="自然语言指令")
    sp_step.add_argument("--text", default="", help="paste 文本")
    sp_step.add_argument("--keys", default="", help="hotkey 组合键，如 ^l")
    sp_step.add_argument("--job-id", default="", help="指定任务 ID")
    sp_step.add_argument("--out", default="", help="保存执行后截图路径")
    sp_step.add_argument("--timeout", type=int, default=120, help="轮询超时秒数")
    sp_step.set_defaults(func=cmd_step)

    sp_unfreeze = sub.add_parser("unfreeze", help="人工扫码后解冻 NEED_AUTH 账号")
    sp_unfreeze.add_argument("--account", required=True, help="账号 ID 或昵称")
    sp_unfreeze.set_defaults(func=cmd_unfreeze)

    sp_close = sub.add_parser("close-window", help="主动关闭副机当前保活的比特窗口")
    sp_close.add_argument("--account", default="", help="可选：按账号 ID 或昵称解析窗口 ID")
    sp_close.add_argument("--browser-id", default="", help="可选：直接指定比特窗口 ID")
    sp_close.set_defaults(func=cmd_close_window)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
