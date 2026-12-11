/*
 * SoundboardAnywhere, native part (runs in the Electron main process, Windows only).
 * Writes decoded sounds into a shared file that the SoundboardMixer VST2 plugin
 * (loaded by Equalizer APO into the Windows audio engine) mixes into your microphone.
 *
 * File layout: see apo/mixer_core.h
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { IpcMainInvokeEvent } from "electron";
import { closeSync, existsSync, openSync, readSync, statSync, writeFileSync, writeSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const MAGIC = 0x4D414253;
const GLOBAL_HEADER = 4096;
const SLOT_SIZE = 4 * 1024 * 1024;
const SLOT_HEADER = 64;
const SLOTS = 4;
const SLOT_CAPACITY = (SLOT_SIZE - SLOT_HEADER) / 4;
const FILE_SIZE = GLOBAL_HEADER + SLOTS * SLOT_SIZE;

const slotEndsAt: number[] = new Array(SLOTS).fill(0);
let seqCounter = 0;
let fd: number | null = null;

function mixFile(): string {
    return process.env.SBA_MIX_FILE
        ?? join(process.env.ProgramData ?? "C:\\ProgramData", "SoundboardAnywhere", "mix.bin");
}

function ensureOpen(): number {
    if (fd !== null) return fd;
    if (process.platform !== "win32" && !process.env.SBA_MIX_FILE) throw new Error("Equalizer APO mode works on Windows only");
    const path = mixFile();
    if (!existsSync(path)) throw new Error(`Mix file not found: ${path}. Run install.ps1 from the apo folder (as administrator).`);
    if (statSync(path).size < FILE_SIZE) throw new Error(`Mix file is too small, run install.ps1 again: ${path}`);
    const handle = openSync(path, "r+");
    const head = Buffer.alloc(8);
    readSync(handle, head, 0, 8, 0);
    if (head.readUInt32LE(0) !== MAGIC) {
        closeSync(handle);
        throw new Error("Mix file has the wrong format, run install.ps1 again");
    }
    return (fd = handle);
}

function toBuffer(data: ArrayBuffer | ArrayBufferView): Buffer {
    return ArrayBuffer.isView(data)
        ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        : Buffer.from(data);
}

function slotOffset(i: number) {
    return GLOBAL_HEADER + i * SLOT_SIZE;
}

function nextSeq(): number {
    seqCounter = (seqCounter + 1) >>> 0;
    const seq = (((Date.now() & 0x3FFFFFFF) + seqCounter) >>> 0) || 1;
    return seq;
}

/** pcm: mono float32 samples. Returns the slot that was used. */
export function apoPlay(_: IpcMainInvokeEvent, pcm: ArrayBuffer | ArrayBufferView, sampleRate: number, gain: number): number {
    const handle = ensureOpen();
    const data = toBuffer(pcm);
    const frames = Math.min(Math.floor(data.byteLength / 4), SLOT_CAPACITY);
    if (frames < 2) throw new Error("Sound is empty");

    // prefer a slot that is not playing, otherwise replace the one that ends first
    const now = Date.now();
    let slot = slotEndsAt.findIndex(t => t <= now);
    if (slot < 0) slot = slotEndsAt.indexOf(Math.min(...slotEndsAt));

    const base = slotOffset(slot);
    const zero = Buffer.alloc(4);
    writeSync(handle, zero, 0, 4, base); // seq = 0: the mixer stops this slot while we write
    writeSync(handle, data, 0, frames * 4, base + SLOT_HEADER);

    const header = Buffer.alloc(16);
    header.writeUInt32LE(frames, 0);
    header.writeUInt32LE(Math.round(sampleRate), 4);
    header.writeFloatLE(gain, 8);
    writeSync(handle, header, 0, 12, base + 4);

    const seq = Buffer.alloc(4);
    seq.writeUInt32LE(nextSeq(), 0);
    writeSync(handle, seq, 0, 4, base); // seq last: this is the "start" signal

    slotEndsAt[slot] = now + (frames / sampleRate) * 1000 + 50;
    return slot;
}

export function apoStop(): void {
    if (fd === null) return;
    const zero = Buffer.alloc(4);
    for (let i = 0; i < SLOTS; i++) {
        writeSync(fd, zero, 0, 4, slotOffset(i));
        slotEndsAt[i] = 0;
    }
}

