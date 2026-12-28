"""只把受控阶段及 HTTP 状态写入日志，不回显真实错误正文、URL、密钥或路径。"""
import json
from pathlib import Path
import re
import sys

STAGES = {
    "scope": "目标和密钥检查", "samples": "生成临时 Store 样本", "init": "空标记及私有性核验",
    "owner": "初始包归属核验", "upload": "样本上传", "backup": "旧记录验签",
    "wait": "等待空标记转为私有", "private": "私有性、匿名拒绝与归属复核",
    "initial": "初始索引核验", "publish": "预备发布", "snapshot": "预备索引核验",
    "scope-delete": "清理范围复核", "delete": "逐版本移除可变元数据", "empty": "核对旧入口消失",
    "rebuild": "独立重建", "schedule": "调度状态核验", "audit": "探针实读及旧层访问核验",
    "list": "完整路径回读",
}


def diagnose():
    log = Path("private.log").read_text(errors="replace")
    stages = [STAGES[s] for s in re.findall(r"^演练阶段 ([a-z-]+)$", log, re.M) if s in STAGES]
    stage = stages[-1] if stages else "启动演练工具"
    statuses = set(re.findall(r"(?:HTTP |status: |Failed\()([45][0-9]{2})\b", log))
    operations = {}
    for name in ("requests", "failed-cli"):
        path = Path(name)
        if path.is_file():
            rows = [json.loads(line) for line in path.read_text().splitlines()]
            operations[name] = rows
            for row in rows:
                status = row.get("status")
                if type(status) is int and 400 <= status <= 599:
                    statuses.add(str(status))
    print(f"演练在「{stage}」阶段失败。")
    if statuses:
        print("观察到的 HTTP 非成功状态为 " + "、".join(sorted(statuses))
              + "。其中可能包含预期的匿名拒绝或缺失检查。")
    with Path("diagnostic.json").open("x") as file:
        json.dump(dict(stages=stages, statuses=sorted(statuses), operations=operations), file)


def progress():
    # 读到阶段信号就提示，不等命令退出。只有固定提示可以通过，详细输出只留在作业内。
    with Path("private.log").open("x") as private:
        for line in sys.stdin:
            private.write(line)
            if line == "演练阶段 wait\n":
                print("本次隔离包目前公开，仅有已核实的固定空标记。等待所有者改为私有，最多 5 分钟。", flush=True)
            elif line == "演练阶段 private\n":
                print("正在复核私有性、匿名拒绝和空标记归属。", flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--progress"]:
        progress()
    else:
        diagnose()
