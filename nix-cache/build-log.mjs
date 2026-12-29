// ADR-0025：按 Nix 活动 ID 计时。并行同名派生分开记录，stop 只表示活动结束。
import { createWriteStream, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';

export function buildLog(dir, source) {
  // 保留原始字节。目的文件写入失败只断开这一支，计划与复用统计仍须读到 EOF。
  const pending = join(dir,'events.pending');
  const raw = createWriteStream(pending,{flags:'wx',mode:0o600});
  const saved = finished(raw).then(()=>true,()=>{
    // 最后一条 pipe 出错时 Node 会暂停源，readline 仍需要继续消费，避免阻塞 Nix。
    source.resume();
    return false;
  });
  source.pipe(raw);

  const activities = [], running = new Map();
  const startedAtMs = Date.now();
  let complete = true;
  function observe(event, download) {
    if (!event) { complete=false; return; }
    const {action,type,id,fields} = event;
    if (!['start','result','stop'].includes(action)) return;
    if (typeof id !== 'string' && !Number.isSafeInteger(id)) { complete=false; return; }

    if (action === 'start') {
      if (running.has(id)) complete=false;
      // actBuild=105。其余活动也要配对，避免把正常结束的辅助活动误报为缺少开始。
      if (type !== 105 && !download) {
        running.set(id,null);
        return;
      }
      const path = download || fields?.[0];
      if (typeof path !== 'string') complete=false;
      const activity = {id,kind:download?'download':'build',path:path??null,
        startedAtMs:Date.now(),finishedAtMs:null,durationMs:null,phases:[]};
      activities.push(activity);
      running.set(id,{activity,start:performance.now()});
      return;
    }

    const current = running.get(id);
    if (action === 'stop') {
      if (!running.delete(id)) {
        complete=false;
        activities.push({id,kind:'unknown',path:null,startedAtMs:null,
          finishedAtMs:Date.now(),durationMs:null,phases:[]});
      } else if (current) {
        current.activity.finishedAtMs = Date.now();
        current.activity.durationMs = Math.round(performance.now()-current.start);
      }
    } else if (current && type === 104) {
      // resSetPhase=104。仅记录构建器主动上报的阶段。
      if (typeof fields?.[0] === 'string') current.activity.phases.push({name:fields[0],atMs:Date.now()});
      else complete=false;
    }
  }

  async function finish(finishedAtMs,success) {
    const rawComplete = await saved;
    if (!success) return;
    if (activities.some(a=>a.durationMs===null)) complete=false;
    try {
      const timing = join(dir,'timing.pending');
      writeFileSync(timing,JSON.stringify({startedAtMs,finishedAtMs,complete,activities}),{mode:0o600,flag:'wx'});
      renameSync(timing,join(dir,'timing.json'));
    } catch { /* 由私有包装脚本报告文件缺失。 */ }
    if (rawComplete) {
      try { renameSync(pending,join(dir,'events.log')); }
      catch { /* 未完整落盘的事件流不能上传。 */ }
    }
    return complete;
  }
  return {observe,finish};
}
