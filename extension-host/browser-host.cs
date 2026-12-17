// Native-messaging host for the DSH browser extension (#112), the same
// protocol as host.mjs without needing a Node runtime. The plugin compiles it
// on the user's computer with the .NET Framework compiler that ships with
// Windows (mcp/browser-extension-install.mjs), so no binary is shipped.
//
// The browser starts it and talks over stdio: a 4-byte little-endian length,
// then UTF-8 JSON. It connects to the DSH server's named pipe (one JSON
// message per line); both ends prove they know the secret with an HMAC over
// both fresh nonces, and the server's proof is checked before anything from
// the pipe reaches the extension. While DSH is not running it retries with
// bounded backoff (<= 5 s) and says so. Configuration: host-config.json beside
// the program, { pipe, secretFile, extensionDir }. C# 5: the Windows compiler is that old.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class BrowserHost {
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
  static readonly object OutLock = new object(), PipeLock = new object(), DiagLock = new object(), StateLock = new object();
  static readonly Queue<string> Waiting = new Queue<string>();
  static readonly ManualResetEvent HelloSeen = new ManualResetEvent(false);
  static readonly AutoResetEvent ReconnectNow = new AutoResetEvent(false);
  static readonly Stopwatch Clock = Stopwatch.StartNew();
  static readonly int HostPid = Process.GetCurrentProcess().Id;
  static readonly int BrowserPid = QueryParentProcessId(HostPid);
  static readonly bool IsElevated = QueryIsElevated();
  static readonly string DefaultHostSessionId = "host-" + HostPid.ToString(CultureInfo.InvariantCulture) + "-" + Nonce().Substring(0, 16);
  const int RetryBaseMs = 1000;
  const int RetryMaxMs = 5000;
  const long DiagRepeatIntervalMs = 60000;
  const int HandshakeReadTimeoutMs = 5000;
  const int DiagLogMaxBytes = 16384;
  const int DiagLogKeepLines = 40;
  const int DiagLogMaxLineChars = 512;
  const int MaxToExtensionBytes = 950 * 1024;
  const int MaxFromExtensionBytes = 64 * 1024 * 1024;
  const int MaxHandshakeLineChars = 64 * 1024;
  const int MaxRuntimeLineChars = 4 * 1024 * 1024;
  const int MaxWaitingItems = 64;
  const int MaxWaitingBytes = 2 * 1024 * 1024;
  const long VersionCacheTtlMs = 5000;
  static Stream stdout;
  static string hostDir, pipeName, secretFile, extensionDir;
  static volatile string extensionHello;
  static volatile string activeHostSessionId = DefaultHostSessionId;
  static StreamWriter pipeWriter;
  static volatile bool ready;
  static int waitingBytes;
  static int retryDelayMs = RetryBaseMs;
  static string lastSentStateKey;
  static string lastDiagKey;
  static long lastDiagWriteMs = -DiagRepeatIntervalMs;
  static int suppressedDiagCount;
  static bool wroteUnknownStatus;
  static string cachedShippedVersion;
  static string cachedShippedVersionStatKey;
  static int shuttingDown;

  static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "--probe") return 0;
    hostDir = AppDomain.CurrentDomain.BaseDirectory;
    try { stdout = Console.OpenStandardOutput(); } catch (Exception) { stdout = null; }
    string configPath = Path.Combine(hostDir, "host-config.json");
    try {
      var config = Json.DeserializeObject(File.ReadAllText(configPath, Utf8)) as Dictionary<string, object>;
      if (config == null) throw new FormatException();
      string pipe = GetString(config, "pipe");
      string secret = GetString(config, "secretFile");
      if (string.IsNullOrEmpty(pipe) || string.IsNullOrEmpty(secret)) throw new FormatException();
      const string prefix = @"\\.\pipe\";
      pipeName = pipe.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ? pipe.Substring(prefix.Length) : pipe;
      if (string.IsNullOrEmpty(pipeName)) throw new FormatException();
      secretFile = secret;
      extensionDir = GetString(config, "extensionDir");
    } catch (Exception ex) {
      string errCode; int win32;
      Classify(ex, configPath, out errCode, out win32);
      if (errCode == null) errCode = "EINVAL";
      RecordDiagnostic("waiting", "config", "config_unreadable", errCode, win32);
      if (stdout != null) State("waiting", "config", "config_unreadable", errCode, win32, null);
      return 2;
    }
    if (stdout == null) return 2;
    // No error dialog, ever: the browser starts this program unseen.
    AppDomain.CurrentDomain.UnhandledException += (sender, e) => {
      try { RecordDiagnostic("waiting", "runtime", "host_exception", "EIO", 0); } catch (Exception) { }
      Shutdown(3, true);
    };
    var reader = new Thread(ReadExtension) { IsBackground = true };
    reader.Start();
    for (;;) {
      try { RunPipe(); } catch (Exception) { }
      int currentDelay = Interlocked.CompareExchange(ref retryDelayMs, 0, 0);
      if (currentDelay < RetryBaseMs) currentDelay = RetryBaseMs;
      int nextDelay = Math.Min(currentDelay * 2, RetryMaxMs);
      Interlocked.Exchange(ref retryDelayMs, nextDelay);
      int waitMs = ComputeJitteredDelay(currentDelay);
      ReconnectNow.WaitOne(waitMs);
    }
  }

  static int ComputeJitteredDelay(int baseMs) {
    byte[] rnd = new byte[2];
    using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(rnd);
    double unit = BitConverter.ToUInt16(rnd, 0) / 65535.0;
    int jittered = (int)Math.Round(baseMs * (0.85 + unit * 0.30));
    return Math.Min(RetryMaxMs, Math.Max(250, jittered));
  }

  static void Shutdown(int exitCode, bool keepUnknownStatus) {
    if (Interlocked.Exchange(ref shuttingDown, 1) != 0) return;
    if (!keepUnknownStatus) {
      try {
        lock (DiagLock) {
          if (wroteUnknownStatus && !string.IsNullOrEmpty(hostDir)) {
            string unknownLock = Path.Combine(hostDir, "host-diag-unknown.lock");
            if (WithFileLock(unknownLock, () => ClearOwnUnknownStatus(HostPid))) wroteUnknownStatus = false;
          }
        }
      } catch (Exception) { }
    }
    Environment.Exit(exitCode);
  }

  // stdin: the extension's messages. Its own control messages carry a string
  // "type" (extension-hello, reconnect-now); everything else is DevTools protocol for DSH.
  static void ReadExtension() {
    try { ReadFrames(); } catch (Exception) { }
    Shutdown(0, false);
  }

  static void ReadFrames() {
    var input = Console.OpenStandardInput();
    var head = new byte[4];
    for (;;) {
      if (!ReadExactly(input, head, 4)) Shutdown(0, false);
      uint rawSize = BitConverter.ToUInt32(head, 0);
      if (rawSize > (uint)MaxFromExtensionBytes) {
        RecordDiagnostic("waiting", "runtime", "frame_too_large", "EMSGSIZE", 0);
        State("waiting", "runtime", "frame_too_large", "EMSGSIZE", 0, null);
        Shutdown(1, true);
      }
      int size = (int)rawSize;
      var body = new byte[size];
      if (!ReadExactly(input, body, size)) Shutdown(0, false);
      string text = Utf8.GetString(body);
      if (text.Length <= 65536 && text.IndexOf("\"type\"", StringComparison.Ordinal) >= 0) {
        var ctrl = Parse(text);
        string ctrlType = GetString(ctrl, "type");
        if (!string.IsNullOrEmpty(ctrlType)) {
          if (ctrlType == "extension-hello") {
            extensionHello = text;
            HelloSeen.Set();
          } else if (ctrlType == "reconnect-now") {
            HandleReconnectNow();
          }
          continue;
        }
      }
      bool sentToPipe = false;
      bool overflow = false;
      lock (PipeLock) {
        if (ready && pipeWriter != null) {
          try { pipeWriter.Write(text + "\n"); pipeWriter.Flush(); sentToPipe = true; }
          catch (IOException) { }
        } else {
          int itemBytes = Utf8.GetByteCount(text);
          if (itemBytes > MaxWaitingBytes || Waiting.Count >= MaxWaitingItems || (waitingBytes + itemBytes) > MaxWaitingBytes) {
            overflow = true;
          } else {
            Waiting.Enqueue(text);
            waitingBytes += itemBytes;
            sentToPipe = true;
          }
        }
      }
      if (!sentToPipe && overflow) {
        RecordDiagnostic("waiting", "runtime", "queue_overflow", "EOVERFLOW", 0);
        SendLocalErrorToExtension(text, "HOST_QUEUE_OVERFLOW: DSH pipe disconnected and outbound queue is full");
      }
    }
  }

  static void HandleReconnectNow() {
    Interlocked.Exchange(ref retryDelayMs, RetryBaseMs);
    lock (StateLock) { lastSentStateKey = null; }
    if (ready) {
      ReportConnected(activeHostSessionId);
    } else {
      ReconnectNow.Set();
    }
  }

  static void SendLocalErrorToExtension(string rawJson, string message) {
    if (string.IsNullOrEmpty(rawJson) || rawJson.IndexOf("\"id\"", StringComparison.Ordinal) < 0) return;
    var parsed = Parse(rawJson);
    object idVal;
    if (parsed == null || !parsed.TryGetValue("id", out idVal) || idVal == null) return;
    var err = new Dictionary<string, object> {
      { "id", idVal },
      { "error", new Dictionary<string, object> { { "code", -32000 }, { "message", message } } }
    };
    ToExtension(Json.Serialize(err));
  }

  static void SendDownstreamOversizeErrorToPipe(string rawJson, int byteLength) {
    if (string.IsNullOrEmpty(rawJson) || rawJson.IndexOf("\"id\"", StringComparison.Ordinal) < 0) return;
    var parsed = Parse(rawJson);
    object idVal;
    if (parsed == null || !parsed.TryGetValue("id", out idVal) || idVal == null) return;
    var err = new Dictionary<string, object> {
      { "id", idVal },
      { "error", new Dictionary<string, object> {
          { "code", -32000 },
          { "message", "HOST_FRAME_TOO_LARGE: downstream message (" + byteLength.ToString(CultureInfo.InvariantCulture) + " bytes) exceeds Chromium native messaging limit (" + MaxToExtensionBytes.ToString(CultureInfo.InvariantCulture) + " bytes)" }
        }
      }
    };
    string line = Json.Serialize(err) + "\n";
    lock (PipeLock) {
      if (ready && pipeWriter != null) {
        try { pipeWriter.Write(line); pipeWriter.Flush(); } catch (IOException) { }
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
    if (stdout == null) return;
    byte[] body = Utf8.GetBytes(text);
    if (body.Length > MaxToExtensionBytes) {
      RecordDiagnostic("waiting", "runtime", "frame_too_large", "EMSGSIZE", 0);
      SendDownstreamOversizeErrorToPipe(text, body.Length);
      return;
    }
    lock (OutLock) {
      try {
        stdout.Write(BitConverter.GetBytes(body.Length), 0, 4);
        stdout.Write(body, 0, body.Length);
        stdout.Flush();
      } catch (IOException) { Shutdown(0, false); }
    }
  }

  static void State(string state, string stage, string reason, string errorCode, int win32Error, string hostSessionId) {
    string version = ShippedVersion();
    string sid = !string.IsNullOrEmpty(hostSessionId) ? hostSessionId : (activeHostSessionId ?? DefaultHostSessionId);
    string key = state + "|" + (stage ?? "") + "|" + (reason ?? "") + "|" + (errorCode ?? "") + "|" +
      win32Error.ToString(CultureInfo.InvariantCulture) + "|" + (version ?? "") + "|" + (sid ?? "") + "|" + (IsElevated ? "1" : "0");
    lock (StateLock) {
      if (state == "waiting" && key == lastSentStateKey) return;
      lastSentStateKey = key;
    }
    var message = new Dictionary<string, object> {
      { "type", "state" },
      { "state", state },
      { "hostPid", HostPid },
      { "elevated", IsElevated }
    };
    if (BrowserPid > 0) message["browserPid"] = BrowserPid;
    if (!string.IsNullOrEmpty(sid)) message["hostSessionId"] = sid;
    if (stage != null) message["stage"] = stage;
    if (reason != null) message["reason"] = reason;
    if (errorCode != null) message["errorCode"] = errorCode;
    if (win32Error > 0) message["win32Error"] = win32Error;
    if (version != null) message["extensionVersion"] = version;
    ToExtension(Json.Serialize(message));
  }

  static void ReportConnected(string hostSessionId) {
    Interlocked.Exchange(ref retryDelayMs, RetryBaseMs);
    lock (StateLock) { lastSentStateKey = null; }
    RecordDiagnostic("connected", "connected", null, null, 0);
    State("connected", "connected", null, null, 0, hostSessionId);
  }

  static void ReportWaiting(string stage, string reason, string errorCode, int win32Error) {
    RecordDiagnostic("waiting", stage, reason, errorCode, win32Error);
    State("waiting", stage, reason, errorCode, win32Error, null);
  }

  static string ShippedVersion() {
    if (string.IsNullOrEmpty(extensionDir)) return null;
    try {
      string manifestPath = Path.Combine(extensionDir, "manifest.json");
      var info = new FileInfo(manifestPath);
      if (!info.Exists) {
        cachedShippedVersion = null;
        cachedShippedVersionStatKey = null;
        return null;
      }
      string statKey = info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture) + ":" + info.Length.ToString(CultureInfo.InvariantCulture);
      if (statKey == cachedShippedVersionStatKey) return cachedShippedVersion;
      var manifest = Json.DeserializeObject(File.ReadAllText(manifestPath, Utf8)) as Dictionary<string, object>;
      cachedShippedVersion = GetString(manifest, "version");
      cachedShippedVersionStatKey = statKey;
    } catch (Exception) {
      cachedShippedVersion = null;
      cachedShippedVersionStatKey = null;
    }
    return cachedShippedVersion;
  }

  // Same as handshakeMac in mcp/browser-extension.mjs: each side signs both
  // nonces, its own last, with its role in front.
  static string Mac(byte[] secret, string role, string theirNonce, string ownNonce) {
    using (var hmac = new HMACSHA256(secret)) {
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
    string stage = "connect", reason = "waiting_for_dsh", errorCode = null;
    int win32Error = 0;
    byte[] secretBytes = null;
    try {
      using (var stream = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous)) {
        try {
          stream.Connect(1000);
        } catch (TimeoutException) {
          stage = "connect"; reason = "waiting_for_dsh"; errorCode = "ETIMEDOUT"; win32Error = 0;
          return;
        } catch (UnauthorizedAccessException ex) {
          stage = "connect"; reason = "access_denied";
          Classify(ex, null, out errorCode, out win32Error);
          return;
        } catch (Exception ex) {
          stage = "connect";
          Classify(ex, null, out errorCode, out win32Error);
          reason = win32Error == 5 ? "access_denied" : (win32Error == 2 ? "waiting_for_dsh" : "io_error");
          return;
        }
        stage = "handshake"; reason = "disconnected"; errorCode = null; win32Error = 0;
        var lines = new StreamReader(stream, Utf8, false, 65536);
        var writer = new StreamWriter(stream, Utf8, 65536) { AutoFlush = false };
        bool readTimedOut;
        bool lineTooLong;
        string challengeLine = ReadLineWithTimeout(stream, lines, HandshakeReadTimeoutMs, MaxHandshakeLineChars, out readTimedOut, out lineTooLong);
        if (readTimedOut) {
          reason = "challenge_invalid"; errorCode = "ETIMEDOUT";
          return;
        }
        if (lineTooLong) {
          reason = "challenge_invalid"; errorCode = "EMSGSIZE";
          return;
        }
        if (challengeLine == null) {
          reason = "challenge_invalid";
          return;
        }
        var challenge = Parse(challengeLine);
        if (challenge == null) {
          reason = "challenge_invalid"; errorCode = "EINVAL";
          return;
        }
        string serverNonce = GetString(challenge, "nonce");
        if (GetString(challenge, "type") != "challenge" || string.IsNullOrEmpty(serverNonce)) {
          reason = "challenge_invalid";
          return;
        }
        // The server gives a host 5 s to answer; the extension says hello at once.
        if (!HelloSeen.WaitOne(4000)) {
          reason = "extension_hello_timeout"; errorCode = "ETIMEDOUT";
          return;
        }
        stage = "secret";
        try {
          secretBytes = File.ReadAllBytes(secretFile);
          if (secretBytes == null || secretBytes.Length == 0) {
            reason = "secret_unreadable"; errorCode = "EINVAL"; win32Error = 0;
            return;
          }
        } catch (Exception ex) {
          reason = "secret_unreadable";
          Classify(ex, secretFile, out errorCode, out win32Error);
          return;
        }
        stage = "handshake";
        string nonce = Nonce();
        string hostMac = Mac(secretBytes, "host", serverNonce, nonce);
        string expectedServerMac = Mac(secretBytes, "server", nonce, serverNonce);
        Array.Clear(secretBytes, 0, secretBytes.Length);
        secretBytes = null;
        var helloMap = new Dictionary<string, object> {
          { "type", "hello" },
          { "nonce", nonce },
          { "mac", hostMac },
          { "extension", ExtensionDictionary() },
          { "hostPid", HostPid },
          { "hostSessionId", DefaultHostSessionId }
        };
        if (BrowserPid > 0) helloMap["browserPid"] = BrowserPid;
        writer.Write(Json.Serialize(helloMap) + "\n"); writer.Flush();
        string welcomeLine = ReadLineWithTimeout(stream, lines, HandshakeReadTimeoutMs, MaxHandshakeLineChars, out readTimedOut, out lineTooLong);
        if (readTimedOut) {
          reason = "server_auth_failed"; errorCode = "ETIMEDOUT";
          return;
        }
        if (lineTooLong) {
          reason = "server_auth_failed"; errorCode = "EMSGSIZE";
          return;
        }
        if (welcomeLine == null) {
          reason = "disconnected";
          return;
        }
        var welcome = Parse(welcomeLine);
        if (welcome == null) {
          reason = "server_auth_failed"; errorCode = "EINVAL";
          return;
        }
        string welcomeType = GetString(welcome, "type");
        if (welcomeType == "denied") {
          reason = "auth_denied";
          return;
        }
        if (welcomeType != "welcome" || !SameMac(GetString(welcome, "mac"), expectedServerMac)) {
          reason = "server_auth_failed";
          return;
        }
        string serverSid = GetString(welcome, "hostSessionId");
        string resolvedSid = !string.IsNullOrEmpty(serverSid) ? serverSid.Trim() : null;
        if (!string.IsNullOrEmpty(resolvedSid) && resolvedSid.Length > 128) resolvedSid = resolvedSid.Substring(0, 128);
        activeHostSessionId = !string.IsNullOrEmpty(resolvedSid) ? resolvedSid : DefaultHostSessionId;
        lock (PipeLock) {
          pipeWriter = writer; ready = true; wasReady = true;
          while (Waiting.Count > 0) writer.Write(Waiting.Dequeue() + "\n");
          waitingBytes = 0;
          writer.Flush();
        }
        ReportConnected(activeHostSessionId);
        stage = "runtime"; reason = "disconnected"; errorCode = null; win32Error = 0;
        for (;;) {
          bool runtimeExceeded;
          string line = ReadLineBounded(lines, MaxRuntimeLineChars, out runtimeExceeded);
          if (runtimeExceeded) {
            reason = "frame_too_large"; errorCode = "EMSGSIZE";
            break;
          }
          if (line == null) break;
          if (line.Trim().Length > 0) ToExtension(line);
        }
      }
    } catch (UnauthorizedAccessException ex) {
      Classify(ex, null, out errorCode, out win32Error);
      reason = "access_denied";
    } catch (IOException ex) {
      Classify(ex, null, out errorCode, out win32Error);
      reason = (win32Error == 109 || win32Error == 232 || win32Error == 233) ? "disconnected"
        : (win32Error == 5 ? "access_denied" : "io_error");
    } catch (Exception ex) {
      Classify(ex, null, out errorCode, out win32Error);
      reason = win32Error == 5 ? "access_denied" : "io_error";
    } finally {
      if (secretBytes != null) Array.Clear(secretBytes, 0, secretBytes.Length);
      lock (PipeLock) { ready = false; pipeWriter = null; Waiting.Clear(); waitingBytes = 0; }
      if (wasReady) {
        Interlocked.Exchange(ref retryDelayMs, RetryBaseMs);
        lock (StateLock) { lastSentStateKey = null; }
        ToExtension("{\"type\":\"reset\"}");
      }
      ReportWaiting(stage, reason, errorCode, win32Error);
    }
  }

  static string ReadLineBounded(StreamReader reader, int maxChars, out bool exceeded) {
    exceeded = false;
    var sb = new StringBuilder();
    for (;;) {
      int ch = reader.Read();
      if (ch < 0) return sb.Length == 0 ? null : sb.ToString();
      if (ch == '\n') {
        if (sb.Length > 0 && sb[sb.Length - 1] == '\r') sb.Length--;
        return sb.ToString();
      }
      if (sb.Length >= maxChars) {
        exceeded = true;
        return null;
      }
      sb.Append((char)ch);
    }
  }

  static string ReadLineWithTimeout(Stream stream, StreamReader reader, int timeoutMs, int maxChars, out bool timedOut, out bool exceeded) {
    int expired = 0;
    timedOut = false;
    exceeded = false;
    using (var timer = new Timer(_ => {
      Interlocked.Exchange(ref expired, 1);
      try { stream.Close(); } catch (Exception) { }
    }, null, timeoutMs, Timeout.Infinite)) {
      try {
        return ReadLineBounded(reader, maxChars, out exceeded);
      } catch (Exception) {
        if (Interlocked.CompareExchange(ref expired, 0, 0) != 0) {
          timedOut = true;
          return null;
        }
        throw;
      } finally {
        timer.Change(Timeout.Infinite, Timeout.Infinite);
      }
    }
  }

  static void Classify(Exception ex, string pathHint, out string errorCode, out int win32Error) {
    errorCode = null;
    win32Error = ExtractWin32Error(ex);
    if (pathHint != null && SafeIsDirectory(pathHint)) {
      errorCode = "EISDIR";
      return;
    }
    if (ex is TimeoutException) { errorCode = "ETIMEDOUT"; return; }
    if (win32Error == 5 || ex is UnauthorizedAccessException) {
      errorCode = "EACCES";
      if (win32Error == 0) win32Error = 5;
      return;
    }
    if (win32Error == 2 || win32Error == 3 || ex is FileNotFoundException || ex is DirectoryNotFoundException) {
      errorCode = "ENOENT";
      if (win32Error == 0) win32Error = (ex is DirectoryNotFoundException) ? 3 : 2;
      return;
    }
    if (win32Error == 32 || win32Error == 33 || win32Error == 231) { errorCode = "EBUSY"; return; }
    if (win32Error == 109 || win32Error == 232 || win32Error == 233) { errorCode = "EPIPE"; return; }
    if (ex is ArgumentException || ex is FormatException) { errorCode = "EINVAL"; return; }
    if (ex is IOException) { errorCode = "EIO"; return; }
  }

  static int ExtractWin32Error(Exception ex) {
    for (Exception cur = ex; cur != null; cur = cur.InnerException) {
      var w32 = cur as Win32Exception;
      if (w32 != null && w32.NativeErrorCode > 0 && w32.NativeErrorCode <= 0xFFFF) return w32.NativeErrorCode;
      int hr = Marshal.GetHRForException(cur);
      if ((((uint)hr) & 0xFFFF0000u) == 0x80070000u) {
        int code = hr & 0xFFFF;
        if (code > 0) return code;
      }
    }
    return 0;
  }

  static bool SafeIsDirectory(string path) {
    try { return Directory.Exists(path); } catch (Exception) { return false; }
  }

  // Fail closed: use File.GetAttributes so access errors are never mistaken
  // for a missing file, and refuse reparse points.
  static bool IsSafeWriteTarget(string path, bool mustExist) {
    try {
      return (File.GetAttributes(path) & FileAttributes.ReparsePoint) == 0;
    } catch (FileNotFoundException) {
      return !mustExist;
    } catch (DirectoryNotFoundException) {
      return !mustExist;
    } catch (Exception) {
      return false;
    }
  }

  // Only finite status codes, timestamps and PID enter disk diagnostics; never
  // paths, secrets, nonces, MACs, user agents or raw exception messages.
  // Files are isolated per browser slot so Edge and Chrome never overwrite each other.
  static void RecordDiagnostic(string state, string stage, string reason, string errorCode, int win32Error) {
    if (string.IsNullOrEmpty(hostDir) || !IsSafeWriteTarget(hostDir, true)) return;
    string browser = BrowserLabel();
    string slot = browser ?? "unknown";
    string key = state + "|" + (stage ?? "") + "|" + (reason ?? "") + "|" + (errorCode ?? "") + "|" + win32Error + "|" + slot;
    lock (DiagLock) {
      long now = Clock.ElapsedMilliseconds;
      bool changed = key != lastDiagKey;
      if (!changed && (now - lastDiagWriteMs) < DiagRepeatIntervalMs) {
        suppressedDiagCount++;
        return;
      }
      int repeats = changed ? 0 : suppressedDiagCount;
      suppressedDiagCount = 0;
      lastDiagKey = key;
      lastDiagWriteMs = now;
      int pid = HostPid;
      var entry = new Dictionary<string, object>();
      entry["at"] = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture);
      entry["host"] = "exe";
      entry["pid"] = pid;
      if (BrowserPid > 0) entry["browserPid"] = BrowserPid;
      entry["elevated"] = IsElevated;
      if (browser != null) entry["browser"] = browser;
      entry["state"] = state;
      if (stage != null) entry["stage"] = stage;
      if (reason != null) entry["reason"] = reason;
      if (errorCode != null) entry["errorCode"] = errorCode;
      if (win32Error > 0) entry["win32Error"] = win32Error;
      if (repeats > 0) entry["repeats"] = repeats;
      string json = Json.Serialize(entry);
      string statusPath = Path.Combine(hostDir, "host-status-" + slot + ".json");
      string unknownLock = Path.Combine(hostDir, "host-diag-unknown.lock");
      if (browser == null) {
        if (WithFileLock(unknownLock, () => WriteAtomicText(statusPath, json + "\n"))) wroteUnknownStatus = true;
      } else {
        WriteAtomicText(statusPath, json + "\n");
        if (wroteUnknownStatus && WithFileLock(unknownLock, () => ClearOwnUnknownStatus(pid))) wroteUnknownStatus = false;
      }
      AppendBoundedLog(Path.Combine(hostDir, "host-diagnostics-" + slot + ".log"), Path.Combine(hostDir, "host-diag-" + slot + ".lock"), json);
    }
  }

  static bool WithFileLock(string lockPath, Func<bool> action) {
    for (int attempt = 0; attempt < 3; attempt++) {
      if (TryAcquireRotationLock(lockPath)) {
        try { return action(); }
        finally { try { if (File.Exists(lockPath)) File.Delete(lockPath); } catch (Exception) { } }
      }
      if (attempt < 2) Thread.Sleep(15);
    }
    return false;
  }

  // Returns true once our own unknown status is gone (missing, superseded by
  // another PID, or deleted); returns false on transient access/delete failure
  // so the caller retries on the next transition.
  static bool ClearOwnUnknownStatus(int pid) {
    string unknownPath = Path.Combine(hostDir, "host-status-unknown.json");
    try {
      FileAttributes attrs = File.GetAttributes(unknownPath);
      if ((attrs & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0) return false;
      var data = Parse(File.ReadAllText(unknownPath, Utf8));
      object ownerPid;
      if (data == null || !data.TryGetValue("pid", out ownerPid) || Convert.ToInt32(ownerPid) != pid) return true;
      File.Delete(unknownPath);
      return true;
    } catch (FileNotFoundException) {
      return true;
    } catch (DirectoryNotFoundException) {
      return true;
    } catch (Exception) {
      return false;
    }
  }

  static bool WriteAtomicText(string target, string text) {
    if (!IsSafeWriteTarget(hostDir, true) || !IsSafeWriteTarget(target, false)) return false;
    string tmp = target + "." + Process.GetCurrentProcess().Id + "." + Nonce().Substring(0, 8) + ".tmp";
    try {
      byte[] data = Utf8.GetBytes(text);
      using (var fs = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
        fs.Write(data, 0, data.Length);
        fs.Flush(true);
      }
      for (int attempt = 0; attempt < 3; attempt++) {
        try {
          if (!IsSafeWriteTarget(target, false)) return false;
          if (File.Exists(target)) File.Replace(tmp, target, null, true);
          else File.Move(tmp, target);
          return true;
        } catch (IOException) {
          if (attempt < 2) Thread.Sleep(15);
        } catch (UnauthorizedAccessException) {
          if (attempt < 2) Thread.Sleep(15);
        }
      }
      return false;
    } catch (Exception) {
      return false;
    } finally {
      try { if (File.Exists(tmp)) File.Delete(tmp); } catch (Exception) { }
    }
  }

  static bool TryAcquireRotationLock(string lockPath) {
    if (!IsSafeWriteTarget(lockPath, false)) return false;
    for (int i = 0; i < 2; i++) {
      try {
        using (var fs = new FileStream(lockPath, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
          byte[] b = Utf8.GetBytes(Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
          fs.Write(b, 0, b.Length);
        }
        return true;
      } catch (IOException) {
        try {
          if (IsSafeWriteTarget(lockPath, true) && (DateTime.UtcNow - File.GetLastWriteTimeUtc(lockPath)).TotalSeconds > 10) {
            File.Delete(lockPath);
            continue;
          }
        } catch (Exception) { }
        return false;
      } catch (Exception) { return false; }
    }
    return false;
  }

  static void AppendBoundedLog(string logPath, string lockPath, string line) {
    if (!IsSafeWriteTarget(hostDir, true) || !IsSafeWriteTarget(logPath, false)) return;
    try {
      if (File.Exists(logPath) && new FileInfo(logPath).Length >= DiagLogMaxBytes) {
        if (!TryAcquireRotationLock(lockPath)) return;
        try {
          var kept = new List<string>(DiagLogKeepLines);
          if (IsSafeWriteTarget(logPath, true)) {
            string tail = "";
            using (var fs = new FileStream(logPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
              long start = Math.Max(0, fs.Length - DiagLogMaxBytes);
              int toRead = (int)Math.Min(DiagLogMaxBytes, fs.Length - start);
              fs.Seek(start, SeekOrigin.Begin);
              var buf = new byte[toRead];
              int offset = 0;
              while (offset < toRead) {
                int got = fs.Read(buf, offset, toRead - offset);
                if (got <= 0) break;
                offset += got;
              }
              tail = Utf8.GetString(buf, 0, offset);
              if (start > 0) {
                int nl = tail.IndexOf('\n');
                tail = nl < 0 ? "" : tail.Substring(nl + 1);
              }
            }
            string[] existing = tail.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < existing.Length; i++) {
              string item = existing[i];
              if (item.Length <= DiagLogMaxLineChars && item.StartsWith("{\"at\":", StringComparison.Ordinal) && Parse(item) != null) {
                kept.Add(item);
              }
            }
            if (kept.Count >= DiagLogKeepLines) kept.RemoveRange(0, kept.Count - (DiagLogKeepLines - 1));
          }
          kept.Add(line);
          WriteAtomicText(logPath, string.Join("\n", kept.ToArray()) + "\n");
        } finally {
          try { if (File.Exists(lockPath)) File.Delete(lockPath); } catch (Exception) { }
        }
        return;
      }
      byte[] payload = Utf8.GetBytes(line + "\n");
      using (var fs = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)) {
        fs.Write(payload, 0, payload.Length);
      }
    } catch (Exception) { }
  }

  static Dictionary<string, object> Parse(string line) {
    if (line == null) return null;
    try { return Json.DeserializeObject(line) as Dictionary<string, object>; } catch (Exception) { return null; }
  }

  static string GetString(Dictionary<string, object> map, string key) {
    object value;
    return map != null && map.TryGetValue(key, out value) ? value as string : null;
  }

  static string BrowserLabel() {
    var hello = Parse(extensionHello);
    string product = GetString(hello, "product");
    if (string.IsNullOrEmpty(product)) return null;
    if (product.StartsWith("Edge", StringComparison.Ordinal) || product.StartsWith("Edg/", StringComparison.Ordinal)) return "edge";
    if (product.StartsWith("Brave", StringComparison.Ordinal)) return "brave";
    if (product.StartsWith("Chromium", StringComparison.Ordinal)) return "chromium";
    if (product.StartsWith("Chrome", StringComparison.Ordinal)) return "chrome";
    if (product.StartsWith("Firefox", StringComparison.OrdinalIgnoreCase)) return "firefox";
    return null;
  }

  // The extension's hello, minus its "type", is what the server reads as
  // hello.extension (id, version, product, profile).
  static Dictionary<string, object> ExtensionDictionary() {
    var hello = Parse(extensionHello) ?? new Dictionary<string, object>();
    hello.Remove("type");
    return hello;
  }

  static bool QueryIsElevated() {
    try {
      using (var identity = WindowsIdentity.GetCurrent()) {
        if (identity == null) return false;
        return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
      }
    } catch (Exception) {
      return false;
    }
  }

  static int QueryParentProcessId(int childPid) {
    if (childPid <= 0) return 0;
    IntPtr snap = IntPtr.Zero;
    try {
      snap = CreateToolhelp32Snapshot(0x00000002u, 0u);
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;
      var entry = new PROCESSENTRY32();
      entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32First(snap, ref entry)) {
        do {
          if (entry.th32ProcessID == (uint)childPid) {
            return entry.th32ParentProcessID > 0 && entry.th32ParentProcessID <= (uint)int.MaxValue
              ? (int)entry.th32ParentProcessID
              : 0;
          }
          entry.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
        } while (Process32Next(snap, ref entry));
      }
      return 0;
    } catch (Exception) {
      return 0;
    } finally {
      if (snap != IntPtr.Zero && snap != new IntPtr(-1)) CloseHandle(snap);
    }
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", EntryPoint = "Process32FirstW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32First(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", EntryPoint = "Process32NextW", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool Process32Next(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
}
