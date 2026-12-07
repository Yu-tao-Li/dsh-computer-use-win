// Native-messaging host for the DSH browser extension (#112), the same
// protocol as host.mjs without needing a Node runtime. The plugin compiles it
// on the user's computer with the .NET Framework compiler that ships with
// Windows (mcp/browser-extension-install.mjs), so no binary is shipped.
//
// The browser starts it and talks over stdio: a 4-byte little-endian length,
// then UTF-8 JSON. It connects to the DSH server's named pipe (one JSON
// message per line); both ends prove they know the secret with an HMAC over
// both fresh nonces, and the server's proof is checked before anything from
// the pipe reaches the extension. While DSH is not running it retries every
// 2 s and says so. Configuration: host-config.json beside the program,
// { pipe, secretFile, extensionDir }. C# 5: the Windows compiler is that old.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class BrowserHost {
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  static readonly object OutLock = new object(), PipeLock = new object();
  static readonly Queue<string> Waiting = new Queue<string>();
  static readonly ManualResetEvent HelloSeen = new ManualResetEvent(false);
  static Stream stdout;
  static string pipeName, secretFile, extensionDir, extensionHello;
  static StreamWriter pipeWriter;
  static volatile bool ready;

  static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "--probe") return 0;
    try {
      string dir = AppDomain.CurrentDomain.BaseDirectory;
      var config = (Dictionary<string, object>)Json.DeserializeObject(File.ReadAllText(Path.Combine(dir, "host-config.json"), Utf8));
      string pipe = (string)config["pipe"];
      const string prefix = @"\\.\pipe\";
      pipeName = pipe.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? pipe.Substring(prefix.Length) : pipe;
      secretFile = (string)config["secretFile"];
      object folder;
      if (config.TryGetValue("extensionDir", out folder)) extensionDir = folder as string;
    } catch (Exception) { return 2; }
    stdout = Console.OpenStandardOutput();
    // No error dialog, ever: the browser starts this program unseen.
    AppDomain.CurrentDomain.UnhandledException += (sender, e) => Environment.Exit(3);
    var reader = new Thread(ReadExtension) { IsBackground = true };
    reader.Start();
    for (;;) {
      try { RunPipe(); } catch (Exception) { }
      Thread.Sleep(2000);
    }
  }

  // stdin: the extension's messages. Its own control messages start with
  // "type" (extension-hello); everything else is DevTools protocol for DSH.
  static void ReadExtension() {
    try { ReadFrames(); } catch (Exception) { }
    Environment.Exit(0);
  }

  static void ReadFrames() {
    var input = Console.OpenStandardInput();
    var head = new byte[4];
    for (;;) {
      if (!ReadExactly(input, head, 4)) Environment.Exit(0);
      int size = BitConverter.ToInt32(head, 0);
      if (size < 0 || size > 64 * 1024 * 1024) Environment.Exit(1);
      var body = new byte[size];
      if (!ReadExactly(input, body, size)) Environment.Exit(0);
      string text = Utf8.GetString(body);
      if (text.StartsWith("{\"type\":", StringComparison.Ordinal)) {
        if (text.StartsWith("{\"type\":\"extension-hello\"", StringComparison.Ordinal)) { extensionHello = text; HelloSeen.Set(); }
        continue;
      }
      lock (PipeLock) {
        if (ready && pipeWriter != null) { try { pipeWriter.Write(text + "\n"); pipeWriter.Flush(); } catch (IOException) { } }
        else Waiting.Enqueue(text);
      }
    }
  }

  static bool ReadExactly(Stream stream, byte[] buffer, int count) {
    int done = 0;
    while (done < count) {
      int got = stream.Read(buffer, done, count - done);
      if (got <= 0) return false;
      done += got;
    }
    return true;
  }

  // The browser closed the port: nothing is left to do.
  static void ToExtension(string text) {
    byte[] body = Utf8.GetBytes(text);
    lock (OutLock) {
      try {
        stdout.Write(BitConverter.GetBytes(body.Length), 0, 4);
        stdout.Write(body, 0, body.Length);
        stdout.Flush();
      } catch (IOException) { Environment.Exit(0); }
    }
  }

  static void State(string state) {
    var message = new Dictionary<string, object> { { "type", "state" }, { "state", state } };
    string version = ShippedVersion();
    if (version != null) message["extensionVersion"] = version;
    ToExtension(Json.Serialize(message));
  }

  static string ShippedVersion() {
    if (string.IsNullOrEmpty(extensionDir)) return null;
    try {
      var manifest = (Dictionary<string, object>)Json.DeserializeObject(File.ReadAllText(Path.Combine(extensionDir, "manifest.json"), Utf8));
      object version;
      return manifest.TryGetValue("version", out version) ? version as string : null;
    } catch (Exception) { return null; }
  }

  // Same as handshakeMac in mcp/browser-extension.mjs: each side signs both
  // nonces, its own last, with its role in front.
  static string Mac(string role, string theirNonce, string ownNonce) {
    using (var hmac = new HMACSHA256(File.ReadAllBytes(secretFile))) {
      byte[] hash = hmac.ComputeHash(Utf8.GetBytes("dsh-wincu-browser\n" + role + "\n" + theirNonce + "\n" + ownNonce));
      return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
    }
  }

  static bool SameMac(string given, string expected) {
    if (given == null || given.Length != expected.Length) return false;
    int diff = 0;
    for (int i = 0; i < given.Length; i++) diff |= given[i] ^ expected[i];
    return diff == 0;
  }

  static string Nonce() {
    var bytes = new byte[32];
    using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
    return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
  }

  // One connection to the server: challenge, both proofs, then lines both ways.
  static void RunPipe() {
    bool wasReady = false;
    try {
      using (var stream = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous)) {
        try { stream.Connect(1000); } catch (TimeoutException) { State("waiting"); return; }
        var lines = new StreamReader(stream, Utf8, false, 65536);
        var writer = new StreamWriter(stream, Utf8, 65536) { AutoFlush = false };
        var challenge = Parse(lines.ReadLine());
        if (challenge == null || (challenge["type"] as string) != "challenge") return;
        string serverNonce = challenge["nonce"] as string;
        // The server gives a host 5 s to answer; the extension says hello at once.
        if (!HelloSeen.WaitOne(4000)) return;
        string nonce = Nonce();
        string hello = "{\"type\":\"hello\",\"nonce\":\"" + nonce + "\",\"mac\":\"" + Mac("host", serverNonce, nonce) +
          "\",\"extension\":" + ExtensionObject() + ",\"hostPid\":" + System.Diagnostics.Process.GetCurrentProcess().Id + "}";
        writer.Write(hello + "\n"); writer.Flush();
        var welcome = Parse(lines.ReadLine());
        if (welcome == null || (welcome["type"] as string) != "welcome" || !SameMac(welcome["mac"] as string, Mac("server", nonce, serverNonce))) return;
        lock (PipeLock) {
          pipeWriter = writer; ready = true; wasReady = true;
          while (Waiting.Count > 0) writer.Write(Waiting.Dequeue() + "\n");
          writer.Flush();
        }
        State("connected");
        for (string line; (line = lines.ReadLine()) != null; ) if (line.Trim().Length > 0) ToExtension(line);
      }
    } catch (IOException) {
    } catch (UnauthorizedAccessException) {
    } finally {
      lock (PipeLock) { ready = false; pipeWriter = null; Waiting.Clear(); }
      if (wasReady) ToExtension("{\"type\":\"reset\"}");
    }
    State("waiting");
  }

  static Dictionary<string, object> Parse(string line) {
    if (line == null) return null;
    try { return Json.DeserializeObject(line) as Dictionary<string, object>; } catch (Exception) { return null; }
  }

  // The extension's hello, minus its "type", is what the server reads as
  // hello.extension (id, version, product, profile).
  static string ExtensionObject() {
    var hello = Parse(extensionHello) ?? new Dictionary<string, object>();
    hello.Remove("type");
    return Json.Serialize(hello);
  }
}
