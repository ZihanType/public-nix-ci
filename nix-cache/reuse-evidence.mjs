// 仅记录 Nix 自身的复制活动。构建器输出、警告和预估的下载计划均不能证明代换成功。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Nix actCopyPath 的前三个字段为路径、源 Store、目标 Store。
function downloadPath({type,fields}) {
  if (type !== 100 || !Array.isArray(fields)) return;
  const [path,source,destination] = fields;
  if (typeof path === 'string' && path.startsWith('/nix/store/') &&
      typeof source === 'string' && /^https?:\/\//.test(source) &&
      ['local','local://','daemon','daemon://','auto',''].includes(destination)) return path;
}

export function copyEvents(port) {
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port)>65535) throw Error('缺少有效的代理端口');
  const proxy = 'http://127.0.0.1:' + port;
  const pending = new Map(), copies = Object.create(null);
  function line(raw, emit, observe) {
    if (!raw.startsWith('@nix ')) return;
    let event;
    try {
      const json = raw.slice(5);
      event = JSON.parse(json);
      // Nix 的 64 位活动编号可能超出 JS 安全整数范围，避免相邻活动合并。
      if (typeof event?.id === 'number' && !Number.isSafeInteger(event.id)) {
        event = JSON.parse(json,(key,value,context)=>key==='id'?context.source:value);
      }
    } catch { observe?.(null); return; }
    if (!event || typeof event.action !== 'string') { observe?.(null); return; }
    if (event.action === 'msg' && typeof event.msg === 'string') {
      for (const message of event.msg.split('\n')) emit(message);
    }
    const path = event.action === 'start' && downloadPath(event);
    observe?.(event,path);
    if (path) {
      const source = event.fields[1];
      pending.set(event.id,{path,kind:source.replace(/\/$/, '') === proxy?'proxy':'external'});
    }
    if (event.action === 'stop' && pending.has(event.id)) {
      const {path,kind} = pending.get(event.id);
      pending.delete(event.id);
      copies[path] = copies[path] && copies[path] !== kind ? 'unknown' : kind;
    }
  }
  return {line,copies};
}

export function reuseEvidence(dir, derivations, {session,port}) {
  const events = copyEvents(port);
  const traversalAtMs = session ? undefined : Date.now();
  let before;
  try {
    // 有会话时由工具 Action 合并本轮基线，避免工作流依赖私有格式或事后重复遍历。
    if (!session) {
      before = execFileSync('nix-store',['--query','--requisites','--include-outputs',...derivations],{encoding:'utf8',maxBuffer:64*1024*1024,
        stdio:['ignore','pipe','inherit']}).split('\n').filter(Boolean);
    }
  } catch { /* 缺失基线时不能把所有路径计作新增 */ }
  const startedAtMs = Date.now();
  return {line:events.line,finish(finishedAtMs,status){
    try {
      writeFileSync(join(dir,'reuse-evidence.json'), JSON.stringify({before,copies:events.copies,traversalAtMs,startedAtMs,finishedAtMs,status}),{mode:0o600});
    } catch { /* 捕获步骤发现缺失时统一告警 */ }
  }};
}
