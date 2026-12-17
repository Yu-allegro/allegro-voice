"""Compare two isolated Studio stress directories. Requires PyAV and NumPy."""
import argparse
import json
from fractions import Fraction
from pathlib import Path

import av
import numpy as np


def decode(path):
    frames, audio = [], bytearray()
    with av.open(str(path)) as movie:
        video, sound = movie.streams.video[0], movie.streams.audio[0]
        assert video.codec_context.name == "prores" and video.profile == "4444", path
        assert sound.codec_context.name == "pcm_s16le" and sound.codec_context.sample_rate == 44100, path
        assert len(movie.streams) == 2 and video.average_rate == 30, path
        for stream in (video, sound):
            assert stream.start_time == 0 and stream.duration * stream.time_base == Fraction(1, 2), path
            stream.codec_context.thread_count = 1
        samples = 0
        for frame in movie.decode():
            if isinstance(frame, av.AudioFrame):
                assert frame.pts * frame.time_base == Fraction(samples, sound.codec_context.sample_rate), path
                samples += frame.samples
                audio.extend(frame.to_ndarray().tobytes())
            else:
                assert frame.pts * frame.time_base == Fraction(len(frames), 30), path
                assert frame.duration * frame.time_base == Fraction(1, 30), path
                assert (frame.width, frame.height, frame.format.name) == (320, 180, "yuva444p12le"), path
                assert (frame.colorspace, frame.color_range) == (1, 1), path
                # Exclude allocator padding. Compare native Y, U, V and alpha at full precision.
                frames.append(np.stack([np.ndarray((180, 320), "<u2", plane,
                                                   strides=(plane.line_size, 2)) for plane in frame.planes]))
        assert len(frames) == 15 and samples == 22050, path
        return frames, audio


def compare(old, new, count):
    worst = np.zeros(4)
    identical = 0
    for i in range(count):
        name = f"stress-{i}.mov"
        a, pcm_a = decode(old / "exports" / name)
        b, pcm_b = decode(new / "exports" / name)
        assert pcm_a == pcm_b, f"{name}: PCM changed"
        for j, (src, dst) in enumerate(zip(a, b, strict=True)):
            if np.array_equal(src, dst):
                identical += 1
                continue
            delta = src.astype(np.float32) - dst
            mse = np.mean(delta * delta, axis=(1, 2), dtype=np.float64)
            worst = np.maximum(worst, mse)
            assert np.all(mse <= 4095**2 / 1e5), f"{name} frame {j}: below 50 dB, MSE {mse}"
    print(json.dumps(dict(clips=count, frames=count*15, identical=identical,
                          min_psnr_db=[round(10*np.log10(4095**2/v), 2) if v else "exact" for v in worst])))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("old", type=Path)
    parser.add_argument("new", type=Path)
    parser.add_argument("--count", type=int, default=1000)
    args = parser.parse_args()
    if not __debug__ or args.count <= 0:
        parser.error("Use enabled assertions and a positive clip count")
    compare(args.old, args.new, args.count)
