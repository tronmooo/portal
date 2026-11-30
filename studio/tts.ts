// Talks to studio/py/tts_server.py: one long-lived Kokoro process, one JSON
// line per narration clip.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export interface Spoken { wav: string; ms: number }

export class Narrator {
  private proc: ChildProcess | null = null;
  private waiting = new Map<string, (r: any) => void>();
  private n = 0;
  engine = "";
  voice: string | null = null;

  constructor(private python = process.env.STUDIO_PYTHON || "python3") {}

  async start(): Promise<void> {
    if (this.proc) return;
    const script = path.join(HERE, "py", "tts_server.py");
    const proc = spawn(this.python, [script], { stdio: ["pipe", "pipe", "inherit"], env: process.env });
    this.proc = proc;
    const lines = createInterface({ input: proc.stdout! });
    const ready = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("narration engine did not start in 6 minutes")), 6 * 60_000);
      proc.once("exit", (code) => reject(new Error(`narration engine exited (${code})`)));
      lines.on("line", (line) => {
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        if ("ready" in msg) { clearTimeout(timer); msg.ready ? resolve(msg) : reject(new Error(msg.error || "narration engine failed")); return; }
        const done = this.waiting.get(String(msg.id));
        if (done) { this.waiting.delete(String(msg.id)); done(msg); }
      });
    });
    const info = await ready;
    this.engine = info.engine;
    this.voice = info.voice ?? null;
  }

  async say(text: string, out: string, voice?: string): Promise<Spoken> {
    await this.start();
    const id = String(++this.n);
    const answer = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error("narration timed out")); }, 120_000);
      this.waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    });
    this.proc!.stdin!.write(`${JSON.stringify({ id, text, out, voice })}\n`);
    const r = await answer;
    if (!r.ok) throw new Error(`narration failed: ${r.error}`);
    if (r.voice) this.voice = r.voice;
    return { wav: out, ms: r.ms };
  }

  stop(): void {
    this.proc?.stdin?.end();
    this.proc?.kill();
    this.proc = null;
  }
}
