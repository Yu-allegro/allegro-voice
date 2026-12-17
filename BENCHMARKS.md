# Studio 2.x local verification

## Studio 2.2.1 batch export

With separate copies of the same cached group (7441–7461), the local 2.2.0 release and the 2.2.1 development binary exported 1,000 transparent ProRes 4444 clips each. Both runs used 15 frames per clip at 320 × 180, 30 fps. One serial run per version on the same machine took 315.27 s and 206.93 s respectively. The latter took 104.15 s for the first half and 102.79 s for the second. The earlier 2.2.0 baseline was 284.03 s, so the magnitude of the improvement is machine- and run-dependent.

A separate 42-clip diagnostic compared the instrumented pre-fix build with the final implementation. Mean elapsed time per clip fell from 265.93 to 211.67 ms. Time waiting for frame writes fell from 116.92 to 74.17 ms and finalization from 23.42 to 14.92 ms. Frame writes overlap rendering. Small frames share a slot in groups of up to four. Each 15-frame clip uses four submissions, the last with three frames. Larger frames still use one frame per slot.

The stress checker compared all 15,000 decoded frames. 10,963 matched exactly. Worst per-frame PSNR across the individual Y, U, V and alpha planes was 68.68 dB. All audio samples matched exactly and timestamps and durations passed. See README for the test commands.

## Studio 2.0.1 optimization check

The original source and the updated Windows package alternated for three runs each on the same machine. Both builds included the added MP4 benchmark in `smoke.ts`. Each run started a fresh process against the same isolated copy of the 7.2.0.11 cache and exported 60 frames of entry 7441 at 60 fps. The timer includes encoder selection, color checks, rendering and finalization. A new process starts with an empty encoder cache.

| MP4 path | Original runs (ms) | Packaged runs (ms) | Median elapsed time |
| --- | --- | --- | --- |
| 1920×1080, WebCodecs with stream copy | 1150.5, 1172.4, 1186.0 | 975.0, 1149.5, 1113.6 | 1172.4 → 1113.6 (5.0% lower) |
| 3840×2160, FFmpeg NVENC with shared memory | 2730.6, 2715.4, 2762.2 | 2610.0, 2815.6, 2831.7 | 2730.6 → 2815.6 (3.1% higher) |

These short runs show no consistent 4K improvement. The 4K path used FFmpeg, so the WebCodecs queue changes did not apply to its frame stream. Both sizes passed frame count, rate, limited BT.709 and audio duration checks. The existing color test passed in all three MP4 modes. FFmpeg decoded fully transparent and fully opaque pixels in the first frames of both WebM and ProRes samples.

The 21-entry group test produced 1080p30 MP4s with zero start timestamps and matching audio and video durations. In a separate recovery check the checkpoint marked entry 7450 as failed and 7461 as unfinished. The packaged app rewrote only those two videos, preserved the modification times of the other 19 and cleared the checkpoint. The offline cached preparation test took 1.054 seconds for 1,000 preparations on this copy.

## Earlier Studio benchmarks

