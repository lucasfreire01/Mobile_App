import importlib.util
import unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location("route_up", Path(__file__).resolve().parents[1] / "cloudconnexa_host_route_up.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class TestRoutes(unittest.TestCase):
    def test_multiple_gateways_dynamic_interface(self):
        env = {"dev": "tun7", "ifconfig_local": "100.96.1.34", "route_vpn_gateway": "100.96.1.33",
               "route_network_1": "10.200.0.2", "route_netmask_1": "255.255.255.255",
               "route_network_2": "10.200.0.53", "route_netmask_2": "255.255.255.255",
               "route_network_3": "100.96.0.0", "route_netmask_3": "255.224.0.0",
               "route_network_4": "10.200.0.0", "route_netmask_4": "255.255.255.0"}
        result = mod.commands(env)
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0], ["/usr/sbin/ip", "-4", "route", "replace", "10.200.0.2/32", "via", "100.96.1.33", "dev", "tun7", "src", "100.96.1.34"])
        self.assertEqual(result[1][4], "10.200.0.53/32")
    def test_invalid_device(self):
        with self.assertRaises(ValueError):
            mod.commands({"dev": "bad device"})
    def test_no_management_routes(self):
        self.assertEqual(mod.commands({"dev": "tun9", "ifconfig_local": "100.96.1.34", "route_vpn_gateway": "100.96.1.33"}), [])
