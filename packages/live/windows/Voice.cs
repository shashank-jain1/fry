// Listening (Phase 8 §14.3): the microphone at 16 kHz mono, cut into utterances by the energy of
// speech frequencies over the room's own noise, as in the macOS driver. Audio stays in memory.
// Speaking: the voice Windows has.
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

class Biquad {
  readonly float b0, b1, b2, a1, a2;
  float x1, x2, y1, y2;
  public Biquad(bool high, float hz) {
    double w = 2 * Math.PI * hz / Voice.RATE, alpha = Math.Sin(w) / (2 * 0.7071), c = Math.Cos(w), a0 = 1 + alpha, k = high ? (1 + c) / 2 : (1 - c) / 2;
    b0 = (float)(k / a0); b1 = (float)((high ? -2 * k : 2 * k) / a0); b2 = b0; a1 = (float)(-2 * c / a0); a2 = (float)((1 - alpha) / a0);
  }
  public float Run(float x) {
    float y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    return y;
  }
}

class Voice {
  public const int RATE = 16000;
  const int FRAME = 320;
  readonly int preMs, endFrames, minMs, maxSamples, partial;
  readonly double over;
  readonly Biquad high = new Biquad(true, 200), low = new Biquad(false, 3800);
  readonly List<short> pending = new List<short>();
  List<short> ring = new List<short>(), utterance;
  readonly Queue<bool> recent = new Queue<bool>();
  int quiet;
  double floor = -60;
  // The levels of the last two seconds: the quietest of them is the room, not speech.
  readonly Queue<double> lately = new Queue<double>();
  long heardFrames = 0;
  // Sound for a listener elsewhere, in pieces of 40 ms.
  readonly List<short> piece = new List<short>();
  bool streaming;
  bool partialSent = true, muted;
  volatile bool stopped;
  readonly object gate = new object();

  public Voice(Json p) {
    preMs = p.Int("preRollMs", 300);
    endFrames = Math.Max(1, p.Int("endSilenceMs", 600) / 20);
    minMs = p.Int("minMs", 250);
    maxSamples = RATE * (p.Int("maxMs", 30000) / 1000);
    partial = (int)(RATE * (long)p.Int("partialMs", 0) / 1000);
    switch (p.Str("likelihood", "low")) { case "very-low": over = 15; break; case "moderate": over = 9; break; case "high": over = 7; break; default: over = 10; break; }
    string source = p.Str("source", "default");
    Thread t;
    if (source == "default") { IntPtr device = Open(); t = new Thread(delegate() { Microphone(device); }); }
    else if (source.StartsWith("file:")) { var samples = Wav(source.Substring(5)); t = new Thread(delegate() { Play(samples); }); }
    else throw new Fail("Unknown audio source " + source + ".");
    t.IsBackground = true;
    t.Start();
  }

