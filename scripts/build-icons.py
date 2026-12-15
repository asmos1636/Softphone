#!/usr/bin/env python3
"""Генератор значков Softphone (вариант Sunset).

Запуск из корня проекта:  pip install cairosvg  &&  python scripts/build-icons.py
Результат: build/icon.ico (16-256 px), build/icon.png (256 px),
           build/tray-*.png (16 px) и версии @1.25x, @1.5x, @2x для экранов с масштабом,
           build/src/*.svg: векторные исходники для правки.
"""
import os
import struct

import cairosvg

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
BUILD = os.path.join(ROOT, 'build')
SRC = os.path.join(BUILD, 'src')
os.makedirs(SRC, exist_ok=True)

HANDSET = ('M7.1 3.8c.5-.5 1.3-.6 1.9-.2l2.2 1.5c.6.4.8 1.2.5 1.8l-1 2.1a14 14 0 0 0 4.3 4.3'
           'l2.1-1c.7-.3 1.4-.1 1.8.5l1.5 2.2c.4.6.3 1.4-.2 1.9l-1.3 1.3c-.8.8-2 1.1-3.1.7'
           'A19 19 0 0 1 5.1 8.2c-.4-1.1-.1-2.3.7-3.1z')

DEFS = f'''<defs>
<path id="hs" d="{HANDSET}"/>
<linearGradient id="gb" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ff9a3c"/><stop offset="1" stop-color="#ff3d7f"/></linearGradient>
<linearGradient id="gf" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#ffdfe8"/></linearGradient>
<linearGradient id="gh" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".4"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
<radialGradient id="gl" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#fff" stop-opacity=".28"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
</defs>'''

HEAD = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 128 128">'

# Полная версия: 48 px и крупнее
FULL = f'''{HEAD}{DEFS}
<rect width="128" height="128" rx="29" fill="url(#gb)"/>
<rect width="128" height="128" rx="29" fill="url(#gh)" opacity=".5"/>
<circle cx="50" cy="74" r="50" fill="url(#gl)"/>
<rect x="1" y="1" width="126" height="126" rx="28" fill="none" stroke="#fff" stroke-opacity=".28" stroke-width="1.6"/>
<path d="M79.1 63.3A26 26 0 0 0 60.7 44.9" fill="none" stroke="#fff" stroke-width="3.6" stroke-linecap="round"/>
<path d="M92.6 59.6A40 40 0 0 0 64.4 31.4" fill="none" stroke="#fff" stroke-opacity=".62" stroke-width="3.6" stroke-linecap="round"/>
<path d="M106.2 56A54 54 0 0 0 68 17.8" fill="none" stroke="#fff" stroke-opacity=".32" stroke-width="3.6" stroke-linecap="round"/>
<use xlink:href="#hs" transform="translate(14,29.5) scale(3.3)" fill="#8a0d3a" opacity=".38"/>
<use xlink:href="#hs" transform="translate(14,26) scale(3.3)" fill="url(#gf)"/>
</svg>'''

# Упрощённая версия: 16-40 px. Толще дуги, без свечения и тонких линий.
SMALL = f'''{HEAD}{DEFS}
<rect width="128" height="128" rx="29" fill="url(#gb)"/>
<rect width="128" height="128" rx="29" fill="url(#gh)" opacity=".35"/>
<path d="M84 64.8A28 28 0 0 0 64.2 45" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round"/>
<path d="M99.5 60.6A44 44 0 0 0 68.4 29.5" fill="none" stroke="#fff" stroke-opacity=".7" stroke-width="7" stroke-linecap="round"/>
<use xlink:href="#hs" transform="translate(12,24) scale(3.7)" fill="url(#gf)"/>
</svg>'''


def tray_svg(dot):
    """Трей: крупная трубка Sunset и цветная точка статуса справа внизу (без дуг: на 16 px они сливаются)."""
    return f'''{HEAD}{DEFS}
<rect width="128" height="128" rx="29" fill="url(#gb)"/>
<use xlink:href="#hs" transform="translate(-1.8,3.8) scale(4.3)" fill="url(#gf)"/>
<circle cx="99" cy="99" r="23" fill="{dot}" stroke="#1b1b22" stroke-width="8"/>
</svg>'''


TRAY = {
    'tray-gray':   '#8e8e93',
    'tray-green':  '#32df35',
    'tray-orange': '#ff9f0a',
    'tray-call':   '#25c6db',
    'tray-error':  '#ff4c43',
}


def png(svg, size):
    return cairosvg.svg2png(bytestring=svg.encode(), output_width=size, output_height=size)


def write(path, data, mode='wb'):
    with open(path, mode, **({'encoding': 'utf8'} if 'b' not in mode else {})) as f:
        f.write(data)


def build_ico(entries):
    """entries: [(size, png_bytes)] -> ICO с PNG-кадрами."""
    head = struct.pack('<HHH', 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    dirs, blobs = b'', b''
    for size, data in entries:
        dirs += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
        blobs += data
        offset += len(data)
    return head + dirs + blobs


write(os.path.join(SRC, 'icon.svg'), FULL, 'w')
write(os.path.join(SRC, 'icon-small.svg'), SMALL, 'w')
for name, color in TRAY.items():
    write(os.path.join(SRC, name + '.svg'), tray_svg(color), 'w')

ico_sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
frames = [(s, png(SMALL if s <= 40 else FULL, s)) for s in ico_sizes]
write(os.path.join(BUILD, 'icon.ico'), build_ico(frames))
write(os.path.join(BUILD, 'icon.png'), png(FULL, 256))

for name, color in TRAY.items():
    svg = tray_svg(color)
    for suffix, s in (('', 16), ('@1.25x', 20), ('@1.5x', 24), ('@2x', 32)):
        write(os.path.join(BUILD, f'{name}{suffix}.png'), png(svg, s))

print('ok')
