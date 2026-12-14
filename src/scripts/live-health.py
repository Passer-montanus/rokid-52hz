"""Convert an explicitly selected export to a minimal whale ingest batch, entirely offline."""
import argparse
import csv
import io
import json
import math
import os
import re
import stat
import sys
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from xml.parsers import expat

DAY = 86400000
REST = "HKQuantityTypeIdentifierRestingHeartRate"
STEPS = "HKQuantityTypeIdentifierStepCount"
SLEEP = "HKCategoryTypeIdentifierSleepAnalysis"
ASLEEP = {"HKCategoryValueSleepAnalysisAsleep" + label
          for label in ("", "Core", "Deep", "REM", "Unspecified")}
MAX_XML = 8 * 1024**3


def require(condition):
    if not condition:
        raise ValueError("invalid_export")


def timestamp(value, date_allowed=False):
    if re.fullmatch("[0-9]{13}", value):
        return int(value)
    if date_allowed and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
        value += "T00:00:00+00:00"
    if re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4}", value):
        value = value[:19] + value[20:23] + ":" + value[23:]
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    require(parsed.tzinfo is not None)
    return int(parsed.timestamp() * 1000)


def number(value, low, high, integer=False):
    require(isinstance(value, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value))
    n = float(value)
    require(math.isfinite(n) and low <= n <= high and (not integer or n.is_integer()))
    return int(n) if integer else n