  // ── the microphone ────────────────────────────────────────────────

  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct WAVEFORMATEX { public ushort tag, channels; public uint rate, bytes; public ushort align, bits, extra; }
  [StructLayout(LayoutKind.Sequential)] struct WAVEHDR { public IntPtr data; public uint length, recorded; public IntPtr user; public uint flags, loops; public IntPtr next, reserved; }
  [DllImport("winmm.dll")] static extern uint waveInGetNumDevs();
  [DllImport("winmm.dll")] static extern int waveInOpen(out IntPtr h, uint device, ref WAVEFORMATEX f, IntPtr callback, IntPtr user, uint flags);
  [DllImport("winmm.dll")] static extern int waveInPrepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInUnprepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInAddBuffer(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveInStart(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInReset(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveInClose(IntPtr h);

  static IntPtr Open() {
    if (waveInGetNumDevs() == 0) throw new Fail("There is no microphone.");
    var f = new WAVEFORMATEX { tag = 1, channels = 1, rate = RATE, bytes = RATE * 2, align = 2, bits = 16 };
    IntPtr h;
    // WAVE_MAPPER: the user's default microphone, turned into this format by Windows.
    int r = waveInOpen(out h, 0xFFFFFFFF, ref f, IntPtr.Zero, IntPtr.Zero, 0);
    if (r != 0) throw new Fail("The microphone could not be opened. Check Settings › Privacy & security › Microphone: it must be on, for desktop apps too.");
    return h;
  }

  void Microphone(IntPtr h) {
    int size = Marshal.SizeOf(typeof(WAVEHDR)), length = RATE / 50 * 2 * 2;
    var headers = new List<IntPtr>();
    int flagsAt = (int)Marshal.OffsetOf(typeof(WAVEHDR), "flags"), recordedAt = (int)Marshal.OffsetOf(typeof(WAVEHDR), "recorded");
    string problem = null;
    try {
      for (int i = 0; i < 8; i++) {
        IntPtr hdr = Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(new WAVEHDR { data = Marshal.AllocHGlobal(length), length = (uint)length }, hdr, false);
        headers.Add(hdr);
        waveInPrepareHeader(h, hdr, size);
        waveInAddBuffer(h, hdr, size);
      }
      waveInStart(h);
      int next = 0;
      double heard = Clock.Ms;
      while (!stopped) {
        IntPtr hdr = headers[next];
        if ((Marshal.ReadInt32(hdr, flagsAt) & 1) == 0) {
          // A microphone that was unplugged says nothing at all.
          if (Clock.Ms - heard > 4000) { problem = "the microphone stopped"; break; }
          Thread.Sleep(5);
          continue;
        }
        heard = Clock.Ms;
        int n = Marshal.ReadInt32(hdr, recordedAt) / 2;
        var samples = new short[n];
        if (n > 0) Marshal.Copy(Marshal.ReadIntPtr(hdr), samples, 0, n);
        if (waveInAddBuffer(h, hdr, size) != 0) { problem = "the microphone went away"; break; }
        next = (next + 1) % headers.Count;
        Hear(samples);
      }
    } finally {
      waveInReset(h);
      foreach (var hdr in headers) { waveInUnprepareHeader(h, hdr, size); Marshal.FreeHGlobal(Marshal.ReadIntPtr(hdr)); Marshal.FreeHGlobal(hdr); }
      waveInClose(h);
    }
    if (problem != null) Wire.Event("listen-ended", "error", problem);
  }

  // ── a recording, played in real time in place of a microphone ─────

  static short[] Wav(string path) {
    byte[] b;
    try { b = File.ReadAllBytes(path); } catch (Exception e) { throw new Fail("The recording could not be opened: " + e.Message); }
    if (b.Length < 44 || Encoding.ASCII.GetString(b, 0, 4) != "RIFF") throw new Fail("The recording could not be read.");
    int rate = 0, channels = 1, bits = 16;
    for (int at = 12; at + 8 <= b.Length; ) {
      string id = Encoding.ASCII.GetString(b, at, 4);
      int size = BitConverter.ToInt32(b, at + 4);
      if (id == "fmt ") { channels = BitConverter.ToInt16(b, at + 10); rate = BitConverter.ToInt32(b, at + 12); bits = BitConverter.ToInt16(b, at + 22); }
      if (id == "data") {
        if (bits != 16 || rate <= 0) break;
        int n = Math.Min(size, b.Length - at - 8) / (2 * channels);
        var o = new short[(long)n * RATE / rate];
        for (int i = 0; i < o.Length; i++) {
          double x = (double)i * rate / RATE;
          int k = (int)x;
          double s0 = BitConverter.ToInt16(b, at + 8 + k * 2 * channels), s1 = k + 1 < n ? BitConverter.ToInt16(b, at + 8 + (k + 1) * 2 * channels) : s0;
          o[i] = (short)(s0 + (s1 - s0) * (x - k));
        }
        return o;
      }
      at += 8 + size + (size & 1);
    }
    throw new Fail("The recording could not be read.");
  }

  void Play(short[] samples) {
    double start = Clock.Ms;
    for (int at = 0; at < samples.Length && !stopped; at += FRAME) {
      double due = start + at * 1000.0 / RATE;
      while (Clock.Ms < due && !stopped) Thread.Sleep(Math.Max(1, (int)(due - Clock.Ms)));
      Hear(samples.Skip(at).Take(FRAME).ToArray());
    }
    if (stopped) return;
    lock (gate) Finish();
    Wire.Event("listen-ended");
  }

  // ── cutting it into utterances ────────────────────────────────────

  void Hear(short[] samples) {
    lock (gate) {
      if (stopped) return;
      if (streaming) { piece.AddRange(samples); if (piece.Count >= RATE / 25) SendPiece(); }
      if (muted) {
        // While Fry speaks, only the last second is kept: somebody may speak over it.
        ring.AddRange(samples);
        if (ring.Count > RATE) ring.RemoveRange(0, ring.Count - RATE);
        return;
      }
      pending.AddRange(samples);
      while (pending.Count >= FRAME) {
        var frame = pending.GetRange(0, FRAME);
        pending.RemoveRange(0, FRAME);
        Step(frame);
      }
    }
  }

  void Step(List<short> frame) {
    double sum = 0;
    foreach (short s in frame) { float y = low.Run(high.Run(s / 32768f)); sum += y * y; }
    double level = 10 * Math.Log10(Math.Max(sum / frame.Count, 1e-10));
    // The first moments set the floor; a noisy room would otherwise be taken for speech.
    if (heardFrames < 10) floor = heardFrames == 0 ? level : Math.Min(floor, level);
    heardFrames++;
    bool voiced = level > floor + over && level > -64;
    // The room's noise: followed down quickly, and up slowly so speech does not become the floor.
    if (level < floor) floor += (level - floor) * 0.2; else floor += Math.Min(level - floor, 6) * (voiced ? 0.0008 : 0.02);
    // Speech has gaps, a fan has none: what never went quieter for two seconds is the room.
    lately.Enqueue(level);
    if (lately.Count > 100) lately.Dequeue();
    if (lately.Count == 100) { double least = lately.Min(); if (least > floor) floor = least; }
    floor = Math.Max(-80, Math.Min(-20, floor));
    // The light around the screen swells with the voice.
    Light.Hear((level - floor - 4) / 32);
    recent.Enqueue(voiced);
    if (recent.Count > 6) recent.Dequeue();
    int keep = RATE * preMs / 1000 + FRAME * 6;
    ring.AddRange(frame);
    if (ring.Count > keep) ring.RemoveRange(0, ring.Count - keep);
    if (utterance != null) {
      utterance.AddRange(frame);
      if (!partialSent && utterance.Count >= partial) {
        partialSent = true;
        Wire.Event("speech-partial", "ms", utterance.Count * 1000L / RATE, "wav", Convert.ToBase64String(ToWav(utterance)));
      }
      quiet = voiced ? 0 : quiet + 1;
      if (quiet >= endFrames || utterance.Count > maxSamples) Finish();
    } else if (recent.Count(v => v) >= 4) {
      // A click or a key press is shorter than this.
      utterance = ring;
      ring = new List<short>();
      quiet = 0;
      partialSent = partial <= 0;
      Wire.Event("speech-start");
    }
  }

  void Finish() {
    if (utterance == null) return;
    var data = utterance;
    utterance = null;
    recent.Clear();
    ring.Clear();
    int silence = quiet * 20;
    quiet = 0;
    long ms = data.Count * 1000L / RATE;
    if (ms - silence - preMs < minMs) Wire.Event("speech-dropped", "ms", ms);
    else Wire.Event("speech-end", "ms", ms, "wav", Convert.ToBase64String(ToWav(data)));
  }

  static byte[] ToWav(List<short> samples) {
    using (var s = new MemoryStream())
    using (var w = new BinaryWriter(s)) {
      int bytes = samples.Count * 2;
      w.Write(Encoding.ASCII.GetBytes("RIFF")); w.Write(36 + bytes); w.Write(Encoding.ASCII.GetBytes("WAVEfmt "));
      w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(RATE); w.Write(RATE * 2); w.Write((short)2); w.Write((short)16);
      w.Write(Encoding.ASCII.GetBytes("data")); w.Write(bytes);
      foreach (short v in samples) w.Write(v);
      w.Flush();
      return s.ToArray();
    }
  }

  void SendPiece() {
    if (piece.Count == 0) return;
    var bytes = new byte[piece.Count * 2];
    Buffer.BlockCopy(piece.ToArray(), 0, bytes, 0, bytes.Length);
    piece.Clear();
    Wire.Event("sound", "pcm", Convert.ToBase64String(bytes));
  }

  static List<short> Last(List<short> all, int count) { int n = Math.Min(all.Count, Math.Max(0, count)); return all.GetRange(all.Count - n, n); }

  public void Stream(bool on, int backMs) {
    lock (gate) {
      if (on && !streaming) {
        // What is being said now, from its start; else a little of what was heard before.
        piece.Clear();
        piece.AddRange(utterance ?? Last(ring, RATE * backMs / 1000));
        SendPiece();
      }
      streaming = on;
    }
  }

  public void Mute(bool on, int keepMs) {
    lock (gate) {
      muted = on;
      var keep = on ? new List<short>() : Last(ring, RATE * keepMs / 1000);
      ring.Clear(); pending.Clear(); recent.Clear();
      if (on) utterance = null;
      if (keep.Count == 0) return;
      // The user is speaking over Fry already.
      utterance = keep;
      quiet = 0;
      partialSent = true;
      Wire.Event("speech-start");
    }
  }

  public void Stop() { stopped = true; }
}

/// Reads text aloud with the voice chosen in Windows.
static class Mouth {
  static System.Speech.Synthesis.SpeechSynthesizer voice;
  static readonly object gate = new object();

  /// Answers when it has been said, or was cut short.
  public static void Say(string text, string name, int rate, Action done) {
    lock (gate) {
      if (voice == null) {
        voice = new System.Speech.Synthesis.SpeechSynthesizer();
        voice.SetOutputToDefaultAudioDevice();
      }
      voice.Rate = Math.Max(-10, Math.Min(10, rate));
      // One that was removed since: the system's own speaks.
      if (!string.IsNullOrEmpty(name) && voice.Voice.Name != name) try { voice.SelectVoice(name); } catch (ArgumentException) { }
      var prompt = new System.Speech.Synthesis.Prompt(text);
      EventHandler<System.Speech.Synthesis.SpeakCompletedEventArgs> ended = null;
      ended = delegate(object sender, System.Speech.Synthesis.SpeakCompletedEventArgs e) {
        if (e.Prompt != prompt) return;
        voice.SpeakCompleted -= ended;
        done();
      };
      voice.SpeakCompleted += ended;
      voice.SpeakAsync(prompt);
    }
  }

  /// The same as sound: 16-bit mono samples, not played.
  public static byte[] Make(string text, string name, int rate, int hz) {
    using (var maker = new System.Speech.Synthesis.SpeechSynthesizer())
    using (var s = new MemoryStream()) {
      maker.Rate = Math.Max(-10, Math.Min(10, rate));
      if (!string.IsNullOrEmpty(name)) try { maker.SelectVoice(name); } catch (ArgumentException) { }
      maker.SetOutputToAudioStream(s, new System.Speech.AudioFormat.SpeechAudioFormatInfo(hz, System.Speech.AudioFormat.AudioBitsPerSample.Sixteen, System.Speech.AudioFormat.AudioChannel.Mono));
      maker.Speak(text);
      maker.SetOutputToNull();
      return s.ToArray();
    }
  }

  public static void Hush() { lock (gate) if (voice != null) voice.SpeakAsyncCancelAll(); }
}

/// Plays what it is given, one piece after another, until it is told to stop.
class Player {
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct WAVEFORMATEX { public ushort tag, channels; public uint rate, bytes; public ushort align, bits, extra; }
  [StructLayout(LayoutKind.Sequential)] struct WAVEHDR { public IntPtr data; public uint length, recorded; public IntPtr user; public uint flags, loops; public IntPtr next, reserved; }
  [DllImport("winmm.dll")] static extern int waveOutOpen(out IntPtr h, uint device, ref WAVEFORMATEX f, IntPtr callback, IntPtr user, uint flags);
  [DllImport("winmm.dll")] static extern int waveOutPrepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveOutUnprepareHeader(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveOutWrite(IntPtr h, IntPtr hdr, int size);
  [DllImport("winmm.dll")] static extern int waveOutReset(IntPtr h);
  [DllImport("winmm.dll")] static extern int waveOutClose(IntPtr h);

  public readonly int Rate;
  readonly IntPtr device;
  readonly Queue<IntPtr> playing = new Queue<IntPtr>();
  readonly object gate = new object();
  readonly int size = Marshal.SizeOf(typeof(WAVEHDR)), flagsAt = (int)Marshal.OffsetOf(typeof(WAVEHDR), "flags");
  bool stopped;

  public Player(int rate) {
    Rate = rate;
    var f = new WAVEFORMATEX { tag = 1, channels = 1, rate = (uint)rate, bytes = (uint)rate * 2, align = 2, bits = 16 };
    if (waveOutOpen(out device, 0xFFFFFFFF, ref f, IntPtr.Zero, IntPtr.Zero, 0) != 0) throw new Fail("Sound could not be played: Windows has no speakers to play it on.");
    var t = new Thread(Watch);
    t.IsBackground = true;
    t.Start();
  }

  public void Play(byte[] pcm) {
    if (pcm.Length < 2) return;
    lock (gate) {
      if (stopped) return;
      IntPtr data = Marshal.AllocHGlobal(pcm.Length), hdr = Marshal.AllocHGlobal(size);
      Marshal.Copy(pcm, 0, data, pcm.Length);
      Marshal.StructureToPtr(new WAVEHDR { data = data, length = (uint)pcm.Length }, hdr, false);
      waveOutPrepareHeader(device, hdr, size);
      waveOutWrite(device, hdr, size);
      playing.Enqueue(hdr);
    }
  }

  void Free(IntPtr hdr) {
    waveOutUnprepareHeader(device, hdr, size);
    Marshal.FreeHGlobal(Marshal.ReadIntPtr(hdr));
    Marshal.FreeHGlobal(hdr);
  }

  void Watch() {
    while (true) {
      Thread.Sleep(10);
      bool empty = false;
      lock (gate) {
        if (stopped) return;
        int before = playing.Count;
        while (playing.Count > 0 && (Marshal.ReadInt32(playing.Peek(), flagsAt) & 1) != 0) Free(playing.Dequeue());
        empty = before > 0 && playing.Count == 0;
      }
      if (empty) Wire.Event("played");
    }
  }

  public void Stop() {
    lock (gate) {
      if (stopped) return;
      stopped = true;
      waveOutReset(device);
      while (playing.Count > 0) Free(playing.Dequeue());
      waveOutClose(device);
    }
  }
}
