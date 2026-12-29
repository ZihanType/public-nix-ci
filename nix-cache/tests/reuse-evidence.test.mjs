import assert from 'node:assert/strict';
import test from 'node:test';
import { copyEvents } from '../reuse-evidence.mjs';
test('只接受已结束复制活动，来源冲突记为未知，保留计划消息',()=>{
  const {line,copies}=copyEvents('37515'), messages=[];
  const path='/nix/store/'+'a'.repeat(32)+'-path';
  const event = data => line('@nix '+JSON.stringify(data),s=>messages.push(s));
  event({action:'msg',msg:'plan\nnext'});
  event({action:'result',msg:'private'});
  assert.deepEqual(messages,['plan','next']);
  event({action:'start',type:100,id:1,fields:[path,'http://127.0.0.1:37515','local']});
  assert.equal(copies[path],undefined);
  event({action:'stop',id:1});
  assert.equal(copies[path],'proxy');
  event({action:'start',type:100,id:2,fields:[path,'https://cache.nixos.org','local']});
  event({action:'stop',id:2});
  assert.equal(copies[path],'unknown');
});

test('按配置端口核对复制来源',()=>{
  const {line,copies}=copyEvents('36366');
  const path='/nix/store/'+'b'.repeat(32)+'-item';
  const event = data => line('@nix '+JSON.stringify(data),()=>{});
  event({action:'start',type:100,id:2,fields:[path,'http://127.0.0.1:36366/','daemon']});
  event({action:'stop',id:2});
  assert.equal(copies[path],'proxy');
});

test('识别 Nix 实际写入本机的 Store URI，忽略远程目标',()=>{
  for (const [destination,source] of [['local://','proxy'],['daemon://','proxy'],['ssh://remote',undefined]]) {
    const {line,copies}=copyEvents('38123');
    const path='/nix/store/'+'a'.repeat(32)+'-item';
    const event = data => line('@nix '+JSON.stringify(data),()=>{});
    event({action:'start',type:100,id:1,fields:[path,'http://127.0.0.1:38123',destination]});
    event({action:'stop',id:1});
    assert.equal(copies[path],source);
  }
});