export interface ApoStatus {
    ok: boolean;
    error?: string;
    /** the mixer DLL is running inside the audio engine right now (needs an open microphone stream) */
    mixerAlive?: boolean;
    hostRate?: number;
}

export async function apoStatus(): Promise<ApoStatus> {
    try {
        const handle = ensureOpen();
        const read = () => {
            const b = Buffer.alloc(20);
            readSync(handle, b, 0, 20, 0);
            return { rate: b.readUInt32LE(8), beat: b.readUInt32LE(16) };
        };
        const a = read();
        await new Promise(r => setTimeout(r, 120));
        const b = read();
        return { ok: true, mixerAlive: b.beat !== a.beat, hostRate: b.rate || undefined };
    } catch (e: any) {
        fd = null;
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export function apoClose(): void {
    if (fd !== null) {
        try { closeSync(fd); } catch { }
        fd = null;
    }
}

/* =====================================================================
 * Push-to-talk key helper (keyboard method). A persistent PowerShell process
 * compiles a tiny C# helper that
 *   - presses / releases the user's PTT key (marked with a private tag),
 *   - watches ONLY the PTT key through a low-level keyboard hook, so it can tell
 *     the user's real presses (and presses injected by other tools) from its own,
 *   - while a sound plays, swallows the user's release of the key so push-to-talk
 *     stays held until the sound ends, and never lets go while the user holds it.
 * Nothing but the PTT key is ever looked at. It releases everything when it exits.
 *
 * The same physical-key information drives the optional microphone gate: while a
 * sound plays and the user is NOT physically holding PTT, the SoundboardGate VST
 * (Equalizer APO, before the mixer) silences the microphone. The mute is a
 * deadline in the shared file that is renewed every 100 ms, so it ends by itself
 * within 400 ms if this process dies.
 * ===================================================================== */

const PS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -IgnoreWarnings -ReferencedAssemblies 'System.dll' -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

// Pure state machine: decides what to press / swallow. No Win32 calls, so it can be unit tested.
public class PttCore
{
    public interface IEnv
    {
        void Inject(int vk, bool down);
        void Reply(string line);
    }

    readonly object gate = new object();
    readonly IEnv env;
    int[] spec = new int[0];
    readonly bool[] phys = new bool[256];
    bool owned;        // a sound is playing and we hold push-to-talk for it
    bool weDown;       // we pressed the keys ourselves and they are still down
    bool swallowed;    // the user released while we hold: their key-up was swallowed
    bool keepHeld = true;
    bool lastPhys;

    public PttCore(IEnv e) { env = e; }

    // left/right variants and generic modifier codes count as the same key
    public static int Norm(int vk)
    {
        switch (vk)
        {
            case 0xA1: case 0x10: return 0xA0;
            case 0xA3: case 0x11: return 0xA2;
            case 0xA5: case 0x12: return 0xA4;
            case 0x5C: return 0x5B;
            default: return vk;
        }
    }

    bool IsSpec(int vk)
    {
        int n = Norm(vk);
        for (int i = 0; i < spec.Length; i++) if (Norm(spec[i]) == n) return true;
        return false;
    }

    bool PhysHeld()
    {
        if (spec.Length == 0) return false;
        for (int i = 0; i < spec.Length; i++) if (!phys[Norm(spec[i]) & 255]) return false;
        return true;
    }

    void InjectDown() { for (int i = 0; i < spec.Length; i++) env.Inject(spec[i], true); }
    void InjectUp() { for (int i = spec.Length - 1; i >= 0; i--) env.Inject(spec[i], false); }

    void ReportPhys()
    {
        bool p = PhysHeld();
        if (p != lastPhys) { lastPhys = p; env.Reply("phys " + (p ? "1" : "0")); }
    }

    public void SetSpec(int[] vks)
    {
        lock (gate)
        {
            Array.Clear(phys, 0, phys.Length);
            spec = vks;
            lastPhys = false;
        }
    }

    public void Hold(bool keep)
    {
        lock (gate)
        {
            if (spec.Length == 0) return;
            owned = true;
            keepHeld = keep;
            swallowed = false;
            if (PhysHeld()) weDown = false;        // the user is already holding it
            else { InjectDown(); weDown = true; }
            ReportPhys();
        }
    }

    public void Release()
    {
        lock (gate)
        {
            owned = false;
            // never let go while the user is pressing the key themselves
            if (!PhysHeld() && (weDown || swallowed)) InjectUp();
            weDown = false;
            swallowed = false;
        }
    }

    // Returns true when the event must be swallowed (the user released the key while a sound still plays).
    public bool OnKey(int vk, bool down, bool ours)
    {
        if (ours) return false;
        lock (gate)
        {
            if (!IsSpec(vk)) return false;       // keys that are not the PTT key are never looked at
            phys[Norm(vk) & 255] = down;
            bool swallow = false;
            if (down) swallowed = false;         // the user pressed again: their own up works normally
            else if (owned && keepHeld) { swallow = true; swallowed = true; }
            ReportPhys();
            return swallow;
        }
    }

    // Called a few ms after a swallowed key-up: some apps read raw input and saw the release anyway,
    // a repeated key-down makes them active again. Harmless for apps that never saw the release.
    public void Belt()
    {
        lock (gate)
        {
            if (owned && swallowed && !PhysHeld()) InjectDown();
        }
    }
}

public static class PttHelper
{
    const int WH_KEYBOARD_LL = 13;
    const int WM_KEYDOWN = 0x100, WM_KEYUP = 0x101, WM_SYSKEYDOWN = 0x104, WM_SYSKEYUP = 0x105;
    static readonly UIntPtr MAGIC = new UIntPtr(0x53424158);

    delegate IntPtr HookProc(int code, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct KBD { public uint vkCode; public uint scanCode; public uint flags; public uint time; public UIntPtr extra; }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }

    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc cb, IntPtr mod, uint thread);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h, int code, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr hwnd, uint min, uint max);
    [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

    class Env : PttCore.IEnv
    {
        public void Inject(int vk, bool down)
        {
            uint flags = down ? 0u : 2u;
            if (IsExtended(vk)) flags |= 1u;
            keybd_event((byte)vk, (byte)MapVirtualKey((uint)vk, 0), flags, MAGIC);
        }
        public void Reply(string line) { Out(line); }
    }

    static bool IsExtended(int vk)
    {
        return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x6F || vk == 0xA3 || vk == 0xA5 || vk == 0x5B || vk == 0x5C;
    }

    static PttCore core;
    static HookProc proc;
    static IntPtr hook = IntPtr.Zero;
    static readonly Queue<string> outQueue = new Queue<string>();
    static readonly AutoResetEvent outEvent = new AutoResetEvent(false);

    static void Out(string line)
    {
        lock (outQueue) { outQueue.Enqueue(line); }
        outEvent.Set();
    }

    static void WriterLoop()
    {
        while (true)
        {
            outEvent.WaitOne();
            while (true)
            {
                string line = null;
                lock (outQueue) { if (outQueue.Count > 0) line = outQueue.Dequeue(); }
                if (line == null) break;
                try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch { return; }
            }
        }
    }

    static IntPtr HookCallback(int code, IntPtr wParam, IntPtr lParam)
    {
        if (code >= 0)
        {
            int msg = wParam.ToInt32();
            bool down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
            bool up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
            if (down || up)
            {
                KBD k = (KBD)Marshal.PtrToStructure(lParam, typeof(KBD));
                bool ours = k.extra == MAGIC;
                if (core.OnKey((int)k.vkCode, down, ours))
                {
                    ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(3); core.Belt(); });
                    return (IntPtr)1;
                }
            }
        }
        return CallNextHookEx(hook, code, wParam, lParam);
    }

    static void HookThread()
    {
        proc = HookCallback;
        hook = SetWindowsHookEx(WH_KEYBOARD_LL, proc, GetModuleHandle(Process.GetCurrentProcess().MainModule.ModuleName), 0);
        if (hook == IntPtr.Zero) { Out("error hook failed " + Marshal.GetLastWin32Error()); return; }
        Out("ready");
        MSG m;
        while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
    }

    public static void Run()
    {
        core = new PttCore(new Env());
        Thread writer = new Thread(WriterLoop);
        writer.IsBackground = true;
        writer.Start();
        Thread t = new Thread(HookThread);
        t.IsBackground = true;
        t.Start();

        try
        {
            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                string[] p = line.Trim().Split(' ');
                if (p[0] == "spec")
                {
                    List<int> vks = new List<int>();
                    for (int i = 1; i < p.Length; i++) vks.Add(int.Parse(p[i]));
                    core.SetSpec(vks.ToArray());
                }
                else if (p[0] == "hold") core.Hold(p.Length < 2 || p[1] != "0");
                else if (p[0] == "release") core.Release();
                else if (p[0] == "quit") break;
                Out("ok");
            }
        }
        finally
        {
            core.Release();
            if (hook != IntPtr.Zero) UnhookWindowsHookEx(hook);
        }
    }
}
'@
[PttHelper]::Run()
`;

const MODIFIERS: Record<string, number> = {
    ctrl: 0xA2, control: 0xA2, lctrl: 0xA2, rctrl: 0xA3,
    shift: 0xA0, lshift: 0xA0, rshift: 0xA1,
    alt: 0xA4, lalt: 0xA4, ralt: 0xA5, altgr: 0xA5,
    win: 0x5B, meta: 0x5B, super: 0x5B, cmd: 0x5B
};

const NAMED_KEYS: Record<string, number> = {
    space: 0x20, tab: 0x09, enter: 0x0D, return: 0x0D, backspace: 0x08, escape: 0x1B, esc: 0x1B,
    capslock: 0x14, insert: 0x2D, delete: 0x2E, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
    up: 0x26, down: 0x28, left: 0x25, right: 0x27,
    numpadmultiply: 0x6A, numpadadd: 0x6B, numpadsubtract: 0x6D, numpaddecimal: 0x6E, numpaddivide: 0x6F,
    scrolllock: 0x91, pause: 0x13, printscreen: 0x2C, numlock: 0x90,
    backquote: 0xC0, tilde: 0xC0, minus: 0xBD, equal: 0xBB, plus: 0xBB,
    bracketleft: 0xDB, bracketright: 0xDD, backslash: 0xDC, semicolon: 0xBA, quote: 0xDE, comma: 0xBC, period: 0xBE, slash: 0xBF
};

/** "Ctrl+Shift+F13" -> virtual-key codes, modifiers first. Returns null for an unknown key. */
function parseKeys(spec: string): number[] | null {
    const parts = spec.split("+").map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) return null;
    const keys: number[] = [];
    for (const raw of parts) {
        const p = raw.toLowerCase();
        let vk: number | undefined;
        if (p in MODIFIERS) vk = MODIFIERS[p];
        else if (/^0x[0-9a-f]{1,2}$/.test(p)) vk = parseInt(p, 16);
        else if (/^[a-z]$/.test(p)) vk = p.toUpperCase().charCodeAt(0);
        else if (/^[0-9]$/.test(p)) vk = p.charCodeAt(0);
        else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(p)) vk = 0x6F + parseInt(p.slice(1), 10);
        else if (/^(numpad|num)[0-9]$/.test(p)) vk = 0x60 + parseInt(p.slice(-1), 10);
        else if (p in NAMED_KEYS) vk = NAMED_KEYS[p];
        if (vk === undefined) return null;
        keys.push(vk);
    }
    return keys;
}

let helper: ChildProcessWithoutNullStreams | null = null;
let helperReady: Promise<void> | null = null;
let helperSpec = "";
let pending: Array<() => void> = [];
let watchdog: NodeJS.Timeout | null = null;

/** the user is physically pressing the whole PTT key (reported by the helper's hook) */
let physHeld = false;
const session = { holding: false, mute: false, muteUntil: 0 };
let muteTimer: NodeJS.Timeout | null = null;

const MUTE_DEADLINE_OFFSET = 24;   // u64 little endian, epoch milliseconds, 0 = not muted
const MUTE_LEASE_MS = 400;
const MUTE_AFTER_RELEASE_MS = 400; // covers Discord's own PTT release delay

function writeMuteDeadline(deadlineMs: number): boolean {
    try {
        const handle = ensureOpen();
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(Math.max(0, Math.floor(deadlineMs))), 0);
        writeSync(handle, b, 0, 8, MUTE_DEADLINE_OFFSET);
        return true;
    } catch {
        return false;
    }
}

function updateMute() {
    const now = Date.now();
    const should = session.mute && (session.holding || now < session.muteUntil) && !physHeld;
    if (should) {
        writeMuteDeadline(now + MUTE_LEASE_MS);
        if (!muteTimer) muteTimer = setInterval(updateMute, 100);
    } else {
        if (muteTimer) { clearInterval(muteTimer); muteTimer = null; }
        writeMuteDeadline(0);
    }
}

function startHelper(): Promise<void> {
    if (helper && helperReady) return helperReady;
    if (process.platform !== "win32") return Promise.reject(new Error("The keyboard method works on Windows only"));

    const script = join(tmpdir(), "SoundboardAnywhere-ptt.ps1");
    writeFileSync(script, PS_SCRIPT, "utf8");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], { windowsHide: true });
    helper = child;
    helperSpec = "";
    physHeld = false;

    let buffer = "";
    let errorText = "";
    child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (line === "ok") pending.shift()?.();
            else if (line === "phys 1" || line === "phys 0") {
                physHeld = line === "phys 1";
                updateMute();
            }
        }
    });
    child.stderr.on("data", (chunk: Buffer) => { errorText += chunk.toString(); });
    const onGone = () => {
        if (helper === child) { helper = null; helperReady = null; physHeld = false; }
        for (const resolve of pending) resolve();
        pending = [];
        session.holding = false;
        updateMute();
    };
    child.on("exit", onGone);
    child.on("error", onGone);

    helperReady = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("The key helper did not start (PowerShell blocked?) " + errorText.slice(0, 200))), 15000);
        const onData = (chunk: Buffer) => {
            const text = chunk.toString();
            if (text.includes("ready")) {
                clearTimeout(timer);
                child.stdout.off("data", onData);
                resolve();
            } else if (text.includes("error")) {
                clearTimeout(timer);
                reject(new Error("The key helper failed: " + text.trim()));
            }
        };
        child.stdout.on("data", onData);
        child.on("exit", () => { clearTimeout(timer); reject(new Error("The key helper exited. " + errorText.slice(0, 200))); });
    });
    helperReady.catch(() => { if (helper === child) { child.kill(); helper = null; helperReady = null; } });
    return helperReady;
}

function sendToHelper(line: string): Promise<void> {
    return new Promise<void>(resolve => {
        if (!helper) return resolve();
        pending.push(resolve);
        helper.stdin.write(line + "\n");
    });
}

async function applySpec(keys: number[]) {
    const spec = keys.join(" ");
    if (spec !== helperSpec) {
        helperSpec = spec;
        physHeld = false;
        await sendToHelper("spec " + spec);
    }
}

/** Start the helper ahead of time (when you join a voice channel) so the first sound is not delayed. */
export async function pttWarmup(_: IpcMainInvokeEvent, spec: string): Promise<void> {
    try {
        const keys = parseKeys(spec);
        if (!keys) return;
        await startHelper();
        await applySpec(keys);
    } catch { }
}

export interface PttOptions {
    /** swallow the user's release of the key while the sound still plays (default true) */
    keepHeld?: boolean;
    /** silence the microphone while the sound plays unless the user physically holds the key */
    mute?: boolean;
}

export async function pttKeys(_: IpcMainInvokeEvent, action: "down" | "up", spec: string, options?: PttOptions): Promise<{ ok: boolean; error?: string; muteAvailable?: boolean; }> {
    try {
        if (action === "up") {
            if (watchdog) { clearTimeout(watchdog); watchdog = null; }
            if (helper) await sendToHelper("release");
            session.holding = false;
            session.muteUntil = Date.now() + MUTE_AFTER_RELEASE_MS;
            updateMute();
            return { ok: true };
        }

        const keys = parseKeys(spec);
        if (!keys) return { ok: false, error: `Unknown key "${spec}". Examples: F13, Ctrl+Shift+P, Numpad0, 0x75` };
        await startHelper();
        await applySpec(keys);

        // silence the mic first, then open push-to-talk, so no room noise slips through
        session.mute = !!options?.mute;
        session.holding = true;
        updateMute();
        await sendToHelper("hold " + (options?.keepHeld === false ? "0" : "1"));

        // never leave a key stuck down if the renderer disappears
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => { void sendToHelper("release"); session.holding = false; updateMute(); }, 70_000);
        let gateFile = true;
        if (session.mute) {
            try { ensureOpen(); } catch { gateFile = false; }
        }
        return { ok: true, muteAvailable: gateFile };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export function pttShutdown(): void {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    session.holding = false;
    session.mute = false;
    session.muteUntil = 0;
    updateMute();
    if (helper) {
        try { helper.stdin.write("quit\n"); helper.stdin.end(); } catch { }
        const h = helper;
        setTimeout(() => h.kill(), 500);
        helper = null;
        helperReady = null;
        physHeld = false;
    }
}
