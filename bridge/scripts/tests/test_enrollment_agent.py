"""Regression checks for the BusyBox-compatible enrollment agent."""

import subprocess
import unittest
from pathlib import Path


AGENT = Path(__file__).resolve().parents[3] / "backend/scripts/gateway_enrollment_agent.sh"
INSTALLER = Path(__file__).resolve().parents[1] / "browan_package/install.sh"


class EnrollmentAgentTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.agent = AGENT.read_text()
        cls.installer = INSTALLER.read_text()

    def test_shell_syntax(self):
        for path in (AGENT, INSTALLER):
            result = subprocess.run(["sh", "-n", str(path)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_uses_firmware_primitives(self):
        for forbidden in ("curl", "jq", "ssh-keygen"):
            self.assertNotIn(forbidden, self.agent)
            self.assertNotIn(forbidden, self.installer)
        self.assertIn("wget --ca-certificate=", self.agent)
        self.assertNotIn("busybox wget", self.agent)
        self.assertIn("openssl dgst -sha256 -binary", self.agent)
        self.assertIn("busybox --list", self.installer)

    def test_preserves_identity_and_response_validation(self):
        self.assertIn("ssh_host_ed25519_key.pub", self.agent)
        self.assertIn("sshHostKeyFingerprint", self.agent)
        self.assertIn("json_number()", self.agent)
        self.assertIn("json_string()", self.agent)
        self.assertIn("case \"$format\" in openvpn)", self.agent)
        self.assertIn("contentBase64", self.agent)

    def test_preserves_retry_and_rollback(self):
        for marker in (
            "trap cleanup EXIT",
            "previous-client.conf",
            "previous-mgmtip",
            "vpn.client.vpn_enable",
            "enrollment/complete",
            "if [ \"$connected\" -ne 1 ]; then",
            'rm -f "$CONFIG"',
        ):
            self.assertIn(marker, self.agent)


if __name__ == "__main__":
    unittest.main()
