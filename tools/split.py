"""큰 파일을 24 MB 이하 조각으로 나눈다(GitHub 웹 화면의 파일 올리기 한도가 파일 하나에 25 MiB라서).
앱은 조각을 차례로 받아 이어 붙여 쓴다(spacing-worker.js, local-worker.js).

사용법:
    python3 tools/split.py models/kiwi/cong.mdl vendor/tf/ort-wasm-simd-threaded.asyncify.wasm
원본은 지우고 <이름>.part0, .part1 … 을 남긴다. 조각 수와 전체 크기를 출력하니 코드의 값과 맞는지 확인한다.
"""
import hashlib, os, sys

PART = 24_000_000
for path in sys.argv[1:]:
    data = open(path, 'rb').read()
    n = (len(data) + PART - 1) // PART
    for i in range(n):
        with open('%s.part%d' % (path, i), 'wb') as f:
            f.write(data[i * PART:(i + 1) * PART])
    os.remove(path)
    print(path, '→ 조각', n, '개 · 전체', len(data), '바이트 · sha256', hashlib.sha256(data).hexdigest())
