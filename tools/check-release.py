"""Read-only final consistency check. Reports hashes, never configuration values."""
from argparse import ArgumentParser
from hashlib import sha256
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
from stat import S_IMODE
import sys
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
src = root / "src"
parser = ArgumentParser(description="检查本机生成的 v0.3 佩戴者 AIX，默认对照 Studio 当前记录")
parser.add_argument("aix", type=Path)
parser.add_argument("--candidate", action="store_true", help="仅校验本机构建，使用该修订独立的清单")
args = parser.parse_args()
aix = args.aix.resolve(strict=True)
private = src / ".private/v03"
device = re.fullmatch(r"device-([0-9.]+)-53203", aix.parent.parent.name)
if (aix.parent.parent.parent != private or not device
        or not re.fullmatch(r"jingyu-build-[\w-]+", aix.parent.name)):
    raise SystemExit("只检查本版私有目录内生成的设备包")
if sys.flags.optimize:
    raise SystemExit("检查时请开启断言")
host = IPv4Address(device[1])
revision = "R3.24"
if host == IPv4Address("127.0.0.1"):
    assert not args.candidate and aix.name == "jingyu-v03-sender.aix"
else:
    assert any(host in IPv4Network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
    wifi = re.fullmatch(r"Jingyu-WiFi-0\.3\.0-R3(\d+)-([0-9a-f]{8})\.aix", aix.name)
    assert wifi and sha256(aix.read_bytes()).hexdigest().startswith(wifi[2])
    revision = "R3." + wifi[1]
    record = f"studio-release.R3{wifi[1]}.json" if args.candidate else "studio-release.json"
    release = json.loads((private / record).read_text())
    assert release["file"] == str(aix.relative_to(private))
    assert release["ip"] == str(host) and release["port"] == 53203
    assert release["sha256"] == sha256(aix.read_bytes()).hexdigest()
assert S_IMODE(aix.stat().st_mode) == 0o600
proof = root / "handoff" / revision
archived = not args.candidate and (proof / "交付").is_dir()
delivery = (proof if archived else root) / "交付"
package = delivery / "鲸遇-v0.3.0-源码.zip"
playback = delivery / "鲸遇-v0.3.0-镜片回放.html"
if archived:
    for path in (package, playback, delivery / "验收说明.md"):
        assert (sha256(path.read_bytes()).hexdigest() + "  " + path.name) in (
            delivery / "SHA256SUMS").read_text().splitlines()
print(revision, "本机候选" if args.candidate else "已归档交付" if archived else "当前交付")
assert len(list(delivery.glob("*.aix"))) == 0

def digest(data):
    return sha256(data).hexdigest()

def read_json(z, name):
    return json.loads(z.read(name))

with ZipFile(package) as z, ZipFile(aix) as app:
    assert z.testzip() is None and app.testzip() is None
    members = z.namelist()
    assert len(members) == len(set(members))
    manifest = dict((line[66:], line[:64]) for line in z.read("SHA256SUMS").decode().splitlines())
    assert sorted([*manifest, "SHA256SUMS"]) == sorted(members)
    for name, expected in manifest.items():
        assert not name.startswith("/") and ".." not in Path(name).parts, name
        assert not re.search(r"(^|/)(\.private|\.env|node_modules|baseline|review|handoff|\.git|dist|coverage)(/|$)|\.(aix|log|zip|tap)$", name), name
        data = z.read(name)
        assert digest(data) == expected, name
        assert not re.search(rb"t3-thread://|/Users/[^/\n]+/|Bearer [A-Za-z0-9._~-]{22,}|-----BEGIN [A-Z ]*PRIVATE KEY", data), name
        if not archived and name not in ("package.json", "agent/app.json", "agent/AGENTS.md", "agent/package.json"):
            assert data == (src / name).read_bytes(), name
    assert z.getinfo("打开鲸遇.command").external_attr >> 16 & 0o111
    assert read_json(z,"package.json")["version"] == read_json(z,"package-lock.json")["version"] == "0.3.0"
    assert {"agent/configuration.js","agent/lib/agora-aiui/rtm-vendor.js"}.isdisjoint(members)
    assert read_json(z,"agent/app.json") == read_json(app,"app.json")
    assert read_json(z,"agent/package.json") == read_json(app,"package.json")
    assert app.read("AGENTS.md")==z.read("agent/AGENTS.md")==z.read("scripts/stage/guide.md")
    paths=app.namelist()
    assert len(paths)==len(set(paths))
    assert not any(p.startswith(("pages/inbox/","tests/","node_modules/",".private/")) for p in paths)
    meta=read_json(app,"app.json")
    assert meta["agentName"]=="鲸遇" and meta["pages"]==["pages/meet/index"]
    assert sorted(meta["permissions"])==["CAMERA","INTERNET","RECORD_AUDIO"]
    assert read_json(app,"package.json")["version"]=="0.3.0"
    lens=[p for p in paths if p.startswith("pages/meet/")]
    assert len(lens)>=15 and "pages/meet/index.ink" in lens
    # The AIX tool minifies JavaScript. Compare binary output with an AIX
    # built from the verified, unpacked source using throwaway authorization.
    hashes=(proof / "镜片构建.sha256").read_text().splitlines()
    expected={line[66:]:line[:64] for line in hashes}
    assert sorted(expected)==sorted(lens)
    assert z.read("agent/pages/meet/index.ink")==app.read("pages/meet/index.ink")
    for p in lens:
        assert digest(app.read(p))==expected[p],p
    cfg=app.read("configuration.js")
    key=re.search(rb'Bearer ([A-Za-z0-9._~-]{24,})',cfg)
    assert key and cfg.count(key[1]) == 1
    assert re.findall(rb'https?://[0-9.]+:\d+', cfg) == [f"http://{host}:53203".encode()]
    assert all(key[1] not in z.read(p) for p in members)
    assert key[1] not in playback.read_bytes()
    print("通过",len(members),"个源码包条目",len(lens),"个镜片文件与解压后独立生成的 AIX 逐项一致")
    print("权限",", ".join(meta["permissions"]))
for path in [package,playback,aix]:
    print(digest(path.read_bytes()),path.name)
