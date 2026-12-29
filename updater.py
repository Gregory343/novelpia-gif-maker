"""노벨GIF ZIP 업데이트 도우미 (server.js 가 호출).

  extract  : ZIP 을 검증(Zip Slip 차단)하고 앱 파일만 임시 폴더에 풉니다.
  apply    : 임시 폴더의 앱 파일을 설치 폴더에 복사합니다. 바뀌는 파일은 먼저 백업합니다.
  rollback : apply 가 만든 백업으로 되돌립니다.

사용자 데이터(output/, uploads/, temp/, promo/, node_modules/, config.local.json, .git/)는
허용 목록에 없으므로 읽지도 쓰지도 않습니다.
"""
import argparse
import json
import os
import re
import shutil
import stat
import sys
import time
import zipfile

APP_NAME = 'novelpia-gif-maker'
ROOT_FILES = {
    'server.js', 'motion.py', 'inpaint.py', 'overlay.py', 'updater.py', 'package.json', 'package-lock.json',
    'README.md', 'CHANGELOG.md', '실행하기.bat', '모바일_원격실행하기.bat',
}
PROTECTED = {'output', 'uploads', 'temp', 'promo', 'node_modules', '.git', '__pycache__', 'config.local.json'}
REQUIRED = ('server.js', 'package.json', 'public/index.html')
MAX_ENTRIES = 2000
MAX_TOTAL = 200 * 1024 * 1024


class UpdateError(Exception):
    pass


def is_app_file(rel):
    parts = rel.split('/')
    if any(p.lower() in PROTECTED for p in parts):
        return False
    return rel in ROOT_FILES or (len(parts) > 1 and parts[0] == 'public')


def safe_parts(name):
    """ZIP 안의 경로가 설치 폴더를 벗어날 수 있으면 오류."""
    parts = name.rstrip('/').split('/')
    bad = '\\' in name or ':' in name or name.startswith('/') or '\0' in name or any(
        p in ('', '.', '..') or p != p.rstrip('. ') for p in parts)
    if bad:
        raise UpdateError('업데이트 파일에 위험한 경로가 있어 중단했습니다: ' + name.replace('\n', ' ')[:100])
    return parts


def extract(zip_path, stage):
    with zipfile.ZipFile(zip_path) as archive:
        infos = archive.infolist()
        if len(infos) > MAX_ENTRIES or sum(i.file_size for i in infos) > MAX_TOTAL:
            raise UpdateError('업데이트 파일이 비정상적으로 큽니다.')
        # 하나라도 위험하면 아무것도 풀지 않음 (orig_filename: Windows 의 '\' 치환 전 원본 이름)
        entries = []
        for info in infos:
            safe_parts(info.orig_filename)
            if stat.S_ISLNK(info.external_attr >> 16):
                raise UpdateError('업데이트 파일에 심볼릭 링크가 있어 중단했습니다.')
            entries.append((safe_parts(info.filename), info))
        # GitHub ZIP 은 'novelpia-gif-maker-main/' 처럼 최상위 폴더 하나로 감싸져 있음
        tops = {parts[0] for parts, _ in entries}
        wrapped = len(tops) == 1 and all(len(p) > 1 or i.is_dir() for p, i in entries)
        files = []
        for parts, info in entries:
            rel = '/'.join(parts[1:] if wrapped else parts)
            if info.is_dir() or not is_app_file(rel):
                continue
            target = os.path.join(stage, *rel.split('/'))
            os.makedirs(os.path.dirname(target), exist_ok=True)
            data = archive.read(info)
            if rel.endswith('.bat'):  # cmd.exe 는 CRLF 가 아니면 라벨 이동이 깨질 수 있음
                data = data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')
            with open(target, 'wb') as f:
                f.write(data)
            files.append(rel)

    if any(r not in files for r in REQUIRED):
        raise UpdateError('업데이트 파일에 필요한 앱 파일이 없습니다.')
    try:
        with open(os.path.join(stage, 'package.json'), encoding='utf-8-sig') as f:
            package = json.load(f)
        if package['name'] != APP_NAME or not re.fullmatch(r'\d+\.\d+\.\d+', package['version']):
            raise ValueError
    except (ValueError, KeyError, TypeError):
        raise UpdateError('업데이트 파일의 package.json 이 올바르지 않습니다.')
    return {'version': package['version'], 'files': sorted(set(files))}


