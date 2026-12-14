"""Rebuild two public, attributed replay series without reading any private data.

PMData: A Sports Logging Dataset. Thambawita et al., MMSys 2020.
https://doi.org/10.1145/3339825.3394926 · https://creativecommons.org/licenses/by/4.0/
"""
import argparse
from collections import defaultdict
from datetime import date, datetime, timedelta
from hashlib import sha256
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import zipfile
import zlib

URL = 'https://datasets.simula.no/downloads/pmdata.zip'
SIZE = 1416129266
# This is the original April 2020 release. Verify both the central index and
# the uncompressed JSONs. Do not silently change the selected participants.
INDEX = '1ad3270f3c4670be2dc72a5fe6fed6431678efff5968e58238bc7c40c87d65c1'
SHA = {
    'p01': {
        'resting_heart_rate': 'f18937b69bc5501e2a0f9da5a063c40ec55112bcd346baa41f5974c3cb3ab86d',
        'steps': '24149da71e88fc8d1c058ba932f4bda8acc48821b596dbdb88fc7cd66075429b',
        'sleep': '3e140bfcb86856861ca3a70c48fefaf50c3764d588e0c53afbf62ed1734846d8',
    },
    'p02': {
        'resting_heart_rate': 'f477f28122db257adc773d45995f0cfc98c3cdddf5d44d881c9f367d3c424b55',
        'steps': '9ea3ccb41615066de51a829827acf190d91b019a50785c390709cfdc921887c5',
        'sleep': 'fcd1f4fbe8a5d066cd3c1ecfed1cd4072cced6efe544e80f346f00ab488b9841',
    }
}


def require(condition):
    if not condition:
        raise ValueError("PMData version, structure or integrity mismatch")


def fetch(offset, length):
    # Request bounded pieces so that a flaky long download can retry just one
    # range. curl --retry on a pipe may otherwise append an incomplete copy.
    step = 128 * 1024
    data = bytearray()
    for begin in range(offset, offset + length, step):
        end = min(offset + length, begin + step)
        for attempt in range(3):
            try:
                value = subprocess.check_output(
                    ['curl', '-q', '-fsS', '--max-filesize', str(end-begin),
                     '--connect-timeout', '12', '--max-time', '40',
                     '-r', f'{begin}-{end-1}', URL])
                require(len(value) == end-begin)
                data.extend(value)
                break
            except subprocess.CalledProcessError:
                if attempt == 2:
                    raise
    return bytes(data)


def official_reader():
    # Read the directory and the six required members. Never extract the archive.
    tail = fetch(SIZE - 131072, 131072)
    require(sha256(tail).hexdigest() == INDEX)
    with zipfile.ZipFile(io.BytesIO(tail)) as z:
        entries = {e.filename: e for e in z.infolist()}

    def read(pid, kind):
        name = f'{pid}/fitbit/{kind}.json'
        entry = entries[name]
        require(entry.compress_type == 8 and entry.file_size < 12 * 1024**2)
        offset = SIZE - len(tail) + entry.header_offset
        section = fetch(offset, entry.compress_size + 301)
        require(section[:4] == b'PK\x03\x04')
        n, extra = struct.unpack_from('<HH', section, 26)
        start = 30 + n + extra
        require(section[30:30+n] == name.encode() and start <= 301)
        body = zlib.decompress(section[start:start+entry.compress_size], -15)
        require(len(body) == entry.file_size and zlib.crc32(body) == entry.CRC)
        return body

    return read


def aggregate(read, pid):
    def records(kind):
        data = read(pid, kind)
        require(sha256(data).hexdigest() == SHA[pid][kind])
        return json.loads(data)

    pulse = {}
    for row in records('resting_heart_rate'):
        value = row['value']
        day = row['dateTime'][:10]
        if value['date'] and 30 <= value['value'] <= 150:
            require(datetime.strptime(value['date'], '%m/%d/%y').date().isoformat() == day)
            require(day not in pulse)
            pulse[day] = value['value']
    sleep = defaultdict(list)
    for row in records('sleep'):
        if row['mainSleep'] is True and 0 < row['minutesAsleep'] <= 1440:
            sleep[row['dateOfSleep']].append(row['minutesAsleep'])
    steps = defaultdict(dict)
    ambiguous = set()
    for row in records('steps'):
        key, count = row['dateTime'], int(row['value'])
        day = key[:10]
        require(count >= 0)
        if steps[day].setdefault(key, count) != count:
            ambiguous.add(day)
    # Keep the observed total only, with no interpolation or imputation.
    return {date.fromisoformat(d): dict(date=d, restingBpm=pulse[d],
                                        sleepHours=sleep[d][0] / 60, steps=sum(steps[d].values()))
            for d in (pulse.keys() & sleep.keys() & steps.keys()) - ambiguous if len(sleep[d]) == 1}


def build(read):
    first, second = (aggregate(read, pid) for pid in ('p01', 'p02'))
    common = sorted(first.keys() & second.keys())
    # Pick the most complete shared 28-day window, latest on ties. No scores
    # or target thresholds participate in the selection.
    chosen = max(([d for d in common if end-timedelta(days=27) <= d <= end] for end in common),
                 key=lambda days: (len(days), days[-1]))
    require(7 <= len(chosen) <= 28)
    return {
        'dataset': 'PMData: A Sports Logging Dataset',
        'authors': 'Vajira Thambawita et al. (2020)',
        'doi': 'https://doi.org/10.1145/3339825.3394926',
        'source': 'https://datasets.simula.no/pmdata/',
        'license': 'https://creativecommons.org/licenses/by/4.0/',
        'changes': 'Fitbit p01 and p02. Shared dates, main sleep minutes / 60, observed step sums per date, original resting BPM. Date-shifted by replay only.',
        'sender': [first[d] for d in chosen], 'peer': [second[d] for d in chosen],
    }


def main():
    args = argparse.ArgumentParser(description='复核公开数据，只向 stdout 输出两份日汇总。')
    src = args.add_mutually_exclusive_group(required=True)
    src.add_argument('--download', action='store_true', help='使用原始发布包中的六个文件')
    src.add_argument('--from-directory', type=Path, help='本地 PMData 根目录，含 p01 与 p02')
    opt = args.parse_args()
    read = official_reader() if opt.download else (
        lambda pid, kind: (opt.from_directory / pid / 'fitbit' / (kind + '.json')).read_bytes())
    json.dump(build(read), sys.stdout, ensure_ascii=False, allow_nan=False, indent=2)
    print()


if __name__ == '__main__':
    main()
