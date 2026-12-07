#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
iface=''
for candidate in /sys/class/net/*; do
  name=${candidate##*/}
  [ "$name" != lo ] || continue
  [ -e "$candidate/device" ] || continue
  [ ! -d "$candidate/wireless" ] || continue
  [ "$(cat "$candidate/carrier" 2>/dev/null || echo 0)" = 1 ] || continue
  if [ -n "$iface" ]; then
    # A direct bridge installation has one linked physical Ethernet only.
    # Refuse to announce an ambiguous gateway rather than choosing arbitrarily.
    exit 0
  fi
  iface=$name
done
[ -n "$iface" ] || exit 0
line=$(ip -4 -o addr show dev "$iface" scope global 2>/dev/null | head -n 1 || true)
[ -n "$line" ] || exit 0
address=$(printf '%s\n' "$line" | awk '{print $4}')
ip=${address%/*}
prefix=${address#*/}
mac=$(cat "/sys/class/net/$iface/address")
serial=$(fw_printenv -n serial 2>/dev/null | tr -cd 'A-Za-z0-9._:-' | cut -c1-128 || true)
model=$(sed -n 's/^NAME=//p' /etc/os-release 2>/dev/null | tr -d '"' | tr -cd 'A-Za-z0-9._ -' | cut -c1-128 || true)
json=$(printf '{"service":"saganexus-gateway-discovery-v1","ip":"%s","prefix":%s,"mac":"%s","serial":"%s","model":"%s"}' "$ip" "$prefix" "$mac" "$serial" "$model")
# A limited broadcast is delivered on the Ethernet wire even while the gateway
# and the PC begin in different IPv4 subnets. The bridge verifies the announced
# identity before it exposes a gateway.
printf '%s\n' "$json" | busybox nc -u -w 1 -b 255.255.255.255 8786 2>/dev/null || true
