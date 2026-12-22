import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Compile the form with the compiler Windows has; the path of the program. */
export function buildForm(): string {
  const tools = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319");
  const out = join(mkdtempSync(join(tmpdir(), "fry-form-")), "form.exe");
  const wpf = ["PresentationFramework.dll", "PresentationCore.dll", "WindowsBase.dll"].map((d) => join(tools, "WPF", d));
  execFileSync(join(tools, "csc.exe"), ["/nologo", "/target:winexe", `/out:${out}`, ...["System.Xaml.dll", ...wpf].map((r) => `/reference:${r}`), join(import.meta.dirname, "form.cs")], { stdio: "inherit" });
  return out;
}

/** Record what Windows' own voice says. */
export function sayToFile(wav: string, ssml: string): void {
  const script = "Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono'); $s.SetOutputToWaveFile($env:FRY_WAV, $f); $s.SpeakSsml($env:FRY_SSML); $s.Dispose()";
  execFileSync("powershell.exe", ["-NoProfile", "-Command", script], { env: { ...process.env, FRY_WAV: wav, FRY_SSML: `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">${ssml}</speak>` }, stdio: "inherit" });
}
