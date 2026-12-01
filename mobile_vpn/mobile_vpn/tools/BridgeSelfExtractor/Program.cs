using System.Diagnostics;
using System.IO.Compression;
using System.Text;
const string marker = "SAGANEXUS_BRIDGE_PAYLOAD_V1\n";
var exe = Environment.ProcessPath!;
var bytes = await File.ReadAllBytesAsync(exe);
var mark = Encoding.ASCII.GetBytes(marker);
var offset = Find(bytes, mark);
if (offset < 0) throw new InvalidDataException("Payload não encontrado.");
var dir = Path.Combine(Path.GetTempPath(), "saganexus-bridge-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(dir);
try {
  using var payload = new MemoryStream(bytes, offset + mark.Length, bytes.Length - offset - mark.Length);
  using var archive = new ZipArchive(payload, ZipArchiveMode.Read);
  archive.ExtractToDirectory(dir);
  var install = Path.Combine(dir, "install.ps1");
  var psi = new ProcessStartInfo("powershell.exe", $"-NoProfile -ExecutionPolicy Bypass -File \"{install}\"") { UseShellExecute = true, Verb = "runas", WorkingDirectory = dir };
  using var process = Process.Start(psi)!;
  process.WaitForExit(); Environment.ExitCode = process.ExitCode;
} finally { try { Directory.Delete(dir, true); } catch { } }
static int Find(byte[] source, byte[] pattern) { for (var i=0;i<=source.Length-pattern.Length;i++) { var ok=true; for(var j=0;j<pattern.Length;j++) if(source[i+j]!=pattern[j]) {ok=false;break;} if(ok)return i;} return -1; }