def read_bytes(path):
    with open(path, 'rb') as f:
        return f.read()


def replace_file(source, target):
    """고유 임시 파일에 배타적으로 복사한 뒤 교체. 백신·동기화 프로그램이 잠깐 잡고 있으면 다시 시도."""
    import tempfile
    parent = os.path.dirname(os.path.abspath(target))
    os.makedirs(parent, exist_ok=True)
    if os.path.islink(target):
        raise UpdateError(f'심볼릭 링크 대상은 교체할 수 없습니다: {target}')
    fd, tmp = tempfile.mkstemp(prefix='.update_', suffix='.tmp', dir=parent)
    os.close(fd)
    try:
        shutil.copyfile(source, tmp)
        for attempt in range(10):
            try:
                os.replace(tmp, target)
                return
            except PermissionError:
                if attempt == 9:
                    raise
                time.sleep(0.3)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def rollback(dest, backup):
    with open(os.path.join(backup, 'manifest.json'), encoding='utf-8') as f:
        manifest = json.load(f)
    failed = []
    for rel, existed in manifest:
        target = os.path.join(dest, *rel.split('/'))
        try:
            if existed:
                replace_file(os.path.join(backup, 'files', *rel.split('/')), target)
            elif os.path.exists(target):
                os.remove(target)
        except OSError:
            failed.append(rel)
    if failed:
        raise UpdateError('되돌리지 못한 파일이 있습니다. ZIP 을 다시 받아 덮어써 주세요: ' + ', '.join(failed))


def apply(stage, dest, backup):
    changes = []
    for folder, _, names in os.walk(stage):
        for name in names:
            source = os.path.join(folder, name)
            rel = os.path.relpath(source, stage).replace(os.sep, '/')
            if not is_app_file(rel):
                continue
            target = os.path.join(dest, *rel.split('/'))
            existed = os.path.isfile(target)
            if existed:
                old, new = read_bytes(target), read_bytes(source)
                # 줄바꿈만 다른 파일은 그대로 둠 (.bat 은 CRLF 로 바로잡아야 하므로 제외)
                if old == new or (not rel.endswith('.bat') and old.replace(b'\r\n', b'\n') == new.replace(b'\r\n', b'\n')):
                    continue
            changes.append((rel, existed))

    # 전부 백업한 뒤에 쓰기 시작
    os.makedirs(backup, exist_ok=True)
    for rel, existed in changes:
        if existed:
            saved = os.path.join(backup, 'files', *rel.split('/'))
            os.makedirs(os.path.dirname(saved), exist_ok=True)
            shutil.copyfile(os.path.join(dest, *rel.split('/')), saved)
    with open(os.path.join(backup, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(changes, f)
    try:
        for rel, _ in changes:
            replace_file(os.path.join(stage, *rel.split('/')), os.path.join(dest, *rel.split('/')))
    except OSError as err:
        rollback(dest, backup)
        raise UpdateError(f'파일을 교체하지 못해 이전 상태로 되돌렸습니다: {err.filename or err}')
    return {'changed': len(changes)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['extract', 'apply', 'rollback'])
    parser.add_argument('--zip')
    parser.add_argument('--stage')
    parser.add_argument('--dest')
    parser.add_argument('--backup')
    args = parser.parse_args()
    try:
        if args.command == 'extract':
            result = extract(args.zip, args.stage)
            del result['files']  # 출력은 짧게
        elif args.command == 'apply':
            result = apply(args.stage, args.dest, args.backup)
        else:
            rollback(args.dest, args.backup)
            result = {}
    except UpdateError as err:
        sys.exit(str(err))
    except zipfile.BadZipFile:
        sys.exit('내려받은 업데이트 파일이 손상되었습니다. 다시 시도해 주세요.')
    except OSError as err:
        sys.exit(f'업데이트 파일 처리 중 오류가 발생했습니다: {err}')
    print(json.dumps(result))


if __name__ == '__main__':
    sys.stderr.reconfigure(encoding='utf-8')
    main()
