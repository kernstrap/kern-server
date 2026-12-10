#!/usr/bin/env python3
"""Turn the iOS freeze and crash reports in a Kern report into readable call stacks (runs on the build machine).

    python3 symbolicate.py <K-XXXX.diag.json.gz> > K-XXXX.sym.txt

Each frame of Kern's own binaries is looked up in the debug symbols kept per build (one zip per
version and commit with a .uuids list beside it) with Xcode's `atos`. Frames of iOS itself
are printed by library name and offset. A build whose symbols are not kept prints offsets only and says so.
Driven by symbolicate.sh, which copies the file in and the result back.
"""
import datetime
import gzip
import json
import pathlib
import subprocess
import sys
import tempfile
import zipfile

DSYMS = pathlib.Path.home() / "kern-dsyms"
LOAD = 0x100000000


def uuid_index():
    index = {}
    for listing in DSYMS.glob("*.uuids"):
        for line in listing.read_text().splitlines():
            parts = line.split()
            if len(parts) >= 3 and parts[0] == "UUID:":
                binary = line.rsplit("/", 1)[-1]
                index[parts[1].upper()] = (listing.with_suffix(".zip"), binary)
    return index


class Symbols:
    def __init__(self):
        self.index = uuid_index()
        self.opened = {}
        self.tmp = tempfile.TemporaryDirectory()

    def dwarf(self, uuid):
        found = self.index.get((uuid or "").upper())
        if not found:
            return None
        archive, binary = found
        key = str(archive)
        if key not in self.opened:
            target = pathlib.Path(self.tmp.name) / archive.stem
            with zipfile.ZipFile(archive) as z:
                z.extractall(target)
            self.opened[key] = target
        hits = list(self.opened[key].glob(f"*.dSYM/Contents/Resources/DWARF/{binary}"))
        return hits[0] if hits else None

    def names(self, uuid, offsets):
        path = self.dwarf(uuid)
        if not path or not offsets:
            return {}
        addresses = [hex(LOAD + o) for o in offsets]
        out = subprocess.run(["xcrun", "atos", "-arch", "arm64", "-o", str(path), "-l", hex(LOAD), *addresses],
                             capture_output=True, text=True).stdout.splitlines()
        return dict(zip(offsets, out))


def walk(frames, depth=0):
    """MetricKit nests each caller under the frame it called: flatten to a list, innermost first."""
    for frame in frames or []:
        yield frame
        yield from walk(frame.get("subFrames"), depth + 1)


def main(path):
    items = json.loads(gzip.decompress(pathlib.Path(path).read_bytes()))
    symbols = Symbols()
    for item in items:
        payload = item.get("payload") or {}
        print(f"=== {', '.join(item.get('kinds') or [])} · app version {item.get('appVersion')} (the Kern version is in the report details) · {datetime.datetime.fromtimestamp(item.get('at') or 0):%Y-%m-%d %H:%M}")
        for kind in ("hangDiagnostics", "crashDiagnostics", "cpuExceptionDiagnostics",
                     "diskWriteExceptionDiagnostics", "appLaunchDiagnostics"):
            for diag in payload.get(kind) or []:
                meta = diag.get("diagnosticMetaData") or {}
                print(f"--- {kind}: " + ", ".join(f"{k}={v}" for k, v in meta.items()
                                                  if k in ("hangDuration", "exceptionType", "signal", "terminationReason",
                                                           "appBuildVersion", "osVersion", "platformArchitecture")))
                tree = diag.get("callStackTree") or {}
                for n, stack in enumerate(tree.get("callStacks") or []):
                    frames = list(walk(stack.get("callStackRootFrames")))
                    if not frames:
                        continue
                    label = "thread (the one iOS blamed)" if stack.get("threadAttributed") else f"thread {n}"
                    print(f"  {label}")
                    wanted = {}
                    for f in frames:
                        wanted.setdefault(f.get("binaryUUID"), set()).add(f.get("offsetIntoBinaryTextSegment", 0))
                    named = {uuid: symbols.names(uuid, sorted(offs)) for uuid, offs in wanted.items()}
                    missing = False
                    for f in frames[:60]:
                        uuid = f.get("binaryUUID")
                        off = f.get("offsetIntoBinaryTextSegment", 0)
                        name = named.get(uuid, {}).get(off)
                        binary = f.get("binaryName", "?")
                        if not name and binary.startswith(("NOOP", "Kern")):
                            missing = True
                        print(f"    {binary:<22} {name or hex(off)}")
                    if len(frames) > 60:
                        print(f"    … {len(frames) - 60} more frames")
                    if missing:
                        print("    (no symbols kept for this build of Kern: offsets only)")
        print()


if __name__ == "__main__":
    main(sys.argv[1])
