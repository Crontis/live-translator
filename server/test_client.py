"""Stream an audio file to the server like the extension would; save the English reply.

    uv run test_client.py input.wav [out.wav] [--speed 4]
"""
import argparse, asyncio, json, subprocess, time
import numpy as np, soundfile as sf, websockets

async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("input"); ap.add_argument("out", nargs="?", default="out.wav")
    ap.add_argument("--hold", action="store_true", help="wait for the rest of unfinished phrases")
    ap.add_argument("--speed", type=float, default=1.0, help="send faster than real time")
    ap.add_argument("--url", default="ws://127.0.0.1:8765")
    a = ap.parse_args()
    pcm = subprocess.run(["ffmpeg", "-v", "error", "-i", a.input, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"],
                         capture_output=True, check=True).stdout
    pcm += b"\0" * 32000 * 2  # 2 s of trailing silence closes the last utterance
    out, sr = [], 24000
    while True:  # the first live connection makes the server load its models
        async with websockets.connect(a.url + "/status?mode=live") as ws:
            status = json.loads(await ws.recv())
        if status["state"] == "ready":
            break
        print(status["state"], status["detail"])
        if status["state"] != "loading":
            return
        await asyncio.sleep(2)
    async with websockets.connect(a.url + "/live", max_size=None) as ws:
        async def recv():
            nonlocal sr
            hdr = None
            async for m in ws:
                if isinstance(m, str):
                    hdr = json.loads(m)
                    if hdr["type"] != "tts":
                        continue
                    sr = hdr["sr"]
                    print(f"[{time.perf_counter()-t0:5.1f}s] #{hdr['seq']} {hdr.get('src_dur', '-')}s -> {hdr['tts_dur']}s: {hdr['text']}")
                else:
                    out.append(np.frombuffer(m, np.float32))
        await ws.send(json.dumps({"type": "config", "hold": a.hold}))
        t0 = time.perf_counter()
        r = asyncio.create_task(recv())
        step = 3200
        for i in range(0, len(pcm), step):
            await ws.send(pcm[i:i + step]); await asyncio.sleep(0.1 / a.speed)
        await asyncio.sleep(15)
        r.cancel()
    if out:
        sf.write(a.out, np.concatenate(out), sr); print("wrote", a.out)

asyncio.run(main())