Windows x64, Node 24.18.1, FFmpeg 8.0 full, release builds. These results describe one workstation. Reproduction commands and fixture requirements are in [README](README.md#optional-checks). The baseline used the Studio renderer before these changes, instrumented with the same timed UHD export and seek loop. The repository moved the shared stage into Studio during this work. No 1.x deletion is counted as an optimization.

## Measurements

| Measurement | Baseline runs | Final runs | Median change |
| --- | --- | --- | --- |
| 3840×2160 ProRes 4444 with alpha, 30 frames at 60 fps, seconds | 21.658, 20.802, 17.569 | 3.431, 3.356, 3.395 | 6.13× throughput |
| WebView navigation to mounted catalog, ms | 1375, 1300, 1128 | 568, 571, 651 | 56% less time |
| Fresh profile process launch to empty catalog report, ms | 713, 799, 794 | 593, 617, 670 | 22% less time |
| Mean time per seek over 60 jumps, ms | 3.38, 2.42, 2.24 | 2.41, 2.96, 3.58 | 0.54 ms slower |

The cached tests used entry 7441, 261 groups and data version 7.2.0.11. The empty-profile test alternated executables, each with a new WebView directory. It polled for the report at 10 ms intervals. OS disk caches were not flushed. Seek timings include the stage update and draw submission. Display latency was not measured. The seek path now resets simulation state, and the frontend avoids updating unrelated list rows on each tick.

### Export cost

One uncompressed RGBA frame contains 33,177,600 bytes. At 60 fps, one pass through the raw stream requires 1.991 GB/s. The shared transport has two slots totaling 63.28 MiB at UHD. One slot may be written to the pipe while the other is being drawn. This excludes WebGL, textures, the browser, and FFmpeg's own allocations. The raw path still reads pixels from WebGL. The hardware MP4 path sends compressed chunks.

The old sender spent a median 17.89 seconds awaiting delivery. With shared memory this was 1.51 seconds and overlapped rendering. FFmpeg alone took 2.83 seconds with automatic threading to encode 30 comparable UHD frames from a local RGBA file to the null muxer. This is a reference measurement, not a physical lower bound. At 3.395 seconds per 30 frames, Studio achieved 8.84 fps. A 100× improvement over baseline would require about 144 fps, or 4.78 GB/s for a single pass through this pixel representation.

### Timing and fidelity

- Offline lip indices use integer frame products before division. At 44,100 Hz and 60 fps, 735 samples span a frame. At other rates, rounding the total sample count once bounds the ideal endpoint error to half a sample before codec and container quantization.
- A 1 kHz MP4 movie clock shortened a 230-frame, 30 fps AAC track from 338,100 to 338,071 samples. With the movie clock set to the sample rate, all 21 group MP4s had zero start timestamps and exactly equal audio and video track durations by integer cross multiplication. This checks container timing, not perceptual lip alignment.
- The WebM smoke clip decoded to 24,000 samples at 48 kHz. FFmpeg 8.0 emitted an Opus packet-header diagnostic during probing, also reproduced with a standalone audio-only FFmpeg control. WebM carries codec pre-skip and millisecond timestamps. Sample-exact playback on every decoder remains unverified.
- Entry 7450 MP4 preview versus decoded 32×32 RGB block means had mean absolute differences of 1.70, 1.07 and 1.38 levels for hardware-compatible, software and fast modes. These lossy outputs are not pixel-identical.
- Repeated GPU renders differed by up to one level in 19–26 of 27,648,000 raw bytes per 30-frame 640×360 sequence. The pre-change decoded hashes also differed. With `--software-rendering`, two independent launches and both transports produced identical raw comparisons and the same decoded video SHA-256 across six clips. The hash was `c94fe7ddf72c0a83191d0e5dddb838b1dc526620a42850567dae08bbc81d45e9`. WARP seeks took 65–69 ms. This is a single model, size and runtime check.

### Batch, interruption and memory

- Rotating through cached entries 7441–7461 for 1,000 preparations took 3.59 seconds before avoiding unchanged marker writes and 1.53 seconds on the final run.
- The stress run created 1,000 separate ProRes files in 290.34 seconds, cycling the same 21 entries at 320×180 and 15 frames per file. FFmpeg decoded the concatenated set with 15,000 frames, zero duplicates and zero drops. This run preceded the final MP4 clock and binary sequence checks. Other validation ran concurrently during part of the test.
- Sampled private memory ranged from 43 to 51 MiB for the host and 799 to 980 MiB across seven WebView2 processes. Samples near the beginning and end were 43/944 MiB and 45/957 MiB respectively. This excludes GPU allocations and separate FFmpeg processes. It does not establish a lifetime memory bound.
- A forced exit during the third group MP4 left two completed files and one incomplete temporary file. Restarting from the checkpoint completed all 21 outputs. The first file retained its SHA-256 and modification time. A cancellation test also covers the interval after FFmpeg exits and before rename. Power loss and every possible instruction boundary were not tested.
