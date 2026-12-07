#!/usr/bin/python3
"""Bind only pushed management routes to the authorized OpenVPN host connector."""
import ipaddress
import os
import re
import subprocess


def commands(env, management_cidr="10.200.0.0/24"):
    network = ipaddress.IPv4Network(management_cidr)
    dev = env.get("dev", "")
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,15}", dev):
        raise ValueError("Invalid OpenVPN device")
    source = ipaddress.IPv4Address(env["ifconfig_local"])
    vpn_gateway = ipaddress.IPv4Address(env["route_vpn_gateway"])
    result = []
    for key, value in sorted(env.items()):
        match = re.fullmatch(r"route_network_([0-9]+)", key)
        if not match:
            continue
        index = match.group(1)
        route = ipaddress.IPv4Network((value, env.get("route_netmask_" + index, "255.255.255.255")), strict=False)
        if route.prefixlen != 32 or not route.subnet_of(network):
            continue
        gateway = ipaddress.IPv4Address(env.get("route_gateway_" + index, str(vpn_gateway)))
        if gateway != vpn_gateway:
            raise ValueError("Unexpected route gateway")
        result.append(["/usr/sbin/ip", "-4", "route", "replace", str(route), "via", str(gateway), "dev", dev, "src", str(source)])
    return result


if __name__ == "__main__":
    for command in commands(os.environ):
        subprocess.run(command, check=True)
        print("CloudConnexa management route bound:", command[4], flush=True)
