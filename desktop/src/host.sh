#!/bin/bash
# Только числовые показатели Linux. Не читаем .env, аргументы процессов и адреса клиентов.
set -eu
export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
cpu() { awk '/^cpu /{printf "%.0f %.0f\n",$2+$3+$4+$5+$6+$7+$8+$9,$5+$6;exit}' /proc/stat; }
read -r t1 i1 < <(cpu)
sleep 0.4
read -r t2 i2 < <(cpu)
usage=null
if (( t2 > t1 )); then usage=$((100 - (i2-i1)*100/(t2-t1))); fi
read -r total avail < <(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{print t,a}' /proc/meminfo)
read -r disk used < <(df -kP / | awk 'NR==2{print $2,$3}')
up=$(cut -d. -f1 /proc/uptime)
printf '{"at":%s000,"cpu":%s,"ram":%s,"available":%s,"disk":%s,"used":%s,"uptime":%s}\n' "$(date +%s)" "$usage" "$total" "$avail" "$disk" "$used" "$up"