def rows_csv(file, now):
    require(os.fstat(file.fileno()).st_size <= 4 * 1024**2)
    reader = csv.DictReader(io.TextIOWrapper(file, encoding="utf-8-sig", newline=""))
    cols = set(reader.fieldnames or [])
    daily = cols == {"at", "restingBpm", "sleepHours", "steps"}
    require(len(cols) == len(reader.fieldnames or []) and
            (daily or cols in ({"at", "heartRateBpm", "active"},
                              {"at", "heartRateBpm", "active", "steps"})))
    rows = {}
    for i, src in enumerate(reader):
        require(i < 8192 and set(src) == cols)
        at = timestamp(src["at"], daily)
        require(0 <= at <= now)
        if at < (now // DAY - 28) * DAY:
            continue
        row = {"at": at}
        if daily:
            require(at // DAY < now // DAY)
            row["restingBpm"] = number(src["restingBpm"], 30, 150)
            row["sleepHours"] = number(src["sleepHours"], 0, 24)
        else:
            require(src["active"] in ("true", "false", "1", "0"))
            row["active"] = src["active"] in ("true", "1")
            row["heartRateBpm"] = number(src["heartRateBpm"], 25, 250)
        if "steps" in cols:
            row["steps"] = number(src["steps"], 0, 100000, True)
        index = at // DAY if daily else at
        require(index not in rows or row == rows[index])
        rows[index] = row
    return {"days" if daily else "windows": [rows[k] for k in sorted(rows)]}


def sleep_union(intervals):
    # A summary and detailed stages may cover exactly the same minutes.
    total = end = 0
    for start, stop in sorted(intervals):
        total += max(0, stop - max(start, end))
        end = max(end, stop)
    return round(total / 3600000, 4)


def read_health(stream, now, selected):
    end_day = now // DAY
    lower, upper = (end_day - 28) * DAY, end_day * DAY
    cutoff = datetime.fromtimestamp((lower - 3 * DAY) / 1000, timezone.utc).date().isoformat()
    by_source = defaultdict(lambda: defaultdict(lambda: defaultdict(dict)))
    parser = expat.ParserCreate()
    depth = count = 0

    def refuse(*_):
        raise ValueError("unsafe_export")

    def enter(name, attrs):
        nonlocal depth, count
        depth += 1
        require(depth <= 48)
        if depth == 1:
            require(name == "HealthData")
        kind = attrs.get("type")
        if depth != 2 or name != "Record" or kind not in (REST, STEPS, SLEEP):
            return
        origin = attrs.get("sourceName")
        if not origin or (selected is not None and origin != selected):
            return
        if attrs["startDate"][:10] < cutoff:
            return
        start, stop = timestamp(attrs["startDate"]), timestamp(attrs["endDate"])
        require(0 <= start <= stop <= now and stop - start <= 2 * DAY)
        if start >= upper or stop < lower:
            return
        count += 1
        require(count <= 500000 and len(origin) <= 512)
        val = attrs["value"]
        if kind == SLEEP:
            if val not in ASLEEP or stop == start:
                return
            for day in range(max(start, lower) // DAY, (min(stop, upper)-1) // DAY + 1):
                cut = max(start, day * DAY), min(stop, (day+1) * DAY)
                by_source[origin][kind][day][cut] = True
        elif lower <= start < upper:
            index = start // DAY
            samples = by_source[origin][kind][index]
            if kind == REST:
                require(attrs.get("unit") == "count/min")
                v = number(val, 30, 150)
            else:
                require(attrs.get("unit") == "count")
                v = number(val, 0, 100000, True)
            key = start, stop
            require(key not in samples or samples[key] == v)
            samples[key] = v
        require(len(by_source) <= 512)

    def leave(_):
        nonlocal depth
        depth -= 1

    parser.StartElementHandler = enter
    parser.EndElementHandler = leave
    parser.EntityDeclHandler = refuse
    parser.ExternalEntityRefHandler = refuse
    parser.SetParamEntityParsing(expat.XML_PARAM_ENTITY_PARSING_NEVER)
    size = 0
    while True:
        piece = stream.read(256 * 1024)
        size += len(piece)
        require(size <= MAX_XML)
        parser.Parse(piece, not piece)
        if not piece:
            break

    # Do not add phone and watch step counts. Pick the single source with the
    # most complete days for all three metrics. Ties require an explicit choice.
    def complete(source):
        return set(source[REST]) & set(source[STEPS]) & set(source[SLEEP])

    candidates = [(len(complete(s)), s) for s in by_source.values() if complete(s)]
    if not candidates:
        return {"days": []}
    candidates.sort(key=lambda item: item[0], reverse=True)
    if len(candidates) > 1 and candidates[0][0] == candidates[1][0]:
        raise LookupError("choose_one")
    source = candidates[0][1]
    days = []
    for day in sorted(complete(source)):
        readings = source[REST][day]
        latest = max(readings)
        steps = sum(source[STEPS][day].values())
        require(steps <= 100000)
        days.append({"at": latest[0], "restingBpm": readings[latest],
                     "sleepHours": sleep_union(source[SLEEP][day]), "steps": steps})
    return {"days": days}


def read_export(file, now, selected=None):
    path = Path(file)
    require(stat.S_ISREG(path.lstat().st_mode))
    with path.open("rb") as stream:
        if path.suffix.lower() == ".csv":
            require(selected is None)
            batch = rows_csv(stream, now)
        elif path.suffix.lower() == ".xml":
            batch = read_health(stream, now, selected)
        else:
            require(path.suffix.lower() == ".zip")
            with zipfile.ZipFile(stream) as archive:
                choices = [i for i in archive.infolist() if not i.is_dir()
                           and Path(i.filename).name.lower() in ("export.xml", "导出.xml", "匯出.xml")]
                require(len(choices) == 1 and choices[0].file_size <= MAX_XML)
                # Never extract an archive, including GPX, ECGs or photographs.
                with archive.open(choices[0]) as xml:
                    batch = read_health(xml, now, selected)
    return {"source": "provided", **batch}


def main():
    parser = argparse.ArgumentParser(description="仅在本机整理健康导出。默认只检查，不写入或联网。")
    parser.add_argument("file", help="Apple 健康 ZIP / XML，或鲸遇日汇总、心率窗口 CSV")
    parser.add_argument("--source", help="限定 Apple 健康 sourceName，防止不同来源重复计数")
    parser.add_argument("--out", help="新建仅本人可读的鲸遇 JSON，父目录须为本人 0700 私有目录")
    args = parser.parse_args()
    now = int(datetime.now(timezone.utc).timestamp() * 1000)
    batch = read_export(args.file, now, args.source)
    days, windows = len(batch.get("days", [])), len(batch.get("windows", []))
    if not days and not windows:
        print("近 28 个完整 UTC 日未找到同一来源的有效记录。未生成数据。", file=sys.stderr)
        return 2
    content = json.dumps(batch, separators=(",", ":"), allow_nan=False).encode()
    require(len(content) <= 1024**2)
    if args.out:
        dest = Path(args.out)
        folder = dest.parent.lstat()
        require(stat.S_ISDIR(folder.st_mode) and folder.st_uid == os.getuid() and not folder.st_mode & 0o077)
        output = open(dest, "xb", opener=lambda p, flags: os.open(p, flags, 0o600))
        try:
            with output:
                output.write(content)
                output.flush()
                os.fsync(output.fileno())
        except BaseException:
            dest.unlink(missing_ok=True)
            raise
    print(f"有效日 {days}，心率窗口 {windows}。"+("已生成本机私有摘要。" if args.out else "仅检查，未写入。"))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except LookupError as error:
        print("有效天数相同，请用 --source 选定一个数据源。" if str(error) == "choose_one" else
              "数据字段不完整，未导入。", file=sys.stderr)
        sys.exit(2)
    except Exception:
        print("无法整理。请核对文件格式、时间范围及输出目录权限。不会覆盖已有文件。", file=sys.stderr)
        sys.exit(2)
