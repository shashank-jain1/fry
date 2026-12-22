// Keys and the mouse, and noticing the user's own.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;

static class Input {
  /// On every event Fry makes, so its own are never taken for the user's.
  const uint MINE = 0x46525921;

  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public int data; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern short VkKeyScan(char c);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [StructLayout(LayoutKind.Sequential)] struct KBDLL { public uint vk, scan, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MSLL { public POINT pt; public uint data, flags, time; public IntPtr extra; }

  static readonly Dictionary<string, ushort> keys = new Dictionary<string, ushort> {
    { "return", 0x0D }, { "enter", 0x0D }, { "tab", 0x09 }, { "escape", 0x1B }, { "esc", 0x1B }, { "backspace", 0x08 }, { "delete", 0x2E }, { "forwarddelete", 0x2E }, { "home", 0x24 }, { "end", 0x23 }, { "left", 0x25 }, { "up", 0x26 }, { "right", 0x27 }, { "down", 0x28 },
    { "pageup", 0x21 }, { "pagedown", 0x22 }, { "insert", 0x2D }, { "space", 0x20 }, { "menu", 0x5D }, { "printscreen", 0x2C }, { "capslock", 0x14 },
    { "plus", 0xBB }, { "minus", 0xBD }, { "comma", 0xBC }, { "period", 0xBE },
  };
  static readonly Dictionary<string, ushort> modifiers = new Dictionary<string, ushort> { { "ctrl", 0x11 }, { "control", 0x11 }, { "shift", 0x10 }, { "alt", 0x12 }, { "option", 0x12 }, { "win", 0x5B }, { "super", 0x5B }, { "meta", 0x5B }, { "cmd", 0x5B }, { "command", 0x5B } };
  static readonly HashSet<ushort> extended = new HashSet<ushort> { 0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5D, 0x2C };

  static INPUT Key(ushort vk, bool up) {
    return new INPUT { type = 1, u = new UNION { key = new KEYBDINPUT { vk = vk, scan = (ushort)MapVirtualKey(vk, 0), flags = (up ? 2u : 0) | (extended.Contains(vk) ? 1u : 0), extra = (IntPtr)MINE } } };
  }

  static void Send(List<INPUT> list) {
    if (list.Count == 0) return;
    if (SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT))) != list.Count) throw new Fail("Windows did not let Fry use the keyboard or mouse there. An app that runs as administrator takes input only from the user.");
  }

  public static void TapAlt() { try { Send(new List<INPUT> { Key(0x12, false), Key(0x12, true) }); } catch (Fail) { } }

  public static void Combo(string combo, int repeat) {
    var parts = combo.Split('+').Select(p => p.Trim()).ToList();
    // "ctrl++" ends in the plus key.
    if (combo.EndsWith("++")) parts = parts.Where(p => p.Length > 0).Concat(new[] { "plus" }).ToList();
    var held = new List<ushort>();
    foreach (var p in parts.Take(parts.Count - 1)) {
      ushort m;
      if (!modifiers.TryGetValue(p.ToLowerInvariant(), out m)) throw new Fail("\"" + p + "\" is not a key to hold.");
      held.Add(m);
    }
    string last = parts[parts.Count - 1];
    ushort vk;
    int f;
    if (keys.TryGetValue(last.ToLowerInvariant().Replace("_", ""), out vk)) { }
    else if (modifiers.TryGetValue(last.ToLowerInvariant(), out vk)) { }
    else if ((last[0] == 'F' || last[0] == 'f') && int.TryParse(last.Substring(1), out f) && f >= 1 && f <= 24) vk = (ushort)(0x6F + f);
    else if (last.Length == 1) {
      short s = VkKeyScan(char.ToLowerInvariant(last[0]));
      if (s == -1) throw new Fail("There is no key for \"" + last + "\" on this keyboard.");
      vk = (ushort)(s & 0xFF);
      if ((s & 0x100) != 0 && !held.Contains(0x10)) held.Add(0x10);
    } else throw new Fail("Unknown key \"" + last + "\".");
    var list = new List<INPUT>();
    foreach (var m in held) list.Add(Key(m, false));
    for (int i = 0; i < Math.Max(1, Math.Min(repeat, 50)); i++) { list.Add(Key(vk, false)); list.Add(Key(vk, true)); }
    for (int i = held.Count - 1; i >= 0; i--) list.Add(Key(held[i], true));
    Send(list);
  }

  public static void Text(string text) {
    var list = new List<INPUT>();
    foreach (char c in text.Replace("\r\n", "\n")) {
      if (c == '\n') { list.Add(Key(0x0D, false)); list.Add(Key(0x0D, true)); }
      else if (c == '\t') { list.Add(Key(0x09, false)); list.Add(Key(0x09, true)); }
      else foreach (uint up in new uint[] { 0, 2 }) list.Add(new INPUT { type = 1, u = new UNION { key = new KEYBDINPUT { vk = 0, scan = c, flags = 4 | up, extra = (IntPtr)MINE } } });
      // In pieces: an app that is slow to read them loses keys from a long queue.
      if (list.Count >= 80) { Send(list); list.Clear(); Thread.Sleep(8); }
    }
    Send(list);
  }

  static INPUT Mouse(uint flags, int x, int y, int data) { return new INPUT { type = 0, u = new UNION { mouse = new MOUSEINPUT { dx = x, dy = y, data = data, flags = flags, extra = (IntPtr)MINE } } }; }

  static INPUT MoveTo(int x, int y) {
    int left = Native.GetSystemMetrics(76), top = Native.GetSystemMetrics(77), w = Native.GetSystemMetrics(78), h = Native.GetSystemMetrics(79);
    return Mouse(0x0001 | 0x8000 | 0x4000, (int)Math.Round((x - left) * 65535.0 / Math.Max(1, w - 1)), (int)Math.Round((y - top) * 65535.0 / Math.Max(1, h - 1)), 0);
  }

  public static void Click(int x, int y, string button, bool twice) {
    uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u;
    var list = new List<INPUT> { MoveTo(x, y) };
    for (int i = 0; i < (twice ? 2 : 1); i++) { list.Add(Mouse(down, 0, 0, 0)); list.Add(Mouse(down << 1, 0, 0, 0)); }
    Send(list);
  }

  public static void Wheel(int x, int y, int lines) { Send(new List<INPUT> { MoveTo(x, y), Mouse(0x0800, 0, 0, -120 * lines) }); }

  // ── the user's own keys and mouse ─────────────────────────────────

  static Native.HookProc keyHook, mouseHook;
  static volatile bool watching;
  static double lastSent;
  static POINT lastAt;
  static bool haveAt;

  /// Called on the thread with the message loop.
  public static bool StartWatching() {
    if (keyHook != null) return true;
    keyHook = delegate(int code, IntPtr w, IntPtr l) {
      if (code >= 0 && watching) {
        var k = (KBDLL)Marshal.PtrToStructure(l, typeof(KBDLL));
        // Letting go of a key is not starting to use it.
        if ((uint)k.extra.ToInt64() != MINE && (k.flags & 0x80) == 0) Noticed();
      }
      return Native.CallNextHookEx(IntPtr.Zero, code, w, l);
    };
    mouseHook = delegate(int code, IntPtr w, IntPtr l) {
      if (code >= 0 && watching) {
        var m = (MSLL)Marshal.PtrToStructure(l, typeof(MSLL));
        if ((uint)m.extra.ToInt64() == MINE) { lastAt = m.pt; haveAt = true; }
        else if ((int)w == 0x0200) {
          // A nudged desk moves the mouse a pixel or two.
          if (!haveAt) { lastAt = m.pt; haveAt = true; }
          else if (Math.Abs(m.pt.X - lastAt.X) + Math.Abs(m.pt.Y - lastAt.Y) > 12) { lastAt = m.pt; Noticed(); }
        } else Noticed();
      }
      return Native.CallNextHookEx(IntPtr.Zero, code, w, l);
    };
    IntPtr me = Native.GetModuleHandle(null);
    return Native.SetWindowsHookEx(13, keyHook, me, 0) != IntPtr.Zero && Native.SetWindowsHookEx(14, mouseHook, me, 0) != IntPtr.Zero;
  }

  public static void Watch(bool on) { watching = on; haveAt = false; }

  static void Noticed() {
    double now = Clock.Ms;
    if (now - lastSent < 250) return;
    lastSent = now;
    // A hook must answer at once, so the message goes out from another thread.
    ThreadPool.QueueUserWorkItem(delegate { Wire.Event("user-input", "idleMs", 0); });
  }
}
