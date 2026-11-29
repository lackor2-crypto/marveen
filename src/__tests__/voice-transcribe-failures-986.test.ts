// #986: what the transcribe command and the weekly self-test do when something is not as usual. The real Python code
// runs; the cloud service, ffmpeg / ffprobe, the voice and the local model are stand-ins.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROJECT_ROOT } from '../config.js'

const CODE = join(PROJECT_ROOT, 'scripts', 'voice', '_vtools.py')
const MB = 1024 * 1024
let dir = ''
let bin = ''

// Loads _vtools.py, replaces everything outside it, then runs one of its commands.
const HARNESS = `
import importlib.util, io, json, os, sys, types, urllib.error, urllib.request
spec = importlib.util.spec_from_file_location("vt", sys.argv[1])
vt = importlib.util.module_from_spec(spec); spec.loader.exec_module(vt)
cloud = os.environ.get("FAKE_CLOUD", "text:felho")
vt._groq_key = lambda: None if cloud == "nokey" else "test-key"
def fake_urlopen(req, timeout=None):
    sys.stderr.write("UPLOAD %d\\n" % len(req.data))
    if cloud == "413":
        raise urllib.error.HTTPError(req.full_url, 413, "Payload Too Large", {}, io.BytesIO(b'{"error":{"message":"file is too large"}}'))
    return io.BytesIO(json.dumps({"text": cloud.split(":", 1)[1]}).encode())
urllib.request.urlopen = fake_urlopen
class Seg:
    def __init__(self, text): self.text = text
class Model:
    def __init__(self, *a, **k): pass
    def transcribe(self, path, **k): return ([Seg(os.environ.get("FAKE_LOCAL", "helyi"))], None)
fw = types.ModuleType("faster_whisper"); fw.WhisperModel = Model
sys.modules["faster_whisper"] = fw
vt.VENV_PY = os.environ.get("FAKE_PY", sys.executable)
cmd = sys.argv[2]
if cmd == "transcribe": vt.transcribe(sys.argv[3], os.environ["EMPTY_STATE"])
elif cmd == "canary": vt.canary("voice.onnx", sys.argv[3])
`

function tool(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(bin, name), 0o755)
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice986f-'))
  bin = join(dir, 'bin')
  mkdirSync(bin)
  // A file whose name says "mute" has no sound track; everything else has one.
  tool('ffprobe', 'for a in "$@"; do case "$a" in *mute*) exit 0;; esac; done\ncase "$*" in *stream=index*) echo 0;; *) echo 3.0;; esac')
  // The extracted sound track: small, whatever went in.
  tool('ffmpeg', 'for a in "$@"; do out="$a"; done\nprintf soundtrack > "$out"')
  tool('python', 'exit 0') // the voice (piper)
  for (const [name, size] of [['talk.m4a', 1000], ['mute.mp4', 1000], ['big.mp4', 40 * MB]] as const) {
    writeFileSync(join(dir, name), '')
    truncateSync(join(dir, name), size)
  }
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('python3', ['-I', '-c', HARNESS, CODE, ...args], {
    encoding: 'utf-8',
    env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: dir, EMPTY_STATE: dir, FAKE_PY: join(bin, 'python'), ...env },
  })
  const uploaded = Number(/UPLOAD (\d+)/.exec(r.stderr)?.[1] ?? 0)
  return { status: r.status, out: r.stdout.trim(), err: r.stderr, uploaded }
}

describe('#986 a transcription that cannot be done says so', () => {
  it('cloud only: a refused upload is an error with the reason, never an empty "nothing was said"', () => {
    const r = run(['transcribe', join(dir, 'talk.m4a')], { MARVEEN_STT_ENGINE: 'groq', FAKE_CLOUD: '413' })
    expect(r.status, r.err).not.toBe(0)
    expect(r.out).toBe('')
    expect(r.err).toContain('413')
    expect(r.err).toContain('file is too large')
  })

  it('cloud only without a key says what is missing', () => {
    const r = run(['transcribe', join(dir, 'talk.m4a')], { MARVEEN_STT_ENGINE: 'groq', FAKE_CLOUD: 'nokey' })
    expect(r.status, r.err).not.toBe(0)
    expect(r.err).toContain('groq-stt-key')
  })

  it('cloud only: real silence stays a successful empty answer', () => {
    const r = run(['transcribe', join(dir, 'talk.m4a')], { MARVEEN_STT_ENGINE: 'groq', FAKE_CLOUD: 'text:' })
    expect(r.status, r.err).toBe(0)
    expect(r.out).toBe('')
  })

  it('auto: a refused upload falls back to the local recogniser and says why', () => {
    const r = run(['transcribe', join(dir, 'talk.m4a')], { MARVEEN_STT_ENGINE: 'auto', FAKE_CLOUD: '413' })
    expect(r.status, r.err).toBe(0)
    expect(r.out).toBe('helyi')
    expect(r.err).toContain('413')
  })

  it('a big video goes up as its sound track, not as the whole file', () => {
    const r = run(['transcribe', join(dir, 'big.mp4')], { MARVEEN_STT_ENGINE: 'groq' })
    expect(r.status, r.err).toBe(0)
    expect(r.out).toBe('felho')
    expect(r.uploaded).toBeGreaterThan(0)
    expect(r.uploaded).toBeLessThan(MB)
  })

  it('a video without sound is named as such, with no program trace', () => {
    const r = run(['transcribe', join(dir, 'mute.mp4')], { MARVEEN_STT_ENGINE: 'local' })
    expect(r.status, r.err).not.toBe(0)
    expect(r.err).toContain('no sound track')
    expect(r.err).not.toContain('Traceback')
    expect(r.out).toBe('')
  })

  it('a missing file name without a folder is not sent to Telegram as a file id', () => {
    const r = run(['transcribe', 'nincs-ilyen.m4a'])
    expect(r.status).not.toBe(0)
    expect(r.err).toContain('no such file: nincs-ilyen.m4a')
  })
})

describe('#986 the weekly voice self-test', () => {
  const SAID = 'Ez egy heti hangteszt, minden rendben van.'

  it('passes when only a word or two of the machine voice is misheard (measured on the live machine)', () => {
    for (const heard of ['Ez egy seti ham test, minden rendben van.', 'Ez egy csetham test, minden rendben van.']) {
      const r = run(['canary', SAID], { FAKE_LOCAL: heard })
      expect(r.status, `${heard} ${r.out} ${r.err}`).toBe(0)
      expect(JSON.parse(r.out).passed).toBe(true)
    }
  })

  it('still fails when the stack hears nothing or something else', () => {
    for (const heard of ['', 'Köszönöm, hogy megnézted a videót!', 'Ez egy']) {
      const r = run(['canary', SAID], { FAKE_LOCAL: heard })
      expect(r.status, `${heard} ${r.out}`).toBe(1)
      expect(JSON.parse(r.out).passed).toBe(false)
    }
  })
})
