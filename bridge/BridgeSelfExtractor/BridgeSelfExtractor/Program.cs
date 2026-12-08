using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.RegularExpressions;

const string marker = "SAGANEXUS_BRIDGE_PAYLOAD_V1\n";
var logPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
    "SagaNexus", "GatewayBridge", "logs", "saganexus.log");
var start = DateTime.UtcNow;
var dir = Path.Combine(Path.GetTempPath(), "saganexus-bridge-" + Guid.NewGuid().ToString("N"));
if (OperatingSystem.IsWindows()) Console.Title = "SagaNexus V21 - Diagnostico";
Console.WriteLine("SagaNexus V21 | " + logPath);
Console.WriteLine("Fechar esta janela depois da instalacao nao interrompe a bridge.");
WriteLog("INFO", "EXE iniciado");
try
{
    var bytes = await File.ReadAllBytesAsync(Environment.ProcessPath!);
    var mark = Encoding.ASCII.GetBytes(marker);
    var offset = Find(bytes, mark);
    if (offset < 0) throw new InvalidDataException("Payload nao encontrado.");
    Directory.CreateDirectory(dir);
    using var payload = new MemoryStream(bytes, offset + mark.Length, bytes.Length - offset - mark.Length);
    using var archive = new ZipArchive(payload, ZipArchiveMode.Read);
    archive.ExtractToDirectory(dir);
    WriteLog("OK", "Payload extraido");
    var install = Path.Combine(dir, "install.ps1");
    var psi = new ProcessStartInfo("powershell.exe", $"-NoProfile -ExecutionPolicy Bypass -File \"{install}\"")
        { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir };
    using var process = Process.Start(psi) ?? throw new InvalidOperationException("PowerShell nao iniciou.");
    var lines = new HashSet<string>();
    while (!process.HasExited)
    {
        ShowNew(lines);
        await Task.Delay(500);
    }
    Environment.ExitCode = process.ExitCode;
    WriteLog(process.ExitCode == 0 ? "OK" : "ERROR", $"Installer exit={process.ExitCode}");
    ShowNew(lines);
    try { Directory.Delete(dir, true); } catch (Exception error) { WriteLog("WARN", error.Message); }
    if (process.ExitCode != 0)
    {
        Console.WriteLine("Instalacao falhou. Pressione Enter para fechar.");
        if (!Console.IsInputRedirected) Console.ReadLine();
        return;
    }
    while (true)
    {
        ShowNew(lines);
        await Task.Delay(750);
    }
}
catch (Exception error)
{
    Environment.ExitCode = 1;
    WriteLog("FATAL", error.ToString());
    ShowNew(new HashSet<string>());
    if (!Console.IsInputRedirected) { Console.WriteLine("Pressione Enter para fechar."); Console.ReadLine(); }
}
finally
{
    try { Directory.Delete(dir, true); } catch { }
}

void ShowNew(HashSet<string> seen)
{
    try
    {
        // Reopen on each poll so rotation never pins a file handle.
        using var stream = new FileStream(logPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var reader = new StreamReader(stream);
        var current = new HashSet<string>();
        string? line;
        while ((line = reader.ReadLine()) != null)
        {
            var end = line.IndexOf(']');
            if (!line.StartsWith("[") || end < 2 || !DateTime.TryParse(line.Substring(1, end - 1), out var time)
                || time.ToUniversalTime() < start) continue;
            current.Add(line);
            if (seen.Add(line)) Display(line);
        }
        // Retain only lines from the current file after rotation.
        seen.IntersectWith(current);
    }
    catch (IOException) { }
}
void Display(string line)
{
    Console.ForegroundColor = line.Contains("[FATAL]") || line.Contains("[ERROR]") ? ConsoleColor.Red :
        line.Contains("[WARN]") || line.Contains("[RETRY]") ? ConsoleColor.Yellow :
        line.Contains("[OK]") ? ConsoleColor.Green : ConsoleColor.Gray;
    Console.WriteLine(line);
    Console.ResetColor();
}
void WriteLog(string level, string message)
{
    message = Regex.Replace(message, @"(?is)-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----", "[redacted private key]");
    message = Regex.Replace(message, @"(?i)\bBearer\s+\S+|[A-Za-z0-9_-]{43,}", "[redacted]");
    message = Regex.Replace(message, @"(?i)(password|passwd|secret|token|authorization|enrollmentCode|pairingCode|privateKey|apiKey|credential)\s*[""']?\s*[:=]\s*(?:""[^""]*""|'[^']*'|[^\s,;}&]+)", "$1=[redacted]");
    message = Regex.Replace(message, @"(?i)(https?://)[^/\s@]+@", "$1[redacted]@");
    message = Regex.Replace(message, @"[\x00-\x1f\x7f]", " ");
    if (message.Length > 4096) message = message.Substring(0, 4096) + " [truncated]";
    var line = $"[{DateTime.UtcNow:o}] [V21] [EXE] [{level}] {message}";
    using var mutex = new Mutex(false, @"Local\SagaNexusGatewayBridgeLogV21");
    var locked = false;
    try
    {
        try { locked = mutex.WaitOne(5000); } catch (AbandonedMutexException) { locked = true; }
        if (!locked) throw new IOException("Diagnostic log lock timeout");
        Directory.CreateDirectory(Path.GetDirectoryName(logPath)!);
        if (File.Exists(logPath) && new FileInfo(logPath).Length >= 5 * 1024 * 1024)
            File.Move(logPath, logPath + ".1", true);
        File.AppendAllText(logPath, line + Environment.NewLine, new UTF8Encoding(false));
    }
    catch (Exception) { Display(line); Console.Error.WriteLine("Diagnostic log unavailable."); }
    finally { if (locked) mutex.ReleaseMutex(); }
}
static int Find(byte[] source, byte[] pattern)
{
    for (var i = source.Length - pattern.Length - 4; i >= 0; i--)
    {
        if (source[i + pattern.Length] == 0x50 && source[i + pattern.Length + 1] == 0x4b &&
            source.AsSpan(i, pattern.Length).SequenceEqual(pattern)) return i;
    }
    return -1;
}
