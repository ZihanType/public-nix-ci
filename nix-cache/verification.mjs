// ADR-0018、ADR-0024。只在首次冻结前选择验收级别，只读重试沿用加密快照。
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const day = ms => Math.floor((ms + 8 * 3600_000) / 86400_000);

export function selectVerification({ now, event, requested, history }) {
  if (requested === 'full') return 'manual';
  if (!history) return 'history';
  if (!history.length) return 'rollout';
  if (event !== 'schedule') return 'regular';
  const covered = new Set(history.filter(run => run.event === 'schedule').map(run => day(Date.parse(run.completedAt))));
  if (covered.has(day(now))) return 'covered';
  return covered.has(day(now)-1) ? 'daily' : 'catchup';
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [requested, file] = process.argv.slice(2);
  if (!['auto','full'].includes(requested)) throw Error('无效验收选项');
  let history;
  if (requested !== 'full') {
    try { history = JSON.parse(readFileSync(file, 'utf8')); }
    catch { console.log('::warning::无法核实验收历史，本次要求完整验收。'); }
  }
  const reason = selectVerification({ now:Date.now(), event:process.env.GITHUB_EVENT_NAME, requested, history });
  const level = ['regular','covered'].includes(reason) ? 'incremental' : 'full';
  const reasons = {manual:'显式要求完整验收',history:'历史记录不可用',rollout:'首次启用或重建后尚未完整验收',
    regular:'日常构建',covered:'今日已有完整验收',daily:'每日首次定时验收',catchup:'补做完整验收'};
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,'本次验收级别为 '+level+'，依据为'+reasons[reason]+'。\n');
  }
  appendFileSync(process.env.GITHUB_OUTPUT, 'level=' + level + '\n');
}
