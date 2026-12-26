import base64
import hashlib
import json
import secrets
import subprocess
from dataclasses import dataclass
from pathlib import Path

MIB = 1024**2
TAKEN = "2024-06-15T12:34:56.000Z"
GPS = (50.0875, 14.4213)


def run(*args):
    return subprocess.run(args, capture_output=True, check=True, timeout=180).stdout


def ffmpeg(*args):
    return run("ffmpeg", "-nostdin", "-v", "error", "-xerror", "-filter_threads", "2", *args)


def inspect(path):
    stream = json.loads(
        run(
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name,width,height",
            "-of",
            "json",
            path,
        )
    )["streams"][0]
    ffmpeg("-threads", "2", "-i", path, "-frames:v", "1", "-f", "null", "-")
    return stream


@dataclass
class Fixture:
    path: Path

    def __post_init__(self):
        self.size = self.path.stat().st_size
        with self.path.open("rb") as source:
            self.digest = hashlib.file_digest(source, "sha1").digest()
            source.seek(0)
            self.sha256 = hashlib.file_digest(source, "sha256").digest()
        self.hex = self.digest.hex()
        self.checksum = base64.b64encode(self.digest).decode()
        self.fields = {
            "fileCreatedAt": "2023-01-02T03:04:05.000Z",
            "fileModifiedAt": TAKEN,
            "filename": self.path.name,
        }

    def multipart(self):
        boundary = secrets.token_hex(16)
        parts = [
            f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'
            for key, value in self.fields.items()
        ]
        mime = "image/jpeg" if self.path.suffix == ".jpg" else "video/quicktime"
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="assetData"; '
            f'filename="{self.path.name}"\r\nContent-Type: {mime}\r\n\r\n'
        )
        data = "".join(parts).encode() + self.path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
        return data, {
            "Content-Type": f"multipart/form-data; boundary={boundary}",
            "x-immich-checksum": self.checksum,
        }


def photo(folder, text=False):
    path = folder / f"photo-{secrets.token_hex(8)}.jpg"
    seed = secrets.randbelow(2**30)
    source = f"testsrc2=size=1280x800,noise=alls=22:all_seed={seed}"
    if text:
        fonts = [
            Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"),
            *Path("/nix/store").glob("*-dejavu-fonts*/share/fonts/truetype/DejaVuSans.ttf"),
        ]
        font = next((f"fontfile={p}:" for p in fonts if p.is_file()), "")
        source = (
            f"color=white:size=1280x800,drawtext={font}text=SUNSHINE:fontcolor=black:fontsize=160:"
            "x=(w-text_w)/2:y=(h-text_h)/2"
        )
    ffmpeg("-f", "lavfi", "-i", source, "-frames:v", "1", "-threads", "2", "-q:v", "3", path)
    run(
        "exiftool",
        "-overwrite_original",
        "-Make=DSVerify",
        "-Model=Test Camera",
        "-DateTimeOriginal=2024:06:15 12:34:56",
        "-OffsetTimeOriginal=+00:00",
        f"-GPSLatitude={GPS[0]}",
        "-GPSLatitudeRef=N",
        f"-GPSLongitude={GPS[1]}",
        "-GPSLongitudeRef=E",
        f"-ImageDescription={path.stem}",
        path,
    )
    return Fixture(path)


def video(folder, large=False):
    path = folder / f"video-{secrets.token_hex(8)}.mov"
    seed = secrets.randbelow(2**30)
    source = f"testsrc2=size=1280x720:rate=12,noise=alls=65:allf=t:all_seed={seed}"
    limit = ["-fs", str(108 * MIB), "-t", "90"] if large else ["-t", "2"]
    ffmpeg(
        "-f",
        "lavfi",
        "-i",
        source,
        "-threads",
        "2",
        "-c:v",
        "mjpeg",
        "-q:v",
        "3" if large else "10",
        "-metadata",
        f"creation_time={TAKEN}",
        "-movflags",
        "+faststart",
        *limit,
        path,
    )
    fixture = Fixture(path)
    if large and fixture.size <= 100 * MIB:
        raise ValueError("undersized video")
    return fixture
