"""음성 → TXT 앱 묶기: 서비스 워커(파일 목록·해시)와 빌드 번호를 새로 만든다. 아이콘은 --icons일 때(또는 없을 때)만 그린다.

사용법 (앱 파일을 고친 뒤에는 꼭 다시 실행해 sw.js의 파일 목록·해시를 새로 만든다):
    python3 tools/build.py            # 빌드 번호는 지금 한국 시각
    python3 tools/build.py --icons    # 아이콘까지 다시 그리기(Pillow·DejaVu 글꼴 필요)
"""
import datetime, hashlib, json, os, re, sys

ICONS = '--icons' in sys.argv
TOOLS = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(TOOLS)
KST = datetime.timezone(datetime.timedelta(hours=9))
BUILD_ID = datetime.datetime.now(KST).strftime('%Y.%m.%d %H:%M')

ACCENT = (15, 107, 92)        # #0f6b5c
SOFT = (176, 222, 211)


def draw_icon(size, maskable=False, rounded=True):
    from PIL import Image, ImageDraw, ImageFont
    S = 1024
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if maskable or not rounded:
        d.rectangle([0, 0, S, S], fill=ACCENT)
    else:
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.2), fill=ACCENT)
    scale = 0.74 if maskable else 1.0   # maskable은 가운데 안전 영역 안에

    def P(x, y):
        return (S / 2 + (x - S / 2) * scale, S / 2 + (y - S / 2) * scale)

    # 소리 물결(막대 7개)
    heights = [120, 230, 360, 280, 400, 220, 130]
    w, gap = 56, 34
    total = len(heights) * w + (len(heights) - 1) * gap
    x0, cy = (S - total) / 2, 400
    for i, hh in enumerate(heights):
        x = x0 + i * (w + gap)
        (ax, ay), (bx, by) = P(x, cy - hh / 2), P(x + w, cy + hh / 2)
        d.rounded_rectangle([ax, ay, bx, by], radius=w * scale / 2, fill=(255, 255, 255))
    # TXT
    font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', int(190 * scale))
    tw = d.textlength('TXT', font=font)
    tx, ty = P(S / 2, 690)
    d.text((tx - tw / 2, ty - 95 * scale), 'TXT', font=font, fill=SOFT)
    return img.resize((size, size), Image.LANCZOS)


ic = os.path.join(APP, 'icons')
if ICONS or not os.path.isdir(ic):
    os.makedirs(ic, exist_ok=True)
    draw_icon(192).save(os.path.join(ic, 'icon-192.png'))
    draw_icon(512).save(os.path.join(ic, 'icon-512.png'))
    draw_icon(512, maskable=True).save(os.path.join(ic, 'icon-maskable-512.png'))
    draw_icon(180, rounded=False).convert('RGB').save(os.path.join(ic, 'apple-touch-icon.png'))
    draw_icon(32).save(os.path.join(ic, 'favicon-32.png'))

# 빌드 번호를 화면에 넣는다
ip = os.path.join(APP, 'index.html')
html = open(ip, encoding='utf-8').read()
html2 = re.sub(r'<meta name="app-build" content="[^"]*">', '<meta name="app-build" content="%s">' % BUILD_ID, html)
if html2 != html:
    open(ip, 'w', encoding='utf-8', newline='\n').write(html2)


def h16(path):
    return hashlib.sha256(open(os.path.join(APP, path), 'rb').read()).hexdigest()[:16]


files = ['index.html', 'app.js', 'audio.js', 'stt.js', 'local.js', 'tidy.js', 'local-dsp.js', 'local-worker.js', 'spacing-worker.js', 'app.css', 'manifest.webmanifest',
         'models/sensevoice-meta.json',
         'icons/apple-touch-icon.png', 'icons/favicon-32.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png']
# 기기 안 음성인식에 쓰는 큰 파일: 설치할 때 받지 않고 처음 쓸 때 받아 보관한다
lazy = ['vendor/ort/ort.wasm.min.mjs', 'vendor/ort/ort-wasm-simd-threaded.mjs', 'vendor/ort/ort-wasm-simd-threaded.wasm',
        'vendor/tf/transformers.min.js', 'vendor/tf/ort-wasm-simd-threaded.asyncify.mjs',
        'vendor/tf/ort-wasm-simd-threaded.asyncify.wasm.part0', 'vendor/tf/ort-wasm-simd-threaded.asyncify.wasm.part1',
        'models/silero_vad_16k.onnx',
        'vendor/kiwi/index.js', 'vendor/kiwi/build-args.js', 'vendor/kiwi/kiwi-builder.js', 'vendor/kiwi/kiwi.js',
        'vendor/kiwi/build/kiwi-wasm.js', 'vendor/kiwi/kiwi-wasm.wasm',
        'models/kiwi/cong.mdl.part0', 'models/kiwi/cong.mdl.part1', 'models/kiwi/cong.mdl.part2', 'models/kiwi/cong.mdl.part3', 'models/kiwi/multi.dict', 'models/kiwi/nounchr.mdl', 'models/kiwi/sj.morph', 'models/kiwi/default.dict', 'models/kiwi/extract.mdl',
        'models/kiwi/combiningRule.txt', 'models/kiwi/dialect.dict', 'models/kiwi/contraction.dict', 'models/kiwi/typo.dict']
entries = [['./', h16('index.html')]] + [['./' + f, h16(f)] for f in files]
lazy_entries = [['./' + f, h16(f)] for f in lazy]
version = hashlib.sha256(json.dumps(entries + lazy_entries + [h16('tools/sw.template.js')]).encode()).hexdigest()[:12]
tpl = open(os.path.join(TOOLS, 'sw.template.js'), encoding='utf-8').read()
sw = (tpl.replace('__VERSION__', version)
      .replace('__FILES__', json.dumps(entries, indent=0, ensure_ascii=False)).replace('__LAZY__', json.dumps(lazy_entries, indent=0, ensure_ascii=False)))
open(os.path.join(APP, 'sw.js'), 'w', encoding='utf-8', newline='\n').write(sw)
print('빌드', BUILD_ID, '· 서비스 워커 버전', version, '· 파일', len(entries), '· 큰 파일', len(lazy_entries))
