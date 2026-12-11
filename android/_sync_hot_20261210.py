# -*- coding: utf-8 -*-
"""2026-12-10 卡顿优化发布：把打包源(含性能优化)同步到两处热更源。
白名单来自 deploy/update_files.json 的 android 数组；只同步白名单内、且打包源存在的文件。
同时把打包源的 web-version.txt 同步过去，保证 notice / 内置 / 热更源三处版本一致。
"""
import os, sys, shutil, json, hashlib

BUILD = r'C:/android-build/src1121b/app/src/main/assets'
ROOTS = [
    r'//Sd-20260120qufb/率土之滨战斗模拟器 - 副本 - 副本',
    r'//localhost/server',
]
WL = os.path.join(ROOTS[0], 'deploy', 'update_files.json')
REL = os.path.join('发布_20261102', '原文件', '安卓客户端', 'app', 'src', 'main', 'assets')

with open(WL, 'r', encoding='utf-8') as f:
    whitelist = json.load(f)['android']

def sha(p):
    h = hashlib.sha256()
    with open(p, 'rb') as fh:
        for b in iter(lambda: fh.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()[:12]

changed_total = 0
missing = []
for root in ROOTS:
    tgt = os.path.join(root, REL)
    print('\n=== TARGET', root, '===')
    if not os.path.isdir(tgt):
        print('  [跳过] 目录不存在'); continue
    for rel in whitelist:
        src = os.path.join(BUILD, rel.replace('/', os.sep))
        dst = os.path.join(tgt, rel.replace('/', os.sep))
        if not os.path.isfile(src):
            missing.append(rel); continue
        need = False
        if not os.path.isfile(dst):
            need = True; why = '缺失'
        elif sha(src) != sha(dst):
            need = True; why = '内容不同'
        else:
            why = ''
        if need:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
            changed_total += 1
            print('  更新[%s] %s' % (why, rel))

if missing:
    print('\n[警告] 打包源缺失的白名单文件:', ', '.join(sorted(set(missing))))

print('\n共同步 %d 个文件到 %d 处热更源。' % (changed_total, len(ROOTS)))
print('web-version.txt =', open(os.path.join(BUILD, 'web-version.txt'), encoding='utf-8').read().strip())
