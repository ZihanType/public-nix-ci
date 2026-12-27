// 仅记录 Nix 自身的复制活动。构建器输出、警告和预估的下载计划均不能证明代换成功。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function copyEvents(port = process.env.NIXCACHE_PORT ?? '37515') {
  const proxy = 'http://127.0.0.1:' + port;
  const pending = new Map(), copies = Object.create(null);
  function line(raw, emit) {
    if (!raw.startsWith('@nix ')) return;
    let event;
    try { event = JSON.parse(raw.slice(5)); } catch { return; }
    if (event.action === 'msg' && typeof event.msg === 'string') {
      for (const message of event.msg.split('\n')) emit(message);
    }
    // Nix actCopyPath 的前三个字段为路径、源 Store、目标 Store。
    if (event.action === 'start' && event.type === 100 && Array.isArray(event.fields)) {
      const [path,source,destination] = event.fields;
      if (typeof path !== 'string' || !path.startsWith('/nix/store/') ||
          !/^https?:\/\//.test(source) || !['local','local://','daemon','daemon://','auto',''].includes(destination)) return;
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

export function reuseEvidence(dir, derivations) {
  const events = copyEvents();
  const session = process.env.NIXCACHE_BUILD_SESSION;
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
