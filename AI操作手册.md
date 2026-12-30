# 浏览器操控与发布专员 · AI 操作手册

> **职责定位**：主力机 3360 `browser-worker` 的极薄代理工作区。所有重内存浏览器（比特浏览器，纯容器不连 CDP）与 Midscene 视觉操控全部运行在局域网 Windows 副机 **`192.168.110.30:3390`**（单槽互斥，独占桌面）。  
> **已绑定 4 个头条号矩阵**：`tt-01` 老周记账本 / `tt-02` 故纸堆里看人 / `tt-03` 生活实验室Pro / `tt-04` 世界奇闻档案（详见 [config.json](./config.json)）。

---

## 一、授权边界与硬红线

1. **已授权直接发布**：老板已授权 `tt-01` ~ `tt-04` 四个头条号直接发布**微头条 / 图文长文 / 视频**（`publish --push-feishu`），并同步写入飞书表 1 供老板偶尔复盘。
2. **永久绝对黑名单**：严禁一切 `删除 / 彻底删除 / 注销 / 退出登录 / 账号设置 / 修改密码 / 解绑 / 提现 / 充值` 操作（副机代码层永久硬拦截）。
3. **点击发布前强写 `UNCERTAIN`**：遇断电/超时严禁盲目重跑，先拉截图汇报 `chief` 由人工核对后再决定是否 `--force`。
4. **遇 `NEED_AUTH`（扫码/滑块）**：严禁重试或瞎点验证码，副机会自动保持窗口开启 **10 分钟**方便老板用 RustDesk 连进 `192.168.110.30` 原固定 IP 比特窗口直接扫码后再 `unfreeze`。
5. **每日 50 次开窗配额保护（窗口复用与报错保活）**：
   - 同号任务完成后默认保活 **2 分钟**（连续操作零重复开窗）。
   - 任务报错或 `UNCERTAIN` 后默认保活 **5 分钟**（方便本机看截图 + `step` 现场救场，每次 `step` 自动顺延 5 分钟；传 `--no-keep-on-error` 可改为报错即关）。
   - 切到其他账号时会自动先关旧窗再开新窗；也可传 `--close-after` 或主动执行 `close-window` 关窗。

---

## 二、常用命令速查

```powershell
# 1) 检查副机服务、比特浏览器 54345 连通性与磁盘余量
python -X utf8 D:\DSH1\浏览器控制\lan_client.py health

# 2) 拉取副机实时桌面截图
python -X utf8 D:\DSH1\浏览器控制\lan_client.py screenshot --out D:\DSH1\浏览器控制\screenshots\live.jpg

# 3) 只读抓取头条号作品数据并写入 studio.db.platform_metrics
python -X utf8 D:\DSH1\浏览器控制\lan_client.py metrics --account tt-01 --save-db

# 4) 直接发布微头条（支持多图 --media，--push-feishu 自动同步飞书表 1）
python -X utf8 D:\DSH1\浏览器控制\lan_client.py publish --post-id tt-01-20261230-01 --account tt-01 --content-type weitoutiao --body-file "<content.md>" --media "<1.png>" --ai-declared --push-feishu

# 5) 直接发布图文长文 / 视频
python -X utf8 D:\DSH1\浏览器控制\lan_client.py publish --post-id <id> --account tt-02 --content-type article --title "<标题>" --body-file "<content.md>" --ai-declared --push-feishu
python -X utf8 D:\DSH1\浏览器控制\lan_client.py publish --post-id <id> --account tt-03 --content-type video --title "<标题>" --body-file "<简介.md>" --media "<final.mp4>" --ai-declared --push-feishu

# 6) 仅存草稿箱（备用）
python -X utf8 D:\DSH1\浏览器控制\lan_client.py draft --post-id <id> --account tt-01 --content-type weitoutiao --body-file "<content.md>"

# 7) 异常弹窗单步救场 / 主动关窗 / 人工扫码解冻
python -X utf8 D:\DSH1\浏览器控制\lan_client.py step --action tap --instruction "关闭页面中央弹窗右上角的叉号"
python -X utf8 D:\DSH1\浏览器控制\lan_client.py close-window
python -X utf8 D:\DSH1\浏览器控制\lan_client.py unfreeze --account tt-01
```
