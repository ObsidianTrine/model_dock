#!/bin/sh
# ModelDock — 停止 dev 沙箱网关实例（run_dev.sh 起的那个）。
# 用法：scripts/sandbox/stop_dev.sh [port]（默认沙箱 ~/.modeldock-dev、默认端口 8890）
#   scripts/sandbox/stop_dev.sh                                   停默认沙箱的 8890 实例
#   scripts/sandbox/stop_dev.sh 18990                             停指定端口（沙箱仍为默认）
#   MODELRDOCK_FAKE_HOME=/tmp/modeldock-test scripts/sandbox/stop_dev.sh 18990
set -e
# 脚本位于 scripts/，仓库根是其上一级：probe 脚本与 src/cli.ts 均按仓库根锚定，任意目录可调用
cd "$(dirname "$0")/../.."

# dev 沙箱：整个 home 重定向到 ~/.modeldock-dev（与生产 ~/.modeldock、8687 互不影响）
export MODELRDOCK_FAKE_HOME="${MODELRDOCK_FAKE_HOME:-$HOME/.modeldock-dev}"

# 红线：8687 是生产实例端口，本脚本不得触碰
if [ "$1" = "8687" ]; then
  echo "✗ 8687 是生产实例端口，禁止用本脚本停止。确需停止生产实例（用户本人操作）："
  echo "  npx tsx src/cli.ts gateway stop"
  exit 1
fi

PORT="${1:-8890}"
GATEWAY_JSON="$MODELRDOCK_FAKE_HOME/.modeldock/gateway.json"
echo "▶ 停止 dev 网关（端口 $PORT，沙箱 $MODELRDOCK_FAKE_HOME）"

if [ ! -d "$MODELRDOCK_FAKE_HOME" ]; then
  echo "✗ 沙箱目录不存在: $MODELRDOCK_FAKE_HOME（从未启动过 dev 实例，或 MODELRDOCK_FAKE_HOME 配错）"
  exit 0
fi
if [ ! -f "$GATEWAY_JSON" ]; then
  echo "✗ 沙箱中没有 gateway.json: $GATEWAY_JSON（dev 实例从未成功启动，或已被手动删除）"
  exit 0
fi

# 存活探测与 run_dev.sh 同源（pid 存活 + health + started_at 三重校验），不活 → 无输出
PROBE="$(node scripts/devtools/dev-instance-probe.mjs "$GATEWAY_JSON" 2>/dev/null || true)"
if [ -z "$PROBE" ]; then
  echo "✗ 沙箱中没有运行中的网关实例"
  # probe 未过但状态文件还在：多半实例已死或健康校验未过，给出可操作线索
  STATE="$(node -e "const s=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));console.log(s.pid,s.port)" "$GATEWAY_JSON" 2>/dev/null || true)"
  if [ -n "$STATE" ]; then
    SPID="${STATE%% *}"; SPORT="${STATE##* }"
    if ps -p "$SPID" >/dev/null 2>&1; then
      echo "  状态文件 pid=$SPID 仍在运行但 health 校验未过（实例卡死，或真实端口是 $SPORT 而非 $PORT）"
    else
      echo "  状态文件 pid=$SPID 已退出（陈旧状态文件）"
    fi
    echo "  卡死直接杀: kill $SPID ；端口不符改用: scripts/sandbox/stop_dev.sh $SPORT"
  fi
  exit 0
fi

OLD_PORT="$(printf '%s\n' "$PROBE" | cut -d' ' -f1)"
OLD_PID="$(printf '%s\n' "$PROBE" | cut -d' ' -f2)"
OLD_STARTED="$(printf '%s\n' "$PROBE" | cut -d' ' -f3)"

if [ "$OLD_PORT" != "$PORT" ]; then
  echo "✗ 端口不匹配：请求停止 $PORT，沙箱实例跑在 $OLD_PORT（pid $OLD_PID，$OLD_STARTED 启动）"
  echo "  停它请用: scripts/sandbox/stop_dev.sh $OLD_PORT"
  exit 1
fi

# 子进程要在动手前登记：unix 上父进程死后孤儿被 init/launchd 收养，届时 pgrep -P 查无
CHILD_PIDS="$(pgrep -P "$OLD_PID" 2>/dev/null || true)"

echo "▶ 停止网关（pid $OLD_PID，端口 $OLD_PORT）：CLI 优雅停，失败则 SIGTERM / SIGKILL 逐级强杀"
# gateway stop 按 sandbox 的 gateway.json 寻址（不收 --port，见 src/cli/index.ts）；FAKE_HOME 已导出，子进程继承
if ! npx tsx src/cli.ts gateway stop; then
  echo "✗ CLI 停止命令失败，转强杀"
fi

# 等退出（至多 5s），仍在则逐级强杀
i=0
while [ "$i" -lt 10 ] && ps -p "$OLD_PID" >/dev/null 2>&1; do sleep 0.5; i=$((i + 1)); done
if ps -p "$OLD_PID" >/dev/null 2>&1; then
  kill "$OLD_PID" 2>/dev/null || true
  i=0
  while [ "$i" -lt 4 ] && ps -p "$OLD_PID" >/dev/null 2>&1; do sleep 0.5; i=$((i + 1)); done
fi
if ps -p "$OLD_PID" >/dev/null 2>&1; then
  kill -9 "$OLD_PID" 2>/dev/null || true
  sleep 1
fi
if ps -p "$OLD_PID" >/dev/null 2>&1; then
  echo "✗ 无法停止 pid=$OLD_PID，请手动检查: ps -p $OLD_PID"
  exit 1
fi

# 收尾：网关自己的子进程（kill -9 前逐个复核命令行确实是本程序——防 pid 复用误杀无辜；
# 大小写双拼覆盖 SEA 产物名 modeldock 与 tsx 仓检路径 model_dock）
for cpid in $CHILD_PIDS; do
  if ps -p "$cpid" -o command= 2>/dev/null | grep -qi -e modeldock -e model_dock; then
    kill -9 "$cpid" 2>/dev/null || true
  else
    echo "  跳过 pid $cpid：已退出或非 modeldock 进程，不强杀"
  fi
done
# tsx watch 父进程是网关的父、不随子退出（还会随下次改码拉起新实例）；多实例是常态，
# pkill 必须锚定端口——只清本实例，不碰生产 8687 与其他沙箱
if command -v pkill >/dev/null 2>&1; then
  pkill -f "src/cli.ts gateway start --port $OLD_PORT( |$)" 2>/dev/null || true
fi

# 端口释放确认（TCP 级）
if node -e "const n=require('net');const s=n.connect(Number(process.argv[1]),'127.0.0.1');s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),1500)" "$OLD_PORT"; then
  echo "✗ 端口 $OLD_PORT 仍被其他进程占用，可用 lsof -nP -iTCP:$OLD_PORT -sTCP:LISTEN 查明"
else
  echo "✓ 端口 $OLD_PORT 已释放"
fi

echo "✓ Dev 实例已停止（沙箱 $MODELRDOCK_FAKE_HOME，pid $OLD_PID，端口 $OLD_PORT）"
echo "  重新启动: scripts/sandbox/run_dev.sh"
