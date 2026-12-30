/**
 * Midscene 桌面端（@midscene/computer）最小自检脚本。
 * 核心职责：
 * 1. 校验 .env 中的四个必填模型配置是否已填写且非占位符。
 * 2. 初始化本地桌面 agentForComputer()，执行一次无破坏性的只读视觉查询（不误点任何窗口）。
 * 3. 打印查询结果与 HTML 可视化报告目录，并对常见配置/权限错误给出中文排查提示。
 */

import 'dotenv/config';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const REQUIRED_VARS = [
  'MIDSCENE_MODEL_BASE_URL',
  'MIDSCENE_MODEL_API_KEY',
  'MIDSCENE_MODEL_NAME',
  'MIDSCENE_MODEL_FAMILY',
];

function checkEnv() {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) {
    console.error('[错误] 未找到 .env 配置文件。');
    console.error('请先双击运行 1-一键安装Midscene.bat 自动生成 .env，并填写你的模型 API Key。');
    process.exit(1);
  }

  const missing = [];
  for (const key of REQUIRED_VARS) {
    const val = (process.env[key] ?? '').trim();
    if (!val || val.includes('请填写') || val.toLowerCase().includes('your-')) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    console.error('[错误] 以下模型配置未填写或仍是占位符：', missing.join(', '));
    console.error(`请编辑配置文件：${envPath}`);
    console.error('填好 MIDSCENE_MODEL_BASE_URL / API_KEY / NAME / FAMILY 四个字段后再试。');
    process.exit(1);
  }
}

async function main() {
  checkEnv();

  console.log('[1/3] 正在加载 @midscene/computer ...');
  const { agentForComputer } = await import('@midscene/computer');

  console.log('[2/3] 正在连接当前桌面会话 ...');
  const agent = await agentForComputer();

  console.log('[3/3] 正在执行只读视觉自检（不会点击或移动你的鼠标）...');
  console.log(
    `       当前模型：${process.env.MIDSCENE_MODEL_NAME} (family=${process.env.MIDSCENE_MODEL_FAMILY})`,
  );

  const info = await agent.aiQuery('简要描述当前桌面上可见的主要窗口或任务栏状态，返回字符串');

  console.log('\n================ 自检通过 ================');
  console.log('桌面视觉识别结果：');
  console.log(info);
  console.log('\nHTML 可视化回放报告目录：', resolve(process.cwd(), 'midscene_run', 'report'));
  console.log('==========================================\n');
}

main().catch((err) => {
  const msg = err?.message || String(err);
  console.error('\n[自检失败]', msg);
  console.error('\n常见排查方向：');
  console.error('1. 模型参数错误：检查 .env 中 MIDSCENE_MODEL_BASE_URL / API_KEY / NAME 是否可用。');
  console.error('2. 协议家族不匹配：确认 MIDSCENE_MODEL_FAMILY 与模型一致（doubao-seed / qwen3 / gemini）。');
  console.error('3. 截图全黑：确认副机已关闭自动熄屏/锁屏，未接物理显示器时需插 HDMI 显卡欺骗器。');
  console.error('4. 权限问题（UIPI）：后续执行点击时，若比特浏览器以管理员身份运行，终端也需以管理员身份启动。');
  process.exit(1);
});

