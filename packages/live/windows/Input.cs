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

  public static void Hover(int x, int y) { Send(new List<INPUT> { MoveTo(x, y) }); }

  /// Hold the button and move in steps: a drag begins only after some way.
  public static void Drag(int x, int y, int toX, int toY) {
    Send(new List<INPUT> { MoveTo(x, y) });
    Thread.Sleep(50);
    Send(new List<INPUT> { Mouse(0x0002, 0, 0, 0) });
    try {
      Thread.Sleep(120);
      int steps = Math.Max(12, Math.Min(40, Math.Max(Math.Abs(toX - x), Math.Abs(toY - y)) / 15));
      for (int i = 1; i <= steps; i++) {
        Send(new List<INPUT> { MoveTo(x + (toX - x) * i / steps, y + (toY - y) * i / steps) });
        Thread.Sleep(12);
      }
      Thread.Sleep(200);
    } finally { Send(new List<INPUT> { Mouse(0x0004, 0, 0, 0) }); }
  }

  public static void Wheel(int x, int y, int lines) { Send(new List<INPUT> { MoveTo(x, y), Mouse(0x0800, 0, 0, -120 * lines) }); }

  // ── the user's own keys and mouse ─────────────────────────────────

  static Native.HookProc keyHook, mouseHook;
  static volatile bool watching;
  /// The user shows Fry how something is done: say what they press.
  static volatile bool showing;
  static double lastSent;
  static POINT lastAt;
  static bool haveAt;

  /// Called on the thread with the message loop.
  public static bool StartWatching() {
    if (keyHook != null) return true;
    keyHook = delegate(int code, IntPtr w, IntPtr l) {
      if (code >= 0 && showing) {
        var s = (KBDLL)Marshal.PtrToStructure(l, typeof(KBDLL));
        if ((uint)s.extra.ToInt64() != MINE && (s.flags & 0x80) == 0) {
          string keysHeld = Shortcut((int)s.vk);
          if (keysHeld != null) shown.Add(delegate { Wire.Event("user-key", "keys", keysHeld); });
        }
      } else if (code >= 0 && watching) {
        var k = (KBDLL)Marshal.PtrToStructure(l, typeof(KBDLL));
        // Letting go of a key is not starting to use it.
        if ((uint)k.extra.ToInt64() != MINE && (k.flags & 0x80) == 0) Noticed();
      }
      return Native.CallNextHookEx(IntPtr.Zero, code, w, l);
    };
    mouseHook = delegate(int code, IntPtr w, IntPtr l) {
      if (code >= 0 && showing) {
        var s = (MSLL)Marshal.PtrToStructure(l, typeof(MSLL));
        string button = (int)w == 0x0201 ? "left" : (int)w == 0x0204 ? "right" : (int)w == 0x0207 ? "middle" : null;
        if (button != null && (uint)s.extra.ToInt64() != MINE) { int px = s.pt.X, py = s.pt.Y; shown.Add(delegate { Pressed(px, py, button); }); }
      } else if (code >= 0 && watching) {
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

  /// What was pressed is looked up away from the hook, which must answer at once, one after another.
  static readonly System.Collections.Concurrent.BlockingCollection<Action> shown = new System.Collections.Concurrent.BlockingCollection<Action>();
  static Thread looker;

  public static void Record(bool on) {
    if (on && looker == null) {
      looker = new Thread(delegate() { foreach (var one in shown.GetConsumingEnumerable()) try { one(); } catch (Exception) { } }) { IsBackground = true };
      looker.Start();
    }
    showing = on;
  }

  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);

  /// A key as a combination, when it is one that does something rather than writes. What is typed is never looked at.
  static string Shortcut(int vk) {
    bool ctrl = GetAsyncKeyState(0x11) < 0, alt = GetAsyncKeyState(0x12) < 0, shift = GetAsyncKeyState(0x10) < 0, win = GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0;
    // The two together are AltGr, which writes.
    if (ctrl && alt) return null;
    string key = null;
    if (vk == 0x0D) key = "return";
    else if (vk == 0x1B) key = "escape";
    else if (vk == 0x2E) key = "delete";
    else if (vk >= 0x70 && vk <= 0x7B) key = "f" + (vk - 0x6F);
    else if (ctrl || alt) {
      if (vk >= 0x30 && vk <= 0x5A) key = ((char)vk).ToString().ToLowerInvariant();
      else if (vk == 0x25) key = "left"; else if (vk == 0x26) key = "up"; else if (vk == 0x27) key = "right"; else if (vk == 0x28) key = "down";
      else if (vk == 0x24) key = "home"; else if (vk == 0x23) key = "end"; else if (vk == 0x20) key = "space"; else if (vk == 0xBB) key = "plus"; else if (vk == 0xBD) key = "minus";
    }
    // Going to another app is seen by where the next step is.
    if (key == null || win) return null;
    return (ctrl ? "ctrl+" : "") + (alt ? "alt+" : "") + (shift ? "shift+" : "") + key;
  }

  /// Say what the user pressed: the element at that place, and what it is in.
  static void Pressed(int x, int y, string button) {
    IntPtr top = Native.GetAncestor(Native.WindowFromPoint(new POINT { X = x, Y = y }), 2);
    int pid = Native.Pid(top);
    var app = Apps.Running().FirstOrDefault(a => a.Windows.Any(v => v.Handle == top)) ?? Apps.Running().FirstOrDefault(a => a.Windows.Any(v => v.Pid == pid));
    if (app == null) return;
    var own = app.Windows.FirstOrDefault(v => v.Handle == top);
    var chain = new List<Json>();
    var e = System.Windows.Automation.AutomationElement.FromPoint(new System.Windows.Point(x, y));
    var walker = System.Windows.Automation.TreeWalker.ControlViewWalker;
    for (int i = 0; e != null && i < 24; i++) {
      var c = e.Current;
      if (c.ControlType == System.Windows.Automation.ControlType.Window && c.NativeWindowHandle == top.ToInt32()) break;
      object o;
      bool toggles = e.TryGetCurrentPattern(System.Windows.Automation.TogglePattern.Pattern, out o);
      bool editable = e.TryGetCurrentPattern(System.Windows.Automation.ValuePattern.Pattern, out o) && !((System.Windows.Automation.ValuePattern)o).Current.IsReadOnly;
      string role = Uia.Role(c.ControlType, c.ClassName ?? "", c.IsPassword, toggles, editable);
      var one = new Json { { "role", role }, { "name", c.IsPassword ? "" : Uia.Live(e, role != "panel") } };
      if (c.IsPassword) one["password"] = true;
      chain.Add(one);
      e = walker.GetParent(e);
    }
    Wire.Event("user-click", "app", app.Name, "window", own == null ? "" : own.Title, "button", button, "x", x, "y", y, "chain", chain);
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
