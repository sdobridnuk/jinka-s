// SPDX-FileCopyrightText: Copyright (c) 2026 Serge Dobridnuk
// SPDX-License-Identifier: MIT

using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Web.Script.Serialization;

internal static class JinkaJobHost {
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const uint HANDLE_FLAG_INHERIT = 0x00000001;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint SYNCHRONIZE = 0x00100000;
  const uint WAIT_OBJECT_0 = 0;
  const uint WAIT_TIMEOUT = 0x00000102;
  const uint INFINITE = 0xffffffff;
  const uint CTRL_BREAK_EVENT = 1;
  const uint EVENT_MODIFY_STATE = 0x0002;
  const int JobObjectExtendedLimitInformation = 9;

  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
    public uint cb;
    public string lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars;
    public uint dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string application, StringBuilder command, IntPtr processAttributes,
    IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory,
    ref STARTUPINFO startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateEvent(IntPtr security, bool manualReset, bool initialState, string name);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr OpenEvent(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetEvent(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint groupId);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int type);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);

  static string Quote(string value) {
    if (value.Length > 0 && value.IndexOfAny(new[] { ' ', '\t', '"' }) < 0) return value;
    var text = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in value) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { text.Append('\\', slashes * 2 + 1); text.Append('"'); slashes = 0; continue; }
      text.Append('\\', slashes); slashes = 0; text.Append(c);
    }
    text.Append('\\', slashes * 2); text.Append('"');
    return text.ToString();
  }
  static string EventName(string id) { return "Local\\JinkaJob-" + id; }
  static void Check(bool result, string action) {
    if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), action);
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
    out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernelbase.dll", SetLastError = true)]
  static extern bool CompareObjectHandles(IntPtr first, IntPtr second);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint size, out uint length);
  [StructLayout(LayoutKind.Sequential)] struct ACCOUNTING {
    public long User, Kernel, PeriodUser, PeriodKernel;
    public uint PageFaults, Total, Active, Terminated;
  }
  static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
  static Dictionary<string, object> record;
  static string metadata, stage = "HOST_START", fault = "";
  static void Publish(string state) {
    record["State"] = state;
    record["At"] = DateTime.UtcNow.ToString("o");
    string content = Json.Serialize(record);
    using (var file = new FileStream(metadata + ".jsonl", FileMode.Append, FileAccess.Write, FileShare.Read)) {
      byte[] bytes = Encoding.UTF8.GetBytes(content + "\n");
      file.Write(bytes, 0, bytes.Length); file.Flush(true);
    }
#if JOBHOST_TESTING
    if (fault == "SNAPSHOT_UNAVAILABLE") return;
#endif
    string temp = metadata + ".tmp";
    for (int attempt = 0; attempt < 8; attempt++) {
      try {
        File.WriteAllText(temp, content, new UTF8Encoding(false));
        if (File.Exists(metadata)) File.Replace(temp, metadata, null); else File.Move(temp, metadata);
        return;
      } catch (IOException) { Thread.Sleep(10); }
      catch (UnauthorizedAccessException) { Thread.Sleep(10); }
    }
  }
  static IntPtr NewJob(string name) {
    IntPtr handle = CreateJobObject(IntPtr.Zero, name);
    Check(handle != IntPtr.Zero, "CreateJobObject");
    try {
      var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
      limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      Check(SetInformationJobObject(handle, JobObjectExtendedLimitInformation, ref limits,
        (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))), "SetInformationJobObject");
      return handle;
    } catch { CloseHandle(handle); throw; }
  }
  static uint Active(IntPtr job) {
    int size = Marshal.SizeOf(typeof(ACCOUNTING));
    IntPtr buffer = Marshal.AllocHGlobal(size);
    try {
      uint length;
      Check(QueryInformationJobObject(job, 1, buffer, (uint)size, out length), "QueryInformationJobObject");
      return ((ACCOUNTING)Marshal.PtrToStructure(buffer, typeof(ACCOUNTING))).Active;
    } finally { Marshal.FreeHGlobal(buffer); }
  }
  static bool Empty(IntPtr job) {
    var deadline = Stopwatch.StartNew();
    while (Active(job) != 0) { if (deadline.ElapsedMilliseconds > 5000) return false; Thread.Sleep(10); }
    return true;
  }
  static void TestPoint(string point, IntPtr parent, IntPtr cancel) {
#if JOBHOST_TESTING
    if (fault == point) throw new Win32Exception(5, point);
    if (fault == "pause-" + point) {
      while (!File.Exists(metadata + ".continue") && WaitForSingleObject(parent, 0) == WAIT_TIMEOUT &&
        WaitForSingleObject(cancel, 0) == WAIT_TIMEOUT) Thread.Sleep(10);
    }
#endif
  }
  static int Release(string[] args) {
    IntPtr parent = OpenProcess(0x0040, false, uint.Parse(args[1]));
    if (parent == IntPtr.Zero) return 2;
    IntPtr job = OpenJobObject(0x1f003f, false, EventName(args[3]) + "-Owner");
    if (job == IntPtr.Zero) { CloseHandle(parent); return 0; }
    IntPtr copy = IntPtr.Zero, closing = IntPtr.Zero;
    try {
      IntPtr remote = new IntPtr(long.Parse(args[2]));
      Check(DuplicateHandle(parent, remote, GetCurrentProcess(), out copy, 0, false, 2), "DuplicateHandle");
      if (!CompareObjectHandles(copy, job)) return 3;
      Check(DuplicateHandle(parent, remote, GetCurrentProcess(), out closing, 0, false, 3), "CloseOwnerHandle");
      return 0;
    } finally {
      if (copy != IntPtr.Zero) CloseHandle(copy);
      if (closing != IntPtr.Zero) CloseHandle(closing);
      CloseHandle(job); CloseHandle(parent);
    }
  }
  static int Run(string[] args) {
    if (args.Length != 11) throw new ArgumentException("Invalid run protocol");
    uint parentPid = uint.Parse(args[1]);
    string jobId = args[2], execution = args[3];
    metadata = args[4];
    string cwd = args[5], application = args[6], commandLine = args[7];
    int grace = int.Parse(args[8]);
    fault = args[9];
#if !JOBHOST_TESTING
    if (fault != "") throw new ArgumentException("Test hooks unavailable");
#endif
    record = new Dictionary<string, object> {
      {"ProtocolVersion", 1}, {"ExecutionID", execution}, {"JobID", jobId},
      {"ProcessID", null}, {"ProcessCreatedAt", null}, {"ParentProcessID", parentPid},
      {"HostProcessID", Process.GetCurrentProcess().Id}, {"HostCreatedAt", Process.GetCurrentProcess().StartTime.ToUniversalTime().ToString("o")},
      {"FailureStage", null}, {"ErrorCode", null}, {"NativeErrorCode", null},
      {"TerminationReason", null}, {"CleanupVerified", false}, {"RecoveryRequired", true}, {"ExitCode", null},
      {"OwnerHandle", null}, {"ParentCreatedAt", null}, {"GracefulSignalSent", null}, {"Escalated", false}
    };
    IntPtr parent = IntPtr.Zero, owner = IntPtr.Zero, remoteOwner = IntPtr.Zero;
    IntPtr job = IntPtr.Zero, cancel = IntPtr.Zero, timeout = IntPtr.Zero, heldOwner = IntPtr.Zero;
    PROCESS_INFORMATION child = new PROCESS_INFORMATION();
    bool assigned = false, cleanup = true;
    int result = 125;
    try {
      Directory.CreateDirectory(Path.GetDirectoryName(metadata));
      Publish("CREATED");
      stage = "PARENT_OPEN";
      parent = OpenProcess(SYNCHRONIZE | 0x0040, false, parentPid);
      Check(parent != IntPtr.Zero, "OpenProcess(parent)");
      using (var controller = Process.GetProcessById((int)parentPid)) record["ParentCreatedAt"] = controller.StartTime.ToUniversalTime().ToString("o");
      stage = "JOB_CREATE";
      TestPoint(stage, parent, cancel);
      owner = NewJob(EventName(jobId) + "-Owner");
      Check(DuplicateHandle(GetCurrentProcess(), owner, parent, out remoteOwner, 0, false, 2), "DuplicateHandle(owner)");
      record["OwnerHandle"] = remoteOwner.ToInt64().ToString();
      Publish("STARTING");
      stage = "HOST_ASSIGNMENT";
      Check(AssignProcessToJobObject(owner, GetCurrentProcess()), "AssignProcessToJobObject(host)");
      CloseHandle(owner); owner = IntPtr.Zero;
      job = NewJob(null);
      cancel = CreateEvent(IntPtr.Zero, true, args[10] == "ABORTED", EventName(jobId) + "-Cancel");
      Check(cancel != IntPtr.Zero, "CreateEvent(cancel)");
      timeout = CreateEvent(IntPtr.Zero, true, args[10] == "TIMED_OUT", EventName(jobId) + "-Timeout");
      Check(timeout != IntPtr.Zero, "CreateEvent(timeout)");
      TestPoint("STARTING", parent, cancel);
      if (WaitForSingleObject(parent, 0) == WAIT_OBJECT_0) { record["TerminationReason"] = "CONTROLLER_LOST"; result = 130; }
      else if (WaitForSingleObject(cancel, 0) == WAIT_OBJECT_0 || WaitForSingleObject(timeout, 0) == WAIT_OBJECT_0) {
        record["TerminationReason"] = WaitForSingleObject(timeout, 0) == WAIT_OBJECT_0 ? "TIMED_OUT" : "ABORTED"; result = 130;
      } else {
        var startup = new STARTUPINFO();
        startup.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO)); startup.dwFlags = STARTF_USESTDHANDLES;
        startup.hStdInput = GetStdHandle(-10); startup.hStdOutput = GetStdHandle(-11); startup.hStdError = GetStdHandle(-12);
        Check(SetHandleInformation(startup.hStdInput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit stdin");
        Check(SetHandleInformation(startup.hStdOutput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit stdout");
        Check(SetHandleInformation(startup.hStdError, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "inherit stderr");
        stage = "PROCESS_CREATE";
        Check(CreateProcess(application, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
          CREATE_SUSPENDED | CREATE_NEW_PROCESS_GROUP, IntPtr.Zero, cwd, ref startup, out child), "CreateProcess");
        record["ProcessID"] = child.dwProcessId;
        using (var target = Process.GetProcessById((int)child.dwProcessId)) record["ProcessCreatedAt"] = target.StartTime.ToUniversalTime().ToString("o");
        Publish("STARTING");
        TestPoint("SUSPENDED", parent, cancel);
        stage = "JOB_ASSIGNMENT";
        TestPoint(stage, parent, cancel);
        Check(AssignProcessToJobObject(job, child.hProcess), "AssignProcessToJobObject"); assigned = true;
        Publish("ASSIGNED");
        TestPoint("ASSIGNED", parent, cancel);
        if (WaitForSingleObject(cancel, 0) == WAIT_OBJECT_0 || WaitForSingleObject(timeout, 0) == WAIT_OBJECT_0) {
          record["TerminationReason"] = WaitForSingleObject(timeout, 0) == WAIT_OBJECT_0 ? "TIMED_OUT" : "ABORTED"; result = 130;
        } else {
          stage = "PROCESS_RESUME";
          if (ResumeThread(child.hThread) == 0xffffffff) throw new Win32Exception(Marshal.GetLastWin32Error(), "ResumeThread");
          Publish("RUNNING");
          stage = "PROCESS_WAIT";
          uint done = WaitForMultipleObjects(4, new[] { child.hProcess, parent, cancel, timeout }, false, INFINITE);
          if (done == WAIT_OBJECT_0) {
            uint code; Check(GetExitCodeProcess(child.hProcess, out code), "GetExitCodeProcess");
            result = unchecked((int)code); record["ExitCode"] = code; record["TerminationReason"] = "PROCESS_EXITED";
          } else if (done >= WAIT_OBJECT_0 + 1 && done <= WAIT_OBJECT_0 + 3) {
            record["TerminationReason"] = done == WAIT_OBJECT_0 + 1 ? "CONTROLLER_LOST" : done == WAIT_OBJECT_0 + 3 ? "TIMED_OUT" : "ABORTED";
            Publish("STOPPING");
            record["GracefulSignalSent"] = GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, child.dwProcessId);
            var watch = Stopwatch.StartNew();
            while (Active(job) != 0 && watch.ElapsedMilliseconds < grace) Thread.Sleep(10);
            record["Escalated"] = Active(job) != 0;
            result = 130;
          } else throw new Win32Exception(Marshal.GetLastWin32Error(), "WaitForMultipleObjects");
        }
      }
    } catch (Exception error) {
      record["FailureStage"] = stage;
      record["ErrorCode"] = stage == "JOB_ASSIGNMENT" || stage == "HOST_ASSIGNMENT" ? "JOB_ASSIGNMENT_FAILED" : "START_FAILED";
      record["NativeErrorCode"] = error is Win32Exception ? (object)((Win32Exception)error).NativeErrorCode : null;
      record["TerminationReason"] = record["ErrorCode"]; result = 125;
    } finally {
      try {
        if (record != null) Publish("STOPPING");
        if (child.hProcess != IntPtr.Zero && !assigned) {
          cleanup = TerminateProcess(child.hProcess, 130) && WaitForSingleObject(child.hProcess, 5000) == WAIT_OBJECT_0;
        }
        if (job != IntPtr.Zero) {
          cleanup = TerminateJobObject(job, 130) && Empty(job) && cleanup;
          TestPoint("CLEANUP_VERIFY", parent, cancel);
        }
      } catch { cleanup = false; }
      if (child.hThread != IntPtr.Zero) CloseHandle(child.hThread);
      if (child.hProcess != IntPtr.Zero) CloseHandle(child.hProcess);
      if (cancel != IntPtr.Zero) CloseHandle(cancel);
      if (timeout != IntPtr.Zero) CloseHandle(timeout);
      if (job != IntPtr.Zero) CloseHandle(job);
      if (remoteOwner != IntPtr.Zero && parent != IntPtr.Zero) {
        if (!DuplicateHandle(parent, remoteOwner, GetCurrentProcess(), out heldOwner, 0, false, 3)) cleanup = false;
      }
      if (owner != IntPtr.Zero) CloseHandle(owner);
      if (parent != IntPtr.Zero) CloseHandle(parent);
      if (record != null) {
        record["CleanupVerified"] = cleanup; record["RecoveryRequired"] = !cleanup;
        if (!cleanup) { record["ErrorCode"] = "CLEANUP_FAILED"; record["TerminationReason"] = "RECOVERY_REQUIRED"; }
        try { Publish("EXITED"); } catch { result = 125; }
      }
      // heldOwner is intentionally retained until kernel process teardown: closing it here kills this host before its final return.
    }
    return result;
  }
  static int Main(string[] args) {
    try {
      if (args.Length == 2 && args[0] == "inspect") {
        try { using (var process = Process.GetProcessById(int.Parse(args[1]))) {
          Console.WriteLine(Json.Serialize(new { ProcessID = process.Id,
            CreatedAt = process.StartTime.ToUniversalTime().ToString("o"), Handles = process.HandleCount })); return 0;
        } } catch { return 2; }
      }
      if (args.Length == 1 && args[0] == "probe") { Console.WriteLine("JINKA_JOBHOST/1 " + (IntPtr.Size == 8 ? "x64" : "x86")); return 0; }
      if (args.Length == 4 && args[0] == "release") return Release(args);
      if (args.Length == 3 && args[0] == "signal") {
        IntPtr cancel = OpenEvent(EVENT_MODIFY_STATE, false, EventName(args[1]) + (args[2] == "TIMED_OUT" ? "-Timeout" : "-Cancel"));
        if (cancel == IntPtr.Zero) return 2;
        try { Check(SetEvent(cancel), "SetEvent(cancel)"); return 0; } finally { CloseHandle(cancel); }
      }
      if (args.Length > 0 && args[0] == "run") return Run(args);
      return 125;
    } catch { Console.Error.WriteLine("JINKA_JOB_HOST_PROTOCOL_FAILURE"); return 125; }
  }
}
